// sql-injection-reviewed-file: SQL definition / check module (database layer). Every interpolation is a code constant of this repository (function and trigger names); no request or row data reaches these templates.
import { createHash } from 'node:crypto';

import {
  ATTENDANCE_STAFF_PUNCH_GUARD_FUNCTION,
  ATTENDANCE_STAFF_PUNCH_GUARD_TGTYPE,
  ATTENDANCE_STAFF_PUNCH_GUARD_TRIGGER,
  attendanceStaffPunchGuardBody,
} from '../../../engine/core-modules/upgrade/upgrade-commands/0-7/attendance-staff-punch-guard';
import { attendanceStaffPunchGuardOfflineBody } from '../../../engine/core-modules/upgrade/upgrade-commands/0-8/attendance-staff-punch-guard-offline';

/**
 * DRAFT — NEW SQL, owner SQL review FIRST (finding ATT-GUARD). Catalog checks of migration AttendanceStaffPunchGuard1786723220000
 * (core.attendance). The statements themselves are upgrade-commands/0-7/attendance-staff-punch-guard.ts (one definition for
 * core and, later, every workspace schema).
 */

/** The function as the catalog holds it: owner, SECURITY DEFINER flag, settings, md5 of the stored body, EXECUTE of PUBLIC / crewflow_app. No row when missing. */
export const CORE_STAFF_PUNCH_GUARD_FUNCTION_SQL = `SELECT pg_catalog.pg_get_userbyid(p.proowner)::text AS owner, p.prosecdef AS definer,
       pg_catalog.array_to_string(p.proconfig, ';') AS config, pg_catalog.md5(p.prosrc) AS body_md5,
       (p.proacl IS NULL OR EXISTS (SELECT 1 FROM pg_catalog.aclexplode(p.proacl) x WHERE x.grantee = 0 AND x.privilege_type = 'EXECUTE')) AS public_execute,
       pg_catalog.has_function_privilege('crewflow_app', p.oid, 'EXECUTE') AS app_execute
  FROM pg_catalog.pg_proc p
 WHERE p.oid = pg_catalog.to_regprocedure('${ATTENDANCE_STAFF_PUNCH_GUARD_FUNCTION}()')`;

/** The guard trigger on core.attendance (name, enabled flag, tgtype, function). No row when missing. */
export const CORE_STAFF_PUNCH_GUARD_TRIGGER_SQL = `SELECT t.tgname::text AS name, t.tgenabled::text AS enabled, t.tgtype::int AS tgtype, t.tgfoid::pg_catalog.regprocedure::text AS fn
  FROM pg_catalog.pg_trigger t
 WHERE t.tgrelid = 'core.attendance'::pg_catalog.regclass AND NOT t.tgisinternal AND t.tgname = '${ATTENDANCE_STAFF_PUNCH_GUARD_TRIGGER}'`;

export interface StaffPunchGuardFunctionRow {
  owner: string;
  definer: boolean;
  config: string | null;
  body_md5: string;
  public_execute: boolean;
  app_execute: boolean;
}
export interface StaffPunchGuardTriggerRow {
  name: string;
  enabled: string;
  tgtype: number;
  fn: string;
}

/** md5 of the body this release ships (what pg_proc.prosrc must hash to). */
export const ATTENDANCE_STAFF_PUNCH_GUARD_BODY_MD5 = createHash('md5').update(attendanceStaffPunchGuardBody()).digest('hex');

/** md5 of the body Decision 106 ships (AttendanceStaffPunchGuardOffline1786723540000: the offline provenance columns). */
export const ATTENDANCE_STAFF_PUNCH_GUARD_OFFLINE_BODY_MD5 = createHash('md5').update(attendanceStaffPunchGuardOfflineBody()).digest('hex');

/** Problems with the core state after up() (empty = as expected). Pure. `bodyMd5`: the body the calling migration installs. */
export function coreStaffPunchGuardProblems(
  fns: readonly StaffPunchGuardFunctionRow[],
  triggers: readonly StaffPunchGuardTriggerRow[],
  bodyMd5: string = ATTENDANCE_STAFF_PUNCH_GUARD_BODY_MD5,
): string[] {
  const p: string[] = [];
  const f = fns[0];
  if (!f) p.push(`${ATTENDANCE_STAFF_PUNCH_GUARD_FUNCTION}() missing`);
  else {
    if (f.owner !== 'crewflow') p.push(`${ATTENDANCE_STAFF_PUNCH_GUARD_FUNCTION}() owner ${f.owner} (expected crewflow)`);
    if (f.definer) p.push(`${ATTENDANCE_STAFF_PUNCH_GUARD_FUNCTION}() is SECURITY DEFINER (expected INVOKER)`);
    if (f.config !== 'search_path=pg_catalog, pg_temp') p.push(`${ATTENDANCE_STAFF_PUNCH_GUARD_FUNCTION}() settings ${f.config} (expected search_path=pg_catalog, pg_temp)`);
    if (f.body_md5 !== bodyMd5) p.push(`${ATTENDANCE_STAFF_PUNCH_GUARD_FUNCTION}() body differs from the reviewed text`);
    if (f.public_execute || f.app_execute) p.push(`${ATTENDANCE_STAFF_PUNCH_GUARD_FUNCTION}() EXECUTE: PUBLIC=${f.public_execute} crewflow_app=${f.app_execute} (expected none)`);
  }
  const t = triggers[0];
  if (!t) p.push(`core.attendance: trigger ${ATTENDANCE_STAFF_PUNCH_GUARD_TRIGGER} missing`);
  else if (t.enabled !== 'O' || t.tgtype !== ATTENDANCE_STAFF_PUNCH_GUARD_TGTYPE || t.fn !== `${ATTENDANCE_STAFF_PUNCH_GUARD_FUNCTION}()`) {
    p.push(
      `core.attendance: ${t.name} enabled=${t.enabled} tgtype=${t.tgtype} fn=${t.fn} (expected O / ${ATTENDANCE_STAFF_PUNCH_GUARD_TGTYPE} / ${ATTENDANCE_STAFF_PUNCH_GUARD_FUNCTION}())`,
    );
  }
  if (fns.length > 1 || triggers.length > 1) p.push(`unexpected duplicate rows: ${fns.length} function(s), ${triggers.length} trigger(s)`);
  return p;
}
