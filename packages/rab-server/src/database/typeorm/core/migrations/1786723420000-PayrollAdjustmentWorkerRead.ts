import { MigrationInterface, QueryRunner } from 'typeorm';

import {
  PAYROLL_ADJUSTMENT_SELECT_STATE_SQL,
  PAYROLL_ADJUSTMENT_SELECT_USING_AFTER,
  PAYROLL_ADJUSTMENT_SELECT_USING_BEFORE,
  PAYROLL_ADJUSTMENT_WORKER_READ_DOWN_SQL,
  PAYROLL_ADJUSTMENT_WORKER_READ_UP_SQL,
  PayrollAdjustmentSelectState,
  payrollAdjustmentSelectProblems,
} from '../payroll-adjustment-worker-read-sql';
import { secureOwnerInvariantViolations } from '../secure-owner-invariants';

/**
 * Owner decision 29 follow-up (#340; approved under the owner's blanket SQL approval, coordinator ruling 2026-12-08, logged
 * for the owner, independent review follows): the Worker that builds the payroll run summary report may READ the
 * export's own APPROVED run adjustments. `core.payroll_adjustment`'s `payroll_adjustment_select` USING gains the
 * worker-actor predicate `payroll_record_holiday_pay_select` already has, ANDed with status = 'approved' (#340 review
 * hardening) and still ANDed with the tenant predicate:
 *   TENANT AND (workspace non-venue manager OR own approved line OR (rab.actor_type = 'worker' AND status = 'approved'))
 * SELECT only. No table, grant, trigger, function or other policy changes; the policy keeps its name, PERMISSIVE,
 * FOR SELECT, TO PUBLIC and no WITH CHECK. Exact SQL and reasoning: ../payroll-adjustment-worker-read-sql.ts.
 *
 * In ONE transaction: the stored policy must be EXACTLY the expected one (deparsed USING text, shape, the table's policy
 * set) before anything changes; the ALTER POLICY restates the full predicate; the post-condition re-reads it and requires
 * the exact new text (otherwise the transaction rolls back); then the secure-owner invariants. down() is the mirror: it
 * requires exactly the new predicate (so a partial or foreign state is refused, never overwritten) and restores the exact
 * old one.
 *
 * Renumbered 1786723210000 -> 1786723420000 (merge order; statements byte-identical).
 */
export class PayrollAdjustmentWorkerRead1786723420000 implements MigrationInterface {
  name = 'PayrollAdjustmentWorkerRead1786723420000';

  public async up(queryRunner: QueryRunner): Promise<void> {
    this.assertInTransaction(queryRunner, 'up');
    await this.pinSearchPath(queryRunner);
    await this.assertPolicy(queryRunner, PAYROLL_ADJUSTMENT_SELECT_USING_BEFORE, 'refusing to run up');
    await queryRunner.query(PAYROLL_ADJUSTMENT_WORKER_READ_UP_SQL);
    await this.assertPolicy(queryRunner, PAYROLL_ADJUSTMENT_SELECT_USING_AFTER, 'unexpected state after up (rolled back)');
    const violations = await secureOwnerInvariantViolations((sql) => queryRunner.query(sql));
    if (violations.length) throw new Error(`${this.name}: secure-owner invariants violated (rolled back):\n  ${violations.join('\n  ')}`);
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    this.assertInTransaction(queryRunner, 'down');
    await this.pinSearchPath(queryRunner);
    await this.assertPolicy(queryRunner, PAYROLL_ADJUSTMENT_SELECT_USING_AFTER, 'refusing to run down');
    await queryRunner.query(PAYROLL_ADJUSTMENT_WORKER_READ_DOWN_SQL);
    await this.assertPolicy(queryRunner, PAYROLL_ADJUSTMENT_SELECT_USING_BEFORE, 'unexpected state after down (rolled back)');
  }

  /** The pre-check, the ALTER and the post-condition rely on ONE transaction (a failed post-condition rolls the ALTER back). */
  private assertInTransaction(queryRunner: QueryRunner, direction: 'up' | 'down'): void {
    if (!queryRunner.isTransactionActive) {
      throw new Error(`${this.name}: refusing to run ${direction} outside a transaction (transaction = false is never allowed here).`);
    }
  }

  /** Same as Phase 0b: this transaction resolves names in pg_catalog only; every object named here is schema-qualified. */
  private async pinSearchPath(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`SELECT pg_catalog.set_config('search_path', 'pg_catalog, pg_temp', true)`);
  }

  private async assertPolicy(queryRunner: QueryRunner, expectedUsing: string, what: string): Promise<void> {
    const [state] = (await queryRunner.query(PAYROLL_ADJUSTMENT_SELECT_STATE_SQL)) as PayrollAdjustmentSelectState[];
    const problems = payrollAdjustmentSelectProblems(state, expectedUsing);
    if (problems.length) throw new Error(`${this.name}: ${what}: ${problems.join('; ')}. Nothing was changed.`);
  }
}
