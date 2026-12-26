import { Client } from 'pg';

import { EXPECTED_WORKSPACE_FINGERPRINTS } from './v1/expected-fingerprints';
import { checkWorkspaceSchemaDrift } from './workspace-schema-drift';
import { codeWorkspaceStructureLevel } from '../../../engine/core-modules/upgrade/workspace-structure-level';
import { WORKSPACE_SCAN_INDEXES, WORKSPACE_SCAN_INDEXES_STATE_SQL, workspaceIndexDefinition } from '../../../engine/core-modules/upgrade/upgrade-commands/0-8/workspace-scan-indexes';
import { selectWorkspaceFingerprintMajorForUnitTests } from '../../../__tests__/helpers/workspace-fingerprint-major';

// The fake server below is PostgreSQL 16 (no default major: an unselected read throws).
selectWorkspaceFingerprintMajorForUnitTests(16);

/** Phase B: the drift detector reports a workspace above this code's newest module as AHEAD, never as OK. Fake client. */
type IndexRow = { name: string; present: boolean; valid: boolean | null; ready: boolean | null; def: string | null; owner: string | null };
const schemaOf = (id: string) => 'workspace_' + id.replace(/-/g, '');
/** The three level-31 indexes of a workspace as the catalog shows them when everything is right. */
const goodIndexes = (id: string): IndexRow[] =>
  WORKSPACE_SCAN_INDEXES.map((i) => ({ name: i.name, present: true, valid: true, ready: true, def: `CREATE INDEX ${i.name} ${workspaceIndexDefinition(i, schemaOf(id))}`, owner: 'crewflow' }));
const uuid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;

function fakeClient(rows: Array<{ id: string; status: string; version: number; fingerprint: string | null; indexes?: IndexRow[] }>): Client {
  return {
    query: async (sql: string, params?: unknown[]) => {
      if (sql.includes('core.worker_list_workspaces')) return { rows: rows.map((r) => ({ workspace_id: r.id, organisation_id: `org-${r.id}` })) };
      if (sql === WORKSPACE_SCAN_INDEXES_STATE_SQL) {
        const r = rows.find((x) => schemaOf(x.id) === params?.[0])!;
        return { rows: r.indexes ?? goodIndexes(r.id) };
      }
      if (sql.includes('count(*)::int AS n FROM core.workspace_schema_registry')) return { rows: [{ n: 1 }] };
      if (sql.includes('core.record_workspace_schema_drift')) {
        const r = rows.find((x) => x.id === params?.[0])!;
        return { rows: [{ r_status: r.status, r_detail: null, r_module_version: r.version, r_fingerprint: r.fingerprint }] };
      }
      return { rows: [] };
    },
  } as unknown as Client;
}

describe('checkWorkspaceSchemaDrift: AHEAD (Phase B schema-version compatibility; Part D structure level)', () => {
  it('counts a workspace at the code structure level as OK, one above it as AHEAD, one below as BEHIND (20 included, since level 21)', async () => {
    const L = codeWorkspaceStructureLevel();
    expect(L).toBeGreaterThanOrEqual(21);
    const result = await checkWorkspaceSchemaDrift(
      fakeClient([
        { id: uuid(1), status: 'OK', version: L, fingerprint: 'a'.repeat(64) },
        { id: uuid(2), status: 'OK', version: L + 1, fingerprint: 'f'.repeat(64) },
        { id: uuid(3), status: 'OK', version: 20, fingerprint: EXPECTED_WORKSPACE_FINGERPRINTS[20] ?? null },
        { id: uuid(4), status: 'OK', version: 15, fingerprint: EXPECTED_WORKSPACE_FINGERPRINTS[15] ?? null },
      ]),
    );
    expect(result.ok).toBe(1);
    expect(result.findings).toEqual([
      { workspaceId: uuid(2), status: 'AHEAD', moduleVersion: L + 1, detail: `module ${L + 1} is above this code's ${L}` },
      { workspaceId: uuid(3), status: 'BEHIND', moduleVersion: 20, detail: `module 20 of ${L}` },
      { workspaceId: uuid(4), status: 'BEHIND', moduleVersion: 15, detail: `module 15 of ${L}` },
    ]);
  });
});

describe('checkWorkspaceSchemaDrift: every level-31 workspace has every scan index, VALID (SW-4/5/6, owner 2026-12-18)', () => {
  it('reports a missing, INVALID, redefined or foreign-owned index as DRIFTED; a workspace below 31 is not asked', async () => {
    const L = codeWorkspaceStructureLevel();
    expect(L).toBeGreaterThanOrEqual(31);
    const good = goodIndexes(uuid(11));
    const result = await checkWorkspaceSchemaDrift(
      fakeClient([
        { id: uuid(10), status: 'OK', version: L, fingerprint: 'a'.repeat(64) },
        { id: uuid(11), status: 'OK', version: L, fingerprint: 'a'.repeat(64), indexes: [{ ...good[0]!, valid: false }, good[1]!, { ...good[2]!, present: false }] },
        { id: uuid(12), status: 'OK', version: L, fingerprint: 'a'.repeat(64), indexes: goodIndexes(uuid(12)).map((r, i) => (i === 1 ? { ...r, owner: 'crewflow_owner' } : r)) },
        { id: uuid(13), status: 'OK', version: 30, fingerprint: 'a'.repeat(64), indexes: [] },
      ]),
    );
    expect(result.ok).toBe(1);
    expect(result.findings).toEqual([
      { workspaceId: uuid(11), status: 'DRIFTED', moduleVersion: L, detail: 'index shift_live_ends_idx INVALID (a failed concurrent build); index shift_cancelled_idx missing' },
      { workspaceId: uuid(12), status: 'DRIFTED', moduleVersion: L, detail: 'index job_offer_owner_active_idx is owned by crewflow_owner, not crewflow' },
      { workspaceId: uuid(13), status: 'BEHIND', moduleVersion: 30, detail: `module 30 of ${L}` },
    ]);
  });
});
