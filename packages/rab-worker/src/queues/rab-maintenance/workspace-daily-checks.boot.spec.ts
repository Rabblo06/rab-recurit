/**
 * Part C4: the Worker no longer provisions; the start-up identity gate of the old provisioning boot step stays with the
 * daily checks. Idle-quiet D, security review F3 of #383: the Worker retries startWorkspaceDailyCheckLoops in-process, so
 * a failed identity session (or its SET ROLE) must close the client it opened, and register no loop.
 */
const mockClients = { created: 0, ended: 0, failFirst: 0, cannotSet: false };

// The injected PostgreSQL helpers (main.ts binds the real ones): every identity session is counted.
const fakePg = {
  clientConfig: () => ({}),
  probeSessionAffinity: async () => ({ pidA: 1, pidB: 2 }),
  createClient: () => {
    mockClients.created += 1;
    return {
      on: () => undefined,
      connect: async () => {
        if (mockClients.failFirst > 0) {
          mockClients.failFirst -= 1;
          throw Object.assign(new Error('connect ECONNREFUSED'), { code: 'ECONNREFUSED' });
        }
      },
      query: async (sql: string) => {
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
import { ProvisioningIdentityError, startWorkspaceDailyCheckLoops } from './workspace-daily-checks.loops';

const logger = { log: () => undefined, warn: () => undefined, error: () => undefined };

function start(registered: string[]) {
  const runtime = { every: (loop: { name: string }) => void registered.push(loop.name), isShuttingDown: false };
  return startWorkspaceDailyCheckLoops({ pg: fakePg, endpoint: 'primary', runtime: runtime as never, logger, actAsCrewflow: true });
}

describe('startWorkspaceDailyCheckLoops: the start-up identity gate (C4) under the in-process retry (F3)', () => {
  beforeEach(() => Object.assign(mockClients, { created: 0, ended: 0, failFirst: 0, cannotSet: false }));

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
});
