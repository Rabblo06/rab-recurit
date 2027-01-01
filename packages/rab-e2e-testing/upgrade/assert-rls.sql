-- ci-upgrade-with-data (TEST-ONLY, disposable CI database): after the upgrade, row-level security still holds on the
-- UPGRADED, SEEDED data. Run by the workflow with psql inside the disposable-postgres container as its superuser
-- (ci_bootstrap), connected to the upgraded database. An independent cross-check next to the real gate
-- (tools/check-rls-coverage.ts, which the workflow also runs on the same database): the gate proves the layout, this proves
-- it on rows the PREVIOUS version wrote and the NEW version's migrations moved or rewrote.
--
-- Fails (ERROR; psql exits 3 under ON_ERROR_STOP) when:
--   A  a table of core or of a workspace schema (workspace_<32 hex>) with an organisation_id column is not ENABLE + FORCE
--      ROW LEVEL SECURITY, or has no policy (NOT_FORCED_ALLOWLIST in tools/check-rls-coverage.ts is empty since M-T1, so
--      no tenant table is exempt from FORCE);
--   B  organisation or platform_admin is missing, or one of the forced tables without organisation_id (organisation,
--      platform_admin, deployment_identity, deployment_identity_history, upgrade_migration, hws_cutover_activation; those
--      that exist) is not ENABLE + FORCE;
--   C  a role named crewflow* or rab_* is SUPERUSER or BYPASSRLS;
--   D  no workspace schema exists, or the seeded tenant tables hold no row (every check below would be vacuous);
--   E  with NO tenant context bound, crewflow_owner (the one runtime login) or crewflow_app (the schema role) reads a
--      tenant row (organisation_id IS NOT NULL) from any core or workspace table it may SELECT. A read the policy refuses
--      with an error (permission denied, a cast of the unset context) discloses nothing and counts as denied.
-- Otherwise prints one NOTICE per part. Reads only: part E runs inside a transaction the script rolls back, under SET LOCAL
-- ROLE, and its reads are count(*) only.
\set ON_ERROR_STOP on
SET client_min_messages = notice;
SET row_security = on;

-- A, B, C, D: the catalogue.
DO $rls_catalogue$
DECLARE
  bad text; n int; tables int; workspaces int; seeded bigint; src text;
BEGIN
  -- A
  SELECT string_agg(format('%I.%I enable=%s force=%s policies=%s', ns.nspname, cl.relname, cl.relrowsecurity, cl.relforcerowsecurity,
                           (SELECT count(*) FROM pg_catalog.pg_policy p WHERE p.polrelid = cl.oid)), ', ' ORDER BY ns.nspname, cl.relname),
         count(*)
    INTO bad, n
    FROM pg_catalog.pg_class cl JOIN pg_catalog.pg_namespace ns ON ns.oid = cl.relnamespace
   WHERE cl.relkind IN ('r', 'p')
     AND (ns.nspname = 'core' OR ns.nspname ~ '^workspace_[0-9a-f]{32}$')
     AND EXISTS (SELECT 1 FROM pg_catalog.pg_attribute a WHERE a.attrelid = cl.oid AND a.attname = 'organisation_id' AND NOT a.attisdropped)
     AND NOT (cl.relrowsecurity AND cl.relforcerowsecurity AND EXISTS (SELECT 1 FROM pg_catalog.pg_policy p WHERE p.polrelid = cl.oid));
  IF bad IS NOT NULL THEN
    RAISE EXCEPTION 'upgrade-with-data A: % tenant table(s) without ENABLE + FORCE RLS and a policy: %', n, bad;
  END IF;
  SELECT count(*) INTO tables
    FROM pg_catalog.pg_class cl JOIN pg_catalog.pg_namespace ns ON ns.oid = cl.relnamespace
   WHERE cl.relkind IN ('r', 'p')
     AND (ns.nspname = 'core' OR ns.nspname ~ '^workspace_[0-9a-f]{32}$')
     AND EXISTS (SELECT 1 FROM pg_catalog.pg_attribute a WHERE a.attrelid = cl.oid AND a.attname = 'organisation_id' AND NOT a.attisdropped);
  RAISE NOTICE 'upgrade-with-data A: ENABLE + FORCE + a policy on all % tenant tables', tables;

  -- B
  SELECT string_agg(t, ', ' ORDER BY t) INTO bad
    FROM unnest(ARRAY['organisation', 'platform_admin']) AS t
   WHERE NOT EXISTS (SELECT 1 FROM pg_catalog.pg_class cl JOIN pg_catalog.pg_namespace ns ON ns.oid = cl.relnamespace
                      WHERE cl.relname = t AND cl.relkind IN ('r', 'p') AND ns.nspname = 'core');
  IF bad IS NOT NULL THEN
    RAISE EXCEPTION 'upgrade-with-data B: core table(s) missing after the upgrade: %', bad;
  END IF;
  SELECT string_agg(format('%I.%I enable=%s force=%s', ns.nspname, cl.relname, cl.relrowsecurity, cl.relforcerowsecurity), ', ' ORDER BY ns.nspname, cl.relname),
         count(*)
    INTO bad, n
    FROM pg_catalog.pg_class cl JOIN pg_catalog.pg_namespace ns ON ns.oid = cl.relnamespace
   WHERE cl.relkind IN ('r', 'p')
     AND ns.nspname NOT IN ('pg_catalog', 'information_schema') AND ns.nspname !~ '^pg_'
     AND cl.relname IN ('organisation', 'platform_admin', 'deployment_identity', 'deployment_identity_history', 'upgrade_migration', 'hws_cutover_activation')
     AND NOT (cl.relrowsecurity AND cl.relforcerowsecurity);
  IF bad IS NOT NULL THEN
    RAISE EXCEPTION 'upgrade-with-data B: % forced table(s) without organisation_id are not ENABLE + FORCE: %', n, bad;
  END IF;
  RAISE NOTICE 'upgrade-with-data B: organisation, platform_admin and the forced non-tenant tables are ENABLE + FORCE';

  -- C
  SELECT string_agg(format('%s super=%s bypassrls=%s', rolname, rolsuper, rolbypassrls), ', ' ORDER BY rolname) INTO bad
    FROM pg_catalog.pg_roles
   WHERE (rolname ~ '^crewflow' OR rolname ~ '^rab_') AND (rolsuper OR rolbypassrls);
  IF bad IS NOT NULL THEN
    RAISE EXCEPTION 'upgrade-with-data C: a crewflow* / rab_* role is SUPERUSER or BYPASSRLS: %', bad;
  END IF;
  RAISE NOTICE 'upgrade-with-data C: no crewflow* / rab_* role is SUPERUSER or BYPASSRLS';

  -- D
  SELECT count(*) INTO workspaces FROM pg_catalog.pg_namespace WHERE nspname ~ '^workspace_[0-9a-f]{32}$';
  IF workspaces = 0 THEN
    RAISE EXCEPTION 'upgrade-with-data D: no workspace schema exists after the upgrade (the seeded workspaces are gone)';
  END IF;
  SELECT string_agg(format('SELECT count(*) AS n FROM %I.%I WHERE organisation_id IS NOT NULL', ns.nspname, cl.relname), ' UNION ALL ')
    INTO src
    FROM pg_catalog.pg_class cl JOIN pg_catalog.pg_namespace ns ON ns.oid = cl.relnamespace
   WHERE cl.relkind IN ('r', 'p')
     AND (ns.nspname = 'core' OR ns.nspname ~ '^workspace_[0-9a-f]{32}$')
     AND EXISTS (SELECT 1 FROM pg_catalog.pg_attribute a WHERE a.attrelid = cl.oid AND a.attname = 'organisation_id' AND NOT a.attisdropped);
  EXECUTE format('SELECT coalesce(sum(n), 0) FROM (%s) x', coalesce(src, 'SELECT 0::bigint AS n')) INTO seeded;
  IF seeded = 0 THEN
    RAISE EXCEPTION 'upgrade-with-data D: the tenant tables hold no row: the seed did not survive the upgrade, or never ran';
  END IF;
  RAISE NOTICE 'upgrade-with-data D: % workspace schema(s), % tenant row(s) in core and the workspace schemas', workspaces, seeded;
END
$rls_catalogue$;

-- E: fail closed with no tenant context, as the runtime roles. Inside a transaction that is rolled back.
BEGIN;
CREATE TEMP TABLE uwd_rls_target (nsp text, rel text) ON COMMIT DROP;
INSERT INTO uwd_rls_target
  SELECT ns.nspname::text, cl.relname::text
    FROM pg_catalog.pg_class cl JOIN pg_catalog.pg_namespace ns ON ns.oid = cl.relnamespace
   WHERE cl.relkind IN ('r', 'p')
     AND (ns.nspname = 'core' OR ns.nspname ~ '^workspace_[0-9a-f]{32}$')
     AND EXISTS (SELECT 1 FROM pg_catalog.pg_attribute a WHERE a.attrelid = cl.oid AND a.attname = 'organisation_id' AND NOT a.attisdropped);
-- The loop below reads uwd_rls_target only as the superuser: each role switch is reset (or rolled back with its
-- subtransaction) before the next row is fetched.
DO $rls_no_context$
DECLARE
  r text; t record; n bigint; readable int; denied int; leaked text; checked_any boolean := false;
BEGIN
  FOREACH r IN ARRAY ARRAY['crewflow_owner', 'crewflow_app'] LOOP
    IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = r) THEN
      IF r = 'crewflow_owner' THEN
        RAISE EXCEPTION 'upgrade-with-data E: role crewflow_owner (the runtime login) does not exist after the upgrade';
      END IF;
      RAISE NOTICE 'upgrade-with-data E: role % does not exist, skipped', r;
      CONTINUE;
    END IF;
    readable := 0; denied := 0; leaked := NULL;
    FOR t IN SELECT nsp, rel FROM uwd_rls_target ORDER BY nsp, rel LOOP
      CONTINUE WHEN NOT has_schema_privilege(r, t.nsp, 'USAGE') OR NOT has_table_privilege(r, format('%I.%I', t.nsp, t.rel), 'SELECT');
      BEGIN
        EXECUTE format('SET LOCAL ROLE %I', r);
        EXECUTE format('SELECT count(*) FROM %I.%I WHERE organisation_id IS NOT NULL', t.nsp, t.rel) INTO n;
        RESET ROLE;
        readable := readable + 1;
        IF n > 0 THEN
          leaked := concat_ws(', ', leaked, format('%I.%I=%s', t.nsp, t.rel, n));
        END IF;
      EXCEPTION WHEN OTHERS THEN
        -- The subtransaction is rolled back, SET LOCAL ROLE with it: the loop continues as the superuser.
        denied := denied + 1;
      END;
    END LOOP;
    IF leaked IS NOT NULL THEN
      RAISE EXCEPTION 'upgrade-with-data E: as % with NO tenant context bound, tenant rows are visible: %', r, leaked;
    END IF;
    IF readable + denied > 0 THEN
      checked_any := true;
    END IF;
    RAISE NOTICE 'upgrade-with-data E: as % with no tenant context: 0 rows from % readable tenant table(s); % refused with an error', r, readable, denied;
  END LOOP;
  IF NOT checked_any THEN
    RAISE EXCEPTION 'upgrade-with-data E: no runtime role may SELECT any tenant table: the fail-closed check would be vacuous';
  END IF;
END
$rls_no_context$;
ROLLBACK;
