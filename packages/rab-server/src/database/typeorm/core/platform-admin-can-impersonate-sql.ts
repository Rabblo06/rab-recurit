/**
 * Owner H86 (27 Dec 2026, like Twenty `user.canImpersonate`) and H100: may this platform admin use Admin Inspect.
 * The SQL of migration PlatformAdminCanImpersonate1786724720000 and the runtime statements of PlatformAdminService /
 * AdminInspectService, in one place so the reviewed text is the text that runs.
 *
 * SQL status: SQL-REVIEW §121 "TW-4 revision 3", owner-approved (H105, 27 Dec 18:30) "exactly as written in SQL-REVIEW,
 * after its security review passes. Any change comes back to me." Every constant below is that text, character for
 * character (the UP block keeps its own comment lines). Do not edit a statement here without the owner.
 */

/** §121 TW-4 rev 3, migration UP (one transaction). Run as ONE simple-protocol query, exactly as approved. */
export const PLATFORM_ADMIN_CAN_IMPERSONATE_UP_SQL = `ALTER TABLE core.platform_admin
  ADD COLUMN can_impersonate boolean NOT NULL DEFAULT false;
COMMENT ON COLUMN core.platform_admin.can_impersonate IS
  'Owner H86 (27 Dec 2026, like Twenty user.canImpersonate): may this platform admin use Admin Inspect. New admins start false; changed only through PlatformAdminService with the actor''s own two-factor and a fresh code (H100); audited.';
-- H86 (a): every admin active at deploy keeps Admin Inspect, exactly as today. One-off, in this migration only.
-- core.platform_admin is FORCE and owned by rab_secure_owner: the migrator sees zero rows, so the backfill runs as the
-- owner (its platform_admin_secure_owner_definer policy sees every row), the pattern of 1786721350000 / 1786721400000.
SET LOCAL ROLE rab_secure_owner;
UPDATE core.platform_admin SET can_impersonate = true WHERE revoked_at IS NULL;
RESET ROLE;
GRANT SELECT (can_impersonate), UPDATE (can_impersonate) ON core.platform_admin TO crewflow_app;`;

/** §121 post-condition 1 (catalog): every column must be true or the migration rolls back. */
export const PLATFORM_ADMIN_CAN_IMPERSONATE_STATE_SQL = `SELECT a.atttypid = 'pg_catalog.bool'::pg_catalog.regtype AND a.attnotnull AND pg_catalog.pg_get_expr(d.adbin, d.adrelid) = 'false' AS column_ok,
       pg_catalog.has_column_privilege('crewflow_app', 'core.platform_admin', 'can_impersonate', 'SELECT') AS app_select,
       pg_catalog.has_column_privilege('crewflow_app', 'core.platform_admin', 'can_impersonate', 'UPDATE') AS app_update,
       c.relrowsecurity AND c.relforcerowsecurity AS rls_force
  FROM pg_catalog.pg_class c
  JOIN pg_catalog.pg_attribute a ON a.attrelid = c.oid AND a.attname = 'can_impersonate' AND NOT a.attisdropped
  LEFT JOIN pg_catalog.pg_attrdef d ON d.adrelid = c.oid AND d.adnum = a.attnum
 WHERE c.oid = 'core.platform_admin'::pg_catalog.regclass`;

/** §121 post-condition 2, read as rab_secure_owner: active admins still without Admin Inspect. Must be 0. */
export const PLATFORM_ADMIN_CAN_IMPERSONATE_MISSED_SQL = `SELECT count(*)::int FROM core.platform_admin WHERE revoked_at IS NULL AND NOT can_impersonate`;

export interface PlatformAdminCanImpersonateState {
  column_ok: boolean | null;
  app_select: boolean | null;
  app_update: boolean | null;
  rls_force: boolean | null;
}

export function platformAdminCanImpersonateProblems(state: PlatformAdminCanImpersonateState | undefined, missed: number | undefined): string[] {
  if (!state) return ['core.platform_admin.can_impersonate is missing'];
  const problems: string[] = [];
  if (state.column_ok !== true) problems.push('can_impersonate is not boolean NOT NULL DEFAULT false');
  if (state.app_select !== true) problems.push('crewflow_app cannot SELECT can_impersonate');
  if (state.app_update !== true) problems.push('crewflow_app cannot UPDATE can_impersonate');
  if (state.rls_force !== true) problems.push('core.platform_admin lost ENABLE or FORCE ROW LEVEL SECURITY');
  if (missed !== 0) problems.push(`${missed ?? 'unknown'} active platform admin(s) did not keep Admin Inspect (H86 (a) backfill)`);
  return problems;
}

/** down() refuses: dropping the column would delete who may use Admin Inspect (data). A rollback is a new forward migration. */
export const PLATFORM_ADMIN_CAN_IMPERSONATE_DOWN_REFUSAL =
  'PlatformAdminCanImpersonate1786724720000.down() refuses: dropping core.platform_admin.can_impersonate would delete who may use Admin Inspect. Write a new forward migration and show it to the owner first.';

/** §121 runtime read (Admin Inspect start and the inspect guard): the caller's own active row only. */
export const PLATFORM_ADMIN_CAN_IMPERSONATE_READ_SQL = `SELECT can_impersonate FROM core.platform_admin WHERE user_id = $1 AND revoked_at IS NULL`;

/** §121 runtime write (PATCH /rest/v1/admin/platform-admins/:userId/access), after the actor's fresh-code check. */
export const PLATFORM_ADMIN_CAN_IMPERSONATE_WRITE_SQL = `UPDATE core.platform_admin SET can_impersonate = $2 WHERE user_id = $1 AND revoked_at IS NULL`;
