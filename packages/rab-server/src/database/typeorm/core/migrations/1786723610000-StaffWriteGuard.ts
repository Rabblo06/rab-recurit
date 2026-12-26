import { MigrationInterface, QueryRunner } from 'typeorm';

import { withCrewflowCoreCreate } from '../core-schema-create-scope';
import { secureOwnerInvariantViolations } from '../secure-owner-invariants';
import { BOOTSTRAP_IDENTITY_SQL, BootstrapIdentityFacts, bootstrapIdentityProblems } from '../worker-dispatch-pointer-sql';
import {
  CORE_STAFF_WRITE_GUARD_FUNCTION_SQL,
  CORE_STAFF_WRITE_GUARD_TRIGGER_SQL,
  coreStaffWriteGuardProblems,
  StaffWriteGuardFunctionRow,
  StaffWriteGuardTriggerRow,
} from '../../workspace-schema/staff-write-guard-sql';
import { LEVEL_29_WORKSPACES_SQL } from '../../workspace-schema/structure-level-29';
import {
  STAFF_WRITE_GUARD_FUNCTION,
  STAFF_WRITE_GUARD_FUNCTION_SQL,
  staffWriteGuardTriggerDownSql,
  staffWriteGuardTriggerSql,
} from '../../../../engine/core-modules/upgrade/upgrade-commands/0-8/staff-write-guard';

/**
 * NEW SQL, owner SQL review FIRST (security finding ATT-REF-01, MEDIUM; architecture §5.7 layers 4 and 5). core.shift_assignment,
 * core.shift, core.venue and core.shift_report (the copies every request uses while HWS is off) each get a ROW-level BEFORE
 * INSERT OR UPDATE OR DELETE guard, core.staff_write_guard(): owner roles, the Worker, non-venue managers of the workspace and
 * Venue Managers of the row's venue are unchanged; anyone else (a staff member's own session) may make only the writes the
 * service's staff paths make (accept, decline, check-in and the clock-out's completion on their own seat; the clock-in and
 * completion roll-ups of a shift) and never changes a seat's period, break, rate snapshot, review stamp or owner, a venue, or a
 * shift report. Statements and reasoning: upgrade-commands/0-8/staff-write-guard.ts. The workspace-schema copies (HWS on)
 * follow at structure level 29 (WorkspaceStaffWriteGuard1786723620000 and the 0.8.0 workspace command).
 *
 * In ONE transaction (CREATE on core held by crewflow only inside the scoped window, core-schema-create-scope.ts), then the
 * end state is checked (the function's owner, INVOKER, search_path, exact body and ACL; the four triggers' tgtype, enabled
 * flag and function) and the secure-owner invariants. No table, column, policy, grant or data change. Idempotent (a re-run
 * creates nothing). down(): refused while any workspace schema carries the trigger (structure level 29, whose triggers call
 * this function); otherwise drops the four triggers and the function (the state before).
 */
export class StaffWriteGuard1786723610000 implements MigrationInterface {
  name = 'StaffWriteGuard1786723610000';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await this.preflight(queryRunner);
    const [exists] = (await queryRunner.query(
      `SELECT pg_catalog.to_regprocedure('${STAFF_WRITE_GUARD_FUNCTION}()') IS NOT NULL AS present`,
    )) as Array<{ present: boolean }>;
    if (!exists?.present) {
      await withCrewflowCoreCreate(queryRunner, async () => {
        await queryRunner.query(STAFF_WRITE_GUARD_FUNCTION_SQL);
        await queryRunner.query(`ALTER FUNCTION ${STAFF_WRITE_GUARD_FUNCTION}() OWNER TO crewflow`);
      });
    }
    await queryRunner.query(`REVOKE ALL ON FUNCTION ${STAFF_WRITE_GUARD_FUNCTION}() FROM PUBLIC`);
    await queryRunner.query(staffWriteGuardTriggerSql('core'));

    const fns = (await queryRunner.query(CORE_STAFF_WRITE_GUARD_FUNCTION_SQL)) as StaffWriteGuardFunctionRow[];
    const triggers = (await queryRunner.query(CORE_STAFF_WRITE_GUARD_TRIGGER_SQL)) as StaffWriteGuardTriggerRow[];
    const problems = coreStaffWriteGuardProblems(fns, triggers);
    if (problems.length) throw new Error(`${this.name}: unexpected state after up() (rolled back):\n  ${problems.join('\n  ')}`);
    const violations = await secureOwnerInvariantViolations((sql) => queryRunner.query(sql));
    if (violations.length) throw new Error(`${this.name}: secure-owner invariants violated (rolled back):\n  ${violations.join('\n  ')}`);
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await this.preflight(queryRunner);
    const [{ n }] = (await queryRunner.query(LEVEL_29_WORKSPACES_SQL)) as Array<{ n: number }>;
    if (Number(n) > 0) {
      throw new Error(
        `${this.name}: down() refused: ${Number(n)} workspace schema(s) carry the staff write guard (structure level 29) and call ${STAFF_WRITE_GUARD_FUNCTION}(). ` +
          'Nothing was changed. Roll back WorkspaceStaffWriteGuard1786723620000 and those workspaces first.',
      );
    }
    await queryRunner.query(staffWriteGuardTriggerDownSql('core'));
    await queryRunner.query(`DROP FUNCTION IF EXISTS ${STAFF_WRITE_GUARD_FUNCTION}()`);
    const fns = (await queryRunner.query(CORE_STAFF_WRITE_GUARD_FUNCTION_SQL)) as StaffWriteGuardFunctionRow[];
    const triggers = (await queryRunner.query(CORE_STAFF_WRITE_GUARD_TRIGGER_SQL)) as StaffWriteGuardTriggerRow[];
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
