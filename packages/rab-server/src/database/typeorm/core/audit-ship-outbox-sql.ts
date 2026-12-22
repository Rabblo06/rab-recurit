// sql-injection-reviewed-file: SQL definition / check module (database layer). Every interpolation is a code constant of this repository (table, function, role and policy names, numeric limits, the frozen action list); no request or row data reaches these templates.
/**
 * APPROVED by the owner 2026-12-19 (SQL-REVIEW §85.9; owner decisions W1 / W2 / W3 / W8, O1-O8). Every SQL string here is
 * exactly the reviewed text: any change goes back to the owner first. Migration AuditShipOutbox1786724400000 replaced the
 * unmerged AuditShipCursor1786724400000 at the same timestamp (the cursor SQL never reached a real database).
 *
 * Transactional outbox. Every committed security audit row has a committed "pending" row, written by an AFTER INSERT trigger
 * in the SAME transaction: both commit or neither does, however long the transaction stays open. The Worker's sweep ships
 * whatever is pending (any age) and deletes a pending row only after the destination accepted the event. No timing is part
 * of the guarantee; the claim's minimum age only gives the live copy time to acknowledge first (fewer duplicates).
 *
 *   core.audit_ship_pending                        the pending set. Owner rab_secure_owner; ENABLE + FORCE RLS; one
 *                                                  definer-only permissive policy and a RESTRICTIVE deny-all for
 *                                                  crewflow / crewflow_app / crewflow_worker; no table privilege for any
 *                                                  login; a guard trigger (BEFORE UPDATE row, BEFORE TRUNCATE statement).
 *   core.audit_ship_enqueue_audit_row()            SECURITY DEFINER trigger function, AFTER INSERT on core.audit_log
 *                                                  (rows whose action is not in the frozen not-shipped list).
 *   core.audit_ship_enqueue_login_failed()         SECURITY DEFINER trigger function, AFTER INSERT on core.login_history
 *                                                  (organisation_id IS NULL AND success = false: pre-auth failures).
 *   core.audit_ship_pending_claim_audit_rows       claim (FOR UPDATE SKIP LOCKED) up to 500 audit_row ids + organisation.
 *   core.audit_ship_pending_claim_login_failures   claim up to 500 login_failed rows with the login_history fields.
 *   core.audit_ship_pending_ack                    delete pending rows after the destination accepted them.
 *   core.audit_ship_pending_defer                  count a failed attempt on a row that cannot be shipped (kept, alerted).
 *   core.audit_ship_pending_status                 per stream: count, deferred, oldest enqueued_at and its age (alerting).
 *   core.audit_ship_pending_purge_unshipped        destination `none` only: delete pending rows older than 24 h.
 *   core.audit_ship_pending_guard()                SECURITY INVOKER guard function (no grant: a trigger needs none).
 *
 * EXECUTE (owner decision W2): no GRANT to anyone. The one runtime login, crewflow_owner, can call the definers because it
 * is a member (INHERIT) of their owner rab_secure_owner; crewflow, crewflow_app and crewflow_worker hold nothing.
 *
 * Phase 0b rules every rab_secure_owner body here follows (secure-owner-invariants.ts): `SET search_path = pg_catalog,
 * pg_temp`; every object schema-qualified; no dynamic SQL; only pg_catalog functions called. The only crewflow-owned table a
 * body names is `audit_log`, as the enqueue function's TG_TABLE_NAME binding literal (audit_log is already on the frozen R4
 * list). The enqueue trigger on core.audit_log needs one new REVIEWED_SECURE_TRIGGER_ATTACHMENTS entry.
 */

export const AUDIT_SHIP_OUTBOX_MIGRATION = 'AuditShipOutbox1786724400000';

export const AUDIT_SHIP_STREAMS = ['audit_row', 'login_failed'] as const;
export type AuditShipStream = (typeof AUDIT_SHIP_STREAMS)[number];

/** Server-side clamps. */
export const AUDIT_SHIP_CLAIM_MAX = 500;
export const AUDIT_SHIP_ACK_MAX = 500;
export const AUDIT_SHIP_MIN_AGE_MAX_SECONDS = 3600;
export const AUDIT_SHIP_MIN_AGE_DEFAULT_SECONDS = 300;
export const AUDIT_SHIP_PURGE_MAX = 10_000;
/** W3: with destination `none`, pending rows older than this are cleared. Hard-coded in SQL: no caller can lower it. */
export const AUDIT_SHIP_UNSHIPPED_PURGE_HOURS = 24;
/** W3: alert threshold for the oldest pending row while a destination is configured (application side). */
export const AUDIT_SHIP_ALERT_OLDEST_SECONDS = 2 * 3600;
export const AUDIT_SHIP_DEFER_REASONS = ['row_not_found', 'build_failed', 'source_missing'] as const;

/**
 * Actions the audit_log trigger does NOT enqueue: NOT_SHIPPED_AUDIT_ACTIONS (security-audit-event-catalogue.ts) as of
 * 2026-12-19, frozen here because a migration must never change after merge. Fail closed: an action that is in NEITHER
 * list (a new action, or a new shipped one) IS enqueued; the sweep acks a non-shipped one without emitting it. The static
 * spec hard-fails if any SHIPPED action appears here, and reports (does not fail) NOT_SHIPPED actions missing from it.
 */
export const AUDIT_SHIP_NOT_ENQUEUED_ACTIONS_V1: readonly string[] = Object.freeze([
  'ai.agent_created', 'ai.agent_deleted', 'ai.agent_trigger_created', 'ai.agent_trigger_deleted',
  'ai.agent_trigger_disabled', 'ai.agent_trigger_updated', 'ai.agent_updated', 'ai.assistant_profile_changed',
  'ai.budget_threshold', 'ai.conversation_created', 'ai.conversation_deleted', 'ai.default_changed',
  'ai.input_answered', 'ai.input_requested', 'ai.instructions_updated', 'ai.model_policy_changed',
  'ai.prompt_previewed', 'ai.proposal_approved', 'ai.proposal_created', 'ai.proposal_executed', 'ai.proposal_expired',
  'ai.proposal_failed', 'ai.proposal_rejected', 'ai.retention_purged', 'ai.skill_activated', 'ai.skill_created',
  'ai.skill_deactivated', 'ai.skill_deleted', 'ai.skill_updated', 'ai.synthetic_data_marked', 'ai.title_generated',
  'ai.tool_called', 'ai.tool_denied', 'ai.turn_cancelled', 'ai.turn_completed', 'ai.turn_failed', 'ai.turn_refused',
  'ai.turn_started', 'ai.usage_viewed', 'attendance.auto_clocked_out_geofence', 'attendance.checked_in',
  'attendance.clocked_in', 'attendance.clocked_in_on_behalf', 'attendance.clocked_out',
  'attendance.clocked_out_on_behalf', 'attendance.corrected', 'attendance.manager_recorded',
  'attendance.no_show_confirmed', 'attendance.no_show_reopened', 'attendance.post_shift_completed',
  'attendance.post_shift_expired', 'attendance.report_finalised', 'attendance.reviewed', 'email.delivery_failed',
  'email.delivery_uncertain', 'email.sent', 'file.access_denied', 'file.deleted', 'file.download_authorized',
  'file.migration_completed', 'file.uploaded', 'job_role.archived', 'job_role.created', 'job_role.restored',
  'manager.archived', 'manager.note_added', 'manager.restored', 'manager_workspace.created',
  'manager_workspace.onboarding_completed', 'manager_workspace.provisioned', 'manager_workspace.provisioning_failed',
  'manager_workspace.updated', 'navigation_layout.saved', 'offer.accepted', 'offer.availability_conflict_acknowledged',
  'offer.confirmed', 'offer.declined', 'offer.expired', 'offer.expired_by_worker',
  'offer.manager_confirmation_timeout_flagged', 'offer.rejected', 'offer.rejected_by_worker', 'offer.sent',
  'offer.withdrawn', 'offer.withdrawn_by_worker', 'payroll_calendar.imported', 'payroll_record.shift_statement_failed',
  'payroll_record.shift_statement_generated', 'payroll_record.shift_statement_retry_requested', 'payslip.uploaded',
  'profile.updated', 'push.delivery_failed', 'push.delivery_uncertain', 'replacement_request.approved',
  'replacement_request.cancelled_at_approval', 'replacement_request.created', 'replacement_request.rejected',
  'report.email_cancelled', 'report.stored', 'report_export.failed', 'report_export.file_deleted',
  'report_export.link_issued', 'report_export.ready', 'shift.archived', 'shift.cancelled', 'shift.created',
  'shift.draft_updated', 'shift.headcount_increased', 'shift.published', 'shift.reminder_sent',
  'shift.request_approved', 'shift.request_availability_conflict_acknowledged', 'shift.request_declined',
  'shift.request_staff_added', 'shift.request_staff_removed', 'shift.request_submitted', 'shift.restored',
  'shift_assignment.cancelled_by_worker', 'shift_assignment.late_clock_in_flagged',
  'shift_assignment.missing_clock_out_flagged', 'shift_assignment.no_show', 'shift_review.saved', 'staff.archived',
  'staff.note_added', 'staff.restored', 'staff.suspension_notice_sent', 'staff_document.rejected',
  'staff_document.revoked', 'staff_document.uploaded', 'staff_document.verified', 'staff_role_rate.created',
  'staff_role_rate.deleted', 'staff_role_rate.updated', 'staff_time_off.approved', 'staff_time_off.cancelled',
  'staff_time_off.declined', 'staff_time_off.entered', 'staff_time_off.requested', 'storage.cleanup_run',
  'user.invite_cancelled', 'user.invite_cleanup_failed', 'user.invite_cleanup_skipped', 'user.invite_expired',
  'user.invite_failed', 'user.invite_pending_email_changed', 'user.invite_queued', 'user.invite_resent',
  'user.invited', 'venue.archived', 'venue.photo_updated', 'venue.restored', 'venue_role_rate.created',
  'venue_role_rate.deleted', 'venue_role_rate.updated', 'workspace.hws_backfill_privileged_copy',
  'workspace.hws_backfill_privileged_copy_skipped', 'workspace.hws_cutover_verified', 'workspace.updated',
]);

const Q = (s: string) => `'${s}'`;
const OWNER_ONLY = `(CURRENT_USER = 'rab_secure_owner'::name)`;
const RUNTIME = 'crewflow, crewflow_app, crewflow_worker';

export const GUARD_SIGNATURE = 'core.audit_ship_pending_guard()';
export const ENQUEUE_AUDIT_ROW_SIGNATURE = 'core.audit_ship_enqueue_audit_row()';
export const ENQUEUE_LOGIN_FAILED_SIGNATURE = 'core.audit_ship_enqueue_login_failed()';
export const CLAIM_AUDIT_ROWS_SIGNATURE = 'core.audit_ship_pending_claim_audit_rows(integer, integer)';
export const CLAIM_LOGIN_FAILURES_SIGNATURE = 'core.audit_ship_pending_claim_login_failures(integer, integer)';
export const ACK_SIGNATURE = 'core.audit_ship_pending_ack(text, uuid[])';
export const DEFER_SIGNATURE = 'core.audit_ship_pending_defer(text, uuid[], text)';
export const STATUS_SIGNATURE = 'core.audit_ship_pending_status()';
export const PURGE_SIGNATURE = 'core.audit_ship_pending_purge_unshipped(integer)';

/** What the sweep (and the live consumer's ack) calls: EXECUTE via rab_secure_owner ownership only (W2). */
export const AUDIT_SHIP_CALLABLE_SIGNATURES = [
  CLAIM_AUDIT_ROWS_SIGNATURE,
  CLAIM_LOGIN_FAILURES_SIGNATURE,
  ACK_SIGNATURE,
  DEFER_SIGNATURE,
  STATUS_SIGNATURE,
  PURGE_SIGNATURE,
] as const;
/** Trigger functions: never called directly. */
export const AUDIT_SHIP_TRIGGER_SIGNATURES = [GUARD_SIGNATURE, ENQUEUE_AUDIT_ROW_SIGNATURE, ENQUEUE_LOGIN_FAILED_SIGNATURE] as const;
export const AUDIT_SHIP_ALL_SIGNATURES = [...AUDIT_SHIP_CALLABLE_SIGNATURES, ...AUDIT_SHIP_TRIGGER_SIGNATURES] as const;

const clampLimit = (param: string, fallback: number, max: number) =>
  `pg_catalog.int4larger(pg_catalog.int4smaller(COALESCE(${param}, ${fallback}), ${max}), 1)`;
const minAge = `pg_catalog.clock_timestamp() - pg_catalog.make_interval(secs => pg_catalog.int4larger(pg_catalog.int4smaller(COALESCE(p_min_age_seconds, ${AUDIT_SHIP_MIN_AGE_DEFAULT_SECONDS}), ${AUDIT_SHIP_MIN_AGE_MAX_SECONDS}), 0))`;

export const PENDING_TABLE_SQL = `CREATE TABLE core.audit_ship_pending (
  stream          text        NOT NULL,
  row_id          uuid        NOT NULL,
  organisation_id uuid,
  action          text        NOT NULL,
  created_at      timestamptz NOT NULL,
  enqueued_at     timestamptz NOT NULL DEFAULT pg_catalog.clock_timestamp(),
  attempts        integer     NOT NULL DEFAULT 0,
  last_attempt_at timestamptz,
  last_failure    text,
  CONSTRAINT audit_ship_pending_pkey PRIMARY KEY (stream, row_id),
  CONSTRAINT audit_ship_pending_stream_check CHECK (stream IN (${AUDIT_SHIP_STREAMS.map(Q).join(', ')})),
  CONSTRAINT audit_ship_pending_scope_check CHECK (
    (stream = 'audit_row' AND organisation_id IS NOT NULL)
    OR (stream = 'login_failed' AND organisation_id IS NULL AND action = 'auth.login_failed')),
  CONSTRAINT audit_ship_pending_attempt_check CHECK (
    (attempts = 0 AND last_attempt_at IS NULL AND last_failure IS NULL)
    OR (attempts > 0 AND last_attempt_at IS NOT NULL AND last_failure IN (${AUDIT_SHIP_DEFER_REASONS.map(Q).join(', ')})))
) WITH (autovacuum_vacuum_scale_factor = 0.02, autovacuum_analyze_scale_factor = 0.02)`;

/** Claim order: never-failed rows first, oldest first; a deferred (poison) row sinks behind healthy ones. */
export const PENDING_INDEX_SQL = 'CREATE INDEX audit_ship_pending_claim_idx ON core.audit_ship_pending (stream, attempts, enqueued_at, row_id)';

export const GUARD_FUNCTION_SQL = `CREATE FUNCTION ${GUARD_SIGNATURE}
RETURNS trigger
LANGUAGE plpgsql VOLATILE SECURITY INVOKER
SET search_path = pg_catalog, pg_temp
AS $fn$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_catalog.pg_roles r WHERE r.rolname = CURRENT_USER AND r.rolsuper) THEN
    IF TG_OP = 'TRUNCATE' THEN
      RETURN NULL;
    END IF;
    RETURN NEW;
  END IF;
  IF TG_OP = 'UPDATE' AND CURRENT_USER = 'rab_secure_owner'::name
     AND NEW.stream = OLD.stream AND NEW.row_id = OLD.row_id
     AND NEW.organisation_id IS NOT DISTINCT FROM OLD.organisation_id AND NEW.action = OLD.action
     AND NEW.created_at = OLD.created_at AND NEW.enqueued_at = OLD.enqueued_at
     AND NEW.attempts = OLD.attempts + 1 THEN
    RETURN NEW;
  END IF;
  RAISE EXCEPTION 'audit ship pending: % refused; only its SECURITY DEFINER functions change pending rows', TG_OP USING ERRCODE = '42501';
END
$fn$`;

export const ENQUEUE_AUDIT_ROW_FUNCTION_SQL = `CREATE FUNCTION ${ENQUEUE_AUDIT_ROW_SIGNATURE}
RETURNS trigger
LANGUAGE plpgsql VOLATILE SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $fn$
BEGIN
  IF TG_OP IS DISTINCT FROM 'INSERT' OR TG_LEVEL IS DISTINCT FROM 'ROW' OR TG_WHEN IS DISTINCT FROM 'AFTER'
     OR TG_TABLE_SCHEMA IS DISTINCT FROM 'core' OR TG_TABLE_NAME IS DISTINCT FROM 'audit_log' THEN
    RAISE EXCEPTION 'audit ship enqueue: bound to AFTER INSERT FOR EACH ROW on core.audit_log only' USING ERRCODE = '42501';
  END IF;
  INSERT INTO core.audit_ship_pending (stream, row_id, organisation_id, action, created_at)
  VALUES ('audit_row', NEW.id, NEW.organisation_id, NEW.action, NEW.created_at);
  RETURN NULL;
END
$fn$`;

export const ENQUEUE_LOGIN_FAILED_FUNCTION_SQL = `CREATE FUNCTION ${ENQUEUE_LOGIN_FAILED_SIGNATURE}
RETURNS trigger
LANGUAGE plpgsql VOLATILE SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $fn$
BEGIN
  IF TG_OP IS DISTINCT FROM 'INSERT' OR TG_LEVEL IS DISTINCT FROM 'ROW' OR TG_WHEN IS DISTINCT FROM 'AFTER'
     OR TG_TABLE_SCHEMA IS DISTINCT FROM 'core' OR TG_TABLE_NAME IS DISTINCT FROM 'login_history' THEN
    RAISE EXCEPTION 'audit ship enqueue: bound to AFTER INSERT FOR EACH ROW on core.login_history only' USING ERRCODE = '42501';
  END IF;
  INSERT INTO core.audit_ship_pending (stream, row_id, organisation_id, action, created_at)
  VALUES ('login_failed', NEW.id, NULL, 'auth.login_failed', NEW.created_at);
  RETURN NULL;
END
$fn$`;

export const CLAIM_AUDIT_ROWS_FUNCTION_SQL = `CREATE FUNCTION core.audit_ship_pending_claim_audit_rows(p_limit integer, p_min_age_seconds integer)
RETURNS TABLE (row_id uuid, organisation_id uuid, action text, created_at timestamptz, attempts integer)
LANGUAGE sql VOLATILE SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
SET plan_cache_mode = force_generic_plan
AS $fn$
  SELECT p.row_id, p.organisation_id, p.action, p.created_at, p.attempts
    FROM core.audit_ship_pending p
   WHERE p.stream = 'audit_row'
     AND p.enqueued_at <= ${minAge}
   ORDER BY p.attempts, p.enqueued_at, p.row_id
   LIMIT ${clampLimit('p_limit', 100, AUDIT_SHIP_CLAIM_MAX)}
     FOR UPDATE SKIP LOCKED
$fn$`;

/**
 * email / provider NULL = the source row is gone or no longer a pre-auth failure (`source_missing`): the sweep defers it.
 * FOR UPDATE OF p: only the pending row is locked, never core.login_history.
 */
export const CLAIM_LOGIN_FAILURES_FUNCTION_SQL = `CREATE FUNCTION core.audit_ship_pending_claim_login_failures(p_limit integer, p_min_age_seconds integer)
RETURNS TABLE (row_id uuid, created_at timestamptz, attempts integer, email text, provider text)
LANGUAGE sql VOLATILE SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
SET plan_cache_mode = force_generic_plan
AS $fn$
  SELECT p.row_id, p.created_at, p.attempts, h.email, h.provider
    FROM core.audit_ship_pending p
    LEFT JOIN core.login_history h
      ON h.id = p.row_id AND h.organisation_id IS NULL AND h.success = false
   WHERE p.stream = 'login_failed'
     AND p.enqueued_at <= ${minAge}
   ORDER BY p.attempts, p.enqueued_at, p.row_id
   LIMIT ${clampLimit('p_limit', 100, AUDIT_SHIP_CLAIM_MAX)}
     FOR UPDATE OF p SKIP LOCKED
$fn$`;

/**
 * Deletes after the destination accepted. SKIP LOCKED: a live-copy ack never waits behind a sweep batch holding the same
 * row (the sweep ships it too: a duplicate with the same id, then deletes it). Rows this transaction already locked (the
 * sweep acking its own claim) are not skipped. Returns how many were deleted.
 */
export const ACK_FUNCTION_SQL = `CREATE FUNCTION core.audit_ship_pending_ack(p_stream text, p_row_ids uuid[])
RETURNS integer
LANGUAGE plpgsql VOLATILE SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $fn$
DECLARE
  n integer;
BEGIN
  IF p_stream IS NULL OR p_row_ids IS NULL OR pg_catalog.cardinality(p_row_ids) > ${AUDIT_SHIP_ACK_MAX} THEN
    RAISE EXCEPTION 'audit ship ack: a stream and at most ${AUDIT_SHIP_ACK_MAX} ids are required' USING ERRCODE = '22023';
  END IF;
  WITH l AS (
    SELECT p.stream, p.row_id FROM core.audit_ship_pending p
     WHERE p.stream = p_stream AND p.row_id = ANY (p_row_ids)
       FOR UPDATE SKIP LOCKED
  )
  DELETE FROM core.audit_ship_pending d USING l WHERE d.stream = l.stream AND d.row_id = l.row_id;
  GET DIAGNOSTICS n = ROW_COUNT;
  RETURN n;
END
$fn$`;

/** A row that cannot be shipped stays pending (W3: never purged while a destination is set); its attempt is counted. */
export const DEFER_FUNCTION_SQL = `CREATE FUNCTION core.audit_ship_pending_defer(p_stream text, p_row_ids uuid[], p_reason text)
RETURNS integer
LANGUAGE plpgsql VOLATILE SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $fn$
DECLARE
  n integer;
BEGIN
  IF p_stream IS NULL OR p_row_ids IS NULL OR pg_catalog.cardinality(p_row_ids) > ${AUDIT_SHIP_ACK_MAX}
     OR p_reason IS NULL OR p_reason NOT IN (${AUDIT_SHIP_DEFER_REASONS.map(Q).join(', ')}) THEN
    RAISE EXCEPTION 'audit ship defer: a stream, at most ${AUDIT_SHIP_ACK_MAX} ids and a known reason are required' USING ERRCODE = '22023';
  END IF;
  WITH l AS (
    SELECT p.stream, p.row_id FROM core.audit_ship_pending p
     WHERE p.stream = p_stream AND p.row_id = ANY (p_row_ids)
       FOR UPDATE SKIP LOCKED
  )
  UPDATE core.audit_ship_pending d
     SET attempts = d.attempts + 1, last_attempt_at = pg_catalog.clock_timestamp(), last_failure = p_reason
    FROM l WHERE d.stream = l.stream AND d.row_id = l.row_id;
  GET DIAGNOSTICS n = ROW_COUNT;
  RETURN n;
END
$fn$`;

/** Aggregates only (no ids, no organisation, no action): what the 2 h alert and the Health card read. */
export const STATUS_FUNCTION_SQL = `CREATE FUNCTION ${STATUS_SIGNATURE}
RETURNS TABLE (stream text, pending bigint, deferred bigint, oldest_enqueued_at timestamptz, oldest_age_seconds bigint, max_attempts integer)
LANGUAGE sql VOLATILE SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $fn$
  SELECT s.stream,
         pg_catalog.count(p.row_id),
         pg_catalog.count(p.row_id) FILTER (WHERE p.attempts > 0),
         pg_catalog.min(p.enqueued_at),
         COALESCE(pg_catalog.floor(EXTRACT(EPOCH FROM pg_catalog.clock_timestamp() - pg_catalog.min(p.enqueued_at)))::bigint, 0),
         COALESCE(pg_catalog.max(p.attempts), 0)
    FROM (VALUES ${AUDIT_SHIP_STREAMS.map((s) => `(${Q(s)})`).join(', ')}) AS s(stream)
    LEFT JOIN core.audit_ship_pending p ON p.stream = s.stream
   GROUP BY s.stream
   ORDER BY s.stream
$fn$`;

/**
 * W3, destination `none` only (the Worker calls it only then): pending rows older than 24 h are cleared, in bounded batches.
 * The 24 h floor is in the SQL, not a parameter. core.audit_log is untouched.
 */
export const PURGE_FUNCTION_SQL = `CREATE FUNCTION core.audit_ship_pending_purge_unshipped(p_limit integer)
RETURNS integer
LANGUAGE plpgsql VOLATILE SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $fn$
DECLARE
  n integer;
BEGIN
  WITH l AS (
    SELECT p.stream, p.row_id FROM core.audit_ship_pending p
     WHERE p.enqueued_at < pg_catalog.clock_timestamp() - pg_catalog.make_interval(hours => ${AUDIT_SHIP_UNSHIPPED_PURGE_HOURS})
     ORDER BY p.enqueued_at
     LIMIT ${clampLimit('p_limit', 1000, AUDIT_SHIP_PURGE_MAX)}
       FOR UPDATE SKIP LOCKED
  )
  DELETE FROM core.audit_ship_pending d USING l WHERE d.stream = l.stream AND d.row_id = l.row_id;
  GET DIAGNOSTICS n = ROW_COUNT;
  RETURN n;
END
$fn$`;

export const AUDIT_LOG_TRIGGER_SQL = `CREATE TRIGGER audit_log_ship_enqueue AFTER INSERT ON core.audit_log
  FOR EACH ROW WHEN (NOT (NEW.action = ANY (ARRAY[${AUDIT_SHIP_NOT_ENQUEUED_ACTIONS_V1.map(Q).join(', ')}]::text[])))
  EXECUTE FUNCTION ${ENQUEUE_AUDIT_ROW_SIGNATURE}`;

export const LOGIN_HISTORY_TRIGGER_SQL = `CREATE TRIGGER login_history_ship_enqueue AFTER INSERT ON core.login_history
  FOR EACH ROW WHEN (NEW.organisation_id IS NULL AND NEW.success = false)
  EXECUTE FUNCTION ${ENQUEUE_LOGIN_FAILED_SIGNATURE}`;

const lockDown = (sig: string) => [
  `REVOKE ALL ON FUNCTION ${sig} FROM PUBLIC`,
  `ALTER FUNCTION ${sig} OWNER TO rab_secure_owner`,
  `REVOKE ALL ON FUNCTION ${sig} FROM ${RUNTIME}`,
];

/** Every statement of up(), in order, in the migration's one transaction. The audit_log trigger is last (shortest lock). */
export const AUDIT_SHIP_OUTBOX_UP_SQL: readonly string[] = [
  // CREATE TRIGGER takes SHARE ROW EXCLUSIVE on audit_log / login_history: never queue behind a long transaction (and
  // block every audited action behind us) for more than 5 s; the migration fails and is retried instead.
  `SELECT pg_catalog.set_config('lock_timeout', '5s', true)`,
  PENDING_TABLE_SQL,
  PENDING_INDEX_SQL,
  'ALTER TABLE core.audit_ship_pending OWNER TO rab_secure_owner',
  `REVOKE ALL ON TABLE core.audit_ship_pending FROM PUBLIC, ${RUNTIME}`,
  'ALTER TABLE core.audit_ship_pending ENABLE ROW LEVEL SECURITY',
  'ALTER TABLE core.audit_ship_pending FORCE ROW LEVEL SECURITY',
  `CREATE POLICY audit_ship_pending_definer ON core.audit_ship_pending AS PERMISSIVE FOR ALL TO rab_secure_owner USING ${OWNER_ONLY} WITH CHECK ${OWNER_ONLY}`,
  `CREATE POLICY audit_ship_pending_runtime_deny ON core.audit_ship_pending AS RESTRICTIVE FOR ALL TO ${RUNTIME} USING (false) WITH CHECK (false)`,
  GUARD_FUNCTION_SQL,
  ...lockDown(GUARD_SIGNATURE),
  `CREATE TRIGGER audit_ship_pending_guard_update BEFORE UPDATE ON core.audit_ship_pending FOR EACH ROW EXECUTE FUNCTION ${GUARD_SIGNATURE}`,
  `CREATE TRIGGER audit_ship_pending_guard_truncate BEFORE TRUNCATE ON core.audit_ship_pending FOR EACH STATEMENT EXECUTE FUNCTION ${GUARD_SIGNATURE}`,
  CLAIM_AUDIT_ROWS_FUNCTION_SQL,
  CLAIM_LOGIN_FAILURES_FUNCTION_SQL,
  ACK_FUNCTION_SQL,
  DEFER_FUNCTION_SQL,
  STATUS_FUNCTION_SQL,
  PURGE_FUNCTION_SQL,
  ...AUDIT_SHIP_CALLABLE_SIGNATURES.flatMap(lockDown),
  ENQUEUE_AUDIT_ROW_FUNCTION_SQL,
  ENQUEUE_LOGIN_FAILED_FUNCTION_SQL,
  ...lockDown(ENQUEUE_AUDIT_ROW_SIGNATURE),
  ...lockDown(ENQUEUE_LOGIN_FAILED_SIGNATURE),
  LOGIN_HISTORY_TRIGGER_SQL,
  AUDIT_LOG_TRIGGER_SQL,
];

/** down(): refused by the migration while any row is pending (see the migration). Triggers first, then functions, table. */
export const AUDIT_SHIP_OUTBOX_DOWN_SQL: readonly string[] = [
  `SELECT pg_catalog.set_config('lock_timeout', '5s', true)`,
  'DROP TRIGGER audit_log_ship_enqueue ON core.audit_log',
  'DROP TRIGGER login_history_ship_enqueue ON core.login_history',
  `DROP FUNCTION ${ENQUEUE_AUDIT_ROW_SIGNATURE}`,
  `DROP FUNCTION ${ENQUEUE_LOGIN_FAILED_SIGNATURE}`,
  ...AUDIT_SHIP_CALLABLE_SIGNATURES.map((s) => `DROP FUNCTION ${s}`),
  'DROP TABLE core.audit_ship_pending',
  `DROP FUNCTION ${GUARD_SIGNATURE}`,
];

/** Total pending rows, read through the status definer (a direct count as the owner login returns 0 under RLS). */
export const PENDING_TOTAL_SQL = `SELECT COALESCE(pg_catalog.sum(s.pending), 0)::bigint AS n FROM core.audit_ship_pending_status() s`;

/** Post-condition of up(): one row, compared exactly with AUDIT_SHIP_OUTBOX_EXPECTED_STATE. Catalog only. */
export const AUDIT_SHIP_OUTBOX_STATE_SQL = `
WITH f AS (
  SELECT p.oid, p.proname FROM pg_catalog.pg_proc p
   WHERE p.pronamespace = 'core'::regnamespace AND p.proname LIKE 'audit\\_ship\\_%'
)
SELECT
  (SELECT pg_catalog.pg_get_userbyid(c.relowner) || ':' || c.relrowsecurity::text || ':' || c.relforcerowsecurity::text
     FROM pg_catalog.pg_class c WHERE c.oid = 'core.audit_ship_pending'::regclass) AS "table",
  (SELECT COALESCE(pg_catalog.string_agg(x.v, ',' ORDER BY x.v), '') FROM (
     SELECT CASE WHEN a.grantee = 0 THEN 'PUBLIC' ELSE pg_catalog.pg_get_userbyid(a.grantee)::text END || ':' || a.privilege_type AS v
       FROM pg_catalog.pg_class c CROSS JOIN LATERAL pg_catalog.aclexplode(c.relacl) a
      WHERE c.oid = 'core.audit_ship_pending'::regclass AND a.grantee <> c.relowner) x) AS table_acl_non_owner,
  (SELECT pg_catalog.string_agg(x.v, ',' ORDER BY x.v) FROM (
     SELECT pol.polname || ':' || pol.polcmd::text || ':' || pol.polpermissive::text || ':'
            || (SELECT pg_catalog.string_agg(CASE WHEN r = 0 THEN 'public' ELSE pg_catalog.pg_get_userbyid(r)::text END, '+'
                         ORDER BY CASE WHEN r = 0 THEN 'public' ELSE pg_catalog.pg_get_userbyid(r)::text END)
                  FROM pg_catalog.unnest(pol.polroles) r) AS v
       FROM pg_catalog.pg_policy pol WHERE pol.polrelid = 'core.audit_ship_pending'::regclass) x) AS policies,
  (SELECT pg_catalog.string_agg(x.v, ',' ORDER BY x.v) FROM (
     SELECT c.relname || '.' || g.tgname || ':' || g.tgtype::text || ':' || g.tgenabled::text || ':' || p.proname AS v
       FROM pg_catalog.pg_trigger g
       JOIN pg_catalog.pg_class c ON c.oid = g.tgrelid
       JOIN pg_catalog.pg_proc p ON p.oid = g.tgfoid
      WHERE NOT g.tgisinternal AND p.proname LIKE 'audit\\_ship\\_%') x) AS triggers,
  (SELECT pg_catalog.string_agg(x.v, ',' ORDER BY x.v) FROM (
     SELECT pg_catalog.format('%s:%s:%s:%s', f.proname, pg_catalog.pg_get_userbyid(p.proowner), p.prosecdef::text,
                              COALESCE(pg_catalog.array_to_string(p.proconfig, ';'), '')) AS v
       FROM f JOIN pg_catalog.pg_proc p ON p.oid = f.oid) x) AS functions,
  (SELECT COALESCE(pg_catalog.string_agg(x.v, ',' ORDER BY x.v), '') FROM (
     SELECT f.proname || ':' || CASE WHEN a.grantee = 0 THEN 'PUBLIC' ELSE pg_catalog.pg_get_userbyid(a.grantee)::text END AS v
       FROM f JOIN pg_catalog.pg_proc p ON p.oid = f.oid CROSS JOIN LATERAL pg_catalog.aclexplode(p.proacl) a
      WHERE a.privilege_type = 'EXECUTE') x) AS function_acl`;

const FUNCTION_NAMES = [
  'audit_ship_enqueue_audit_row',
  'audit_ship_enqueue_login_failed',
  'audit_ship_pending_ack',
  'audit_ship_pending_claim_audit_rows',
  'audit_ship_pending_claim_login_failures',
  'audit_ship_pending_defer',
  'audit_ship_pending_guard',
  'audit_ship_pending_purge_unshipped',
  'audit_ship_pending_status',
] as const;
const SEARCH_PATH = 'search_path=pg_catalog, pg_temp';
/** §85.9a item 5: the two claim functions always plan with p_limit / p_min_age_seconds unknown (PG18's SQL-function plan
 * cache would otherwise give the first 5 calls per connection a custom plan, which the RLS row estimate turns into a seq scan
 * and a full sort). No effect on PG16/17, which plan SQL-function bodies without parameter values anyway. */
const GENERIC_PLAN = ';plan_cache_mode=force_generic_plan';
const CLAIM_FUNCTIONS: ReadonlySet<string> = new Set(['audit_ship_pending_claim_audit_rows', 'audit_ship_pending_claim_login_failures']);

export const AUDIT_SHIP_OUTBOX_EXPECTED_STATE = {
  table: 'rab_secure_owner:true:true',
  table_acl_non_owner: '',
  policies: ['audit_ship_pending_definer:*:true:rab_secure_owner', 'audit_ship_pending_runtime_deny:*:false:crewflow+crewflow_app+crewflow_worker'].join(','),
  // tgtype: ROW 1 + INSERT 4 = 5 (AFTER INSERT row); ROW 1 + BEFORE 2 + UPDATE 16 = 19; BEFORE 2 + TRUNCATE 32 = 34.
  triggers: [
    'audit_log.audit_log_ship_enqueue:5:O:audit_ship_enqueue_audit_row',
    'audit_ship_pending.audit_ship_pending_guard_truncate:34:O:audit_ship_pending_guard',
    'audit_ship_pending.audit_ship_pending_guard_update:19:O:audit_ship_pending_guard',
    'login_history.login_history_ship_enqueue:5:O:audit_ship_enqueue_login_failed',
  ].join(','),
  functions: FUNCTION_NAMES.map((n) => `${n}:rab_secure_owner:${n !== 'audit_ship_pending_guard'}:${SEARCH_PATH}${CLAIM_FUNCTIONS.has(n) ? GENERIC_PLAN : ''}`).join(','),
  // No grantee but the owner: no PUBLIC, no crewflow_app (W2: the unused grant is gone), no crewflow / crewflow_worker.
  function_acl: FUNCTION_NAMES.map((n) => `${n}:rab_secure_owner`).join(','),
} as const;

const RUNTIME_ROLES = ['crewflow', 'crewflow_app', 'crewflow_worker'] as const;
const TABLE_PRIVILEGES = ['SELECT', 'INSERT', 'UPDATE', 'DELETE', 'TRUNCATE', 'REFERENCES', 'TRIGGER'] as const;

/**
 * W2 effective-privilege check (inheritance included). For crewflow_owner (the only runtime login main accepts) EXECUTE must
 * be TRUE, and must come from rab_secure_owner membership — not from crewflow_app. crewflow_owner lines are emitted only
 * when that role exists (a fresh CI database may not have it before the owner-login bootstrap; check-rls-coverage, which
 * connects as crewflow_owner, always has it).
 */
export function auditShipOutboxPrivilegeChecksSql(): string {
  const rows: string[] = [];
  for (const role of RUNTIME_ROLES) {
    for (const p of TABLE_PRIVILEGES) {
      rows.push(`SELECT '${role}|table|${p}|' || pg_catalog.has_table_privilege('${role}', 'core.audit_ship_pending', '${p}') AS line`);
    }
    for (const f of AUDIT_SHIP_ALL_SIGNATURES) {
      rows.push(`SELECT '${role}|${f}|' || pg_catalog.has_function_privilege('${role}', '${f}', 'EXECUTE')`);
    }
  }
  const ifOwnerLogin = `WHERE pg_catalog.to_regrole('crewflow_owner') IS NOT NULL`;
  for (const f of AUDIT_SHIP_CALLABLE_SIGNATURES) {
    rows.push(`SELECT 'crewflow_owner|${f}|' || pg_catalog.has_function_privilege('crewflow_owner', '${f}', 'EXECUTE') ${ifOwnerLogin}`);
  }
  rows.push(`SELECT 'crewflow_owner|member-usage|rab_secure_owner|' || pg_catalog.pg_has_role('crewflow_owner', 'rab_secure_owner', 'USAGE') ${ifOwnerLogin}`);
  rows.push(`SELECT 'crewflow_owner|member-usage|crewflow_app|' || pg_catalog.pg_has_role('crewflow_owner', 'crewflow_app', 'USAGE') ${ifOwnerLogin}`);
  rows.push(`SELECT 'owner-login-present|' || (pg_catalog.to_regrole('crewflow_owner') IS NOT NULL)`);
  return rows.join('\nUNION ALL\n');
}

/** Lines auditShipOutboxPrivilegeChecksSql() must return, exactly. */
export function expectedAuditShipOutboxPrivilegeLines(ownerLoginPresent: boolean): string[] {
  const out: string[] = [];
  for (const role of RUNTIME_ROLES) {
    for (const p of TABLE_PRIVILEGES) out.push(`${role}|table|${p}|false`);
    for (const f of AUDIT_SHIP_ALL_SIGNATURES) out.push(`${role}|${f}|false`);
  }
  if (ownerLoginPresent) {
    for (const f of AUDIT_SHIP_CALLABLE_SIGNATURES) out.push(`crewflow_owner|${f}|true`);
    out.push('crewflow_owner|member-usage|rab_secure_owner|true');
    out.push('crewflow_owner|member-usage|crewflow_app|false');
  }
  out.push(`owner-login-present|${ownerLoginPresent}`);
  return out.sort();
}

/** Every problem with the reviewed state and the effective privileges; empty = exactly as reviewed. */
export async function auditShipOutboxProblems(
  query: (sql: string) => Promise<Array<Record<string, unknown>>>,
  opts: { requireOwnerLogin: boolean } = { requireOwnerLogin: false },
): Promise<string[]> {
  const [present] = await query(`SELECT pg_catalog.to_regclass('core.audit_ship_pending') IS NOT NULL AS present`);
  if (present?.present !== true) return [`core.audit_ship_pending does not exist (${AUDIT_SHIP_OUTBOX_MIGRATION} not applied)`];
  const [state] = await query(AUDIT_SHIP_OUTBOX_STATE_SQL);
  const problems = Object.entries(AUDIT_SHIP_OUTBOX_EXPECTED_STATE)
    .filter(([key, expected]) => state?.[key] !== expected)
    .map(([key, expected]) => `core.audit_ship_pending ${key}: expected ${JSON.stringify(expected)}, found ${JSON.stringify(state?.[key])}`);
  const lines = (await query(auditShipOutboxPrivilegeChecksSql())).map((r) => String(r.line)).sort();
  const ownerLoginPresent = lines.includes('owner-login-present|true');
  if (opts.requireOwnerLogin && !ownerLoginPresent) problems.push('crewflow_owner does not exist: the W2 effective-privilege check cannot run');
  const expected = expectedAuditShipOutboxPrivilegeLines(ownerLoginPresent);
  const extra = lines.filter((l) => !expected.includes(l));
  const missing = expected.filter((l) => !lines.includes(l));
  if (extra.length || missing.length) {
    problems.push(`core.audit_ship_pending effective privileges drifted: unexpected [${extra.join('; ')}] missing [${missing.join('; ')}]`);
  }
  return problems;
}
