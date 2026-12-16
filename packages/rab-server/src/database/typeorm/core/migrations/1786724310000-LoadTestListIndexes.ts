import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * M9 load test (Lane F, 2026-11-21; packages/rab-docker/docs/hardening/LOAD-TEST.md §5): an index for one of the worst list
 * statements of the console at 5,000 staff / 50,000 shifts.
 *
 * Batch D (2026-12-12, after Part C4): this migration first carried a second index, attendance_workspace_clock_in_idx on
 * core.attendance. Since C4 the runtime reads attendance only from the workspace schemas, so an index on the core copy would
 * serve nothing; it is left out (the owner's choice on the coordinator's option (i)). A workspace attendance index, if the
 * load test still needs one, is a separate workspace-schema change with its own SQL review.
 *
 *  - email_outbox_attachment_file_idx `(attachment_file_id) WHERE attachment_file_id IS NOT NULL`: the shift-report list
 *    (ShiftReportService.listReports, GET /attendance/report/shifts, console and Venue Manager app) runs a LATERAL count
 *    of the e-mails that carried each report's final timesheet, `WHERE eo.attachment_file_id = b.final_file_id`, once per
 *    finalised report. Without an index every probe is a sequential scan of the outbox: 44,887 scans per page here (with
 *    only 153 outbox rows: ~620 ms of the 1.08 s statement), and quadratic as the outbox grows (outbox retention is off in
 *    production). Partial: most outbox rows carry no attachment. 1.08 s -> 0.46 s per page; the rest is the
 *    per-shift aggregation, a query change proposed separately (attendance module).
 *
 * Measured as crewflow_owner (NOBYPASSRLS, FORCE RLS) with the production tenant GUCs, PostgreSQL 16.16.
 * Renumbered 2026-12-09 from the never-merged 1786722700000 (main had moved past it to 1786723620000), and again 2026-12-12
 * to 1786724310000 (after UpgradeOrganisationStep1786724210000 and DropSmtpPasswordEncrypted1786724300000: the release floor
 * refuses a ledger with an older migration missing before later applied ones), same statements; the index-hygiene baseline entry
 * `core.email_outbox(attachment_file_id) -> core.stored_file` is removed with it (the partial index serves that key).
 * core.email_outbox is a core platform table (it stays in core after C4).
 *
 * Same CONCURRENTLY / INVALID-retry handling and `transaction = false` as OutboxClaimIndexes1786721440000: an INVALID leftover
 * of a failed concurrent build is dropped (CONCURRENTLY) and rebuilt; the build must end VALID or the migration throws (and
 * stays unrecorded, so the next run retries). up() REFUSES to run inside a transaction (no plain-CREATE fallback: it would
 * block outbox writes for the build); only down() keeps the plain locking DROP when TypeORM forces a transaction
 * (migration:revert). Listed in NON_TRANSACTIONAL_MIGRATIONS. No table, column, RLS, FORCE, grant, ownership, function or template change.
 * Not in production-migration-approval.ts: production approval is a separate owner gate.
 */
const INDEXES: ReadonlyArray<{ name: string; definition: string }> = Object.freeze([
  { name: 'email_outbox_attachment_file_idx', definition: 'ON core.email_outbox (attachment_file_id) WHERE attachment_file_id IS NOT NULL' },
]);
/** Owner of core.email_outbox. */
const TABLE_OWNER = 'crewflow';

export class LoadTestListIndexes1786724310000 implements MigrationInterface {
  name = 'LoadTestListIndexes1786724310000';
  transaction = false;

  public async up(queryRunner: QueryRunner): Promise<void> {
    // Never the plain locking form here: inside a forced transaction (e.g. a CLI run with `-t all`) CREATE INDEX would hold
    // a SHARE lock on core.email_outbox for the whole build and block every outbox write. Refuse instead; the
    // migration stays unrecorded and the normal (non-transactional) run builds it CONCURRENTLY.
    if (queryRunner.isTransactionActive) {
      throw new Error(`${this.name} must run outside a transaction (CREATE INDEX CONCURRENTLY); refusing the locking form on core.email_outbox`);
    }
    await this.assertAuthority(queryRunner);
    const cc = 'CONCURRENTLY ';
    await queryRunner.query(`SET lock_timeout = '60s'`);
    try {
      for (const index of INDEXES) {
        if ((await this.state(queryRunner, index.name)) === 'INVALID') await queryRunner.query(`DROP INDEX ${cc}IF EXISTS core.${index.name}`);
        if ((await this.state(queryRunner, index.name)) === 'ABSENT') {
          await queryRunner.query(`CREATE INDEX ${cc}IF NOT EXISTS ${index.name} ${index.definition}`);
        }
        if ((await this.state(queryRunner, index.name)) !== 'VALID') throw new Error(`${this.name}: ${index.name} is not valid after the build`);
      }
    } finally {
      await queryRunner.query('RESET lock_timeout');
    }
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await this.assertAuthority(queryRunner);
    const cc = queryRunner.isTransactionActive ? '' : 'CONCURRENTLY ';
    for (const index of [...INDEXES].reverse()) await queryRunner.query(`DROP INDEX ${cc}IF EXISTS core.${index.name}`);
  }

  private async state(queryRunner: QueryRunner, name: string): Promise<'ABSENT' | 'VALID' | 'INVALID'> {
    const rows: Array<{ valid: boolean; ready: boolean }> = await queryRunner.query(
      `SELECT i.indisvalid AS valid, i.indisready AS ready FROM pg_index i
         JOIN pg_class c ON c.oid = i.indexrelid JOIN pg_namespace n ON n.oid = c.relnamespace
        WHERE n.nspname = 'core' AND c.relname = $1`,
      [name],
    );
    if (rows.length === 0) return 'ABSENT';
    return rows[0]!.valid && rows[0]!.ready ? 'VALID' : 'INVALID';
  }

  private async assertAuthority(queryRunner: QueryRunner): Promise<void> {
    const [{ ok }] = await queryRunner.query(`SELECT pg_has_role(current_user, $1, 'USAGE') AS ok`, [TABLE_OWNER]);
    if (!ok) throw new Error(`${this.name} must run as ${TABLE_OWNER} or the migration identity (owner of email_outbox)`);
  }
}
