import { MigrationInterface, QueryRunner } from 'typeorm';

import { PROVISION_WORKSPACE_PRIVILEGE_SHAPE, PROVISION_WORKSPACE_STATE_SQL } from '../provision-workspace-guards-sql';
import { secureOwnerInvariantViolations } from '../secure-owner-invariants';
import { BOOTSTRAP_IDENTITY_SQL, BootstrapIdentityFacts, bootstrapIdentityProblems } from '../worker-dispatch-pointer-sql';
import { workspaceFingerprintMajor } from '../../workspace-schema/v1/expected-fingerprints';
import { assertMeasuredFingerprints } from '../../workspace-schema/placeholder-fingerprints';
import {
  CORE_PAYROLL_RUN_GUARD_STATE_SQL,
  PAYROLL_RUN_GUARD_FUNCTION_STATE_SQL,
  PayrollRunGuardFunctionRow,
  PayrollRunGuardTriggerRow,
  payrollRunGuardProblems,
} from '../../workspace-schema/payroll-run-transition-guard-sql';
import { provisionWorkspaceFunctionLevelSql } from '../../workspace-schema/structure-level-21';
import { PROVISION_PREDECESSOR_SQL } from '../../workspace-schema/structure-level-24';
import { composeServerPathTemplateLevel26 } from '../../workspace-schema/structure-level-26';
import { composeServerPathTemplateLevel27, LEVEL_27_WORKSPACES_SQL } from '../../workspace-schema/structure-level-27';
import { moduleChecksum, modulesThrough } from '../../workspace-schema/workspace-schema-modules';
import { ATTENDANCE_CORRECTION_INSERT_ONLY } from '../../../../engine/core-modules/upgrade/upgrade-commands/0-7/attendance-correction-insert-only';
import { PAYROLL_RUN_TRANSITION_GUARD } from '../../../../engine/core-modules/upgrade/upgrade-commands/0-7/payroll-run-transition-guard';

const LEVEL = 27;

/**
 * NEW SQL, owner SQL review FIRST (review C-1, release gate; structure level 27 on top of #310's level 26). The core half of
 * workspace structure level 27; the workspace half is `0.7.0_PayrollRunTransitionGuard_1786723510000`
 * (upgrade-commands/0-7/payroll-run-transition-guard.ts), applied per existing READY workspace by the workspace command runner
 * after level 26.
 *
 * Read-only first: the core guard must already be PayrollRunTransitionGuard1786723500000's exact end state (the workspace
 * triggers call its core.payroll_run_transition_guard(): owner crewflow, INVOKER, the reviewed body, no PUBLIC / crewflow_app
 * EXECUTE, one BEFORE UPDATE row trigger on core.payroll_run). Then, in ONE transaction:
 *  1. core.provision_workspace re-created (guarded v3 body) over template(20) + levels 21-26 + the level-27 statements (the
 *     payroll_run guard trigger, and the release-gate own-pay WITH CHECK of payslip_update / payslip_document_insert that the
 *     core copies got from PayslipOwnPayRls1786723000000: upgrade-commands/0-7/payroll-run-transition-guard.ts),
 *     recording module_version 27 and checking the declared level-27 v2 fingerprint of this server's major;
 *  2. privilege shape, body literal and the secure-owner invariants re-verified.
 * core.verify_workspace_schema_v1 is not touched (the level-26 body; a trigger changes none of its counts). No grant, table,
 * policy or data change.
 * Before any change: core.provision_workspace must be the level-26 body (up) or this level-27 body (down).
 * down(): refused while any workspace schema's payroll_run carries the guard trigger; otherwise the level-26 provision body is
 * restored (the core guard stays: it is PayrollRunTransitionGuard1786723500000's).
 */
export class WorkspacePayrollRunTransitionGuard1786723510000 implements MigrationInterface {
  name = 'WorkspacePayrollRunTransitionGuard1786723510000';

  public async up(queryRunner: QueryRunner): Promise<void> {
    const structure = PAYROLL_RUN_TRANSITION_GUARD.structure!;
    const expected = structure.fingerprints[workspaceFingerprintMajor()];
    if (structure.level !== LEVEL || !expected || !/^[0-9a-f]{64}$/.test(expected) || structure.provisionFunctionLiteral !== `db:provision_workspace@${this.name}`) {
      throw new Error(`${this.name}: the level-${LEVEL} command declares no v2 fingerprint for PostgreSQL ${workspaceFingerprintMajor()} (or a different level / literal); refusing.`);
    }
    // Review C-1c: never a placeholder on a real database (refused by name before anything changes).
    await assertMeasuredFingerprints((sql, params) => queryRunner.query(sql, params), this.name, LEVEL, structure.fingerprints);
    const fp: string = expected;
    const literal: string = structure.provisionFunctionLiteral;
    await this.inTransaction(queryRunner, async () => {
      const [fn] = (await queryRunner.query(PAYROLL_RUN_GUARD_FUNCTION_STATE_SQL)) as PayrollRunGuardFunctionRow[];
      const triggers = (await queryRunner.query(CORE_PAYROLL_RUN_GUARD_STATE_SQL)) as PayrollRunGuardTriggerRow[];
      const problems = payrollRunGuardProblems(fn, triggers);
      if (problems.length) {
        throw new Error(`${this.name}: refusing: the core guard is not PayrollRunTransitionGuard1786723500000's state (nothing changed):\n  ${problems.join('\n  ')}`);
      }
      await this.assertProvisionPredecessor(queryRunner, 'up', ATTENDANCE_CORRECTION_INSERT_ONLY.structure!.provisionFunctionLiteral!, literal);
      await queryRunner.query(provisionWorkspaceFunctionLevelSql(composeServerPathTemplateLevel27(), modules20(), LEVEL, fp, literal));
      await this.verifyProvisionFunction(queryRunner, literal);
      const violations = await secureOwnerInvariantViolations((sql) => queryRunner.query(sql));
      if (violations.length) throw new Error(`${this.name}: secure-owner invariants violated (rolled back):\n  ${violations.join('\n  ')}`);
    });
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await this.inTransaction(queryRunner, async () => {
      const [{ n }] = (await queryRunner.query(LEVEL_27_WORKSPACES_SQL)) as Array<{ n: number }>;
      if (Number(n) > 0) {
        throw new Error(
          `${this.name}: down() refused: ${Number(n)} workspace schema(s) are at structure level 27 (their payroll_run carries the transition guard). ` +
            'Nothing was changed. To roll back, first (owner-run, per workspace) drop the trigger payroll_run_transition_guard and set ' +
            'core.workspace_schema_registry.module_version back to 26, then run down() again.',
        );
      }
      const s26 = ATTENDANCE_CORRECTION_INSERT_ONLY.structure!;
      await this.assertProvisionPredecessor(queryRunner, 'down', PAYROLL_RUN_TRANSITION_GUARD.structure!.provisionFunctionLiteral!, s26.provisionFunctionLiteral!);
      const fp26 = s26.fingerprints[workspaceFingerprintMajor()];
      if (!fp26) throw new Error(`${this.name}: no level-26 fingerprint for this major`);
      await queryRunner.query(provisionWorkspaceFunctionLevelSql(composeServerPathTemplateLevel26(), modules20(), 26, fp26, s26.provisionFunctionLiteral!));
      await this.verifyProvisionFunction(queryRunner, s26.provisionFunctionLiteral!);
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
