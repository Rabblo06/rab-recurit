import { Logger } from '@nestjs/common';

import { CoreEntityCacheService } from '../entity-cache/core-entity-cache.service';
import { WorkspaceMetadataCacheService } from '../entity-cache/workspace-metadata-cache.service';
import { OrganisationSuspensionService } from './organisation-suspension.service';

/**
 * C2 (owner decision TO-5): organisation suspension clears the workspace routing cache (every workspace, the routing epoch)
 * AFTER its transaction commits, awaited, and a Redis failure never fails the suspension. The real-Redis, two-replica proof
 * is __tests__/integration/workspace-routing-every-replica.integration.spec.ts.
 */
const ORG = '00000000-0000-4000-8000-0000000000a1';
const ADMIN = { userId: '00000000-0000-4000-8000-0000000000b1', organisationId: '00000000-0000-4000-8000-0000000000c1', sessionId: 's-1' };
const STATUS = { organisationId: ORG, suspended: true };

function harness(opts: { transaction?: () => Promise<unknown>; workspaceMetadataCache?: unknown } = {}) {
  const order: string[] = [];
  const tenantContext = {
    runInTenantContext: jest.fn(async () => {
      order.push('transaction:start');
      const value = opts.transaction ? await opts.transaction() : STATUS;
      order.push('transaction:committed');
      return value;
    }),
  };
  const hostResolver = { invalidateAll: jest.fn(async () => void order.push('host-labels')) };
  const workspaceMetadataCache = opts.workspaceMetadataCache ?? {
    invalidateAll: jest.fn(async () => void order.push('workspace-routing')),
    invalidate: jest.fn(),
  };
  const service = new OrganisationSuspensionService(
    tenantContext as never,
    { record: jest.fn() } as never,
    { assertRecentStepUp: jest.fn(async () => undefined) } as never,
    { bumpOrganisation: jest.fn() } as never,
    { isPlatformAdmin: jest.fn(async () => true) } as never,
    { revokeAllForOrganisation: jest.fn() } as never,
    hostResolver as never,
    workspaceMetadataCache as never,
  );
  return { service, order, workspaceMetadataCache: workspaceMetadataCache as { invalidateAll: jest.Mock; invalidate: jest.Mock } };
}

describe('OrganisationSuspensionService → workspace routing cache (C2)', () => {
  let warn: jest.SpyInstance;
  beforeEach(() => {
    warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
  });
  afterEach(() => warn.mockRestore());

  it('suspend: clears every workspace routing entry once, AFTER the transaction committed (awaited before returning)', async () => {
    const h = harness();
    await expect(h.service.suspend(ADMIN, ORG, { reason: 'abuse case', confirmSlug: 'org' })).resolves.toBe(STATUS);
    expect(h.workspaceMetadataCache.invalidateAll).toHaveBeenCalledTimes(1);
    expect(h.order).toEqual(['transaction:start', 'transaction:committed', 'host-labels', 'workspace-routing']);
  });

  it('suspend refused or rolled back: nothing is cleared (no write committed)', async () => {
    const rolledBack = harness({ transaction: async () => Promise.reject(new Error('serialization failure')) });
    await expect(rolledBack.service.suspend(ADMIN, ORG, { reason: 'abuse case', confirmSlug: 'org' })).rejects.toThrow('serialization failure');
    expect(rolledBack.workspaceMetadataCache.invalidateAll).not.toHaveBeenCalled();

    const inspecting = harness();
    await expect(inspecting.service.suspend({ ...ADMIN, inspectedBy: 'someone' } as never, ORG, { reason: 'abuse case', confirmSlug: 'org' })).rejects.toMatchObject({
      response: { code: 'INSPECT_READ_ONLY' },
    });
    expect(inspecting.workspaceMetadataCache.invalidateAll).not.toHaveBeenCalled();
  });

  it('Redis down: the suspension still succeeds, the failed clear is logged (never silent)', async () => {
    const env = { get: (key: string) => ({ NODE_ENV: 'test', WORKSPACE_METADATA_CACHE_ENABLED: true, CORE_ENTITY_CACHE_ENABLED: false })[key as 'NODE_ENV'] };
    const deadRedis = { client: { get: async () => Promise.reject(new Error('ECONNREFUSED')), incr: async () => Promise.reject(new Error('ECONNREFUSED')) } };
    const real = new WorkspaceMetadataCacheService(env as never, new CoreEntityCacheService(env as never, deadRedis as never));
    const h = harness({ workspaceMetadataCache: real });
    await expect(h.service.suspend(ADMIN, ORG, { reason: 'abuse case', confirmSlug: 'org' })).resolves.toBe(STATUS);
    expect(warn).toHaveBeenCalledWith(expect.stringMatching(/INVALIDATE failed for workspace_schema_map:all after 3 attempts/));
  });

  it('reactivate: no routing clear (the cache holds only READY resolutions; lifting a suspension cannot make one wrong)', async () => {
    const h = harness();
    await h.service.reactivate(ADMIN, ORG, { reason: 'resolved' });
    expect(h.workspaceMetadataCache.invalidateAll).not.toHaveBeenCalled();
    expect(h.workspaceMetadataCache.invalidate).not.toHaveBeenCalled();
  });
});
