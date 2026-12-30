import { NotFoundException } from '@nestjs/common';
import { DataSource, EntityManager, FindManyOptions } from 'typeorm';

import { Organisation, Role } from '../entities';
import { roleScope } from '../services/role.service';

/**
 * H78 workspace follow-up (SQL-REVIEW §114, owner H84 "approve exactly as written"): pins the SQL text TypeORM generates
 * from `roleScope` to the six §114 C.1 / C.2 "After" strings, verbatim, so any change to the helper or its callers that
 * changes the statement fails here and goes back to the owner. No database: a DataSource is built (never initialised,
 * never connected) only so TypeORM can generate the statement. The select list is replaced by `<columns>`, as in §114;
 * everything after it (FROM, WHERE, ORDER BY, LIMIT, FOR UPDATE) and the bound parameters are compared exactly.
 */
describe('roleScope SQL pin (SQL-REVIEW §114, H78)', () => {
  const ORG = '11111111-1111-4111-8111-111111111111';
  const WS = '33333333-3333-4333-8333-333333333333';
  const ROLE_ID = '44444444-4444-4444-8444-444444444444';

  let manager: EntityManager;

  beforeAll(async () => {
    const ds = new DataSource({ type: 'postgres', entities: [Role, Organisation] });
    // buildMetadatas() is what initialize() runs before connecting; it is protected, so it is reached through a cast.
    await (ds as unknown as { buildMetadatas(): Promise<void> }).buildMetadatas();
    manager = ds.manager;
  });

  /** The statement EntityManager.find / findOne would send: the same alias (the entity name) and the same options. */
  function generated(options: FindManyOptions<Role>): { sql: string; params: unknown[] } {
    const [sql, params] = manager.createQueryBuilder(Role, 'Role').setFindOptions(options).getQueryAndParameters();
    const head = 'SELECT ';
    const from = ' FROM "core"."role" "Role"';
    expect(sql.startsWith(head)).toBe(true);
    expect(sql.indexOf(from)).toBeGreaterThan(head.length);
    return { sql: `SELECT <columns>${sql.slice(sql.indexOf(from))}`, params };
  }

  const listOrder = { isSystem: 'DESC', name: 'ASC' } as const;
  const lookup = (workspaceId: string | null, lock: boolean): FindManyOptions<Role> => ({
    where: roleScope({ id: ROLE_ID }, ORG, workspaceId),
    take: 1,
    ...(lock ? { lock: { mode: 'pessimistic_write' as const } } : {}),
  });

  // §114 C.1 `RoleService.list()`.
  it('C.1 list, session has a workspace', () => {
    expect(generated({ where: roleScope({}, ORG, WS), order: listOrder })).toEqual({
      sql: 'SELECT <columns> FROM "core"."role" "Role" WHERE (((("Role"."organisation_id" = $1) AND ("Role"."workspace_id" IS NULL))) OR ((("Role"."organisation_id" = $2) AND ("Role"."workspace_id" = $3)))) ORDER BY "Role"."is_system" DESC, "Role"."name" ASC',
      params: [ORG, ORG, WS],
    });
  });

  it('C.1 list, no workspace in the session', () => {
    expect(generated({ where: roleScope({}, ORG, null), order: listOrder })).toEqual({
      sql: 'SELECT <columns> FROM "core"."role" "Role" WHERE (("Role"."organisation_id" = $1) AND ("Role"."workspace_id" IS NULL)) ORDER BY "Role"."is_system" DESC, "Role"."name" ASC',
      params: [ORG],
    });
  });

  // §114 C.2 `RoleService.loadRoleTx` (get / getDefinition without a lock; update / delete with FOR UPDATE).
  it('C.2 lookup, session has a workspace', () => {
    expect(generated(lookup(WS, false))).toEqual({
      sql: 'SELECT <columns> FROM "core"."role" "Role" WHERE (((("Role"."id" = $1) AND ("Role"."organisation_id" = $2) AND ("Role"."workspace_id" IS NULL))) OR ((("Role"."id" = $3) AND ("Role"."organisation_id" = $4) AND ("Role"."workspace_id" = $5)))) LIMIT 1',
      params: [ROLE_ID, ORG, ROLE_ID, ORG, WS],
    });
  });

  it('C.2 lookup FOR UPDATE, session has a workspace', () => {
    expect(generated(lookup(WS, true))).toEqual({
      sql: 'SELECT <columns> FROM "core"."role" "Role" WHERE (((("Role"."id" = $1) AND ("Role"."organisation_id" = $2) AND ("Role"."workspace_id" IS NULL))) OR ((("Role"."id" = $3) AND ("Role"."organisation_id" = $4) AND ("Role"."workspace_id" = $5)))) LIMIT 1 FOR UPDATE',
      params: [ROLE_ID, ORG, ROLE_ID, ORG, WS],
    });
  });

  it('C.2 lookup, no workspace in the session', () => {
    expect(generated(lookup(null, false))).toEqual({
      sql: 'SELECT <columns> FROM "core"."role" "Role" WHERE (("Role"."id" = $1) AND ("Role"."organisation_id" = $2) AND ("Role"."workspace_id" IS NULL)) LIMIT 1',
      params: [ROLE_ID, ORG],
    });
  });

  it('C.2 lookup FOR UPDATE, no workspace in the session', () => {
    expect(generated(lookup(null, true))).toEqual({
      sql: 'SELECT <columns> FROM "core"."role" "Role" WHERE (("Role"."id" = $1) AND ("Role"."organisation_id" = $2) AND ("Role"."workspace_id" IS NULL)) LIMIT 1 FOR UPDATE',
      params: [ROLE_ID, ORG],
    });
  });

  // ABUSE (fail closed in the helper): TypeORM drops an empty/null/undefined where value, which would silently remove the
  // organisation predicate. roleScope refuses first, so the find options (and the statement) are never built.
  it.each([[''], [null], [undefined]])('ABUSE: organisationId %p is a 404 and no find / findOne runs', (organisationId) => {
    const find = jest.fn();
    const findOne = jest.fn();
    const m = { find, findOne } as unknown as EntityManager;
    expect(() => m.find(Role, { where: roleScope({}, organisationId, WS) })).toThrow(new NotFoundException('Role not found.'));
    expect(() => m.findOne(Role, { where: roleScope({ id: ROLE_ID }, organisationId, null), lock: { mode: 'pessimistic_write' } })).toThrow(NotFoundException);
    expect(find).not.toHaveBeenCalled();
    expect(findOne).not.toHaveBeenCalled();
  });
});
