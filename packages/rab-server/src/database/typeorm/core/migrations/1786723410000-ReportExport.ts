import { MigrationInterface, QueryRunner } from 'typeorm';

import { withCrewflowCoreCreate } from '../core-schema-create-scope';
import {
  REPORT_EXPORT_POLICIES_1786723410000,
  REPORT_EXPORT_FILE_POLICIES_1786723410000,
  REPORT_EXPORT_INSERT_COLUMNS_1786723410000,
  REPORT_EXPORT_UPDATE_COLUMNS_1786723410000,
  REPORT_EXPORT_FILE_FUNCTIONS_1786723410000,
  NOTIFICATION_TYPES_BEFORE_1786723410000,
  NOTIFICATION_TYPES_AFTER_1786723410000,
  NOTIFICATION_TYPE_CHECK_DEF_SQL_1786723410000,
  notificationTypeCheckIs,
  REPORT_EXPORT_TABLE_SQL_1786723410000,
  REPORT_EXPORT_GUARD_SQL_1786723410000,
  REPORT_EXPORT_FILE_TABLE_SQL_1786723410000,
  REPORT_EXPORT_FILE_FUNCTIONS_SQL_1786723410000,
  REPORT_EXPORT_TABLE as TABLE,
  REPORT_EXPORT_FILE_TABLE as FILE,
  REPORT_EXPORT_OWNER_PREDICATE as OWNER,
  REPORT_EXPORT_WORKER_PREDICATE as WORKER,
  REPORT_EXPORT_SECURE_ONLY_PREDICATE as SECURE_ONLY,
  reportExportSqlList as list,
} from '../report-export-sql';

/**
 * Owner decision 29 (21 Nov 2026), reports page v1: background CSV exports. DRAFT: owner SQL review first.
 * Revised after the independent security review (22 Nov): the file and its one-time link live in a separate table the
 * runtime login holds no privilege on, served only by SECURITY DEFINER functions.
 *
 * 1. `core.report_export` (owner crewflow): one row per export a user asked for — what, for which period / venue / run,
 *    the scope and pay / hours decision stored at request time, and the build status. NO file content, NO link.
 *    organisation_id + workspace_id, ENABLE + FORCE RLS, USING + WITH CHECK, all in THIS migration (CLAUDE.md).
 *    Policies: the requester (organisation AND workspace AND requested_by = the bound user) SELECT, and INSERT only as a
 *    fresh pending row; the Worker (rab.actor_type = 'worker', set only by trusted server code, AND organisation AND
 *    workspace) SELECT and UPDATE. No person UPDATE policy, no DELETE policy, no DELETE / TRUNCATE grant.
 *    Trigger `core.report_export_guard()` (BEFORE INSERT OR UPDATE, SECURITY INVOKER, pinned search_path):
 *      - INSERT: the database sets created_at / updated_at (now), status pending, attempts 0, and clears every build
 *        column, whatever the caller sent (the INSERT column grant does not bind an owner-login runtime);
 *      - UPDATE: identity, parameters and scope immutable; only the Worker updates, with the transitions pending →
 *        ready | failed and ready → expired (not before file_expires_at); a built or finished export does not change.
 *    Owner-login parity: `_report_export_grant_parity_update` (allow-list = the UPDATE columns) and
 *    `_report_export_grant_parity_delete` (the existing core.owner_login_grant_parity_guard()).
 * 2. `core.report_export_file` (owner rab_secure_owner, NOLOGIN): the CSV and its one-time link. ENABLE + FORCE RLS with
 *    ONE owner-only PERMISSIVE policy (CURRENT_USER = rab_secure_owner AND the bound organisation AND workspace, true
 *    only inside the definers below) and a RESTRICTIVE deny-all for crewflow / crewflow_app. No table privilege for
 *    anyone but the owner: on its normal paths the runtime login can neither read the content nor touch the link.
 *    SAME POSTURE AS EVERY OTHER rab_secure_owner TABLE (behaviour catalogue BC-01, owner-accepted): the owner login
 *    crewflow_owner is a member of rab_secure_owner (INHERIT / SET), so arbitrary SQL in that session (injection) could
 *    `SET ROLE rab_secure_owner` or alter the policies; this protects normal code paths, not an attacker with SQL.
 *    A composite FK ties each file to its export row (same id, organisation, workspace and requester); a file row is
 *    never deleted while the export exists — purging clears the content and keeps a tombstone, so a file can be stored
 *    at most once per export. Reached only through four definers (owner rab_secure_owner, search_path pg_catalog,
 *    pg_temp; EXECUTE for crewflow_app only), each pinned to the bound organisation + workspace:
 *      - report_export_file_put(export, requester, csv): Worker only; the export must exist in the bound workspace with
 *        that requester (FK), once per export (PK); stores the file, expiry = now + 24 h;
 *      - report_export_file_issue_link(export, token_hash): the requester only, only before the file expires; the
 *        database sets the 60-second lifetime;
 *      - report_export_file_take(export, token_hash): the requester only; burns the link and returns the content in ONE
 *        statement, only for an unused, unexpired link of an unexpired file;
 *      - report_export_file_purge(export): Worker only; clears the file content once it has expired (tombstone kept);
 *      - report_export_file_sweep_expired(limit): Worker only; the same clearing for EVERY file of the bound workspace
 *        whose own file_expires_at has passed (at most `limit`, 1..1000 rows per call), whatever its export's status —
 *        so a file stored for a failed or expired export (a Worker bug) never keeps its content at rest.
 *    None names a crewflow-owned table (secure-owner invariant R4 unchanged).
 * 3. `core.notification_preference.notification_type` CHECK += 'report_export_ready'. The BEFORE list is main's list as
 *    StaffDocumentSchema1786722300000 left it (imported, never copied, so 'staff_document_expiring' cannot be dropped);
 *    up() refuses unless the live CHECK allows exactly BEFORE, and records only if it then allows exactly AFTER.
 *
 * down(): refuses while any export or file row exists or the live CHECK is not exactly AFTER; then restores exactly BEFORE
 * (keeping 'staff_document_expiring') and drops the functions and tables.
 *
 * Renumbered 1786723200000 -> 1786723410000 (merge order; statements byte-identical). Every statement, constant and
 * check helper lives in ../report-export-sql.ts: TypeORM loads every function export of a migration file as a migration
 * class, so this file exports its class only (migration-exports.spec.ts).
 */
export class ReportExport1786723410000 implements MigrationInterface {
  name = 'ReportExport1786723410000';

  async up(runner: QueryRunner): Promise<void> {
    await this.assertNotificationTypeCheck(runner, NOTIFICATION_TYPES_BEFORE_1786723410000, 'pre-check');
    // ── 1. core.report_export (crewflow) ───────────────────────────────────────────────────────────────────────────────
    await runner.query(REPORT_EXPORT_TABLE_SQL_1786723410000);
    // index-migration-reviewed: core.report_export is created earlier in this up() (REPORT_EXPORT_TABLE_SQL, ../report-export-sql.ts): a new, empty table
    await runner.query(`CREATE INDEX report_export_requester_idx ON ${TABLE} (organisation_id, workspace_id, requested_by, created_at DESC)`);
    // index-migration-reviewed: core.report_export is created earlier in this up() (REPORT_EXPORT_TABLE_SQL, ../report-export-sql.ts): a new, empty table
    await runner.query(`CREATE INDEX report_export_due_idx ON ${TABLE} (organisation_id, workspace_id, status, created_at) WHERE status IN ('pending', 'ready')`);
    await runner.query(REPORT_EXPORT_GUARD_SQL_1786723410000);
    await runner.query(`REVOKE ALL ON FUNCTION core.report_export_guard() FROM PUBLIC`);
    await withCrewflowCoreCreate(runner, async () => {
      await runner.query(`ALTER TABLE ${TABLE} OWNER TO crewflow`);
      await runner.query(`ALTER FUNCTION core.report_export_guard() OWNER TO crewflow`);
    });
    // Grant-parity UPDATE guard first (leading underscore sorts before report_export_guard), as on every parity table.
    await runner.query(
      `CREATE TRIGGER _report_export_grant_parity_update BEFORE UPDATE ON ${TABLE} FOR EACH ROW EXECUTE FUNCTION core.owner_login_grant_parity_guard(${REPORT_EXPORT_UPDATE_COLUMNS_1786723410000.map((c) => `'${c}'`).join(', ')})`,
    );
    await runner.query(`CREATE TRIGGER _report_export_grant_parity_delete BEFORE DELETE ON ${TABLE} FOR EACH ROW EXECUTE FUNCTION core.owner_login_grant_parity_guard()`);
    await runner.query(`CREATE TRIGGER report_export_guard BEFORE INSERT OR UPDATE ON ${TABLE} FOR EACH ROW EXECUTE FUNCTION core.report_export_guard()`);
    await runner.query(`ALTER TABLE ${TABLE} ENABLE ROW LEVEL SECURITY`);
    await runner.query(`ALTER TABLE ${TABLE} FORCE ROW LEVEL SECURITY`);
    await runner.query(`REVOKE ALL ON ${TABLE} FROM PUBLIC`);
    await runner.query(`REVOKE ALL ON ${TABLE} FROM crewflow_app`);
    await runner.query(`CREATE POLICY report_export_select ON ${TABLE} FOR SELECT USING (${OWNER})`);
    await runner.query(`CREATE POLICY report_export_insert ON ${TABLE} FOR INSERT WITH CHECK (${OWNER} AND status = 'pending' AND attempts = 0)`);
    await runner.query(`CREATE POLICY report_export_worker_select ON ${TABLE} FOR SELECT USING (${WORKER})`);
    await runner.query(`CREATE POLICY report_export_worker_update ON ${TABLE} FOR UPDATE USING (${WORKER}) WITH CHECK (${WORKER})`);
    await runner.query(`GRANT SELECT ON ${TABLE} TO crewflow_app`);
    await runner.query(`GRANT INSERT (${REPORT_EXPORT_INSERT_COLUMNS_1786723410000.join(', ')}) ON ${TABLE} TO crewflow_app`);
    await runner.query(`GRANT UPDATE (${REPORT_EXPORT_UPDATE_COLUMNS_1786723410000.join(', ')}) ON ${TABLE} TO crewflow_app`);

    // ── 2. core.report_export_file (rab_secure_owner) ──────────────────────────────────────────────────────────────────
    await runner.query(REPORT_EXPORT_FILE_TABLE_SQL_1786723410000);
    // index-migration-reviewed: core.report_export_file is created on the line above (REPORT_EXPORT_FILE_TABLE_SQL): a new, empty table
    await runner.query(`CREATE INDEX report_export_file_expiry_idx ON ${FILE} (organisation_id, workspace_id, file_expires_at)`);
    // Phase 0b: rab_secure_owner owns core, so the migrator (a member) may hand objects to it.
    await runner.query(`ALTER TABLE ${FILE} OWNER TO rab_secure_owner`);
    await runner.query(`REVOKE ALL ON TABLE ${FILE} FROM PUBLIC, crewflow, crewflow_app`);
    await runner.query(`REVOKE ALL ON TABLE ${FILE} FROM rab_secure_owner`);
    await runner.query(`GRANT SELECT, INSERT, UPDATE ON TABLE ${FILE} TO rab_secure_owner`);
    await runner.query(`ALTER TABLE ${FILE} ENABLE ROW LEVEL SECURITY`);
    await runner.query(`ALTER TABLE ${FILE} FORCE ROW LEVEL SECURITY`);
    await runner.query(`CREATE POLICY report_export_file_secure_owner_definer ON ${FILE} AS PERMISSIVE FOR ALL TO rab_secure_owner USING ${SECURE_ONLY} WITH CHECK ${SECURE_ONLY}`);
    await runner.query(`CREATE POLICY report_export_file_runtime_deny ON ${FILE} AS RESTRICTIVE FOR ALL TO crewflow, crewflow_app USING (false) WITH CHECK (false)`);
    for (const sql of REPORT_EXPORT_FILE_FUNCTIONS_SQL_1786723410000) await runner.query(sql);
    // Owners spelled out per function (the static ownership guard reads literal ALTER ... OWNER TO statements). Run before the
    // REVOKE / GRANT loop: the final ACLs are the same as setting the owner inside it (owner keeps EXECUTE; PUBLIC, crewflow and
    // crewflow_app lose everything; crewflow_app is granted EXECUTE).
    await runner.query(`ALTER FUNCTION core.report_export_file_put(uuid, uuid, text) OWNER TO rab_secure_owner;`);
    await runner.query(`ALTER FUNCTION core.report_export_file_issue_link(uuid, text) OWNER TO rab_secure_owner;`);
    await runner.query(`ALTER FUNCTION core.report_export_file_take(uuid, text) OWNER TO rab_secure_owner;`);
    await runner.query(`ALTER FUNCTION core.report_export_file_purge(uuid) OWNER TO rab_secure_owner;`);
    await runner.query(`ALTER FUNCTION core.report_export_file_sweep_expired(integer) OWNER TO rab_secure_owner;`);
    for (const fn of REPORT_EXPORT_FILE_FUNCTIONS_1786723410000) {
      await runner.query(`REVOKE ALL ON FUNCTION ${fn} FROM PUBLIC`);
      await runner.query(`REVOKE ALL ON FUNCTION ${fn} FROM crewflow, crewflow_app`);
      await runner.query(`GRANT EXECUTE ON FUNCTION ${fn} TO crewflow_app`);
    }

    // ── 3. notification preference type ────────────────────────────────────────────────────────────────────────────────
    await runner.query(`ALTER TABLE core.notification_preference DROP CONSTRAINT notification_preference_notification_type_check`);
    await runner.query(
      `ALTER TABLE core.notification_preference ADD CONSTRAINT notification_preference_notification_type_check CHECK (notification_type IN (${list(NOTIFICATION_TYPES_AFTER_1786723410000)}))`,
    );

    await this.verify(runner);
  }

  /** Refuse unless the live preference CHECK allows exactly `expected` (in order). */
  private async assertNotificationTypeCheck(runner: QueryRunner, expected: readonly string[], stage: string): Promise<void> {
    const rows = (await runner.query(NOTIFICATION_TYPE_CHECK_DEF_SQL_1786723410000)) as Array<{ def: string }>;
    if (rows.length !== 1 || !notificationTypeCheckIs(rows[0]!.def, expected)) {
      throw new Error(`${this.name}: notification_preference_notification_type_check ${stage} failed: expected exactly [${expected.join(', ')}], found ${JSON.stringify(rows)}`);
    }
  }

  /** Refuse to record the migration on drift. */
  private async verify(runner: QueryRunner): Promise<void> {
    const fnList = REPORT_EXPORT_FILE_FUNCTIONS_1786723410000.map((f) => `'${f}'::regprocedure`).join(', ');
    const [check] = (await runner.query(
      `SELECT
         (SELECT c.relrowsecurity AND c.relforcerowsecurity AND pg_get_userbyid(c.relowner) = 'crewflow' FROM pg_class c WHERE c.oid = '${TABLE}'::regclass) AS forced,
         (SELECT c.relrowsecurity AND c.relforcerowsecurity AND pg_get_userbyid(c.relowner) = 'rab_secure_owner' FROM pg_class c WHERE c.oid = '${FILE}'::regclass) AS file_forced,
         (SELECT array_agg(policyname::text ORDER BY policyname) FROM pg_policies WHERE schemaname = 'core' AND tablename = 'report_export') AS policies,
         (SELECT array_agg(policyname::text ORDER BY policyname) FROM pg_policies WHERE schemaname = 'core' AND tablename = 'report_export_file') AS file_policies,
         (SELECT array_agg(column_name::text ORDER BY column_name) FROM information_schema.column_privileges
           WHERE grantee = 'crewflow_app' AND table_schema = 'core' AND table_name = 'report_export' AND privilege_type = 'INSERT') AS insert_cols,
         (SELECT array_agg(column_name::text ORDER BY column_name) FROM information_schema.column_privileges
           WHERE grantee = 'crewflow_app' AND table_schema = 'core' AND table_name = 'report_export' AND privilege_type = 'UPDATE') AS update_cols,
         has_table_privilege('crewflow_app', '${TABLE}', 'SELECT') AS can_select,
         has_table_privilege('crewflow_app', '${TABLE}', 'DELETE') AS can_delete,
         has_table_privilege('crewflow_app', '${TABLE}', 'TRUNCATE') AS can_truncate,
         (has_any_column_privilege('crewflow_app', '${FILE}', 'SELECT') OR has_any_column_privilege('crewflow_app', '${FILE}', 'INSERT')
           OR has_any_column_privilege('crewflow_app', '${FILE}', 'UPDATE') OR has_table_privilege('crewflow_app', '${FILE}', 'DELETE')
           OR has_any_column_privilege('crewflow', '${FILE}', 'SELECT')) AS file_reachable,
         (SELECT array_agg(t.tgname::text ORDER BY t.tgname) FROM pg_trigger t WHERE t.tgrelid = '${TABLE}'::regclass AND NOT t.tgisinternal AND t.tgenabled = 'O') AS triggers,
         (SELECT NOT p.prosecdef AND p.proconfig @> ARRAY['search_path=pg_catalog, pg_temp'] AND pg_get_userbyid(p.proowner) = 'crewflow'
            FROM pg_proc p WHERE p.oid = 'core.report_export_guard()'::regprocedure) AS guard_ok,
         (SELECT bool_and(p.prosecdef AND p.proconfig @> ARRAY['search_path=pg_catalog, pg_temp'] AND pg_get_userbyid(p.proowner) = 'rab_secure_owner'
                          AND has_function_privilege('crewflow_app', p.oid, 'EXECUTE') AND NOT has_function_privilege('public', p.oid, 'EXECUTE'))
            FROM pg_proc p WHERE p.oid IN (${fnList})) AS definers_ok,
         has_function_privilege('crewflow_app', 'core.report_export_guard()', 'EXECUTE') AS app_execute_guard,
         (SELECT pg_get_constraintdef(oid) FROM pg_constraint WHERE conrelid = 'core.notification_preference'::regclass AND conname = 'notification_preference_notification_type_check') AS type_check,
         (SELECT rolbypassrls FROM pg_roles WHERE rolname = 'crewflow_app') AS app_bypass`,
    )) as Array<Record<string, unknown>>;
    const same = (a: unknown, b: readonly string[]) => JSON.stringify(a) === JSON.stringify([...b].sort());
    if (
      check?.forced !== true ||
      check.file_forced !== true ||
      !same(check.policies, REPORT_EXPORT_POLICIES_1786723410000) ||
      !same(check.file_policies, REPORT_EXPORT_FILE_POLICIES_1786723410000) ||
      !same(check.insert_cols, REPORT_EXPORT_INSERT_COLUMNS_1786723410000) ||
      !same(check.update_cols, REPORT_EXPORT_UPDATE_COLUMNS_1786723410000) ||
      check.can_select !== true ||
      check.can_delete !== false ||
      check.can_truncate !== false ||
      check.file_reachable !== false ||
      !same(check.triggers, ['_report_export_grant_parity_delete', '_report_export_grant_parity_update', 'report_export_guard']) ||
      check.guard_ok !== true ||
      check.definers_ok !== true ||
      check.app_execute_guard !== false ||
      !notificationTypeCheckIs(check.type_check, NOTIFICATION_TYPES_AFTER_1786723410000) ||
      check.app_bypass !== false
    ) {
      throw new Error(`${this.name}: post-condition failed ${JSON.stringify(check)}`);
    }
  }

  async down(runner: QueryRunner): Promise<void> {
    await runner.query(`SET LOCAL row_security = off`);
    const [{ n }] = (await runner.query(`SELECT ((SELECT count(*) FROM ${TABLE}) + (SELECT count(*) FROM ${FILE}))::int AS n`)) as Array<{ n: number }>;
    await runner.query(`SET LOCAL row_security = on`);
    if (n > 0) throw new Error(`${this.name}: ${n} report export / file row(s) exist; down() refuses to drop them`);
    await this.assertNotificationTypeCheck(runner, NOTIFICATION_TYPES_AFTER_1786723410000, 'down() pre-check');
    await runner.query(`ALTER TABLE core.notification_preference DROP CONSTRAINT notification_preference_notification_type_check`);
    await runner.query(
      `ALTER TABLE core.notification_preference ADD CONSTRAINT notification_preference_notification_type_check CHECK (notification_type IN (${list(NOTIFICATION_TYPES_BEFORE_1786723410000)}))`,
    );
    await this.assertNotificationTypeCheck(runner, NOTIFICATION_TYPES_BEFORE_1786723410000, 'down() post-condition');
    for (const fn of REPORT_EXPORT_FILE_FUNCTIONS_1786723410000) await runner.query(`DROP FUNCTION ${fn}`);
    await runner.query(`DROP TABLE ${FILE}`);
    await runner.query(`DROP TABLE ${TABLE}`);
    await runner.query(`DROP FUNCTION core.report_export_guard()`);
  }
}
