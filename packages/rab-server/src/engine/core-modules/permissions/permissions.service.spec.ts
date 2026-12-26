import { EntityManager } from 'typeorm';

import { TenantContextService } from '../tenant/tenant-context.service';
import { PermissionsService } from './permissions.service';

/**
 * §76a: the resolution (role grants, the CEO role's role-wide categories, revokes, grants) is ONE SQL function,
 * core.effective_permission_keys, proven against PostgreSQL in role-wide-categories.integration.spec.ts (T5-T7, T11) and
 * sc05-capabilities.integration.spec.ts. Here: the service sends exactly that one statement with the identity and the flag,
 * maps its answer, and never defaults to allow.
 */
function fakeManager(held: boolean): EntityManager & { query: jest.Mock } {
  return { query: jest.fn().mockResolvedValue([{ held }]) } as unknown as EntityManager & { query: jest.Mock };
}

function buildService(held: boolean) {
  const manager = fakeManager(held);
  const tenantContext = {
    runInTenantContext: jest.fn((_ctx, fn) => fn(manager)),
  } as unknown as TenantContextService;
  return { service: new PermissionsService(tenantContext), manager };
}

/**
 * Decision 101: the org-admin scope reads ONLY the caller's per-user override of manager.manage (overrideEffectTx, a query
 * builder over core.user_permission_override), never the role grant; `roleGrantCount` is what a role would grant, to prove
 * it is ignored.
 */
function overrideManager(overrideEffect: 'grant' | 'revoke' | undefined, roleGrantCount: number): EntityManager {
  const qb = {
    innerJoin: jest.fn().mockReturnThis(),
    where: jest.fn().mockReturnThis(),
    andWhere: jest.fn().mockReturnThis(),
    select: jest.fn().mockReturnThis(),
    getRawOne: jest.fn().mockResolvedValue(overrideEffect ? { effect: overrideEffect } : undefined),
    getCount: jest.fn().mockResolvedValue(roleGrantCount),
  };
  return { createQueryBuilder: jest.fn().mockReturnValue(qb) } as unknown as EntityManager;
}

function overrideService(overrideEffect: 'grant' | 'revoke' | undefined, roleGrantCount: number) {
  const manager = overrideManager(overrideEffect, roleGrantCount);
  const tenantContext = { runInTenantContext: jest.fn((_ctx, fn) => fn(manager)) } as unknown as TenantContextService;
  return new PermissionsService(tenantContext);
}

const ctx = { organisationId: 'org-1', workspaceId: null, userId: 'user-1', role: 'manager' };

describe('PermissionsService', () => {
  it('allows when the effective set (core.effective_permission_keys) holds the permission', async () => {
    const { service, manager } = buildService(true);
    await expect(service.userHasPermission(ctx, 'payroll.approve')).resolves.toBe(true);
    expect(manager.query).toHaveBeenCalledTimes(1);
    expect(manager.query.mock.calls[0][0]).toBe('SELECT EXISTS (SELECT 1 FROM core.effective_permission_keys($1) AS k WHERE k = $2) AS held');
    expect(manager.query.mock.calls[0][1]).toEqual(['user-1', 'payroll.approve']);
  });

  it('denies when the effective set does not hold it (a missing grant, or a revoke override)', async () => {
    const { service } = buildService(false);
    await expect(service.userHasPermission(ctx, 'payroll.approve')).resolves.toBe(false);
  });

  it('denies on an empty or malformed answer (never a default allow)', async () => {
    for (const rows of [[], [{}], [{ held: 'true' }], [{ held: null }]]) {
      const manager = { query: jest.fn().mockResolvedValue(rows) } as unknown as EntityManager;
      const tenantContext = { runInTenantContext: jest.fn((_ctx, fn) => fn(manager)) } as unknown as TenantContextService;
      await expect(new PermissionsService(tenantContext).userHasPermission(ctx, 'payroll.approve')).resolves.toBe(false);
    }
  });

  it('effectivePermissionsTx reads the same single definition in one statement', async () => {
    const manager = { query: jest.fn().mockResolvedValue([{ key: 'staff.view' }, { key: 'ai.use' }]) } as unknown as EntityManager & { query: jest.Mock };
    const keys = await new PermissionsService({} as TenantContextService).effectivePermissionsTx(manager, ctx);
    expect([...keys]).toEqual(['staff.view', 'ai.use']);
    expect(manager.query.mock.calls[0][0]).toBe('SELECT k AS key FROM core.effective_permission_keys($1) AS k');
    expect(manager.query.mock.calls[0][1]).toEqual(['user-1']);
  });

  it("resolves inside the caller's tenant context", async () => {
    const manager = fakeManager(true);
    const tenantContext = {
      runInTenantContext: jest.fn((boundCtx, fn) => fn(manager)),
    } as unknown as TenantContextService;
    const service = new PermissionsService(tenantContext);

    await service.userHasPermission(ctx, 'payroll.approve');

    expect(tenantContext.runInTenantContext).toHaveBeenCalledWith(ctx, expect.any(Function));
  });
});

describe('PermissionsService.assertPermissionTx (SF-2 layer-2 assert)', () => {
  it('resolves when the identity holds the flag in this transaction', async () => {
    const service = new PermissionsService({} as TenantContextService);
    await expect(service.assertPermissionTx(fakeManager(true), ctx, 'staff.view')).resolves.toBeUndefined();
  });

  it('throws ForbiddenException (403) with the default message when the flag is missing', async () => {
    const service = new PermissionsService({} as TenantContextService);
    await expect(service.assertPermissionTx(fakeManager(false), ctx, 'staff.view')).rejects.toMatchObject({ status: 403, message: 'Permission required.' });
  });

  it('a missing flag (for example a per-user revoke) denies with the caller message', async () => {
    const service = new PermissionsService({} as TenantContextService);
    await expect(service.assertPermissionTx(fakeManager(false), ctx, 'staff.edit', 'Editing staff is not permitted.')).rejects.toMatchObject({
      status: 403,
      message: 'Editing staff is not permitted.',
    });
  });

  it('a failing lookup propagates (never a default allow)', async () => {
    const manager = { query: jest.fn().mockRejectedValue(new Error('db down')) } as unknown as EntityManager;
    const service = new PermissionsService({} as TenantContextService);
    await expect(service.assertPermissionTx(manager, ctx, 'staff.view')).rejects.toThrow('db down');
  });
});

describe('PermissionsService org-admin scope (owner decision 101)', () => {
  const withWorkspace = { ...ctx, workspaceId: 'ws-1' };

  it('a caller bound to a workspace is unchanged: allowed with no query (the route flag is checked separately)', async () => {
    const manager = overrideManager(undefined, 0);
    const service = new PermissionsService({} as TenantContextService);
    await expect(service.orgAdminScopeAllowedTx(manager, withWorkspace)).resolves.toBe(true);
    await expect(service.assertOrgAdminScopeTx(manager, withWorkspace)).resolves.toBeUndefined();
    expect(manager.createQueryBuilder).not.toHaveBeenCalled();
  });

  it('ABUSE: a workspace-less caller holding manager.manage only through a role (the CEO default) → 404, never 403', async () => {
    const service = new PermissionsService({} as TenantContextService);
    await expect(service.orgAdminScopeAllowedTx(overrideManager(undefined, 1), ctx)).resolves.toBe(false);
    await expect(service.assertOrgAdminScopeTx(overrideManager(undefined, 1), ctx)).rejects.toMatchObject({ status: 404 });
  });

  it('ABUSE: a workspace-less caller with a revoke override → 404', async () => {
    const service = new PermissionsService({} as TenantContextService);
    await expect(service.assertOrgAdminScopeTx(overrideManager('revoke', 1), ctx)).rejects.toMatchObject({ status: 404 });
  });

  it('a workspace-less caller with an explicit per-user grant of manager.manage is allowed', async () => {
    const manager = overrideManager('grant', 0);
    const service = new PermissionsService({} as TenantContextService);
    await expect(service.assertOrgAdminScopeTx(manager, ctx)).resolves.toBeUndefined();
    const qb = (manager.createQueryBuilder as jest.Mock).mock.results[0]!.value as { andWhere: jest.Mock };
    expect(qb.andWhere).toHaveBeenCalledWith('p.key = :permission', { permission: 'manager.manage' });
  });

  it("the standalone form runs in the caller's tenant context, and a failing lookup propagates (never a default allow)", async () => {
    const service = overrideService('grant', 0);
    await expect(service.assertOrgAdminScope(ctx)).resolves.toBeUndefined();
    const failing = new PermissionsService({
      runInTenantContext: jest.fn((_c, fn) => fn({ createQueryBuilder: jest.fn(() => { throw new Error('db down'); }) })),
    } as unknown as TenantContextService);
    await expect(failing.assertOrgAdminScope(ctx)).rejects.toThrow('db down');
  });
});

describe('PermissionsService.displayHints: manager.manage reports its effective scope (decision 101, F5)', () => {
  const snap = (workspaceId: string | null) => ({ userId: 'user-1', organisationId: 'org-1', workspaceId, effectivePermissions: new Set(['manager.manage']) });

  it('a workspace-less caller holding manager.manage only through a role sees it as false', async () => {
    const service = overrideService(undefined, 1);
    const hints = await service.displayHints({ ...ctx, security: snap(null) } as never, ['manager.manage'] as const);
    expect(hints).toEqual({ 'manager.manage': false });
  });

  it('an explicit grant keeps it true; a workspace-bound caller is unchanged with no extra query', async () => {
    expect(await overrideService('grant', 0).displayHints({ ...ctx, security: snap(null) } as never, ['manager.manage'] as const)).toEqual({ 'manager.manage': true });
    const tenantContext = { runInTenantContext: jest.fn() } as unknown as TenantContextService;
    const bound = new PermissionsService(tenantContext);
    expect(await bound.displayHints({ ...ctx, workspaceId: 'ws-1', security: snap('ws-1') } as never, ['manager.manage'] as const)).toEqual({ 'manager.manage': true });
    expect(tenantContext.runInTenantContext).not.toHaveBeenCalled();
  });
});

describe('PermissionsService.displayHints (SC-05, GET /auth/capabilities)', () => {
  const flags = ['staff.view', 'payroll.approve', 'offer.send'] as const;
  const snapshot = (over: Partial<{ userId: string; organisationId: string; workspaceId: string | null }> = {}) => ({
    userId: 'user-1',
    organisationId: 'org-1',
    workspaceId: null,
    accountStatus: 'active' as never,
    mustResetPassword: false,
    roles: ['manager'],
    isPlatformAdmin: false,
    maintenanceModeEnabled: false,
    organisationSuspended: false,
    effectivePermissions: new Set(['staff.view', 'offer.send']),
    ...over,
  });
  function build(liveKeys: string[]) {
    const manager = { query: jest.fn().mockResolvedValue(liveKeys.map((key) => ({ key }))) } as unknown as EntityManager;
    const tenantContext = { runInTenantContext: jest.fn((_ctx, fn) => fn(manager)) } as unknown as TenantContextService;
    return { service: new PermissionsService(tenantContext), tenantContext, manager };
  }

  it('answers from the request snapshot of this identity: zero transactions, zero queries', async () => {
    const { service, tenantContext, manager } = build(['payroll.approve']);
    const hints = await service.displayHints({ ...ctx, security: snapshot() }, flags);
    expect(hints).toEqual({ 'staff.view': true, 'payroll.approve': false, 'offer.send': true });
    expect(Object.keys(hints)).toEqual([...flags]);
    expect(tenantContext.runInTenantContext).not.toHaveBeenCalled();
    expect(manager.query).not.toHaveBeenCalled();
  });

  it('Admin Inspect never uses the ADMIN snapshot: the target set is resolved in ONE transaction with ONE query', async () => {
    const { service, tenantContext, manager } = build(['payroll.approve']);
    const inspected = { ...ctx, inspectedBy: 'admin-1', security: snapshot({ userId: 'admin-1' }) };
    const hints = await service.displayHints(inspected, flags);
    expect(hints).toEqual({ 'staff.view': false, 'payroll.approve': true, 'offer.send': false });
    expect(tenantContext.runInTenantContext).toHaveBeenCalledTimes(1);
    expect(tenantContext.runInTenantContext).toHaveBeenCalledWith(inspected, expect.any(Function));
    expect(manager.query).toHaveBeenCalledTimes(1);
    expect((manager.query as jest.Mock).mock.calls[0][1]).toEqual(['user-1']);
  });

  it.each([
    ['another user', { userId: 'someone-else' }],
    ['another organisation', { organisationId: 'org-2' }],
    ['another workspace', { workspaceId: 'ws-2' }],
  ])('a snapshot of %s is never used (falls back to a live read of this identity)', async (_label, over) => {
    const { service, tenantContext } = build([]);
    const hints = await service.displayHints({ ...ctx, security: snapshot(over) }, flags);
    expect(hints).toEqual({ 'staff.view': false, 'payroll.approve': false, 'offer.send': false });
    expect(tenantContext.runInTenantContext).toHaveBeenCalledTimes(1);
  });

  it('no snapshot at all: one live transaction (fail closed to a live read, never a default allow)', async () => {
    const { service, tenantContext } = build(['staff.view']);
    await expect(service.displayHints(ctx, flags)).resolves.toEqual({ 'staff.view': true, 'payroll.approve': false, 'offer.send': false });
    expect(tenantContext.runInTenantContext).toHaveBeenCalledTimes(1);
  });

  it('a failing live read propagates (the endpoint errors; it never answers true)', async () => {
    const tenantContext = { runInTenantContext: jest.fn().mockRejectedValue(new Error('db down')) } as unknown as TenantContextService;
    await expect(new PermissionsService(tenantContext).displayHints(ctx, flags)).rejects.toThrow('db down');
  });
});
