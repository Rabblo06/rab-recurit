import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Backend speed work, Step 1 (owner brief 2026-12-17; SQL owner-approved verbatim): refresh_token_live_family_idx, a partial
 * index on core.refresh_token (family_id) WHERE revoked_at IS NULL.
 *
 * Every authenticated request checks that its session's refresh-token family is still live (`family_id = sid AND
 * revoked_at IS NULL AND family_expires_at > now()`): twice inside core.resolve_membership_for_session (SECURITY DEFINER,
 * rab_secure_owner) and once more in SessionValidityService.assertActive (the runtime login). Each 15-minute refresh
 * rotation leaves one more REVOKED row in the family, and the only index with family_id led to every row of the family,
 * so the check read the whole history of the session: a 10-day session read ~325 pages per check instead of ~3. The
 * partial index holds only the live rows (one per family in normal operation), so the probe no longer grows with the
 * session's age. revokeFamily (`family_id = $1 AND revoked_at IS NULL`) and the Devices list's EXISTS use it too.
 *
 * core.refresh_token is a pre-auth table owned by rab_secure_owner (FORCE RLS since M-T1); the index is owned by the table
 * owner. Same CONCURRENTLY / INVALID-retry handling and `transaction = false` as RefreshTokenReplacedByIndex1786721450000,
 * with LoadTestListIndexes1786724310000's refusal: up() REFUSES to run inside a transaction (no plain-CREATE fallback: it
 * would hold a SHARE lock on core.refresh_token for the build and block every login and refresh); only down() keeps the
 * plain locking DROP when TypeORM forces a transaction (migration:revert). An INVALID leftover of a failed concurrent build
 * is dropped (CONCURRENTLY) and rebuilt; the build must end VALID or the migration throws (and stays unrecorded, so the
 * next run retries). Listed in NON_TRANSACTIONAL_MIGRATIONS. No table, column, RLS, FORCE, grant, ownership, function or
 * template change. Not in production-migration-approval.ts: production approval is a separate owner gate.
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
    // Never the plain locking form here: inside a forced transaction (e.g. a CLI run with `-t all`) CREATE INDEX would hold
    // a SHARE lock on core.refresh_token for the whole build and block every login, refresh and logout. Refuse instead; the
    // migration stays unrecorded and the normal (non-transactional) run builds it CONCURRENTLY.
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
