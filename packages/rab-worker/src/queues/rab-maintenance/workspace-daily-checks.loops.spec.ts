import { EventEmitter } from 'node:events';
import { Client } from 'pg';

import { DatabaseReconnectDeferredError, ReconnectingPgClient } from '../../core/database/reconnecting-pg-client';
import { retiredRuntimeEnvWarning, runtimeEnvRefusal } from '@rab/server/database/typeorm/core/never-in-runtime-env';
import { actAsProvisioningRole, ProvisioningIdentityError } from './workspace-daily-checks.loops';

/**
 * Owner-login architecture (T4): the Worker's daily-check sessions (schema drift, core orphans) act as crewflow (SET ROLE)
 * on their own dedicated connection, on every connect; a login that cannot is refused at start-up (the identity gate in
 * startWorkspaceDailyCheckLoops); an already-crewflow or superuser login is untouched (the test suites behave as before).
 * Part C4: the Worker no longer provisions workspaces; the identity rule is unchanged.
 */
function identityClient(facts: { who: string; superuser?: boolean; can_set?: boolean; after?: string }) {
  const statements: string[] = [];
  let current = facts.who;
  return {
    statements,
    client: {
      query: async (sql: string) => {
        statements.push(sql.replace(/\s+/g, ' ').trim());
        if (sql.startsWith('SET ROLE')) {
          current = facts.after ?? 'crewflow';
          return { rows: [] };
        }
        if (sql.includes('can_set')) return { rows: [{ who: facts.who, superuser: facts.superuser ?? false, can_set: facts.can_set ?? false }] };
        return { rows: [{ who: current }] };
      },
    } as unknown as Client,
  };
}

describe('actAsProvisioningRole (in-process provisioning identity)', () => {
  it('the owner login (SET on crewflow) → SET ROLE crewflow, verified', async () => {
    const h = identityClient({ who: 'crewflow_owner', can_set: true });
    await expect(actAsProvisioningRole(h.client)).resolves.toBe('set-role');
    expect(h.statements).toContain('SET ROLE crewflow');
    expect(h.statements.at(-1)).toBe('SELECT current_user::text AS who');
  });

  it('already crewflow (the superseded separate provisioner) or the bootstrap superuser (tests) → unchanged, no SET ROLE', async () => {
    for (const facts of [{ who: 'crewflow' }, { who: 'ci_bootstrap', superuser: true }]) {
      const h = identityClient(facts);
      await expect(actAsProvisioningRole(h.client)).resolves.toBe('unchanged');
      expect(h.statements.some((s) => s.startsWith('SET ROLE'))).toBe(false);
    }
  });

  it('a login that cannot SET crewflow (crewflow_app, crewflow_worker, any other) is refused, naming the login only', async () => {
    for (const who of ['crewflow_app', 'crewflow_worker', 'someone_else']) {
      const h = identityClient({ who, can_set: false });
      await expect(actAsProvisioningRole(h.client)).rejects.toThrow(ProvisioningIdentityError);
      await expect(actAsProvisioningRole(identityClient({ who, can_set: false }).client)).rejects.toThrow(new RegExp(`refuses the login "${who}": it cannot act as crewflow`));
      expect(h.statements.some((s) => s.startsWith('SET ROLE'))).toBe(false);
    }
  });

  it('SET ROLE that did not take effect is refused (never provision under the wrong identity)', async () => {
    await expect(actAsProvisioningRole(identityClient({ who: 'crewflow_owner', can_set: true, after: 'crewflow_owner' }).client)).rejects.toThrow(/did not take effect/);
  });
});

class FakeClient extends EventEmitter {
  ended = 0;
  async connect(): Promise<void> {}
  async end(): Promise<void> {
    this.ended += 1;
  }
}

describe('ReconnectingPgClient onConnect (a session identity is re-asserted on every reconnect)', () => {
  it('runs on each NEW connection before it is handed out; a failure counts as a failed connect (closed, backoff, rethrown)', async () => {
    let now = 1_000_000;
    const created: FakeClient[] = [];
    const seen: FakeClient[] = [];
    let fail = true;
    const holder = new ReconnectingPgClient(
      { connectionString: 'postgres://unused' },
      {
        label: 'provisioning',
        logger: { log: () => undefined, warn: () => undefined },
        initialBackoffMs: 1_000,
        now: () => now,
        createClient: () => {
          const c = new FakeClient();
          created.push(c);
          return c as unknown as Client;
        },
        onConnect: async (client) => {
          seen.push(client as unknown as FakeClient);
          if (fail) throw new ProvisioningIdentityError('cannot act as crewflow');
        },
      },
    );
    await expect(holder.acquire()).rejects.toThrow(ProvisioningIdentityError);
    expect(created[0]!.ended).toBe(1); // a connection whose setup failed is never used
    await expect(holder.acquire()).rejects.toThrow(DatabaseReconnectDeferredError); // backoff applies
    now += 1_000;
    fail = false;
    const client = await holder.acquire();
    expect(client).toBe(created[1]);
    expect(await holder.acquire()).toBe(client); // healthy: no new connection, no second onConnect
    expect(seen).toEqual([created[0], created[1]]);
    created[1]!.emit('error', Object.assign(new Error('terminating connection'), { code: '57P01' }));
    await holder.acquire(); // reconnect → onConnect again
    expect(seen).toHaveLength(3);
  });
});

describe('ReconnectingPgClient.invalidate (the wake listener\'s reconnecting session)', () => {
  it('invalidate(): the next acquire opens a fresh connection and runs onConnect again (no backoff); a stale client is ignored', async () => {
    const created: FakeClient[] = [];
    let connects = 0;
    const holder = new ReconnectingPgClient(
      { connectionString: 'postgres://unused' },
      {
        label: 'provisioning',
        logger: { log: () => undefined, warn: () => undefined },
        createClient: () => {
          const c = new FakeClient();
          created.push(c);
          return c as unknown as Client;
        },
        onConnect: async () => void (connects += 1),
      },
    );
    const first = await holder.acquire();
    holder.invalidate(created[0] as unknown as Client, 'the session is no longer crewflow');
    const second = await holder.acquire();
    expect(second).not.toBe(first);
    expect(created[0]!.ended).toBe(1);
    expect(connects).toBe(2);
    holder.invalidate(first, 'stale'); // no longer the held client: no effect
    expect(await holder.acquire()).toBe(second);
  });
});

/**
 * Agent 5's review, in-process equivalents that need no database. Part C4 (owner decision 2026-12-11): the Worker no longer
 * provisions. One-URL plan §3.4 (owner decision 2026-12-23): the old provisioner switch and its interval are IGNORED on the
 * Worker with one warning line (names only), never a refusal; the provisioner credential is still refused (H43 pending).
 */
describe('retired provisioning configuration is ignored on the Worker (one warning)', () => {
  it('3a/3b: CREWFLOW_PROVISIONER_ENABLED (true, false, anything) is not refused; the warning names it, never its value', () => {
    for (const value of ['true', 'false', 'yes']) {
      expect(runtimeEnvRefusal({ NODE_ENV: 'development', CREWFLOW_PROVISIONER_ENABLED: value }, 'worker')).toBeNull();
      expect(retiredRuntimeEnvWarning({ NODE_ENV: 'development', CREWFLOW_PROVISIONER_ENABLED: value }, 'worker')).toMatch(/^the worker process ignores CREWFLOW_PROVISIONER_ENABLED: /);
    }
    expect(retiredRuntimeEnvWarning({ NODE_ENV: 'development', CREWFLOW_PROVISIONER_ENABLED: '' }, 'worker')).toBeNull();
  });

  it('C4: WORKSPACE_PROVISIONER_INTERVAL_SECONDS (any value) is not refused, the value never echoed', () => {
    for (const value of ['300', '5', '4', 'S3cret']) {
      expect(runtimeEnvRefusal({ NODE_ENV: 'development', WORKSPACE_PROVISIONER_INTERVAL_SECONDS: value }, 'worker')).toBeNull();
      expect(retiredRuntimeEnvWarning({ NODE_ENV: 'development', WORKSPACE_PROVISIONER_INTERVAL_SECONDS: value }, 'worker')).not.toContain('S3cret');
    }
  });

  it('DENIAL: the provisioner credential is still refused on the Worker', () => {
    expect(runtimeEnvRefusal({ NODE_ENV: 'development', CREWFLOW_PROVISIONER_DATABASE_URL: 'postgres://crewflow:x@db/rab' }, 'worker')?.name).toBe('CREWFLOW_PROVISIONER_DATABASE_URL');
  });
});

/**
 * T4 follow-up (README agent's report): the root `yarn start` (CLAUDE.md's dev entry point) must not launch the superseded
 * separate provisioner (`rab-worker:provision`). The Worker provisions in-process; under `concurrently --kill-others` the
 * separate process exiting (not enabled → exit 0, or refused by the owner-login boot gates) stopped the whole dev stack.
 */
describe('root yarn start: no separate provisioner process', () => {
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  const rootPackage = require('../../../../../package.json') as { scripts: Record<string, string> };

  it('does not run rab-worker:provision, and still starts the Worker after the server answers 2xx on :3000/healthz', () => {
    const start = rootPackage.scripts.start!;
    expect(start).not.toContain('rab-worker:provision');
    // Perf step 7 / owner item 8b (review L2): a repeatedly refused API holds :3000 with a 503-only responder while it
    // waits, so an open port no longer means "booted"; wait for a 2xx from /healthz instead.
    expect(start).toContain('npx wait-on http-get://localhost:3000/healthz && npx nx run rab-worker:start');
    expect(start).toContain('npx nx run-many -t start -p rab-server rab-front');
  });

  it('X5.1: rab-worker has no `provision` target any more (the separate provisioner process was removed)', () => {
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const project = require('../../../project.json') as { targets: Record<string, unknown> };
    expect(Object.keys(project.targets)).not.toContain('provision');
    expect(Object.keys(project.targets)).toContain('start');
  });
});
