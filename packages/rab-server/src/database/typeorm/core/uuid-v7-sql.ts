// sql-injection-reviewed-file: SQL definition module (database layer). Fixed text only: no identifier or value from input reaches these statements. Reviewed 2027-01-01 (D-4, SQL-REVIEW-DB-PRS.md §103 / §176).
/**
 * Phase D-4 (owner H51, 2027-01-01 03:10; SQL-REVIEW-DB-PRS.md §103, with the §176 parse fix to §A.2): `core.uuid_v7()`,
 * the RFC 9562 version-7 UUID used ONLY as the `id` column default of the 11 high-insert core tables
 * (UUID_V7_DEFAULT_TABLES). Existing rows keep their ids; every other table, every token and every secret keeps
 * `gen_random_uuid()` / `randomUUID()` (v4).
 *
 * The two bodies, one per PostgreSQL major, and the ownership / grant block, as §103 §A.1–§A.3 give them. The migration
 * UuidV7RowIdDefaults1786725000000 carries its OWN copy of this text (a merged migration never changes when this module
 * does); uuid-v7-sql.spec.ts asserts the two are still byte-identical, and both equal the committed approved copies
 * (uuid-v7.approved-*.sql).
 *
 *   - PG18 and later: a thin SQL wrapper over `pg_catalog.uuidv7()` (native).
 *   - PG16 / PG17: a portable SQL body with the same layout (48-bit Unix ms, version 0111, 12-bit sub-millisecond
 *     fraction, variant 10, 62 random bits from gen_random_uuid()).
 *   - Both: LANGUAGE sql, VOLATILE, PARALLEL SAFE, `SET search_path = pg_catalog, pg_temp`, NOT SECURITY DEFINER, no
 *     dynamic SQL, no table access. Owner rab_secure_owner (NOLOGIN), PUBLIC revoked, EXECUTE to crewflow_app (runtime
 *     inserts) and crewflow (migration inserts).
 *
 * Follow-up, not in this module's callers yet: §103 §A's one-URL bootstrap hook (swap the body after a pg_upgrade 17→18)
 * was left open for lane s2 and has no approved SQL. Until it lands, a database upgraded 17→18 keeps the portable body,
 * which still returns valid v7 ids.
 *
 * Never read a time or an order from an id: `created_at` stays the only source of both (THREAT-MODEL.md "UUID v7 row ids").
 */

/** server_version_num from which the native body is used. */
export const UUID_V7_NATIVE_MIN_SERVER_VERSION_NUM = 180000;

/** The 11 core tables whose `id` default is core.uuid_v7() (§103 §B, owner 03:10). user_session and worker_due_work are NOT here. */
export const UUID_V7_DEFAULT_TABLES = Object.freeze([
  'audit_log',
  'login_history',
  'refresh_token',
  'notification',
  'push_delivery',
  'email_outbox',
  'realtime_event',
  'worker_event',
  'stored_file',
  'ai_message',
  'ai_usage',
] as const);

/** §103 §A.1 (PostgreSQL 18 and later), verbatim. */
export const UUID_V7_NATIVE_FUNCTION_SQL = `CREATE OR REPLACE FUNCTION core.uuid_v7() RETURNS uuid
  LANGUAGE sql VOLATILE PARALLEL SAFE
  SET search_path = pg_catalog, pg_temp
AS $fn$
  SELECT pg_catalog.uuidv7()
$fn$;`;

/** §103 §A.2 (PostgreSQL 16 and 17), with the §176 parse fix (qualified comma forms of overlay / substring). */
export const UUID_V7_PORTABLE_FUNCTION_SQL = `CREATE OR REPLACE FUNCTION core.uuid_v7() RETURNS uuid
  LANGUAGE sql VOLATILE PARALLEL SAFE
  SET search_path = pg_catalog, pg_temp
AS $fn$
  SELECT pg_catalog.encode(
           pg_catalog.set_byte(
             pg_catalog.set_byte(
               pg_catalog.overlay(
                 pg_catalog.uuid_send(pg_catalog.gen_random_uuid()),
                 pg_catalog.substring(pg_catalog.int8send(t.us / 1000), 3, 6),
                 1, 6),
               6, (112 | (((t.us % 1000) * 4096 / 1000) >> 8))::integer),
             7, (((t.us % 1000) * 4096 / 1000) & 255)::integer),
           'hex')::uuid
    FROM (SELECT (extract(epoch FROM pg_catalog.clock_timestamp()) * 1000000)::bigint AS us) AS t
$fn$;`;

/** §103 §A.3, verbatim. */
export const UUID_V7_GRANTS_SQL = `ALTER FUNCTION core.uuid_v7() OWNER TO rab_secure_owner;
REVOKE ALL ON FUNCTION core.uuid_v7() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION core.uuid_v7() TO crewflow_app;
GRANT EXECUTE ON FUNCTION core.uuid_v7() TO crewflow;
COMMENT ON FUNCTION core.uuid_v7() IS
  'RFC 9562 UUID v7 for new row ids (default only). Never read time or order from an id: use created_at.';`;

/** The body for a server of `serverVersionNum` (the same choice the migration's DO block makes in SQL). */
export function uuidV7FunctionSqlFor(serverVersionNum: number): string {
  return serverVersionNum >= UUID_V7_NATIVE_MIN_SERVER_VERSION_NUM ? UUID_V7_NATIVE_FUNCTION_SQL : UUID_V7_PORTABLE_FUNCTION_SQL;
}
