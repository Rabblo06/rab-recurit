import { MigrationInterface, QueryRunner } from 'typeorm';

import { secureOwnerInvariantViolations } from '../secure-owner-invariants';
import { BOOTSTRAP_IDENTITY_SQL, BootstrapIdentityFacts, bootstrapIdentityProblems } from '../worker-dispatch-pointer-sql';
import {
  VENUE_MANAGER_STAFF_WORKER_SCAN_STATE_SQL,
  venueManagerStaffWorkerScanDownSql,
  venueManagerStaffWorkerScanProblems,
  venueManagerStaffWorkerScanSql,
  VenueManagerStaffWorkerScanStateRow,
} from '../../../../engine/core-modules/upgrade/upgrade-commands/0-8/venue-manager-staff-worker-scan';

/**
 * #334 review L4 (owner-approved SQL, §72; architecture §5.7 layer 4). core.venue_manager_staff (the copy every request uses
 * while HWS is off) gets ONE permissive SELECT policy, venue_manager_staff_worker_scan: true only for a transaction whose
 * server-bound rab.actor_type is 'worker', on rows of the bound organisation AND workspace. The replacement-staff Worker job
 * reads a Venue Manager's saved team pool through it, so a shift a Venue Manager created gets suggestions from that pool (the
 * send path's rule) instead of none. Statement and reasoning: upgrade-commands/0-8/venue-manager-staff-worker-scan.ts. The
 * workspace-schema copies (HWS on) follow at structure level 30 (WorkspaceVenueManagerStaffWorkerScan1786724010000 and the
 * 0.8.0 workspace command).
 *
 * In the migration transaction: the policy (created only when missing), then the end state is checked (exactly one policy of
 * that name: PERMISSIVE, FOR SELECT, TO PUBLIC, no WITH CHECK, the approved USING clause) and the secure-owner invariants. No
 * table, column, grant, function or data change; every other venue_manager_staff policy is unchanged. down(): drops the
 * policy (the state before). The workspace copies do not depend on this one, so down() is never refused for them.
 */
export class VenueManagerStaffWorkerScan1786724000000 implements MigrationInterface {
  name = 'VenueManagerStaffWorkerScan1786724000000';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await this.preflight(queryRunner);
    await queryRunner.query(venueManagerStaffWorkerScanSql('core'));
    const rows = (await queryRunner.query(VENUE_MANAGER_STAFF_WORKER_SCAN_STATE_SQL, ['core.venue_manager_staff'])) as VenueManagerStaffWorkerScanStateRow[];
    const problems = venueManagerStaffWorkerScanProblems(rows);
    if (problems.length) throw new Error(`${this.name}: unexpected state after up() (rolled back):\n  ${problems.join('\n  ')}`);
    const violations = await secureOwnerInvariantViolations((sql) => queryRunner.query(sql));
    if (violations.length) throw new Error(`${this.name}: secure-owner invariants violated (rolled back):\n  ${violations.join('\n  ')}`);
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await this.preflight(queryRunner);
    await queryRunner.query(venueManagerStaffWorkerScanDownSql('core'));
    const rows = (await queryRunner.query(VENUE_MANAGER_STAFF_WORKER_SCAN_STATE_SQL, ['core.venue_manager_staff'])) as VenueManagerStaffWorkerScanStateRow[];
    if (rows.length) throw new Error(`${this.name}: policy still present after down() (rolled back).`);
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
