/**
 * Part C4: the Worker no longer provisions; the start-up identity gate of the old provisioning boot step stays with the
 * daily checks. Idle-quiet D, security review F3 of #383: the Worker retries startWorkspaceDailyCheckLoops in-process, so
 * a failed identity session (or its SET ROLE) must close the client it opened, and register no loop.
 */
const mockClients = { created: 0, ended: 0, failFirst: 0, cannotSet: false, requests: [] as Array<Record<string, unknown>>, sent: [] as string[] };

// The injected PostgreSQL helpers (main.ts binds the real ones): every identity session is counted.
const fakePg = {
  clientConfig: () => ({}),
  probeSessionAffinity: async () => ({ pidA: 1, pidB: 2 }),
  createClient: (request: DailyChecksConnectionRequest) => {
    mockClients.created += 1;
    mockClients.requests.push({ ...request });
    return {
      on: () => undefined,
      connect: async () => {
        if (mockClients.failFirst > 0) {
          mockClients.failFirst -= 1;
          throw Object.assign(new Error('connect ECONNREFUSED'), { code: 'ECONNREFUSED' });
        }
      },
      query: async (sql: string) => {
        mockClients.sent.push(sql);
        if (sql.includes('can_set')) return { rows: [{ who: 'crewflow_owner', superuser: false, can_set: !mockClients.cannotSet }] };
        return { rows: [{ who: 'crewflow' }] };
      },
      end: async () => void (mockClients.ended += 1),
    } as never;
  },
};
jest.mock('./workspace-core-orphans.job', () => ({ runWorkspaceCoreOrphanCycle: jest.fn() }));
jest.mock('./workspace-schema-drift.job', () => ({ runWorkspaceSchemaDriftCycle: jest.fn() }));

import { retryTransientBootStep } from '../../core/runtime/boot-supervisor';
import { DailyChecksConnectionRequest, ProvisioningIdentityError, startWorkspaceDailyCheckLoops } from './workspace-daily-checks.loops';

const logger = { log: () => undefined, warn: () => undefined, error: () => undefined };

function start(registered: string[]) {
  const runtime = { every: (loop: { name: string }) => void registered.push(loop.name), isShuttingDown: false };
  return startWorkspaceDailyCheckLoops({ pg: fakePg, endpoint: 'primary', runtime: runtime as never, logger, actAsCrewflow: true });
}

describe('startWorkspaceDailyCheckLoops: the start-up identity gate (C4) under the in-process retry (F3)', () => {
  beforeEach(() => Object.assign(mockClients, { created: 0, ended: 0, failFirst: 0, cannotSet: false, requests: [], sent: [] }));

  it('after N transient connection failures: one session per attempt, every one ended, loops registered once', async () => {
    mockClients.failFirst = 3;
    const registered: string[] = [];
    const delays: number[] = [];
    await retryTransientBootStep('workspace daily checks', () => start(registered), { sleep: async (ms) => void delays.push(ms), log: () => undefined });
    expect(delays).toEqual([1_000, 2_000, 4_000]);
    expect(mockClients.created).toBe(4);
    expect(mockClients.ended).toBe(4); // the identity session is short-lived: ended after the gate, also on failure
    expect(registered).toEqual(['workspace schema drift', 'workspace core orphans']);
  });

  it('a login that cannot act as crewflow is refused at start-up (ProvisioningIdentityError), its session ended, no loop registered', async () => {
    mockClients.cannotSet = true;
    const registered: string[] = [];
    await expect(start(registered)).rejects.toThrow(ProvisioningIdentityError);
    expect(mockClients.ended).toBe(1);
    expect(registered).toEqual([]);
  });

  it('actAsCrewflow false (tests driving the loops by hand): no identity session at start-up', async () => {
    const registered: string[] = [];
    const runtime = { every: (loop: { name: string }) => void registered.push(loop.name), isShuttingDown: false };
    await startWorkspaceDailyCheckLoops({ pg: fakePg, endpoint: 'primary', runtime: runtime as never, logger, actAsCrewflow: false });
    expect(mockClients.created).toBe(0);
    expect(registered).toEqual(['workspace schema drift', 'workspace core orphans']);
  });

  describe('H144 option (ii): the core-orphan check session is pinned, and the start-up gate checks the pin once', () => {
    const READ = "SELECT pg_catalog.current_setting('search_path') AS search_path";
    type Loop = { name: string; run: () => Promise<unknown> };
    const startPinned = (loops: Loop[], assertPinned: (label: string, query: (sql: string) => Promise<unknown>) => Promise<unknown>) => {
      const runtime = { every: (loop: Loop) => void loops.push(loop), isShuttingDown: false };
      return startWorkspaceDailyCheckLoops({ pg: fakePg, endpoint: 'primary', runtime: runtime as never, logger, actAsCrewflow: true, orphanSearchPathPin: { assertPinned } });
    };

    it('opens ONE extra session exactly as the loop does (orphans, pinned, SET ROLE first), runs the check on it, ends it, then registers the loops', async () => {
      const checked: Array<{ label: string; rows: unknown }> = [];
      const loops: Loop[] = [];
      await startPinned(loops, async (label, query) => void checked.push({ label, rows: await query(READ) }));
      expect(mockClients.created).toBe(2); // the identity session + the orphan-check session
      expect(mockClients.ended).toBe(2);
      expect(mockClients.requests[1]).toEqual({ endpoint: 'primary', purpose: 'orphans', sessionAffinity: true, statementTimeoutMs: 5_000, queryTimeoutMs: 5_000, pinnedSearchPath: true });
      expect(checked.map((c) => c.label)).toEqual(['the Worker core-orphan check session']);
      // On that session: the SET ROLE gate first, then the one read.
      expect(mockClients.sent.slice(-4)).toEqual([expect.stringContaining('can_set'), 'SET ROLE crewflow', 'SELECT current_user::text AS who', READ]);
      expect(loops.map((l) => l.name)).toEqual(['workspace schema drift', 'workspace core orphans']);
    });

    it('the loop opens its orphan-check sessions pinned too', async () => {
      const { runWorkspaceCoreOrphanCycle } = jest.requireMock('./workspace-core-orphans.job') as { runWorkspaceCoreOrphanCycle: jest.Mock };
      runWorkspaceCoreOrphanCycle.mockImplementation(async (open: () => unknown) => (open(), { checked: 0, findings: [], errors: [] }));
      const loops: Loop[] = [];
      await startPinned(loops, async () => undefined);
      await loops.find((l) => l.name === 'workspace core orphans')!.run();
      expect(mockClients.requests.at(-1)).toEqual({ endpoint: 'primary', purpose: 'orphans', sessionAffinity: true, statementTimeoutMs: 60_000, pinnedSearchPath: true });
    });

    it('a session without the pin is refused at start-up: the error propagates, the session is ended, no loop registered', async () => {
      const refusal = Object.assign(new Error('the Worker core-orphan check session: the session search_path is "public", not "pg_catalog,pg_temp".'), { name: 'RuntimeSearchPathPinError' });
      const loops: Loop[] = [];
      await expect(startPinned(loops, async () => Promise.reject(refusal))).rejects.toBe(refusal);
      expect(mockClients.ended).toBe(mockClients.created);
      expect(loops).toEqual([]);
    });

    it('without the pin option (option N): no extra session, and the loop sessions are not pinned', async () => {
      const { runWorkspaceCoreOrphanCycle } = jest.requireMock('./workspace-core-orphans.job') as { runWorkspaceCoreOrphanCycle: jest.Mock };
      runWorkspaceCoreOrphanCycle.mockImplementation(async (open: () => unknown) => (open(), { checked: 0, findings: [], errors: [] }));
      const loops: Loop[] = [];
      const runtime = { every: (loop: Loop) => void loops.push(loop), isShuttingDown: false };
      await startWorkspaceDailyCheckLoops({ pg: fakePg, endpoint: 'primary', runtime: runtime as never, logger, actAsCrewflow: true });
      expect(mockClients.created).toBe(1);
      expect(mockClients.sent).not.toContain(READ);
      await loops.find((l) => l.name === 'workspace core orphans')!.run();
      expect(mockClients.requests.at(-1)).toEqual({ endpoint: 'primary', purpose: 'orphans', sessionAffinity: true, statementTimeoutMs: 60_000 });
    });
  });
});
