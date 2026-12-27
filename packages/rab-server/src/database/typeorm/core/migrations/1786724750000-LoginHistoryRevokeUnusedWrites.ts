import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * BUG-043 (Low; owner H136, SQL-REVIEW-DB-PRS §134 exactly, 2026-12-27 22:40 UTC): the schema roles `crewflow_app` and
 * `crewflow` lose UPDATE and DELETE on `core.login_history`.
 *
 * Why: `crewflow` was granted DELETE / INSERT / SELECT / UPDATE on the table 1:1 from the rab_app-era ACL
 * (CrewflowSingleCredentialRoleArchitecture1786682000000), and CrewflowAppRestrictedRuntimeRole1786687000000 copied all
 * four to `crewflow_app`. No code path updates or deletes login history: every runtime write is an INSERT (auth.service,
 * oauth-sign-in-flow.service), and the only DELETE is the N4 retention definer, which runs as `rab_secure_owner`. Only RLS
 * (no UPDATE / DELETE policy for them) kept those two privileges from doing anything.
 *
 * What this changes: the two schema roles, and so `crewflow_worker` (the Worker's login, a member of crewflow_app WITH
 * INHERIT TRUE), hold exactly INSERT and SELECT on core.login_history afterwards.
 * What this does NOT change: the owner login `crewflow_owner` is a member of `rab_secure_owner` (the table's owner) WITH
 * INHERIT TRUE, so it keeps the owner's privileges; FORCE RLS and the owner-only policy still give it 0 rows to UPDATE or
 * DELETE, but not a 42501. Refusing it per statement is a separate, owner-pending guard (retention-SQL-DRAFT R-8).
 *
 * REVOKE must be issued by the grantor or the owner, or it only raises a WARNING and changes nothing: the statements run as
 * rab_secure_owner, and the post-condition reads the table's ACL directly (aclexplode), so neither a silent no-op nor a role
 * membership can hide a remaining grant. down() is a no-op on purpose: restoring the grants would restore the defect.
 *
 * Posture: security-posture.golden.txt records the two schema roles' login_history ACL as S,I (was S,I,U,D); the semantic
 * goldens carry no ACL line for this table.
 *
 * Not production-approved (N1, production-migration-approval.ts).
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

export class LoginHistoryRevokeUnusedWrites1786724750000 implements MigrationInterface {
  name = 'LoginHistoryRevokeUnusedWrites1786724750000';

  public async up(queryRunner: QueryRunner): Promise<void> {
    for (const sql of LOGIN_HISTORY_REVOKE_SQL) await queryRunner.query(sql);
    const [facts] = (await queryRunner.query(LOGIN_HISTORY_REVOKE_CHECK_SQL)) as LoginHistoryRevokeFacts[];
    const problems = loginHistoryRevokeProblems(facts);
    if (problems.length) throw new Error(`${this.name}: post-condition failed (rolled back):\n  ${problems.join('\n  ')}`);
  }

  public async down(): Promise<void> {
    // Intentionally a no-op: re-granting UPDATE / DELETE would restore BUG-043.
  }
}
