import { MigrationInterface, QueryRunner } from 'typeorm';

import {
  boundedPurgeBody,
  OUTBOX_PURGE_BATCH_BOUND_DOWN_SQL,
  OUTBOX_PURGE_BATCH_BOUND_UP_SQL,
  previousPurgeBody,
  PURGE_FUNCTION_STATE_SQL,
} from '../outbox-purge-batch-bound-sql';
import { OUTBOX_PURGE_SPECS } from '../outbox-retention-sql';

/**
 * BUG-046 (SQL PENDING OWNER REVIEW): one call of `core.purge_terminal_<table>(p_retention, p_batch)` deletes at most
 * `p_batch` rows again. SQL and the full analysis: ../outbox-purge-batch-bound-sql.ts.
 *
 * Before (OutboxRetentionReplay1786719940000): `DELETE ... WHERE id IN (SELECT ... LIMIT p_batch FOR UPDATE SKIP LOCKED)`.
 * Planned as a Nested Loop Semi Join, the subquery re-runs for each outer row and skips the rows the DELETE already
 * removed, so one call could delete every eligible row of the organisation (measured: batch 2, 5 eligible rows, 5 deleted).
 * The daily retention job's batch size, per-scope cap and pause therefore did not bound the work; which rows may be deleted
 * (terminal, past the window, bound organisation only) was never affected.
 *
 * After: the batch is chosen once in a MATERIALIZED CTE and deleted by id. Four CREATE OR REPLACE FUNCTION statements with
 * the same signature, plus the owner and grants re-asserted. No table, index, policy or grant changes; no row is touched.
 * worker_event keeps BUG-014's `event_type <> 'no_show'` (WorkerEventNoShowRetention1786724510000 runs first) in the batch
 * CTE and in the DELETE re-check, so a no-show flag is still never purged.
 *
 * A post-condition refuses to record the migration unless each of the four functions exists exactly once, is SECURITY
 * DEFINER, is owned by crewflow, pins its search_path and stores exactly the expected body. down() restores the immediately
 * previous bodies byte-for-byte (BUG-014's for worker_event), with the same post-condition. Dev/test only, like the migration it corrects: deliberately NOT in
 * production-migration-approval.ts. Runs as the bootstrap identity (or crewflow, the functions' owner).
 */
export class OutboxPurgeBatchBound1786724810000 implements MigrationInterface {
  name = 'OutboxPurgeBatchBound1786724810000';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await this.assertAuthority(queryRunner);
    await queryRunner.query(OUTBOX_PURGE_BATCH_BOUND_UP_SQL);
    await this.assertState(queryRunner, 'up', boundedPurgeBody);
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await this.assertAuthority(queryRunner);
    await queryRunner.query(OUTBOX_PURGE_BATCH_BOUND_DOWN_SQL);
    await this.assertState(queryRunner, 'down', previousPurgeBody);
  }

  private async assertAuthority(queryRunner: QueryRunner): Promise<void> {
    const [{ ok }] = await queryRunner.query(`SELECT pg_has_role(current_user, 'crewflow', 'USAGE') AS ok`);
    if (!ok) throw new Error(`${this.name} must run as crewflow or the bootstrap identity (the purge functions' owner)`);
  }

  private async assertState(queryRunner: QueryRunner, direction: 'up' | 'down', bodyOf: typeof boundedPurgeBody): Promise<void> {
    const names = OUTBOX_PURGE_SPECS.map((s) => `purge_terminal_${s.table}`);
    const bodies = OUTBOX_PURGE_SPECS.map(bodyOf);
    const rows: Array<{ name: string; n: number; definer: boolean; owner_ok: boolean; config_ok: boolean; body_ok: boolean }> =
      await queryRunner.query(PURGE_FUNCTION_STATE_SQL, [names, bodies]);
    const bad = rows.filter((r) => !(r.n === 1 && r.definer && r.owner_ok && r.config_ok && r.body_ok));
    if (rows.length !== names.length || bad.length) {
      throw new Error(`${this.name} ${direction}: purge function state is not as intended: ${JSON.stringify(bad.length ? bad : rows)}`);
    }
  }
}
