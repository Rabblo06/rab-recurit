import { MigrationInterface, QueryRunner } from 'typeorm';

import { PROVISION_WORKSPACE_PRIVILEGE_SHAPE, PROVISION_WORKSPACE_STATE_SQL } from '../provision-workspace-guards-sql';
import { secureOwnerInvariantViolations } from '../secure-owner-invariants';
import { BOOTSTRAP_IDENTITY_SQL, BootstrapIdentityFacts, bootstrapIdentityProblems } from '../worker-dispatch-pointer-sql';
import { workspaceFingerprintMajor } from '../../workspace-schema/v1/expected-fingerprints';
import { assertMeasuredFingerprints } from '../../workspace-schema/placeholder-fingerprints';
import { provisionWorkspaceFunctionLevelSql } from '../../workspace-schema/structure-level-21';
import { PROVISION_PREDECESSOR_SQL } from '../../workspace-schema/structure-level-24';
import { composeServerPathTemplateLevel29 } from '../../workspace-schema/structure-level-29';
import {
  composeServerPathTemplateLevel30,
  LEVEL_30_WORKSPACES_SQL,
  VERIFY_WORKSPACE_SCHEMA_V1_BEFORE_LEVEL_30_SQL,
  VERIFY_WORKSPACE_SCHEMA_V1_LEVEL_30_SQL,
} from '../../workspace-schema/structure-level-30';
import { moduleChecksum, modulesThrough } from '../../workspace-schema/workspace-schema-modules';
import { STAFF_WRITE_GUARD } from '../../../../engine/core-modules/upgrade/upgrade-commands/0-8/staff-write-guard';
import {
  VENUE_MANAGER_STAFF_WORKER_SCAN,
  VENUE_MANAGER_STAFF_WORKER_SCAN_STATE_SQL,
  venueManagerStaffWorkerScanProblems,
  VenueManagerStaffWorkerScanStateRow,
} from '../../../../engine/core-modules/upgrade/upgrade-commands/0-8/venue-manager-staff-worker-scan';

const LEVEL = 30;

/**
 * #334 review L4 (owner-approved policy SQL, §72; structure level 30 on top of level 29, release 0.8.0). The core half of
 * workspace structure level 30; the workspace half is `0.8.0_VenueManagerStaffWorkerScan_1786724010000`
 * (upgrade-commands/0-8/venue-manager-staff-worker-scan.ts), applied per existing READY workspace by the workspace command
 * runner after level 29.
 *
 * Read-only first: core.venue_manager_staff must already carry VenueManagerStaffWorkerScan1786724000000's exact policy (the
 * workspace copies get the same statement). Then, in ONE transaction:
 *  1. core.verify_workspace_schema_v1 re-created with the level-30 policy count (structure-level-30.ts: 48 policies at a
 *     recorded module_version >= 30, 47 at 28..29, either with no visible version; every other count and rule unchanged);
 *  2. core.provision_workspace re-created (guarded v3 body) over template(20) + levels 21-29 + the level-30 statement (the
 *     worker-only venue_manager_staff policy), recording module_version 30 and checking the declared level-30 v2 fingerprint
 *     of this server's major;
 *  3. privilege shape, body literal and the secure-owner invariants re-verified.
 * No grant, table, function or data change outside these two function bodies.
 * Before any change: core.provision_workspace must be the level-29 body (up) or this level-30 body (down).
 * down(): refused while any workspace schema carries the level-30 policy; otherwise the level-29 provision body and the
 * level-28 verify body are restored (the core policy stays: it is VenueManagerStaffWorkerScan1786724000000's).
 */
export class WorkspaceVenueManagerStaffWorkerScan1786724010000 implements MigrationInterface {
  name = 'WorkspaceVenueManagerStaffWorkerScan1786724010000';

  public async up(queryRunner: QueryRunner): Promise<void> {
    const structure = VENUE_MANAGER_STAFF_WORKER_SCAN.structure!;
    const expected = structure.fingerprints[workspaceFingerprintMajor()];
    if (structure.level !== LEVEL || !expected || !/^[0-9a-f]{64}$/.test(expected) || structure.provisionFunctionLiteral !== `db:provision_workspace@${this.name}`) {
      throw new Error(`${this.name}: the level-${LEVEL} command declares no v2 fingerprint for PostgreSQL ${workspaceFingerprintMajor()} (or a different level / literal); refusing.`);
    }
    // Review C-1c: never a placeholder on a real database (refused by name before anything changes).
    await assertMeasuredFingerprints((sql, params) => queryRunner.query(sql, params), this.name, LEVEL, structure.fingerprints);
    const fp: string = expected;
    const literal: string = structure.provisionFunctionLiteral;
    await this.inTransaction(queryRunner, async () => {
      const rows = (await queryRunner.query(VENUE_MANAGER_STAFF_WORKER_SCAN_STATE_SQL, ['core.venue_manager_staff'])) as VenueManagerStaffWorkerScanStateRow[];
      const problems = venueManagerStaffWorkerScanProblems(rows);
      if (problems.length) {
        throw new Error(`${this.name}: refusing: core.venue_manager_staff is not VenueManagerStaffWorkerScan1786724000000's state (nothing changed):\n  ${problems.join('\n  ')}`);
      }
      await this.assertProvisionPredecessor(queryRunner, 'up', STAFF_WRITE_GUARD.structure!.provisionFunctionLiteral!, literal);
      await queryRunner.query(VERIFY_WORKSPACE_SCHEMA_V1_LEVEL_30_SQL);
      await queryRunner.query(provisionWorkspaceFunctionLevelSql(composeServerPathTemplateLevel30(), modules20(), LEVEL, fp, literal));
      await this.verifyProvisionFunction(queryRunner, literal);
      const violations = await secureOwnerInvariantViolations((sql) => queryRunner.query(sql));
      if (violations.length) throw new Error(`${this.name}: secure-owner invariants violated (rolled back):\n  ${violations.join('\n  ')}`);
    });
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await this.inTransaction(queryRunner, async () => {
      const [{ n }] = (await queryRunner.query(LEVEL_30_WORKSPACES_SQL)) as Array<{ n: number }>;
      if (Number(n) > 0) {
        throw new Error(
          `${this.name}: down() refused: ${Number(n)} workspace schema(s) are at structure level 30 (they carry venue_manager_staff_worker_scan). ` +
            'Nothing was changed. To roll back, first (owner-run, per workspace) drop that policy and set ' +
            'core.workspace_schema_registry.module_version back to 29, then run down() again.',
        );
      }
      const s29 = STAFF_WRITE_GUARD.structure!;
      await this.assertProvisionPredecessor(queryRunner, 'down', VENUE_MANAGER_STAFF_WORKER_SCAN.structure!.provisionFunctionLiteral!, s29.provisionFunctionLiteral!);
      const fp29 = s29.fingerprints[workspaceFingerprintMajor()];
      if (!fp29) throw new Error(`${this.name}: no level-29 fingerprint for this major`);
      await queryRunner.query(provisionWorkspaceFunctionLevelSql(composeServerPathTemplateLevel29(), modules20(), 29, fp29, s29.provisionFunctionLiteral!));
      await this.verifyProvisionFunction(queryRunner, s29.provisionFunctionLiteral!);
      await queryRunner.query(VERIFY_WORKSPACE_SCHEMA_V1_BEFORE_LEVEL_30_SQL);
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
