// sql-injection-reviewed-file: SQL definition module (database layer). No interpolation at all: every statement is a fixed literal.
/**
 * FROZEN with migration WorkerEventNoShowRetention1786724510000 (never edited after merge; a change is a new file + migration).
 *
 * BUG-014 (P3, owner 2026-12-22; SQL-REVIEW §97 C.1, approved with H39 on 2026-12-26 "exactly as written"): the provisional
 * no-show flag is a terminal `core.worker_event` row with event_type 'no_show' and key `no-show:<seat id>`
 * (shift-monitor.job.ts). The provisional no-show counts (`provisionalNoShowSql`, no-show-policy.ts), the no-show backlog
 * report and the attendance-exceptions export read that row while the seat is unresolved. The generic terminal purge
 * (`core.purge_terminal_worker_event`, outbox-retention-sql.ts, FROZEN with OutboxRetentionReplay1786719940000) would delete
 * it after OUTBOX_RETENTION_WORKER_EVENT_DAYS, so a seat still unresolved after the window would drop out of the counts.
 *
 * C.1: the generic purge never deletes a `no_show` row (inner candidate query AND outer re-check). `event_type` is
 * `text NOT NULL` (WorkerEventSchema1786673200000), so `<> 'no_show'` lets no NULL through. Nothing else changes: same
 * signature, owner (crewflow), SECURITY DEFINER, search_path, ACL, floors and batch bounds; CREATE OR REPLACE keeps owner,
 * ACL and proconfig, and the migration proves it with a before/after signature read.
 *
 * Owner, 2026-12-27 04:30: "C.1 alone now, outbox purge in report mode. C.2 (no-show flag) kept 6 years, never auto-deleted
 * (attendance rule)". So §97 C.2 (a purge of resolved flags) is NOT built, and no purge path deletes a no_show row: this
 * function is the only core function that deletes from core.worker_event, and crewflow_app has no DELETE on it (pinned by
 * worker-event-no-show-retention.integration.spec.ts). The comment inside the body below is the comment-only correction of
 * SQL-REVIEW §120 B (H104, plan-docs/retention-SQL-DRAFT.md R-1; owner H104 B yes, 2026-12-27 22:40 UTC): the approved §97 C.1 comment named
 * the C.2 function, which is never built. The logic is the approved C.1 text byte-for-byte.
 */

/** The signature of the one function this module replaces (regprocedure text). */
export const NO_SHOW_RETENTION_FUNCTION = 'core.purge_terminal_worker_event(interval,integer)';

/** §97 C.1 DDL 1, byte-for-byte, with the §120 B comment-only correction (body hash ad521619ff50b830e33525ddb8846e0a). */
export const PURGE_TERMINAL_WORKER_EVENT_SKIPS_NO_SHOW_SQL = `CREATE OR REPLACE FUNCTION core.purge_terminal_worker_event(p_retention interval, p_batch integer)
RETURNS integer
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $f$
DECLARE
  v_org uuid := core.current_org();
  v_n   integer;
BEGIN
  IF p_retention IS NULL OR p_retention < interval '30 days' THEN
    RAISE EXCEPTION 'purge_terminal_worker_event: retention must be at least 30 days' USING ERRCODE = 'invalid_parameter_value';
  END IF;
  IF p_batch IS NULL OR p_batch < 1 OR p_batch > 10000 THEN
    RAISE EXCEPTION 'purge_terminal_worker_event: batch must be 1..10000' USING ERRCODE = 'invalid_parameter_value';
  END IF;
  IF v_org IS NULL THEN RETURN 0; END IF;
  -- BUG-014: a no-show flag is the live marker the provisional no-show counts read and an attendance record
  -- (owner 2026-12-27: kept 6 years, never auto-deleted); no retention purge deletes it.
  DELETE FROM core.worker_event o
   WHERE o.id IN (SELECT x.id FROM core.worker_event x
                   WHERE x.organisation_id = v_org AND x.status IN ('completed', 'failed', 'cancelled')
                     AND x.event_type <> 'no_show'
                     AND coalesce(x.processed_at, x.last_error_at, x.updated_at) < pg_catalog.now() - p_retention
                   ORDER BY coalesce(x.processed_at, x.last_error_at, x.updated_at)
                   LIMIT p_batch
                   FOR UPDATE SKIP LOCKED)
     AND o.organisation_id = v_org
     AND o.status IN ('completed', 'failed', 'cancelled')
     AND o.event_type <> 'no_show';
  GET DIAGNOSTICS v_n = ROW_COUNT;
  RETURN v_n;
END;
$f$;`;

/**
 * down(): the BEFORE body exactly as OutboxRetentionReplay1786719940000 rendered it for worker_event (§97 C "Before"),
 * re-created with CREATE OR REPLACE (owner, ACL and proconfig kept; the migration's signature check proves it). Its prosrc
 * hashes to the pre-BUG-014 golden body (7cdadb8de31a38622211c8c1ee01f592); the migration spec pins that.
 */
export const PURGE_TERMINAL_WORKER_EVENT_BEFORE_SQL = `CREATE OR REPLACE FUNCTION core.purge_terminal_worker_event(p_retention interval, p_batch integer)
RETURNS integer
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $f$
DECLARE
  v_org uuid := core.current_org();
  v_n   integer;
BEGIN
  IF p_retention IS NULL OR p_retention < interval '30 days' THEN
    RAISE EXCEPTION 'purge_terminal_worker_event: retention must be at least 30 days' USING ERRCODE = 'invalid_parameter_value';
  END IF;
  IF p_batch IS NULL OR p_batch < 1 OR p_batch > 10000 THEN
    RAISE EXCEPTION 'purge_terminal_worker_event: batch must be 1..10000' USING ERRCODE = 'invalid_parameter_value';
  END IF;
  IF v_org IS NULL THEN RETURN 0; END IF;
  DELETE FROM core.worker_event o
   WHERE o.id IN (SELECT x.id FROM core.worker_event x
                   WHERE x.organisation_id = v_org AND x.status IN ('completed', 'failed', 'cancelled')
                     AND coalesce(x.processed_at, x.last_error_at, x.updated_at) < pg_catalog.now() - p_retention
                   ORDER BY coalesce(x.processed_at, x.last_error_at, x.updated_at)
                   LIMIT p_batch
                   FOR UPDATE SKIP LOCKED)
     AND o.organisation_id = v_org
     AND o.status IN ('completed', 'failed', 'cancelled');
  GET DIAGNOSTICS v_n = ROW_COUNT;
  RETURN v_n;
END;
$f$;`;

/** Owner, DEFINER flag, search_path and ACL (role names only) of the function, or no row when it does not exist (§97 C / B). */
export const NO_SHOW_RETENTION_SIGNATURE_SQL = `SELECT pg_get_userbyid(p.proowner) || '|definer=' || p.prosecdef || '|' || coalesce(array_to_string(p.proconfig, ','), '')
       || '|' || coalesce((SELECT string_agg(pg_get_userbyid(x.grantee) || ':' || x.privilege_type, ',' ORDER BY pg_get_userbyid(x.grantee), x.privilege_type)
                             FROM aclexplode(p.proacl) x), 'NULL-ACL') AS sig
  FROM pg_proc p
 WHERE p.oid = to_regprocedure('core.purge_terminal_worker_event(interval,integer)')`;
