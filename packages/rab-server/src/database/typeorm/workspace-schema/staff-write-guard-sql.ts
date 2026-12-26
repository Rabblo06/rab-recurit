// sql-injection-reviewed-file: SQL definition / check module (database layer). Every interpolation is a code constant of this repository (function, trigger and table names); no request or row data reaches these templates.
import { createHash } from 'node:crypto';

import {
  STAFF_WRITE_GUARD_FUNCTION,
  STAFF_WRITE_GUARD_TABLES,
  STAFF_WRITE_GUARD_TGTYPE,
  STAFF_WRITE_GUARD_TRIGGER,
  staffWriteGuardBody,
} from '../../../engine/core-modules/upgrade/upgrade-commands/0-8/staff-write-guard';

/**
 * NEW SQL, owner SQL review FIRST (security finding ATT-REF-01). Catalog checks of migration StaffWriteGuard1786723610000 (the
 * core copies of shift_assignment, shift, venue and shift_report). The statements themselves are
 * upgrade-commands/0-8/staff-write-guard.ts (one definition for core and every workspace schema).
 */

/** The function as the catalog holds it: owner, SECURITY DEFINER flag, settings, md5 of the stored body, EXECUTE of PUBLIC / crewflow_app. No row when missing. */
export const CORE_STAFF_WRITE_GUARD_FUNCTION_SQL = `SELECT pg_catalog.pg_get_userbyid(p.proowner)::text AS owner, p.prosecdef AS definer,
       pg_catalog.array_to_string(p.proconfig, ';') AS config, pg_catalog.md5(p.prosrc) AS body_md5,
       (p.proacl IS NULL OR EXISTS (SELECT 1 FROM pg_catalog.aclexplode(p.proacl) x WHERE x.grantee = 0 AND x.privilege_type = 'EXECUTE')) AS public_execute,
       pg_catalog.has_function_privilege('crewflow_app', p.oid, 'EXECUTE') AS app_execute
  FROM pg_catalog.pg_proc p
 WHERE p.oid = pg_catalog.to_regprocedure('${STAFF_WRITE_GUARD_FUNCTION}()')`;

/** The guard triggers on the four core tables (table, name, enabled flag, tgtype, function), ordered by table. No row for a missing one. */
export const CORE_STAFF_WRITE_GUARD_TRIGGER_SQL = `SELECT c.relname::text AS "table", t.tgname::text AS name, t.tgenabled::text AS enabled, t.tgtype::int AS tgtype,
       t.tgfoid::pg_catalog.regprocedure::text AS fn
  FROM pg_catalog.pg_trigger t JOIN pg_catalog.pg_class c ON c.oid = t.tgrelid
 WHERE c.relnamespace = 'core'::pg_catalog.regnamespace AND NOT t.tgisinternal AND t.tgname = '${STAFF_WRITE_GUARD_TRIGGER}'
 ORDER BY c.relname`;

export interface StaffWriteGuardFunctionRow {
  owner: string;
  definer: boolean;
  config: string | null;
  body_md5: string;
  public_execute: boolean;
  app_execute: boolean;
}
export interface StaffWriteGuardTriggerRow {
  table: string;
  name: string;
  enabled: string;
  tgtype: number;
  fn: string;
}

/** md5 of the body this release ships (what pg_proc.prosrc must hash to). */
export const STAFF_WRITE_GUARD_BODY_MD5 = createHash('md5').update(staffWriteGuardBody()).digest('hex');

/** Problems with the core state after up() (empty = as expected). Pure. */
export function coreStaffWriteGuardProblems(fns: readonly StaffWriteGuardFunctionRow[], triggers: readonly StaffWriteGuardTriggerRow[]): string[] {
  const p: string[] = [];
  const name = `${STAFF_WRITE_GUARD_FUNCTION}()`;
  const f = fns[0];
  if (!f) p.push(`${name} missing`);
  else {
    if (f.owner !== 'crewflow') p.push(`${name} owner ${f.owner} (expected crewflow)`);
    if (f.definer) p.push(`${name} is SECURITY DEFINER (expected INVOKER)`);
    if (f.config !== 'search_path=pg_catalog, pg_temp') p.push(`${name} settings ${f.config} (expected search_path=pg_catalog, pg_temp)`);
    if (f.body_md5 !== STAFF_WRITE_GUARD_BODY_MD5) p.push(`${name} body differs from the reviewed text`);
    if (f.public_execute || f.app_execute) p.push(`${name} EXECUTE: PUBLIC=${f.public_execute} crewflow_app=${f.app_execute} (expected none)`);
  }
  if (fns.length > 1) p.push(`unexpected duplicate rows: ${fns.length} function(s)`);
  const expectedTables = [...STAFF_WRITE_GUARD_TABLES].sort();
  const seen = triggers.map((t) => t.table);
  if (seen.length !== expectedTables.length || seen.some((t, i) => t !== expectedTables[i])) {
    p.push(`core: ${STAFF_WRITE_GUARD_TRIGGER} on [${seen.join(', ')}] (expected exactly [${expectedTables.join(', ')}])`);
  }
  for (const t of triggers) {
    if (t.enabled !== 'O' || t.tgtype !== STAFF_WRITE_GUARD_TGTYPE || t.fn !== name) {
      p.push(`core.${t.table}: ${t.name} enabled=${t.enabled} tgtype=${t.tgtype} fn=${t.fn} (expected O / ${STAFF_WRITE_GUARD_TGTYPE} / ${name})`);
    }
  }
  return p;
}
