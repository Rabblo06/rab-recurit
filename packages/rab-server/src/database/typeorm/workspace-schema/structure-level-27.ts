// sql-injection-reviewed-file: SQL definition module (database layer). Every interpolation is a code constant of this repository (the frozen template, the sentinel schema name, the trigger name); no request or row data reaches these templates.
import { composeServerPathTemplateLevel26 } from './structure-level-26';
import { SERVER_PATH_SENTINEL_SCHEMA } from './v1/server-path-template';
import {
  PAYROLL_RUN_GUARD_TRIGGER,
  workspacePayrollRunTransitionGuardSql,
} from '../../../engine/core-modules/upgrade/upgrade-commands/0-7/payroll-run-transition-guard';

/**
 * NEW SQL, owner SQL review FIRST (review C-1: the payroll_run transition guard on every workspace copy; release gate).
 * FROZEN with migration WorkspacePayrollRunTransitionGuard1786723510000 once approved. Structure level 27:
 *  - `core.provision_workspace(uuid)`: the guarded v3 body over template(20) + levels 21-26 (structure-level-26.ts) with the
 *    level-27 statement appended (the payroll_run guard trigger, calling the core function of
 *    PayrollRunTransitionGuard1786723500000) and the release-gate own-pay WITH CHECK of payslip_update / payslip_document_insert
 *    (owner decision 51, the core copies' PayslipOwnPayRls1786723000000), recording module_version 27 and checking the
 *    declared level-27 v2 fingerprint.
 *  - `core.verify_workspace_schema_v1(uuid)`: UNCHANGED (the level-26 body: it counts tables, indexes, policies, foreign keys
 *    and bound CHECKs; a trigger is none of these, and ALTER POLICY changes no count).
 */
export function composeServerPathTemplateLevel27(): string {
  return [composeServerPathTemplateLevel26(), workspacePayrollRunTransitionGuardSql(SERVER_PATH_SENTINEL_SCHEMA)].join(';\n');
}

/** down() guard (same rule as levels 21-26): workspace schemas whose payroll_run carries the level-27 guard trigger. Catalog only. */
export const LEVEL_27_WORKSPACES_SQL = `SELECT pg_catalog.count(DISTINCT n.oid)::int AS n
  FROM pg_catalog.pg_trigger t
  JOIN pg_catalog.pg_class c ON c.oid = t.tgrelid
  JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
 WHERE n.nspname ~ '^workspace_[0-9a-f]{32}$' AND c.relname = 'payroll_run' AND NOT t.tgisinternal AND t.tgname = '${PAYROLL_RUN_GUARD_TRIGGER}'`;
