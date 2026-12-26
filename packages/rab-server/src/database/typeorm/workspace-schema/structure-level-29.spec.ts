import { composeServerPathTemplateLevel28 } from './structure-level-28';
import { composeServerPathTemplateLevel29, LEVEL_29_WORKSPACES_SQL } from './structure-level-29';
import { SERVER_PATH_SENTINEL_SCHEMA } from './v1/server-path-template';
import {
  STAFF_WRITE_GUARD,
  staffWriteGuardTriggerSql,
  workspaceStaffWriteGuardSql,
} from '../../../engine/core-modules/upgrade/upgrade-commands/0-8/staff-write-guard';
import { WORKSPACE_UPGRADE_COMMANDS } from '../../../engine/core-modules/upgrade/upgrade-commands/registry';
import { codeWorkspaceStructureLevel, declaredProvisionLiterals } from '../../../engine/core-modules/upgrade/workspace-structure-level';

/** ATT-REF-01 (NEW SQL): the staff write guard on every workspace copy, structure level 29, statically. Behaviour: ws-staff-write-guard.integration.spec.ts. */
describe('staff write guard in workspace schemas (structure level 29)', () => {
  const W = 'workspace_0123456789abcdef0123456789abcdef';

  it('the command is the core trigger statement for its own schema (the same core function); nothing else', () => {
    const sql = workspaceStaffWriteGuardSql(W);
    expect(sql).toBe(staffWriteGuardTriggerSql(W));
    for (const t of ['shift_assignment', 'shift', 'venue', 'shift_report']) {
      expect(sql).toContain(`CREATE TRIGGER staff_write_guard BEFORE INSERT OR UPDATE OR DELETE ON "${W}".${t} FOR EACH ROW EXECUTE FUNCTION core.staff_write_guard();`);
      expect(sql).toContain(`t.tgrelid = '"${W}".${t}'::pg_catalog.regclass AND t.tgname = 'staff_write_guard'`);
    }
    expect(sql.match(/CREATE TRIGGER/g)).toHaveLength(4);
    expect(sql).not.toMatch(/\b(GRANT|REVOKE|DROP|INSERT INTO|DELETE FROM|POLICY|ALTER)\b|UPDATE\s+"/);
    expect(sql).not.toMatch(/CREATE (OR REPLACE )?FUNCTION/);
    expect([...sql.matchAll(/workspace_[0-9a-f]{32}/g)].every((m) => m[0] === W)).toBe(true);
  });

  it('refuses anything but a validated workspace schema name (core included: the core copies are their own migration)', () => {
    for (const bad of ['core', 'public', 'workspace_0123', `${W}; DROP TABLE x`, `"${W}"`]) {
      expect(() => workspaceStaffWriteGuardSql(bad)).toThrow('Invalid workspace schema');
    }
  });

  it('the level-29 template is the level-28 template plus exactly the command statement', () => {
    const t28 = composeServerPathTemplateLevel28();
    const t29 = composeServerPathTemplateLevel29();
    expect(t29.startsWith(t28)).toBe(true);
    expect(t29.slice(t28.length)).toBe(`;\n${workspaceStaffWriteGuardSql(SERVER_PATH_SENTINEL_SCHEMA)}`);
    expect(t29).not.toMatch(/\$(template|provision)\$/);
  });

  it('release 0.8.0 registers it as level 29, after the sync, additive (no drop), with its provision literal mapped to 29 and a v2 fingerprint per major', () => {
    // #334 L4: level 30 (VenueManagerStaffWorkerScan, one policy) and the speed sweep's level 31 (WorkspaceScanIndexes) follow it
    // in the same bucket.
    const list = WORKSPACE_UPGRADE_COMMANDS['0-8']!;
    expect(list.indexOf(STAFF_WRITE_GUARD)).toBe(2);
    expect(codeWorkspaceStructureLevel()).toBeGreaterThanOrEqual(29);
    expect(STAFF_WRITE_GUARD).toMatchObject({ kind: 'workspace', name: 'StaffWriteGuard', timestamp: 1786723620000 });
    expect(STAFF_WRITE_GUARD.structure).toMatchObject({ level: 29, provisionFunctionLiteral: 'db:provision_workspace@WorkspaceStaffWriteGuard1786723620000' });
    expect(STAFF_WRITE_GUARD.structure?.mayDrop).toBeUndefined();
    expect(declaredProvisionLiterals()['db:provision_workspace@WorkspaceStaffWriteGuard1786723620000']).toBe(29);
    const fps = STAFF_WRITE_GUARD.structure!.fingerprints;
    expect(Object.keys(fps).sort()).toEqual(['16', '17', '18']);
    for (const v of Object.values(fps)) expect(v).toMatch(/^[0-9a-f]{64}$/);
  });

  it('the down() guard reads the catalog only and counts workspace schemas whose guarded tables carry the trigger', () => {
    expect(LEVEL_29_WORKSPACES_SQL).toMatch(/^SELECT /);
    expect(LEVEL_29_WORKSPACES_SQL).not.toMatch(/\b(INSERT|UPDATE|DELETE|ALTER|DROP|CREATE)\b/);
    expect(LEVEL_29_WORKSPACES_SQL).toContain(`c.relname IN ('shift_assignment', 'shift', 'venue', 'shift_report')`);
    expect(LEVEL_29_WORKSPACES_SQL).toContain(`t.tgname = 'staff_write_guard'`);
    expect(LEVEL_29_WORKSPACES_SQL).toContain(`n.nspname ~ '^workspace_[0-9a-f]{32}$'`);
  });
});
