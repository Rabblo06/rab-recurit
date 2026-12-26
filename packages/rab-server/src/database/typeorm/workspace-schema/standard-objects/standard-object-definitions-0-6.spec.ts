import { createHash } from 'node:crypto';

import { SYNC_STANDARD_OBJECTS } from '../../../../engine/core-modules/upgrade/upgrade-commands/0-6/sync-standard-objects';
import { SYNC_STANDARD_OBJECTS_0_8 } from '../../../../engine/core-modules/upgrade/upgrade-commands/0-8/sync-standard-objects';
import { WORKSPACE_STRUCTURE_LEVEL_TABLES, WORKSPACE_TEMPLATE_TABLES } from '../workspace-tables';
import { CREWFLOW_STANDARD_OBJECT_DEFINITIONS } from './standard-object-definitions';
import { CREWFLOW_STANDARD_OBJECT_DEFINITIONS_0_6, STANDARD_OBJECT_DEFINITIONS_0_6_SHA256 } from './standard-object-definitions-0-6';

/**
 * Lead ruling on #353 item C, option (a): 0.6.0's SyncStandardObjects runs on a FROZEN copy of the definitions origin/main had
 * at a4bdd9d96 (the 21-table set 0.6.x / 0.7.x deployments verified). The hash below was measured from that commit's own
 * standard-object-definitions.ts and workspace-tables.ts (JSON.stringify of CREWFLOW_STANDARD_OBJECT_DEFINITIONS); it is written
 * here as a literal, not read from the module, so changing the frozen data and its constant together still fails this spec.
 */
const MAIN_A4BDD9D96_DEFINITIONS_SHA256 = '70270a55f00e10e77f7f593e26603c67b709600e55c3dbf418abdcd1f1c286a3';

const sha256 = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');

describe('0.6.0 standard-object definitions are frozen (lead ruling on #353 item C)', () => {
  it('the frozen definitions hash to origin/main at a4bdd9d96, and the exported constant says the same', () => {
    expect(sha256(CREWFLOW_STANDARD_OBJECT_DEFINITIONS_0_6)).toBe(MAIN_A4BDD9D96_DEFINITIONS_SHA256);
    expect(STANDARD_OBJECT_DEFINITIONS_0_6_SHA256).toBe(MAIN_A4BDD9D96_DEFINITIONS_SHA256);
  });

  it('they describe the 21 template tables only: no table or column a later structure level adds', () => {
    expect([...CREWFLOW_STANDARD_OBJECT_DEFINITIONS_0_6.workspaceTables]).toEqual([...WORKSPACE_TEMPLATE_TABLES]);
    const tables = CREWFLOW_STANDARD_OBJECT_DEFINITIONS_0_6.standard.map((o) => o.table);
    expect(tables).toHaveLength(21);
    for (const later of Object.keys(WORKSPACE_STRUCTURE_LEVEL_TABLES)) expect(tables).not.toContain(later);
    const columns = CREWFLOW_STANDARD_OBJECT_DEFINITIONS_0_6.standard.flatMap((o) => o.fields.map((f) => `${o.table}.${f.column}`));
    for (const level28 of ['attendance.offline_recorded', 'attendance.clock_in_time_source', 'shift_assignment.check_in_offline', 'venue.offline_attendance_enabled']) {
      expect(columns).not.toContain(level28);
    }
  });

  it('the current definitions are a superset (level 28 added objects and columns, removed none)', () => {
    const current = new Map(CREWFLOW_STANDARD_OBJECT_DEFINITIONS.standard.map((o) => [o.table, new Set(o.fields.map((f) => f.column))]));
    for (const o of CREWFLOW_STANDARD_OBJECT_DEFINITIONS_0_6.standard) {
      for (const f of o.fields) expect(current.get(o.table)?.has(f.column)).toBe(true);
    }
  });

  it('both SyncStandardObjects commands are data-only metadata writers; 0.8.0 runs after level 28', () => {
    expect([SYNC_STANDARD_OBJECTS.name, SYNC_STANDARD_OBJECTS.writesWorkspaceMetadata, SYNC_STANDARD_OBJECTS.structure]).toEqual(['SyncStandardObjects', true, undefined]);
    expect([SYNC_STANDARD_OBJECTS_0_8.name, SYNC_STANDARD_OBJECTS_0_8.writesWorkspaceMetadata, SYNC_STANDARD_OBJECTS_0_8.structure]).toEqual(['SyncStandardObjects', true, undefined]);
    expect(SYNC_STANDARD_OBJECTS_0_8.timestamp).toBeGreaterThan(1786723530000);
  });
});
