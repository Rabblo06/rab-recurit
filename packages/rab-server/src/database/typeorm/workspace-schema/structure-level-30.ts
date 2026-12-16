// sql-injection-reviewed-file: SQL definition module (database layer). Every interpolation is a code constant of this repository (the level-29 template, the level-28 verify body, the sentinel schema name, the policy name and structure counts); no request or row data reaches these templates.
import { LEVEL_28_COUNTS, VERIFY_WORKSPACE_SCHEMA_V1_LEVEL_28_SQL } from './structure-level-28';
import { composeServerPathTemplateLevel29 } from './structure-level-29';
import { SERVER_PATH_SENTINEL_SCHEMA } from './v1/server-path-template';
import {
  VENUE_MANAGER_STAFF_WORKER_SCAN_POLICY,
  workspaceVenueManagerStaffWorkerScanSql,
} from '../../../engine/core-modules/upgrade/upgrade-commands/0-8/venue-manager-staff-worker-scan';

/**
 * #334 L4 (owner-approved policy SQL, §72). FROZEN with migration WorkspaceVenueManagerStaffWorkerScan1786724010000 once
 * merged. Structure level 30:
 *  - `core.provision_workspace(uuid)`: the guarded v3 body over template(20) + levels 21-29 (structure-level-29.ts) with the
 *    level-30 statement appended (the worker-only SELECT policy venue_manager_staff_worker_scan on venue_manager_staff, the
 *    statement the core copy got in VenueManagerStaffWorkerScan1786724000000), recording module_version 30 and checking the
 *    declared level-30 v2 fingerprint.
 *  - `core.verify_workspace_schema_v1(uuid)`: the level-28 body (structure-level-28.ts) with ONE line changed: the policy count of
 *    a level-28+ schema is 48 at a recorded module_version >= 30, 47 at 28..29, and either with no visible registry version (the
 *    provisioning transaction before READY; the per-level v2 fingerprint every caller also checks then proves which). Every
 *    other count (tables 23, indexes 114, foreign keys 62, bound CHECKs 23) and every rule below level 28 is unchanged.
 */
export function composeServerPathTemplateLevel30(): string {
  return [composeServerPathTemplateLevel29(), workspaceVenueManagerStaffWorkerScanSql(SERVER_PATH_SENTINEL_SCHEMA)].join(';\n');
}

/** The level-30 structure counts: level 28's plus one policy. Exported for the TypeScript checks and the specs. */
export const LEVEL_30_COUNTS = Object.freeze({ ...LEVEL_28_COUNTS, policies: LEVEL_28_COUNTS.policies + 1 });

const POLICY_LINE_OLD = `        IF v_pol <> ${LEVEL_28_COUNTS.policies} THEN RETURN 'policy count'; END IF;`;
const POLICY_LINE_NEW = `        IF v_pol <> ALL (CASE WHEN coalesce(v_mv, 0) = 0 THEN ARRAY[${LEVEL_28_COUNTS.policies}, ${LEVEL_30_COUNTS.policies}] WHEN v_mv >= 30 THEN ARRAY[${LEVEL_30_COUNTS.policies}] ELSE ARRAY[${LEVEL_28_COUNTS.policies}] END) THEN RETURN 'policy count'; END IF;`;

/** `core.verify_workspace_schema_v1(uuid)` from level 30 on (CREATE OR REPLACE keeps owner, ACL and attributes). */
export const VERIFY_WORKSPACE_SCHEMA_V1_LEVEL_30_SQL = (() => {
  if (VERIFY_WORKSPACE_SCHEMA_V1_LEVEL_28_SQL.split(POLICY_LINE_OLD).length !== 2) throw new Error('verify level-28 policy-count anchor not found exactly once');
  return VERIFY_WORKSPACE_SCHEMA_V1_LEVEL_28_SQL.replace(POLICY_LINE_OLD, POLICY_LINE_NEW);
})();

/** down(): the level-28 verify body back (unchanged at level 29). */
export const VERIFY_WORKSPACE_SCHEMA_V1_BEFORE_LEVEL_30_SQL = VERIFY_WORKSPACE_SCHEMA_V1_LEVEL_28_SQL;

/** down() guard (same rule as levels 21-29): workspace schemas whose venue_manager_staff carries the level-30 policy. Catalog only. */
export const LEVEL_30_WORKSPACES_SQL = `SELECT pg_catalog.count(DISTINCT n.oid)::int AS n
  FROM pg_catalog.pg_policy p
  JOIN pg_catalog.pg_class c ON c.oid = p.polrelid
  JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
 WHERE n.nspname ~ '^workspace_[0-9a-f]{32}$' AND c.relname = 'venue_manager_staff' AND p.polname = '${VENUE_MANAGER_STAFF_WORKER_SCAN_POLICY}'`;
