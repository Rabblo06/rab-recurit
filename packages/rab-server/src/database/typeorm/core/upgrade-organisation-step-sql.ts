// sql-injection-reviewed-file: SQL definition / check module (database layer). Every interpolation is a code constant of this repository (table, policy, setting and role names, patterns, the migration lock key's two halves); no request or row data reaches these templates. Reviewed 2026-12-09 (§75 extension, DRAFT for owner SQL review).
/**
 * §75 extension (owner decision 2026-12-09; DRAFT, owner SQL review FIRST): per-ORGANISATION state of the upgrade runner's
 * organisation commands (engine/core-modules/upgrade/organisation-command-runner.ts). One row when an organisation finishes a
 * step: completed, or failed with a SAFE error class (never a message). A failed organisation is held back on its own: the
 * next start retries only the organisations whose latest attempt failed, while every other organisation, the instance step
 * itself and the workspace pass go on. SQL of migration UpgradeOrganisationStep1786724210000, kept as data so the exact
 * statements can be reviewed, scanned and unit-tested.
 *
 * Shaped like core.upgrade_migration (upgrade-migration-ledger-sql.ts, owner-approved Part B): owned by rab_secure_owner,
 * whose SELECT + INSERT the runtime login crewflow_owner inherits; append-only (nobody holds UPDATE or TRUNCATE; the owner
 * holds DELETE only for the organisation FK cascade, and no DELETE policy exists, so any other DELETE removes nothing);
 * ENABLE + FORCE ROW LEVEL SECURITY; access chosen per transaction by the transaction-local `rab.upgrade_scope`, which only the
 * upgrade code sets. Differences, each because the table is keyed by organisation:
 *   - `organisation_id` NOT NULL with a FK to core.organisation (ON DELETE CASCADE), so tools/check-rls-coverage.ts holds it to
 *     the tenant rule (ENABLE + FORCE, not on any allowlist);
 *   - INSERT only with that organisation BOUND (`organisation_id = core.current_org()`), scope 'upgrade', and this backend
 *     holding the migration advisory lock: a row for organisation X can only be written by the locked upgrade session in a
 *     transaction bound to X;
 *   - SELECT with scope 'upgrade' or 'status': with an organisation bound, that organisation's rows only; with none bound, every
 *     row (the runner's "which organisations are held back" read, the same unbound upgrade read core.upgrade_migration has);
 *   - `error_class` instead of an error message: a short identifier (SQLSTATE_xxxxx, LOCK_TIMEOUT, a refusal class), so no
 *     row data or connection string can be stored;
 *   - no privilege at all for crewflow and crewflow_app, and a RESTRICTIVE deny for crewflow_app (and crewflow_worker through
 *     its membership), as core.upgrade_migration's legacy deny. §78a (owner-approved 2026-12-10): the deny names crewflow_app
 *     only. A policy applies to every role holding the listed role's privileges, and crewflow_owner (the runner, which writes
 *     this table directly) inherits crewflow, so a deny naming crewflow refused the runner itself. crewflow_owner must never
 *     inherit crewflow_app (organisation-commands.integration.spec.ts asserts it in every layout). The organisation commands,
 *     which run as crewflow, are still refused by the missing grant.
 *
 * BOUNDARY (the logbook's accepted SECURITY TRADE-OFF, unchanged): the scope setting is a code-path convention the database
 * enforces, not an authentication; any code running as crewflow_owner could set it. The table holds step names, organisation
 * ids, statuses, attempts and error classes only.
 */
import { LOCK_CLASSID, LOCK_OBJID, UPGRADE_SCOPE_SETTING } from './upgrade-migration-ledger-sql';

export const ORGANISATION_STEP_TABLE = 'core.upgrade_organisation_step';
const VERSION_RE = `(0|[1-9][0-9]{0,3})\\.(0|[1-9][0-9]{0,3})\\.(0|[1-9][0-9]{0,3})`;
/** An organisation step is always a command step: `<version>_<Name>_<13-digit timestamp>`. */
export const ORGANISATION_STEP_NAME_PATTERN_SQL = `^${VERSION_RE}_[A-Za-z][A-Za-z0-9]{0,150}_[0-9]{13}$`;
export const ORGANISATION_STEP_VERSION_PATTERN_SQL = `^${VERSION_RE}$`;
/** A safe error class: an identifier, never a message. */
export const ORGANISATION_STEP_ERROR_CLASS_PATTERN_SQL = '^[A-Za-z][A-Za-z0-9_]{0,63}$';

const SCOPE = `pg_catalog.current_setting('${UPGRADE_SCOPE_SETTING}', true)`;
const HOLDS_MIGRATION_LOCK = `EXISTS (
      SELECT 1 FROM pg_catalog.pg_locks l
       WHERE l.locktype = 'advisory' AND l.granted AND l.pid = pg_catalog.pg_backend_pid()
         AND l.database = (SELECT d.oid FROM pg_catalog.pg_database d WHERE d.datname = pg_catalog.current_database())
         AND l.classid = ${LOCK_CLASSID}::oid AND l.objid = ${LOCK_OBJID}::oid AND l.objsubid = 1)`;

export const ORGANISATION_STEP_TABLE_COMMENT_SQL =
  "'§75: per-organisation state of the upgrade runner''s organisation commands. One row when an organisation finishes a step (completed | failed with a safe error class; attempt = previous + 1 under the migration lock). Written only by the locked upgrade session with the organisation bound (rab.upgrade_scope = upgrade); read with scope upgrade | status. No UPDATE or TRUNCATE privilege and no DELETE policy (the owner holds DELETE only for the organisation cascade). Never an error message.'";

export const ORGANISATION_STEP_UP_SQL: readonly string[] = [
  `CREATE TABLE core.upgrade_organisation_step (
  id uuid NOT NULL DEFAULT pg_catalog.gen_random_uuid(),
  name text NOT NULL,
  organisation_id uuid NOT NULL,
  status text NOT NULL,
  attempt integer NOT NULL,
  executed_by_version text NOT NULL,
  error_class text,
  forced boolean NOT NULL DEFAULT false,
  created_at timestamptz NOT NULL DEFAULT pg_catalog.clock_timestamp(),
  CONSTRAINT upgrade_organisation_step_pkey PRIMARY KEY (id),
  CONSTRAINT upgrade_organisation_step_organisation_fkey FOREIGN KEY (organisation_id)
    REFERENCES core.organisation (id) ON DELETE CASCADE,
  CONSTRAINT upgrade_organisation_step_name_ck CHECK (name ~ '${ORGANISATION_STEP_NAME_PATTERN_SQL}'),
  CONSTRAINT upgrade_organisation_step_status_ck CHECK (status IN ('completed', 'failed')),
  CONSTRAINT upgrade_organisation_step_attempt_ck CHECK (attempt >= 1),
  CONSTRAINT upgrade_organisation_step_version_ck CHECK (executed_by_version ~ '${ORGANISATION_STEP_VERSION_PATTERN_SQL}'),
  CONSTRAINT upgrade_organisation_step_error_class_ck CHECK (
    (status = 'completed' AND error_class IS NULL)
    OR (status = 'failed' AND error_class ~ '${ORGANISATION_STEP_ERROR_CLASS_PATTERN_SQL}'))
)`,
  'CREATE UNIQUE INDEX upgrade_organisation_step_uq ON core.upgrade_organisation_step (name, organisation_id, attempt)',
  'CREATE INDEX upgrade_organisation_step_organisation_idx ON core.upgrade_organisation_step (organisation_id)',
  'ALTER TABLE core.upgrade_organisation_step OWNER TO rab_secure_owner',
  'REVOKE ALL ON TABLE core.upgrade_organisation_step FROM PUBLIC, crewflow, crewflow_app',
  'REVOKE ALL ON TABLE core.upgrade_organisation_step FROM rab_secure_owner',
  // DELETE for the OWNER only, and only so the organisation FK cascade can run (an ON DELETE CASCADE runs as the owner of the
  // referencing table and checks its DELETE privilege; RI actions bypass RLS). Every other DELETE meets FORCE RLS with no
  // DELETE policy and removes nothing. No UPDATE or TRUNCATE for anyone.
  'GRANT SELECT, INSERT, DELETE ON TABLE core.upgrade_organisation_step TO rab_secure_owner',
  'ALTER TABLE core.upgrade_organisation_step ENABLE ROW LEVEL SECURITY',
  'ALTER TABLE core.upgrade_organisation_step FORCE ROW LEVEL SECURITY',
  `CREATE POLICY upgrade_organisation_step_select ON core.upgrade_organisation_step
  AS PERMISSIVE FOR SELECT TO PUBLIC
  USING (
    ${SCOPE} IN ('upgrade', 'status')
    AND (core.current_org() IS NULL OR organisation_id = core.current_org()))`,
  `CREATE POLICY upgrade_organisation_step_insert ON core.upgrade_organisation_step
  AS PERMISSIVE FOR INSERT TO PUBLIC
  WITH CHECK (
    ${SCOPE} = 'upgrade'
    AND organisation_id = core.current_org()
    AND ${HOLDS_MIGRATION_LOCK})`,
  `CREATE POLICY upgrade_organisation_step_runtime_deny ON core.upgrade_organisation_step
  AS RESTRICTIVE FOR ALL TO crewflow_app
  USING (false) WITH CHECK (false)`,
  `COMMENT ON TABLE core.upgrade_organisation_step IS ${ORGANISATION_STEP_TABLE_COMMENT_SQL}`,
];

/** down(): refused while a row exists (the history is kept, no delete path); the count runs in the 'upgrade' read scope. */
export const ORGANISATION_STEP_ROWS_SQL = `SELECT pg_catalog.count(*)::int AS n FROM core.upgrade_organisation_step`;
export const ORGANISATION_STEP_DOWN_SQL: readonly string[] = ['DROP TABLE core.upgrade_organisation_step'];
export const ORGANISATION_STEP_GONE_SQL = `SELECT pg_catalog.to_regclass('core.upgrade_organisation_step') IS NULL AS gone`;

/**
 * Preflight (up / down): a superuser or a login that can act as rab_secure_owner; rab_secure_owner NOLOGIN NOSUPERUSER
 * NOBYPASSRLS; crewflow and crewflow_app present; core.organisation owned by rab_secure_owner with FORCE (the FK target);
 * core.current_org() and core.upgrade_migration present (Part B first); and (up) no table yet.
 */
export const ORGANISATION_STEP_PREFLIGHT_SQL = `
SELECT current_user::text AS who,
       r.rolsuper AS su,
       pg_catalog.pg_has_role(current_user, 'rab_secure_owner'::name, 'USAGE') AS can_act,
       (SELECT s.rolcanlogin OR s.rolsuper OR s.rolbypassrls FROM pg_catalog.pg_roles s WHERE s.rolname = 'rab_secure_owner') AS secure_bad,
       (SELECT pg_catalog.count(*) FROM pg_catalog.pg_roles x WHERE x.rolname IN ('crewflow', 'crewflow_app'))::int AS legacy_roles,
       (SELECT pg_catalog.pg_get_userbyid(c.relowner)::text || ':' || c.relforcerowsecurity::text
          FROM pg_catalog.pg_class c WHERE c.relnamespace = 'core'::regnamespace AND c.relname = 'organisation') AS organisation,
       (pg_catalog.to_regprocedure('core.current_org()') IS NOT NULL) AS current_org,
       (pg_catalog.to_regclass('core.upgrade_migration') IS NOT NULL) AS ledger,
       (pg_catalog.to_regclass('core.upgrade_organisation_step') IS NOT NULL) AS exists_already
  FROM pg_catalog.pg_roles r WHERE r.rolname = current_user`;

/** Post-condition: one row; every column compared exactly with ORGANISATION_STEP_EXPECTED_STATE. */
export const ORGANISATION_STEP_STATE_SQL = `
WITH t AS (
  SELECT c.oid FROM pg_catalog.pg_class c
   WHERE c.relnamespace = 'core'::regnamespace AND c.relname = 'upgrade_organisation_step'
)
SELECT
  (SELECT pg_catalog.pg_get_userbyid(c.relowner) || ':' || c.relkind::text || ':' || c.relrowsecurity::text || ':' || c.relforcerowsecurity::text
     FROM t JOIN pg_catalog.pg_class c ON c.oid = t.oid) AS tables,
  (SELECT pg_catalog.string_agg(x.v, ',' ORDER BY x.v) FROM (
     SELECT CASE WHEN a.grantee = 0 THEN 'PUBLIC' ELSE pg_catalog.pg_get_userbyid(a.grantee)::text END
            || ':' || a.privilege_type || ':' || a.is_grantable::text AS v
       FROM t JOIN pg_catalog.pg_class c ON c.oid = t.oid CROSS JOIN LATERAL pg_catalog.aclexplode(c.relacl) a) x) AS table_acl,
  (SELECT pg_catalog.count(*) FROM t JOIN pg_catalog.pg_attribute a ON a.attrelid = t.oid
     WHERE a.attnum > 0 AND NOT a.attisdropped AND a.attacl IS NOT NULL)::int AS column_acls,
  (SELECT pg_catalog.string_agg(a.attname || ':' || pg_catalog.format_type(a.atttypid, a.atttypmod) || ':' || a.attnotnull::text,
                                ',' ORDER BY a.attnum)
     FROM t JOIN pg_catalog.pg_attribute a ON a.attrelid = t.oid WHERE a.attnum > 0 AND NOT a.attisdropped) AS columns,
  (SELECT pg_catalog.string_agg(k.conname || ':' || k.contype::text
            || CASE WHEN k.contype = 'f' THEN ':' || k.confrelid::regclass::text || ':' || k.confdeltype::text ELSE '' END,
          ',' ORDER BY k.conname)
     FROM t JOIN pg_catalog.pg_constraint k ON k.conrelid = t.oid WHERE k.contype <> 'n') AS constraints,
  (SELECT pg_catalog.string_agg(i.relname || ':' || x.indisunique::text, ',' ORDER BY i.relname)
     FROM t JOIN pg_catalog.pg_index x ON x.indrelid = t.oid JOIN pg_catalog.pg_class i ON i.oid = x.indexrelid) AS indexes,
  (SELECT pg_catalog.string_agg(x.v, ',' ORDER BY x.v) FROM (
     SELECT pol.polname || ':' || pol.polcmd::text || ':' || pol.polpermissive::text || ':'
            || COALESCE((SELECT pg_catalog.string_agg(g.n, '+' ORDER BY g.n)
                           FROM (SELECT CASE WHEN r = 0 THEN 'public' ELSE pg_catalog.pg_get_userbyid(r)::text END AS n
                                   FROM pg_catalog.unnest(pol.polroles) r) g), '') AS v
       FROM t JOIN pg_catalog.pg_policy pol ON pol.polrelid = t.oid) x) AS policies,
  (SELECT pg_catalog.count(*) FROM pg_catalog.pg_trigger g JOIN t ON t.oid = g.tgrelid WHERE NOT g.tgisinternal)::int AS triggers,
  (SELECT pg_catalog.count(*) FROM pg_catalog.pg_rewrite w JOIN t ON t.oid = w.ev_class)::int AS rules`;

export const ORGANISATION_STEP_EXPECTED_STATE = {
  tables: 'rab_secure_owner:r:true:true',
  table_acl: ['rab_secure_owner:DELETE:false', 'rab_secure_owner:INSERT:false', 'rab_secure_owner:SELECT:false'].join(','),
  column_acls: 0,
  columns: [
    'id:uuid:true',
    'name:text:true',
    'organisation_id:uuid:true',
    'status:text:true',
    'attempt:integer:true',
    'executed_by_version:text:true',
    'error_class:text:false',
    'forced:boolean:true',
    'created_at:timestamp with time zone:true',
  ].join(','),
  constraints: [
    'upgrade_organisation_step_attempt_ck:c',
    'upgrade_organisation_step_error_class_ck:c',
    'upgrade_organisation_step_name_ck:c',
    'upgrade_organisation_step_organisation_fkey:f:core.organisation:c',
    'upgrade_organisation_step_pkey:p',
    'upgrade_organisation_step_status_ck:c',
    'upgrade_organisation_step_version_ck:c',
  ].join(','),
  indexes: ['upgrade_organisation_step_organisation_idx:false', 'upgrade_organisation_step_pkey:true', 'upgrade_organisation_step_uq:true'].join(','),
  policies: [
    'upgrade_organisation_step_insert:a:true:public',
    'upgrade_organisation_step_runtime_deny:*:false:crewflow_app',
    'upgrade_organisation_step_select:r:true:public',
  ].join(','),
  triggers: 0,
  rules: 0,
} as const;
