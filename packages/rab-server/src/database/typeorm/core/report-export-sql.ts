// sql-injection-reviewed-file: SQL definition / check module (database layer). Every interpolation is a code constant of this repository (table names, policy predicates and value lists written out below); no request or row data reaches these templates.
/**
 * ReportExport1786723410000's statements and checks, kept as data so they can be reviewed, scanned and unit-tested.
 * They live here, not in the migration file, because TypeORM loads EVERY function export of a file under core/migrations
 * as a migration class (an exported helper there fails migrate-on-start). The migration file exports its class only.
 */
import { NOTIFICATION_TYPES_AFTER_1786722300000 } from './staff-document-sql';

const TABLE = 'core.report_export';
const FILE = 'core.report_export_file';
const OWNER = `organisation_id = core.current_org() AND workspace_id = core.current_workspace() AND requested_by = core.current_uid()`;
const WORKER = `current_setting('rab.actor_type', true) = 'worker' AND organisation_id = core.current_org() AND workspace_id = core.current_workspace()`;
const SECURE_ONLY = `(CURRENT_USER = 'rab_secure_owner'::name AND organisation_id = core.current_org() AND workspace_id = core.current_workspace())`;

export const REPORT_EXPORT_POLICIES_1786723410000 = ['report_export_insert', 'report_export_select', 'report_export_worker_select', 'report_export_worker_update'] as const;
export const REPORT_EXPORT_FILE_POLICIES_1786723410000 = ['report_export_file_runtime_deny', 'report_export_file_secure_owner_definer'] as const;
export const REPORT_EXPORT_INSERT_COLUMNS_1786723410000 = [
  'organisation_id',
  'workspace_id',
  'requested_by',
  'report_key',
  'period_from',
  'period_to',
  'venue_id',
  'payroll_run_id',
  'include_pay',
  'include_hours',
  'scope_kind',
  'scope_owner_user_id',
  'scope_venue_ids',
] as const;
export const REPORT_EXPORT_UPDATE_COLUMNS_1786723410000 = ['status', 'attempts', 'error_code', 'row_count', 'csv_bytes', 'ready_at', 'file_expires_at', 'file_deleted_at', 'updated_at'] as const;
export const REPORT_EXPORT_FILE_FUNCTIONS_1786723410000 = [
  'core.report_export_file_put(uuid, uuid, text)',
  'core.report_export_file_issue_link(uuid, text)',
  'core.report_export_file_take(uuid, text)',
  'core.report_export_file_purge(uuid)',
  'core.report_export_file_sweep_expired(integer)',
] as const;
/** Frozen copy of @rab/shared REPORT_KEYS at this migration. */
export const REPORT_KEYS_1786723410000 = ['hours_and_pay_by_venue', 'attendance_exceptions', 'weekly_hours_per_staff', 'fill_rate_by_venue', 'payroll_run_summary'] as const;

/** The preference CHECK as main left it (StaffDocumentSchema1786722300000). Imported, never copied. */
export const NOTIFICATION_TYPES_BEFORE_1786723410000: readonly string[] = NOTIFICATION_TYPES_AFTER_1786722300000;
export const NOTIFICATION_TYPES_AFTER_1786723410000: readonly string[] = Object.freeze([...NOTIFICATION_TYPES_BEFORE_1786723410000, 'report_export_ready']);
export const NOTIFICATION_TYPE_CHECK_DEF_SQL_1786723410000 = `SELECT pg_get_constraintdef(oid) AS def FROM pg_constraint WHERE conrelid = 'core.notification_preference'::regclass AND conname = 'notification_preference_notification_type_check'`;
/**
 * The values a deparsed `notification_type IN (...)` CHECK allows, in order, or null when the definition has any other
 * shape (a different column, operator, cast or an extra condition) — a shape this migration does not recognise is drift.
 */
export function notificationTypeCheckValues(def: unknown): string[] | null {
  if (typeof def !== 'string') return null;
  const m = /^CHECK \(\(notification_type = ANY \(ARRAY\[(.*)\]\)\)\)$/.exec(def);
  if (!m) return null;
  const values: string[] = [];
  for (const part of m[1]!.split(', ')) {
    const v = /^'([a-z0-9_]+)'::text$/.exec(part);
    if (!v) return null;
    values.push(v[1]!);
  }
  return values;
}
/** True only when the CHECK allows exactly `expected`, in order: no value missing, none extra. */
export function notificationTypeCheckIs(def: unknown, expected: readonly string[]): boolean {
  const values = notificationTypeCheckValues(def);
  return values !== null && values.length === expected.length && values.every((v, i) => v === expected[i]);
}
const list = (values: readonly string[]) => values.map((v) => `'${v}'`).join(', ');

export const REPORT_EXPORT_TABLE_SQL_1786723410000 = `
CREATE TABLE ${TABLE} (
  id                   uuid        PRIMARY KEY DEFAULT gen_random_uuid(),
  organisation_id      uuid        NOT NULL,
  workspace_id         uuid        NOT NULL,
  requested_by         uuid        NOT NULL,
  report_key           text        NOT NULL,
  period_from          date,
  period_to            date,
  venue_id             uuid,
  payroll_run_id       uuid,
  include_pay          boolean     NOT NULL,
  include_hours        boolean     NOT NULL,
  scope_kind           text        NOT NULL,
  scope_owner_user_id  uuid,
  scope_venue_ids      uuid[]      NOT NULL DEFAULT '{}',
  status               text        NOT NULL DEFAULT 'pending',
  attempts             integer     NOT NULL DEFAULT 0,
  error_code           text,
  row_count            integer,
  csv_bytes            integer,
  ready_at             timestamptz,
  file_expires_at      timestamptz,
  file_deleted_at      timestamptz,
  created_at           timestamptz NOT NULL DEFAULT now(),
  updated_at           timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT report_export_organisation_fkey FOREIGN KEY (organisation_id) REFERENCES core.organisation(id) ON DELETE CASCADE,
  CONSTRAINT report_export_file_target_key UNIQUE (id, organisation_id, workspace_id, requested_by),
  CONSTRAINT report_export_report_key_check CHECK (report_key IN (${list(REPORT_KEYS_1786723410000)})),
  CONSTRAINT report_export_params_check CHECK (
    CASE WHEN report_key = 'payroll_run_summary'
      THEN payroll_run_id IS NOT NULL AND period_from IS NULL AND period_to IS NULL AND venue_id IS NULL
      ELSE payroll_run_id IS NULL AND period_from IS NOT NULL AND period_to IS NOT NULL
           AND period_to >= period_from AND period_to - period_from <= 365
    END
  ),
  CONSTRAINT report_export_scope_check CHECK (
    (scope_kind = 'owner' AND scope_owner_user_id IS NOT NULL AND cardinality(scope_venue_ids) = 0)
    OR (scope_kind = 'venue' AND scope_owner_user_id IS NULL AND cardinality(scope_venue_ids) BETWEEN 1 AND 500
        AND NOT include_pay AND report_key <> 'payroll_run_summary'
        AND (venue_id IS NULL OR venue_id = ANY (scope_venue_ids)))
  ),
  CONSTRAINT report_export_status_check CHECK (status IN ('pending', 'ready', 'failed', 'expired')),
  CONSTRAINT report_export_attempts_check CHECK (attempts BETWEEN 0 AND 3),
  CONSTRAINT report_export_error_check CHECK ((status = 'failed') = (error_code IS NOT NULL) AND (error_code IS NULL OR error_code IN ('too_large', 'not_found', 'build_failed'))),
  CONSTRAINT report_export_file_check CHECK (
    (status IN ('ready', 'expired')) = (ready_at IS NOT NULL)
    AND (ready_at IS NULL) = (file_expires_at IS NULL)
    AND (ready_at IS NULL) = (csv_bytes IS NULL)
    AND (file_expires_at IS NULL OR file_expires_at = ready_at + interval '24 hours')
    AND (status = 'expired') = (file_deleted_at IS NOT NULL)
    AND (csv_bytes IS NULL OR csv_bytes BETWEEN 0 AND 10485760)
    AND (row_count IS NULL OR row_count >= 0)
  )
)`;

export const REPORT_EXPORT_GUARD_SQL_1786723410000 = `
CREATE FUNCTION core.report_export_guard()
RETURNS trigger
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = pg_catalog, pg_temp
AS $fn$
BEGIN
  IF TG_OP = 'INSERT' THEN
    -- The database, not the caller, decides how a new export starts.
    NEW.status := 'pending';
    NEW.attempts := 0;
    NEW.error_code := NULL;
    NEW.row_count := NULL;
    NEW.csv_bytes := NULL;
    NEW.ready_at := NULL;
    NEW.file_expires_at := NULL;
    NEW.file_deleted_at := NULL;
    NEW.created_at := pg_catalog.now();
    NEW.updated_at := pg_catalog.now();
    RETURN NEW;
  END IF;
  IF NEW.id IS DISTINCT FROM OLD.id OR NEW.organisation_id IS DISTINCT FROM OLD.organisation_id
     OR NEW.workspace_id IS DISTINCT FROM OLD.workspace_id OR NEW.requested_by IS DISTINCT FROM OLD.requested_by
     OR NEW.report_key IS DISTINCT FROM OLD.report_key OR NEW.period_from IS DISTINCT FROM OLD.period_from
     OR NEW.period_to IS DISTINCT FROM OLD.period_to OR NEW.venue_id IS DISTINCT FROM OLD.venue_id
     OR NEW.payroll_run_id IS DISTINCT FROM OLD.payroll_run_id OR NEW.include_pay IS DISTINCT FROM OLD.include_pay
     OR NEW.include_hours IS DISTINCT FROM OLD.include_hours OR NEW.scope_kind IS DISTINCT FROM OLD.scope_kind
     OR NEW.scope_owner_user_id IS DISTINCT FROM OLD.scope_owner_user_id
     OR NEW.scope_venue_ids IS DISTINCT FROM OLD.scope_venue_ids OR NEW.created_at IS DISTINCT FROM OLD.created_at THEN
    RAISE EXCEPTION 'report_export: identity, parameters and scope are immutable' USING ERRCODE = 'check_violation';
  END IF;
  IF pg_catalog.current_setting('rab.actor_type', true) IS DISTINCT FROM 'worker' THEN
    RAISE EXCEPTION 'report_export: only the Worker updates an export' USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF NEW.status IS DISTINCT FROM OLD.status AND NOT (
       (OLD.status = 'pending' AND NEW.status IN ('ready', 'failed'))
    OR (OLD.status = 'ready' AND NEW.status = 'expired')) THEN
    RAISE EXCEPTION 'report_export: transition % -> % is not allowed', OLD.status, NEW.status USING ERRCODE = 'check_violation';
  END IF;
  IF OLD.status <> 'pending' AND NEW.status = OLD.status THEN
    RAISE EXCEPTION 'report_export: a built or finished export does not change' USING ERRCODE = 'check_violation';
  END IF;
  IF OLD.status = 'ready' AND NEW.status = 'expired'
     AND (OLD.file_expires_at > pg_catalog.clock_timestamp() OR NEW.ready_at IS DISTINCT FROM OLD.ready_at
          OR NEW.file_expires_at IS DISTINCT FROM OLD.file_expires_at OR NEW.csv_bytes IS DISTINCT FROM OLD.csv_bytes
          OR NEW.row_count IS DISTINCT FROM OLD.row_count) THEN
    RAISE EXCEPTION 'report_export: the file is not due for deletion yet' USING ERRCODE = 'check_violation';
  END IF;
  NEW.updated_at := pg_catalog.now();
  RETURN NEW;
END;
$fn$`;

export const REPORT_EXPORT_FILE_TABLE_SQL_1786723410000 = `
CREATE TABLE ${FILE} (
  export_id                  uuid        PRIMARY KEY,
  organisation_id            uuid        NOT NULL,
  workspace_id               uuid        NOT NULL,
  requested_by               uuid        NOT NULL,
  csv_content                text,
  created_at                 timestamptz NOT NULL,
  file_expires_at            timestamptz NOT NULL,
  purged_at                  timestamptz,
  download_token_hash        text,
  download_token_issued_at   timestamptz,
  download_token_expires_at  timestamptz,
  download_token_used_at     timestamptz,
  download_count             integer     NOT NULL DEFAULT 0,
  CONSTRAINT report_export_file_organisation_fkey FOREIGN KEY (organisation_id) REFERENCES core.organisation(id) ON DELETE CASCADE,
  CONSTRAINT report_export_file_export_fkey FOREIGN KEY (export_id, organisation_id, workspace_id, requested_by)
    REFERENCES core.report_export (id, organisation_id, workspace_id, requested_by) ON DELETE CASCADE,
  CONSTRAINT report_export_file_size_check CHECK (csv_content IS NULL OR octet_length(csv_content) <= 10485760),
  CONSTRAINT report_export_file_purge_check CHECK ((purged_at IS NULL) = (csv_content IS NOT NULL) AND (purged_at IS NULL OR purged_at >= file_expires_at)),
  CONSTRAINT report_export_file_expiry_check CHECK (file_expires_at = created_at + interval '24 hours'),
  CONSTRAINT report_export_file_link_check CHECK (
    (download_token_hash IS NULL OR download_token_hash ~ '^[0-9a-f]{64}$')
    AND (download_token_hash IS NULL) = (download_token_issued_at IS NULL)
    AND (download_token_issued_at IS NULL) = (download_token_expires_at IS NULL)
    AND (download_token_expires_at IS NULL OR download_token_expires_at = download_token_issued_at + interval '60 seconds')
    AND (download_token_used_at IS NULL OR download_token_hash IS NOT NULL)
    AND download_count >= 0
  )
)`;

/** The four definers. Every one re-reads the bound tenant itself; parameters only name the export and carry the hash / content. */
export const REPORT_EXPORT_FILE_FUNCTIONS_SQL_1786723410000: readonly string[] = [
  `CREATE FUNCTION core.report_export_file_put(p_export_id uuid, p_requested_by uuid, p_csv text)
RETURNS timestamptz
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $f$
DECLARE
  v_org uuid := core.current_org();
  v_ws  uuid := core.current_workspace();
  v_now timestamptz := pg_catalog.now();
BEGIN
  IF pg_catalog.current_setting('rab.actor_type', true) IS DISTINCT FROM 'worker' OR v_org IS NULL OR v_ws IS NULL THEN
    RAISE EXCEPTION 'report_export_file_put: the Worker only, inside a bound workspace' USING ERRCODE = 'insufficient_privilege';
  END IF;
  INSERT INTO core.report_export_file (export_id, organisation_id, workspace_id, requested_by, csv_content, created_at, file_expires_at)
  VALUES (p_export_id, v_org, v_ws, p_requested_by, p_csv, v_now, v_now + interval '24 hours');
  RETURN v_now + interval '24 hours';
END;
$f$`,
  `CREATE FUNCTION core.report_export_file_issue_link(p_export_id uuid, p_token_hash text)
RETURNS boolean
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $f$
DECLARE
  v_now timestamptz := pg_catalog.clock_timestamp();
BEGIN
  IF p_token_hash IS NULL OR p_token_hash !~ '^[0-9a-f]{64}$' THEN
    RAISE EXCEPTION 'report_export_file_issue_link: token hash must be lowercase hex64' USING ERRCODE = 'invalid_parameter_value';
  END IF;
  IF pg_catalog.current_setting('rab.actor_type', true) = 'worker' THEN RETURN false; END IF;
  UPDATE core.report_export_file f
     SET download_token_hash = p_token_hash, download_token_issued_at = v_now,
         download_token_expires_at = v_now + interval '60 seconds', download_token_used_at = NULL
   WHERE f.export_id = p_export_id AND f.organisation_id = core.current_org() AND f.workspace_id = core.current_workspace()
     AND f.requested_by = core.current_uid() AND f.purged_at IS NULL AND f.file_expires_at > v_now;
  RETURN FOUND;
END;
$f$`,
  `CREATE FUNCTION core.report_export_file_take(p_export_id uuid, p_token_hash text)
RETURNS text
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $f$
DECLARE
  v_now timestamptz := pg_catalog.clock_timestamp();
  v_csv text;
BEGIN
  IF p_token_hash IS NULL OR p_token_hash !~ '^[0-9a-f]{64}$' THEN RETURN NULL; END IF;
  IF pg_catalog.current_setting('rab.actor_type', true) = 'worker' THEN RETURN NULL; END IF;
  -- Burn first, in the same statement that returns the content: one use, before the link and the file expire.
  UPDATE core.report_export_file f
     SET download_token_used_at = v_now, download_count = f.download_count + 1
   WHERE f.export_id = p_export_id AND f.organisation_id = core.current_org() AND f.workspace_id = core.current_workspace()
     AND f.requested_by = core.current_uid() AND f.download_token_hash = p_token_hash AND f.download_token_used_at IS NULL
     AND f.download_token_expires_at > v_now AND f.file_expires_at > v_now AND f.purged_at IS NULL
  RETURNING f.csv_content INTO v_csv;
  RETURN v_csv;
END;
$f$`,
  `CREATE FUNCTION core.report_export_file_purge(p_export_id uuid)
RETURNS boolean
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $f$
BEGIN
  IF pg_catalog.current_setting('rab.actor_type', true) IS DISTINCT FROM 'worker' THEN
    RAISE EXCEPTION 'report_export_file_purge: the Worker only' USING ERRCODE = 'insufficient_privilege';
  END IF;
  -- Content cleared, row kept as a tombstone: the PK then refuses any second file for this export.
  UPDATE core.report_export_file f
     SET csv_content = NULL, purged_at = pg_catalog.clock_timestamp(), download_token_hash = NULL, download_token_issued_at = NULL,
         download_token_expires_at = NULL, download_token_used_at = NULL
   WHERE f.export_id = p_export_id AND f.organisation_id = core.current_org() AND f.workspace_id = core.current_workspace()
     AND f.purged_at IS NULL AND f.file_expires_at <= pg_catalog.clock_timestamp();
  RETURN FOUND;
END;
$f$`,
  `CREATE FUNCTION core.report_export_file_sweep_expired(p_limit integer)
RETURNS integer
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $f$
DECLARE
  v_n integer;
BEGIN
  IF pg_catalog.current_setting('rab.actor_type', true) IS DISTINCT FROM 'worker' THEN
    RAISE EXCEPTION 'report_export_file_sweep_expired: the Worker only' USING ERRCODE = 'insufficient_privilege';
  END IF;
  -- Keyed on the file's own expiry, never on the export's status: every expired file of the bound workspace is cleared.
  UPDATE core.report_export_file f
     SET csv_content = NULL, purged_at = pg_catalog.clock_timestamp(), download_token_hash = NULL, download_token_issued_at = NULL,
         download_token_expires_at = NULL, download_token_used_at = NULL
   WHERE f.organisation_id = core.current_org() AND f.workspace_id = core.current_workspace()
     AND f.export_id IN (
       SELECT g.export_id FROM core.report_export_file g
        WHERE g.organisation_id = core.current_org() AND g.workspace_id = core.current_workspace()
          AND g.purged_at IS NULL AND g.file_expires_at <= pg_catalog.clock_timestamp()
        ORDER BY g.file_expires_at, g.export_id
        LIMIT LEAST(GREATEST(COALESCE(p_limit, 500), 1), 1000));
  GET DIAGNOSTICS v_n = ROW_COUNT;
  RETURN v_n;
END;
$f$`,
];

export {
  TABLE as REPORT_EXPORT_TABLE,
  FILE as REPORT_EXPORT_FILE_TABLE,
  OWNER as REPORT_EXPORT_OWNER_PREDICATE,
  WORKER as REPORT_EXPORT_WORKER_PREDICATE,
  SECURE_ONLY as REPORT_EXPORT_SECURE_ONLY_PREDICATE,
  list as reportExportSqlList,
};
