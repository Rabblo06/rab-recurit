import { MigrationInterface, QueryRunner } from 'typeorm';

import { NOTIFICATION_TYPE_CHECK_DEF_SQL_1786723410000, notificationTypeCheckIs } from '../report-export-sql';
import {
  NOTIFICATION_PREFERENCE_TYPE_DROP_SQL_1786724320000,
  NOTIFICATION_TYPES_AFTER_1786724320000,
  NOTIFICATION_TYPES_BEFORE_1786724320000,
  notificationPreferenceTypeAddSql1786724320000,
} from '../payroll-rejection-notification-sql';

/**
 * NEW SQL, owner SQL review FIRST (owner decision 6, 2026-11-21). A rejected payroll record notifies the manager who
 * finalised those hours (`payroll_record_rejected`) and the staff member (`payroll_hours_rechecked`, a neutral in-app notice
 * without the reason). `core.notification.type` has no CHECK; only the per-user preference table does, so a preference for
 * the two new types could not be saved without widening it. Same mechanism as ReportExport1786723410000 step 3.
 *
 * In ONE transaction: refuse unless the live CHECK allows exactly BEFORE (main's list, in order); drop and re-add it with
 * BEFORE + the two types; refuse to record unless it then allows exactly AFTER. No grant, policy, table or data change.
 * down(): refuses unless the live CHECK is exactly AFTER, then restores exactly BEFORE. It fails loudly (23514) while a saved
 * preference for one of the two types exists; it never deletes a user's preference.
 *
 * (Renumbered from 1786723010000 when the branch was brought up to date: a timestamp older than migrations already in a
 * release would break the upgrade floor's contiguity rule, and its BEFORE list predated staff_document_expiring and
 * report_export_ready.) Renumbered again from 1786723720000 to 1786724320000 after main's UpgradeOrganisationStep1786724210000:
 * the release floor's ledger attribution refuses a migration that sorts before one already on main. The SQL is unchanged.
 */
export class PayrollRejectionNotificationTypes1786724320000 implements MigrationInterface {
  name = 'PayrollRejectionNotificationTypes1786724320000';

  async up(runner: QueryRunner): Promise<void> {
    await this.inTransaction(runner, async () => {
      await this.assertCheck(runner, NOTIFICATION_TYPES_BEFORE_1786724320000, 'pre-check');
      await runner.query(NOTIFICATION_PREFERENCE_TYPE_DROP_SQL_1786724320000);
      await runner.query(notificationPreferenceTypeAddSql1786724320000(NOTIFICATION_TYPES_AFTER_1786724320000));
      await this.assertCheck(runner, NOTIFICATION_TYPES_AFTER_1786724320000, 'post-condition');
    });
  }

  async down(runner: QueryRunner): Promise<void> {
    await this.inTransaction(runner, async () => {
      await this.assertCheck(runner, NOTIFICATION_TYPES_AFTER_1786724320000, 'down() pre-check');
      await runner.query(NOTIFICATION_PREFERENCE_TYPE_DROP_SQL_1786724320000);
      await runner.query(notificationPreferenceTypeAddSql1786724320000(NOTIFICATION_TYPES_BEFORE_1786724320000));
      await this.assertCheck(runner, NOTIFICATION_TYPES_BEFORE_1786724320000, 'down() post-condition');
    });
  }

  /** Refuse unless the live preference CHECK allows exactly `expected` (in order). */
  private async assertCheck(runner: QueryRunner, expected: readonly string[], stage: string): Promise<void> {
    const rows = (await runner.query(NOTIFICATION_TYPE_CHECK_DEF_SQL_1786723410000)) as Array<{ def: string }>;
    if (rows.length !== 1 || !notificationTypeCheckIs(rows[0]!.def, expected)) {
      throw new Error(`${this.name}: notification_preference_notification_type_check ${stage} failed: expected exactly [${expected.join(', ')}], found ${JSON.stringify(rows)}`);
    }
  }

  private async inTransaction(runner: QueryRunner, body: () => Promise<void>): Promise<void> {
    const outer = runner.isTransactionActive;
    if (!outer) await runner.query('BEGIN');
    try {
      await body();
      if (!outer) await runner.query('COMMIT');
    } catch (error) {
      if (!outer) await runner.query('ROLLBACK');
      throw error;
    }
  }
}
