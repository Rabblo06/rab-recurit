import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * BUG-015 follow-up F2 (owner H110 = the lead's recommendation, 2026-12-27 22:40 UTC; SQL-REVIEW §123, the F.1
 * statements exactly, this section's list only): the 7 foreign keys of what the 6-year records depend on (shift, seat, shift report, staff profile, stored file, staff review, report export request). report_export_file is NOT included (owner H110 = the recommendation, SQL-REVIEW §123 F.3: it holds a 24-hour CSV, and RESTRICT there would remove one of the two walls that stop any organisation delete today) go from ON DELETE CASCADE to ON DELETE RESTRICT on
 * `core.organisation`.
 *
 * Why: a hard delete of an organisation would have removed these rows with it, which breaks the 6-year retention rule
 * (A11). No organisation can be hard-deleted today (the report_export_file grant wall and the audit_log RESTRICT check
 * refuse first with 42501), so this changes no outcome today. It makes sure that when those walls are removed later, these
 * rows stay: the foreign key itself refuses while any of them exists (23503; on PostgreSQL 18 restrict_violation 23001).
 * It covers an ORGANISATION delete only: the other CASCADE paths into these rows (SQL-REVIEW §123 F.4) are unchanged.
 *
 * Same constraint name, column and referenced key on every table; only the ON DELETE action changes. No data, grant,
 * policy, RLS, FORCE, owner, index or trigger changes, and no other foreign key changes. The `workspace_<hex>` copies have
 * no foreign key to core.organisation at all (level 22), so this protects the core copies only. FROZEN with this migration:
 * any change to the SQL goes back to the owner first.
 *
 * Same shape as AuditLogOrganisationRestrict1786724410000 (#452) and BUG-015's #549, looped over the module constant
 * below, a list of (table, constraint) pairs (never input; report_export's constraint does not follow the
 * `<table>_organisation_id_fkey` pattern, so no name is derived):
 *  0. a table that is absent (C5 / DropCoreWorkspaceCopies) is skipped;
 *  1. one ALTER TABLE swaps the constraint (`DROP CONSTRAINT …, ADD CONSTRAINT … NOT VALID`) in its own short transaction
 *     with `lock_timeout = '10s'`, so the foreign key never goes missing. The DROP half takes ACCESS EXCLUSIVE on
 *     core.organisation and on the referencing table for a catalogue change only (NOT VALID skips the row scan), once per
 *     table, so run it in a quiet window;
 *  2. a separate `VALIDATE CONSTRAINT` scans the existing rows under SHARE UPDATE EXCLUSIVE (reads and inserts continue).
 *     It cannot fail on data: every row already satisfied the validated CASCADE constraint;
 *  3. a post-check refuses to record the migration unless every present table's constraint is the validated key of
 *     exactly this shape with the wanted action.
 * Re-runnable: each step reads the catalogue first. A run interrupted between the swap and VALIDATE leaves a NOT VALID
 * constraint with the new action, which already applies to new deletes, and a re-run resumes with VALIDATE only.
 *
 * down(): back to ON DELETE CASCADE with the same statements and checks. TypeORM wraps down() in one transaction even when
 * `transaction = false`, so there all the steps share it (the documented, short revert path).
 */
export const SHIFT_RECORD_ORGANISATION_RESTRICT_FOREIGN_KEYS = [
  ['shift', 'shift_organisation_id_fkey'],
  ['shift_assignment', 'shift_assignment_organisation_id_fkey'],
  ['shift_report', 'shift_report_organisation_id_fkey'],
  ['staff_profile', 'staff_profile_organisation_id_fkey'],
  ['stored_file', 'stored_file_organisation_id_fkey'],
  ['shift_staff_review', 'shift_staff_review_organisation_id_fkey'],
  ['report_export', 'report_export_organisation_fkey'],
] as const;

type ForeignKey = (typeof SHIFT_RECORD_ORGANISATION_RESTRICT_FOREIGN_KEYS)[number];
type State = { action: string; validated: boolean; shape: boolean };

export class ShiftRecordOrganisationRestrict1786724770000 implements MigrationInterface {
  name = 'ShiftRecordOrganisationRestrict1786724770000';
  transaction = false;

  public async up(queryRunner: QueryRunner): Promise<void> {
    await this.assertAuthority(queryRunner);
    for (const fk of SHIFT_RECORD_ORGANISATION_RESTRICT_FOREIGN_KEYS) await this.setAction(queryRunner, fk, 'RESTRICT');
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await this.assertAuthority(queryRunner);
    for (const fk of SHIFT_RECORD_ORGANISATION_RESTRICT_FOREIGN_KEYS) await this.setAction(queryRunner, fk, 'CASCADE');
  }

  private async setAction(queryRunner: QueryRunner, [table, constraint]: ForeignKey, action: 'RESTRICT' | 'CASCADE'): Promise<void> {
    // sql-injection-reviewed: `table` is one of the module-constant names above.
    const [{ present }] = await queryRunner.query(`SELECT pg_catalog.to_regclass('core.${table}') IS NOT NULL AS present`);
    if (!present) return;

    const want = action === 'RESTRICT' ? 'r' : 'c';
    const own = !queryRunner.isTransactionActive;
    if (own) await queryRunner.query('BEGIN');
    try {
      await queryRunner.query(`SET LOCAL lock_timeout = '10s'`);
      const before = await this.state(queryRunner, table, constraint);
      if (!before || before.action !== want) {
        await queryRunner.query(
          // sql-injection-reviewed: the table and constraint names are module constants and `action` is one of two literals.
          `ALTER TABLE core.${table} DROP CONSTRAINT IF EXISTS ${constraint}, ADD CONSTRAINT ${constraint} FOREIGN KEY (organisation_id) REFERENCES core.organisation(id) ON DELETE ${action} NOT VALID`,
        );
      }
      if (own) await queryRunner.query('COMMIT');
    } catch (error) {
      if (own) await queryRunner.query('ROLLBACK');
      throw error;
    }

    if ((await this.state(queryRunner, table, constraint))?.validated !== true) {
      // sql-injection-reviewed: the table and constraint names are module constants.
      await queryRunner.query(`ALTER TABLE core.${table} VALIDATE CONSTRAINT ${constraint}`);
    }

    const after = await this.state(queryRunner, table, constraint);
    if (!after || after.action !== want || !after.validated || !after.shape) {
      throw new Error(`${this.name}: ${constraint} is not the validated ON DELETE ${action} foreign key after the change; refusing to record it`);
    }
  }

  /**
   * The constraint as the catalogue holds it. `shape`: still exactly core.<table>(organisation_id) → organisation(id), ON
   * UPDATE NO ACTION, MATCH SIMPLE (independent of search_path, unlike pg_get_constraintdef's text).
   */
  private async state(queryRunner: QueryRunner, table: string, constraint: string): Promise<State | null> {
    const rows: State[] = await queryRunner.query(
      // sql-injection-reviewed: `table` is one of the module-constant names above; the constraint name is bound.
      `SELECT c.confdeltype AS action, c.convalidated AS validated,
       (c.confrelid = 'core.organisation'::regclass AND c.confupdtype = 'a' AND c.confmatchtype = 's'
        AND c.conkey = ARRAY[(SELECT a.attnum FROM pg_catalog.pg_attribute a WHERE a.attrelid = c.conrelid AND a.attname = 'organisation_id')]::int2[]
        AND c.confkey = ARRAY[(SELECT a.attnum FROM pg_catalog.pg_attribute a WHERE a.attrelid = 'core.organisation'::regclass AND a.attname = 'id')]::int2[]) AS shape
  FROM pg_catalog.pg_constraint c
 WHERE c.conrelid = pg_catalog.to_regclass('core.${table}') AND c.conname = $1 AND c.contype = 'f'`,
      [constraint],
    );
    return rows[0] ?? null;
  }

  private async assertAuthority(queryRunner: QueryRunner): Promise<void> {
    const [{ ok }] = await queryRunner.query(`SELECT pg_has_role(current_user, 'crewflow', 'USAGE') AS ok`);
    if (!ok) throw new Error(`${this.name} must run as crewflow or the bootstrap identity (owner of the 7 shift-record tables)`);
  }
}
