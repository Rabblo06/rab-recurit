import { v7 as uuidv7 } from 'uuid';

/**
 * D-5 (owner, 2027-01-01): the id of each NEW object_metadata / field_metadata / field_metadata_option row written when a
 * workspace is created is a UUID v7 from the uuid package (time-ordered, as Twenty makes its metadata ids in the app).
 * Handed to the pure standard-object sync as its `newId` factory by standard-objects-new-workspace.ts; the sync itself and
 * the upgrade-command path stay on node:crypto (the reviewed purity rule for command modules is unchanged). Rows already
 * stored keep their ids: the planner calls the factory only for a row it inserts. These ids are plain row keys, never a
 * secret or a capability (every read is workspace-scoped under FORCE RLS), so the creation time a v7 id carries discloses
 * nothing the row's created_at does not (THREAT-MODEL.md, UUID v7 app-made ids). Not used for universal_identifier (v8).
 */
export const newStandardMetadataRowId = (): string => uuidv7();
