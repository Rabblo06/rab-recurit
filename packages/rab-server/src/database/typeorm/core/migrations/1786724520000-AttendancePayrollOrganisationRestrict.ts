import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * BUG-015 (P3, SQL approved by the owner as H39 A, SQL-REVIEW §97 A): the 16 attendance and payroll foreign keys
 * `core.<table>.organisation_id → core.organisation` go from ON DELETE CASCADE to ON DELETE RESTRICT.
 *
 * Before: a hard delete of an organisation would have removed its attendance and payroll rows with it, which breaks the
 * 6-year retention rule (A11). No organisation can be hard-deleted today (the report_export_file grant wall and, since
 * #452, the audit_log RESTRICT check refuse first with 42501), so this changes no outcome today. It makes sure that when
 * those walls are removed later, these rows stay: the foreign key itself refuses while any of them exists (23503; on
 * PostgreSQL 18 restrict_violation 23001).
 *
 * Same constraint name, same column, same referenced key on every table; only the ON DELETE action changes. No data,
 * grant, policy, RLS, FORCE, owner, index or trigger changes, and no other foreign key changes. The `workspace_<hex>`
 * copies have no foreign key to core.organisation at all (level-22 workspace-core-fk-removal), so this protects the core
 * copies only.
 *
 * Same shape as AuditLogOrganisationRestrict1786724410000 (#452), looped over the module constant below (never input):
 *  0. a table that is absent (C5 / DropCoreWorkspaceCopies dropped it) is skipped;
 *  1. one ALTER TABLE swaps the constraint (`DROP CONSTRAINT …, ADD CONSTRAINT … NOT VALID`) in its own short transaction
 *     with `lock_timeout = '10s'`, so the foreign key never goes missing. The DROP half takes ACCESS EXCLUSIVE on the
 *     referenced table core.organisation (its RI triggers are dropped) and on the referencing table, for a catalogue
 *     change only (NOT VALID skips the row scan). That happens once per table, so run it in a quiet window;
 *  2. a separate `VALIDATE CONSTRAINT` scans the existing rows under SHARE UPDATE EXCLUSIVE (reads and inserts continue).
 *     It cannot fail on data: every row already satisfied the validated CASCADE constraint;
 *  3. a post-check refuses to record the migration unless every present table's constraint is the validated RESTRICT key
 *     of exactly this shape.
 * Re-runnable: each step reads the catalogue first. A run interrupted between the swap and VALIDATE leaves a RESTRICT NOT
 * VALID constraint, which already refuses new deletes, and a re-run resumes with VALIDATE only.
 *
 * down(): back to ON DELETE CASCADE with the same statements and checks. TypeORM wraps down() in one transaction even when
 * `transaction = false`, so there all the steps share it (the documented, short revert path).
 */
export const ORGANISATION_RESTRICT_TABLES = [
  'attendance',
  'attendance_correction',
  'attendance_break',
  'attendance_sync_receipt',
  'attendance_device_key',
  'payroll_record',
  'payroll_run',
  'payroll_run_line',
  'payslip',
  'payslip_document',
  'payroll_calendar',
  'payroll_calendar_period',
  'payroll_adjustment',
  'payroll_run_event',
  'organisation_payroll_setting',
  'payroll_record_holiday_pay',
] as const;

type Table = (typeof ORGANISATION_RESTRICT_TABLES)[number];
type State = { action: string; validated: boolean; shape: boolean };

export class AttendancePayrollOrganisationRestrict1786724520000 implements MigrationInterface {
  name = 'AttendancePayrollOrganisationRestrict1786724520000';
  transaction = false;

  public async up(queryRunner: QueryRunner): Promise<void> {
    await this.assertAuthority(queryRunner);
    for (const table of ORGANISATION_RESTRICT_TABLES) await this.setAction(queryRunner, table, 'RESTRICT');
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await this.assertAuthority(queryRunner);
    for (const table of ORGANISATION_RESTRICT_TABLES) await this.setAction(queryRunner, table, 'CASCADE');
  }

  private async setAction(queryRunner: QueryRunner, table: Table, action: 'RESTRICT' | 'CASCADE'): Promise<void> {
    // sql-injection-reviewed: `table` is one of the module-constant names above.
    const [{ present }] = await queryRunner.query(`SELECT pg_catalog.to_regclass('core.${table}') IS NOT NULL AS present`);
    if (!present) return;

    const constraint = `${table}_organisation_id_fkey`;
    const want = action === 'RESTRICT' ? 'r' : 'c';
    const own = !queryRunner.isTransactionActive;
    if (own) await queryRunner.query('BEGIN');
    try {
      await queryRunner.query(`SET LOCAL lock_timeout = '10s'`);
      const before = await this.state(queryRunner, table);
      if (!before || before.action !== want) {
        await queryRunner.query(
          // sql-injection-reviewed: the table and constraint names are module constants and `action` is one of two literals.
          `ALTER TABLE core.${table}
             DROP CONSTRAINT IF EXISTS ${constraint},
             ADD CONSTRAINT ${constraint} FOREIGN KEY (organisation_id) REFERENCES core.organisation(id) ON DELETE ${action} NOT VALID`,
        );
      }
      if (own) await queryRunner.query('COMMIT');
    } catch (error) {
      if (own) await queryRunner.query('ROLLBACK');
      throw error;
    }

    if ((await this.state(queryRunner, table))?.validated !== true) {
      // sql-injection-reviewed: the table and constraint names are module constants.
      await queryRunner.query(`ALTER TABLE core.${table} VALIDATE CONSTRAINT ${constraint}`);
    }

    const after = await this.state(queryRunner, table);
    if (!after || after.action !== want || !after.validated || !after.shape) {
      throw new Error(`${this.name}: ${constraint} is not the validated ON DELETE ${action} foreign key after the change; refusing to record it`);
    }
  }

  /**
   * The constraint as the catalogue holds it. `shape`: still exactly core.<table>(organisation_id) → organisation(id), ON
   * UPDATE NO ACTION, MATCH SIMPLE (independent of search_path, unlike pg_get_constraintdef's text).
   */
  private async state(queryRunner: QueryRunner, table: Table): Promise<State | null> {
    const rows: State[] = await queryRunner.query(
      // sql-injection-reviewed: `table` is one of the module-constant names above; the constraint name is bound.
      `SELECT c.confdeltype AS action, c.convalidated AS validated,
              (c.confrelid = 'core.organisation'::regclass AND c.confupdtype = 'a' AND c.confmatchtype = 's'
               AND c.conkey = ARRAY[(SELECT a.attnum FROM pg_catalog.pg_attribute a WHERE a.attrelid = c.conrelid AND a.attname = 'organisation_id')]::int2[]
               AND c.confkey = ARRAY[(SELECT a.attnum FROM pg_catalog.pg_attribute a WHERE a.attrelid = 'core.organisation'::regclass AND a.attname = 'id')]::int2[]) AS shape
         FROM pg_catalog.pg_constraint c
        WHERE c.conrelid = pg_catalog.to_regclass('core.${table}') AND c.conname = $1 AND c.contype = 'f'`,
      [`${table}_organisation_id_fkey`],
    );
    return rows[0] ?? null;
  }

  private async assertAuthority(queryRunner: QueryRunner): Promise<void> {
    const [{ ok }] = await queryRunner.query(`SELECT pg_has_role(current_user, 'crewflow', 'USAGE') AS ok`);
    if (!ok) throw new Error(`${this.name} must run as crewflow or the bootstrap identity (owner of the attendance and payroll tables)`);
  }
}
