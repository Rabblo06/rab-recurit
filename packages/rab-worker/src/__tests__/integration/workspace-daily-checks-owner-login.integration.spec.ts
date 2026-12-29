import 'reflect-metadata';
import { randomBytes } from 'node:crypto';
import { Client } from 'pg';

import { resolveIntegrationTestDatabase } from '@rab/server/database/typeorm/core/test-database-guard';
import { createPgClient, pgClientConfig, probePgSessionAffinity, resolvePgEnvironmentCached, ResolvedPgEnvironment } from '@rab/server/database/postgres/index';
import { integrationTestDatabaseReady } from '@rab/server/database/typeorm/core/integration-test-database-gate';
import { assertRuntimeSearchPathPinned, RuntimeSearchPathPinError } from '@rab/server/database/postgres/runtime-search-path';
import { ReconnectingPgClient } from '../../core/database/reconnecting-pg-client';
import { actAsProvisioningRole, DailyChecksPg, ProvisioningIdentityError, startWorkspaceDailyCheckLoops } from '../../queues/rab-maintenance/workspace-daily-checks.loops';

/**
 * Part C4 (owner decision 2026-12-11): re-homed from workspace-provisioning-owner-login.integration.spec.ts. The Worker no
 * longer provisions (a workspace schema is built only on the server, in its owner's own request); its daily, report-only
 * checks (schema drift, core orphans) still run on the owner login acting as crewflow, and the start-up identity gate the
 * provisioning boot step had stays with them. Real PostgreSQL; the login has the M0 §3.1 `crewflow_owner` shape.
 *
 *  1. (was 1, identity half) the owner login's session acts as crewflow (SET ROLE), re-asserted on every reconnect;
 *  2. (was 7) permission failures: a login that cannot SET crewflow, and crewflow_app, are refused, and the daily checks
 *     refuse to START on such a login (before any loop is registered); the owner login starts them;
 *  3. H144 option (ii): the core-orphan check session opens with the search_path pin and the start-up gate reads it back
 *     (as crewflow, after SET ROLE); a session that lost the startup option (a pooler that drops it) refuses the start.
 * Deleted with the Worker cycle, each covered on the server path or gone with its subject: (was 1, structure half) §12.15
 * server-path-provisioning-db (the server builds exactly what the TypeScript builder builds); 2 and 3 (several
 * organisations, two replicas) §12.9 / §12.11 and the -api race tests; 4 (failure then retry) §12.12 / §12.13 and the -api
 * FAILED retry; 5 (session terminated mid-build) the -db and -api lost-connection tests; 6 (a database AHEAD skips the
 * cycle) gate 7 in schema-compatibility.integration.spec.ts; R5a, R5b, opt-in 1 (the provisioning advisory lock) and
 * opt-in 2 (the production loop configuration) and the per-cycle identity re-check: the lock, the loop and the long-lived
 * session no longer exist (each daily check opens its own session, which actAsProvisioningRole verifies after SET ROLE).
 */

/** The real PostgreSQL helpers bound to one resolved environment, exactly as main.ts injects them. */
const boundPg = (resolved: ResolvedPgEnvironment): DailyChecksPg => ({
  clientConfig: (request) => pgClientConfig(resolved, request),
  createClient: (request) => createPgClient(resolved, request),
  probeSessionAffinity: (config, options) => probePgSessionAffinity(config, options),
});

const RUN = integrationTestDatabaseReady();
const describeIfDb = RUN ? describe : describe.skip;
jest.setTimeout(120_000);

function withUser(url: string, user: string, password: string): string {
  const u = new URL(url);
  u.username = user;
  u.password = password;
  return u.toString();
}

describeIfDb('C4: the Worker daily workspace checks on the owner login (integration)', () => {
  let adminClient: Client;
  const suffix = randomBytes(4).toString('hex');
  const ownerRole = `t4_owner_${suffix}`;
  const ownerPassword = randomBytes(18).toString('hex');
  const noSetRole = `t4_noset_${suffix}`;
  const noSetPassword = randomBytes(18).toString('hex');
  let ownerUrl: string;
  const opened: Array<{ close(): Promise<void> }> = [];
  const logger = { log: () => undefined, warn: () => undefined, error: () => undefined };

  beforeAll(async () => {
    const { adminUrl } = resolveIntegrationTestDatabase(process.env);
    adminClient = new Client({ connectionString: adminUrl });
    await adminClient.connect();
    const database = new URL(process.env.TEST_DATABASE_URL!).pathname.slice(1);
    // The M0 §3.1 crewflow_owner shape (rab_owner / rab_app memberships are only needed by the migration phases).
    await adminClient.query(`CREATE ROLE ${ownerRole} LOGIN NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE INHERIT PASSWORD '${ownerPassword}'`);
    await adminClient.query(`GRANT rab_secure_owner TO ${ownerRole} WITH INHERIT TRUE, SET TRUE`);
    await adminClient.query(`GRANT crewflow TO ${ownerRole} WITH INHERIT TRUE, SET TRUE`);
    await adminClient.query(`GRANT CONNECT ON DATABASE "${database}" TO ${ownerRole}`);
    // Can read as crewflow (INHERIT) but may not SET it.
    await adminClient.query(`CREATE ROLE ${noSetRole} LOGIN NOSUPERUSER NOBYPASSRLS INHERIT PASSWORD '${noSetPassword}'`);
    await adminClient.query(`GRANT crewflow TO ${noSetRole} WITH INHERIT TRUE, SET FALSE`);
    await adminClient.query(`GRANT CONNECT ON DATABASE "${database}" TO ${noSetRole}`);
    ownerUrl = withUser(process.env.TEST_DATABASE_URL!, ownerRole, ownerPassword);
  });

  afterAll(async () => {
    for (const c of opened.reverse()) await c.close().catch(() => undefined);
    for (const role of [ownerRole, noSetRole]) {
      await adminClient.query(`DROP OWNED BY ${role}`).catch(() => undefined);
      await adminClient.query(`DROP ROLE IF EXISTS ${role}`).catch(() => undefined);
    }
    await adminClient.end();
  });

  it('1. the owner login acts as crewflow (SET ROLE), re-asserted on every reconnect', async () => {
    const client = new ReconnectingPgClient({ connectionString: ownerUrl }, { label: 'daily-checks', logger, initialBackoffMs: 10, maxBackoffMs: 50, onConnect: async (c) => void (await actAsProvisioningRole(c)) });
    opened.push(client);
    const session = await client.acquire();
    const [{ who, login }] = (await session.query(`SELECT current_user::text AS who, session_user::text AS login`)).rows;
    expect([who, login]).toEqual(['crewflow', ownerRole]);
    client.invalidate(session, 'reconnect');
    const again = await client.acquire();
    expect(again).not.toBe(session);
    expect((await again.query('SELECT current_user::text AS who')).rows[0].who).toBe('crewflow');
  });

  it('2. permission failures: a login that cannot SET crewflow, and crewflow_app, are refused; the daily checks refuse to start on it', async () => {
    // The no-SET login always; crewflow_app only where the harness provides it (a separated-built fixture: on an owner-login
    // database TEST_DATABASE_URL IS the owner login, and crewflow_app has no password).
    const refusedUrls = [withUser(process.env.TEST_DATABASE_URL!, noSetRole, noSetPassword)];
    if (process.env.TEST_DATABASE_SEPARATED_APP_URL) refusedUrls.push(process.env.TEST_DATABASE_SEPARATED_APP_URL);
    else if (!process.env.TEST_DATABASE_URL!.includes('crewflow_owner')) refusedUrls.push(process.env.TEST_DATABASE_URL!);
    for (const url of refusedUrls) {
      const client = new Client({ connectionString: url });
      await client.connect();
      try {
        await expect(actAsProvisioningRole(client)).rejects.toThrow(ProvisioningIdentityError);
        const [{ who }] = (await client.query('SELECT current_user::text AS who')).rows;
        expect(who).not.toBe('crewflow');
      } finally {
        await client.end();
      }
    }
    const runtime = (registered: string[]) => ({ every: (def: { name: string }) => void registered.push(def.name), isShuttingDown: false }) as never;
    const refused: string[] = [];
    const pg = resolvePgEnvironmentCached({ NODE_ENV: 'test', PG_DATABASE_URL: withUser(process.env.TEST_DATABASE_URL!, noSetRole, noSetPassword) }, { processRole: 'worker' });
    await expect(startWorkspaceDailyCheckLoops({ pg: boundPg(pg), endpoint: 'primary', runtime: runtime(refused), logger, actAsCrewflow: true })).rejects.toThrow(/cannot act as crewflow/);
    expect(refused).toEqual([]);
    // The owner login passes the same gate and registers the two daily loops.
    const started: string[] = [];
    const ownerPg = resolvePgEnvironmentCached({ NODE_ENV: 'test', PG_DATABASE_URL: ownerUrl }, { processRole: 'worker' });
    await startWorkspaceDailyCheckLoops({ pg: boundPg(ownerPg), endpoint: 'primary', runtime: runtime(started), logger, actAsCrewflow: true });
    expect(started).toEqual(['workspace schema drift', 'workspace core orphans']);
  });

  it('3. H144 option (ii): the orphan-check session starts pinned (checked after SET ROLE); one that lost the startup option refuses the start', async () => {
    const runtime = (registered: string[]) => ({ every: (def: { name: string }) => void registered.push(def.name), isShuttingDown: false }) as never;
    const orphanSearchPathPin = { assertPinned: (label: string, query: (sql: string) => Promise<unknown>) => assertRuntimeSearchPathPinned(label, query, true) };
    const ownerPg = resolvePgEnvironmentCached({ NODE_ENV: 'test', PG_DATABASE_URL: ownerUrl }, { processRole: 'worker' });
    const started: string[] = [];
    await startWorkspaceDailyCheckLoops({ pg: boundPg(ownerPg), endpoint: 'primary', runtime: runtime(started), logger, actAsCrewflow: true, orphanSearchPathPin });
    expect(started).toEqual(['workspace schema drift', 'workspace core orphans']);

    // A pooler that drops startup options: the same helpers, but the pin never reaches PostgreSQL.
    const real = boundPg(ownerPg);
    const dropsOptions: DailyChecksPg = { ...real, createClient: ({ pinnedSearchPath: _dropped, ...request }) => real.createClient(request) };
    const refused: string[] = [];
    const error = await startWorkspaceDailyCheckLoops({ pg: dropsOptions, endpoint: 'primary', runtime: runtime(refused), logger, actAsCrewflow: true, orphanSearchPathPin }).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(RuntimeSearchPathPinError);
    expect((error as Error).message).toMatch(/^the Worker core-orphan check session: the session search_path is ".*", not "pg_catalog,pg_temp"\./);
    expect(refused).toEqual([]);
  });
});
