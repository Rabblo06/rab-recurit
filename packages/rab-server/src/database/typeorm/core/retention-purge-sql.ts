// sql-injection-reviewed-file: SQL definition module (database layer). No interpolation at all: every statement is a fixed literal.
/**
 * FROZEN with migration RetentionPurgeFunctions1786724570000 (never edited after merge; a change is a new file + migration).
 *
 * Phase D-1 retention (owner H15 periods; H49 "as listed", 2026-12-26: SQL-REVIEW §93.1-§93.3 + §102 A1 + A2, every mode
 * off; not A3): the purge and count functions the daily retention job (rab-worker daily-retention.job.ts) calls for
 *   N1/N2  core.notification     read 90 d / unread 180 d, both from created_at   per organisation, SECURITY INVOKER
 *   N3     core.user_session     30 d after it ended, ONLY once its refresh family is dead   system-wide, definer (rab_secure_owner)
 *   N4     core.login_history    365 d, never while an audit-ship row is pending              system-wide, definer (rab_secure_owner)
 * Refresh-token rows keep their 181-day cleanup (unchanged); the outbox stays in report mode; no archive.
 *
 * Text: byte-for-byte as approved, with exactly two documented changes:
 *  - A2 (approved): the N1 DELETE branch is the CTE that bumps core.notification_inbox_revision in the same statement;
 *  - SQL DEVIATION APPROVED (SQL-REVIEW §120 A; owner H104 A, 2026-12-27 22:40 UTC): `pg_catalog.least(` -> `LEAST(` in core.worker_cleanup_user_sessions
 *    (3x) and core.worker_count_user_session_retention (1x). LEAST is SQL syntax, not a pg_catalog function: the approved
 *    spelling raises 42883 the first time the body runs. Same NULL handling and predicate.
 *
 * Why the N3 predicate is not just "expired" (session resurrection, §93.2): until USER_SESSION_ENFORCEMENT_CUTOVER, a missing
 * user_session row is not a denial (session-validity.service.ts), so deleting a revoked / idle-expired session whose refresh
 * family is still live would make that family usable again. The NOT EXISTS (live family) condition stays (owner Q-D4).
 * The definers must see the tables their NOT EXISTS probes read (refresh_token and audit_ship_pending are owned by
 * rab_secure_owner; audit_ship_pending's FORCE policy admits CURRENT_USER = rab_secure_owner); the integration spec proves
 * both, because a probe that cannot see its table fails OPEN.
 *
 * NEVER: audit_log, attendance, payroll (6-year records). The tables reached are listed in DAILY_RETENTION_TARGETS
 * (core.notification + core.push_delivery cascade; core.user_session + core.login_handoff cascade; core.login_history).
 */

/** §93.1 with A2: N1/N2 purge, invoker (owner crewflow). */
export const PURGE_EXPIRED_NOTIFICATIONS_SQL = `CREATE FUNCTION core.purge_expired_notifications(p_read_retention interval, p_unread_retention interval,
                                                 p_batch integer, p_dry_run boolean)
RETURNS integer LANGUAGE plpgsql SECURITY INVOKER SET search_path = pg_catalog, pg_temp
AS $f$ DECLARE v_org uuid := core.current_org(); v_n integer;
BEGIN
  IF p_read_retention IS NULL OR p_read_retention < interval '90 days' THEN RAISE EXCEPTION 'purge_expired_notifications: read retention must be at least 90 days' USING ERRCODE = 'invalid_parameter_value'; END IF;
  IF p_unread_retention IS NULL OR p_unread_retention < interval '180 days' OR p_unread_retention < p_read_retention THEN RAISE EXCEPTION 'purge_expired_notifications: unread retention must be at least 180 days and not shorter than read retention' USING ERRCODE = 'invalid_parameter_value'; END IF;
  IF p_batch IS NULL OR p_batch < 1 OR p_batch > 10000 THEN RAISE EXCEPTION 'purge_expired_notifications: batch must be 1..10000' USING ERRCODE = 'invalid_parameter_value'; END IF;
  IF v_org IS NULL THEN RETURN 0; END IF;
  IF p_dry_run IS NOT FALSE THEN                        -- NULL = dry run (fail closed)
    SELECT count(*)::int INTO v_n FROM core.notification n
     WHERE n.organisation_id = v_org
       AND n.created_at < pg_catalog.now() - p_read_retention
       AND (n.read_at IS NOT NULL OR n.created_at < pg_catalog.now() - p_unread_retention);
    RETURN v_n;
  END IF;
  WITH d AS (
    DELETE FROM core.notification o
     WHERE o.id IN (SELECT n.id FROM core.notification n
                     WHERE n.organisation_id = v_org
                       AND n.created_at < pg_catalog.now() - p_read_retention
                       AND (n.read_at IS NOT NULL OR n.created_at < pg_catalog.now() - p_unread_retention)
                     ORDER BY n.created_at
                     LIMIT p_batch FOR UPDATE SKIP LOCKED)
       AND o.organisation_id = v_org
    RETURNING o.organisation_id, o.user_id
  ), bump AS (
    INSERT INTO core.notification_inbox_revision AS r (organisation_id, user_id)
    SELECT p.organisation_id, p.user_id
      FROM (SELECT DISTINCT d.organisation_id, d.user_id FROM d) p
     ORDER BY p.organisation_id, p.user_id
    ON CONFLICT (organisation_id, user_id)
    DO UPDATE SET revision = r.revision + 1, updated_at = pg_catalog.now()
    RETURNING 1
  )
  SELECT count(*)::int INTO v_n FROM d;
  RETURN v_n;                                             -- push_delivery rows go with them (ON DELETE CASCADE)
END; $f$;
ALTER FUNCTION core.purge_expired_notifications(interval, interval, integer, boolean) OWNER TO crewflow;
REVOKE ALL ON FUNCTION core.purge_expired_notifications(interval, interval, integer, boolean) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION core.purge_expired_notifications(interval, interval, integer, boolean) TO crewflow_app;`;

/** §102 A1: N1/N2 count (candidates, total) for the 10 % guard, invoker (owner crewflow). */
export const COUNT_EXPIRED_NOTIFICATIONS_SQL = `-- N1/N2: per organisation, invoker (sees exactly what the purge sees).
CREATE FUNCTION core.count_expired_notifications(p_read_retention interval, p_unread_retention interval)
RETURNS TABLE (candidates bigint, total bigint)
LANGUAGE plpgsql STABLE SECURITY INVOKER SET search_path = pg_catalog, pg_temp
AS $f$ DECLARE v_org uuid := core.current_org();
BEGIN
  IF p_read_retention IS NULL OR p_read_retention < interval '90 days' THEN RAISE EXCEPTION 'count_expired_notifications: read retention must be at least 90 days' USING ERRCODE = 'invalid_parameter_value'; END IF;
  IF p_unread_retention IS NULL OR p_unread_retention < interval '180 days' OR p_unread_retention < p_read_retention THEN RAISE EXCEPTION 'count_expired_notifications: unread retention must be at least 180 days and not shorter than read retention' USING ERRCODE = 'invalid_parameter_value'; END IF;
  IF v_org IS NULL THEN candidates := 0; total := 0; RETURN NEXT; RETURN; END IF;
  RETURN QUERY SELECT
    (SELECT count(*) FROM core.notification n
      WHERE n.organisation_id = v_org
        AND n.created_at < pg_catalog.now() - p_read_retention
        AND (n.read_at IS NOT NULL OR n.created_at < pg_catalog.now() - p_unread_retention)),
    (SELECT count(*) FROM core.notification n WHERE n.organisation_id = v_org);
END; $f$;
ALTER FUNCTION core.count_expired_notifications(interval, interval) OWNER TO crewflow;
REVOKE ALL ON FUNCTION core.count_expired_notifications(interval, interval) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION core.count_expired_notifications(interval, interval) TO crewflow_app;`;

/** §93.2: N3 purge, definer (owner rab_secure_owner). LEAST deviation, see the header. */
export const WORKER_CLEANUP_USER_SESSIONS_SQL = `CREATE FUNCTION core.worker_cleanup_user_sessions(p_retention interval, p_batch integer, p_dry_run boolean)
RETURNS integer LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, core, pg_temp
AS $f$ DECLARE v_n integer;
BEGIN
  IF p_retention IS NULL OR p_retention < interval '30 days' THEN RAISE EXCEPTION 'worker_cleanup_user_sessions: retention must be at least 30 days' USING ERRCODE = 'invalid_parameter_value'; END IF;
  IF p_batch IS NULL OR p_batch < 1 OR p_batch > 10000 THEN RAISE EXCEPTION 'worker_cleanup_user_sessions: batch must be 1..10000' USING ERRCODE = 'invalid_parameter_value'; END IF;
  PERFORM pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtext('crewflow:user-session-retention:v1'));
  IF p_dry_run IS NOT FALSE THEN
    SELECT count(*)::int INTO v_n FROM core.user_session s
     WHERE LEAST(s.revoked_at, s.absolute_expires_at, s.idle_expires_at) < pg_catalog.now() - p_retention
       AND NOT EXISTS (SELECT 1 FROM core.refresh_token rt
                        WHERE rt.family_id = s.id AND rt.revoked_at IS NULL AND rt.family_expires_at > pg_catalog.now());
    RETURN v_n;
  END IF;
  DELETE FROM core.user_session o
   WHERE o.id IN (SELECT s.id FROM core.user_session s
                   WHERE LEAST(s.revoked_at, s.absolute_expires_at, s.idle_expires_at) < pg_catalog.now() - p_retention
                     AND NOT EXISTS (SELECT 1 FROM core.refresh_token rt
                                      WHERE rt.family_id = s.id AND rt.revoked_at IS NULL AND rt.family_expires_at > pg_catalog.now())
                   ORDER BY LEAST(s.revoked_at, s.absolute_expires_at, s.idle_expires_at)
                   LIMIT p_batch FOR UPDATE SKIP LOCKED);
  GET DIAGNOSTICS v_n = ROW_COUNT; RETURN v_n;           -- login_handoff rows go with them (ON DELETE CASCADE)
END; $f$;
ALTER FUNCTION core.worker_cleanup_user_sessions(interval, integer, boolean) OWNER TO rab_secure_owner;
REVOKE ALL ON FUNCTION core.worker_cleanup_user_sessions(interval, integer, boolean) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION core.worker_cleanup_user_sessions(interval, integer, boolean) TO crewflow_app;`;

/** §102 A1: N3 count, definer (owner rab_secure_owner). LEAST deviation, see the header. */
export const WORKER_COUNT_USER_SESSION_RETENTION_SQL = `-- N3: system-wide, definer owned by rab_secure_owner (same visibility and predicate as core.worker_cleanup_user_sessions).
CREATE FUNCTION core.worker_count_user_session_retention(p_retention interval)
RETURNS TABLE (candidates bigint, total bigint)
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, core, pg_temp
AS $f$
BEGIN
  IF p_retention IS NULL OR p_retention < interval '30 days' THEN RAISE EXCEPTION 'worker_count_user_session_retention: retention must be at least 30 days' USING ERRCODE = 'invalid_parameter_value'; END IF;
  RETURN QUERY SELECT
    (SELECT count(*) FROM core.user_session s
      WHERE LEAST(s.revoked_at, s.absolute_expires_at, s.idle_expires_at) < pg_catalog.now() - p_retention
        AND NOT EXISTS (SELECT 1 FROM core.refresh_token rt
                         WHERE rt.family_id = s.id AND rt.revoked_at IS NULL AND rt.family_expires_at > pg_catalog.now())),
    (SELECT count(*) FROM core.user_session);
END; $f$;
ALTER FUNCTION core.worker_count_user_session_retention(interval) OWNER TO rab_secure_owner;
REVOKE ALL ON FUNCTION core.worker_count_user_session_retention(interval) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION core.worker_count_user_session_retention(interval) TO crewflow_app;`;

/** §93.3: N4 purge, definer (owner rab_secure_owner). */
export const WORKER_CLEANUP_LOGIN_HISTORY_SQL = `CREATE FUNCTION core.worker_cleanup_login_history(p_retention interval, p_batch integer, p_dry_run boolean)
RETURNS integer LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, core, pg_temp
AS $f$ DECLARE v_n integer;
BEGIN
  IF p_retention IS NULL OR p_retention < interval '365 days' THEN RAISE EXCEPTION 'worker_cleanup_login_history: retention must be at least 365 days' USING ERRCODE = 'invalid_parameter_value'; END IF;
  IF p_batch IS NULL OR p_batch < 1 OR p_batch > 10000 THEN RAISE EXCEPTION 'worker_cleanup_login_history: batch must be 1..10000' USING ERRCODE = 'invalid_parameter_value'; END IF;
  PERFORM pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtext('crewflow:login-history-retention:v1'));
  IF p_dry_run IS NOT FALSE THEN
    SELECT count(*)::int INTO v_n FROM core.login_history h
     WHERE h.created_at < pg_catalog.now() - p_retention
       AND NOT EXISTS (SELECT 1 FROM core.audit_ship_pending p WHERE p.stream = 'login_failed' AND p.row_id = h.id);
    RETURN v_n;
  END IF;
  DELETE FROM core.login_history o
   WHERE o.id IN (SELECT h.id FROM core.login_history h
                   WHERE h.created_at < pg_catalog.now() - p_retention
                     AND NOT EXISTS (SELECT 1 FROM core.audit_ship_pending p WHERE p.stream = 'login_failed' AND p.row_id = h.id)
                   ORDER BY h.created_at
                   LIMIT p_batch FOR UPDATE SKIP LOCKED);
  GET DIAGNOSTICS v_n = ROW_COUNT; RETURN v_n;
END; $f$;
ALTER FUNCTION core.worker_cleanup_login_history(interval, integer, boolean) OWNER TO rab_secure_owner;
REVOKE ALL ON FUNCTION core.worker_cleanup_login_history(interval, integer, boolean) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION core.worker_cleanup_login_history(interval, integer, boolean) TO crewflow_app;`;

/** §102 A1: N4 count, definer (owner rab_secure_owner). */
export const WORKER_COUNT_LOGIN_HISTORY_RETENTION_SQL = `-- N4: system-wide, definer owned by rab_secure_owner (same predicate as core.worker_cleanup_login_history).
CREATE FUNCTION core.worker_count_login_history_retention(p_retention interval)
RETURNS TABLE (candidates bigint, total bigint)
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, core, pg_temp
AS $f$
BEGIN
  IF p_retention IS NULL OR p_retention < interval '365 days' THEN RAISE EXCEPTION 'worker_count_login_history_retention: retention must be at least 365 days' USING ERRCODE = 'invalid_parameter_value'; END IF;
  RETURN QUERY SELECT
    (SELECT count(*) FROM core.login_history h
      WHERE h.created_at < pg_catalog.now() - p_retention
        AND NOT EXISTS (SELECT 1 FROM core.audit_ship_pending p WHERE p.stream = 'login_failed' AND p.row_id = h.id)),
    (SELECT count(*) FROM core.login_history);
END; $f$;
ALTER FUNCTION core.worker_count_login_history_retention(interval) OWNER TO rab_secure_owner;
REVOKE ALL ON FUNCTION core.worker_count_login_history_retention(interval) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION core.worker_count_login_history_retention(interval) TO crewflow_app;`;

/** Owned by crewflow (the notification table owner): the migration runs these inside withCrewflowCoreCreate. */
export const RETENTION_CREWFLOW_FUNCTION_SQL: readonly string[] = [PURGE_EXPIRED_NOTIFICATIONS_SQL, COUNT_EXPIRED_NOTIFICATIONS_SQL];
/** Owned by rab_secure_owner (the user_session / login_history owner). */
export const RETENTION_SECURE_OWNER_FUNCTION_SQL: readonly string[] = [
  WORKER_CLEANUP_USER_SESSIONS_SQL,
  WORKER_COUNT_USER_SESSION_RETENTION_SQL,
  WORKER_CLEANUP_LOGIN_HISTORY_SQL,
  WORKER_COUNT_LOGIN_HISTORY_RETENTION_SQL,
];

export interface RetentionFunctionFact {
  signature: string;
  owner: string;
  definer: boolean;
  volatility: string;
  search_path: string;
  public_execute: boolean;
  app_execute: boolean;
}

/** Every function this module creates, as the post-condition must find it. */
export const RETENTION_FUNCTIONS: readonly Omit<RetentionFunctionFact, 'public_execute' | 'app_execute'>[] = [
  { signature: 'core.count_expired_notifications(interval,interval)', owner: 'crewflow', definer: false, volatility: 's', search_path: 'search_path=pg_catalog, pg_temp' },
  { signature: 'core.purge_expired_notifications(interval,interval,integer,boolean)', owner: 'crewflow', definer: false, volatility: 'v', search_path: 'search_path=pg_catalog, pg_temp' },
  { signature: 'core.worker_cleanup_login_history(interval,integer,boolean)', owner: 'rab_secure_owner', definer: true, volatility: 'v', search_path: 'search_path=pg_catalog, core, pg_temp' },
  { signature: 'core.worker_cleanup_user_sessions(interval,integer,boolean)', owner: 'rab_secure_owner', definer: true, volatility: 'v', search_path: 'search_path=pg_catalog, core, pg_temp' },
  { signature: 'core.worker_count_login_history_retention(interval)', owner: 'rab_secure_owner', definer: true, volatility: 's', search_path: 'search_path=pg_catalog, core, pg_temp' },
  { signature: 'core.worker_count_user_session_retention(interval)', owner: 'rab_secure_owner', definer: true, volatility: 's', search_path: 'search_path=pg_catalog, core, pg_temp' },
];

/**
 * Post-condition (read-only catalog, search_path-independent labels): one row per function of this module, with owner,
 * definer flag, volatility, search_path and EXECUTE for PUBLIC and crewflow_app. A missing function has no row.
 */
export const RETENTION_FUNCTION_FACTS_SQL = `SELECT pg_catalog.format('core.%s(%s)', p.proname, pg_catalog.array_to_string(ARRAY(SELECT pg_catalog.format_type(t, NULL) FROM pg_catalog.unnest(p.proargtypes) t), ',')) AS signature,
       pg_catalog.pg_get_userbyid(p.proowner)::text AS owner, p.prosecdef AS definer, p.provolatile::text AS volatility,
       coalesce((SELECT c FROM pg_catalog.unnest(p.proconfig) c WHERE c LIKE 'search_path=%'), '') AS search_path,
       (p.proacl IS NULL OR EXISTS (SELECT 1 FROM pg_catalog.aclexplode(p.proacl) x WHERE x.grantee = 0 AND x.privilege_type = 'EXECUTE')) AS public_execute,
       pg_catalog.has_function_privilege('crewflow_app', p.oid, 'EXECUTE') AS app_execute
  FROM pg_catalog.pg_proc p
 WHERE p.pronamespace = 'core'::regnamespace
   AND p.proname IN ('purge_expired_notifications', 'count_expired_notifications', 'worker_cleanup_user_sessions',
                     'worker_count_user_session_retention', 'worker_cleanup_login_history', 'worker_count_login_history_retention')
 ORDER BY 1`;

/** What differs from the approved end state (empty = as approved). */
export function retentionFunctionProblems(rows: readonly RetentionFunctionFact[]): string[] {
  const problems: string[] = [];
  const found = new Map(rows.map((r) => [r.signature, r]));
  for (const want of RETENTION_FUNCTIONS) {
    const got = found.get(want.signature);
    if (!got) {
      problems.push(`${want.signature}: missing`);
      continue;
    }
    for (const key of ['owner', 'definer', 'volatility'] as const) {
      if (got[key] !== want[key]) problems.push(`${want.signature}: ${key} ${String(got[key])}, expected ${String(want[key])}`);
    }
    // Compared on its own, not in the key list above: tools/check-workspace-table-qualified.cjs reads a 'search_path'
    // string inside an array literal as a query parameter (set_config($1, …) with ['search_path', …]).
    if (got.search_path !== want.search_path) {
      problems.push(`${want.signature}: search_path ${String(got.search_path)}, expected ${String(want.search_path)}`);
    }
    if (got.public_execute) problems.push(`${want.signature}: PUBLIC can execute it`);
    if (!got.app_execute) problems.push(`${want.signature}: crewflow_app cannot execute it`);
  }
  for (const r of rows) if (!RETENTION_FUNCTIONS.some((w) => w.signature === r.signature)) problems.push(`${r.signature}: unexpected overload`);
  return problems;
}

export const RETENTION_PURGE_DOWN_SQL: readonly string[] = [
  'DROP FUNCTION IF EXISTS core.worker_count_login_history_retention(interval)',
  'DROP FUNCTION IF EXISTS core.worker_cleanup_login_history(interval, integer, boolean)',
  'DROP FUNCTION IF EXISTS core.worker_count_user_session_retention(interval)',
  'DROP FUNCTION IF EXISTS core.worker_cleanup_user_sessions(interval, integer, boolean)',
  'DROP FUNCTION IF EXISTS core.count_expired_notifications(interval, interval)',
  'DROP FUNCTION IF EXISTS core.purge_expired_notifications(interval, interval, integer, boolean)',
];
