import { ManagerProfile } from '../../manager/entities/manager-profile.entity';
import { ManagerWorkspace } from '../entities/manager-workspace.entity';
import { ManagerWorkspaceService } from './manager-workspace.service';
import { WorkspaceProvisioningWakeService } from '../../../engine/core-modules/workspace-provisioning-wake/workspace-provisioning-wake.service';
import { bullmqJobOptionsOf } from '../../../engine/worker-shared/queue-registry';
import {
  WORKSPACE_PROVISIONING_QUEUE_NAME,
  WORKSPACE_PROVISIONING_WAKE_DELAY_MS,
  WORKSPACE_PROVISIONING_WAKE_JOB_NAME,
} from '../../../engine/worker-shared/workspace-provisioning-wake.contract';

const mockStandardSync = jest.fn(async () => ({ objectsInserted: 25, objectsUpdated: 0, fieldsInserted: 344, fieldsUpdated: 0, optionsInserted: 0, optionsUpdated: 0 }));
jest.mock('../../../engine/metadata/standard-objects/standard-objects-new-workspace', () => ({ syncStandardObjectsForNewWorkspace: (...a: unknown[]) => mockStandardSync(...(a as [])) }));

/**
 * Idle-quiet G (no database; an UNREACHABLE Redis whose `add` is replaced): creating a workspace wakes the Worker's
 * provisioning cycle only AFTER the creating transaction's outermost commit; a rollback publishes nothing. The job carries
 * ids only, both server-derived (the session's organisation, the committed row's id), on the registry's queue and options.
 */
const UNREACHABLE = 'redis://127.0.0.1:1';
const ORG = '11111111-1111-4111-8111-111111111111';
const USER = '22222222-2222-4222-8222-222222222222';
const WS = '33333333-3333-4333-8333-333333333333';

type Sub = { afterTransactionCommit: (e: { queryRunner: unknown }) => unknown; afterTransactionRollback: (e: { queryRunner: unknown }) => unknown };
const flush = () => new Promise((r) => setImmediate(r));

function harness(options: { failAfterSave?: boolean; existing?: { schemaStatus: string } } = {}) {
  const wake = new WorkspaceProvisioningWakeService({ get: (key: string) => (key === 'REDIS_URL' ? UNREACHABLE : undefined) } as never);
  const internals = wake as unknown as { queue: { add: jest.Mock }; connection: unknown };
  const realAdd = internals.queue.add;
  const realConnection = internals.connection;
  const add = jest.fn(async (..._args: unknown[]) => undefined);
  internals.queue.add = add;
  internals.connection = { status: 'ready' };

  const subscribers: Sub[] = [];
  const runner = { isReleased: false, isTransactionActive: false };
  const existing = options.existing ? { id: WS, organisationId: ORG, ownerUserId: USER, name: 'Acme', subdomain: 'acme', ...options.existing } : null;
  const manager = {
    queryRunner: runner,
    connection: { subscribers },
    findOne: jest.fn(async (entity: unknown) => {
      if (entity === ManagerProfile) return { id: 'profile-1', userId: USER };
      if (entity === ManagerWorkspace) return existing;
      return null;
    }),
    findOneByOrFail: jest.fn(async () => existing ?? { id: WS, schemaStatus: 'CREATING' }),
    create: jest.fn((_entity: unknown, values: Record<string, unknown>) => ({ id: WS, ...values })),
    save: jest.fn(async (row: Record<string, unknown>) => row),
    update: jest.fn(async () => undefined),
    query: jest.fn(async (sql: string) => (sql.includes('org_active') ? [{ org_active: true, account_status: 'active' }] : undefined)),
  };
  // The tenant transaction: open, run the work, then commit (outermost) or roll back exactly as TypeORM broadcasts it.
  let transactions = 0;
  const tenantContext = {
    runInTenantContext: jest.fn(async (_ctx: unknown, fn: (m: unknown) => Promise<unknown>) => {
      transactions += 1;
      runner.isTransactionActive = true;
      try {
        const result = await fn(manager);
        runner.isTransactionActive = false;
        subscribers.forEach((s) => s.afterTransactionCommit({ queryRunner: runner }));
        return result;
      } catch (error) {
        runner.isTransactionActive = false;
        subscribers.forEach((s) => s.afterTransactionRollback({ queryRunner: runner }));
        throw error;
      }
    }),
  };
  const auditService = {
    record: jest.fn(async () => {
      if (options.failAfterSave) throw new Error('audit write failed');
    }),
  };
  const service = new ManagerWorkspaceService(
    tenantContext as never,
    { assignOwnWorkspace: jest.fn(async () => undefined) } as never,
    auditService as never,
    { checkAvailability: jest.fn(async () => ({ available: true, normalized: 'acme', reserved: false })) } as never,
    {} as never,
    {} as never,
    { provisionOwnWorkspace: jest.fn(async () => 'DEFERRED' as const) } as never,
    undefined,
    undefined,
    wake,
  );
  const destroy = async () => {
    internals.queue.add = realAdd;
    internals.connection = realConnection;
    await wake.onModuleDestroy();
  };
  return { service, add, destroy, transactions: () => transactions, manager };
}

const ctx = { organisationId: ORG, workspaceId: null, userId: USER, role: '' };

describe('Idle-quiet G: ManagerWorkspaceService wakes the provisioning Worker after the commit, never on rollback', () => {
  it('a new workspace: exactly one wake, after the outermost commit, ids only, delayed, on the registry queue and options', async () => {
    const h = harness();
    try {
      await h.service.create(ctx, { name: 'Acme', subdomain: 'acme' });
      await flush();
      expect(h.add).toHaveBeenCalledTimes(1);
      const [name, data, opts] = h.add.mock.calls[0] as [string, Record<string, unknown>, Record<string, unknown>];
      expect(name).toBe(WORKSPACE_PROVISIONING_WAKE_JOB_NAME);
      expect(data).toEqual({ organisationId: ORG, workspaceId: WS });
      expect(opts).toEqual({ ...bullmqJobOptionsOf(WORKSPACE_PROVISIONING_QUEUE_NAME), delay: WORKSPACE_PROVISIONING_WAKE_DELAY_MS, jobId: expect.stringMatching(new RegExp(`^workspace-provisioning\\.${WS}\\.\\d+$`)) });
    } finally {
      await h.destroy();
    }
  });

  it('nothing is published before the commit (the work inside the transaction never reaches Redis)', async () => {
    const h = harness();
    try {
      // Every statement the creating transaction sends after the row is saved sees no published wake yet.
      const seen: number[] = [];
      const query = h.manager.query.getMockImplementation()!;
      h.manager.query.mockImplementation(async (sql: string) => {
        if (h.manager.save.mock.calls.length > 0) seen.push(h.add.mock.calls.length);
        return query(sql);
      });
      await h.service.create(ctx, { name: 'Acme', subdomain: 'acme' });
      await flush();
      expect(seen.length).toBeGreaterThan(0);
      expect(Math.max(...seen)).toBe(0);
      expect(h.add).toHaveBeenCalledTimes(1);
    } finally {
      await h.destroy();
    }
  });

  it('ABUSE: a create that rolls back (a later step in the same transaction fails) publishes nothing', async () => {
    const h = harness({ failAfterSave: true });
    try {
      await expect(h.service.create(ctx, { name: 'Acme', subdomain: 'acme' })).rejects.toThrow('audit write failed');
      await flush();
      expect(h.manager.save).toHaveBeenCalled(); // the row was written inside the transaction, then rolled back
      expect(h.add).not.toHaveBeenCalled();
    } finally {
      await h.destroy();
    }
  });

  it('a resume re-POST of a workspace still CREATING / FAILED re-requests it (one wake after commit); a READY one does not', async () => {
    for (const [schemaStatus, wakes] of [
      ['CREATING', 1],
      ['FAILED', 1],
      ['READY', 0],
    ] as const) {
      const h = harness({ existing: { schemaStatus } });
      try {
        await h.service.create(ctx, { name: 'Acme', subdomain: 'acme' });
        await flush();
        expect([schemaStatus, h.add.mock.calls.length]).toEqual([schemaStatus, wakes]);
        if (wakes) expect(h.add.mock.calls[0]![1]).toEqual({ organisationId: ORG, workspaceId: WS });
      } finally {
        await h.destroy();
      }
    }
  });

  it('a refused job (an organisation that is not a UUID) is logged and never registered, and never fails the request path', () => {
    const wake = new WorkspaceProvisioningWakeService({ get: () => UNREACHABLE } as never);
    try {
      const manager = { queryRunner: { isReleased: false, isTransactionActive: true }, connection: { subscribers: [] } } as never;
      expect(wake.afterCommit(manager, { organisationId: 'org-1', workspaceId: WS })).toBe(false);
      expect(wake.afterCommit(manager, { organisationId: ORG, workspaceId: WS })).toBe(true);
      // Outside an open transaction there is no commit to wait for: nothing is registered.
      expect(wake.afterCommit({ queryRunner: undefined, connection: { subscribers: [] } } as never, { organisationId: ORG, workspaceId: WS })).toBe(false);
    } finally {
      void wake.onModuleDestroy();
    }
  });
});
