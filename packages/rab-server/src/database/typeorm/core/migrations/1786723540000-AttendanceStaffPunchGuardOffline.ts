import { MigrationInterface, QueryRunner } from 'typeorm';

import { withCrewflowCoreCreate } from '../core-schema-create-scope';
import { secureOwnerInvariantViolations } from '../secure-owner-invariants';
import { BOOTSTRAP_IDENTITY_SQL, BootstrapIdentityFacts, bootstrapIdentityProblems } from '../worker-dispatch-pointer-sql';
import {
  ATTENDANCE_STAFF_PUNCH_GUARD_BODY_MD5,
  ATTENDANCE_STAFF_PUNCH_GUARD_OFFLINE_BODY_MD5,
  CORE_STAFF_PUNCH_GUARD_FUNCTION_SQL,
  CORE_STAFF_PUNCH_GUARD_TRIGGER_SQL,
  coreStaffPunchGuardProblems,
  StaffPunchGuardFunctionRow,
  StaffPunchGuardTriggerRow,
} from '../../workspace-schema/attendance-staff-punch-guard-sql';
import { ATTENDANCE_STAFF_PUNCH_GUARD_FUNCTION } from '../../../../engine/core-modules/upgrade/upgrade-commands/0-7/attendance-staff-punch-guard';
import {
  ATTENDANCE_STAFF_PUNCH_GUARD_BEFORE_OFFLINE_FUNCTION_SQL,
  ATTENDANCE_STAFF_PUNCH_GUARD_OFFLINE_FUNCTION_SQL,
} from '../../../../engine/core-modules/upgrade/upgrade-commands/0-8/attendance-staff-punch-guard-offline';

/**
 * DRAFT — NEW SQL, owner SQL review FIRST (Decision 106, 2026-12-08; finding ATT-GUARD from the review of #353, extended).
 * core.attendance_staff_punch_guard() (#368, AttendanceStaffPunchGuard1786723220000) replaced so it knows the offline provenance
 * columns AttendanceBreaksReceipts1786723520000 adds to attendance: a live punch is exactly today's rule with no claimed time,
 * an offline punch is bounded by the schedule (D3), trusted time for a clock-out (D4), never in the future, synced at server
 * time, and only on a seat not yet reviewed before the shift report is finalised. Statements and reasoning:
 * upgrade-commands/0-8/attendance-staff-punch-guard-offline.ts. The workspace copies get the trigger at structure level 28
 * (workspaceAttendanceBreaksReceiptsSql; WorkspaceAttendanceBreaksReceipts1786723530000 folds it into provisioning).
 *
 * In ONE transaction: CREATE OR REPLACE inside the scoped CREATE-on-core window (core-schema-create-scope.ts; REPLACE keeps the
 * owner crewflow, the ACL and the core.attendance trigger), EXECUTE revoked from PUBLIC again, then the end state is checked
 * (owner, INVOKER, search_path, exact body, ACL; the trigger) and the secure-owner invariants. No table, column, policy, grant
 * or data change. Idempotent. down(): the #368 body back by REPLACE, checked the same way.
 *
 * ROLLBACK MUST BE PAIRED: this down() alone, while AttendanceBreaksReceipts1786723520000's offline columns still exist,
 * refuses EVERY staff clock-in (the #368 allow-list sees offline_recorded = false as a non-NULL unknown column). That fails
 * closed, never open; roll back 1786723520000 right after it (or not at all).
 */
export class AttendanceStaffPunchGuardOffline1786723540000 implements MigrationInterface {
  name = 'AttendanceStaffPunchGuardOffline1786723540000';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await this.replaceWith(queryRunner, ATTENDANCE_STAFF_PUNCH_GUARD_OFFLINE_FUNCTION_SQL, ATTENDANCE_STAFF_PUNCH_GUARD_OFFLINE_BODY_MD5, 'up()');
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await this.replaceWith(queryRunner, ATTENDANCE_STAFF_PUNCH_GUARD_BEFORE_OFFLINE_FUNCTION_SQL, ATTENDANCE_STAFF_PUNCH_GUARD_BODY_MD5, 'down()');
  }

  private async replaceWith(queryRunner: QueryRunner, functionSql: string, bodyMd5: string, step: string): Promise<void> {
    await this.preflight(queryRunner);
    const [before] = (await queryRunner.query(CORE_STAFF_PUNCH_GUARD_FUNCTION_SQL)) as StaffPunchGuardFunctionRow[];
    if (!before) throw new Error(`${this.name}: ${ATTENDANCE_STAFF_PUNCH_GUARD_FUNCTION}() is missing (AttendanceStaffPunchGuard1786723220000 not applied); refusing.`);
    if (before.body_md5 !== bodyMd5) {
      await withCrewflowCoreCreate(queryRunner, async () => {
        await queryRunner.query(functionSql);
      });
    }
    await queryRunner.query(`REVOKE ALL ON FUNCTION ${ATTENDANCE_STAFF_PUNCH_GUARD_FUNCTION}() FROM PUBLIC`);

    const fns = (await queryRunner.query(CORE_STAFF_PUNCH_GUARD_FUNCTION_SQL)) as StaffPunchGuardFunctionRow[];
    const triggers = (await queryRunner.query(CORE_STAFF_PUNCH_GUARD_TRIGGER_SQL)) as StaffPunchGuardTriggerRow[];
    const problems = coreStaffPunchGuardProblems(fns, triggers, bodyMd5);
    if (problems.length) throw new Error(`${this.name}: unexpected state after ${step} (rolled back):\n  ${problems.join('\n  ')}`);
    const violations = await secureOwnerInvariantViolations((sql) => queryRunner.query(sql));
    if (violations.length) throw new Error(`${this.name}: secure-owner invariants violated (rolled back):\n  ${violations.join('\n  ')}`);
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
