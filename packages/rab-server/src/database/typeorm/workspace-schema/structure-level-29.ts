// sql-injection-reviewed-file: SQL definition module (database layer). Every interpolation is a code constant of this repository (the level-28 template, the sentinel schema name, the trigger and table names); no request or row data reaches these templates.
import { composeServerPathTemplateLevel28 } from './structure-level-28';
import { SERVER_PATH_SENTINEL_SCHEMA } from './v1/server-path-template';
import {
  STAFF_WRITE_GUARD_TABLES,
  STAFF_WRITE_GUARD_TRIGGER,
  workspaceStaffWriteGuardSql,
} from '../../../engine/core-modules/upgrade/upgrade-commands/0-8/staff-write-guard';

/**
 * NEW SQL, owner SQL review FIRST (security finding ATT-REF-01: the staff write guard on every workspace copy of shift_assignment,
 * shift, venue and shift_report). FROZEN with migration WorkspaceStaffWriteGuard1786723620000 once approved. Structure level 29:
 *  - `core.provision_workspace(uuid)`: the guarded v3 body over template(20) + levels 21-28 (structure-level-28.ts) with the
 *    level-29 statement appended (the four staff_write_guard triggers, calling the core function of
 *    StaffWriteGuard1786723610000), recording module_version 29 and checking the declared level-29 v2 fingerprint.
 *  - `core.verify_workspace_schema_v1(uuid)`: UNCHANGED (the level-28 body: it counts tables, indexes, policies, foreign keys
 *    and bound CHECKs; a trigger is none of these, and its level-28 counts hold for every level >= 28).
 */
export function composeServerPathTemplateLevel29(): string {
  return [composeServerPathTemplateLevel28(), workspaceStaffWriteGuardSql(SERVER_PATH_SENTINEL_SCHEMA)].join(';\n');
}

const GUARDED_TABLES_SQL_LIST = STAFF_WRITE_GUARD_TABLES.map((t) => `'${t}'`).join(', ');

/** down() guard (same rule as levels 21-28): workspace schemas where any of the four tables carries the level-29 guard trigger. Catalog only. */
export const LEVEL_29_WORKSPACES_SQL = `SELECT pg_catalog.count(DISTINCT n.oid)::int AS n
  FROM pg_catalog.pg_trigger t
  JOIN pg_catalog.pg_class c ON c.oid = t.tgrelid
  JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
 WHERE n.nspname ~ '^workspace_[0-9a-f]{32}$' AND c.relname IN (${GUARDED_TABLES_SQL_LIST}) AND NOT t.tgisinternal AND t.tgname = '${STAFF_WRITE_GUARD_TRIGGER}'`;
