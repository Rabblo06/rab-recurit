/**
 * Idle-quiet D, security review F3 of #383: the Worker retries startWorkspaceProvisioningLoops in-process, so a failed first
 * connection (or its SET ROLE) must close the client that attempt opened, and register no loop.
 */
const mockClients = { created: 0, closed: 0, failFirst: 0 };

jest.mock('@rab/server/database/postgres/index', () => ({
  pgClientConfig: () => ({}),
  probePgSessionAffinity: async () => ({ pidA: 1, pidB: 2 }),
  createPgClient: () => ({}),
}));
jest.mock('@rab/server/database/boot-checks/database-boot-gates', () => ({
  checkSchemaCompatibility: async () => ({ warnings: [] }),
  readSchemaCompatibilityFingerprint: async () => '1:aa:bb',
}));
jest.mock('./workspace-provisioning.job', () => ({ runWorkspaceProvisioningCycle: jest.fn() }));
jest.mock('./workspace-core-orphans.job', () => ({ runWorkspaceCoreOrphanCycle: jest.fn() }));
jest.mock('./workspace-schema-drift.job', () => ({ runWorkspaceSchemaDriftCycle: jest.fn() }));
jest.mock('../../core/database/reconnecting-pg-client', () => ({
  ReconnectingPgClient: class {
    constructor() {
      mockClients.created += 1;
    }
    async acquire() {
      if (mockClients.failFirst > 0) {
        mockClients.failFirst -= 1;
        throw Object.assign(new Error('connect ECONNREFUSED'), { code: 'ECONNREFUSED' });
      }
      return { query: async () => ({ rows: [] }) };
    }
    async close() {
      mockClients.closed += 1;
    }
  },
}));

import { retryTransientBootStep } from '../../core/runtime/boot-supervisor';
import { startWorkspaceProvisioningLoops } from './workspace-provisioning.loops';

describe('startWorkspaceProvisioningLoops under the in-process retry (F3)', () => {
  it('after N transient first-connection failures: one client per attempt, every failed one closed, loops registered once', async () => {
    mockClients.failFirst = 3;
    const registered: string[] = [];
    // Idle-quiet G: the provisioning cycle is started through runOnce (the start-up cycle), the daily loops through every.
    const runtime = {
      every: (loop: { name: string }) => void registered.push(loop.name),
      runOnce: async (loop: { name: string }) => (registered.push(loop.name), 'idle'),
      isShuttingDown: false,
    };
    const logger = { log: () => undefined, warn: () => undefined, error: () => undefined };
    const delays: number[] = [];
    const handle = await retryTransientBootStep(
      'workspace provisioning',
      () =>
        startWorkspaceProvisioningLoops({
          pg: {} as never,
          endpoint: 'primary',
          runtime: runtime as never,
          logger,
          intervalMs: 5_000,
          expectedMigrations: [],
          production: true,
          actAsCrewflow: false,
        }),
      { sleep: async (ms) => void delays.push(ms), log: () => undefined },
    );
    expect(delays).toEqual([1_000, 2_000, 4_000]);
    expect(mockClients.created).toBe(4);
    expect(mockClients.closed).toBe(3);
    expect(registered).toEqual(['workspace provisioning', 'workspace schema drift', 'workspace core orphans']);
    await handle.close();
    expect(mockClients.closed).toBe(4);
  });
});
