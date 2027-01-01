import { v7 as uuidv7 } from 'uuid';

/**
 * Phase D-4 (owner 2027-01-01 03:10, SQL-REVIEW-DB-PRS.md §103): a NEW ROW ID for one of the 11 busy core tables whose
 * `id` default is core.uuid_v7() (uuid-v7-sql.ts UUID_V7_DEFAULT_TABLES), for the few inserts where the app chooses the
 * id itself, so it must match the database default (login_history pre-auth failure rows, ai_message assistant turns).
 * Without this, those rows would still get v4 ids and the busy indexes would stay random.
 *
 * RFC 9562 version 7 from the `uuid` package (MIT): 48-bit Unix milliseconds, then random bits. Use it ONLY for row ids of
 * those tables. Never use it for a token, a secret, a session id (`sid` / refresh_token.family_id), an invite or reset
 * code, or anything handed to a client as proof of anything. Those keep `randomUUID()` / `randomBytes()`.
 *
 * Never read a time or an order back out of an id: `created_at` is the only source of both (THREAT-MODEL.md "UUID v7 row
 * ids"). This module deliberately exports no decoder.
 */
export function newRowId(): string {
  return uuidv7();
}
