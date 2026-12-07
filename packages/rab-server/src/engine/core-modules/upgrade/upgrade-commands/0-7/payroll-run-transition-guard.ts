/**
 * payroll_run state machine in the database (architecture §1.1 / §5.7: five layers; planned for 0.7.0 by the #337 review:
 * "the payroll_run transition guard moves to the 0.7.0 follow-up"). NEW SQL, pasted in the SQL review with its head SHA.
 *
 * THE statements, in one place, for every copy of `payroll_run`:
 *   - `core.payroll_run` (HWS off: production today): migration PayrollRunTransitionGuard1786723500000;
 *   - every `workspace_<hex>.payroll_run` (HWS on): a later 0.7.0 workspace structure level importing this file. No command
 *     object lives here yet (nothing registered), exactly like attendance-correction-insert-only.ts before #310.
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
