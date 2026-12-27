import { EntityManager, IsNull } from 'typeorm';
import { ConflictException, NotFoundException } from '@nestjs/common';

import { AuthContext } from '../../../engine/core-modules/tenant/auth-context.interface';
import { RoleDefinitionDto } from '../dto/role-definition.dto';
import { Role } from '../entities';
import { RoleService } from '../services/role.service';

/**
 * BUG-032 / H78: RoleService's role list, role-by-id lookup, holder counts and holder list carry their own organisation
 * predicate (layer 3), not only the RLS policies on core.role / core.user_role / core.workspace_membership (layer 4). The
 * integration suite cannot tell the two layers apart (RLS already hides another organisation's rows), so this pins the
 * application-layer predicate itself, the same way SF-6 pins searchManagers: every statement filters on a bound value
 * that is exactly the caller's verified organisation, and a context with no organisation reads nothing.
 */
describe('RoleService organisation pin (BUG-032, H78)', () => {
  const ORG = '11111111-1111-4111-8111-111111111111';
  const WS = '33333333-3333-4333-8333-333333333333';
  const ROLE_ID = '44444444-4444-4444-8444-444444444444';
  const ctx = (over: Partial<AuthContext> = {}): AuthContext => ({ organisationId: ORG, workspaceId: WS, userId: '22222222-2222-4222-8222-222222222222', role: '', ...over });

  /** H78 (SQL-REVIEW §114): organisation-wide roles OR the caller's own workspace's, the role_tenant rule stated in the query. */
  const scoped = (base: Record<string, unknown>) => [{ ...base, workspaceId: IsNull() }, { ...base, workspaceId: WS }];

  const role = { id: ROLE_ID, organisationId: ORG, key: 'manager', name: 'Manager', isSystem: true, workspaceId: null, assignableToMembers: true, assignableToAgents: false } as Role;

  function harness() {
    const queries: Array<{ sql: string; params: unknown[] }> = [];
    const finds: Array<{ entity: unknown; options: Record<string, unknown> }> = [];
    const findOnes: Array<{ entity: unknown; options: Record<string, unknown> }> = [];
    const manager = {
      query: jest.fn(async (sql: string, params: unknown[]) => {
        queries.push({ sql, params });
        return [];
      }),
      find: jest.fn(async (entity: unknown, options: Record<string, unknown>) => {
        finds.push({ entity, options });
        return [role];
      }),
      findOne: jest.fn(async (entity: unknown, options: Record<string, unknown>) => {
        findOnes.push({ entity, options });
        return role;
      }),
    } as unknown as EntityManager;
    const tenantContext = { runInTenantContext: jest.fn(async (_ctx: AuthContext, fn: (m: EntityManager) => Promise<unknown>) => fn(manager)) };
    const permissions = { userHasPermissionTx: jest.fn(async () => true) };
    const memberRolePolicy = { permissionKeysTx: jest.fn(async () => []) };
    const stepUp = { assertRecentStepUp: jest.fn(async () => undefined) };
    const service = new RoleService(tenantContext as never, {} as never, {} as never, permissions as never, memberRolePolicy as never, stepUp as never);
    return { service, queries, finds, findOnes };
  }

  /** `<alias>.organisation_id = $n` is in the statement, and $n is bound to the caller's organisation. */
  function expectOrgPredicate(statement: { sql: string; params: unknown[] }, alias: string) {
    const match = new RegExp(`${alias}\\.organisation_id = \\$(\\d+)`).exec(statement.sql);
    expect(match).not.toBeNull();
    expect(statement.params[Number(match![1]) - 1]).toBe(ORG);
  }

  it('list(): the role read filters on the caller organisation', async () => {
    const { service, finds } = harness();
    await service.list(ctx());
    expect(finds).toHaveLength(1);
    expect(finds[0]!.entity).toBe(Role);
    expect(finds[0]!.options.where).toEqual(scoped({ organisationId: ORG }));
  });

  it('list(): the holder-count statement filters user_role (WHERE) and workspace_membership (JOIN) on the caller organisation', async () => {
    const { service, queries } = harness();
    await service.list(ctx());
    const counts = queries.filter((q) => q.sql.includes('count(DISTINCT ur.user_id)'));
    expect(counts).toHaveLength(1);
    const statement = counts[0]!;
    expectOrgPredicate(statement, 'ur');
    expectOrgPredicate(statement, 'm');
    // user_role's predicate is in the WHERE clause, not the select list.
    expect(statement.sql.slice(statement.sql.indexOf('WHERE'))).toMatch(/^WHERE ur\.organisation_id = \$\d+/);
  });

  it('get(): the role lookup and the holder list both filter on the caller organisation', async () => {
    const { service, findOnes, queries } = harness();
    await service.get(ctx(), ROLE_ID);
    expect(findOnes).toHaveLength(1);
    expect(findOnes[0]!.options.where).toEqual(scoped({ id: ROLE_ID, organisationId: ORG }));
    const holders = queries.filter((q) => q.sql.includes('JOIN core."user" u'));
    expect(holders).toHaveLength(1);
    expectOrgPredicate(holders[0]!, 'ur');
    expectOrgPredicate(holders[0]!, 'm');
    expect(holders[0]!.sql).toMatch(/WHERE ur\.role_id = \$1 AND ur\.organisation_id = \$\d+/);
  });

  it('getDefinition(): the role lookup filters on the caller organisation', async () => {
    const { service, findOnes } = harness();
    await service.getDefinition(ctx(), ROLE_ID);
    expect(findOnes[0]!.options.where).toEqual(scoped({ id: ROLE_ID, organisationId: ORG }));
  });

  // update() / delete(): the locked (FOR UPDATE) lookup. The fixture is a system role, so each then stops with a 409
  // after the lookup; the lookup itself is what is pinned here.
  const dto = { name: 'Renamed', assignableToMembers: true, readAllObjects: false, objects: [] } as unknown as RoleDefinitionDto;
  const locked = { where: scoped({ id: ROLE_ID, organisationId: ORG }), lock: { mode: 'pessimistic_write' } };

  it('update(): the locked role lookup filters on the caller organisation', async () => {
    const { service, findOnes } = harness();
    await expect(service.update(ctx(), ROLE_ID, dto)).rejects.toBeInstanceOf(ConflictException);
    expect(findOnes).toHaveLength(1);
    expect(findOnes[0]!.options).toEqual(locked);
  });

  it('delete(): the locked role lookup filters on the caller organisation', async () => {
    const { service, findOnes } = harness();
    await expect(service.delete(ctx(), ROLE_ID)).rejects.toBeInstanceOf(ConflictException);
    expect(findOnes).toHaveLength(1);
    expect(findOnes[0]!.options).toEqual(locked);
  });

  it('fail closed: with no organisation, update() and delete() are a 404 with no role lookup', async () => {
    const { service, findOnes } = harness();
    await expect(service.update(ctx({ organisationId: null }), ROLE_ID, dto)).rejects.toBeInstanceOf(NotFoundException);
    await expect(service.delete(ctx({ organisationId: null }), ROLE_ID)).rejects.toBeInstanceOf(NotFoundException);
    expect(findOnes).toHaveLength(0);
  });

  it('fail closed: with no organisation in the context, list() reads no role and no count, and get() is a 404 with no read', async () => {
    const { service, finds, findOnes, queries } = harness();
    expect(await service.list(ctx({ organisationId: null }))).toEqual([]);
    expect(finds).toHaveLength(0);
    expect(queries).toHaveLength(0);
    await expect(service.get(ctx({ organisationId: null }), ROLE_ID)).rejects.toBeInstanceOf(NotFoundException);
    await expect(service.getDefinition(ctx({ organisationId: null }), ROLE_ID)).rejects.toBeInstanceOf(NotFoundException);
    expect(findOnes).toHaveLength(0);
  });

  // H78 workspace follow-up: with no workspace in the session, current_workspace() is NULL and RLS shows only the
  // organisation-wide roles; the query names exactly that, never "any workspace".
  it('H78: with no workspace in the session, list() and every lookup read organisation-wide roles only', async () => {
    const { service, finds, findOnes } = harness();
    const noWs = ctx({ workspaceId: null });
    await service.list(noWs);
    expect(finds[0]!.options.where).toEqual({ organisationId: ORG, workspaceId: IsNull() });
    await service.getDefinition(noWs, ROLE_ID);
    expect(findOnes[0]!.options.where).toEqual({ id: ROLE_ID, organisationId: ORG, workspaceId: IsNull() });
    await expect(service.update(noWs, ROLE_ID, dto)).rejects.toBeInstanceOf(ConflictException);
    expect(findOnes[1]!.options).toEqual({ where: { id: ROLE_ID, organisationId: ORG, workspaceId: IsNull() }, lock: { mode: 'pessimistic_write' } });
  });

  it('H78: the workspace branch is bound to the session workspace, and the organisation is in both branches', async () => {
    const { service, finds } = harness();
    await service.list(ctx());
    const where = finds[0]!.options.where as Array<Record<string, unknown>>;
    expect(where).toHaveLength(2);
    expect(where.every((w) => w.organisationId === ORG)).toBe(true);
    expect(where[1]!.workspaceId).toBe(WS);
  });
});
