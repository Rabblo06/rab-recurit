import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Backend speed, Agent 2 history sweep SW-7 (owner-approved as is, 2026-12-18): the notification bell's unread count.
 *
 * NotificationService.unreadCount (notification.service.ts) runs on every bell poll (web 60 s ±20 %, 120 s with realtime;
 * the staff and Venue Manager apps on their home screens):
 *   SELECT COUNT(1) AS "cnt" FROM "core"."notification" "n" WHERE "n"."user_id" = $1 AND "n"."read_at" IS NULL
 * The only user index, notification_user_idx (user_id, read_at, created_at DESC), finds the unread rows but the RLS
 * predicate (organisation_id = the bound organisation) must then be checked on every heap row, so the count visits one heap
 * page per page of the user's unread history. Measured as crewflow_owner with the production binding (PostgreSQL 16.15):
 *   - a manager who never opens the bell (1,363 unread after 90 days):  91 buffers (10 days: 14)
 *   - with this index:                                                    4 buffers (10 days: 3), an index-only scan
 * organisation_id is in the key so the RLS predicate is answered from the index; the heap is visited only for pages the
 * visibility map does not mark all-visible (autovacuum keeps it current). Partial on unread rows only: a read notification
 * leaves the index, so its size follows the unread backlog, not the history.
 *
 * It changes no policy, function, trigger, grant, ownership or RLS flag; it adds a read path only. core.notification is a
 * core platform table (it stays in core after C4). Same CONCURRENTLY-only / INVALID-retry handling and `transaction = false`
 * as LoadTestListIndexes1786724310000 (and RefreshTokenLiveFamilyIndex1786724340000, PR #428): an INVALID leftover of a
 * failed concurrent build is dropped (CONCURRENTLY) and rebuilt; the build must end VALID or the migration throws and stays
 * unrecorded, so the next run retries. up() REFUSES to run inside a transaction (no plain-CREATE fallback: it would block
 * every notification insert for the build); only down() keeps the plain locking DROP when TypeORM forces a transaction
 * (migration:revert). Listed in NON_TRANSACTIONAL_MIGRATIONS. Not in production-migration-approval.ts: production approval is
 * a separate owner gate.
 */
const INDEXES: ReadonlyArray<{ name: string; definition: string }> = Object.freeze([
  { name: 'notification_unread_user_idx', definition: 'ON core.notification (user_id, organisation_id) WHERE read_at IS NULL' },
]);
/** Owner of core.notification. */
const TABLE_OWNER = 'crewflow';

export class NotificationUnreadUserIndex1786724350000 implements MigrationInterface {
  name = 'NotificationUnreadUserIndex1786724350000';
  transaction = false;

  public async up(queryRunner: QueryRunner): Promise<void> {
    // Never the plain locking form: inside a forced transaction a plain CREATE INDEX would hold a SHARE lock on
    // core.notification for the whole build and block every notification insert. Refuse instead.
    if (queryRunner.isTransactionActive) {
      throw new Error(`${this.name} must run outside a transaction (CREATE INDEX CONCURRENTLY); refusing the locking form on core.notification`);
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
    if (!ok) throw new Error(`${this.name} must run as ${TABLE_OWNER} or the migration identity (owner of notification)`);
  }
}
