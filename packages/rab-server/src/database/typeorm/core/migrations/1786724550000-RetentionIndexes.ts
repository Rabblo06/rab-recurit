import { MigrationInterface, QueryRunner } from 'typeorm';

import { RETENTION_INDEX_PROBE_SQL, RETENTION_INDEXES, RetentionIndex, RetentionIndexProbeRow, retentionIndexMismatches } from '../retention-indexes-sql';

/**
 * Phase D-1 retention (owner H15 / H49, SQL-REVIEW §93.0, approved 2026-12-26 "exactly as written"): the two read paths the
 * daily retention purges of notifications (N1/N2) and login history (N4) scan.
 *
 *  - `notification_org_created_idx ON core.notification (organisation_id, created_at)`: the N1/N2 purge and its count run per
 *    organisation and range over created_at (read 90 d / unread 180 d, both from created_at; owner Q-D4). The existing
 *    notification indexes lead with user_id.
 *  - `login_history_created_at_idx ON core.login_history (created_at)`: the N4 purge is system-wide by age (1 year). The
 *    existing indexes lead with organisation_id, email or user_id.
 *
 * Nothing is deleted or purged here: the purges themselves are a separate migration and ship with every mode off. This
 * changes no policy, function, trigger, grant or RLS flag; it adds two read paths only, each owned by its table's owner
 * (crewflow / rab_secure_owner) as PostgreSQL always does.
 *
 * Same CONCURRENTLY-only / INVALID-retry handling and `transaction = false` as RefreshTokenLiveFamilyIndex1786724340000:
 *  - up() refuses inside a transaction (a plain CREATE INDEX would hold a SHARE lock and block every notification insert
 *    and every sign-in's login_history row for the whole build);
 *  - a same-named index is checked by its DEFINITION from the catalog (table, columns, btree, not unique, not partial, no
 *    expression), not by name only. One that differs is refused before anything is dropped or built (owner decision A1,
 *    2026-12-19). An INVALID approved index from a failed earlier build is dropped CONCURRENTLY and rebuilt;
 *  - the post-check: the index is valid AND ready, and its owner is the table owner (§93.0);
 *  - authority per table: `pg_has_role(current_user, <table owner>, 'USAGE')`;
 *  - down(): DROP INDEX CONCURRENTLY outside a transaction (lock_timeout 60 s); inside a forced one (migration:revert) the
 *    plain DROP, bounded by SET LOCAL lock_timeout = '5s' so it never queues sign-ins behind a long transaction.
 * Listed in NON_TRANSACTIONAL_MIGRATIONS.
 */
export class RetentionIndexes1786724550000 implements MigrationInterface {
  name = 'RetentionIndexes1786724550000';
  transaction = false;

  public async up(queryRunner: QueryRunner): Promise<void> {
    if (queryRunner.isTransactionActive) {
      throw new Error(`${this.name} must run outside a transaction (CREATE INDEX CONCURRENTLY); refusing the locking form on core.notification / core.login_history`);
    }
    for (const index of RETENTION_INDEXES) await this.assertAuthority(queryRunner, index);
    const cc = 'CONCURRENTLY ';
    await queryRunner.query(`SET lock_timeout = '60s'`);
    try {
      for (const index of RETENTION_INDEXES) {
        // state() refuses a same-named index whose definition differs, before the INVALID drop and after the build alike.
        if ((await this.state(queryRunner, index)) === 'INVALID') await queryRunner.query(`DROP INDEX ${cc}IF EXISTS core.${index.name}`);
        if ((await this.state(queryRunner, index)) === 'ABSENT') {
          await queryRunner.query(`CREATE INDEX ${cc}IF NOT EXISTS ${index.name} ${index.definition}`);
        }
        if ((await this.state(queryRunner, index)) !== 'VALID') throw new Error(`${this.name}: ${index.name} is not valid after the build`);
      }
    } finally {
      await queryRunner.query('RESET lock_timeout');
    }
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    for (const index of RETENTION_INDEXES) await this.assertAuthority(queryRunner, index);
    const reversed = [...RETENTION_INDEXES].reverse();
    if (queryRunner.isTransactionActive) {
      await queryRunner.query(`SET LOCAL lock_timeout = '5s'`);
      for (const index of reversed) await queryRunner.query(`DROP INDEX IF EXISTS core.${index.name}`);
      return;
    }
    await queryRunner.query(`SET lock_timeout = '60s'`);
    try {
      for (const index of reversed) await queryRunner.query(`DROP INDEX CONCURRENTLY IF EXISTS core.${index.name}`);
    } finally {
      await queryRunner.query('RESET lock_timeout');
    }
  }

  /** ABSENT / VALID / INVALID; throws when a same-named index is not the approved one, or is owned by another role. */
  private async state(queryRunner: QueryRunner, index: RetentionIndex): Promise<'ABSENT' | 'VALID' | 'INVALID'> {
    const rows: RetentionIndexProbeRow[] = await queryRunner.query(RETENTION_INDEX_PROBE_SQL, [index.name]);
    const row = rows[0];
    if (!row) return 'ABSENT';
    const mismatches = retentionIndexMismatches(index, row);
    if (mismatches.length > 0) {
      throw new Error(
        `${this.name}: core.${index.name} already exists but is not the approved index (${mismatches.join('; ')}); ` +
          'refusing to drop, build or record it. Inspect it, and drop it by hand only if it is not wanted.',
      );
    }
    if (!row.valid || !row.ready) return 'INVALID';
    if (row.index_owner !== row.table_owner || row.table_owner !== index.owner) {
      throw new Error(`${this.name}: core.${index.name} is owned by ${row.index_owner}, table owner ${row.table_owner}; expected ${index.owner} for both`);
    }
    return 'VALID';
  }

  private async assertAuthority(queryRunner: QueryRunner, index: RetentionIndex): Promise<void> {
    const [{ ok }] = await queryRunner.query(`SELECT pg_has_role(current_user, $1, 'USAGE') AS ok`, [index.owner]);
    if (!ok) throw new Error(`${this.name} must run as ${index.owner} or the migration identity (owner of core.${index.table})`);
  }
}
