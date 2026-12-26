// sql-injection-reviewed-file: SQL definition / check module (database layer). Every interpolation is a code constant of this repository (trigger and function names); no request or row data reaches these templates.
import {
  PAYROLL_RUN_GUARD_BODY,
  PAYROLL_RUN_GUARD_TGTYPE,
  PAYROLL_RUN_GUARD_TRIGGER,
} from '../../../engine/core-modules/upgrade/upgrade-commands/0-7/payroll-run-transition-guard';

/**
 * Catalog checks of migration PayrollRunTransitionGuard1786723500000 (core.payroll_run). The statements themselves are
 * upgrade-commands/0-7/payroll-run-transition-guard.ts (one definition for core and, later, every workspace schema).
 */

/** The guard function's facts (owner, invoker, config, body, PUBLIC / crewflow_app EXECUTE). One row, or none when absent. */
export const PAYROLL_RUN_GUARD_FUNCTION_STATE_SQL = `SELECT pg_catalog.pg_get_userbyid(p.proowner)::text AS owner, p.prosecdef AS definer,
       pg_catalog.array_to_string(p.proconfig, ';') AS config, p.prosrc AS body,
       (p.proacl IS NULL OR EXISTS (SELECT 1 FROM pg_catalog.aclexplode(p.proacl) x WHERE x.grantee = 0 AND x.privilege_type = 'EXECUTE')) AS public_execute,
       pg_catalog.has_function_privilege('crewflow_app', p.oid, 'EXECUTE') AS app_execute
  FROM pg_catalog.pg_proc p
 WHERE p.oid = pg_catalog.to_regprocedure('core.payroll_run_transition_guard()')`;

/** The guard trigger on core.payroll_run (name, enabled flag, tgtype, function). */
export const CORE_PAYROLL_RUN_GUARD_STATE_SQL = `SELECT t.tgname::text AS name, t.tgenabled::text AS enabled, t.tgtype::int AS tgtype, t.tgfoid::pg_catalog.regprocedure::text AS fn
  FROM pg_catalog.pg_trigger t
 WHERE t.tgrelid = 'core.payroll_run'::pg_catalog.regclass AND NOT t.tgisinternal AND t.tgname = '${PAYROLL_RUN_GUARD_TRIGGER}'`;

export interface PayrollRunGuardFunctionRow {
  owner: string;
  definer: boolean;
  config: string | null;
  body: string;
  public_execute: boolean;
  app_execute: boolean;
}
export interface PayrollRunGuardTriggerRow {
  name: string;
  enabled: string;
  tgtype: number;
  fn: string;
}

/** Problems with the core state after up() (empty = as expected). Pure. */
export function payrollRunGuardProblems(fn: PayrollRunGuardFunctionRow | undefined, triggers: readonly PayrollRunGuardTriggerRow[]): string[] {
  const p: string[] = [];
  if (!fn) p.push('core.payroll_run_transition_guard() missing');
  else {
    if (fn.owner !== 'crewflow') p.push(`core.payroll_run_transition_guard(): owner ${fn.owner} (expected crewflow)`);
    if (fn.definer) p.push('core.payroll_run_transition_guard(): SECURITY DEFINER (expected INVOKER)');
    if (fn.config !== 'search_path=pg_catalog, pg_temp') p.push(`core.payroll_run_transition_guard(): config ${fn.config ?? 'none'} (expected search_path=pg_catalog, pg_temp)`);
    if (fn.body !== PAYROLL_RUN_GUARD_BODY) p.push('core.payroll_run_transition_guard(): body is not the reviewed body');
    if (fn.public_execute) p.push('core.payroll_run_transition_guard(): PUBLIC may EXECUTE');
    if (fn.app_execute) p.push('core.payroll_run_transition_guard(): crewflow_app may EXECUTE');
  }
  if (triggers.length !== 1) p.push(`core.payroll_run: ${triggers.length} ${PAYROLL_RUN_GUARD_TRIGGER} trigger(s), expected 1`);
  for (const t of triggers) {
    if (t.enabled !== 'O' || t.tgtype !== PAYROLL_RUN_GUARD_TGTYPE || t.fn !== 'core.payroll_run_transition_guard()') {
      p.push(`core.payroll_run: ${t.name} enabled=${t.enabled} tgtype=${t.tgtype} fn=${t.fn} (expected O / ${PAYROLL_RUN_GUARD_TGTYPE} / core.payroll_run_transition_guard())`);
    }
  }
  return p;
}
