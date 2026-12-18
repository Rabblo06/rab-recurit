// sql-injection-reviewed-file: SQL definition / check module (database layer). Every interpolation is a code constant of this repository (table, function, role and policy names, numeric limits); no request or row data reaches these templates.
/**
 * AuditShipCursor1786724400000 (owner decision 3a, 2026-12-18): the DURABLE path of the off-host security audit copy. The
 * exact SQL, kept as data so it can be shown verbatim for owner approval (C:/rab-ai-wt/review-perf/audit-ship-sql.md is
 * rendered from this file), scanned by unit tests without a database (audit-ship-cursor-sql.spec.ts: Phase 0b body rules,
 * the posture-golden lines) and asserted by the migration's own post-condition. Precedent: worker-dispatch-pointer-sql.ts.
 *
 * Why. The live copy (audit-event-queue.service.ts → BullMQ → the Worker → the sink) is best effort: when Redis refuses
 * writes (OOM at maxmemory, noeviction) or is down, the publish fails and the event is never shipped, although the
 * `core.audit_log` row (or, for a pre-authentication failed login, the `core.login_history` row) is committed. CLAUDE.md
 * requires the security events to reach the external sink; so a sweep in the Worker re-ships every committed row after a
 * per-sink, per-stream CURSOR, with no Redis on the path.
 *
 *   core.audit_ship_cursor             one row per (sink, stream): the last (created_at, id) shipped, the safety lag. No
 *                                      organisation_id (not tenant data: two timestamps and an id). Owner rab_secure_owner;
 *                                      ENABLE + FORCE RLS; one owner-only permissive policy (CURRENT_USER = rab_secure_owner,
 *                                      true only inside the definers below) and a RESTRICTIVE deny-all for crewflow /
 *                                      crewflow_app / crewflow_worker; no table privilege for any login; and a GRANT-PARITY
 *                                      guard trigger (BEFORE INSERT / UPDATE / DELETE per row, BEFORE TRUNCATE per statement)
 *                                      that lets only the advance definer's UPDATE (CURRENT_USER = rab_secure_owner) and a
 *                                      superuser through. The owner login crewflow_owner INHERITS rab_secure_owner, so it
 *                                      holds the owner's implicit table privileges: RLS already hides every row from it,
 *                                      but TRUNCATE ignores RLS — the guard is what refuses it (42501), the same role the
 *                                      owner-login grant-parity guards play on crewflow-owned tables (grant-parity-guard-sql.ts).
 *   core.audit_ship_cursor_lock        SECURITY DEFINER: the caller's transaction takes the (sink, stream) row FOR UPDATE SKIP
 *                                      LOCKED and gets the cursor and the horizon (now() - lag). Zero rows: another sweep
 *                                      holds it (or the row is missing). One sweeper per stream at a time, no Redis lock.
 *   core.audit_ship_cursor_advance     SECURITY DEFINER: moves the cursor FORWARD only, never past the horizon. Returns
 *                                      whether it moved. Never inserts, never deletes, never moves backwards.
 *   core.audit_ship_login_failures     SECURITY DEFINER: the pre-authentication failed logins (organisation_id IS NULL AND
 *                                      success = false) of core.login_history after the login_failed cursor and not newer
 *                                      than the horizon, oldest first, batch clamped 1..500. Columns: id, email, provider,
 *                                      created_at (the Worker masks the address before anything leaves the process).
 *   core.audit_ship_cursor_guard       SECURITY INVOKER trigger function of the guard (no EXECUTE grant: a trigger needs none).
 * The `core.audit_log` rows are NOT read by any definer here: audit_log is a crewflow-owned FORCE table (Phase 0b R4), so the
 * Worker reads them per organisation under that organisation's tenant context (`core.worker_list_organisations` +
 * runScopedForOrg), exactly like the live consumer.
 *
 * Phase 0b rules every rab_secure_owner body here follows (secure-owner-invariants.ts): `SET search_path = pg_catalog,
 * pg_temp`; every object schema-qualified; no crewflow-owned core table named in a body (R4 word scan); no dynamic SQL;
 * only pg_catalog functions called.
 *
 * The lag (owner-visible trade-off, THREAT-MODEL "Durable off-host audit shipping"): `created_at` is the inserting
 * transaction's start time, so a row can commit after a later-stamped row. The cursor therefore never moves closer than
 * `lag_seconds` (600 s) to now(): a row whose transaction stayed open longer than that and committed after the cursor
 * passed its timestamp is not re-shipped by the sweep (the live copy still ships it). Runtime sessions are bounded by
 * statement_timeout 30 s per statement and idle_in_transaction_session_timeout 60 s. Only a superuser or rab_secure_owner
 * (the migration identity) can change the lag; the integration tests set it to 0 inside rolled-back transactions.
 */

export const AUDIT_SHIP_CURSOR_MIGRATION = 'AuditShipCursor1786724400000';

/** The sinks a cursor exists for: the CREWFLOW_AUDIT_SINK modes that ship (security-audit-sink.ts; `none` ships nothing). */
export const AUDIT_SHIP_SINKS = ['stdout', 'file'] as const;
export type AuditShipSink = (typeof AUDIT_SHIP_SINKS)[number];

/** `audit_row`: committed core.audit_log rows whose action is in the security catalogue. `login_failed`: pre-auth failures. */
export const AUDIT_SHIP_STREAMS = ['audit_row', 'login_failed'] as const;
export type AuditShipStream = (typeof AUDIT_SHIP_STREAMS)[number];

/** Safety lag (seconds) of every seeded cursor (see the header). CHECK 0..3600. */
export const AUDIT_SHIP_DEFAULT_LAG_SECONDS = 600;
export const AUDIT_SHIP_MAX_LAG_SECONDS = 3600;
/** Server-side clamp of core.audit_ship_login_failures(p_limit). */
export const AUDIT_SHIP_LOGIN_FAILURES_MAX = 500;
/** The seeded cursor id: the smallest uuid, so the first sweep starts exactly at the seeded time. */
export const AUDIT_SHIP_ZERO_ID = '00000000-0000-0000-0000-000000000000';

export const LOCK_SIGNATURE = 'core.audit_ship_cursor_lock(text, text)';
export const ADVANCE_SIGNATURE = 'core.audit_ship_cursor_advance(text, text, timestamp with time zone, uuid)';
export const LOGIN_FAILURES_SIGNATURE = 'core.audit_ship_login_failures(text, integer)';
export const GUARD_SIGNATURE = 'core.audit_ship_cursor_guard()';
/** The three functions the runtime role may call (EXECUTE crewflow_app; crewflow_worker inherits it). */
export const AUDIT_SHIP_CALLABLE_SIGNATURES = [LOCK_SIGNATURE, ADVANCE_SIGNATURE, LOGIN_FAILURES_SIGNATURE] as const;
export const AUDIT_SHIP_FUNCTION_NAMES = ['audit_ship_cursor_advance', 'audit_ship_cursor_guard', 'audit_ship_cursor_lock', 'audit_ship_login_failures'] as const;

const Q = (s: string) => `'${s}'`;
const OWNER_ONLY = `(CURRENT_USER = 'rab_secure_owner'::name)`;

export const AUDIT_SHIP_CURSOR_TABLE_SQL = `CREATE TABLE core.audit_ship_cursor (
  sink text NOT NULL,
  stream text NOT NULL,
  shipped_through_at timestamptz NOT NULL,
  shipped_through_id uuid NOT NULL,
  lag_seconds integer NOT NULL DEFAULT ${AUDIT_SHIP_DEFAULT_LAG_SECONDS},
  advanced_at timestamptz NOT NULL DEFAULT pg_catalog.now(),
  CONSTRAINT audit_ship_cursor_pkey PRIMARY KEY (sink, stream),
  CONSTRAINT audit_ship_cursor_sink_check CHECK (sink IN (${AUDIT_SHIP_SINKS.map(Q).join(', ')})),
  CONSTRAINT audit_ship_cursor_stream_check CHECK (stream IN (${AUDIT_SHIP_STREAMS.map(Q).join(', ')})),
  CONSTRAINT audit_ship_cursor_lag_check CHECK (lag_seconds BETWEEN 0 AND ${AUDIT_SHIP_MAX_LAG_SECONDS})
)`;

/**
 * The seed: one cursor per (sink, stream), starting NOW (no backfill: rows committed before the migration had only the live
 * copy, and a first sweep over the whole history would flood the sink). Runs as the creator, before RLS and the guard exist.
 */
export const AUDIT_SHIP_CURSOR_SEED_SQL = `INSERT INTO core.audit_ship_cursor (sink, stream, shipped_through_at, shipped_through_id)
SELECT s.sink, t.stream, pg_catalog.now(), '${AUDIT_SHIP_ZERO_ID}'::uuid
  FROM (VALUES ${AUDIT_SHIP_SINKS.map((s) => `(${Q(s)})`).join(', ')}) AS s(sink)
 CROSS JOIN (VALUES ${AUDIT_SHIP_STREAMS.map((s) => `(${Q(s)})`).join(', ')}) AS t(stream)`;

export const GUARD_FUNCTION_SQL = `CREATE FUNCTION core.audit_ship_cursor_guard()
RETURNS trigger
LANGUAGE plpgsql VOLATILE SECURITY INVOKER
SET search_path = pg_catalog, pg_temp
AS $fn$
BEGIN
  IF TG_OP = 'UPDATE' AND CURRENT_USER = 'rab_secure_owner'::name THEN
    IF NEW.sink IS DISTINCT FROM OLD.sink OR NEW.stream IS DISTINCT FROM OLD.stream
       OR NEW.lag_seconds IS DISTINCT FROM OLD.lag_seconds
       OR (NEW.shipped_through_at, NEW.shipped_through_id) < (OLD.shipped_through_at, OLD.shipped_through_id) THEN
      RAISE EXCEPTION 'audit ship cursor: % may only move a cursor forward', TG_OP USING ERRCODE = '42501';
    END IF;
    RETURN NEW;
  END IF;
  IF EXISTS (SELECT 1 FROM pg_catalog.pg_roles r WHERE r.rolname = CURRENT_USER AND r.rolsuper) THEN
    IF TG_OP = 'DELETE' THEN
      RETURN OLD;
    END IF;
    RETURN NEW;
  END IF;
  RAISE EXCEPTION 'audit ship cursor: % refused; only its SECURITY DEFINER functions move a cursor', TG_OP USING ERRCODE = '42501';
END
$fn$`;

export const LOCK_FUNCTION_SQL = `CREATE FUNCTION core.audit_ship_cursor_lock(p_sink text, p_stream text)
RETURNS TABLE (shipped_through_at timestamptz, shipped_through_id uuid, horizon timestamptz)
LANGUAGE sql VOLATILE SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $fn$
  SELECT c.shipped_through_at, c.shipped_through_id, pg_catalog.now() - pg_catalog.make_interval(secs => c.lag_seconds)
    FROM core.audit_ship_cursor c
   WHERE c.sink = p_sink AND c.stream = p_stream
     FOR UPDATE SKIP LOCKED
$fn$`;

export const ADVANCE_FUNCTION_SQL = `CREATE FUNCTION core.audit_ship_cursor_advance(p_sink text, p_stream text, p_through_at timestamptz, p_through_id uuid)
RETURNS boolean
LANGUAGE plpgsql VOLATILE SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $fn$
BEGIN
  IF p_sink IS NULL OR p_stream IS NULL OR p_through_at IS NULL OR p_through_id IS NULL THEN
    RAISE EXCEPTION 'audit ship cursor advance: every argument is required' USING ERRCODE = '22004';
  END IF;
  UPDATE core.audit_ship_cursor c
     SET shipped_through_at = p_through_at, shipped_through_id = p_through_id, advanced_at = pg_catalog.clock_timestamp()
   WHERE c.sink = p_sink AND c.stream = p_stream
     AND (p_through_at, p_through_id) > (c.shipped_through_at, c.shipped_through_id)
     AND p_through_at <= pg_catalog.now() - pg_catalog.make_interval(secs => c.lag_seconds);
  RETURN FOUND;
END
$fn$`;

export const LOGIN_FAILURES_FUNCTION_SQL = `CREATE FUNCTION core.audit_ship_login_failures(p_sink text, p_limit integer)
RETURNS TABLE (id uuid, email text, provider text, created_at timestamptz)
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $fn$
  SELECT h.id, h.email, h.provider, h.created_at
    FROM core.audit_ship_cursor c
    JOIN core.login_history h
      ON (h.created_at, h.id) > (c.shipped_through_at, c.shipped_through_id)
     AND h.created_at <= pg_catalog.now() - pg_catalog.make_interval(secs => c.lag_seconds)
   WHERE c.sink = p_sink AND c.stream = 'login_failed'
     AND h.organisation_id IS NULL AND h.success = false
   ORDER BY h.created_at, h.id
   LIMIT pg_catalog.int4larger(pg_catalog.int4smaller(COALESCE(p_limit, 100), ${AUDIT_SHIP_LOGIN_FAILURES_MAX}), 1)
$fn$`;

/** Every statement of up(), in order (one transaction, the migration's). */
export const AUDIT_SHIP_CURSOR_UP_SQL: readonly string[] = [
  AUDIT_SHIP_CURSOR_TABLE_SQL,
  AUDIT_SHIP_CURSOR_SEED_SQL,
  'ALTER TABLE core.audit_ship_cursor OWNER TO rab_secure_owner',
  'REVOKE ALL ON TABLE core.audit_ship_cursor FROM PUBLIC, crewflow, crewflow_app, crewflow_worker',
  'ALTER TABLE core.audit_ship_cursor ENABLE ROW LEVEL SECURITY',
  'ALTER TABLE core.audit_ship_cursor FORCE ROW LEVEL SECURITY',
  `CREATE POLICY audit_ship_cursor_definer ON core.audit_ship_cursor AS PERMISSIVE FOR ALL TO rab_secure_owner USING ${OWNER_ONLY} WITH CHECK ${OWNER_ONLY}`,
  'CREATE POLICY audit_ship_cursor_runtime_deny ON core.audit_ship_cursor AS RESTRICTIVE FOR ALL TO crewflow, crewflow_app, crewflow_worker USING (false) WITH CHECK (false)',
  GUARD_FUNCTION_SQL,
  `REVOKE ALL ON FUNCTION ${GUARD_SIGNATURE} FROM PUBLIC`,
  `ALTER FUNCTION ${GUARD_SIGNATURE} OWNER TO rab_secure_owner`,
  `REVOKE ALL ON FUNCTION ${GUARD_SIGNATURE} FROM crewflow, crewflow_app, crewflow_worker`,
  `CREATE TRIGGER audit_ship_cursor_guard_row BEFORE INSERT OR UPDATE OR DELETE ON core.audit_ship_cursor FOR EACH ROW EXECUTE FUNCTION ${GUARD_SIGNATURE}`,
  `CREATE TRIGGER audit_ship_cursor_guard_truncate BEFORE TRUNCATE ON core.audit_ship_cursor FOR EACH STATEMENT EXECUTE FUNCTION ${GUARD_SIGNATURE}`,
  LOCK_FUNCTION_SQL,
  ADVANCE_FUNCTION_SQL,
  LOGIN_FAILURES_FUNCTION_SQL,
  ...AUDIT_SHIP_CALLABLE_SIGNATURES.map((f) => `REVOKE ALL ON FUNCTION ${f} FROM PUBLIC`),
  ...AUDIT_SHIP_CALLABLE_SIGNATURES.map((f) => `ALTER FUNCTION ${f} OWNER TO rab_secure_owner`),
  ...AUDIT_SHIP_CALLABLE_SIGNATURES.map((f) => `REVOKE ALL ON FUNCTION ${f} FROM crewflow, crewflow_app, crewflow_worker`),
  ...AUDIT_SHIP_CALLABLE_SIGNATURES.map((f) => `GRANT EXECUTE ON FUNCTION ${f} TO crewflow_app`),
];

/** down(): the functions, then the table (its triggers go with it). The cursor is derived state: the live copy is unchanged. */
export const AUDIT_SHIP_CURSOR_DOWN_SQL: readonly string[] = [
  `DROP FUNCTION ${LOGIN_FAILURES_SIGNATURE}`,
  `DROP FUNCTION ${ADVANCE_SIGNATURE}`,
  `DROP FUNCTION ${LOCK_SIGNATURE}`,
  'DROP TABLE core.audit_ship_cursor',
  `DROP FUNCTION ${GUARD_SIGNATURE}`,
];

/** Post-condition of up() (one row; compared exactly with AUDIT_SHIP_CURSOR_EXPECTED_STATE). Catalog only. */
export const AUDIT_SHIP_CURSOR_STATE_SQL = `
WITH f AS (
  SELECT p.oid, p.proname FROM pg_catalog.pg_proc p
   WHERE p.pronamespace = 'core'::regnamespace AND p.proname IN (${AUDIT_SHIP_FUNCTION_NAMES.map(Q).join(', ')})
)
SELECT
  (SELECT pg_catalog.pg_get_userbyid(c.relowner) || ':' || c.relrowsecurity::text || ':' || c.relforcerowsecurity::text
     FROM pg_catalog.pg_class c WHERE c.oid = 'core.audit_ship_cursor'::regclass) AS "table",
  (SELECT COALESCE(pg_catalog.string_agg(x.v, ',' ORDER BY x.v), '') FROM (
     SELECT CASE WHEN a.grantee = 0 THEN 'PUBLIC' ELSE pg_catalog.pg_get_userbyid(a.grantee)::text END || ':' || a.privilege_type AS v
       FROM pg_catalog.pg_class c CROSS JOIN LATERAL pg_catalog.aclexplode(c.relacl) a
      WHERE c.oid = 'core.audit_ship_cursor'::regclass AND a.grantee <> c.relowner) x) AS table_acl_non_owner,
  (SELECT pg_catalog.string_agg(x.v, ',' ORDER BY x.v) FROM (
     SELECT pol.polname || ':' || pol.polcmd::text || ':' || pol.polpermissive::text || ':'
            || (SELECT pg_catalog.string_agg(CASE WHEN r = 0 THEN 'public' ELSE pg_catalog.pg_get_userbyid(r)::text END, '+' ORDER BY CASE WHEN r = 0 THEN 'public' ELSE pg_catalog.pg_get_userbyid(r)::text END)
                  FROM pg_catalog.unnest(pol.polroles) r) AS v
       FROM pg_catalog.pg_policy pol WHERE pol.polrelid = 'core.audit_ship_cursor'::regclass) x) AS policies,
  (SELECT pg_catalog.string_agg(x.v, ',' ORDER BY x.v) FROM (
     SELECT g.tgname || ':' || g.tgtype::text || ':' || g.tgenabled::text || ':' || g.tgfoid::regprocedure::text AS v
       FROM pg_catalog.pg_trigger g WHERE g.tgrelid = 'core.audit_ship_cursor'::regclass AND NOT g.tgisinternal) x) AS triggers,
  (SELECT pg_catalog.string_agg(x.v, ',' ORDER BY x.v) FROM (
     SELECT pg_catalog.format('%s:%s:%s:%s', f.proname, pg_catalog.pg_get_userbyid(p.proowner), p.prosecdef::text,
                              COALESCE(pg_catalog.array_to_string(p.proconfig, ';'), '')) AS v
       FROM f JOIN pg_catalog.pg_proc p ON p.oid = f.oid) x) AS functions,
  (SELECT COALESCE(pg_catalog.string_agg(x.v, ',' ORDER BY x.v), '') FROM (
     SELECT f.proname || ':' || CASE WHEN a.grantee = 0 THEN 'PUBLIC' ELSE pg_catalog.pg_get_userbyid(a.grantee)::text END AS v
       FROM f JOIN pg_catalog.pg_proc p ON p.oid = f.oid CROSS JOIN LATERAL pg_catalog.aclexplode(p.proacl) a
      WHERE a.privilege_type = 'EXECUTE') x) AS function_acl`;

const CALLABLE_NAMES = ['audit_ship_cursor_advance', 'audit_ship_cursor_lock', 'audit_ship_login_failures'];
const SEARCH_PATH = 'search_path=pg_catalog, pg_temp';

export const AUDIT_SHIP_CURSOR_EXPECTED_STATE = {
  table: 'rab_secure_owner:true:true',
  table_acl_non_owner: '',
  policies: ['audit_ship_cursor_definer:*:true:rab_secure_owner', 'audit_ship_cursor_runtime_deny:*:false:crewflow+crewflow_app+crewflow_worker'].join(','),
  // tgtype: ROW 1 + BEFORE 2 + INSERT 4 + DELETE 8 + UPDATE 16 = 31; BEFORE 2 + TRUNCATE 32 = 34 (statement level).
  triggers: ['audit_ship_cursor_guard_row:31:O:core.audit_ship_cursor_guard()', 'audit_ship_cursor_guard_truncate:34:O:core.audit_ship_cursor_guard()'].join(','),
  functions: [
    `audit_ship_cursor_advance:rab_secure_owner:true:${SEARCH_PATH}`,
    `audit_ship_cursor_guard:rab_secure_owner:false:${SEARCH_PATH}`,
    `audit_ship_cursor_lock:rab_secure_owner:true:${SEARCH_PATH}`,
    `audit_ship_login_failures:rab_secure_owner:true:${SEARCH_PATH}`,
  ].join(','),
  function_acl: [...CALLABLE_NAMES.flatMap((n) => [`${n}:crewflow_app`, `${n}:rab_secure_owner`]), 'audit_ship_cursor_guard:rab_secure_owner'].sort().join(','),
} as const;

const RUNTIME_ROLES = ['crewflow', 'crewflow_app', 'crewflow_worker'] as const;
const TABLE_PRIVILEGES = ['SELECT', 'INSERT', 'UPDATE', 'DELETE', 'TRUNCATE', 'REFERENCES', 'TRIGGER'] as const;

/**
 * The grant-parity check (effective privileges, inheritance included): what each runtime role may do with the cursor
 * table and the four functions. Run by the migration's post-condition and by tools/check-rls-coverage.ts.
 */
export function auditShipPrivilegeChecksSql(): string {
  const rows: string[] = [];
  for (const role of RUNTIME_ROLES) {
    for (const p of TABLE_PRIVILEGES) {
      rows.push(`SELECT '${role}|table|${p}|' || pg_catalog.has_table_privilege('${role}', 'core.audit_ship_cursor', '${p}') AS line`);
    }
    for (const f of [GUARD_SIGNATURE, ...AUDIT_SHIP_CALLABLE_SIGNATURES]) {
      rows.push(`SELECT '${role}|${f}|' || pg_catalog.has_function_privilege('${role}', '${f}', 'EXECUTE')`);
    }
  }
  return rows.join('\nUNION ALL\n');
}

/** Lines auditShipPrivilegeChecksSql() must return, exactly: no table privilege for anyone; EXECUTE through crewflow_app only. */
export function expectedAuditShipPrivilegeLines(): string[] {
  const out: string[] = [];
  for (const role of RUNTIME_ROLES) {
    for (const p of TABLE_PRIVILEGES) out.push(`${role}|table|${p}|false`);
    out.push(`${role}|${GUARD_SIGNATURE}|false`);
    for (const f of AUDIT_SHIP_CALLABLE_SIGNATURES) out.push(`${role}|${f}|${role !== 'crewflow'}`);
  }
  return out.sort();
}

/** Every problem with the reviewed state and the effective privileges; empty = exactly as reviewed. */
export async function auditShipCursorProblems(query: (sql: string) => Promise<Array<Record<string, unknown>>>): Promise<string[]> {
  const [present] = await query(`SELECT pg_catalog.to_regclass('core.audit_ship_cursor') IS NOT NULL AS present`);
  if (present?.present !== true) return ['core.audit_ship_cursor does not exist (AuditShipCursor1786724400000 not applied)'];
  const [state] = await query(AUDIT_SHIP_CURSOR_STATE_SQL);
  const problems = Object.entries(AUDIT_SHIP_CURSOR_EXPECTED_STATE)
    .filter(([key, expected]) => state?.[key] !== expected)
    .map(([key, expected]) => `core.audit_ship_cursor ${key}: expected ${JSON.stringify(expected)}, found ${JSON.stringify(state?.[key])}`);
  const lines = (await query(auditShipPrivilegeChecksSql())).map((r) => String(r.line)).sort();
  const expected = expectedAuditShipPrivilegeLines();
  const extra = lines.filter((l) => !expected.includes(l));
  const missing = expected.filter((l) => !lines.includes(l));
  if (extra.length || missing.length) problems.push(`core.audit_ship_cursor effective privileges drifted: unexpected [${extra.join('; ')}] missing [${missing.join('; ')}]`);
  return problems;
}
