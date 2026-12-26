import { MigrationInterface, QueryRunner } from 'typeorm';

import { PROVISION_WORKSPACE_PRIVILEGE_SHAPE, PROVISION_WORKSPACE_STATE_SQL } from '../provision-workspace-guards-sql';
import { secureOwnerInvariantViolations } from '../secure-owner-invariants';
import { BOOTSTRAP_IDENTITY_SQL, BootstrapIdentityFacts, bootstrapIdentityProblems } from '../worker-dispatch-pointer-sql';
import { workspaceFingerprintMajor } from '../../workspace-schema/v1/expected-fingerprints';
import { assertMeasuredFingerprints } from '../../workspace-schema/placeholder-fingerprints';
import {
  CORE_STAFF_WRITE_GUARD_FUNCTION_SQL,
  CORE_STAFF_WRITE_GUARD_TRIGGER_SQL,
  coreStaffWriteGuardProblems,
  StaffWriteGuardFunctionRow,
  StaffWriteGuardTriggerRow,
} from '../../workspace-schema/staff-write-guard-sql';
import { provisionWorkspaceFunctionLevelSql } from '../../workspace-schema/structure-level-21';
import { PROVISION_PREDECESSOR_SQL } from '../../workspace-schema/structure-level-24';
import { composeServerPathTemplateLevel28 } from '../../workspace-schema/structure-level-28';
import { composeServerPathTemplateLevel29, LEVEL_29_WORKSPACES_SQL } from '../../workspace-schema/structure-level-29';
import { moduleChecksum, modulesThrough } from '../../workspace-schema/workspace-schema-modules';
import { ATTENDANCE_BREAKS_RECEIPTS } from '../../../../engine/core-modules/upgrade/upgrade-commands/0-8/attendance-breaks-receipts';
import { STAFF_WRITE_GUARD } from '../../../../engine/core-modules/upgrade/upgrade-commands/0-8/staff-write-guard';

const LEVEL = 29;

/**
 * NEW SQL, owner SQL review FIRST (security finding ATT-REF-01; structure level 29 on top of #353's level 28, release 0.8.0). The
 * core half of workspace structure level 29; the workspace half is `0.8.0_StaffWriteGuard_1786723620000`
 * (upgrade-commands/0-8/staff-write-guard.ts), applied per existing READY workspace by the workspace command runner after
 * level 28 (and after 0.8.0's SyncStandardObjects data step).
 *
 * Read-only first: the core guard must already be StaffWriteGuard1786723610000's exact end state (the workspace triggers call
 * its core.staff_write_guard(): owner crewflow, INVOKER, the reviewed body, no PUBLIC / crewflow_app EXECUTE, one BEFORE
 * INSERT OR UPDATE OR DELETE row trigger on each of core.shift_assignment, core.shift, core.venue and core.shift_report). Then,
 * in ONE transaction:
 *  1. core.provision_workspace re-created (guarded v3 body) over template(20) + levels 21-28 + the level-29 statement (the
 *     four staff_write_guard triggers), recording module_version 29 and checking the declared level-29 v2 fingerprint of
 *     this server's major;
 *  2. privilege shape, body literal and the secure-owner invariants re-verified.
 * core.verify_workspace_schema_v1 is not touched (the level-28 body; a trigger changes none of its counts). No grant, table,
 * policy or data change.
 * Before any change: core.provision_workspace must be the level-28 body (up) or this level-29 body (down).
 * down(): refused while any workspace schema carries the guard trigger; otherwise the level-28 provision body is restored
 * (the core guard stays: it is StaffWriteGuard1786723610000's).
 */
export class WorkspaceStaffWriteGuard1786723620000 implements MigrationInterface {
  name = 'WorkspaceStaffWriteGuard1786723620000';

  public async up(queryRunner: QueryRunner): Promise<void> {
    const structure = STAFF_WRITE_GUARD.structure!;
    const expected = structure.fingerprints[workspaceFingerprintMajor()];
    if (structure.level !== LEVEL || !expected || !/^[0-9a-f]{64}$/.test(expected) || structure.provisionFunctionLiteral !== `db:provision_workspace@${this.name}`) {
      throw new Error(`${this.name}: the level-${LEVEL} command declares no v2 fingerprint for PostgreSQL ${workspaceFingerprintMajor()} (or a different level / literal); refusing.`);
    }
    // Review C-1c: never a placeholder on a real database (refused by name before anything changes).
    await assertMeasuredFingerprints((sql, params) => queryRunner.query(sql, params), this.name, LEVEL, structure.fingerprints);
    const fp: string = expected;
    const literal: string = structure.provisionFunctionLiteral;
    await this.inTransaction(queryRunner, async () => {
      const fns = (await queryRunner.query(CORE_STAFF_WRITE_GUARD_FUNCTION_SQL)) as StaffWriteGuardFunctionRow[];
      const triggers = (await queryRunner.query(CORE_STAFF_WRITE_GUARD_TRIGGER_SQL)) as StaffWriteGuardTriggerRow[];
      const problems = coreStaffWriteGuardProblems(fns, triggers);
      if (problems.length) {
        throw new Error(`${this.name}: refusing: the core guard is not StaffWriteGuard1786723610000's state (nothing changed):\n  ${problems.join('\n  ')}`);
      }
      await this.assertProvisionPredecessor(queryRunner, 'up', ATTENDANCE_BREAKS_RECEIPTS.structure!.provisionFunctionLiteral!, literal);
      await queryRunner.query(provisionWorkspaceFunctionLevelSql(composeServerPathTemplateLevel29(), modules20(), LEVEL, fp, literal));
      await this.verifyProvisionFunction(queryRunner, literal);
      const violations = await secureOwnerInvariantViolations((sql) => queryRunner.query(sql));
      if (violations.length) throw new Error(`${this.name}: secure-owner invariants violated (rolled back):\n  ${violations.join('\n  ')}`);
    });
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await this.inTransaction(queryRunner, async () => {
      const [{ n }] = (await queryRunner.query(LEVEL_29_WORKSPACES_SQL)) as Array<{ n: number }>;
      if (Number(n) > 0) {
        throw new Error(
          `${this.name}: down() refused: ${Number(n)} workspace schema(s) are at structure level 29 (they carry the staff write guard). ` +
            'Nothing was changed. To roll back, first (owner-run, per workspace) drop the four staff_write_guard triggers and set ' +
            'core.workspace_schema_registry.module_version back to 28, then run down() again.',
        );
      }
      const s28 = ATTENDANCE_BREAKS_RECEIPTS.structure!;
      await this.assertProvisionPredecessor(queryRunner, 'down', STAFF_WRITE_GUARD.structure!.provisionFunctionLiteral!, s28.provisionFunctionLiteral!);
      const fp28 = s28.fingerprints[workspaceFingerprintMajor()];
      if (!fp28) throw new Error(`${this.name}: no level-28 fingerprint for this major`);
      await queryRunner.query(provisionWorkspaceFunctionLevelSql(composeServerPathTemplateLevel28(), modules20(), 28, fp28, s28.provisionFunctionLiteral!));
      await this.verifyProvisionFunction(queryRunner, s28.provisionFunctionLiteral!);
    });
  }

  private async inTransaction(queryRunner: QueryRunner, body: () => Promise<void>): Promise<void> {
    const outer = queryRunner.isTransactionActive;
    if (!outer) await queryRunner.query('BEGIN');
    try {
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

  private async assertProvisionPredecessor(queryRunner: QueryRunner, direction: 'up' | 'down', present: string, absent: string): Promise<void> {
    const [row] = (await queryRunner.query(PROVISION_PREDECESSOR_SQL, [present, absent])) as Array<{ ok: boolean }>;
    if (row?.ok !== true) {
      throw new Error(`${this.name}: refusing to run ${direction}: core.provision_workspace is not the expected predecessor body (want ${present}, not ${absent}). Nothing was changed.`);
    }
  }

  private async verifyProvisionFunction(queryRunner: QueryRunner, appVersion: string): Promise<void> {
    const [p] = (await queryRunner.query(PROVISION_WORKSPACE_STATE_SQL)) as Array<Record<string, unknown>>;
    const shapeOk = Object.entries(PROVISION_WORKSPACE_PRIVILEGE_SHAPE).every(([k, v]) => p?.[k] === v);
    const [body] = (await queryRunner.query(
      `SELECT pg_catalog.strpos(p.prosrc, $1) > 0 AS ours FROM pg_catalog.pg_proc p WHERE p.oid = 'core.provision_workspace(uuid)'::pg_catalog.regprocedure`,
      [appVersion],
    )) as Array<{ ours: boolean }>;
    if (!shapeOk || p?.has_guards !== true || body?.ours !== true) {
      throw new Error(`${this.name}: core.provision_workspace lost its privilege shape or body: ${JSON.stringify(p)}`);
    }
  }
}

function modules20() {
  return modulesThrough(20).map((m) => ({ id: m.id, version: m.version, checksum: moduleChecksum(m) }));
}
