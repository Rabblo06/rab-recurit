import { NotFoundException } from '@nestjs/common';

import { Permission, Role } from '../../../engine/core-modules/identity/entities';
import { AuthContext } from '../../../engine/core-modules/tenant/auth-context.interface';
import { AppsInventoryService } from '../services/apps-inventory.service';

/**
 * Apps inventory: real records under the caller's current rules; refused gates are count 0 (never an error that says
 * more); resources Crewflow does not have are `available: false` with count 0 (never an invented number); custom logic
 * functions are the caller's own only.
 */
const CTX: AuthContext = { organisationId: 'org-a', workspaceId: 'ws-a', userId: 'user-a', role: '', sessionId: 'sid-a' };

function setup(opts: { roleView?: boolean; ai?: boolean; functions?: boolean; held?: string[]; orgAdminScope?: boolean } = {}) {
  const roles = [
    { id: 'r-sys', key: 'manager', name: 'Manager', description: null, isSystem: true, assignableToAgents: false, workspaceId: null },
    { id: 'r-custom', key: 'custom_rota', name: 'Rota lead', description: 'Rotas', isSystem: false, assignableToAgents: false, workspaceId: 'ws-a' },
    { id: 'r-other-ws', key: 'custom_other', name: 'Other', description: null, isSystem: false, assignableToAgents: false, workspaceId: 'ws-b' },
    { id: 'r-agent', key: 'custom_agent', name: 'Agent', description: null, isSystem: false, assignableToAgents: true, workspaceId: 'ws-a' },
  ];
  const manager = {
    query: jest.fn(async (sql: string) => {
      if (sql.includes('navigation_layout')) return [{ items: [{ id: 's1', kind: 'object', label: 'Shifts' }, { id: 'bad' }] }];
      if (sql.includes('user_role')) return [{ role_id: 'r-custom', count: '3' }];
      return [];
    }),
    find: jest.fn(async (entity: unknown) =>
      entity === Role ? roles : entity === Permission ? [{ key: 'ai.use', description: 'Use AI' }, { key: 'manager.manage', description: null }, { key: 'payroll.approve', description: null }] : [],
    ),
  };
  const tenantContext = { runInTenantContext: jest.fn((_ctx: AuthContext, fn: (m: unknown) => unknown) => fn(manager)) };
  const permissions = {
    userHasPermissionTx: jest.fn(async () => opts.roleView ?? true),
    effectivePermissionsTx: jest.fn(async () => new Set(opts.held ?? ['ai.use', 'manager.manage'])),
    orgAdminScopeAllowedTx: jest.fn(async () => opts.orgAdminScope ?? false),
  };
  const aiAccess = { assertAvailable: jest.fn(async () => (opts.ai === false ? Promise.reject(new NotFoundException()) : undefined)) };
  const aiSkills = { listForChat: jest.fn(async () => [{ name: 'shift-filling', label: 'Shift filling', description: 'Fill shifts' }]) };
  const aiTools = { permittedCatalogue: jest.fn(async () => [{ name: 'list_shifts', label: 'List shifts', summary: 'Shifts in a range' }]) };
  const logicFunctions = { list: jest.fn(async () => ({ total: 1, items: [{ id: 'f1', name: 'gross-pay' }] })) };
  const logicFunctionAccess = { isAvailable: jest.fn(async () => opts.functions ?? true) };
  const service = new AppsInventoryService(
    tenantContext as never,
    permissions as never,
    aiAccess as never,
    aiSkills as never,
    aiTools as never,
    logicFunctions as never,
    logicFunctionAccess as never,
  );
  return { service, manager, tenantContext, permissions, aiAccess, aiSkills, aiTools, logicFunctions };
}

describe('AppsInventoryService: standard', () => {
  it('views, view fields, page layouts and page layout tabs do not exist in Crewflow: available false, count 0', async () => {
    const { service } = setup();
    const view = await service.standard(CTX);
    for (const key of ['views', 'viewFields', 'pageLayouts', 'pageLayoutTabs']) {
      expect(view.resources.find((r) => r.key === key)).toEqual({ key, section: 'interface', available: false, count: 0, items: [], unavailableReason: 'not_in_crewflow' });
    }
  });

  it('counts the caller’s own navigation items (malformed entries skipped) as read-only rows', async () => {
    const { service, manager } = setup();
    const nav = (await service.standard(CTX)).resources.find((r) => r.key === 'navigationItems')!;
    expect(nav).toMatchObject({ available: true, count: 1, items: [{ key: 's1', label: 'Shifts', href: null }] });
    const call = manager.query.mock.calls.find(([sql]) => String(sql).includes('navigation_layout')) as unknown as [string, unknown[]];
    expect(call[1]).toEqual(['org-a', 'ws-a', 'user-a']);
  });

  it('AI skills and tools: listed only through the AI gates; a refused gate is count 0, not an error', async () => {
    const ok = await setup().service.standard(CTX);
    expect(ok.resources.find((r) => r.key === 'aiSkills')).toMatchObject({ count: 1, items: [{ key: 'shift-filling', href: '/settings/ai?tab=skills' }] });
    expect(ok.resources.find((r) => r.key === 'aiTools')).toMatchObject({ count: 1, items: [{ key: 'list_shifts', href: '/settings/ai?tab=tools' }] });
    const refused = setup({ ai: false });
    const view = await refused.service.standard(CTX);
    expect(view.resources.find((r) => r.key === 'aiSkills')).toMatchObject({ available: true, count: 0, unavailableReason: 'not_permitted' });
    expect(view.resources.find((r) => r.key === 'aiTools')).toMatchObject({ count: 0, unavailableReason: 'not_permitted' });
    expect(refused.aiSkills.listForChat).not.toHaveBeenCalled();
    expect(refused.aiTools.permittedCatalogue).not.toHaveBeenCalled();
  });

  it('permission flags need role.view', async () => {
    expect((await setup().service.standard(CTX)).resources.find((r) => r.key === 'permissionFlags')).toMatchObject({ count: 3, items: [{ key: 'ai.use' }, { key: 'manager.manage' }, { key: 'payroll.approve' }] });
    expect((await setup({ roleView: false }).service.standard(CTX)).resources.find((r) => r.key === 'permissionFlags')).toMatchObject({ count: 0, unavailableReason: 'not_permitted' });
  });

  it('H80 item 5: each flag says whether the caller holds it, from the effective set; manager.manage only with its effective scope', async () => {
    const flags = (await setup().service.standard(CTX)).resources.find((r) => r.key === 'permissionFlags')!;
    expect(flags.items.map((i) => [i.key, i.allowed])).toEqual([
      ['ai.use', true],
      ['manager.manage', false],
      ['payroll.approve', false],
    ]);
    const scoped = (await setup({ orgAdminScope: true }).service.standard(CTX)).resources.find((r) => r.key === 'permissionFlags')!;
    expect(scoped.items.find((i) => i.key === 'manager.manage')?.allowed).toBe(true);
  });

  it('ABUSE: without role.view no flag and no effective set is read', async () => {
    const refused = setup({ roleView: false });
    await refused.service.standard(CTX);
    expect(refused.permissions.effectivePermissionsTx).not.toHaveBeenCalled();
  });

  it('no organisation or workspace, or an Admin Inspect session: 404', async () => {
    const { service } = setup();
    await expect(service.standard({ ...CTX, workspaceId: null })).rejects.toBeInstanceOf(NotFoundException);
    await expect(service.custom({ ...CTX, inspectedBy: 'admin' })).rejects.toBeInstanceOf(NotFoundException);
  });
});

describe('AppsInventoryService: custom', () => {
  it('logic functions are the caller’s own (LogicFunctionService.list); roles are this workspace’s custom member roles; defaults separate', async () => {
    const { service, logicFunctions } = setup();
    const view = await service.custom(CTX);
    expect(logicFunctions.list).toHaveBeenCalledWith(CTX);
    expect(view.logicFunctions).toEqual({ available: true, count: 1, items: [{ id: 'f1', name: 'gross-pay' }] });
    expect(view.roles).toEqual({
      available: true,
      count: 1,
      items: [{ key: 'r-custom', label: 'Rota lead', description: 'Rotas', href: '/settings/workspace/members/roles/r-custom', assignedUserCount: 3 }],
    });
    expect(view.defaultRoles).toEqual({ available: true, count: 1 });
  });

  it('a caller who fails the AI gates sees no functions (count 0); without role.view no roles', async () => {
    const s = setup({ functions: false, roleView: false });
    const view = await s.service.custom(CTX);
    expect(view.logicFunctions).toEqual({ available: false, count: 0, items: [] });
    expect(s.logicFunctions.list).not.toHaveBeenCalled();
    expect(view.roles).toEqual({ available: false, count: 0, items: [] });
  });

  it('H78 / BUG-032 (layer 3): the role list and the holder counts name the SESSION organisation in the query', async () => {
    const { service, manager } = setup();
    await service.custom(CTX);
    expect(manager.find).toHaveBeenCalledWith(Role, { where: { organisationId: 'org-a' }, order: { name: 'ASC' } });
    const [sql, params] = manager.query.mock.calls.find(([q]) => String(q).includes('user_role')) as unknown as [string, unknown[]];
    expect(sql).toMatch(/JOIN core\.workspace_membership m ON m\.user_id = ur\.user_id AND m\.workspace_id = \$1 AND m\.status = 'active' AND m\.organisation_id = \$2\s+WHERE ur\.organisation_id = \$2\s+GROUP BY ur\.role_id/);
    expect(params).toEqual(['ws-a', 'org-a']);
  });

  it('overview totals are sums of the visible counts only', async () => {
    const view = await setup().service.overview(CTX);
    // navigation 1 + skills 1 + tools 1 + permission flags 3
    expect(view).toEqual({ standard: { count: 1 + 1 + 1 + 3 }, custom: { count: 2 } });
  });
});
