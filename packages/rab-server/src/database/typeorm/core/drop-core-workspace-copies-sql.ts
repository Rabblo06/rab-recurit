/**
 * §84 C5 (owner decision 2026-12-12: "yes to all 5, like Twenty (no shared copies)"): the exact SQL of
 * DropCoreWorkspaceCopies1786724900000, shared by the migration and its specs.
 *
 * WHAT. Since C4 (only mode) every workspace-scoped staffing row lives in its workspace schema `workspace_<32 hex>`; the 23
 * old core copies below are no longer read or written by any code path. This migration drops them, with the 0.7.0 cutover
 * machinery that only ever read or fenced them (nine functions) and the old backfill checkpoint table. Delete, don't archive.
 *
 * SAFETY RULE (owner decision 2026-12-12, rule (b): the verified cutover, keeping refuse-if-rows): the drop refuses, with
 * exactly PRE_HWS_DATA_REFUSAL, when any of the 23 tables holds a row that a verified 0.7.0 cutover did not cover: any row
 * while the cutover was never released (no core.hws_cutover_activation row), a row of a workspace whose cutover state is not
 * 'verified' (user_note, which has no workspace column: of an organisation with any workspace not verified), and any row of
 * attendance_break / attendance_sync_receipt (created after the cutover, so never covered by it). An empty database (a fresh
 * install) drops; a database whose every workspace was cut over and verified drops, its copied rows with it. R4 stays: it
 * also refuses while core.worker_dispatch_pointer holds a statement pointer whose source is a core row.
 *
 * WHY NO FORCE BEFORE THE COUNT. The 23 tables are ENABLE + FORCE ROW LEVEL SECURITY with tenant predicates. Under FORCE a
 * session with no tenant bound sees zero rows even as the owner, so a plain count would read 0 and PASS on a database full
 * of data (fail-open). NO FORCE lets the owner (crewflow) see every row. It is transaction-local in effect: a refusal rolls
 * it back with everything else, and on success the tables are dropped.
 *
 * LOCK. ACCESS EXCLUSIVE on all 23 first, so no write can land between the checks and the DROP.
 * RESTRICT. Any dependency outside the 23 (a foreign key, view, policy, row type) makes PostgreSQL refuse instead of
 * cascading into it. Their own triggers, policies, indexes and grants go with them.
 * SELF-CHECK (U7). Nothing named in the lists remains, no function body or policy names a dropped table, the kept cutover
 * objects (state, activation, their truncate guard, the new-workspace trigger function) are present, and the secure-owner
 * invariants hold.
 * down(). Refuses unconditionally: the data is gone; restoring the pre-upgrade backup is the only way back.
 */

/** The 23 old core copies: the 21 cutover tables (0.7.0 HwsCutover copy list) + the two never copied (decision 44). Frozen. */
export const CORE_WORKSPACE_COPY_TABLES = Object.freeze([
  'staff_profile',
  'user_note',
  'venue',
  'venue_manager_staff',
  'job_role',
  'venue_role_rate',
  'manager_venue',
  'shift',
  'shift_request_staff',
  'shift_assignment',
  'job_offer',
  'replacement_request',
  'attendance',
  'attendance_correction',
  'shift_report',
  'shift_staff_review',
  'payroll_record',
  'payroll_run',
  'payroll_run_line',
  'payslip',
  'payslip_document',
  'attendance_break',
  'attendance_sync_receipt',
] as const);

/**
 * Owner's exact wording (H171, 2026-12-29; replaces the 2026-12-12 text, which pointed at a 0.7.0 cutover that fresh-install-only
 * (H140) no longer supports). The migration throws exactly this, with no prefix.
 */
export const PRE_HWS_DATA_REFUSAL = 'this database still holds pre-HWS data; upgrading from 0.6.0 or 0.7.0 is not supported: start from a fresh install';

/** crewflow-owned cutover functions that only read or fenced the copies (hws_cutover_started_any: owner Q5). */
export const DROPPED_CREWFLOW_FUNCTIONS = Object.freeze([
  'core.hws_cutover_core_fence()',
  'core.hws_cutover_verify_range(uuid, text, text, integer)',
  'core.hws_cutover_copy_batch(uuid, text, text, integer)',
  'core.hws_cutover_probe(uuid)',
  'core.hws_cutover_source_sql(text)',
  'core.hws_cutover_schema(uuid)',
  'core.hws_cutover_started_any()',
]);

/** rab_secure_owner-owned pointer definers of the cutover (only their owner or a superuser may drop them). */
export const DROPPED_SECURE_FUNCTIONS = Object.freeze([
  'core.hws_cutover_drop_new_statement_pointers(uuid, uuid[])',
  'core.hws_cutover_purge_core_statement_pointers(uuid)',
]);

/** Other dropped tables (owner Q5): the 0.6/0.7 backfill checkpoint. */
export const DROPPED_OTHER_TABLES = Object.freeze(['hws_backfill_checkpoint']);

const COPY_LIST_SQL = CORE_WORKSPACE_COPY_TABLES.map((t) => `core.${t}`).join(', ');

export const DROP_COPIES_LOCK_TIMEOUT_SQL = `SET LOCAL lock_timeout = '5s'`;

/** U1. */
// sql-injection-reviewed: COPY_LIST_SQL is the frozen CORE_WORKSPACE_COPY_TABLES (23 code literals above), each prefixed core.; no input reaches it
export const DROP_COPIES_LOCK_SQL = `LOCK TABLE ${COPY_LIST_SQL} IN ACCESS EXCLUSIVE MODE`;

/** U2 — before the count (see the header: under FORCE the count would read 0). */
export const DROP_COPIES_NO_FORCE_SQL: readonly string[] = Object.freeze(
  // sql-injection-reviewed: t is one entry of the frozen CORE_WORKSPACE_COPY_TABLES list (code literals); no input reaches it
  CORE_WORKSPACE_COPY_TABLES.map((t) => `ALTER TABLE core.${t} NO FORCE ROW LEVEL SECURITY`),
);

/** U3 — run as crewflow (the owner; NO FORCE now). One row per table that holds at least one row. */
// sql-injection-reviewed: the only interpolation is the UNION of the per-table selects below, built from the frozen CORE_WORKSPACE_COPY_TABLES
export const DROP_COPIES_NON_EMPTY_SQL = `SELECT x.tbl FROM (\n${CORE_WORKSPACE_COPY_TABLES.map(
  // sql-injection-reviewed: t is one entry of the frozen CORE_WORKSPACE_COPY_TABLES list, used as a text literal and a table name; no input
  (t) => `  SELECT '${t}'::text AS tbl, EXISTS (SELECT 1 FROM core.${t}) AS has_rows`,
).join('\n  UNION ALL\n')}\n) x WHERE x.has_rows ORDER BY 1`;

/**
 * Rule (b) (owner decision 2026-12-12): after a real 0.7.0 cutover the copies still hold the rows that were copied, so a
 * plain "any row refuses" would refuse every database that cut over. U3a-U3c refuse only rows a verified cutover did not
 * cover (see the header); U3 above says whether any row exists at all.
 */
/** U3a — as rab_secure_owner: organisations with any workspace whose cutover is not verified. */
export const DROP_COPIES_UNVERIFIED_ORGS_SQL = `SELECT DISTINCT w.organisation_id::text AS organisation_id
  FROM core.manager_workspace w
  LEFT JOIN core.hws_cutover_state s ON s.workspace_id = w.id AND s.state = 'verified'
 WHERE s.workspace_id IS NULL`;

const WORKSPACE_KEYED = CORE_WORKSPACE_COPY_TABLES.filter((t) => t !== 'user_note' && t !== 'attendance_break' && t !== 'attendance_sync_receipt');

/** U3b — as crewflow (NO FORCE now): per table, rows that would be lost ($1 = uuid[] of U3a). */
// sql-injection-reviewed: the only interpolation is the UNION built from WORKSPACE_KEYED (frozen list minus 3 literals); the org ids are bound as $1
export const DROP_COPIES_WOULD_BE_LOST_SQL = `WITH v AS (SELECT s.workspace_id, s.organisation_id FROM core.hws_cutover_state s WHERE s.state = 'verified')
SELECT x.tbl, x.n FROM (
${WORKSPACE_KEYED.map(
  // sql-injection-reviewed: t is one entry of WORKSPACE_KEYED (the frozen CORE_WORKSPACE_COPY_TABLES minus 3 literals), text and table name; no input
  (t) => `  SELECT '${t}'::text AS tbl, (SELECT pg_catalog.count(*) FROM core.${t} r
     WHERE NOT EXISTS (SELECT 1 FROM v WHERE v.workspace_id = r.workspace_id AND v.organisation_id = r.organisation_id))::bigint AS n`,
).join('\n  UNION ALL\n')}
  UNION ALL
  SELECT 'user_note', (SELECT pg_catalog.count(*) FROM core.user_note r
     WHERE NOT EXISTS (SELECT 1 FROM v WHERE v.organisation_id = r.organisation_id) OR r.organisation_id = ANY ($1::uuid[]))::bigint
  UNION ALL
  SELECT 'attendance_break', (SELECT pg_catalog.count(*) FROM core.attendance_break)::bigint
  UNION ALL
  SELECT 'attendance_sync_receipt', (SELECT pg_catalog.count(*) FROM core.attendance_sync_receipt)::bigint
) x WHERE x.n > 0 ORDER BY 1`;

/** U3c — the 0.7.0 cutover released (any role may read it). */
export const DROP_COPIES_ACTIVATED_SQL = `SELECT EXISTS (SELECT 1 FROM core.hws_cutover_activation) AS activated`;

/** U4 (R4) — run as rab_secure_owner (the pointer table's owner; its definer policy admits only that role). */
export const DROP_COPIES_CORE_STATEMENT_POINTERS_SQL = `SELECT pg_catalog.count(*)::int AS n
  FROM core.worker_dispatch_pointer p
 WHERE p.queue = 'statement' AND p.source_schema = 'core'`;

/** U5. */
// sql-injection-reviewed: COPY_LIST_SQL is the frozen CORE_WORKSPACE_COPY_TABLES (23 code literals above), each prefixed core.; no input reaches it
export const DROP_COPIES_DROP_TABLES_SQL = `DROP TABLE ${COPY_LIST_SQL} RESTRICT`;

/** U6 — crewflow part, then (as rab_secure_owner) the secure part, then the checkpoint table. */
export const DROP_COPIES_DROP_CREWFLOW_FUNCTIONS_SQL: readonly string[] = Object.freeze(
  // sql-injection-reviewed: f is one of the 7 frozen DROPPED_CREWFLOW_FUNCTIONS signatures (code literals above); no input reaches it
  DROPPED_CREWFLOW_FUNCTIONS.map((f) => `DROP FUNCTION ${f} RESTRICT`),
);
export const DROP_COPIES_DROP_SECURE_FUNCTIONS_SQL: readonly string[] = Object.freeze(
  // sql-injection-reviewed: f is one of the 2 frozen DROPPED_SECURE_FUNCTIONS signatures (code literals above); no input reaches it
  DROPPED_SECURE_FUNCTIONS.map((f) => `DROP FUNCTION ${f} RESTRICT`),
);
export const DROP_COPIES_DROP_CHECKPOINT_SQL = `DROP TABLE core.hws_backfill_checkpoint RESTRICT`;

const DROPPED_RELATIONS = [...CORE_WORKSPACE_COPY_TABLES, ...DROPPED_OTHER_TABLES];
const DROPPED_FUNCTION_NAMES = [...DROPPED_CREWFLOW_FUNCTIONS, ...DROPPED_SECURE_FUNCTIONS].map((f) => f.slice('core.'.length, f.indexOf('(')));
const NAMES_COPY_REGEX = `core\\.(${DROPPED_RELATIONS.join('|')})\\M`;
const textArray = (xs: readonly string[]) => `ARRAY[${xs.map((x) => `'${x}'`).join(', ')}]::text[]`;

/** U7 — the end state, read after the drops. */
// sql-injection-reviewed: textArray and NAMES_COPY_REGEX are built only from the frozen DROPPED_* lists and CORE_WORKSPACE_COPY_TABLES; no input
export const DROP_COPIES_END_STATE_SQL = `SELECT
  (SELECT pg_catalog.count(*) FROM pg_catalog.pg_class c
    WHERE c.relnamespace = 'core'::pg_catalog.regnamespace AND c.relname = ANY (${textArray(DROPPED_RELATIONS)}))::int AS tables_left,
  (SELECT pg_catalog.count(*) FROM pg_catalog.pg_proc p
    WHERE p.pronamespace = 'core'::pg_catalog.regnamespace AND p.proname = ANY (${textArray(DROPPED_FUNCTION_NAMES)}))::int AS functions_left,
  (SELECT pg_catalog.count(*) FROM pg_catalog.pg_proc p WHERE p.prosrc ~ '${NAMES_COPY_REGEX}')::int AS bodies_naming_copies,
  (SELECT pg_catalog.count(*) FROM pg_catalog.pg_policy p
    WHERE (coalesce(pg_catalog.pg_get_expr(p.polqual, p.polrelid), '') || ' ' || coalesce(pg_catalog.pg_get_expr(p.polwithcheck, p.polrelid), ''))
          ~ '${NAMES_COPY_REGEX}')::int AS policies_naming_copies,
  (pg_catalog.to_regclass('core.hws_cutover_state') IS NOT NULL
   AND pg_catalog.to_regclass('core.hws_cutover_activation') IS NOT NULL
   AND pg_catalog.to_regprocedure('core.hws_cutover_truncate_guard()') IS NOT NULL
   AND pg_catalog.to_regprocedure('core.hws_cutover_new_workspace_trg()') IS NOT NULL) AS kept_present`;

export interface DropCopiesEndState {
  tables_left: number;
  functions_left: number;
  bodies_naming_copies: number;
  policies_naming_copies: number;
  kept_present: boolean;
}

export function dropCopiesEndStateProblems(s: DropCopiesEndState | undefined): string[] {
  if (!s) return ['cannot read the end state'];
  const p: string[] = [];
  if (s.tables_left !== 0) p.push(`${s.tables_left} dropped relation name(s) still present in core`);
  if (s.functions_left !== 0) p.push(`${s.functions_left} dropped cutover function(s) still present`);
  if (s.bodies_naming_copies !== 0) p.push(`${s.bodies_naming_copies} function body(ies) still name a dropped core table`);
  if (s.policies_naming_copies !== 0) p.push(`${s.policies_naming_copies} policy(ies) still name a dropped core table`);
  if (s.kept_present !== true) p.push('a kept cutover object (state, activation, truncate guard, new-workspace trigger function) is missing');
  return p;
}

/**
 * Grant-parity triggers (OwnerLoginGrantParityGuards1786721420000, frozen GRANT_PARITY_TARGETS) that went with the dropped
 * tables: the payroll family (UPDATE, DELETE, TRUNCATE each), shift_staff_review (DELETE), hws_backfill_checkpoint (DELETE).
 */
export const GRANT_PARITY_TRIGGERS_DROPPED_WITH_COPIES = 17;
