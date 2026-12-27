import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * BUG-011 (P3, SQL approved by the owner as H39 D, option D1 (a), no extra CHECK; SQL-REVIEW §97 D): the AI turn stores the
 * UTC day its token reservation was taken against, so every refund or adjustment goes to exactly that day's budget key.
 *
 * Before: a turn reserved tokens on the Node-computed day `utcDay()` before its database transaction, and every later
 * refund worked the day out again from the row's `created_at` (the database's transaction time). A turn submitted just
 * before 00:00 UTC could reserve on day D and be refunded on day D+1: the refund was dropped (no D+1 key yet) or wrongly
 * lowered D+1's use. Token budget only: no money, payroll, attendance or tenant-isolation effect.
 *
 * After: `core.ai_message.budget_day date`, nullable, written once at insert by the two queued-turn INSERTs
 * (ai-conversation.service.ts, ai-continuation.service.ts) with the same day string passed to reserveBudget. Every refund
 * reads `to_char(COALESCE(budget_day, (created_at AT TIME ZONE 'UTC')::date), 'YYYY-MM-DD')`, so rows from before this
 * migration (NULL) keep exactly today's behaviour. Never updated: crewflow_app holds a column-list UPDATE grant that does
 * not include it, and the owner-login grant-parity UPDATE guard's allow-list does not gain it. No GRANT (the table-level
 * INSERT already covers the column), no policy, RLS or FORCE change, no backfill (D4), no CHECK (D2).
 *
 * Locks: a nullable ADD COLUMN with no default is catalogue-only (ACCESS EXCLUSIVE on core.ai_message for milliseconds, no
 * rewrite), bounded by lock_timeout. Transactional. down() drops the column (code of this release must not be running).
 */
export const AI_MESSAGE_BUDGET_DAY_UP_SQL: readonly string[] = [
  `SET LOCAL lock_timeout = '10s'`,
  `ALTER TABLE core.ai_message ADD COLUMN IF NOT EXISTS budget_day date`,
  `COMMENT ON COLUMN core.ai_message.budget_day IS
  'UTC day the turn''s token reservation was taken against (BUG-011). Written once at insert; never updated. NULL on rows from before BUG-011: read as (created_at AT TIME ZONE ''UTC'')::date.'`,
];

export const AI_MESSAGE_BUDGET_DAY_DOWN_SQL: readonly string[] = [`ALTER TABLE core.ai_message DROP COLUMN IF EXISTS budget_day`];

export class AiMessageBudgetDay1786724540000 implements MigrationInterface {
  name = 'AiMessageBudgetDay1786724540000';

  public async up(queryRunner: QueryRunner): Promise<void> {
    for (const sql of AI_MESSAGE_BUDGET_DAY_UP_SQL) await queryRunner.query(sql);
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    for (const sql of AI_MESSAGE_BUDGET_DAY_DOWN_SQL) await queryRunner.query(sql);
  }
}
