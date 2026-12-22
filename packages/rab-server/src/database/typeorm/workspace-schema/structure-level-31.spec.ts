import { composeServerPathTemplateLevel30, LEVEL_30_COUNTS, VERIFY_WORKSPACE_SCHEMA_V1_LEVEL_30_SQL } from './structure-level-30';
import {
  composeServerPathTemplateLevel31,
  LEVEL_31_COUNTS,
  LEVEL_31_WORKSPACES_SQL,
  VERIFY_WORKSPACE_SCHEMA_V1_BEFORE_LEVEL_31_SQL,
  VERIFY_WORKSPACE_SCHEMA_V1_LEVEL_31_SQL,
} from './structure-level-31';
import { SERVER_PATH_SENTINEL_SCHEMA } from './v1/server-path-template';
import {
  WORKSPACE_SCAN_INDEXES,
  WORKSPACE_SCAN_INDEXES_COMMAND,
  WORKSPACE_SCAN_INDEXES_STATE_SQL,
  workspaceIndexDefinition,
  workspaceScanIndexesDownSql,
  workspaceScanIndexesSql,
  workspaceScanIndexProblems,
} from '../../../engine/core-modules/upgrade/upgrade-commands/0-8/workspace-scan-indexes';
import { PUBLISHED_VERSION_STEPS } from '../../../engine/core-modules/upgrade/upgrade-commands/published-steps';
import { WORKSPACE_UPGRADE_COMMANDS } from '../../../engine/core-modules/upgrade/upgrade-commands/registry';
import { codeWorkspaceStructureLevel, declaredProvisionLiterals } from '../../../engine/core-modules/upgrade/workspace-structure-level';
import { CREWFLOW_PREVIOUS_VERSIONS } from '../../../engine/core-modules/upgrade/upgrade-version';

/**
 * Backend speed sweep SW-4 / SW-5 / SW-6 (owner-approved with corrections, 2026-12-18): the three workspace scan indexes,
 * structure level 31, statically. Behaviour: ws-scan-indexes.integration.spec.ts.
 */
describe('workspace scan indexes (structure level 31)', () => {
  const W = 'workspace_0123456789abcdef0123456789abcdef';

  it('the three owner-approved indexes, byte for byte: end-time key with a constant status filter, the dashboard count, the cancelled shifts', () => {
    expect(WORKSPACE_SCAN_INDEXES.map((i) => `CREATE INDEX ${i.name} ${workspaceIndexDefinition(i, W)}`)).toEqual([
      `CREATE INDEX shift_live_ends_idx ON ${W}.shift USING btree (ends_at) WHERE (status <> ALL (ARRAY['cancelled'::text, 'completed'::text]))`,
      `CREATE INDEX job_offer_owner_active_idx ON ${W}.job_offer USING btree (organisation_id, created_by) WHERE (status = ANY (ARRAY['pending'::text, 'staff_accepted'::text]))`,
      `CREATE INDEX shift_cancelled_idx ON ${W}.shift USING btree (id) WHERE (status = 'cancelled'::text)`,
    ]);
    // Owner correction 2026-12-18: never now() (or any time) in an index; the windows live in the queries.
    for (const i of WORKSPACE_SCAN_INDEXES) expect(i.definition).not.toMatch(/now\(|current_|clock_|statement_timestamp|interval|timestamp/i);
  });

  it('the command creates exactly those indexes, each only when missing, refuses an INVALID leftover, and does nothing else', () => {
    const sql = workspaceScanIndexesSql(W);
    for (const i of WORKSPACE_SCAN_INDEXES) {
      expect(sql).toContain(`    CREATE INDEX ${i.name} ${workspaceIndexDefinition(i, W)};\n`);
      expect(sql).toContain(`c.relname = '${i.name}' AND NOT i.indisvalid) THEN\n    RAISE EXCEPTION 'index ${i.name} is INVALID`);
    }
    expect(sql.match(/CREATE INDEX/g)).toHaveLength(3);
    expect(sql).not.toMatch(/\b(GRANT|REVOKE|DROP|INSERT INTO|DELETE FROM|ALTER|TRIGGER|FUNCTION|POLICY|UNIQUE|CONCURRENTLY)\b|UPDATE\s+/);
    expect([...sql.matchAll(/workspace_[0-9a-f]{32}/g)].every((m) => m[0] === W)).toBe(true);
    expect(workspaceScanIndexesDownSql(W)).toBe(WORKSPACE_SCAN_INDEXES.map((i) => `DROP INDEX IF EXISTS ${W}.${i.name}`).join(';\n'));
  });

  it('refuses anything but a validated workspace schema name', () => {
    for (const bad of ['core', 'public', 'workspace_0123', `${W}; DROP TABLE x`, `"${W}"`]) {
      expect(() => workspaceScanIndexesSql(bad)).toThrow('Invalid workspace schema');
      expect(() => workspaceScanIndexesDownSql(bad)).toThrow('Invalid workspace schema');
      expect(() => workspaceIndexDefinition(WORKSPACE_SCAN_INDEXES[0]!, bad)).toThrow('Invalid workspace schema');
    }
  });

  it('the drift read names exactly the three indexes, reads the catalog only, and the check accepts only all three, VALID, exact and owned by crewflow', () => {
    expect(WORKSPACE_SCAN_INDEXES_STATE_SQL).toContain(`ARRAY[${WORKSPACE_SCAN_INDEXES.map((i) => `'${i.name}'`).join(', ')}]::text[]`);
    expect(WORKSPACE_SCAN_INDEXES_STATE_SQL).not.toMatch(/\b(INSERT|UPDATE|DELETE|ALTER|DROP|CREATE)\b/);
    const ok = WORKSPACE_SCAN_INDEXES.map((i) => ({ name: i.name, present: true, valid: true, ready: true, def: `CREATE INDEX ${i.name} ${workspaceIndexDefinition(i, W)}`, owner: 'crewflow' }));
    expect(workspaceScanIndexProblems(W, ok)).toEqual([]);
    expect(workspaceScanIndexProblems(W, ok.slice(1))).toEqual(['index shift_live_ends_idx missing']);
    expect(workspaceScanIndexProblems(W, [{ ...ok[0]!, valid: false }, ok[1]!, ok[2]!])).toEqual(['index shift_live_ends_idx INVALID (a failed concurrent build)']);
    expect(workspaceScanIndexProblems(W, [{ ...ok[0]!, ready: false }, ok[1]!, ok[2]!])).toEqual(['index shift_live_ends_idx INVALID (a failed concurrent build)']);
    expect(workspaceScanIndexProblems(W, [ok[0]!, { ...ok[1]!, def: 'CREATE INDEX job_offer_owner_active_idx ON x' }, ok[2]!])).toEqual(['index job_offer_owner_active_idx has another definition']);
    expect(workspaceScanIndexProblems(W, [ok[0]!, ok[1]!, { ...ok[2]!, owner: 'crewflow_owner' }])).toEqual(['index shift_cancelled_idx is owned by crewflow_owner, not crewflow']);
  });

  it('the level-31 template is the level-30 template plus exactly the command statement', () => {
    const t30 = composeServerPathTemplateLevel30();
    const t31 = composeServerPathTemplateLevel31();
    expect(t31.startsWith(t30)).toBe(true);
    expect(t31.slice(t30.length)).toBe(`;\n${workspaceScanIndexesSql(SERVER_PATH_SENTINEL_SCHEMA)}`);
    expect(t31).not.toMatch(/\$(template|provision)\$/);
  });

  it('the verify body differs from level 30 in the one index-count line: 117 at 31+, 114 at 28..30, either with no visible version', () => {
    expect(LEVEL_31_COUNTS).toEqual({ ...LEVEL_30_COUNTS, indexes: 117 });
    const old = "        IF v_idx <> 114 THEN RETURN 'index count'; END IF;";
    const neu = "        IF v_idx <> ALL (CASE WHEN coalesce(v_mv, 0) = 0 THEN ARRAY[114, 117] WHEN v_mv >= 31 THEN ARRAY[117] ELSE ARRAY[114] END) THEN RETURN 'index count'; END IF;";
    expect(VERIFY_WORKSPACE_SCHEMA_V1_LEVEL_30_SQL.split(old)).toHaveLength(2);
    expect(VERIFY_WORKSPACE_SCHEMA_V1_LEVEL_31_SQL).toBe(VERIFY_WORKSPACE_SCHEMA_V1_LEVEL_30_SQL.replace(old, neu));
    expect(VERIFY_WORKSPACE_SCHEMA_V1_BEFORE_LEVEL_31_SQL).toBe(VERIFY_WORKSPACE_SCHEMA_V1_LEVEL_30_SQL);
  });

  it('release 0.8.0 (the next minor, not yet published) registers it as level 31, last, additive (no drop), concurrent, with its provision literal mapped to 31 and a fingerprint per major', () => {
    expect(CREWFLOW_PREVIOUS_VERSIONS).not.toContain('0.8.0');
    expect(PUBLISHED_VERSION_STEPS['0.8.0']).toContain('0.8.0_WorkspaceScanIndexes_1786724360000');
    const list = WORKSPACE_UPGRADE_COMMANDS['0-8']!;
    expect(list[list.length - 1]).toBe(WORKSPACE_SCAN_INDEXES_COMMAND);
    expect(codeWorkspaceStructureLevel()).toBe(31);
    expect(WORKSPACE_SCAN_INDEXES_COMMAND).toMatchObject({ kind: 'workspace', name: 'WorkspaceScanIndexes', timestamp: 1786724360000 });
    expect(WORKSPACE_SCAN_INDEXES_COMMAND.structure).toMatchObject({ level: 31, provisionFunctionLiteral: 'db:provision_workspace@WorkspaceScanIndexes1786724360000' });
    expect(WORKSPACE_SCAN_INDEXES_COMMAND.structure?.mayDrop).toBeUndefined();
    expect(WORKSPACE_SCAN_INDEXES_COMMAND.writesWorkspaceMetadata).toBeUndefined();
    expect(WORKSPACE_SCAN_INDEXES_COMMAND.concurrentIndexes).toBe(WORKSPACE_SCAN_INDEXES);
    expect(declaredProvisionLiterals()['db:provision_workspace@WorkspaceScanIndexes1786724360000']).toBe(31);
    const fps = WORKSPACE_SCAN_INDEXES_COMMAND.structure!.fingerprints;
    expect(Object.keys(fps).sort()).toEqual(['16', '17', '18']);
    for (const v of Object.values(fps)) expect(v).toMatch(/^[0-9a-f]{64}$/);
  });

  it('the down() guard reads the catalog only and counts workspace schemas carrying any level-31 index', () => {
    expect(LEVEL_31_WORKSPACES_SQL).toMatch(/^SELECT /);
    expect(LEVEL_31_WORKSPACES_SQL).not.toMatch(/\b(INSERT|UPDATE|DELETE|ALTER|DROP|CREATE)\b/);
    expect(LEVEL_31_WORKSPACES_SQL).toContain(`c.relname IN ('shift_live_ends_idx', 'job_offer_owner_active_idx', 'shift_cancelled_idx')`);
    expect(LEVEL_31_WORKSPACES_SQL).toContain(`n.nspname ~ '^workspace_[0-9a-f]{32}$'`);
  });
});
