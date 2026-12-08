// sql-injection-reviewed-file: SQL definition / check module (database layer). Every interpolation is a code constant of this repository (policy expressions written out below); no request or row data reaches these templates.
/**
 * PayrollAdjustmentWorkerRead1786723210000, kept as data so the exact statements can be reviewed, scanned and unit-tested.
 * Approved under the owner's blanket SQL approval (coordinator ruling on #340, 2026-12-08; logged for the owner, independent
 * review follows).
 *
 * Why: the payroll run summary report (owner decision 29) is built by the Worker, bound to the export's organisation and
 * workspace as the worker actor (`rab.actor_type = 'worker'`, no user). `core.payroll_adjustment_select` (1786723100000)
 * had no worker branch, so the report read zero adjustment lines and its Corrections / Bonuses / Expenses / Total columns
 * (and the adjustment-only staff rows) disagreed with the run view it must equal.
 *
 * The change: `payroll_adjustment_select` USING gains ONE more alternative inside the existing OR: the worker predicate
 * `payroll_record_holiday_pay_select` already carries (1786723110000), ANDed with `status = 'approved'` (hardening approved
 * in the #340 review: the Worker reads adjustments only for the run summary, which counts approved lines only):
 *   TENANT AND (workspace non-venue manager OR own approved line OR (worker actor AND approved line))
 * still ANDed with the tenant predicate, so the worker sees only the bound organisation and workspace (no tenant bound =
 * zero rows). SELECT only: the INSERT and UPDATE policies, grants, triggers and every other object are untouched; the
 * policy keeps its name, PERMISSIVE, FOR SELECT, TO PUBLIC and no WITH CHECK.
 *
 * Residual (BC-01, as for holiday pay): `rab.actor_type` is a custom GUC the runtime role can set, so the worker branch
 * only holds while the application is the only code that sets it; what it would expose is the APPROVED lines (with their
 * reason text) of the bound organisation and workspace, never a draft, voided line or another workspace (THREAT-MODEL
 * "Payroll adjustments").
 */

/** The worker-actor predicate, written exactly as PostgreSQL deparses it (the same text as payroll_record_holiday_pay_select's). */
export const WORKER_ACTOR_PREDICATE = "(current_setting('rab.actor_type'::text, true) = 'worker'::text)";

/** The new OR alternative: the worker actor, approved lines only, written exactly as PostgreSQL deparses it. */
export const WORKER_APPROVED_ALTERNATIVE = `(${WORKER_ACTOR_PREDICATE} AND (status = 'approved'::text))`;

/**
 * core.payroll_adjustment's payroll_adjustment_select USING as created by PayrollAdjustmentSchema1786723100000, exactly as
 * PostgreSQL deparses it (pg_get_expr, whitespace collapsed). Checked on PostgreSQL 16; md5 5dcb679b4f681e8dcf371111f4da2b04
 * (the semantic golden's hash before this migration).
 */
export const PAYROLL_ADJUSTMENT_SELECT_USING_BEFORE =
  "((organisation_id = core.current_org()) AND (workspace_id = core.current_workspace()) AND ((EXISTS ( SELECT 1 FROM core.manager_profile mp WHERE ((mp.user_id = core.current_uid()) AND (mp.organisation_id = core.current_org()) AND (mp.workspace_id = core.current_workspace()) AND (mp.type <> 'venue'::text) AND (mp.archived_at IS NULL)))) OR ((staff_user_id = core.current_uid()) AND (status = 'approved'::text))))";

/**
 * The same USING after this migration: the old expression with WORKER_APPROVED_ALTERNATIVE as a third OR alternative,
 * exactly as PostgreSQL deparses it. Checked on PostgreSQL 16 and 18; md5 b19d46fba4156d794b8a4a3946fce4b9 (the semantic golden's new hash).
 */
export const PAYROLL_ADJUSTMENT_SELECT_USING_AFTER =
  "((organisation_id = core.current_org()) AND (workspace_id = core.current_workspace()) AND ((EXISTS ( SELECT 1 FROM core.manager_profile mp WHERE ((mp.user_id = core.current_uid()) AND (mp.organisation_id = core.current_org()) AND (mp.workspace_id = core.current_workspace()) AND (mp.type <> 'venue'::text) AND (mp.archived_at IS NULL)))) OR ((staff_user_id = core.current_uid()) AND (status = 'approved'::text)) OR ((current_setting('rab.actor_type'::text, true) = 'worker'::text) AND (status = 'approved'::text))))";

/** up(): restates the full predicate (the deparsed text re-parses to itself). */
export const PAYROLL_ADJUSTMENT_WORKER_READ_UP_SQL = `ALTER POLICY payroll_adjustment_select ON core.payroll_adjustment USING ${PAYROLL_ADJUSTMENT_SELECT_USING_AFTER}`;

/** down(): the exact pre-migration predicate back. */
export const PAYROLL_ADJUSTMENT_WORKER_READ_DOWN_SQL = `ALTER POLICY payroll_adjustment_select ON core.payroll_adjustment USING ${PAYROLL_ADJUSTMENT_SELECT_USING_BEFORE}`;

/**
 * The stored state of the policy and of the table's policy set: the deparsed USING (whitespace collapsed, as the semantic
 * posture hashes it), its WITH CHECK, PERMISSIVE, command, roles, and the table's policy names (exactly three).
 */
export const PAYROLL_ADJUSTMENT_SELECT_STATE_SQL = `SELECT pg_catalog.regexp_replace(pg_catalog.pg_get_expr(p.polqual, p.polrelid), '\\s+', ' ', 'g') AS using_expr,
       p.polwithcheck IS NULL AS no_check, p.polpermissive AS permissive, p.polcmd::text AS cmd,
       p.polroles = ARRAY[0]::pg_catalog.oid[] AS to_public,
       (SELECT pg_catalog.string_agg(q.polname::text || ':' || q.polcmd::text, ',' ORDER BY q.polname)
          FROM pg_catalog.pg_policy q WHERE q.polrelid = p.polrelid) AS policies
  FROM pg_catalog.pg_policy p
 WHERE p.polrelid = 'core.payroll_adjustment'::pg_catalog.regclass AND p.polname = 'payroll_adjustment_select'`;

export interface PayrollAdjustmentSelectState {
  using_expr: string | null;
  no_check: boolean;
  permissive: boolean;
  cmd: string;
  to_public: boolean;
  policies: string | null;
}

/** The table's policy set, before and after (this migration changes no policy's existence or command). */
export const PAYROLL_ADJUSTMENT_POLICY_SET = 'payroll_adjustment_insert:a,payroll_adjustment_select:r,payroll_adjustment_update:w';

/**
 * Problems with the stored policy against ONE expected USING (exact text). Anything else (a missing policy, a WITH CHECK,
 * RESTRICTIVE, another command or role, another policy set, or any other USING, including a partial edit) is refused.
 */
export function payrollAdjustmentSelectProblems(state: PayrollAdjustmentSelectState | undefined, expectedUsing: string): string[] {
  if (!state) return ['core.payroll_adjustment has no payroll_adjustment_select policy'];
  const problems: string[] = [];
  if (state.using_expr !== expectedUsing) problems.push(`payroll_adjustment_select USING is not the expected expression (stored: ${state.using_expr ?? 'none'})`);
  if (!state.no_check) problems.push('payroll_adjustment_select has a WITH CHECK');
  if (!state.permissive) problems.push('payroll_adjustment_select is not PERMISSIVE');
  if (state.cmd !== 'r') problems.push(`payroll_adjustment_select is not FOR SELECT (command ${state.cmd})`);
  if (!state.to_public) problems.push('payroll_adjustment_select is not TO PUBLIC');
  if (state.policies !== PAYROLL_ADJUSTMENT_POLICY_SET) problems.push(`core.payroll_adjustment policies are not exactly ${PAYROLL_ADJUSTMENT_POLICY_SET} (${state.policies ?? 'none'})`);
  return problems;
}

/** REVIEWED_MIGRATION_DRIFT for this migration: the one policy line, before and after (migration-security-check.ts). */
export const PAYROLL_ADJUSTMENT_WORKER_READ_REVIEWED_DRIFT: readonly string[] = Object.freeze([
  `- policy|payroll_adjustment|payroll_adjustment_select|r|permissive=true|roles=public|using=${PAYROLL_ADJUSTMENT_SELECT_USING_BEFORE}|check=`,
  `+ policy|payroll_adjustment|payroll_adjustment_select|r|permissive=true|roles=public|using=${PAYROLL_ADJUSTMENT_SELECT_USING_AFTER}|check=`,
]);
