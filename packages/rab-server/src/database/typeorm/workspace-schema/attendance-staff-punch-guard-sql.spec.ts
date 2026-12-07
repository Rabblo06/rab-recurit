import { createHash } from 'node:crypto';

import {
  ATTENDANCE_STAFF_PUNCH_GUARD_BODY_MD5,
  CORE_STAFF_PUNCH_GUARD_FUNCTION_SQL,
  CORE_STAFF_PUNCH_GUARD_TRIGGER_SQL,
  coreStaffPunchGuardProblems,
} from './attendance-staff-punch-guard-sql';
import {
  ATTENDANCE_STAFF_CLOCK_OUT_COLUMNS,
  ATTENDANCE_STAFF_PUNCH_GUARD_FUNCTION_SQL,
  ATTENDANCE_STAFF_PUNCH_TOLERANCE_SECONDS,
  attendanceStaffPunchGuardBody,
  attendanceStaffPunchGuardTriggerDownSql,
  attendanceStaffPunchGuardTriggerSql,
} from '../../../engine/core-modules/upgrade/upgrade-commands/0-7/attendance-staff-punch-guard';
import { WORKSPACE_UPGRADE_COMMANDS } from '../../../engine/core-modules/upgrade/upgrade-commands/registry';
import { SEMANTIC_GOLDEN_PG16 } from '../../posture-drift/semantic-golden.pg16';
import { SEMANTIC_GOLDEN_PG17 } from '../../posture-drift/semantic-golden.pg17';
import { SEMANTIC_GOLDEN_PG18 } from '../../posture-drift/semantic-golden.pg18';

/** ATT-GUARD (DRAFT SQL): the attendance staff-punch guard, statically. Behaviour: attendance-staff-punch-guard.integration.spec.ts. */
describe('ATT-GUARD: core.attendance_staff_punch_guard()', () => {
  const W = 'workspace_0123456789abcdef0123456789abcdef';
  const fn = { owner: 'crewflow', definer: false, config: 'search_path=pg_catalog, pg_temp', body_md5: ATTENDANCE_STAFF_PUNCH_GUARD_BODY_MD5, public_execute: false, app_execute: false };
  const trg = { name: 'attendance_staff_punch_guard', enabled: 'O', tgtype: 31, fn: 'core.attendance_staff_punch_guard()' };

  it('an INVOKER plpgsql function with a pinned search_path; no grant, policy, table or DROP in it', () => {
    const sql = ATTENDANCE_STAFF_PUNCH_GUARD_FUNCTION_SQL;
    expect(sql.startsWith('CREATE FUNCTION core.attendance_staff_punch_guard()\nRETURNS trigger\nLANGUAGE plpgsql\nSET search_path = pg_catalog, pg_temp\nAS $guard$\n')).toBe(true);
    expect(sql).not.toMatch(/SECURITY DEFINER|\b(GRANT|REVOKE|DROP|POLICY|ALTER|TRUNCATE)\b/);
    // Owner roles and superusers pass, exactly as core.owner_login_grant_parity_guard() does.
    expect(sql).toContain(`IF current_user IN ('crewflow'::name, 'rab_secure_owner'::name)`);
    // The only dynamic SQL names the trigger's own schema with %I (never a value).
    const formats = [...sql.matchAll(/pg_catalog\.format\('(?:[^']|'')*', ([A-Z_]+)\)/g)];
    expect(formats).toHaveLength(4);
    for (const m of formats) expect(m[1]).toBe('TG_TABLE_SCHEMA');
    expect(sql.match(/\bEXECUTE pg_catalog\.format\(/g)).toHaveLength(4);
    expect([...sql.matchAll(/%I\./g)]).toHaveLength(4);
    // Every column the clock-out may change is in the allow-list, and nothing that decides pay hours other than its own clock_out_at / worked_minutes.
    expect(sql).toContain(`ARRAY[${ATTENDANCE_STAFF_CLOCK_OUT_COLUMNS.map((c) => `'${c}'`).join(', ')}]`);
    for (const frozen of ['clock_in_at', 'break_minutes', 'clock_in_method', 'clock_out_by', 'staff_profile_id', 'shift_assignment_id', 'post_shift_completed_at']) {
      expect(ATTENDANCE_STAFF_CLOCK_OUT_COLUMNS as readonly string[]).not.toContain(frozen);
    }
    // ±120 s against the database clock, reported as 23514 attendance_staff_punch_window.
    expect(ATTENDANCE_STAFF_PUNCH_TOLERANCE_SECONDS).toBe(120);
    expect(sql.match(/<= 120, false\) THEN/g)).toHaveLength(2);
    expect(sql.match(/CONSTRAINT = 'attendance_staff_punch_window'/g)).toHaveLength(2);
    // Every decision is fail-closed: a NULL comparison never admits a write.
    expect(sql.match(/IF NOT coalesce\(/g)).toHaveLength(4);
  });

  it('the stored body (prosrc) is the text between the $guard$ markers; its md5 is pinned by the semantic goldens', () => {
    const body = attendanceStaffPunchGuardBody();
    expect(body.startsWith('\nDECLARE\n')).toBe(true);
    expect(body.endsWith('\nEND\n')).toBe(true);
    expect(ATTENDANCE_STAFF_PUNCH_GUARD_BODY_MD5).toBe(createHash('md5').update(body).digest('hex'));
    const semantic = createHash('md5').update(`${body}|`).digest('hex'); // semantic-posture.ts: md5(prosrc || '|' || sqlbody)
    for (const g of [SEMANTIC_GOLDEN_PG16, SEMANTIC_GOLDEN_PG17, SEMANTIC_GOLDEN_PG18]) {
      expect(g.filter((l) => l.startsWith('function|attendance_staff_punch_guard('))).toEqual([
        `function|attendance_staff_punch_guard()|owner=crewflow|definer=false|lang=plpgsql|vol=v|strict=false|leakproof=false|config=search_path=pg_catalog, pg_temp|body=${semantic}`,
      ]);
      // def= md5(tgtype 31 = ROW BEFORE INSERT/DELETE/UPDATE | no columns | no WHEN | not deferrable | args | transition tables).
      expect(g.filter((l) => l.startsWith('trigger|attendance|attendance_staff_punch_guard|'))).toEqual([
        `trigger|attendance|attendance_staff_punch_guard|enabled=O|core.attendance_staff_punch_guard()|def=${createHash('md5').update('31|-|-|false|false||-|-').digest('hex')}`,
      ]);
    }
  });

  it('one DO block creating the ROW BEFORE INSERT OR UPDATE OR DELETE trigger on its own schema only when missing', () => {
    const sql = attendanceStaffPunchGuardTriggerSql(W);
    expect(sql).toBe(`DO $staff_punch_guard$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_trigger t WHERE t.tgrelid = '"${W}".attendance'::pg_catalog.regclass AND t.tgname = 'attendance_staff_punch_guard') THEN
    CREATE TRIGGER attendance_staff_punch_guard BEFORE INSERT OR UPDATE OR DELETE ON "${W}".attendance FOR EACH ROW EXECUTE FUNCTION core.attendance_staff_punch_guard();
  END IF;
END
$staff_punch_guard$`);
    expect(attendanceStaffPunchGuardTriggerSql('core')).toBe(sql.split(W).join('core'));
    expect(() => attendanceStaffPunchGuardTriggerSql('public')).toThrow('Invalid workspace schema');
    expect(() => attendanceStaffPunchGuardTriggerDownSql('workspace_x')).toThrow('Invalid workspace schema');
    expect(attendanceStaffPunchGuardTriggerDownSql('core')).toBe('DROP TRIGGER IF EXISTS attendance_staff_punch_guard ON "core".attendance');
  });

  it('the end-state check accepts exactly the reviewed function and trigger', () => {
    expect(coreStaffPunchGuardProblems([fn], [trg])).toEqual([]);
    expect(coreStaffPunchGuardProblems([], [trg])).toEqual([expect.stringContaining('missing')]);
    expect(coreStaffPunchGuardProblems([fn], [])).toEqual([expect.stringContaining('trigger attendance_staff_punch_guard missing')]);
    expect(coreStaffPunchGuardProblems([{ ...fn, owner: 'crewflow_owner' }], [trg])).toHaveLength(1);
    expect(coreStaffPunchGuardProblems([{ ...fn, definer: true }], [trg])).toHaveLength(1);
    expect(coreStaffPunchGuardProblems([{ ...fn, config: null }], [trg])).toHaveLength(1);
    expect(coreStaffPunchGuardProblems([{ ...fn, body_md5: '0'.repeat(32) }], [trg])).toHaveLength(1);
    expect(coreStaffPunchGuardProblems([{ ...fn, public_execute: true }], [trg])).toHaveLength(1);
    expect(coreStaffPunchGuardProblems([{ ...fn, app_execute: true }], [trg])).toHaveLength(1);
    expect(coreStaffPunchGuardProblems([fn], [{ ...trg, enabled: 'D' }])).toHaveLength(1);
    expect(coreStaffPunchGuardProblems([fn], [{ ...trg, tgtype: 23 }])).toHaveLength(1);
    expect(coreStaffPunchGuardProblems([fn], [{ ...trg, fn: 'core.other()' }])).toHaveLength(1);
  });

  it('the migration checks read the catalog only; no workspace command is registered by this change', () => {
    for (const q of [CORE_STAFF_PUNCH_GUARD_FUNCTION_SQL, CORE_STAFF_PUNCH_GUARD_TRIGGER_SQL]) {
      expect(q).toMatch(/^SELECT /);
      expect(q.replace(/'EXECUTE'/g, '')).not.toMatch(/\b(INSERT|UPDATE|DELETE|ALTER|DROP|CREATE|EXECUTE)\b/);
    }
    for (const commands of Object.values(WORKSPACE_UPGRADE_COMMANDS)) for (const c of commands) expect(c.name).not.toMatch(/punch/i);
  });
});
