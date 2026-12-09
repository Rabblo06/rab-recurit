import { MigrationInterface, QueryRunner } from 'typeorm';

import { withCrewflowCoreCreate } from '../core-schema-create-scope';
import { secureOwnerInvariantViolations } from '../secure-owner-invariants';
import { BOOTSTRAP_IDENTITY_SQL, BootstrapIdentityFacts, bootstrapIdentityProblems } from '../worker-dispatch-pointer-sql';
import {
  CORE_PAYROLL_RUN_GUARD_STATE_SQL,
  PAYROLL_RUN_GUARD_FUNCTION_STATE_SQL,
  PayrollRunGuardFunctionRow,
  PayrollRunGuardTriggerRow,
  payrollRunGuardProblems,
} from '../../workspace-schema/payroll-run-transition-guard-sql';
import {
  PAYROLL_RUN_GUARD_FUNCTION_ACL_SQL,
  PAYROLL_RUN_GUARD_FUNCTION_SQL,
  payrollRunTransitionGuardDownSql,
  payrollRunTransitionGuardSql,
} from '../../../../engine/core-modules/upgrade/upgrade-commands/0-7/payroll-run-transition-guard';

/**
 * NEW SQL (architecture §1.1 / §5.7; the payroll_run transition guard planned for 0.7.0 by the #337 review; blanket owner
 * approval 2026-12-07 lists it, pasted in the SQL review with its head SHA).
 *
 * core.payroll_run (the copy every request uses while HWS is off) gets its state machine in the database: a BEFORE UPDATE row
 * trigger calling the new core.payroll_run_transition_guard(), which allows a status change only along
 * PAYROLL_RUN_TRANSITIONS (@rab/shared: prepared → finalised; finalised terminal) and keeps a finalised run's stamp
 * (finalised_at, finalised_by) unchanged, for every writer (23514 otherwise); on prepared → finalised it also refuses the
 * run's creator as finaliser, or a NULL preparer / finaliser (42501; owner decision 5, lead decision 104 a). The service mirrors it with
 * assertTransition(PAYROLL_RUN_TRANSITIONS) (409). Statements and reasoning: upgrade-commands/0-7/payroll-run-transition-guard.ts.
 * The workspace-schema copies (HWS on) follow with a 0.7.0 workspace structure level (the function already serves them).
 *
 * In ONE transaction: identity check (no data preflight is needed: the CHECK payroll_run_status_check already limits every
 * row to the two states, and the trigger judges only future UPDATEs); CREATE OR REPLACE the function and state its owner (crewflow, like core.payroll_record_guard) inside the
 * withCrewflowCoreCreate window, revoke PUBLIC; create the trigger when missing; then the end state is checked (function facts and exact body, one trigger with
 * tgtype 19 and the function) and the secure-owner invariants. No table, column, policy, grant or data change.
 * down(): drops the trigger, then the function (the state before).
 */
export class PayrollRunTransitionGuard1786723500000 implements MigrationInterface {
  name = 'PayrollRunTransitionGuard1786723500000';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await this.inTransaction(queryRunner, async () => {
      // crewflow (the new owner, as core.payroll_record_guard and the table itself) holds CREATE on core only inside this
      // savepoint-scoped window (ALTER ... OWNER TO needs it); the window is revoked and verified before it closes.
      await withCrewflowCoreCreate(queryRunner, async () => {
        await queryRunner.query(PAYROLL_RUN_GUARD_FUNCTION_SQL);
        // migration-object-ownership: the function is owned by crewflow.
        await queryRunner.query(PAYROLL_RUN_GUARD_FUNCTION_ACL_SQL[0]);
      });
      await queryRunner.query(PAYROLL_RUN_GUARD_FUNCTION_ACL_SQL[1]);
      await queryRunner.query(payrollRunTransitionGuardSql('core'));
      const [fn] = (await queryRunner.query(PAYROLL_RUN_GUARD_FUNCTION_STATE_SQL)) as PayrollRunGuardFunctionRow[];
      const triggers = (await queryRunner.query(CORE_PAYROLL_RUN_GUARD_STATE_SQL)) as PayrollRunGuardTriggerRow[];
      const problems = payrollRunGuardProblems(fn, triggers);
      if (problems.length) throw new Error(`${this.name}: unexpected state after up() (rolled back):\n  ${problems.join('\n  ')}`);
      const violations = await secureOwnerInvariantViolations((sql) => queryRunner.query(sql));
      if (violations.length) throw new Error(`${this.name}: secure-owner invariants violated (rolled back):\n  ${violations.join('\n  ')}`);
    });
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await this.inTransaction(queryRunner, async () => {
      await queryRunner.query(payrollRunTransitionGuardDownSql('core'));
      const triggers = (await queryRunner.query(CORE_PAYROLL_RUN_GUARD_STATE_SQL)) as PayrollRunGuardTriggerRow[];
      if (triggers.length) throw new Error(`${this.name}: the guard trigger is still present after down() (rolled back).`);
      // Refuses (2BP01) while any other trigger, e.g. a workspace copy's, still uses the function: fail closed.
      await queryRunner.query(`DROP FUNCTION IF EXISTS core.payroll_run_transition_guard()`);
    });
  }

  private async inTransaction(queryRunner: QueryRunner, body: () => Promise<void>): Promise<void> {
    const outer = queryRunner.isTransactionActive;
    if (!outer) await queryRunner.query('BEGIN');
    try {
      // This session resolves names in pg_catalog only; every object named here is core-qualified.
      await queryRunner.query(`SELECT pg_catalog.set_config('search_path', 'pg_catalog, pg_temp', true)`);
      const [f] = (await queryRunner.query(BOOTSTRAP_IDENTITY_SQL)) as BootstrapIdentityFacts[];
      const problems = bootstrapIdentityProblems(f);
      if (problems.length) throw new Error(`${this.name}: refusing to run as ${f?.who ?? 'unknown'}: ${problems.join('; ')}.`);
      await body();
      if (!outer) await queryRunner.query('COMMIT');
    } catch (error) {
      if (!outer) await queryRunner.query('ROLLBACK');
      throw error;
    }
  }
}
