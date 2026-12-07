import { MigrationInterface, QueryRunner } from 'typeorm';

import { withCrewflowCoreCreate } from '../core-schema-create-scope';
import { secureOwnerInvariantViolations } from '../secure-owner-invariants';
import { BOOTSTRAP_IDENTITY_SQL, BootstrapIdentityFacts, bootstrapIdentityProblems } from '../worker-dispatch-pointer-sql';
import {
  CORE_STAFF_PUNCH_GUARD_FUNCTION_SQL,
  CORE_STAFF_PUNCH_GUARD_TRIGGER_SQL,
  coreStaffPunchGuardProblems,
  StaffPunchGuardFunctionRow,
  StaffPunchGuardTriggerRow,
} from '../../workspace-schema/attendance-staff-punch-guard-sql';
import {
  ATTENDANCE_STAFF_PUNCH_GUARD_FUNCTION,
  ATTENDANCE_STAFF_PUNCH_GUARD_FUNCTION_SQL,
  attendanceStaffPunchGuardTriggerDownSql,
  attendanceStaffPunchGuardTriggerSql,
} from '../../../../engine/core-modules/upgrade/upgrade-commands/0-7/attendance-staff-punch-guard';

/**
 * DRAFT — NEW SQL, owner SQL review FIRST (finding ATT-GUARD from the review of #353; architecture §5.7 layers 4 and 5).
 * core.attendance (the copy every request uses while HWS is off) gets a ROW-level BEFORE INSERT OR UPDATE OR DELETE guard,
 * core.attendance_staff_punch_guard(): the staff member a row is about may write only their own live clock-in (INSERT) and
 * their own live clock-out of an open row (UPDATE), at server time ±120 s, and may never delete it. Everyone else (managers,
 * the Worker, definers, foreign-key actions) is unchanged. Statements and reasoning: upgrade-commands/0-7/attendance-staff-
 * punch-guard.ts. The workspace-schema copies (HWS on) follow with a workspace command at a structure level of their own.
 *
 * In ONE transaction (CREATE on core held by crewflow only inside the scoped window, core-schema-create-scope.ts), then the
 * end state is checked (the function's owner, INVOKER, search_path, exact body and ACL; the trigger's tgtype, enabled flag and
 * function) and the secure-owner invariants. No table, column, policy, grant or data change. Idempotent (a re-run creates
 * nothing). down(): drops the trigger and the function (the state before).
 */
export class AttendanceStaffPunchGuard1786722160000 implements MigrationInterface {
  name = 'AttendanceStaffPunchGuard1786722160000';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await this.preflight(queryRunner);
    const [exists] = (await queryRunner.query(
      `SELECT pg_catalog.to_regprocedure('${ATTENDANCE_STAFF_PUNCH_GUARD_FUNCTION}()') IS NOT NULL AS present`,
    )) as Array<{ present: boolean }>;
    if (!exists?.present) {
      await withCrewflowCoreCreate(queryRunner, async () => {
        await queryRunner.query(ATTENDANCE_STAFF_PUNCH_GUARD_FUNCTION_SQL);
        await queryRunner.query(`ALTER FUNCTION ${ATTENDANCE_STAFF_PUNCH_GUARD_FUNCTION}() OWNER TO crewflow`);
      });
    }
    await queryRunner.query(`REVOKE ALL ON FUNCTION ${ATTENDANCE_STAFF_PUNCH_GUARD_FUNCTION}() FROM PUBLIC`);
    await queryRunner.query(attendanceStaffPunchGuardTriggerSql('core'));

    const fns = (await queryRunner.query(CORE_STAFF_PUNCH_GUARD_FUNCTION_SQL)) as StaffPunchGuardFunctionRow[];
    const triggers = (await queryRunner.query(CORE_STAFF_PUNCH_GUARD_TRIGGER_SQL)) as StaffPunchGuardTriggerRow[];
    const problems = coreStaffPunchGuardProblems(fns, triggers);
    if (problems.length) throw new Error(`${this.name}: unexpected state after up() (rolled back):\n  ${problems.join('\n  ')}`);
    const violations = await secureOwnerInvariantViolations((sql) => queryRunner.query(sql));
    if (violations.length) throw new Error(`${this.name}: secure-owner invariants violated (rolled back):\n  ${violations.join('\n  ')}`);
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await this.preflight(queryRunner);
    await queryRunner.query(attendanceStaffPunchGuardTriggerDownSql('core'));
    await queryRunner.query(`DROP FUNCTION IF EXISTS ${ATTENDANCE_STAFF_PUNCH_GUARD_FUNCTION}()`);
    const fns = (await queryRunner.query(CORE_STAFF_PUNCH_GUARD_FUNCTION_SQL)) as StaffPunchGuardFunctionRow[];
    const triggers = (await queryRunner.query(CORE_STAFF_PUNCH_GUARD_TRIGGER_SQL)) as StaffPunchGuardTriggerRow[];
    if (fns.length || triggers.length) throw new Error(`${this.name}: guard still present after down() (rolled back).`);
  }

  /** The CF-41 bootstrap identity, inside the migration transaction, with this session resolving names in pg_catalog only. */
  private async preflight(queryRunner: QueryRunner): Promise<void> {
    if (!queryRunner.isTransactionActive) throw new Error(`${this.name}: must run inside the migration transaction.`);
    await queryRunner.query(`SELECT pg_catalog.set_config('search_path', 'pg_catalog, pg_temp', true)`);
    const [f] = (await queryRunner.query(BOOTSTRAP_IDENTITY_SQL)) as BootstrapIdentityFacts[];
    const problems = bootstrapIdentityProblems(f);
    if (problems.length) throw new Error(`${this.name}: refusing to run as ${f?.who ?? 'unknown'}: ${problems.join('; ')}.`);
  }
}
