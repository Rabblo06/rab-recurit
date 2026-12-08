/**
 * Idle-quiet G: the in-process workspace provisioning is ON DEMAND and QUIET AT IDLE. No database: `pg`'s Client is replaced
 * by a fake that answers the provisioner's statements from an in-memory "database" and records every statement and
 * connection; the REAL loops, WorkerRuntime, ReconnectingPgClient, runWorkspaceProvisioningCycle and the REAL
 * provisioner-strict schema-compatibility check run on it (only provisionWorkspaceSchema, the DDL, is replaced).
 *
 *  1. With nothing pending, ZERO statements and NO open session between safety sweeps (fake timers + a statement spy), and
 *     the sweep backs off (300 s → 600 s → 1 200 s, capped) while it keeps finding nothing.
 *  2. A wake (the API's after-commit job) runs a cycle at once; wakes during a cycle are coalesced into one follow-up.
 *  3. The sweep picks up a request whose wake was lost.
 *  4. An incompatible schema is still refused (no lock, no discovery, nothing built), and stays refused while unchanged —
 *     re-checked by the cheap fingerprint only.
 *  5. The cheap check sends neither the ledger nor the function body while nothing changed, and detects a changed
 *     provision_workspace body (a different hash) and a missing migration, falling back to the full check.
 */
import { createHash } from 'node:crypto';
import { EventEmitter } from 'node:events';

const mockDb = {
  ledger: [] as string[],
  prosrc: null as string | null,
  pending: [] as string[],
  statements: [] as string[],
  created: 0,
  ended: 0,
  /** Resolves a hold placed on the next provisionWorkspaceSchema call (to test wakes arriving mid-cycle). */
  hold: null as Promise<void> | null,
};
const sha = (s: string) => createHash('sha256').update(s, 'utf8').digest('hex');

jest.mock('pg', () => {
  class FakeClient extends EventEmitter {
    async connect(): Promise<void> {
      mockDb.created += 1;
    }
    async end(): Promise<void> {
      mockDb.ended += 1;
    }
    async query(sql: string): Promise<{ rows: unknown[] }> {
      const text = sql.replace(/\s+/g, ' ').trim();
      mockDb.statements.push(text);
      if (text.includes('can_set')) return { rows: [{ who: 'crewflow', superuser: false, can_set: true }] };
      if (text === 'SELECT current_user::text AS who') return { rows: [{ who: 'crewflow' }] };
      if (text.includes('"migrationsSha256"')) {
        const names = [...mockDb.ledger].sort();
        return {
          rows: [
            {
              migrationCount: names.length,
              migrationsSha256: names.length ? sha(names.join(',')) : null,
              provisionFunctionSha256: mockDb.prosrc === null ? null : sha(mockDb.prosrc),
            },
          ],
        };
      }
      if (text === 'SELECT name FROM core.migrations') return { rows: mockDb.ledger.map((name) => ({ name })) };
      if (text.includes('p.prosrc AS "prosrc"')) return { rows: mockDb.prosrc === null ? [] : [{ prosrc: mockDb.prosrc }] };
      if (text.includes('pg_try_advisory_lock')) return { rows: [{ locked: true }] };
      if (text.includes('worker_list_pending_workspace_schemas')) return { rows: mockDb.pending.slice(0, 10).map((workspace_id) => ({ workspace_id })) };
      if (text.includes('pg_advisory_unlock')) return { rows: [{ pg_advisory_unlock: true }] };
      throw new Error(`unexpected statement in the fake database: ${text.slice(0, 80)}`);
    }
  }
  return { Client: FakeClient };
});
jest.mock('@rab/server/database/postgres/index', () => ({
  ...jest.requireActual<object>('@rab/server/database/postgres/index'),
  pgClientConfig: () => ({}),
  probePgSessionAffinity: async () => ({ pidA: 1, pidB: 2 }),
  createPgClient: () => ({}),
}));
jest.mock('@rab/server/database/typeorm/workspace-schema/provision-workspace-schema', () => ({
  WorkspaceSchemaProvisioningError: class WorkspaceSchemaProvisioningError extends Error {},
  provisionWorkspaceSchema: jest.fn(async (_client: unknown, id: string) => {
    const hold = mockDb.hold;
    mockDb.hold = null;
    if (hold) await hold;
    mockDb.pending = mockDb.pending.filter((w) => w !== id);
    return { workspaceId: id, outcome: 'READY' };
  }),
}));
jest.mock('./workspace-schema-drift.job', () => ({ runWorkspaceSchemaDriftCycle: jest.fn(async () => ({ findings: [], checked: 0, ok: 0, notReady: 0 })) }));
jest.mock('./workspace-core-orphans.job', () => ({ runWorkspaceCoreOrphanCycle: jest.fn(async () => ({ findings: [], errors: [], checked: 0 })) }));

import Redis from 'ioredis';

import { provisionWorkspaceSchema } from '@rab/server/database/typeorm/workspace-schema/provision-workspace-schema';
import { PROVISION_FUNCTION_MODULE_VERSIONS } from '@rab/server/database/typeorm/workspace-schema/provision-function-versions';
import { codeWorkspaceStructureLevel, declaredProvisionLiterals } from '@rab/server/engine/core-modules/upgrade/workspace-structure-level';
import { WorkerRuntime } from '../../core/runtime/worker-runtime';
import { nextSweepDelayMs, startWorkspaceProvisioningLoops, WorkspaceProvisioningLoopsHandle } from './workspace-provisioning.loops';

const EXPECTED = ['CoreSchema1786000000000', 'Identity1786000000100', 'Workspaces1786000000200'];
const LATEST_LITERAL = Object.entries({ ...PROVISION_FUNCTION_MODULE_VERSIONS, ...declaredProvisionLiterals() }).find(([, level]) => level === codeWorkspaceStructureLevel())![0];
const BODY = `BEGIN PERFORM 1; RETURN '${LATEST_LITERAL}'; END`;
const WS_A = '00000000-0000-4000-8000-0000000000a1';
const WS_B = '00000000-0000-4000-8000-0000000000b2';
const SWEEP = 300_000;
const MAX_SWEEP = 1_200_000;

function fakeRedis(): Redis {
  const multi = () => {
    const chain = { hset: () => chain, hincrby: () => chain, expire: () => chain, exec: () => Promise.resolve([]) };
    return chain;
  };
  return { hset: () => Promise.resolve(0), multi } as unknown as Redis;
}

const LEDGER_READ = 'SELECT name FROM core.migrations';
const isBodyRead = (s: string) => s.includes('p.prosrc AS "prosrc"');
const isFingerprint = (s: string) => s.includes('"migrationsSha256"');
const isDiscovery = (s: string) => s.includes('worker_list_pending_workspace_schemas');
const open = () => mockDb.created - mockDb.ended;
const tick = (ms: number) => jest.advanceTimersByTimeAsync(ms);

describe('Idle-quiet G: on-demand workspace provisioning, quiet at idle', () => {
  let handle: WorkspaceProvisioningLoopsHandle | null = null;
  let runtime: WorkerRuntime;
  const errors: string[] = [];
  const logger = { log: () => undefined, warn: () => undefined, error: (m: string) => void errors.push(m) };

  async function start(): Promise<WorkspaceProvisioningLoopsHandle> {
    runtime = new WorkerRuntime(fakeRedis(), { metricsLogMs: 0 });
    handle = await startWorkspaceProvisioningLoops({
      pg: {} as never,
      endpoint: 'primary',
      runtime,
      logger,
      intervalMs: SWEEP,
      maxSweepIntervalMs: MAX_SWEEP,
      expectedMigrations: EXPECTED,
      production: true,
      actAsCrewflow: true,
    });
    await tick(0); // the start-up cycle
    return handle;
  }

  beforeEach(() => {
    jest.useFakeTimers();
    Object.assign(mockDb, { ledger: [...EXPECTED], prosrc: BODY, pending: [], statements: [], created: 0, ended: 0, hold: null });
    errors.length = 0;
    (provisionWorkspaceSchema as jest.Mock).mockClear();
  });

  afterEach(async () => {
    runtime?.beginShutdown();
    await handle?.close();
    handle = null;
    jest.useRealTimers();
  });

  it('the start-up cycle runs the FULL check once, then closes its session', async () => {
    await start();
    expect(mockDb.statements.filter((s) => s === LEDGER_READ)).toHaveLength(1);
    expect(mockDb.statements.filter(isBodyRead)).toHaveLength(1);
    expect(mockDb.statements.filter(isDiscovery)).toHaveLength(1);
    expect(open()).toBe(0); // no provisioning session held after the cycle
  });

  it('with nothing pending: ZERO statements and no open session between sweeps; the sweep backs off 300 s → 600 s → 1 200 s (cap)', async () => {
    await start();
    let seen = mockDb.statements.length;
    for (const gap of [SWEEP, 2 * SWEEP, MAX_SWEEP, MAX_SWEEP]) {
      await tick(gap - 1);
      expect(mockDb.statements.length).toBe(seen); // not one statement while idle
      expect(open()).toBe(0); // and no session held
      await tick(1);
      expect(mockDb.statements.length).toBeGreaterThan(seen); // the sweep ran on time
      expect(open()).toBe(0); // and closed its session again
      seen = mockDb.statements.length;
    }
    expect(nextSweepDelayMs(SWEEP, MAX_SWEEP, 1)).toBe(SWEEP);
    expect(nextSweepDelayMs(SWEEP, MAX_SWEEP, 2)).toBe(2 * SWEEP);
    expect(nextSweepDelayMs(SWEEP, MAX_SWEEP, 9)).toBe(MAX_SWEEP);
  });

  it('the cheap check: an idle sweep reads one fingerprint row, never the 295-name ledger or the 165 KB function body', async () => {
    await start();
    const before = mockDb.statements.length;
    await tick(SWEEP);
    const sweep = mockDb.statements.slice(before);
    expect(sweep.filter(isFingerprint)).toHaveLength(1);
    expect(sweep.filter((s) => s === LEDGER_READ)).toHaveLength(0);
    expect(sweep.filter(isBodyRead)).toHaveLength(0);
    expect(sweep.filter(isDiscovery)).toHaveLength(1);
  });

  it('a wake (the API job after the commit) runs a cycle at once and builds the pending workspace', async () => {
    await start();
    mockDb.pending = [WS_A];
    handle!.wake();
    await tick(0);
    expect(provisionWorkspaceSchema).toHaveBeenCalledWith(expect.anything(), WS_A, undefined);
    expect(mockDb.pending).toEqual([]);
    expect(open()).toBe(0);
  });

  it('wakes that arrive during a cycle are coalesced into ONE follow-up cycle (which picks up the second request)', async () => {
    await start();
    let release!: () => void;
    mockDb.hold = new Promise<void>((r) => (release = r));
    mockDb.pending = [WS_A];
    handle!.wake();
    await tick(0); // cycle 1 is now building WS_A (held)
    const discoveries = () => mockDb.statements.filter(isDiscovery).length;
    const during = discoveries();
    mockDb.pending = [WS_A, WS_B];
    handle!.wake();
    handle!.wake();
    handle!.wake();
    release();
    await tick(0);
    expect(discoveries()).toBe(during + 1); // exactly one follow-up cycle for three wakes
    expect((provisionWorkspaceSchema as jest.Mock).mock.calls.map((c) => c[1])).toEqual([WS_A, WS_B]);
  });

  it('the safety sweep picks up a request whose wake was lost', async () => {
    await start();
    mockDb.pending = [WS_B]; // committed, but no wake ever arrived (Redis down at publish time)
    await tick(SWEEP - 1);
    expect(provisionWorkspaceSchema).not.toHaveBeenCalled();
    await tick(1);
    expect(provisionWorkspaceSchema).toHaveBeenCalledWith(expect.anything(), WS_B, undefined);
  });

  it('ABUSE: an incompatible schema (ledger ahead of this code) is still refused: no lock, no discovery, nothing built; it stays refused on the fingerprint alone', async () => {
    mockDb.ledger = [...EXPECTED, 'NewerRelease1799999999999'];
    mockDb.pending = [WS_A];
    await start();
    expect(errors.join('\n')).toMatch(/workspace provisioning: skipped, Refusing to start the provisioner process: the migration ledger is AHEAD/);
    expect(mockDb.statements.some(isDiscovery)).toBe(false);
    expect(mockDb.statements.some((s) => s.includes('pg_try_advisory_lock'))).toBe(false);
    const before = mockDb.statements.length;
    handle!.wake();
    await tick(0);
    const again = mockDb.statements.slice(before);
    expect(again.filter(isFingerprint)).toHaveLength(1); // unchanged database: the cached refusal, not a full re-read
    expect(again.some((s) => s === LEDGER_READ || isBodyRead(s) || isDiscovery(s))).toBe(false);
    expect(provisionWorkspaceSchema).not.toHaveBeenCalled();
    expect(open()).toBe(0);
  });

  it('ABUSE: a changed provision_workspace body (a different hash, same literal) re-runs the full check; an unknown body is refused', async () => {
    await start();
    mockDb.prosrc = `${BODY} -- edited`;
    let before = mockDb.statements.length;
    handle!.wake();
    await tick(0);
    let cycle = mockDb.statements.slice(before);
    expect(cycle.filter(isBodyRead)).toHaveLength(1); // the fingerprint changed: the full check read the body again
    expect(cycle.filter((s) => s === LEDGER_READ)).toHaveLength(1);
    expect(cycle.filter(isDiscovery)).toHaveLength(1); // still this code's module: compatible

    mockDb.prosrc = `BEGIN RETURN 'db:provision_workspace@SomeoneElsesBody1799999999999'; END`;
    mockDb.pending = [WS_A];
    before = mockDb.statements.length;
    handle!.wake();
    await tick(0);
    cycle = mockDb.statements.slice(before);
    expect(cycle.filter(isBodyRead)).toHaveLength(1);
    expect(cycle.some(isDiscovery)).toBe(false);
    expect(errors.join('\n')).toMatch(/provision_workspace\(uuid\) carries an app_version this code does not know/);
    expect(provisionWorkspaceSchema).not.toHaveBeenCalled();
  });

  it('ABUSE: a missing migration (ledger behind this code) changes the fingerprint and is refused by the full check', async () => {
    await start();
    mockDb.ledger = EXPECTED.slice(0, -1);
    mockDb.pending = [WS_A];
    const before = mockDb.statements.length;
    handle!.wake();
    await tick(0);
    const cycle = mockDb.statements.slice(before);
    expect(cycle.filter((s) => s === LEDGER_READ)).toHaveLength(1);
    expect(cycle.some(isDiscovery)).toBe(false);
    expect(errors.join('\n')).toMatch(/1 migration\(s\) are not applied: Workspaces1786000000200/);
    expect(provisionWorkspaceSchema).not.toHaveBeenCalled();

    // Restored: the next cycle runs the full check again, passes, and provisioning resumes.
    mockDb.ledger = [...EXPECTED];
    handle!.wake();
    await tick(0);
    expect(provisionWorkspaceSchema).toHaveBeenCalledWith(expect.anything(), WS_A, undefined);
  });

  it('shutdown: no sweep after beginShutdown, and close() leaves no timer and no session', async () => {
    await start();
    runtime.beginShutdown();
    const before = mockDb.statements.length;
    await tick(MAX_SWEEP * 2);
    handle!.wake();
    await tick(0);
    expect(mockDb.statements.length).toBe(before);
    await handle!.close();
    expect(open()).toBe(0);
    expect(jest.getTimerCount()).toBe(0);
  });
});
