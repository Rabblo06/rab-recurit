// sql-injection-reviewed-file: SQL definition / check module (database layer). Every interpolation is a code constant of this repository (function signatures, role names, the frozen previous function body); no request or row data reaches these templates. Reviewed 2026-12-09 (owner decision 103, §62).
import { WORKSPACE_MEMBER_DIRECTORY_FUNCTION_SQL, WORKSPACE_MEMBER_DIRECTORY_SIGNATURE } from './admin-member-directory-sql';

/**
 * SQL of migration WorkspaceMemberDirectoryRoleView1786723700000 (owner decision 103, 2026-12-09; SQL §62 approved as sent):
 * `core.workspace_member_directory` re-checks `role.view` INSIDE the SECURITY DEFINER function (layer 3), on top of the route
 * (PermissionGuard(ROLE_VIEW), layer 1) and MembersService.directory (layer 2). Before this, code running as the runtime
 * login that called the function directly with a Staff member's tenant context (an active member of the workspace, no
 * role.view) received every member's name and email: "Staff must not browse everyone."
 *
 *   - The function body is AdminMemberDirectory1786723400000's, unchanged, plus ONE block right after the active-membership
 *     check and before the pagination check: the same precedence as PermissionsService.userHasPermissionTx /
 *     effectivePermissionsTx (a `revoke` override denies, a `grant` override allows, otherwise a role visible under RLS must
 *     carry `role.view`), pinned to the bound organisation. Refused with 42501, the membership check's own code.
 *   - CREATE OR REPLACE keeps the owner (rab_secure_owner), SECURITY DEFINER, VOLATILE, search_path and ACL (EXECUTE
 *     crewflow_app only); the migration's post-condition asserts all of them.
 *   - GRANT SELECT ON core.user_permission_override TO rab_secure_owner: user_role, role_permission and permission are already
 *     readable by it (SecureOwnerRolePermissionSelectGrant1786710000000). The table's FORCE RLS select policy
 *     (organisation_id = core.current_org()) still applies to it.
 *   - (core.workspace_member_directory, permission | role_permission | user_permission_override) become
 *     R4_REVIEWED_LATER_ADDITION_PAIRS (secure-owner-invariants.ts): allowed for this function only, not required, so a fresh
 *     install's earlier migrations still pass (decision 103 a).
 *
 * down() restores the previous body exactly (CREATE OR REPLACE from the frozen AdminMemberDirectory SQL) and revokes the grant.
 */

/** Unique anchor in the frozen body: the pagination check that follows the active-membership check. */
const ANCHOR = `  IF p_page IS NULL OR p_page < 1 OR p_page > 1000000 OR p_limit IS NULL OR p_limit < 1 OR p_limit > 100
    OR pg_catalog.length(coalesce(p_search, '')) > 100 THEN
    RAISE EXCEPTION 'Invalid pagination' USING ERRCODE = '22023';`;

export const ROLE_VIEW_CHECK_BLOCK = `  IF EXISTS (SELECT 1 FROM core.user_permission_override upo JOIN core.permission op ON op.id = upo.permission_id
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

function replaceOnce(source: string, needle: string, replacement: string): string {
  const at = source.indexOf(needle);
  if (at < 0 || source.indexOf(needle, at + needle.length) >= 0) throw new Error(`workspace-member-directory-role-view-sql: anchor not found exactly once: ${needle.slice(0, 60)}`);
  return source.slice(0, at) + replacement + source.slice(at + needle.length);
}

const CREATE_HEAD = 'CREATE FUNCTION core.workspace_member_directory(';
const REPLACE_HEAD = 'CREATE OR REPLACE FUNCTION core.workspace_member_directory(';

/** up(): the previous body with the role.view block inserted before the pagination check. */
export const WORKSPACE_MEMBER_DIRECTORY_ROLE_VIEW_FUNCTION_SQL = replaceOnce(
  replaceOnce(WORKSPACE_MEMBER_DIRECTORY_FUNCTION_SQL, CREATE_HEAD, REPLACE_HEAD),
  ANCHOR,
  ROLE_VIEW_CHECK_BLOCK + ANCHOR,
);

/** down(): exactly the previous body (AdminMemberDirectory1786723400000), as CREATE OR REPLACE. */
export const WORKSPACE_MEMBER_DIRECTORY_PREVIOUS_FUNCTION_SQL = replaceOnce(WORKSPACE_MEMBER_DIRECTORY_FUNCTION_SQL, CREATE_HEAD, REPLACE_HEAD);

export const USER_PERMISSION_OVERRIDE_GRANT_SQL = 'GRANT SELECT ON core.user_permission_override TO rab_secure_owner';
export const USER_PERMISSION_OVERRIDE_REVOKE_SQL = 'REVOKE SELECT ON core.user_permission_override FROM rab_secure_owner';

/** up(), in order. */
export const MEMBER_DIRECTORY_ROLE_VIEW_UP_SQL: readonly string[] = Object.freeze([USER_PERMISSION_OVERRIDE_GRANT_SQL, WORKSPACE_MEMBER_DIRECTORY_ROLE_VIEW_FUNCTION_SQL]);

/** down(), in order. */
export const MEMBER_DIRECTORY_ROLE_VIEW_DOWN_SQL: readonly string[] = Object.freeze([WORKSPACE_MEMBER_DIRECTORY_PREVIOUS_FUNCTION_SQL, USER_PERMISSION_OVERRIDE_REVOKE_SQL]);

/** Pre-flight: the function exists and the four tables the block reads exist. */
export const MEMBER_DIRECTORY_ROLE_VIEW_PREFLIGHT_SQL = `
SELECT pg_catalog.to_regprocedure('${WORKSPACE_MEMBER_DIRECTORY_SIGNATURE}') IS NOT NULL AS workspace_fn,
       pg_catalog.to_regclass('core.user_permission_override') IS NOT NULL AND pg_catalog.to_regclass('core.permission') IS NOT NULL
         AND pg_catalog.to_regclass('core.user_role') IS NOT NULL AND pg_catalog.to_regclass('core.role') IS NOT NULL
         AND pg_catalog.to_regclass('core.role_permission') IS NOT NULL AS tables,
       (SELECT pg_catalog.count(*) FROM pg_catalog.pg_roles WHERE rolname IN ('crewflow_app', 'rab_secure_owner'))::int AS roles,
       pg_catalog.strpos((SELECT p.prosrc FROM pg_catalog.pg_proc p WHERE p.oid = pg_catalog.to_regprocedure('${WORKSPACE_MEMBER_DIRECTORY_SIGNATURE}')), 'role.view required') > 0 AS has_check`;

export interface MemberDirectoryRoleViewPreflight {
  workspace_fn: boolean;
  tables: boolean;
  roles: number;
  has_check: boolean | null;
}

export function memberDirectoryRoleViewPreflightProblems(f: MemberDirectoryRoleViewPreflight | undefined, direction: 'up' | 'down'): string[] {
  if (!f) return ['cannot read the catalog'];
  const problems: string[] = [];
  if (!f.workspace_fn) problems.push(`${WORKSPACE_MEMBER_DIRECTORY_SIGNATURE} must exist`);
  if (!f.tables) problems.push('core.user_permission_override, core.permission, core.user_role, core.role and core.role_permission must exist');
  if (Number(f.roles) !== 2) problems.push('the roles crewflow_app and rab_secure_owner must exist');
  if (direction === 'up' && f.has_check === true) problems.push('the role.view check is already present');
  if (direction === 'down' && f.has_check !== true) problems.push('the role.view check is not present (nothing to undo)');
  return problems;
}

/** Post-condition: the function's owner / definer / volatility / search_path / ACL, the check present, and the grant. */
export const MEMBER_DIRECTORY_ROLE_VIEW_STATE_SQL = `
SELECT p.oid::pg_catalog.regprocedure::text
         || ':owner=' || pg_catalog.pg_get_userbyid(p.proowner)::text
         || ':definer=' || p.prosecdef::text
         || ':volatile=' || p.provolatile::text
         || ':config=' || coalesce(pg_catalog.array_to_string(p.proconfig, ';'), '-')
         || ':acl=' || coalesce((SELECT pg_catalog.string_agg(g.v, '+' ORDER BY g.v) FROM (
              SELECT CASE WHEN a.grantee = 0 THEN 'PUBLIC' ELSE pg_catalog.pg_get_userbyid(a.grantee)::text END
                     || ':' || a.privilege_type AS v
                FROM pg_catalog.aclexplode(coalesce(p.proacl, pg_catalog.acldefault('f', p.proowner))) a
               WHERE a.grantee <> p.proowner) g), '') AS function,
       pg_catalog.strpos(p.prosrc, 'role.view required') > 0 AS has_check,
       pg_catalog.has_table_privilege('rab_secure_owner', 'core.user_permission_override', 'SELECT') AS secure_owner_reads_overrides
  FROM pg_catalog.pg_proc p
 WHERE p.oid = pg_catalog.to_regprocedure('${WORKSPACE_MEMBER_DIRECTORY_SIGNATURE}')`;

export interface MemberDirectoryRoleViewState {
  function: string;
  has_check: boolean;
  secure_owner_reads_overrides: boolean;
}

export const EXPECTED_MEMBER_DIRECTORY_ROLE_VIEW_FUNCTION =
  'core.workspace_member_directory(text,integer,integer):owner=rab_secure_owner:definer=true:volatile=v:config=search_path=pg_catalog, pg_temp:acl=crewflow_app:EXECUTE';

export function memberDirectoryRoleViewStateProblems(row: MemberDirectoryRoleViewState | undefined, direction: 'up' | 'down'): string[] {
  if (!row) return ['member directory role.view: catalog state unreadable'];
  const problems: string[] = [];
  if (row.function !== EXPECTED_MEMBER_DIRECTORY_ROLE_VIEW_FUNCTION) problems.push(`function: expected ${JSON.stringify(EXPECTED_MEMBER_DIRECTORY_ROLE_VIEW_FUNCTION)}, found ${JSON.stringify(row.function)}`);
  const wantCheck = direction === 'up';
  if (row.has_check !== wantCheck) problems.push(`role.view check present: expected ${wantCheck}, found ${row.has_check}`);
  if (row.secure_owner_reads_overrides !== wantCheck) problems.push(`rab_secure_owner SELECT on core.user_permission_override: expected ${wantCheck}, found ${row.secure_owner_reads_overrides}`);
  return problems;
}
