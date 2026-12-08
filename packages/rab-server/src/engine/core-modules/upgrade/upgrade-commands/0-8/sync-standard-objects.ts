import type { WorkspaceUpgradeCommand, WorkspaceUpgradeCommandContext } from '../workspace-upgrade-command';
import { syncStandardObjects } from '../../../../metadata/standard-objects/standard-object-sync';
import { CREWFLOW_STANDARD_OBJECT_DEFINITIONS } from '../../../../../database/typeorm/workspace-schema/standard-objects/standard-object-definitions';
import { ATTENDANCE_BREAKS_RECEIPTS_TIMESTAMP } from './attendance-breaks-receipts';

/**
 * Release 0.8.0, workspace DATA command (lead ruling on #353 item C, option (a)): re-sync the standard objects with the CURRENT
 * definitions (standard-object-definitions.ts: the 23 tables of structure level 28 and the attendance / shift_assignment / venue
 * columns level 28 adds) once the workspace is at level 28. 0.6.0's SyncStandardObjects runs on its own frozen definitions
 * (standard-object-definitions-0-6.ts), because a workspace running that step is still at level 22.
 *
 * The same engine and guarantees as the 0.6.0 command (upgrade-commands/0-6/sync-standard-objects.ts):
 * - Data only: no DDL. It verifies the workspace's tables against the definitions first (CATALOG_MISMATCH refuses, nothing
 *   written), so it can never describe a table or column the workspace lacks; it therefore runs after
 *   WorkspaceAttendanceBreaksReceipts (level 28, ATTENDANCE_BREAKS_RECEIPTS_TIMESTAMP), never before.
 * - Idempotent and resumable: a re-run (a crash after COMMIT, or a failed attempt retried) plans only what differs; a workspace
 *   already in sync writes nothing. Existing rows keep their ids; new objects / fields / options are inserted, changed
 *   definitions updated in place (standard-object-sync.ts).
 * - `writesWorkspaceMetadata`: the runner allows INSERT / UPDATE of core.object_metadata / field_metadata /
 *   field_metadata_option for this step only and proves every write stayed in this workspace.
 * - New workspaces get the current definitions in ManagerWorkspaceService.createFor and start at this release's last step, so
 *   they never run this command.
 */
export const SYNC_STANDARD_OBJECTS_0_8_TIMESTAMP = 1786723550000;

if (SYNC_STANDARD_OBJECTS_0_8_TIMESTAMP <= ATTENDANCE_BREAKS_RECEIPTS_TIMESTAMP) {
  throw new Error('0.8.0 SyncStandardObjects must run after WorkspaceAttendanceBreaksReceipts (level 28)');
}

export const SYNC_STANDARD_OBJECTS_0_8: WorkspaceUpgradeCommand = Object.freeze({
  kind: 'workspace',
  name: 'SyncStandardObjects',
  timestamp: SYNC_STANDARD_OBJECTS_0_8_TIMESTAMP,
  writesWorkspaceMetadata: true,
  run: async (ctx: WorkspaceUpgradeCommandContext) => {
    const r = await syncStandardObjects(ctx.query, CREWFLOW_STANDARD_OBJECT_DEFINITIONS, {
      workspaceId: ctx.workspaceId,
      organisationId: ctx.organisationId,
      schemaName: ctx.schemaName,
    });
    ctx.log(
      `standard objects: +${r.objectsInserted} ~${r.objectsUpdated} objects, +${r.fieldsInserted} ~${r.fieldsUpdated} fields, +${r.optionsInserted} ~${r.optionsUpdated} options`,
    );
  },
});
