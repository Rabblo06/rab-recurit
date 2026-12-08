import { payslipOwnPayAlterSql } from '../../../../../database/typeorm/workspace-schema/payslip-own-pay-rls-sql';
import type { WorkspaceUpgradeCommand } from '../workspace-upgrade-command';

/**
 * payroll_run state machine in the database (architecture §1.1 / §5.7: five layers; planned for 0.7.0 by the #337 review:
 * "the payroll_run transition guard moves to the 0.7.0 follow-up"). NEW SQL, pasted in the SQL review with its head SHA.
 *
 * THE statements, in one place, for every copy of `payroll_run`:
 *   - `core.payroll_run` (HWS off: production today): migration PayrollRunTransitionGuard1786723500000;
 *   - every `workspace_<hex>.payroll_run` (HWS on): the 0.7.0 workspace command at the end of this file (structure level 27,
 *     review C-1), folded into core.provision_workspace by WorkspacePayrollRunTransitionGuard1786723510000.
 *
 * The gap: the service moves a run prepared → finalised only (PayrollRunService.finalise, now via
 * assertTransition(PAYROLL_RUN_TRANSITIONS)), but the database accepted any status the CHECK allows. A payroll manager session
 * (RLS payroll_run_update; column grant on status/finalised_at/finalised_by; the owner-login parity guard allows exactly those
 * columns) could UPDATE a finalised run back to `prepared` (clearing finalised_at/by to satisfy payroll_run_finalised_check),
 * after which payroll_run_line_insert admits new lines into a run whose payslips already exist, or restamp who finalised it.
 *
 * What it does: one BEFORE UPDATE row trigger calling core.payroll_run_transition_guard() (SECURITY INVOKER, owner crewflow,
 * no EXECUTE for PUBLIC or crewflow_app: a trigger function needs none at fire time). The function names no schema, so the
 * same function serves core and every workspace copy. For EVERY writer (the runtime login, definers, crewflow, superusers;
 * an owner-run repair must DISABLE the trigger explicitly):
 *   - a status change is allowed only along PAYROLL_RUN_TRANSITIONS: prepared → finalised. Anything else (finalised →
 *     prepared, an unknown state) is refused with 23514;
 *   - maker-checker (owner decision 5, no override; lead decision 104 a, release gate): on that move the finaliser must not
 *     be the run's creator, `NEW.finalised_by <> OLD.prepared_by`, and neither may be NULL (fail closed), else 42501. The
 *     service refuses the same case first (PayrollRunService.finalise, 403) and also counts anyone whose prepare added
 *     lines (audit rows); the database checks the creator column only. PayrollRunService.finalise is the only writer that
 *     finalises a run (no worker or auto-finalise path), so no legitimate path finalises its own run;
 *   - a finalised run is terminal: its finalisation stamp (finalised_at, finalised_by) can no longer change (23514).
 * INSERT is not guarded here: payroll_run_insert's WITH CHECK already requires status = 'prepared' for the runtime, and the
 * HWS cutover copy must insert historical finalised runs into workspace copies.
 * Idempotent: the trigger is created only when missing; CREATE OR REPLACE keeps the function's owner and ACL.
 */
export const PAYROLL_RUN_GUARD_FUNCTION = 'core.payroll_run_transition_guard()';
export const PAYROLL_RUN_GUARD_TRIGGER = 'payroll_run_transition_guard';
/** tgtype = ROW (1) + BEFORE (2) + UPDATE (16). */
export const PAYROLL_RUN_GUARD_TGTYPE = 19;

/** The function body exactly as stored in pg_proc.prosrc (the semantic golden hashes it). */
export const PAYROLL_RUN_GUARD_BODY = `
BEGIN
  -- PAYROLL_RUN_TRANSITIONS (@rab/shared): prepared -> finalised; finalised is terminal. Anything else is refused.
  IF NEW.status IS DISTINCT FROM OLD.status THEN
    IF NOT (OLD.status = 'prepared' AND NEW.status = 'finalised') THEN
      RAISE EXCEPTION 'payroll_run status % -> % is not allowed', OLD.status, NEW.status USING ERRCODE = '23514';
    END IF;
    -- Owner decision 5 (maker-checker, no override): whoever prepared the run never finalises it. A missing preparer or
    -- finaliser is refused too (fail closed).
    IF OLD.prepared_by IS NULL OR NEW.finalised_by IS NULL OR NEW.finalised_by = OLD.prepared_by THEN
      RAISE EXCEPTION 'permission denied: whoever prepared a payroll_run cannot finalise it' USING ERRCODE = '42501';
    END IF;
  ELSIF OLD.status = 'finalised'
        AND (NEW.finalised_at IS DISTINCT FROM OLD.finalised_at OR NEW.finalised_by IS DISTINCT FROM OLD.finalised_by) THEN
    RAISE EXCEPTION 'a finalised payroll_run is locked: its finalisation cannot change' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END
`;

// sql-injection-reviewed: the only interpolation is PAYROLL_RUN_GUARD_BODY, a frozen constant of this file (no request or row data).
export const PAYROLL_RUN_GUARD_FUNCTION_SQL = `CREATE OR REPLACE FUNCTION core.payroll_run_transition_guard() RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, pg_temp
AS $fn$${PAYROLL_RUN_GUARD_BODY}$fn$`;

/** Owner and ACL of the function (stated explicitly; CREATE OR REPLACE would keep them on a re-run). */
export const PAYROLL_RUN_GUARD_FUNCTION_ACL_SQL = [
  `ALTER FUNCTION core.payroll_run_transition_guard() OWNER TO crewflow`,
  `REVOKE ALL ON FUNCTION core.payroll_run_transition_guard() FROM PUBLIC`,
] as const;

function checkedSchema(schema: string): string {
  if (schema !== 'core' && !/^workspace_[0-9a-f]{32}$/.test(schema)) throw new Error('Invalid workspace schema');
  return schema;
}

/** The guard trigger for one schema ('core' or a validated workspace schema), created only when missing. */
export function payrollRunTransitionGuardSql(schema: string): string {
  const s = checkedSchema(schema);
  const t = `"${s}".payroll_run`;
  // sql-injection-reviewed: t is built from the validated schema above ('core' or workspace_<32 hex>); the trigger and function names are constants of this file.
  return `DO $payroll_run_guard$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_trigger t WHERE t.tgrelid = '${t}'::pg_catalog.regclass AND t.tgname = '${PAYROLL_RUN_GUARD_TRIGGER}') THEN
    CREATE TRIGGER ${PAYROLL_RUN_GUARD_TRIGGER} BEFORE UPDATE ON ${t} FOR EACH ROW EXECUTE FUNCTION ${PAYROLL_RUN_GUARD_FUNCTION};
  END IF;
END
$payroll_run_guard$`;
}

/** down() only: the trigger dropped (the state before). */
export function payrollRunTransitionGuardDownSql(schema: string): string {
  const s = checkedSchema(schema);
  // sql-injection-reviewed: the schema is validated above; the trigger name is a constant of this file.
  return `DROP TRIGGER IF EXISTS ${PAYROLL_RUN_GUARD_TRIGGER} ON "${s}".payroll_run`;
}

// ---------------------------------------------------------------------------------------------------------------------
// Release 0.7.0, workspace structure level 27 (review C-1, release gate: the core guard alone leaves every HWS-on copy of
// payroll_run unguarded). NEW SQL, owner SQL review FIRST. The core copy got the function and its trigger
// (PayrollRunTransitionGuard1786723500000). This command applies to every existing READY workspace schema exactly the trigger
// statement the core copy got (payrollRunTransitionGuardSql, created only when missing), calling the SAME core function (it
// names no schema).
// Release gate (the 0.7.0 release-gate audit of main's newer core-only controls; owner decision 51): the SAME level also gives
// every workspace copy the own-pay refusal the core copies got from PayslipOwnPayRls1786723000000 — payslipOwnPayAlterSql(schema,
// true): ALTER POLICY payslip_update / payslip_document_insert WITH CHECK only (USING untouched), each the reviewed expression
// plus ONE "not the caller's own payslip" conjunct (payslip-own-pay-rls-sql.ts). Without it, once the cutover is active (the
// core copies fenced read-only), a manager who is also a staff member could write their own payslip in the workspace copy.
// ALTER POLICY re-sets the same expression on a re-run (idempotent). Nothing is dropped (no mayDrop), no grant changes, no
// table / index / key / CHECK change and the policy count is unchanged, so core.verify_workspace_schema_v1 is unchanged.
// WorkspacePayrollRunTransitionGuard1786723510000 folds the same statements into core.provision_workspace so new workspaces
// are built at level 27.

export const PAYROLL_RUN_TRANSITION_GUARD_TIMESTAMP = 1786723510000;

/** The level-27 statements for one workspace schema (a validated `workspace_<32 hex>` name; 'core' is refused here). */
export function workspacePayrollRunTransitionGuardSql(schema: string): string {
  if (!/^workspace_[0-9a-f]{32}$/.test(schema)) throw new Error('Invalid workspace schema');
  // The two ALTER POLICY statements without their trailing semicolons: every level's statements are joined with ';\n'.
  const ownPay = payslipOwnPayAlterSql(schema, true)
    .split(';\n')
    .map((statement) => statement.replace(/;\s*$/, ''));
  return [payrollRunTransitionGuardSql(schema), ...ownPay].join(';\n');
}

/**
 * Expected `core.workspace_schema_fingerprint_v2` of a level-27 workspace per PostgreSQL major. Measured, never derived
 * (ws-payroll-run-transition-guard.integration.spec.ts `[l27-fp]`; the fingerprints ci job prints `MISMATCH (measured …)`).
 * PLACEHOLDERS: level 27 now also carries the payslip own-pay predicates, so the values measured in run 47925237427 no longer
 * apply; re-measured by the fingerprints ci job before merge (review C-1c refuses placeholders on any non-disposable database).
 */
export const PAYROLL_RUN_TRANSITION_GUARD_FINGERPRINTS_V2: Readonly<Partial<Record<16 | 17 | 18, string>>> = Object.freeze({
  16: '0000000000000000000000000000000000000000000000000000000000000046',
  17: '0000000000000000000000000000000000000000000000000000000000000047',
  18: '0000000000000000000000000000000000000000000000000000000000000048',
});

export const PAYROLL_RUN_TRANSITION_GUARD_PROVISION_LITERAL = 'db:provision_workspace@WorkspacePayrollRunTransitionGuard1786723510000';

export const PAYROLL_RUN_TRANSITION_GUARD: WorkspaceUpgradeCommand = Object.freeze({
  kind: 'workspace',
  name: 'PayrollRunTransitionGuard',
  timestamp: PAYROLL_RUN_TRANSITION_GUARD_TIMESTAMP,
  sql: workspacePayrollRunTransitionGuardSql,
  structure: Object.freeze({
    level: 27,
    fingerprints: PAYROLL_RUN_TRANSITION_GUARD_FINGERPRINTS_V2,
    provisionFunctionLiteral: PAYROLL_RUN_TRANSITION_GUARD_PROVISION_LITERAL,
  }),
});
