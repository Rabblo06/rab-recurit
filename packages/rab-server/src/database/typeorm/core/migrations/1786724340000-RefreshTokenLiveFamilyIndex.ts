import { MigrationInterface, QueryRunner } from 'typeorm';

import { inspectLiveFamilyIndex, REFRESH_TOKEN_LIVE_FAMILY_INDEX } from '../refresh-token-live-family-index-sql';

/**
 * Slow-after-days fix (load test 2026-12-17): the per-request session check slows down as a session gets older.
 *
 * session-validity.service.ts checks, on EVERY authenticated request (the `live` CTE; core.resolve_membership_for_session
 * runs the same family predicate twice more, as rab_secure_owner), that the token family still has a live member:
 *   SELECT 1 FROM core.refresh_token WHERE family_id = $1 AND user_id = … AND organisation_id = …
 *     AND revoked_at IS NULL AND family_expires_at > now() LIMIT 1
 * A refresh (every ~15 minutes while an app is open) revokes the old row and inserts a new one in the SAME family
 * (refresh-token.service.ts rotate), and dead rows are kept 181 days (token-cleanup). The only family index,
 * refresh_token_family_idx (family_id), returns every row the family ever had, so the check reads one heap page per
 * refresh the session has ever done:
 *   - new session (1 row):            5 buffers, 0.05 ms
 *   - 10-day session (321 rows):    325 buffers, 1.39 ms   (×2 per request; 90-day sessions ~2,900 rows)
 *   - with this index, any age:       3 buffers, 0.03 ms
 * End to end (realistic k6, 900 people on screen, 2 vCPU): fresh sessions p95 210 ms / p99 303 ms; the same load with
 * 10-day sessions p95 1,127 ms / p99 1,839 ms.
 *
 * Partial on the live rows only: a family has at most one non-revoked row, so the index stays one entry per live
 * session however long the history. It changes no policy, function, trigger, grant or RLS flag; it adds a read path
 * only. Owned by the table owner like every core.refresh_token index. Same CONCURRENTLY-only / INVALID-retry handling and
 * `transaction = false` as LoadTestListIndexes1786724310000. Listed in NON_TRANSACTIONAL_MIGRATIONS. Not in
 * production-migration-approval.ts: production approval is a separate owner gate.
 *
 * Owner decisions 2026-12-19 (audit findings M-1, M-2):
 *  - A1: every probe verifies the existing index's DEFINITION from the catalog (table, column, partial predicate, not unique,
 *    the full pg_get_indexdef text), not its name only (refresh-token-live-family-index-sql.ts). A same-named index that
 *    differs in any way is refused before anything is dropped or built, valid or INVALID, so the migration is never
 *    recorded as done over the wrong index. Validity (indisvalid AND indisready) is checked as before.
 *  - A2: down() is bounded by a lock_timeout. Inside a forced transaction (migration:revert) the plain DROP INDEX takes
 *    ACCESS EXCLUSIVE on core.refresh_token, and while it queues behind a long transaction every login and refresh queues
 *    behind it: SET LOCAL lock_timeout = '5s' makes it give up instead. Outside a transaction the DROP INDEX CONCURRENTLY
 *    gets the same SET lock_timeout = '60s' … RESET as up().
 */
const INDEXES = Object.freeze([REFRESH_TOKEN_LIVE_FAMILY_INDEX]);
/** Owner of core.refresh_token. */
const TABLE_OWNER = 'rab_secure_owner';

export class RefreshTokenLiveFamilyIndex1786724340000 implements MigrationInterface {
  name = 'RefreshTokenLiveFamilyIndex1786724340000';
  transaction = false;

  public async up(queryRunner: QueryRunner): Promise<void> {
    // Never the plain locking form (same rule as LoadTestListIndexes1786724310000): inside a forced transaction a plain
    // CREATE INDEX would hold a SHARE lock on core.refresh_token for the whole build and block every login and refresh.
    if (queryRunner.isTransactionActive) {
      throw new Error(`${this.name} must run outside a transaction (CREATE INDEX CONCURRENTLY); refusing the locking form on core.refresh_token`);
    }
    await this.assertAuthority(queryRunner);
    const cc = 'CONCURRENTLY ';
    await queryRunner.query(`SET lock_timeout = '60s'`);
    try {
      for (const index of INDEXES) {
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
    await this.assertAuthority(queryRunner);
    if (queryRunner.isTransactionActive) {
      // Plain form (migration:revert forces a transaction): ACCESS EXCLUSIVE on core.refresh_token. Bounded so it never
      // queues logins and refreshes behind a long transaction; SET LOCAL ends with the revert's transaction.
      await queryRunner.query(`SET LOCAL lock_timeout = '5s'`);
      for (const index of [...INDEXES].reverse()) await queryRunner.query(`DROP INDEX IF EXISTS core.${index.name}`);
      return;
    }
    await queryRunner.query(`SET lock_timeout = '60s'`);
    try {
      for (const index of [...INDEXES].reverse()) await queryRunner.query(`DROP INDEX CONCURRENTLY IF EXISTS core.${index.name}`);
    } finally {
      await queryRunner.query('RESET lock_timeout');
    }
  }

  /** Read-only catalog probe; refuses (throws) when a same-named index exists with any other definition (A1). */
  private async state(queryRunner: QueryRunner, index: (typeof INDEXES)[number]): Promise<'ABSENT' | 'VALID' | 'INVALID'> {
    const found = await inspectLiveFamilyIndex((sql, params) => queryRunner.query(sql, params), index);
    if (found.mismatches.length > 0) {
      throw new Error(
        `${this.name}: core.${index.name} already exists but is not the approved index (${found.mismatches.join('; ')}); ` +
          'refusing to drop, build or record it. Inspect it, and drop it by hand only if it is not wanted.',
      );
    }
    return found.state;
  }

  private async assertAuthority(queryRunner: QueryRunner): Promise<void> {
    const [{ ok }] = await queryRunner.query(`SELECT pg_has_role(current_user, $1, 'USAGE') AS ok`, [TABLE_OWNER]);
    if (!ok) throw new Error(`${this.name} must run as ${TABLE_OWNER} or the migration identity (owner of refresh_token)`);
  }
}
