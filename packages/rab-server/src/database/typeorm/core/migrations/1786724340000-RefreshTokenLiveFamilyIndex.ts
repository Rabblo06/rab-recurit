import { MigrationInterface, QueryRunner } from 'typeorm';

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
 */
const INDEXES: ReadonlyArray<{ name: string; definition: string }> = Object.freeze([
  { name: 'refresh_token_live_family_idx', definition: 'ON core.refresh_token (family_id) WHERE revoked_at IS NULL' },
]);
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
    if (!ok) throw new Error(`${this.name} must run as ${TABLE_OWNER} or the migration identity (owner of refresh_token)`);
  }
}
