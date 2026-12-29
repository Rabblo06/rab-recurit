// sql-injection-reviewed-file: SQL definition / check module (database layer). Every interpolation is a code constant of this repository (table names, terminal statuses, age expressions and floors from OUTBOX_PURGE_SPECS; BUG-014's fixed no_show predicate and comment); no request or row data reaches these templates. Reviewed 2026-12-28 (BUG-046).
/**
 * FROZEN with migration OutboxPurgeBatchBound1786724535000 (never edited after merge; a change is a new file + migration).
 *
 * BUG-046 (2026-12-28): the four `core.purge_terminal_<table>(p_retention interval, p_batch integer)` functions of
 * OutboxRetentionReplay1786719940000 (outbox-retention-sql.ts, frozen; worker_event as redefined by BUG-014,
 * WorkerEventNoShowRetention1786724510000) did not bound a call to `p_batch` rows.
 *
 * Before: `DELETE ... WHERE o.id IN (SELECT ... ORDER BY <age> LIMIT p_batch FOR UPDATE SKIP LOCKED)`. PostgreSQL may plan
 * that as a Nested Loop Semi Join with the LIMIT subquery on the inner side, re-run for each outer row. On every re-run the
 * LockRows node skips the rows this same DELETE has already removed (they count as "updated by the current command"), so
 * the LIMIT refills with the next rows and ONE call removes every eligible row of the bound organisation. Measured on
 * PostgreSQL 16.15: purge(30 days, 2) over 5 eligible rows returned 5, then 0 (plan: Delete -> Nested Loop Semi Join ->
 * Subquery Scan -> Limit -> LockRows -> Index Scan on <table>_terminal_purge_idx); with a hashed plan
 * (enable_nestloop = off) the same body returned 2, 2, 1. Whether the planner picks the nested loop depends on the table's
 * statistics, so the batch bound held or not depending on what else the table had seen.
 *
 * After: the batch is chosen and locked ONCE, in a MATERIALIZED CTE, and the DELETE joins to exactly those ids:
 * `WITH batch AS MATERIALIZED (SELECT ... LIMIT p_batch FOR UPDATE SKIP LOCKED) DELETE ... USING batch b WHERE o.id = b.id`.
 * A materialized CTE is evaluated once whatever the join plan, so a call deletes at most `p_batch` rows. Measured on the same
 * PostgreSQL 16.15: 2, 2, 1, 0 with the default planner and with hash and merge joins disabled.
 *
 * Unchanged: name, signature, return type, language, SECURITY DEFINER, `SET search_path = pg_catalog, pg_temp`, owner
 * (crewflow), grants (EXECUTE to crewflow_app only, nothing to PUBLIC), the two parameter checks and their messages and
 * SQLSTATE (22023), `no tenant context -> 0`, the terminal-status filter on both the batch and the DELETE (a row moved back
 * to a non-terminal status after the lock is never deleted), the age expression and order, FOR UPDATE SKIP LOCKED, and
 * FORCE RLS on the tables (the definer still sees only the bound organisation's rows). No table, index, policy or grant
 * changes. Only the function bodies do, which changes their body hash in the semantic posture goldens.
 *
 * worker_event keeps BUG-014's rule (WorkerEventNoShowRetention1786724510000, outbox-retention-no-show-sql.ts, frozen): a
 * `no_show` row is the provisional no-show flag, an attendance record the owner keeps 6 years and never auto-deletes
 * (2026-12-27). Its bounded body carries `event_type <> 'no_show'` in the batch CTE AND in the DELETE's re-check, and the
 * same two-line comment; nothing else differs from the other three tables' shape.
 *
 * down() restores the immediately previous bodies byte-for-byte (previousPurgeBody below): for email_outbox, push_delivery
 * and realtime_event the OutboxRetentionReplay1786719940000 body; for worker_event the BUG-014 body, taken verbatim from
 * outbox-retention-no-show-sql.ts. outbox-purge-batch-bound-sql.spec.ts proves both against the frozen files and the
 * previous golden hashes.
 */
import { PURGE_TERMINAL_WORKER_EVENT_SKIPS_NO_SHOW_SQL } from './outbox-retention-no-show-sql';
import { OUTBOX_PURGE_SPECS } from './outbox-retention-sql';

type PurgeSpec = (typeof OUTBOX_PURGE_SPECS)[number];

const list = (xs: readonly string[]) => xs.map((x) => `'${x}'`).join(', ');
const qualified = (age: string, alias: string) => age.replace(/\b(sent_at|failed_at|cancelled_at|accepted_at|processed_at|last_error_at|updated_at)\b/g, `${alias}.$1`);

/** The checks every version of the function starts with (identical text before and after BUG-046). */
function checks(s: PurgeSpec): string {
  return `DECLARE
  v_org uuid := core.current_org();
  v_n   integer;
BEGIN
  IF p_retention IS NULL OR p_retention < interval '${s.minimum}' THEN
    RAISE EXCEPTION 'purge_terminal_${s.table}: retention must be at least ${s.minimum}' USING ERRCODE = 'invalid_parameter_value';
  END IF;
  IF p_batch IS NULL OR p_batch < 1 OR p_batch > 10000 THEN
    RAISE EXCEPTION 'purge_terminal_${s.table}: batch must be 1..10000' USING ERRCODE = 'invalid_parameter_value';
  END IF;
  IF v_org IS NULL THEN RETURN 0; END IF;
`;
}

/** BUG-014: only worker_event carries the no-show rule (a `no_show` row is never a candidate and never deleted). */
const keepsNoShow = (s: PurgeSpec): boolean => s.table === 'worker_event';

/** BUG-014's comment, the same two lines as in WorkerEventNoShowRetention1786724510000's body. */
export const NO_SHOW_COMMENT = `  -- BUG-014: a no-show flag is the live marker the provisional no-show counts read and an attendance record
  -- (owner 2026-12-27: kept 6 years, never auto-deleted); no retention purge deletes it.
`;

/** The worker_event body WorkerEventNoShowRetention1786724510000 installed, byte-for-byte (prosrc between `$f$` and `$f$`). */
export const NO_SHOW_PREVIOUS_BODY: string = (() => {
  const m = /AS \$f\$([\s\S]*)\$f\$;$/.exec(PURGE_TERMINAL_WORKER_EVENT_SKIPS_NO_SHOW_SQL);
  if (!m) throw new Error('outbox-purge-batch-bound-sql: no body in PURGE_TERMINAL_WORKER_EVENT_SKIPS_NO_SHOW_SQL');
  return m[1]!;
})();

/** The body (the text between `$f$` and `$f$`, as pg_proc.prosrc stores it) of OutboxRetentionReplay1786719940000. */
export function replayPurgeBody(s: PurgeSpec): string {
  return `
${checks(s)}  DELETE FROM core.${s.table} o
   WHERE o.id IN (SELECT x.id FROM core.${s.table} x
                   WHERE x.organisation_id = v_org AND x.status IN (${list(s.terminal)})
                     AND ${qualified(s.age, 'x')} < pg_catalog.now() - p_retention
                   ORDER BY ${qualified(s.age, 'x')}
                   LIMIT p_batch
                   FOR UPDATE SKIP LOCKED)
     AND o.organisation_id = v_org
     AND o.status IN (${list(s.terminal)});
  GET DIAGNOSTICS v_n = ROW_COUNT;
  RETURN v_n;
END;
`;
}

/** The body down() restores: the one each function has right before this migration. */
export function previousPurgeBody(s: PurgeSpec): string {
  return keepsNoShow(s) ? NO_SHOW_PREVIOUS_BODY : replayPurgeBody(s);
}

/**
 * BUG-046: the batch is chosen and locked once (MATERIALIZED), then deleted by id. At most p_batch rows per call.
 * worker_event also keeps BUG-014's `event_type <> 'no_show'` in the CTE and in the DELETE re-check.
 */
export function boundedPurgeBody(s: PurgeSpec): string {
  const noShow = keepsNoShow(s);
  return `
${checks(s)}${noShow ? NO_SHOW_COMMENT : ''}  WITH batch AS MATERIALIZED (
    SELECT x.id FROM core.${s.table} x
     WHERE x.organisation_id = v_org AND x.status IN (${list(s.terminal)})${noShow ? "\n       AND x.event_type <> 'no_show'" : ''}
       AND ${qualified(s.age, 'x')} < pg_catalog.now() - p_retention
     ORDER BY ${qualified(s.age, 'x')}
     LIMIT p_batch
     FOR UPDATE SKIP LOCKED)
  DELETE FROM core.${s.table} o
   USING batch b
   WHERE o.id = b.id
     AND o.organisation_id = v_org
     AND o.status IN (${list(s.terminal)})${noShow ? "\n     AND o.event_type <> 'no_show'" : ''};
  GET DIAGNOSTICS v_n = ROW_COUNT;
  RETURN v_n;
END;
`;
}

function functionSql(s: PurgeSpec, body: string): string {
  return `
CREATE OR REPLACE FUNCTION core.purge_terminal_${s.table}(p_retention interval, p_batch integer)
RETURNS integer
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $f$${body}$f$;
ALTER FUNCTION core.purge_terminal_${s.table}(interval, integer) OWNER TO crewflow;
REVOKE ALL ON FUNCTION core.purge_terminal_${s.table}(interval, integer) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION core.purge_terminal_${s.table}(interval, integer) TO crewflow_app;
`;
}

export const OUTBOX_PURGE_BATCH_BOUND_UP_SQL = OUTBOX_PURGE_SPECS.map((s) => functionSql(s, boundedPurgeBody(s))).join('');
export const OUTBOX_PURGE_BATCH_BOUND_DOWN_SQL = OUTBOX_PURGE_SPECS.map((s) => functionSql(s, previousPurgeBody(s))).join('');

/**
 * Post-condition (both directions): each function exists once, is SECURITY DEFINER, owned by crewflow, pins the search_path,
 * and its stored body is exactly the expected text. One row per table; `ok` false names what differs.
 */
export const PURGE_FUNCTION_STATE_SQL = `
SELECT t.name,
       count(p.oid)::int AS n,
       bool_and(p.prosecdef) AS definer,
       bool_and(pg_catalog.pg_get_userbyid(p.proowner) = 'crewflow') AS owner_ok,
       bool_and(p.proconfig = ARRAY['search_path=pg_catalog, pg_temp']) AS config_ok,
       bool_and(p.prosrc = t.body) AS body_ok
  FROM ROWS FROM (pg_catalog.unnest($1::text[]), pg_catalog.unnest($2::text[])) AS t(name, body)
  LEFT JOIN pg_catalog.pg_proc p
    ON p.pronamespace = 'core'::regnamespace AND p.proname = t.name
   AND pg_catalog.pg_get_function_identity_arguments(p.oid) = 'p_retention interval, p_batch integer'
 GROUP BY t.name
 ORDER BY t.name`;

export const purgeFunctionNames = (): string[] => OUTBOX_PURGE_SPECS.map((s) => `purge_terminal_${s.table}`);
