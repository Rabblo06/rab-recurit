-- up
SET LOCAL lock_timeout = '5s';      -- ALTER ... SET DEFAULT is catalog-only (no rewrite, no scan) but takes ACCESS EXCLUSIVE briefly
DO $do$
BEGIN
  IF pg_catalog.current_setting('server_version_num')::integer >= 180000 THEN
    EXECUTE $q$ <A.1 text, verbatim> $q$;
  ELSE
    EXECUTE $q$ <A.2 text, verbatim> $q$;
  END IF;
END
$do$;
-- then A.3 verbatim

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
$chk$;
