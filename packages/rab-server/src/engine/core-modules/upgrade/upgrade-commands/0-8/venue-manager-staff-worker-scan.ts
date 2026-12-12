import type { WorkspaceUpgradeCommand } from '../workspace-upgrade-command';

/**
 * #334 review L4 (owner-approved SQL, §72): a shift a Venue Manager created gets replacement suggestions from that Venue
 * Manager's saved team pool (`venue_manager_staff`), the same rule as the offer send path. The replacement-staff Worker job
 * (rab-worker queues/rab-offers/replacement-staff.job.ts) runs with `rab.actor_type = 'worker'` and NO user bound
 * (core/database/scoped-job.ts), so the existing venue_manager_staff policies (the workspace owner, the Venue Manager
 * themselves, the org-admin venue-team scope) all hide every row from it, and a Venue-Manager-created shift got no
 * candidates at all.
 *
 * THE statement, in one place, for every copy of `venue_manager_staff`:
 *   - `core.venue_manager_staff` (HWS off: production today): migration VenueManagerStaffWorkerScan1786724000000;
 *   - every `workspace_<hex>` copy (HWS on): the 0.8.0 workspace command at the end of this file (structure level 30), folded
 *     into core.provision_workspace by WorkspaceVenueManagerStaffWorkerScan1786724010000.
 *
 * One permissive SELECT policy, the exact shape of the two worker-scan precedents (staff_profile_worker_scan,
 * StaffProfileWorkerScanPolicy1786676600000; shift_staff_review_worker_scan, v1/shift-review-worker-scan.ts): true only when
 * trusted server code bound `rab.actor_type = 'worker'` for this transaction AND the row's organisation and workspace equal
 * the bound context. SELECT only (no write), every human policy unchanged; a human session (rab.actor_type unset) sees exactly
 * what it saw before. No context bound = core.current_org() / core.current_workspace() NULL = zero rows (fail closed).
 *
 * Residual (THREAT-MODEL, as for every worker-scan policy): rab.actor_type is a GUC the runtime role can set (BC-01), so a
 * future API path that bound 'worker' would gain this read of its own bound workspace; the control is the single server-side
 * binding site.
 */
export const VENUE_MANAGER_STAFF_WORKER_SCAN_POLICY = 'venue_manager_staff_worker_scan';

function checkedSchema(schema: string): string {
  if (schema !== 'core' && !/^workspace_[0-9a-f]{32}$/.test(schema)) throw new Error('Invalid workspace schema');
  return schema;
}

/** The owner-approved policy statement (§72), for 'core' or one validated `workspace_<32 hex>` schema. No trailing semicolon. */
export function venueManagerStaffWorkerScanPolicySql(schema: string): string {
  const s = checkedSchema(schema);
  // sql-injection-reviewed: s is 'core' or the regex-validated `workspace_<32 hex>` name; the rest is frozen, owner-approved text.
  return `CREATE POLICY venue_manager_staff_worker_scan ON ${s}.venue_manager_staff AS PERMISSIVE FOR SELECT TO PUBLIC
  USING ((current_setting('rab.actor_type'::text, true) = 'worker'::text) AND (organisation_id = core.current_org()) AND (workspace_id = core.current_workspace()))`;
}

/**
 * The policy, guarded so a re-run (a crash after COMMIT) changes nothing (D-RUNNER.md §4, as staff_profile_member_select). A
 * policy of that name with any other definition is left as it is, and the post-step check (core: the migration's end-state
 * check; a workspace: the level-30 fingerprint) refuses it (fail closed). Additive only (no DROP), so no `mayDrop`.
 */
export function venueManagerStaffWorkerScanSql(schema: string): string {
  const s = checkedSchema(schema);
  // sql-injection-reviewed: s is 'core' or the regex-validated `workspace_<32 hex>` name; the policy name is a constant of this file.
  return `DO $vms_worker_scan$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_policy p
                  WHERE p.polrelid = '${s}.venue_manager_staff'::pg_catalog.regclass
                    AND p.polname = '${VENUE_MANAGER_STAFF_WORKER_SCAN_POLICY}') THEN
${venueManagerStaffWorkerScanPolicySql(s)};
  END IF;
END
$vms_worker_scan$`;
}

/** down() only: the policy dropped (the state before). */
export function venueManagerStaffWorkerScanDownSql(schema: string): string {
  const s = checkedSchema(schema);
  // sql-injection-reviewed: the schema is validated; the policy name is a constant of this file.
  return `DROP POLICY IF EXISTS ${VENUE_MANAGER_STAFF_WORKER_SCAN_POLICY} ON ${s}.venue_manager_staff`;
}

/** pg_get_expr of the policy's USING clause as PostgreSQL stores it (whitespace collapsed); the approved text is already in this form. */
export const VENUE_MANAGER_STAFF_WORKER_SCAN_USING =
  "((current_setting('rab.actor_type'::text, true) = 'worker'::text) AND (organisation_id = core.current_org()) AND (workspace_id = core.current_workspace()))";

/**
 * The policy's catalog shape on one table (read-only; the migrations' end-state check). $1 = the table's regclass text
 * ('core.venue_manager_staff'). Zero rows = no such policy. The policy name is written out (it equals
 * VENUE_MANAGER_STAFF_WORKER_SCAN_POLICY), so this read is static text with one bound parameter.
 */
export const VENUE_MANAGER_STAFF_WORKER_SCAN_STATE_SQL = `SELECT p.polpermissive AS permissive, p.polcmd::text AS cmd,
       p.polroles = ARRAY[0]::pg_catalog.oid[] AS to_public, p.polwithcheck IS NULL AS no_check,
       pg_catalog.regexp_replace(pg_catalog.pg_get_expr(p.polqual, p.polrelid), '\\s+', ' ', 'g') AS using_expr
  FROM pg_catalog.pg_policy p
 WHERE p.polrelid = $1::pg_catalog.regclass AND p.polname = 'venue_manager_staff_worker_scan'`;

export interface VenueManagerStaffWorkerScanStateRow {
  permissive: boolean;
  cmd: string;
  to_public: boolean;
  no_check: boolean;
  using_expr: string | null;
}

/** Pure: what is wrong with the policy's state (empty = exactly the approved policy, once). */
export function venueManagerStaffWorkerScanProblems(rows: readonly VenueManagerStaffWorkerScanStateRow[]): string[] {
  if (rows.length !== 1) return [`expected exactly one ${VENUE_MANAGER_STAFF_WORKER_SCAN_POLICY} policy, found ${rows.length}`];
  const r = rows[0]!;
  const problems: string[] = [];
  if (r.permissive !== true) problems.push('the policy is not PERMISSIVE');
  if (r.cmd !== 'r') problems.push(`the policy is FOR ${r.cmd}, not FOR SELECT`);
  if (r.to_public !== true) problems.push('the policy is not TO PUBLIC');
  if (r.no_check !== true) problems.push('the policy has a WITH CHECK clause');
  if (r.using_expr !== VENUE_MANAGER_STAFF_WORKER_SCAN_USING) problems.push(`the policy's USING clause differs: ${r.using_expr}`);
  return problems;
}

// ---------------------------------------------------------------------------------------------------------------------
// Release 0.8.0, workspace structure level 30 (#334 L4: the core policy alone leaves every HWS-on copy of venue_manager_staff
// hidden from the Worker). The core copy got the policy (VenueManagerStaffWorkerScan1786724000000). This command applies to
// every existing READY workspace schema exactly the statement the core copy got (venueManagerStaffWorkerScanSql, created only
// when missing). Additive: nothing is dropped (no mayDrop), no grant / table / index / key / CHECK change; ONE policy more, so
// core.verify_workspace_schema_v1's policy count becomes 48 at level 30 (structure-level-30.ts).
// WorkspaceVenueManagerStaffWorkerScan1786724010000 folds the same statement into core.provision_workspace so new workspaces
// are built at level 30. 0.8.0 is not published yet (CREWFLOW_PREVIOUS_VERSIONS ends at 0.7.0), so the level joins the 0.8.0
// bucket after level 29, for the reason staff-write-guard.ts gives. It changes no column, so 0.8.0's SyncStandardObjects
// catalog check is the same at levels 28, 29 and 30.

export const VENUE_MANAGER_STAFF_WORKER_SCAN_TIMESTAMP = 1786724010000;

/** The level-30 statement for one workspace schema (a validated `workspace_<32 hex>` name; 'core' is refused here). */
export function workspaceVenueManagerStaffWorkerScanSql(schema: string): string {
  if (!/^workspace_[0-9a-f]{32}$/.test(schema)) throw new Error('Invalid workspace schema');
  return venueManagerStaffWorkerScanSql(schema);
}

/**
 * Expected `core.workspace_schema_fingerprint_v2` of a level-30 workspace per PostgreSQL major. Measured, never derived
 * (PostgreSQL 16: a local disposable ci-db build, `[l30-fp]` of ws-venue-manager-staff-worker-scan.integration.spec.ts and
 * generate-workspace-fingerprints.ts; 17 / 18: the same `[l30-fp]` on local disposable ci-db builds on the CI-pinned
 * postgres:17-alpine / postgres:18-alpine images, 2026-12-11, whose level-29 values matched the committed ones).
 */
export const VENUE_MANAGER_STAFF_WORKER_SCAN_FINGERPRINTS_V2: Readonly<Partial<Record<16 | 17 | 18, string>>> = Object.freeze({
  16: '1409a26e3134f91eb66f1ff98c044f624618cde88b2d8407eb944541e2d6170e',
  17: 'a6f7360a003f885cbc93302122fe933d006b0903945f7c0a1367111cac73a49a',
  18: 'afbf42572c1abbb3b964a10435f4ad452448bf918b9a42471674261dd23750d0',
});

export const VENUE_MANAGER_STAFF_WORKER_SCAN_PROVISION_LITERAL = 'db:provision_workspace@WorkspaceVenueManagerStaffWorkerScan1786724010000';

export const VENUE_MANAGER_STAFF_WORKER_SCAN: WorkspaceUpgradeCommand = Object.freeze({
  kind: 'workspace',
  name: 'VenueManagerStaffWorkerScan',
  timestamp: VENUE_MANAGER_STAFF_WORKER_SCAN_TIMESTAMP,
  sql: workspaceVenueManagerStaffWorkerScanSql,
  structure: Object.freeze({
    level: 30,
    fingerprints: VENUE_MANAGER_STAFF_WORKER_SCAN_FINGERPRINTS_V2,
    provisionFunctionLiteral: VENUE_MANAGER_STAFF_WORKER_SCAN_PROVISION_LITERAL,
  }),
});
