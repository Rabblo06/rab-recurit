/**
 * BUG-043 (owner H136, SQL-REVIEW-DB-PRS §134 exactly): the statements, post-condition and its check for
 * LoginHistoryRevokeUnusedWrites1786724750000. Kept outside the migrations folder on purpose: TypeORM loads every export of
 * a migration file as a migration, so a migration file exports only its class (the shape of every *-sql.ts here).
 */
export const LOGIN_HISTORY_REVOKE_SQL: readonly string[] = Object.freeze([
  'SET LOCAL ROLE rab_secure_owner',
  'REVOKE UPDATE, DELETE ON core.login_history FROM crewflow_app',
  'REVOKE UPDATE, DELETE ON core.login_history FROM crewflow',
  'RESET ROLE',
]);

export const LOGIN_HISTORY_REVOKE_CHECK_SQL = `SELECT
  coalesce((SELECT array_agg(DISTINCT a.privilege_type ORDER BY a.privilege_type)
              FROM pg_class c, aclexplode(c.relacl) a
             WHERE c.oid = 'core.login_history'::regclass AND a.grantee = 'crewflow_app'::regrole), '{}') AS app_privs,
  coalesce((SELECT array_agg(DISTINCT a.privilege_type ORDER BY a.privilege_type)
              FROM pg_class c, aclexplode(c.relacl) a
             WHERE c.oid = 'core.login_history'::regclass AND a.grantee = 'crewflow'::regrole), '{}') AS crewflow_privs,
  has_table_privilege('crewflow_app', 'core.login_history', 'DELETE') AS app_delete,
  has_table_privilege('crewflow_app', 'core.login_history', 'UPDATE') AS app_update`;

export interface LoginHistoryRevokeFacts {
  app_privs: string[];
  crewflow_privs: string[];
  app_delete: boolean;
  app_update: boolean;
}

/** Expected: app_privs = {INSERT,SELECT}, crewflow_privs = {INSERT,SELECT}, app_delete = false, app_update = false. */
export function loginHistoryRevokeProblems(f: LoginHistoryRevokeFacts | undefined): string[] {
  if (!f) return ['no post-condition row'];
  const problems: string[] = [];
  const want = ['INSERT', 'SELECT'];
  if (JSON.stringify(f.app_privs) !== JSON.stringify(want)) problems.push(`crewflow_app holds ${JSON.stringify(f.app_privs)}, expected ${JSON.stringify(want)}`);
  if (JSON.stringify(f.crewflow_privs) !== JSON.stringify(want)) problems.push(`crewflow holds ${JSON.stringify(f.crewflow_privs)}, expected ${JSON.stringify(want)}`);
  if (f.app_delete !== false) problems.push('crewflow_app still has DELETE');
  if (f.app_update !== false) problems.push('crewflow_app still has UPDATE');
  return problems;
}
