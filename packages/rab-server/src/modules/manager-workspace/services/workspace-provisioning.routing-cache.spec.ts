import { NotFoundException } from '@nestjs/common';

import { WorkspaceProvisioningService } from './workspace-provisioning.service';

/**
 * C2 (owner decision TO-5): a provisioning attempt that changed the registry lifecycle (READY, or a retry that ended FAILED)
 * clears that workspace's cached schema resolution AFTER its transaction committed; nothing is cleared when nothing
 * committed (DEFERRED, a refusal) or nothing changed (ALREADY_READY).
 */
const ctx = { organisationId: '00000000-0000-4000-8000-0000000000aa', workspaceId: null, userId: '00000000-0000-4000-8000-0000000000bb', role: 'manager' };
const WS = '00000000-0000-4000-8000-0000000000cc';

function harness(workspace: { schemaStatus: string; subdomain: string } | null, outcome: 'READY' | 'FAILED' | 'throw' = 'READY') {
  const order: string[] = [];
  const manager = {
    findOne: async () => workspace,
    query: async (sql: string) => {
      if (sql.includes('org_active')) return [{ org_active: true, account_status: 'active' }];
      if (sql.includes('core.provision_workspace')) {
        if (outcome === 'throw') throw Object.assign(new Error('connection lost'), { code: '08006' });
        return [{ outcome }];
      }
      if (sql.includes('schema_last_error')) return [{ schema_last_error: 'X' }];
      return [];
    },
  };
  const tenantContext = {
    runInTenantContext: async (_ctx: unknown, fn: (m: unknown) => Promise<unknown>) => {
      const value = await fn(manager);
      order.push('committed');
      return value;
    },
  };
  const workspaceMetadataCache = { invalidate: jest.fn(async (id: string) => void order.push(`routing:${id}`)) };
  const service = new WorkspaceProvisioningService(
    tenantContext as never,
    { record: async () => undefined } as never,
    { invalidate: async () => undefined } as never,
    { invalidateLabels: async () => undefined } as never,
    workspaceMetadataCache as never,
  );
  return { service, order, invalidate: workspaceMetadataCache.invalidate };
}

describe('WorkspaceProvisioningService → workspace routing cache (C2)', () => {
  const saved = process.env.CREWFLOW_TEST_DEFER_SERVER_PROVISIONING;
  beforeAll(() => delete process.env.CREWFLOW_TEST_DEFER_SERVER_PROVISIONING);
  afterAll(() => {
    if (saved !== undefined) process.env.CREWFLOW_TEST_DEFER_SERVER_PROVISIONING = saved;
  });

  it.each(['READY', 'FAILED'] as const)('%s: clears this workspace once, after the commit', async (outcome) => {
    const h = harness({ schemaStatus: 'CREATING', subdomain: 'acme' }, outcome);
    await expect(h.service.provisionOwnWorkspace(ctx, WS)).resolves.toBe(outcome);
    expect(h.invalidate).toHaveBeenCalledTimes(1);
    expect(h.order).toEqual(['committed', `routing:${WS}`]);
  });

  it('ALREADY_READY (nothing changed), DEFERRED (rolled back) and a 404 refusal: nothing is cleared', async () => {
    const ready = harness({ schemaStatus: 'READY', subdomain: 'acme' });
    await expect(ready.service.provisionOwnWorkspace(ctx, WS)).resolves.toBe('ALREADY_READY');
    const deferred = harness({ schemaStatus: 'FAILED', subdomain: 'acme' }, 'throw');
    await expect(deferred.service.provisionOwnWorkspace(ctx, WS)).resolves.toBe('DEFERRED');
    const foreign = harness(null);
    await expect(foreign.service.provisionOwnWorkspace(ctx, WS)).rejects.toBeInstanceOf(NotFoundException);
    for (const h of [ready, deferred, foreign]) expect(h.invalidate).not.toHaveBeenCalled();
  });
});
