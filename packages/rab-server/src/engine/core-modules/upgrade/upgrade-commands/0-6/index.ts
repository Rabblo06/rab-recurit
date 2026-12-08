import type { UpgradeCommand } from '../upgrade-command';
import type { WorkspaceUpgradeCommand } from '../workspace-upgrade-command';
import { STAFF_PROFILE_MEMBER_SELECT } from './staff-profile-member-select';
import { SYNC_STANDARD_OBJECTS } from './sync-standard-objects';
import { WORKSPACE_CORE_FK_REMOVAL } from './workspace-core-fk-removal';

/** Release 0.6.0's upgrade commands (none yet). Keep them ordered by timestamp. */
export const UPGRADE_COMMANDS_0_6: readonly UpgradeCommand[] = Object.freeze([]);

/**
 * Release 0.6.0's WORKSPACE upgrade commands (OWNER-DB-ULTIMATE Part D). 0.6.0 is also the release that adopts the existing
 * workspace-module history (every READY workspace at module 20 gets one is_initial row at the release's last INSTANCE step,
 * D-RUNNER.md §5), so every command below still runs for an adopted workspace; a workspace created on this code starts at
 * the release's last step and is built from the current template (level 22) instead, with its standard metadata written at creation.
 *   - level 21: StaffProfileMemberSelect (owner decision 0b, 2026-11-14).
 *   - level 22: DropWorkspaceCoreForeignKeys (owner decision 0a option (b); SQL approved by the owner 2026-11-15).
 *   - data: SyncStandardObjects (metadata engine M1 / E2): the 21 workspace tables as standard objects in the metadata tables
 *     (0.6.0's frozen definitions; 0.8.0 re-syncs the current ones after level 28).
 */
export const WORKSPACE_UPGRADE_COMMANDS_0_6: readonly WorkspaceUpgradeCommand[] = Object.freeze([STAFF_PROFILE_MEMBER_SELECT, WORKSPACE_CORE_FK_REMOVAL, SYNC_STANDARD_OBJECTS]);
