import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { WORKSPACE_MEMBER_DIRECTORY_FUNCTION_SQL } from './admin-member-directory-sql';
import {
  R4_CREWFLOW_TABLES_REACHED_BY_SECURE_DEFINERS,
  R4_LATER_ADDITION_READERS_SQL,
  R4_REVIEWED_LATER_ADDITION_PAIRS,
  R4_REVIEWED_LATER_ADDITION_TABLES,
  R4_TABLES_SQL,
  secureOwnerInvariantViolations,
} from './secure-owner-invariants';
import {
  EXPECTED_MEMBER_DIRECTORY_ROLE_VIEW_FUNCTION,
  MEMBER_DIRECTORY_ROLE_VIEW_DOWN_SQL,
  MEMBER_DIRECTORY_ROLE_VIEW_UP_SQL,
  memberDirectoryRoleViewPreflightProblems,
  memberDirectoryRoleViewStateProblems,
  ROLE_VIEW_CHECK_BLOCK,
  WORKSPACE_MEMBER_DIRECTORY_PREVIOUS_FUNCTION_SQL,
  WORKSPACE_MEMBER_DIRECTORY_ROLE_VIEW_FUNCTION_SQL,
} from './workspace-member-directory-role-view-sql';

/**
 * WorkspaceMemberDirectoryRoleView1786723700000 (owner decision 103, SQL §62) without a database: the new body is the frozen
 * AdminMemberDirectory body plus exactly one block, placed after the membership check and before anything is read; the
 * block is exactly the SQL the owner approved; down() restores the previous body byte for byte; the pre-flight and the
 * post-condition report every difference. The SQL against real PostgreSQL is in member-directory.integration.spec.ts.
 */
const flat = (s: string) => s.replace(/\s+/g, ' ').trim();

/** §62 as sent to and approved by the owner (2026-12-09). Any change here needs a new owner review. */
const APPROVED_BLOCK = `  IF EXISTS (SELECT 1 FROM core.user_permission_override upo JOIN core.permission op ON op.id = upo.permission_id
              WHERE upo.user_id = core.current_uid() AND upo.organisation_id = core.current_org()
                AND op.key = 'role.view' AND upo.effect = 'revoke')
     OR NOT (EXISTS (SELECT 1 FROM core.user_permission_override upo JOIN core.permission op ON op.id = upo.permission_id
                      WHERE upo.user_id = core.current_uid() AND upo.organisation_id = core.current_org()
                        AND op.key = 'role.view' AND upo.effect = 'grant')
             OR EXISTS (SELECT 1 FROM core.user_role ur JOIN core.role r ON r.id = ur.role_id
                          JOIN core.role_permission rp ON rp.role_id = ur.role_id
                          JOIN core.permission p ON p.id = rp.permission_id
                         WHERE ur.user_id = core.current_uid() AND ur.organisation_id = core.current_org()
                           AND r.organisation_id = core.current_org() AND p.key = 'role.view')) THEN
    RAISE EXCEPTION 'role.view required' USING ERRCODE = '42501';
  END IF;
`;

describe('WorkspaceMemberDirectoryRoleView SQL (decision 103)', () => {
  it('the inserted block is exactly the owner-approved SQL', () => {
    expect(ROLE_VIEW_CHECK_BLOCK).toBe(APPROVED_BLOCK);
  });

  it('up() is the grant, then the function; down() is the previous function, then the revoke', () => {
    expect(MEMBER_DIRECTORY_ROLE_VIEW_UP_SQL).toEqual([
      'GRANT SELECT ON core.user_permission_override TO rab_secure_owner',
      WORKSPACE_MEMBER_DIRECTORY_ROLE_VIEW_FUNCTION_SQL,
    ]);
    expect(MEMBER_DIRECTORY_ROLE_VIEW_DOWN_SQL).toEqual([
      WORKSPACE_MEMBER_DIRECTORY_PREVIOUS_FUNCTION_SQL,
      'REVOKE SELECT ON core.user_permission_override FROM rab_secure_owner',
    ]);
  });

  it('the new body is the previous body plus the block and nothing else (CREATE OR REPLACE keeps owner, definer and ACL)', () => {
    expect(WORKSPACE_MEMBER_DIRECTORY_ROLE_VIEW_FUNCTION_SQL.startsWith('CREATE OR REPLACE FUNCTION core.workspace_member_directory(')).toBe(true);
    const withoutBlock = WORKSPACE_MEMBER_DIRECTORY_ROLE_VIEW_FUNCTION_SQL.replace(APPROVED_BLOCK, '');
    expect(withoutBlock).toBe(WORKSPACE_MEMBER_DIRECTORY_PREVIOUS_FUNCTION_SQL);
    expect(WORKSPACE_MEMBER_DIRECTORY_PREVIOUS_FUNCTION_SQL).toBe(
      WORKSPACE_MEMBER_DIRECTORY_FUNCTION_SQL.replace('CREATE FUNCTION core.workspace_member_directory(', 'CREATE OR REPLACE FUNCTION core.workspace_member_directory('),
    );
    expect(flat(WORKSPACE_MEMBER_DIRECTORY_ROLE_VIEW_FUNCTION_SQL)).toContain('RETURNS jsonb LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp');
    // No ownership, grant or setting change rides along inside the function statement.
    expect(WORKSPACE_MEMBER_DIRECTORY_ROLE_VIEW_FUNCTION_SQL).not.toMatch(/\b(GRANT|REVOKE|OWNER TO|SECURITY INVOKER)\b/);
  });

  it('the check runs after the membership check and before the pagination check, the directory setting and the read', () => {
    const fn = flat(WORKSPACE_MEMBER_DIRECTORY_ROLE_VIEW_FUNCTION_SQL);
    const membership = fn.indexOf("RAISE EXCEPTION 'Active workspace membership required'");
    const roleView = fn.indexOf("RAISE EXCEPTION 'role.view required' USING ERRCODE = '42501'");
    const paging = fn.indexOf("RAISE EXCEPTION 'Invalid pagination'");
    const on = fn.indexOf("PERFORM pg_catalog.set_config('rab.member_directory', 'on', true);");
    const read = fn.lastIndexOf('FROM core.workspace_membership m JOIN core."user" u'); // the first occurrence is the membership check
    expect([membership, roleView, paging, on, read].every((i) => i > 0)).toBe(true);
    expect(membership < roleView && roleView < paging && paging < on && on < read).toBe(true);
    expect(fn.match(/role\.view required/g)).toHaveLength(1);
  });

  it('the check is pinned to the bound user and organisation, revoke before grant before role', () => {
    const block = flat(APPROVED_BLOCK);
    expect(block.match(/upo\.user_id = core\.current_uid\(\) AND upo\.organisation_id = core\.current_org\(\)/g)).toHaveLength(2);
    expect(block).toContain('ur.user_id = core.current_uid() AND ur.organisation_id = core.current_org() AND r.organisation_id = core.current_org()');
    expect(block.indexOf("upo.effect = 'revoke'")).toBeLessThan(block.indexOf("upo.effect = 'grant'"));
    expect(block.indexOf("upo.effect = 'grant'")).toBeLessThan(block.indexOf('core.user_role ur'));
  });

  it('R4: the three tables the block reads are reviewed later additions bound to this function only; role and user_role stay frozen', () => {
    const fn = 'core.workspace_member_directory(pg_catalog.text, pg_catalog.int4, pg_catalog.int4)';
    expect(R4_REVIEWED_LATER_ADDITION_PAIRS).toEqual([
      { fn, table: 'permission' },
      { fn, table: 'role_permission' },
      { fn, table: 'user_permission_override' },
    ]);
    expect(R4_REVIEWED_LATER_ADDITION_TABLES).toEqual(['permission', 'role_permission', 'user_permission_override']);
    for (const t of R4_REVIEWED_LATER_ADDITION_TABLES) expect(R4_CREWFLOW_TABLES_REACHED_BY_SECURE_DEFINERS).not.toContain(t);
    for (const t of ['role', 'user_role']) expect(R4_CREWFLOW_TABLES_REACHED_BY_SECURE_DEFINERS).toContain(t);
    expect(R4_LATER_ADDITION_READERS_SQL).toContain("c.relname IN ('permission', 'role_permission', 'user_permission_override')");
    expect(R4_LATER_ADDITION_READERS_SQL).toContain("p.proowner = 'rab_secure_owner'::regrole");
  });

  it('R4 diff: before this migration (fresh install) and after it both pass; any other table, or another function naming a later addition, still fails', async () => {
    const fn = R4_REVIEWED_LATER_ADDITION_PAIRS[0].fn;
    const run = (r4: string[], readers: Array<{ fn: string; relname: string }> = []) =>
      secureOwnerInvariantViolations(async (sql) =>
        sql === R4_TABLES_SQL ? r4.map((relname) => ({ relname })) : sql === R4_LATER_ADDITION_READERS_SQL ? readers : [],
      ).then((lines) => lines.filter((l) => l.startsWith('r4-')));
    const frozen = [...R4_CREWFLOW_TABLES_REACHED_BY_SECURE_DEFINERS];
    const reviewed = R4_REVIEWED_LATER_ADDITION_TABLES.map((relname) => ({ fn, relname }));
    expect(await run(frozen)).toEqual([]);
    expect(await run([...frozen, ...R4_REVIEWED_LATER_ADDITION_TABLES], reviewed)).toEqual([]);
    expect(await run([...frozen, 'shift'])).toEqual(['r4-table-added|shift|not in the reviewed list']);
    expect(await run(frozen.filter((t) => t !== 'role'))).toEqual(['r4-table-removed|role|reviewed list is stale']);
    // The allowance is per (function, table): a second rab_secure_owner function naming role_permission still fails.
    const other = 'core.some_other_definer()';
    expect(await run([...frozen, 'role_permission'], [{ fn, relname: 'role_permission' }, { fn: other, relname: 'role_permission' }])).toEqual([
      `r4-table-added|role_permission|${other} names it; only its reviewed function may (R4_REVIEWED_LATER_ADDITION_PAIRS)`,
    ]);
  });

  it('the pre-flight refuses missing objects, a re-run and an undo of nothing', () => {
    const ok = { workspace_fn: true, tables: true, roles: 2, has_check: false };
    expect(memberDirectoryRoleViewPreflightProblems(ok, 'up')).toEqual([]);
    expect(memberDirectoryRoleViewPreflightProblems(undefined, 'up')).toEqual(['cannot read the catalog']);
    expect(memberDirectoryRoleViewPreflightProblems({ ...ok, workspace_fn: false }, 'up')).toHaveLength(1);
    expect(memberDirectoryRoleViewPreflightProblems({ ...ok, tables: false }, 'up')).toHaveLength(1);
    expect(memberDirectoryRoleViewPreflightProblems({ ...ok, roles: 1 }, 'up')).toHaveLength(1);
    expect(memberDirectoryRoleViewPreflightProblems({ ...ok, has_check: true }, 'up')).toEqual(['the role.view check is already present']);
    expect(memberDirectoryRoleViewPreflightProblems(ok, 'down')).toEqual(['the role.view check is not present (nothing to undo)']);
    expect(memberDirectoryRoleViewPreflightProblems({ ...ok, has_check: true }, 'down')).toEqual([]);
  });

  it('the post-condition reports any change of owner, definer, volatility, search_path or ACL, the check and the grant', () => {
    const up = { function: EXPECTED_MEMBER_DIRECTORY_ROLE_VIEW_FUNCTION, has_check: true, secure_owner_reads_overrides: true };
    expect(memberDirectoryRoleViewStateProblems(up, 'up')).toEqual([]);
    expect(memberDirectoryRoleViewStateProblems({ ...up, has_check: false, secure_owner_reads_overrides: false }, 'down')).toEqual([]);
    expect(memberDirectoryRoleViewStateProblems(undefined, 'up')).toHaveLength(1);
    for (const drift of [
      EXPECTED_MEMBER_DIRECTORY_ROLE_VIEW_FUNCTION.replace('owner=rab_secure_owner', 'owner=crewflow'),
      EXPECTED_MEMBER_DIRECTORY_ROLE_VIEW_FUNCTION.replace('definer=true', 'definer=false'),
      EXPECTED_MEMBER_DIRECTORY_ROLE_VIEW_FUNCTION.replace('volatile=v', 'volatile=s'),
      EXPECTED_MEMBER_DIRECTORY_ROLE_VIEW_FUNCTION.replace('pg_catalog, pg_temp', 'public'),
      `${EXPECTED_MEMBER_DIRECTORY_ROLE_VIEW_FUNCTION}+PUBLIC:EXECUTE`,
    ]) {
      expect(memberDirectoryRoleViewStateProblems({ ...up, function: drift }, 'up')).toHaveLength(1);
    }
    expect(memberDirectoryRoleViewStateProblems({ ...up, has_check: false }, 'up')).toHaveLength(1);
    expect(memberDirectoryRoleViewStateProblems({ ...up, secure_owner_reads_overrides: false }, 'up')).toHaveLength(1);
    expect(memberDirectoryRoleViewStateProblems(up, 'down')).toHaveLength(2);
  });

  it('the migration runs in one transaction with search_path pinned, checks state, then the secure-owner invariants', () => {
    const source = readFileSync(join(__dirname, 'migrations', '1786723700000-WorkspaceMemberDirectoryRoleView.ts'), 'utf8');
    expect(source).toContain('isTransactionActive');
    expect(source).toContain(`SELECT pg_catalog.set_config('search_path', 'pg_catalog, pg_temp', true)`);
    expect(source).toContain('secureOwnerInvariantViolations');
    expect(source.indexOf('MEMBER_DIRECTORY_ROLE_VIEW_PREFLIGHT_SQL)')).toBeLessThan(source.indexOf('for (const sql of statements)'));
    expect(source.indexOf('for (const sql of statements)')).toBeLessThan(source.indexOf('MEMBER_DIRECTORY_ROLE_VIEW_STATE_SQL)'));
  });
});
