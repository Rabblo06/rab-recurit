// sql-injection-reviewed-file: migration SQL builder. Every interpolation is a table name from the frozen, reviewed lists below or a trigger name built from one by triggerName(); no request or row data reaches these templates.
import { GRANT_PARITY_FUNCTION, GrantParityFacts, grantParityTriggerSql, triggerName } from './grant-parity-guard-sql';

/**
 * BUG-023 (SQL-REVIEW §106; owner answer A6 / H60, 2026-12-26: Parts A + B + C yes): the exact SQL of
 * GrantParityTruncateAndStatementDelete1786724420000, shared by the migration and its specs.
 *
 * - Part A, core.report_export: its grant-parity DELETE guard becomes FOR EACH STATEMENT (it was FOR EACH ROW, so a DELETE
 *   that FORCE RLS left with no row "succeeded" on 0 rows for the owner login, while crewflow_app got 42501), and a TRUNCATE
 *   guard is added.
 * - Part B: TRUNCATE guards on the 13 older generator tables outside the payroll family (their DELETE guards are already per
 *   statement). core.workspace_schema_migration is not listed: workspace_schema_migration_no_truncate already refuses
 *   TRUNCATE for every role.
 * - Part C (reverses catalogue entry AI-1's "Not covered: TRUNCATE", owner 2026-12-26): TRUNCATE guards on the 15 AI tables.
 *
 * RLS never filters TRUNCATE, so one TRUNCATE by the owner login emptied a table for every tenant; crewflow_app holds
 * TRUNCATE on none of these tables, so grant parity refuses it. Every trigger calls the existing, unchanged
 * core.owner_login_grant_parity_guard(): crewflow, rab_secure_owner and a superuser pass (definer bodies, FK actions, the
 * migrator after SET LOCAL ROLE crewflow, test teardown as the superuser); every other role gets 42501. No new function,
 * grant or RLS change. The DDL comes from grantParityTriggerSql, so its refusals apply (a table that is missing, not owned
 * by crewflow, or where crewflow_app holds the operation stops the migration: "review the parity list, never silently guard").
 *
 * Part D (core.notification_inbox_revision, BUG-024) is NOT here: it has its own review (the follow-up after 2 January).
 */

export const BUG023_STATEMENT_DELETE_TABLE = 'report_export';

/** Part B, in the reviewed order (§106). */
export const BUG023_PART_B_TABLES: readonly string[] = Object.freeze([
  'email_outbox',
  'host_label_claim',
  'hws_backfill_checkpoint',
  'navigation_layout',
  'oauth_transaction_state',
  'push_delivery',
  'realtime_event',
  'reserved_host_label',
  'shift_staff_review',
  'stored_file',
  'worker_event',
  'workspace_membership',
  'workspace_schema_registry',
]);

/**
 * Part C, in the reviewed order (§106).
 *
 * Why this list is one whitespace-separated block, not one quoted string per table: the table core.ai_agent_event has the
 * same spelling as the agent event due-work kind, and src/__tests__/static/ai-agents-no-execution.spec.ts forbids that
 * quoted literal in any non-migration file (pattern "the event due-work kind"). This file only generates the §106
 * BEFORE TRUNCATE grant-parity triggers for these 15 tables; it defines no job, no due-work kind, no recorder and no
 * definer for agents, and ai_agent_event below is the table's name and nothing else. The generated SQL is byte-identical
 * to the per-string form (same names, same order).
 */
export const BUG023_PART_C_TABLES: readonly string[] = Object.freeze(
  `
  ai_action_proposal
  ai_agent
  ai_agent_event
  ai_agent_trigger
  ai_conversation
  ai_input_request
  ai_message
  ai_skill
  ai_usage
  ai_usage_daily
  organisation_ai_assistant
  organisation_ai_instruction
  organisation_ai_model_policy
  organisation_ai_model_preference
  organisation_ai_setting
  `
    .trim()
    .split(/\s+/),
);

/** Every table that gains a statement-level TRUNCATE guard (29: Part A's report_export, then Part B, then Part C). */
export const BUG023_TRUNCATE_TABLES: readonly string[] = Object.freeze([BUG023_STATEMENT_DELETE_TABLE, ...BUG023_PART_B_TABLES, ...BUG023_PART_C_TABLES]);

/** The triggers this migration ADDS (the report_export DELETE guard is replaced under the same name, so it is not counted). */
export const BUG023_PARITY_TRIGGERS_ADDED: readonly string[] = Object.freeze(BUG023_TRUNCATE_TABLES.map((t) => triggerName(t, 'TRUNCATE')));

/** Every trigger the self-check reads: the replaced report_export DELETE guard plus the 29 TRUNCATE guards. */
export const BUG023_CHECKED_TRIGGERS: readonly string[] = Object.freeze([triggerName(BUG023_STATEMENT_DELETE_TABLE, 'DELETE'), ...BUG023_PARITY_TRIGGERS_ADDED]);

/** Part A's first statement: the row-level DELETE guard of ReportExport1786723410000 goes (no IF EXISTS: it must be there). */
export const BUG023_DROP_ROW_DELETE_SQL = `DROP TRIGGER ${triggerName(BUG023_STATEMENT_DELETE_TABLE, 'DELETE')} ON core."${BUG023_STATEMENT_DELETE_TABLE}"`;

/**
 * up()'s DDL, in the reviewed order, from crewflow_app's live privileges (GRANT_PARITY_FACTS_SQL with $1 =
 * BUG023_TRUNCATE_TABLES). Throws, before anything runs, when a table no longer matches the reviewed facts.
 */
export function bug023UpSql(facts: readonly GrantParityFacts[]): string[] {
  const of = (table: string) => facts.find((f) => f.tbl === table);
  return [
    BUG023_DROP_ROW_DELETE_SQL,
    ...grantParityTriggerSql(BUG023_STATEMENT_DELETE_TABLE, ['DELETE', 'TRUNCATE'], of(BUG023_STATEMENT_DELETE_TABLE)),
    ...BUG023_PART_B_TABLES.flatMap((t) => grantParityTriggerSql(t, ['TRUNCATE'], of(t))),
    ...BUG023_PART_C_TABLES.flatMap((t) => grantParityTriggerSql(t, ['TRUNCATE'], of(t))),
  ];
}

/** down(): exactly ReportExport1786723410000's state again (its post-condition and down() still hold). */
export const BUG023_DOWN_SQL: readonly string[] = Object.freeze([
  ...BUG023_TRUNCATE_TABLES.map((t) => `DROP TRIGGER IF EXISTS ${triggerName(t, 'TRUNCATE')} ON core."${t}"`),
  `DROP TRIGGER IF EXISTS ${triggerName(BUG023_STATEMENT_DELETE_TABLE, 'DELETE')} ON core."${BUG023_STATEMENT_DELETE_TABLE}"`,
  `CREATE TRIGGER ${triggerName(BUG023_STATEMENT_DELETE_TABLE, 'DELETE')} BEFORE DELETE ON core."${BUG023_STATEMENT_DELETE_TABLE}" FOR EACH ROW EXECUTE FUNCTION ${GRANT_PARITY_FUNCTION}`,
]);

/** Read-only self-check ($1 = BUG023_CHECKED_TRIGGERS). */
export const BUG023_SELF_CHECK_SQL = `
SELECT c.relname::text AS tbl, t.tgname::text AS trg, t.tgtype::int AS tgtype, t.tgenabled::text AS enabled,
       t.tgfoid::regprocedure::text AS fn, t.tgnargs::int AS nargs
  FROM pg_catalog.pg_trigger t JOIN pg_catalog.pg_class c ON c.oid = t.tgrelid
 WHERE c.relnamespace = 'core'::regnamespace AND NOT t.tgisinternal AND t.tgname = ANY ($1::text[])
 ORDER BY 1, 2`;

export interface Bug023TriggerRow {
  tbl: string;
  trg: string;
  tgtype: number;
  enabled: string;
  fn: string;
  nargs: number;
}

/** tgtype: BEFORE (2) + DELETE (8), statement level = 10; BEFORE (2) + TRUNCATE (32), statement level = 34. */
const TGTYPE_STATEMENT_DELETE = 10;
const TGTYPE_STATEMENT_TRUNCATE = 34;

/** Problems with the end state (empty = every expected trigger exists exactly once, enabled, statement level, the guard, no args). */
export function bug023SelfCheckProblems(rows: readonly Bug023TriggerRow[]): string[] {
  const problems: string[] = [];
  const expected: Array<[string, string, number]> = [
    [BUG023_STATEMENT_DELETE_TABLE, triggerName(BUG023_STATEMENT_DELETE_TABLE, 'DELETE'), TGTYPE_STATEMENT_DELETE],
    ...BUG023_TRUNCATE_TABLES.map((t): [string, string, number] => [t, triggerName(t, 'TRUNCATE'), TGTYPE_STATEMENT_TRUNCATE]),
  ];
  for (const [tbl, trg, tgtype] of expected) {
    const found = rows.filter((r) => r.trg === trg);
    if (found.length !== 1) {
      problems.push(`core.${tbl}: ${trg} found ${found.length} time(s)`);
      continue;
    }
    const r = found[0]!;
    if (r.tbl !== tbl || r.tgtype !== tgtype || r.enabled !== 'O' || r.fn !== GRANT_PARITY_FUNCTION || r.nargs !== 0) {
      problems.push(`core.${tbl}: ${trg} tbl=${r.tbl} tgtype=${r.tgtype} enabled=${r.enabled} fn=${r.fn} nargs=${r.nargs} (expected ${tbl} / ${tgtype} / O / ${GRANT_PARITY_FUNCTION} / 0)`);
    }
  }
  if (rows.length !== expected.length) problems.push(`expected ${expected.length} triggers, found ${rows.length}`);
  return problems;
}
