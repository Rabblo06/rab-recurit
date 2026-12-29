import { LEVEL_28_COUNTS, VERIFY_WORKSPACE_SCHEMA_V1_LEVEL_28_SQL } from './structure-level-28';
import { composeServerPathTemplateLevel29 } from './structure-level-29';
import {
  composeServerPathTemplateLevel30,
  LEVEL_30_COUNTS,
  LEVEL_30_WORKSPACES_SQL,
  VERIFY_WORKSPACE_SCHEMA_V1_BEFORE_LEVEL_30_SQL,
  VERIFY_WORKSPACE_SCHEMA_V1_LEVEL_30_SQL,
} from './structure-level-30';
import { SERVER_PATH_SENTINEL_SCHEMA } from './v1/server-path-template';
import {
  VENUE_MANAGER_STAFF_WORKER_SCAN,
  VENUE_MANAGER_STAFF_WORKER_SCAN_USING,
  venueManagerStaffWorkerScanDownSql,
  venueManagerStaffWorkerScanPolicySql,
  venueManagerStaffWorkerScanProblems,
  venueManagerStaffWorkerScanSql,
  workspaceVenueManagerStaffWorkerScanSql,
} from '../../../engine/core-modules/upgrade/upgrade-commands/0-8/venue-manager-staff-worker-scan';
import { WORKSPACE_UPGRADE_COMMANDS } from '../../../engine/core-modules/upgrade/upgrade-commands/registry';
import { codeWorkspaceStructureLevel, declaredProvisionLiterals } from '../../../engine/core-modules/upgrade/workspace-structure-level';

/**
 * #334 L4 (owner-approved policy SQL, §72): the worker-only venue_manager_staff read, structure level 30, statically. Behaviour:
 * ws-venue-manager-staff-worker-scan.integration.spec.ts (server) and replacement-staff-workflow.integration.spec.ts (worker).
 */
describe('venue_manager_staff_worker_scan (core + structure level 30)', () => {
  const W = 'workspace_0123456789abcdef0123456789abcdef';
  // The owner-approved text (§72), byte for byte, with <schema> substituted.
  const approved = (schema: string) =>
    `CREATE POLICY venue_manager_staff_worker_scan ON ${schema}.venue_manager_staff AS PERMISSIVE FOR SELECT TO PUBLIC\n` +
    `  USING ((current_setting('rab.actor_type'::text, true) = 'worker'::text) AND (organisation_id = core.current_org()) AND (workspace_id = core.current_workspace()))`;

  it('the policy statement is the owner-approved text byte for byte, for core and a workspace schema', () => {
    expect(venueManagerStaffWorkerScanPolicySql('core')).toBe(approved('core'));
    expect(venueManagerStaffWorkerScanPolicySql(W)).toBe(approved(W));
    expect(VENUE_MANAGER_STAFF_WORKER_SCAN_USING).toBe(approved('core').split('\n  USING ')[1]);
  });

  it('the command creates exactly that policy, only when missing; nothing else (no grant, drop, write or other DDL)', () => {
    const sql = workspaceVenueManagerStaffWorkerScanSql(W);
    expect(sql).toBe(venueManagerStaffWorkerScanSql(W));
    expect(sql).toContain(`${approved(W)};\n`);
    expect(sql).toContain(`p.polrelid = '${W}.venue_manager_staff'::pg_catalog.regclass`);
    expect(sql).toContain(`AND p.polname = 'venue_manager_staff_worker_scan'`);
    expect(sql.match(/CREATE POLICY/g)).toHaveLength(1);
    expect(sql).not.toMatch(/\b(GRANT|REVOKE|DROP|INSERT INTO|DELETE FROM|ALTER|TRIGGER|FUNCTION)\b|UPDATE\s+/);
    expect([...sql.matchAll(/workspace_[0-9a-f]{32}/g)].every((m) => m[0] === W)).toBe(true);
    expect(venueManagerStaffWorkerScanSql('core')).toContain(`${approved('core')};\n`);
    expect(venueManagerStaffWorkerScanDownSql('core')).toBe('DROP POLICY IF EXISTS venue_manager_staff_worker_scan ON core.venue_manager_staff');
  });

  it('refuses anything but core or a validated workspace schema name (the workspace command refuses core too)', () => {
    for (const bad of ['public', 'workspace_0123', `${W}; DROP TABLE x`, `"${W}"`, 'CORE']) {
      expect(() => venueManagerStaffWorkerScanPolicySql(bad)).toThrow('Invalid workspace schema');
      expect(() => venueManagerStaffWorkerScanSql(bad)).toThrow('Invalid workspace schema');
      expect(() => venueManagerStaffWorkerScanDownSql(bad)).toThrow('Invalid workspace schema');
    }
    expect(() => workspaceVenueManagerStaffWorkerScanSql('core')).toThrow('Invalid workspace schema');
  });

  it('the end-state check accepts only the approved shape, exactly once', () => {
    const ok = { permissive: true, cmd: 'r', to_public: true, no_check: true, using_expr: VENUE_MANAGER_STAFF_WORKER_SCAN_USING };
    expect(venueManagerStaffWorkerScanProblems([ok])).toEqual([]);
    expect(venueManagerStaffWorkerScanProblems([])).toHaveLength(1);
    expect(venueManagerStaffWorkerScanProblems([ok, ok])).toHaveLength(1);
    for (const bad of [{ permissive: false }, { cmd: '*' }, { to_public: false }, { no_check: false }, { using_expr: 'true' }, { using_expr: null }]) {
      expect(venueManagerStaffWorkerScanProblems([{ ...ok, ...bad }])).toHaveLength(1);
    }
  });

  it('the level-30 template is the level-29 template plus exactly the command statement', () => {
    const t29 = composeServerPathTemplateLevel29();
    const t30 = composeServerPathTemplateLevel30();
    expect(t30.startsWith(t29)).toBe(true);
    expect(t30.slice(t29.length)).toBe(`;\n${workspaceVenueManagerStaffWorkerScanSql(SERVER_PATH_SENTINEL_SCHEMA)}`);
    expect(t30).not.toMatch(/\$(template|provision)\$/);
  });

  it('the verify body differs from level 28 in the one policy-count line: 48 at 30+, 47 at 28..29, either with no visible version', () => {
    expect(LEVEL_30_COUNTS).toEqual({ ...LEVEL_28_COUNTS, policies: 48 });
    const old = "        IF v_pol <> 47 THEN RETURN 'policy count'; END IF;";
    const neu = "        IF v_pol <> ALL (CASE WHEN coalesce(v_mv, 0) = 0 THEN ARRAY[47, 48] WHEN v_mv >= 30 THEN ARRAY[48] ELSE ARRAY[47] END) THEN RETURN 'policy count'; END IF;";
    expect(VERIFY_WORKSPACE_SCHEMA_V1_LEVEL_28_SQL.split(old)).toHaveLength(2);
    expect(VERIFY_WORKSPACE_SCHEMA_V1_LEVEL_30_SQL).toBe(VERIFY_WORKSPACE_SCHEMA_V1_LEVEL_28_SQL.replace(old, neu));
    expect(VERIFY_WORKSPACE_SCHEMA_V1_LEVEL_30_SQL).not.toContain(old);
    expect(VERIFY_WORKSPACE_SCHEMA_V1_BEFORE_LEVEL_30_SQL).toBe(VERIFY_WORKSPACE_SCHEMA_V1_LEVEL_28_SQL);
  });

  it('release 0.8.0 registers it as level 30, additive (no drop), with its provision literal mapped to 30 and a fingerprint per major', () => {
    // The speed sweep's level 31 (WorkspaceScanIndexes, three indexes) follows it in the same bucket.
    const list = WORKSPACE_UPGRADE_COMMANDS['0-8']!;
    expect(list.indexOf(VENUE_MANAGER_STAFF_WORKER_SCAN)).toBe(3);
    expect(codeWorkspaceStructureLevel()).toBeGreaterThanOrEqual(30);
    expect(VENUE_MANAGER_STAFF_WORKER_SCAN).toMatchObject({ kind: 'workspace', name: 'VenueManagerStaffWorkerScan', timestamp: 1786724010000 });
    expect(VENUE_MANAGER_STAFF_WORKER_SCAN.structure).toMatchObject({ level: 30, provisionFunctionLiteral: 'db:provision_workspace@WorkspaceVenueManagerStaffWorkerScan1786724010000' });
    expect(VENUE_MANAGER_STAFF_WORKER_SCAN.structure?.mayDrop).toBeUndefined();
    expect(VENUE_MANAGER_STAFF_WORKER_SCAN.writesWorkspaceMetadata).toBeUndefined();
    expect(declaredProvisionLiterals()['db:provision_workspace@WorkspaceVenueManagerStaffWorkerScan1786724010000']).toBe(30);
    const fps = VENUE_MANAGER_STAFF_WORKER_SCAN.structure!.fingerprints;
    expect(Object.keys(fps).sort()).toEqual(['16', '17', '18']);
    for (const v of Object.values(fps)) expect(v).toMatch(/^[0-9a-f]{64}$/);
  });

  it('the down() guard reads the catalog only and counts workspace schemas whose venue_manager_staff carries the policy', () => {
    expect(LEVEL_30_WORKSPACES_SQL).toMatch(/^SELECT /);
    expect(LEVEL_30_WORKSPACES_SQL).not.toMatch(/\b(INSERT|UPDATE|DELETE|ALTER|DROP|CREATE)\b/);
    expect(LEVEL_30_WORKSPACES_SQL).toContain(`c.relname = 'venue_manager_staff'`);
    expect(LEVEL_30_WORKSPACES_SQL).toContain(`p.polname = 'venue_manager_staff_worker_scan'`);
    expect(LEVEL_30_WORKSPACES_SQL).toContain(`n.nspname ~ '^workspace_[0-9a-f]{32}$'`);
  });
});
