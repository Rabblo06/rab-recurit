import { codeWorkspaceStructureLevel } from '@rab/server/engine/core-modules/upgrade/workspace-structure-level';
import { WORKSPACE_CORE_FOREIGN_KEYS } from '@rab/server/engine/core-modules/upgrade/upgrade-commands/0-6/workspace-core-fk-removal';
import { V1_EXPECTED } from '@rab/server/database/typeorm/workspace-schema/provision-workspace-schema';
import { LEVEL_28_COUNTS } from '@rab/server/database/typeorm/workspace-schema/structure-level-28';
import { LEVEL_30_COUNTS } from '@rab/server/database/typeorm/workspace-schema/structure-level-30';
import { expectedWorkspaceIndexCount } from '@rab/server/database/typeorm/workspace-schema/v1/server-path-template-archive-search';
import { expectedWorkspacePolicyCount } from '@rab/server/database/typeorm/workspace-schema/v1/server-path-template-venue-team-admin';
import { LATEST_WORKSPACE_MODULE_VERSION } from '@rab/server/database/typeorm/workspace-schema/workspace-schema-modules';

/**
 * OWNER-DB-ULTIMATE Part D: a new workspace is provisioned at the code's STRUCTURE LEVEL (the 20 frozen workspace modules plus
 * every structural workspace upgrade command of the registry), and the registry records that level, not
 * LATEST_WORKSPACE_MODULE_VERSION. The server-side specs compare against the same codeWorkspaceStructureLevel().
 */
export const CODE_STRUCTURE_LEVEL = codeWorkspaceStructureLevel();

/** Policies added by each structural level above 20 (level 21 StaffProfileMemberSelect: staff_profile_member_select). */
const POLICIES_ADDED_BY_LEVEL: Readonly<Record<number, number>> = { 21: 1 };

/**
 * Level 28 (WorkspaceAttendanceBreaksReceipts, 0.8.0) is the first level that adds workspace tables: from there on the code's
 * counts are the level's own exact counts (structure-level-28.ts LEVEL_28_COUNTS, which its verify function enforces).
 */
const AT_LEVEL_28 = CODE_STRUCTURE_LEVEL >= 28;

/** The workspace table count at the code's structure level (21 through level 27; 23 from level 28). */
export function expectedTableCountAtCodeLevel(): number {
  return AT_LEVEL_28 ? LEVEL_28_COUNTS.tables : V1_EXPECTED.tables;
}

/** The workspace index count at the code's structure level (the module-20 count through level 27; 114 from level 28). */
export function expectedIndexCountAtCodeLevel(): number {
  return AT_LEVEL_28 ? LEVEL_28_COUNTS.indexes : expectedWorkspaceIndexCount(LATEST_WORKSPACE_MODULE_VERSION);
}

/**
 * The workspace policy count at the code's structure level (41 at module 20, 42 from level 21, 47 from level 28, 48 from level
 * 30: #334 L4's venue_manager_staff_worker_scan, structure-level-30.ts LEVEL_30_COUNTS).
 */
export function expectedPolicyCountAtCodeLevel(): number {
  if (CODE_STRUCTURE_LEVEL >= 30) return LEVEL_30_COUNTS.policies;
  if (AT_LEVEL_28) return LEVEL_28_COUNTS.policies;
  let n = expectedWorkspacePolicyCount(LATEST_WORKSPACE_MODULE_VERSION);
  for (let level = LATEST_WORKSPACE_MODULE_VERSION + 1; level <= CODE_STRUCTURE_LEVEL; level++) n += POLICIES_ADDED_BY_LEVEL[level] ?? 0;
  return n;
}

/**
 * The workspace foreign key count at the code's structure level: V1_EXPECTED (128) through level 21; level 22
 * (DropWorkspaceCoreForeignKeys, Part D 0a) drops the 72 workspace → core foreign keys, leaving the 56 inside the schema.
 */
export function expectedForeignKeyCountAtCodeLevel(): number {
  if (AT_LEVEL_28) return LEVEL_28_COUNTS.foreignKeys;
  if (CODE_STRUCTURE_LEVEL < 22) return V1_EXPECTED.foreignKeys;
  return V1_EXPECTED.foreignKeys - Object.values(WORKSPACE_CORE_FOREIGN_KEYS).reduce((n, list) => n + list.length, 0);
}
