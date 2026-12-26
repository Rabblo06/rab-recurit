import type { UpgradeCommand } from '../upgrade-command';
import type { WorkspaceUpgradeCommand } from '../workspace-upgrade-command';
import { ATTENDANCE_CORRECTION_INSERT_ONLY } from './attendance-correction-insert-only';
import { ATTENDANCE_STAFF_SCOPE } from './attendance-staff-scope';
import { createHwsCutoverCommand } from './hws-cutover';
import { PAYROLL_RUN_TRANSITION_GUARD } from './payroll-run-transition-guard';
import { STAFF_PROFILE_SHIFT_TEAM_MULTI_ROLE } from './staff-profile-shift-team-multi-role';
import { STAFF_PROFILE_WORKSPACE_REQUIRED_VALIDATE } from './staff-profile-workspace-required-validate';

/**
 * Release 0.7.0's upgrade commands (OWNER-DB-ULTIMATE Part C3). Registered in ../registry.ts by the 0.7.0 release PR
 * ("switch C3 on"; owner decision 2026-11-15: C3 ships in its own release, Q8), together with the root package.json version
 * 0.7.0, CREWFLOW_PREVIOUS_VERSIONS + 0.6.0 and the reviewed CREWFLOW_UPGRADE_FROM_VERSIONS['0.7.0'] entry (every published
 * 0.6.x, owner decision 2026-11-18: 0.6.0). The published 0.7.0 image still reads HWS_RUNTIME_ENABLED (security review M1:
 * it moves a database that holds real data, with HWS on); from Part C4 on the code has no off path, the cutover's body for
 * the HWS-on case is unchanged, and the step stays registered so a fresh install records it done. The command's SQL (migration HwsCutoverCopyFunctions1786721540000) was approved by the owner 2026-11-15 (SQL-DRAFTS.md §6).
 */
export const UPGRADE_COMMANDS_0_7: readonly UpgradeCommand[] = Object.freeze([createHwsCutoverCommand()]);

/**
 * Release 0.7.0's workspace commands, run per workspace AFTER the release's instance commands (so after the HwsCutover copy):
 *   - level 23: ValidateStaffProfileWorkspaceRequired (C3 owner decision Q3; DRAFT SQL, owner review first);
 *   - level 24: ShiftTeamSelectMultiRole (#205: the staff Teams list for a multi-role staff user; DRAFT SQL, owner review first);
 *   - level 25: AttendanceStaffScope (M4 §11 LOW: staff-own-or-manager predicate on attendance; DRAFT SQL, owner review first);
 *   - level 26: AttendanceCorrectionInsertOnly (S11: attendance_correction insert-only in the database; DRAFT SQL, owner review first);
 *   - level 27: PayrollRunTransitionGuard (review C-1, release gate: the payroll_run state machine on every workspace copy, the
 *     same trigger and core function as core.payroll_run since PayrollRunTransitionGuard1786723500000; NEW SQL, owner review
 *     first). AttendanceBreaksReceipts (attendance_break + attendance_sync_receipt) is NOT in 0.7.0: lead decision (e), owner
 *     decision 44 "[after 0.7.0 cutover]", it is 0.8.0 content, because the HWS cutover's column-gap check cannot verify a
 *     workspace whose core copies already carry columns its schema lacks (the 0.7.0 workspace pass runs only after the cutover).
 * The cutover itself writes core rows, so it is an instance command, not one of these.
 */
export const WORKSPACE_UPGRADE_COMMANDS_0_7: readonly WorkspaceUpgradeCommand[] = Object.freeze([
  STAFF_PROFILE_WORKSPACE_REQUIRED_VALIDATE,
  STAFF_PROFILE_SHIFT_TEAM_MULTI_ROLE,
  ATTENDANCE_STAFF_SCOPE,
  ATTENDANCE_CORRECTION_INSERT_ONLY,
  PAYROLL_RUN_TRANSITION_GUARD,
]);
