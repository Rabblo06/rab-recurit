import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * BUG-009 (P3, SQL PENDING OWNER REVIEW): `core.audit_log.organisation_id → core.organisation` becomes ON DELETE RESTRICT.
 *
 * Before: `audit_log_organisation_id_fkey` was ON DELETE CASCADE, so a hard delete of an organisation would remove its
 * audit trail, which the architecture keeps for 6 years (A11) and which is insert-only (CLAUDE.md). Today that cascade
 * fails by accident, not by design: the cascade's DELETE runs with the privileges of audit_log's owner (crewflow), whose
 * DELETE on audit_log is revoked (AuditLogCrewflowOwnerRevoke1786686000000), so the delete is refused with 42501. No code
 * path hard-deletes an organisation today (organisations are suspended, never deleted). After this migration the refusal is
 * the declared rule and no longer depends on a grant: the foreign key refuses while any audit row of the organisation exists
 * (23503; PostgreSQL 18 reports restrict_violation 23001), and the audit rows stay. With today's grants a delete still stops
 * earlier with 42501: the RESTRICT check's `SELECT … FOR KEY SHARE` on audit_log runs as its owner and needs UPDATE, which
 * crewflow does not have, and the cascade into core.report_export_file (owner rab_secure_owner, no DELETE) is refused first.
 *
 * Same constraint name, same column, same referenced key; only the ON DELETE action changes. Nothing else on audit_log
 * (RLS policy, FORCE, grants, owner, triggers, indexes) is touched, and no other table's foreign key changes.
 *
 * Lock behaviour (why NOT VALID + VALIDATE in two transactions, `transaction = false`):
 *  1. One statement swaps the constraint: `DROP CONSTRAINT … , ADD CONSTRAINT … NOT VALID` in ONE ALTER TABLE, so there
 *     is never a moment without the foreign key. It takes ACCESS EXCLUSIVE on audit_log (and SHARE ROW EXCLUSIVE on
 *     organisation) but only for a catalogue change, because NOT VALID skips the scan of existing rows. New rows are
 *     checked from this point on. lock_timeout bounds the wait for the lock so audit writers never queue behind it for long.
 *  2. A separate `VALIDATE CONSTRAINT` scans the existing rows under SHARE UPDATE EXCLUSIVE, which does not block audit
 *     INSERTs or reads. Every existing row already satisfies it (the CASCADE constraint was validated), so it cannot fail
 *     on data; it is run so the constraint ends up `convalidated = true`, exactly like the one it replaces.
 *  Done in one transaction, step 2's scan would hold step 1's ACCESS EXCLUSIVE lock and stop every audited request for the
 *  length of the scan.
 *
 * Re-runnable: each step reads the current state first, so a run interrupted between the two steps resumes (the constraint
 * is then RESTRICT and still NOT VALID, and only VALIDATE runs). A post-condition refuses to record the migration unless
 * the constraint is RESTRICT and validated.
 *
 * down(): back to ON DELETE CASCADE with the same two statements. TypeORM wraps down() in a transaction even when
 * `transaction = false`, so there both steps share one transaction (the documented, short revert path).
 */
const CONSTRAINT = 'audit_log_organisation_id_fkey';

export class AuditLogOrganisationRestrict1786724410000 implements MigrationInterface {
  name = 'AuditLogOrganisationRestrict1786724410000';
  transaction = false;

  public async up(queryRunner: QueryRunner): Promise<void> {
    await this.assertAuthority(queryRunner);
    await this.setAction(queryRunner, 'RESTRICT');
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await this.assertAuthority(queryRunner);
    await this.setAction(queryRunner, 'CASCADE');
  }

  private async setAction(queryRunner: QueryRunner, action: 'RESTRICT' | 'CASCADE'): Promise<void> {
    const want = action === 'RESTRICT' ? 'r' : 'c';
    const own = !queryRunner.isTransactionActive;
    if (own) await queryRunner.query('BEGIN');
    try {
      await queryRunner.query(`SET LOCAL lock_timeout = '10s'`);
      const before = await this.state(queryRunner);
      if (!before || before.action !== want) {
        await queryRunner.query(
          // sql-injection-reviewed: the constraint name is a module constant and `action` is one of two literals.
          `ALTER TABLE core.audit_log
             DROP CONSTRAINT IF EXISTS ${CONSTRAINT},
             ADD CONSTRAINT ${CONSTRAINT} FOREIGN KEY (organisation_id) REFERENCES core.organisation(id) ON DELETE ${action} NOT VALID`,
        );
      }
      if (own) await queryRunner.query('COMMIT');
    } catch (error) {
      if (own) await queryRunner.query('ROLLBACK');
      throw error;
    }

    if ((await this.state(queryRunner))?.validated !== true) {
      // sql-injection-reviewed: the constraint name is a module constant.
      await queryRunner.query(`ALTER TABLE core.audit_log VALIDATE CONSTRAINT ${CONSTRAINT}`);
    }

    const after = await this.state(queryRunner);
    if (!after || after.action !== want || !after.validated || !after.shape) {
      throw new Error(`${this.name}: ${CONSTRAINT} is not the validated ON DELETE ${action} foreign key after the change; refusing to record it`);
    }
  }

  /**
   * The constraint as the catalogue holds it. `shape`: still exactly audit_log(organisation_id) → organisation(id), ON
   * UPDATE NO ACTION, MATCH SIMPLE (independent of search_path, unlike pg_get_constraintdef's text).
   */
  private async state(queryRunner: QueryRunner): Promise<{ action: string; validated: boolean; shape: boolean } | null> {
    const rows: Array<{ action: string; validated: boolean; shape: boolean }> = await queryRunner.query(
      `SELECT c.confdeltype AS action, c.convalidated AS validated,
              (c.confrelid = 'core.organisation'::regclass AND c.confupdtype = 'a' AND c.confmatchtype = 's'
               AND c.conkey = ARRAY[(SELECT a.attnum FROM pg_catalog.pg_attribute a WHERE a.attrelid = 'core.audit_log'::regclass AND a.attname = 'organisation_id')]::int2[]
               AND c.confkey = ARRAY[(SELECT a.attnum FROM pg_catalog.pg_attribute a WHERE a.attrelid = 'core.organisation'::regclass AND a.attname = 'id')]::int2[]) AS shape
         FROM pg_catalog.pg_constraint c
        WHERE c.conrelid = 'core.audit_log'::regclass AND c.conname = $1 AND c.contype = 'f'`,
      [CONSTRAINT],
    );
    return rows[0] ?? null;
  }

  private async assertAuthority(queryRunner: QueryRunner): Promise<void> {
    const [{ ok }] = await queryRunner.query(`SELECT pg_has_role(current_user, 'crewflow', 'USAGE') AS ok`);
    if (!ok) throw new Error(`${this.name} must run as crewflow or the bootstrap identity (core.audit_log owner)`);
  }
}
