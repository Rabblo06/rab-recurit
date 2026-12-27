import type { UpgradeCommand } from '../upgrade-command';
import type { WorkspaceUpgradeCommand } from '../workspace-upgrade-command';
import { ATTENDANCE_BREAKS_RECEIPTS } from './attendance-breaks-receipts';
import { FLAG_CEO_ROLE_WIDE_CATEGORIES } from './flag-ceo-role-wide-categories';
import { STAFF_DOCUMENT_PERMISSIONS_BACKFILL } from './staff-document-permissions-backfill';
import { STAFF_WRITE_GUARD } from './staff-write-guard';
import { SYNC_STANDARD_OBJECTS_0_8 } from './sync-standard-objects';
import { VENUE_MANAGER_STAFF_WORKER_SCAN } from './venue-manager-staff-worker-scan';
import { WORKSPACE_SCAN_INDEXES_COMMAND } from './workspace-scan-indexes';

/**
 * Release 0.8.0's INSTANCE upgrade commands, run after the release's migrations and before its workspace commands. Keep them
 * ordered by timestamp.
 *   - organisation: StaffDocumentPermissionsBackfill (§75, owner decision 2026-12-09): the staff-document grants 0.7.0's
 *     migration never gave existing organisations, once per organisation through the organisation command runner
 *     (system-role-grants.ts); a failed organisation is held back on its own and never stops the workspace pass.
 *   - organisation: FlagCeoRoleWideCategories (§76a, owner decision 2026-12-09): every existing organisation's system CEO role
 *     gets its role-wide categories {settings, ai}, after RoleWideCategories1786724250000 (this release's migrations) added
 *     the column; it changes no CEO's effective permissions today.
 */
export const UPGRADE_COMMANDS_0_8: readonly UpgradeCommand[] = Object.freeze([STAFF_DOCUMENT_PERMISSIONS_BACKFILL, FLAG_CEO_ROLE_WIDE_CATEGORIES]);

/**
 * Release 0.8.0's WORKSPACE upgrade commands, run per workspace after the release's instance commands. H83: 0.8.0 starts on a
 * database that completed 0.6.0 (CREWFLOW_UPGRADE_FROM_VERSIONS['0.8.0']; 0.7.0 was never published) and runs 0.7.0's steps
 * itself first, between its own migrations (upgrade-runner.ts phased start), so the HWS cutover and levels 23-27 are done
 * before any of these run.
 *   - level 28: AttendanceBreaksReceipts (M4 design §13 PR 2: attendance_break + attendance_sync_receipt, and the attendance
 *     columns they need; DRAFT SQL, owner review first). Lead decision (e) / review E-2 moved it out of 0.7.0 (it was level
 *     27 there, "[after 0.7.0 cutover]", owner decision 44): the HWS cutover's column-gap check cannot verify a workspace
 *     whose core copies already carry columns its own schema lacks.
 *   - data: SyncStandardObjects (lead ruling on #353 item C, option (a)): the current standard-object definitions (23 tables and
 *     the level-28 columns), after level 28; 0.6.0's own sync runs on its frozen 21-table definitions.
 *   - level 29: StaffWriteGuard (security finding ATT-REF-01; NEW SQL, owner review first): the staff write guard trigger on
 *     every workspace copy of shift_assignment, shift, venue and shift_report. Triggers only (no column), so it may run after
 *     the sync. 0.8.0 is not published yet, so the level joins this bucket (staff-write-guard.ts explains the choice).
 *   - level 30: VenueManagerStaffWorkerScan (#334 L4, owner-approved SQL §72): the worker-only SELECT policy on every workspace
 *     copy of venue_manager_staff, so the replacement-staff job reads a Venue Manager's team pool. One policy (no column).
 *   - level 31: WorkspaceScanIndexes (backend speed sweep SW-4/5/6, owner-approved with corrections 2026-12-18): three partial
 *     indexes on shift and job_offer for the Worker scans and the dashboard count, built CONCURRENTLY per existing workspace by
 *     the runner (concurrentIndexes) and created by both provisioners for new ones. Indexes only (no column, no policy).
 */
export const WORKSPACE_UPGRADE_COMMANDS_0_8: readonly WorkspaceUpgradeCommand[] = Object.freeze([
  ATTENDANCE_BREAKS_RECEIPTS,
  SYNC_STANDARD_OBJECTS_0_8,
  STAFF_WRITE_GUARD,
  VENUE_MANAGER_STAFF_WORKER_SCAN,
  WORKSPACE_SCAN_INDEXES_COMMAND,
]);
