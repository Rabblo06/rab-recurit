import { VERIFY_WORKSPACE_SCHEMA_V1_LEVEL_22_SQL } from './structure-level-22';
import { composeServerPathTemplateLevel27 } from './structure-level-27';
import { composeServerPathTemplateLevel28, LEVEL_28_COUNTS, LEVEL_28_WORKSPACES_SQL, VERIFY_WORKSPACE_SCHEMA_V1_LEVEL_28_SQL } from './structure-level-28';
import { SERVER_PATH_SENTINEL_SCHEMA } from './v1/server-path-template';
import { WORKSPACE_STRUCTURE_LEVEL_TABLES, WORKSPACE_TABLES, WORKSPACE_TEMPLATE_TABLES } from './workspace-tables';
import {
  ATTENDANCE_BREAK_WRITE_GUARD_FUNCTION_SQL,
  ATTENDANCE_BREAKS_RECEIPTS,
  attendanceBreaksReceiptsPolicies,
  attendanceBreaksReceiptsSql,
  workspaceAttendanceBreaksReceiptsSql,
} from '../../../engine/core-modules/upgrade/upgrade-commands/0-8/attendance-breaks-receipts';
import { WORKSPACE_UPGRADE_COMMANDS } from '../../../engine/core-modules/upgrade/upgrade-commands/registry';
import { codeWorkspaceStructureLevel, declaredProvisionLiterals } from '../../../engine/core-modules/upgrade/workspace-structure-level';

/** M4 §13 PR 2 (DRAFT SQL): structure level 28, statically. Behaviour: (ws-)attendance-breaks-receipts.integration.spec.ts. */
describe('M4 §13 PR 2: attendance breaks and sync receipts (structure level 28)', () => {
  const W = 'workspace_0123456789abcdef0123456789abcdef';

  it('the workspace copy has no foreign key to core, binds both tables to the schema\'s own workspace id, and names only its own schema', () => {
    const sql = workspaceAttendanceBreaksReceiptsSql(W);
    expect(sql).not.toMatch(/REFERENCES core\./);
    expect(sql).toContain(`pg_catalog.substr('${W}', 11)`);
    expect(sql).toContain("'attendance_break_workspace_bound'");
    expect(sql).toContain("'attendance_sync_receipt_workspace_bound'");
    expect([...sql.matchAll(/workspace_[0-9a-f]{32}/g)].every((m) => m[0] === W)).toBe(true);
    expect(sql).not.toMatch(/\bDROP\b|DELETE FROM|TRUNCATE "/);
    expect(() => workspaceAttendanceBreaksReceiptsSql('core')).toThrow('Invalid workspace schema');
    expect(() => attendanceBreaksReceiptsSql('public')).toThrow('Invalid workspace schema');
  });

  it('the core copy keeps its core keys and has no workspace bound CHECK', () => {
    const sql = attendanceBreaksReceiptsSql('core');
    expect(sql).toContain('REFERENCES core.organisation(id) ON DELETE CASCADE');
    expect(sql).toContain('REFERENCES core."user"(id)');
    expect(sql).not.toContain('_workspace_bound');
  });

  it('every evidence key is RESTRICT (A.7); insert-only receipts have no UPDATE / DELETE policy; breaks have no DELETE policy', () => {
    const sql = workspaceAttendanceBreaksReceiptsSql(W);
    expect(sql).toContain(`attendance_break_attendance_id_fkey   FOREIGN KEY (attendance_id) REFERENCES "${W}".attendance(id) ON DELETE RESTRICT`);
    expect(sql).not.toMatch(/ON DELETE CASCADE/);
    const policies = attendanceBreaksReceiptsPolicies(W).map((p) => p.sql);
    expect(policies.filter((p) => p.includes('attendance_sync_receipt AS PERMISSIVE')).map((p) => /FOR (\w+)/.exec(p)![1])).toEqual(['SELECT', 'INSERT']);
    expect(policies.filter((p) => p.includes('attendance_break AS PERMISSIVE')).map((p) => /FOR (\w+)/.exec(p)![1])).toEqual(['SELECT', 'INSERT', 'UPDATE']);
    // The worker marker reads (SELECT) but never writes.
    for (const p of policies) expect(p.includes("'worker'")).toBe(/FOR SELECT/.test(p));
  });

  it('the level-28 template is the level-27 template plus exactly the command statements', () => {
    const t27 = composeServerPathTemplateLevel27();
    const t28 = composeServerPathTemplateLevel28();
    expect(t28.startsWith(t27)).toBe(true);
    expect(t28.slice(t27.length)).toBe(`;\n${workspaceAttendanceBreaksReceiptsSql(SERVER_PATH_SENTINEL_SCHEMA)}`);
    expect(t28).not.toMatch(/\$(template|provision)\$/);
  });

  it('release 0.8.0 registers it as level 28 (the first structure command of its 0-8 bucket, first), additive, with its provision literal mapped to 28; 0.7.0 does not', () => {
    // Item C (7c39cc0dd): 0.8.0's SyncStandardObjects (data, no structure) follows it in the same bucket; ATT-REF-01's level 29
    // (StaffWriteGuard, triggers only) follows, then #334 L4's level 30 (VenueManagerStaffWorkerScan, one policy), then the
    // speed sweep's level 31 (WorkspaceScanIndexes, three indexes).
    expect(WORKSPACE_UPGRADE_COMMANDS['0-8']!.map((c) => c.name)).toEqual(['AttendanceBreaksReceipts', 'SyncStandardObjects', 'StaffWriteGuard', 'VenueManagerStaffWorkerScan', 'WorkspaceScanIndexes']);
    expect(WORKSPACE_UPGRADE_COMMANDS['0-8']![0]).toBe(ATTENDANCE_BREAKS_RECEIPTS);
    expect(WORKSPACE_UPGRADE_COMMANDS['0-8']!.filter((c) => c.structure).map((c) => c.structure!.level)).toEqual([28, 29, 30, 31]);
    expect(WORKSPACE_UPGRADE_COMMANDS['0-7']).not.toContain(ATTENDANCE_BREAKS_RECEIPTS);
    expect(codeWorkspaceStructureLevel()).toBeGreaterThanOrEqual(28);
    expect(declaredProvisionLiterals()['db:provision_workspace@WorkspaceAttendanceBreaksReceipts1786723530000']).toBe(28);
    expect(ATTENDANCE_BREAKS_RECEIPTS.structure?.mayDrop).toBeUndefined();
  });

  it('WORKSPACE_TABLES = the 21 template tables + the two level-28 tables; the template list is unchanged', () => {
    expect(WORKSPACE_TEMPLATE_TABLES).toHaveLength(21);
    expect([...WORKSPACE_TABLES]).toEqual([...WORKSPACE_TEMPLATE_TABLES, ...Object.keys(WORKSPACE_STRUCTURE_LEVEL_TABLES)]);
    expect(LEVEL_28_COUNTS.tables).toBe(WORKSPACE_TABLES.length);
  });

  it('the verify body differs from level 22 only in the counts it accepts; below 28 the old rules are kept verbatim', () => {
    for (const kept of [
      "IF v_idx NOT IN (90, 94, 100) THEN RETURN 'index count'; END IF;",
      "IF v_pol NOT IN (39, 41, 42) THEN RETURN 'policy count'; END IF;",
      "IF v_idx <> (CASE WHEN v_mv >= 17 THEN 100 WHEN v_mv = 16 THEN 94 ELSE 90 END) THEN RETURN 'index count'; END IF;",
      "IF v_pol <> (CASE WHEN v_mv >= 21 THEN 42 WHEN v_mv >= 18 THEN 41 ELSE 39 END) THEN RETURN 'policy count'; END IF;",
      "RETURN 'workspace CHECK value or NULL exclusion';",
      "RETURN 'user_note workspace_id NOT NULL';",
    ]) {
      expect(VERIFY_WORKSPACE_SCHEMA_V1_LEVEL_22_SQL).toContain(kept);
      expect(VERIFY_WORKSPACE_SCHEMA_V1_LEVEL_28_SQL).toContain(kept);
    }
    expect(VERIFY_WORKSPACE_SCHEMA_V1_LEVEL_28_SQL).toContain('WHEN v_l28 THEN ARRAY[62] WHEN coalesce(v_mv, 0) = 0 THEN ARRAY[128, 56] WHEN v_mv >= 22 THEN ARRAY[56] ELSE ARRAY[128] END');
    expect(VERIFY_WORKSPACE_SCHEMA_V1_LEVEL_28_SQL).toContain("IF v_idx <> 114 THEN RETURN 'index count'; END IF;");
    expect(VERIFY_WORKSPACE_SCHEMA_V1_LEVEL_28_SQL).toContain("IF v_pol <> 47 THEN RETURN 'policy count'; END IF;");
    expect(VERIFY_WORKSPACE_SCHEMA_V1_LEVEL_28_SQL).toContain('v_l28 := coalesce(v_mv, 0) >= 28 OR (coalesce(v_mv, 0) = 0 AND v_n = 23);');
  });

  it('the break write guard checks the row count after EXECUTE (never FOUND), is NULL-safe, and locks the attendance FOR SHARE (re-review of #353)', () => {
    const fn = ATTENDANCE_BREAK_WRITE_GUARD_FUNCTION_SQL;
    expect(fn).toContain('FOR SHARE OF a');
    expect(fn).toContain('GET DIAGNOSTICS v_n = ROW_COUNT;');
    expect(fn).toContain('IF v_n IS DISTINCT FROM 1 THEN');
    expect(fn).not.toMatch(/IF (NOT )?FOUND/);
    expect(fn).not.toMatch(/IF NOT v\./);
    expect(fn).toContain("v_window := NEW.end_source = 'staff' OR (NEW.end_source = 'clock_out' AND v.manager IS NOT TRUE);");
    expect(fn).toContain("NEW.started_at >= coalesce(v.clock_out_at, 'infinity'::timestamptz)");
  });

  it('the down() guard reads the catalog only', () => {
    expect(LEVEL_28_WORKSPACES_SQL).toMatch(/^SELECT /);
    expect(LEVEL_28_WORKSPACES_SQL).not.toMatch(/\b(INSERT|UPDATE|DELETE|ALTER|DROP|CREATE)\b/);
  });
});
