import { MigrationInterface, QueryRunner } from 'typeorm';

import { PROVISION_WORKSPACE_PRIVILEGE_SHAPE, PROVISION_WORKSPACE_STATE_SQL } from '../provision-workspace-guards-sql';
import { secureOwnerInvariantViolations } from '../secure-owner-invariants';
import { BOOTSTRAP_IDENTITY_SQL, BootstrapIdentityFacts, bootstrapIdentityProblems } from '../worker-dispatch-pointer-sql';
import { workspaceFingerprintMajor } from '../../workspace-schema/v1/expected-fingerprints';
import { assertMeasuredFingerprints } from '../../workspace-schema/placeholder-fingerprints';
import { provisionWorkspaceFunctionLevelSql } from '../../workspace-schema/structure-level-21';
import { PROVISION_PREDECESSOR_SQL } from '../../workspace-schema/structure-level-24';
import { composeServerPathTemplateLevel30 } from '../../workspace-schema/structure-level-30';
import {
  composeServerPathTemplateLevel31,
  LEVEL_31_WORKSPACES_SQL,
  VERIFY_WORKSPACE_SCHEMA_V1_BEFORE_LEVEL_31_SQL,
  VERIFY_WORKSPACE_SCHEMA_V1_LEVEL_31_SQL,
} from '../../workspace-schema/structure-level-31';
import { moduleChecksum, modulesThrough } from '../../workspace-schema/workspace-schema-modules';
import { VENUE_MANAGER_STAFF_WORKER_SCAN } from '../../../../engine/core-modules/upgrade/upgrade-commands/0-8/venue-manager-staff-worker-scan';
import { WORKSPACE_SCAN_INDEXES_COMMAND } from '../../../../engine/core-modules/upgrade/upgrade-commands/0-8/workspace-scan-indexes';

const LEVEL = 31;

/**
 * Backend speed sweep SW-4 / SW-5 / SW-6 (owner-approved with corrections, 2026-12-18; structure level 31 on top of level 30,
 * release 0.8.0, the next minor). The core half of workspace structure level 31; the workspace half is
 * `0.8.0_WorkspaceScanIndexes_1786724360000` (upgrade-commands/0-8/workspace-scan-indexes.ts), applied per existing READY
 * workspace by the workspace command runner after level 30, which builds the three indexes there with CREATE INDEX
 * CONCURRENTLY first.
 *
 * In ONE transaction (only two function bodies change; no table, index, policy, grant or data in core):
 *  1. core.verify_workspace_schema_v1 re-created with the level-31 index count (structure-level-31.ts: 117 indexes at a
 *     recorded module_version >= 31, 114 at 28..30, either with no visible version; every other count and rule unchanged);
 *  2. core.provision_workspace re-created (guarded v3 body) over template(20) + levels 21-30 + the level-31 statement (the
 *     three partial indexes, each created when missing: a new workspace's tables are empty, so a plain CREATE INDEX inside the
 *     provisioning transaction), recording module_version 31 and checking the declared level-31 v2 fingerprint of this
 *     server's major;
 *  3. privilege shape, body literal and the secure-owner invariants re-verified.
 * Before any change: core.provision_workspace must be the level-30 body (up) or this level-31 body (down).
 * down(): refused while any workspace schema carries a level-31 index; otherwise the level-30 provision body and the level-30
 * verify body are restored.
 */
export class WorkspaceScanIndexes1786724360000 implements MigrationInterface {
  name = 'WorkspaceScanIndexes1786724360000';

  public async up(queryRunner: QueryRunner): Promise<void> {
    const structure = WORKSPACE_SCAN_INDEXES_COMMAND.structure!;
    const expected = structure.fingerprints[workspaceFingerprintMajor()];
    if (structure.level !== LEVEL || !expected || !/^[0-9a-f]{64}$/.test(expected) || structure.provisionFunctionLiteral !== `db:provision_workspace@${this.name}`) {
      throw new Error(`${this.name}: the level-${LEVEL} command declares no v2 fingerprint for PostgreSQL ${workspaceFingerprintMajor()} (or a different level / literal); refusing.`);
    }
    // Review C-1c: never a placeholder on a real database (refused by name before anything changes).
    await assertMeasuredFingerprints((sql, params) => queryRunner.query(sql, params), this.name, LEVEL, structure.fingerprints);
    const fp: string = expected;
    const literal: string = structure.provisionFunctionLiteral;
    await this.inTransaction(queryRunner, async () => {
      await this.assertProvisionPredecessor(queryRunner, 'up', VENUE_MANAGER_STAFF_WORKER_SCAN.structure!.provisionFunctionLiteral!, literal);
      await queryRunner.query(VERIFY_WORKSPACE_SCHEMA_V1_LEVEL_31_SQL);
      await queryRunner.query(provisionWorkspaceFunctionLevelSql(composeServerPathTemplateLevel31(), modules20(), LEVEL, fp, literal));
      await this.verifyProvisionFunction(queryRunner, literal);
      const violations = await secureOwnerInvariantViolations((sql) => queryRunner.query(sql));
      if (violations.length) throw new Error(`${this.name}: secure-owner invariants violated (rolled back):\n  ${violations.join('\n  ')}`);
    });
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await this.inTransaction(queryRunner, async () => {
      const [{ n }] = (await queryRunner.query(LEVEL_31_WORKSPACES_SQL)) as Array<{ n: number }>;
      if (Number(n) > 0) {
        throw new Error(
          `${this.name}: down() refused: ${Number(n)} workspace schema(s) are at structure level 31 (they carry a level-31 index). ` +
            'Nothing was changed. To roll back, first (owner-run, per workspace) drop those indexes and set ' +
            'core.workspace_schema_registry.module_version back to 30, then run down() again.',
        );
      }
      const s30 = VENUE_MANAGER_STAFF_WORKER_SCAN.structure!;
      await this.assertProvisionPredecessor(queryRunner, 'down', WORKSPACE_SCAN_INDEXES_COMMAND.structure!.provisionFunctionLiteral!, s30.provisionFunctionLiteral!);
      const fp30 = s30.fingerprints[workspaceFingerprintMajor()];
      if (!fp30) throw new Error(`${this.name}: no level-30 fingerprint for this major`);
      await queryRunner.query(provisionWorkspaceFunctionLevelSql(composeServerPathTemplateLevel30(), modules20(), 30, fp30, s30.provisionFunctionLiteral!));
      await this.verifyProvisionFunction(queryRunner, s30.provisionFunctionLiteral!);
      await queryRunner.query(VERIFY_WORKSPACE_SCHEMA_V1_BEFORE_LEVEL_31_SQL);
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
