import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Phase D-4 (owner H51, approved 2026-12-25 "(1) wrapper; (2) yes; (3) yes, out"; build order 2027-01-01 03:10):
 * SQL-REVIEW-DB-PRS.md §103 §B, with §A.1–§A.3 substituted where §B names them, the §176 parse fix to §A.2, and §176 addendum B (owner H231, 2027-01-01 08:10: both bodies LANGUAGE plpgsql).
 *
 * What it does, and nothing else:
 *   1. creates core.uuid_v7(): the native wrapper over pg_catalog.uuidv7() on PostgreSQL 18+, the portable RFC 9562 body on
 *      16/17 (chosen in SQL from server_version_num, inside the DO block); LANGUAGE plpgsql (§176 addendum B, H231), pinned search_path, NOT SECURITY
 *      DEFINER, owned by rab_secure_owner, PUBLIC revoked, EXECUTE to crewflow_app and crewflow only;
 *   2. changes ONLY the `id` column DEFAULT of the 11 high-insert core tables (audit_log, login_history, refresh_token,
 *      notification, push_delivery, email_outbox, realtime_event, worker_event, stored_file, ai_message, ai_usage) from
 *      gen_random_uuid() to core.uuid_v7(). ALTER ... SET DEFAULT is catalog-only: no rewrite, no scan, existing rows keep
 *      their ids; it takes ACCESS EXCLUSIVE briefly, bounded by lock_timeout 5 s;
 *   3. refuses itself (a self-check) unless exactly those 11 core columns carry the new default and no universal_identifier
 *      column does (the metadata tables' v4/v8 CHECK, metadata-tables-sql.ts, stays untouched).
 * Unchanged: column types, NOT NULL, PKs, FKs, indexes, RLS policies and FORCE flags, table grants; user_session.id (the
 * JWT sid, no default), refresh_token.family_id, worker_due_work.id, every universal_identifier, every small table.
 * login_history and refresh_token are owned by rab_secure_owner: the migrating login alters them through its membership, as
 * every migration after Phase 0b does (RefreshTokenLiveFamilyIndex1786724340000, RetentionIndexes1786724850000).
 *
 * down(): the 11 defaults back to gen_random_uuid() (what every one of them was created with). Rows created with v7 ids keep
 * them. The function stays, as §103 §B down says. Correction (security review I-2): no bootstrap creates or owns
 * core.uuid_v7(); this migration does. The "-- down" comment line inside the approved SQL below still says "the bootstrap
 * owns it"; it is approved text, so it stays byte-identical. Leaving the function is harmless: invoker rights, no table
 * access, owned by rab_secure_owner (NOLOGIN), no PUBLIC EXECUTE.
 *
 * Each direction is ONE multi-statement query with no parameters (simple-query protocol: the statements run in order inside
 * the migration's transaction, so SET LOCAL applies to them). uuid-v7-sql.spec.ts compares both with the approved copies
 * (uuid-v7.approved-*.sql), byte for byte.
 */
/** §103 §B up, with §A.1 / §A.2 / §A.3 substituted at their placeholders. */
export const UUID_V7_ROW_ID_DEFAULTS_UP_SQL = `-- up
SET LOCAL lock_timeout = '5s';      -- ALTER ... SET DEFAULT is catalog-only (no rewrite, no scan) but takes ACCESS EXCLUSIVE briefly
DO $do$
BEGIN
  IF pg_catalog.current_setting('server_version_num')::integer >= 180000 THEN
    EXECUTE $q$ CREATE OR REPLACE FUNCTION core.uuid_v7() RETURNS uuid
  LANGUAGE plpgsql VOLATILE PARALLEL SAFE
  SET search_path = pg_catalog, pg_temp
AS $fn$
BEGIN
  RETURN pg_catalog.uuidv7();
END
$fn$; $q$;
  ELSE
    EXECUTE $q$ CREATE OR REPLACE FUNCTION core.uuid_v7() RETURNS uuid
  LANGUAGE plpgsql VOLATILE PARALLEL SAFE
  SET search_path = pg_catalog, pg_temp
AS $fn$
BEGIN
  RETURN (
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
  );
END
$fn$; $q$;
  END IF;
END
$do$;
ALTER FUNCTION core.uuid_v7() OWNER TO rab_secure_owner;
REVOKE ALL ON FUNCTION core.uuid_v7() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION core.uuid_v7() TO crewflow_app;
GRANT EXECUTE ON FUNCTION core.uuid_v7() TO crewflow;
COMMENT ON FUNCTION core.uuid_v7() IS
  'RFC 9562 UUID v7 for new row ids (default only). Never read time or order from an id: use created_at.';

ALTER TABLE core.audit_log       ALTER COLUMN id SET DEFAULT core.uuid_v7();
ALTER TABLE core.login_history   ALTER COLUMN id SET DEFAULT core.uuid_v7();
ALTER TABLE core.refresh_token   ALTER COLUMN id SET DEFAULT core.uuid_v7();
ALTER TABLE core.notification    ALTER COLUMN id SET DEFAULT core.uuid_v7();
ALTER TABLE core.push_delivery   ALTER COLUMN id SET DEFAULT core.uuid_v7();
ALTER TABLE core.email_outbox    ALTER COLUMN id SET DEFAULT core.uuid_v7();
ALTER TABLE core.realtime_event  ALTER COLUMN id SET DEFAULT core.uuid_v7();
ALTER TABLE core.worker_event    ALTER COLUMN id SET DEFAULT core.uuid_v7();
ALTER TABLE core.stored_file     ALTER COLUMN id SET DEFAULT core.uuid_v7();
ALTER TABLE core.ai_message      ALTER COLUMN id SET DEFAULT core.uuid_v7();
ALTER TABLE core.ai_usage        ALTER COLUMN id SET DEFAULT core.uuid_v7();
-- Self-check, refuses the migration on drift. Expected: exactly the 11 columns above have the new default, and no
-- universal_identifier column does.
DO $chk$
DECLARE n integer;
BEGIN
  SELECT count(*) INTO n
    FROM pg_catalog.pg_attrdef d
    JOIN pg_catalog.pg_attribute a ON a.attrelid = d.adrelid AND a.attnum = d.adnum
    JOIN pg_catalog.pg_class c ON c.oid = d.adrelid
    JOIN pg_catalog.pg_namespace s ON s.oid = c.relnamespace
   WHERE s.nspname = 'core' AND pg_catalog.pg_get_expr(d.adbin, d.adrelid) = 'core.uuid_v7()';
  IF n <> 11 THEN RAISE EXCEPTION 'uuid_v7 defaults: expected 11 columns, found %', n; END IF;
  IF EXISTS (SELECT 1 FROM pg_catalog.pg_attrdef d JOIN pg_catalog.pg_attribute a ON a.attrelid = d.adrelid AND a.attnum = d.adnum
              WHERE a.attname = 'universal_identifier' AND pg_catalog.pg_get_expr(d.adbin, d.adrelid) LIKE '%uuid_v7%') THEN
    RAISE EXCEPTION 'uuid_v7 must never be the universal_identifier default (v4/v8 CHECK)';
  END IF;
END
$chk$;`;

/** §103 §B down, verbatim (its first comment line is inaccurate: see the note above; approved text, not edited). */
export const UUID_V7_ROW_ID_DEFAULTS_DOWN_SQL = `-- down: defaults only. The function stays, because the bootstrap owns it and leaving it is harmless.
ALTER TABLE core.audit_log       ALTER COLUMN id SET DEFAULT gen_random_uuid();
ALTER TABLE core.login_history   ALTER COLUMN id SET DEFAULT gen_random_uuid();
ALTER TABLE core.refresh_token   ALTER COLUMN id SET DEFAULT gen_random_uuid();
ALTER TABLE core.notification    ALTER COLUMN id SET DEFAULT gen_random_uuid();
ALTER TABLE core.push_delivery   ALTER COLUMN id SET DEFAULT gen_random_uuid();
ALTER TABLE core.email_outbox    ALTER COLUMN id SET DEFAULT gen_random_uuid();
ALTER TABLE core.realtime_event  ALTER COLUMN id SET DEFAULT gen_random_uuid();
ALTER TABLE core.worker_event    ALTER COLUMN id SET DEFAULT gen_random_uuid();
ALTER TABLE core.stored_file     ALTER COLUMN id SET DEFAULT gen_random_uuid();
ALTER TABLE core.ai_message      ALTER COLUMN id SET DEFAULT gen_random_uuid();
ALTER TABLE core.ai_usage        ALTER COLUMN id SET DEFAULT gen_random_uuid();`;

export class UuidV7RowIdDefaults1786725000000 implements MigrationInterface {
  name = 'UuidV7RowIdDefaults1786725000000';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(UUID_V7_ROW_ID_DEFAULTS_UP_SQL);
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(UUID_V7_ROW_ID_DEFAULTS_DOWN_SQL);
  }
}
