import { createHash } from 'node:crypto';

import { ATTENDANCE_STAFF_PUNCH_GUARD_BODY_MD5, ATTENDANCE_STAFF_PUNCH_GUARD_OFFLINE_BODY_MD5 } from './attendance-staff-punch-guard-sql';
import {
  ATTENDANCE_STAFF_CLOCK_IN_COLUMNS,
  ATTENDANCE_STAFF_CLOCK_OUT_COLUMNS,
  ATTENDANCE_STAFF_PUNCH_GUARD_FUNCTION_SQL,
  attendanceStaffPunchGuardTriggerSql,
} from '../../../engine/core-modules/upgrade/upgrade-commands/0-7/attendance-staff-punch-guard';
import {
  ATTENDANCE_STAFF_CLOCK_IN_COLUMNS_OFFLINE,
  ATTENDANCE_STAFF_CLOCK_OUT_COLUMNS_OFFLINE,
  ATTENDANCE_STAFF_PUNCH_GUARD_BEFORE_OFFLINE_FUNCTION_SQL,
  ATTENDANCE_STAFF_PUNCH_GUARD_OFFLINE_FUNCTION_SQL,
  attendanceStaffPunchGuardOfflineBody,
} from '../../../engine/core-modules/upgrade/upgrade-commands/0-8/attendance-staff-punch-guard-offline';
import { ATTENDANCE_TIME_SOURCES, workspaceAttendanceBreaksReceiptsSql } from '../../../engine/core-modules/upgrade/upgrade-commands/0-8/attendance-breaks-receipts';

const W = 'workspace_0123456789abcdef0123456789abcdef';

describe('Decision 106: the staff punch guard knows the offline provenance columns (pure)', () => {
  const body = attendanceStaffPunchGuardOfflineBody();

  it('replaces the same function (owner, ACL and trigger kept); down() puts the #368 text back by REPLACE', () => {
    expect(ATTENDANCE_STAFF_PUNCH_GUARD_OFFLINE_FUNCTION_SQL.startsWith('CREATE OR REPLACE FUNCTION core.attendance_staff_punch_guard()\nRETURNS trigger\nLANGUAGE plpgsql\nSET search_path = pg_catalog, pg_temp\nAS $guard$')).toBe(true);
    expect(ATTENDANCE_STAFF_PUNCH_GUARD_OFFLINE_FUNCTION_SQL).not.toMatch(/SECURITY DEFINER/);
    expect(ATTENDANCE_STAFF_PUNCH_GUARD_BEFORE_OFFLINE_FUNCTION_SQL).toBe(ATTENDANCE_STAFF_PUNCH_GUARD_FUNCTION_SQL.replace('CREATE FUNCTION', 'CREATE OR REPLACE FUNCTION'));
    expect(ATTENDANCE_STAFF_PUNCH_GUARD_OFFLINE_BODY_MD5).toBe(createHash('md5').update(body).digest('hex'));
    expect(ATTENDANCE_STAFF_PUNCH_GUARD_OFFLINE_BODY_MD5).not.toBe(ATTENDANCE_STAFF_PUNCH_GUARD_BODY_MD5);
  });

  it('the allow-lists are the live ones plus exactly the provenance columns of each punch', () => {
    expect(ATTENDANCE_STAFF_CLOCK_IN_COLUMNS_OFFLINE).toEqual([...ATTENDANCE_STAFF_CLOCK_IN_COLUMNS, 'offline_recorded', 'clock_in_time_source', 'clock_in_claimed_at']);
    expect(ATTENDANCE_STAFF_CLOCK_OUT_COLUMNS_OFFLINE).toEqual([...ATTENDANCE_STAFF_CLOCK_OUT_COLUMNS, 'offline_recorded', 'clock_out_time_source', 'clock_out_claimed_at']);
    for (const c of [...ATTENDANCE_STAFF_CLOCK_IN_COLUMNS_OFFLINE, ...ATTENDANCE_STAFF_CLOCK_OUT_COLUMNS_OFFLINE]) expect(body).toContain(`'${c}'`);
  });

  it('uses only the time sources #353 declares, and never admits manager or an untrusted clock-out on a staff write', () => {
    for (const v of body.matchAll(/time_source (?:=|IN \() ?'([a-z_]+)'/g)) expect(ATTENDANCE_TIME_SOURCES).toContain(v[1]);
    expect(body).toContain(`IF NEW.clock_in_time_source = 'manager' THEN`);
    expect(body).toContain(`IF NEW.clock_out_time_source = 'manager' THEN`);
    expect(body).toContain(`IF NEW.clock_out_time_source = 'offline_untrusted' THEN`);
    expect(body).toContain(`NEW.clock_in_time_source IN ('offline_anchored', 'offline_untrusted')`);
    expect(body).toContain(`NEW.clock_out_time_source = 'offline_anchored' AND NEW.offline_recorded IS TRUE AND NEW.clock_out_claimed_at IS NOT NULL`);
  });

  it('D3, (a), (d), (e), (f): the schedule clamp, never in the future, sync at server time, the review gate, no way back', () => {
    expect(body).toContain("AND NEW.clock_in_at >= pg_catalog.date_trunc('milliseconds', v_start) AND NEW.clock_in_at <= v_end");
    expect(body).toContain('IF NEW.offline_recorded IS TRUE AND NOT coalesce(NEW.clock_out_at <= v_end, false) THEN');
    expect(body.match(/<= v_ts \+ pg_catalog\.make_interval\(secs => 120\)/g)).toHaveLength(4);
    expect(body).toContain('pg_catalog.abs(EXTRACT(EPOCH FROM (NEW.created_at - v_ts))) <= 120, false) THEN');
    expect(body).toContain('pg_catalog.abs(EXTRACT(EPOCH FROM (NEW.updated_at - v_ts))) <= 120, false) THEN');
    expect(body.match(/IF NOT coalesce\(NOT v_reviewed AND NOT v_finalised, false\) THEN/g)).toHaveLength(2);
    expect(body.match(/sa\.attendance_reviewed_at IS NOT NULL, EXISTS \(SELECT 1 FROM %I\.shift_report r WHERE r\.shift_id = s\.id AND r\.status = ''finalised''\)/g)).toHaveLength(2);
    expect(body).toContain('IF OLD.offline_recorded IS TRUE AND NEW.offline_recorded IS NOT TRUE THEN');
  });

  it('review F1 / F3 / narrowing / breaks: the venue offline flag, the derived times, the own confirmed booking, the break toggle', () => {
    expect(body.match(/v\.offline_attendance_enabled/g)).toHaveLength(2);
    expect(body.match(/IF NOT coalesce\(v_offline, false\) THEN\n\s+RAISE EXCEPTION 'attendance: offline attendance is not enabled at this venue' USING ERRCODE = '42501';/g)).toHaveLength(2);
    expect(body).toContain("AND pg_catalog.date_trunc('milliseconds', NEW.clock_in_at) = pg_catalog.date_trunc('milliseconds', GREATEST(NEW.clock_in_claimed_at, v_start))");
    expect(body).toContain("AND NEW.clock_in_at >= pg_catalog.date_trunc('milliseconds', v_start) AND NEW.clock_in_at <= v_end");
    expect(body).toContain('ELSE pg_catalog.abs(EXTRACT(EPOCH FROM (NEW.clock_in_at - v_ts))) <= 120 END');
    expect(body).toContain("AND pg_catalog.date_trunc('milliseconds', NEW.clock_out_at) = pg_catalog.date_trunc('milliseconds', LEAST(NEW.clock_out_claimed_at, v_end))");
    expect(body).toContain("WHERE sa.id = $1 AND sa.staff_profile_id = $2 AND sa.status = ''confirmed''', TG_TABLE_SCHEMA, TG_TABLE_SCHEMA, TG_TABLE_SCHEMA, TG_TABLE_SCHEMA)\n    INTO v_break, v_end, v_geofence, v_offline, v_reviewed, v_finalised USING OLD.shift_assignment_id, OLD.staff_profile_id;");
    expect(body).toContain("AND ((OLD.status = 'clocked_in' AND NEW.status = 'on_break') OR (OLD.status = 'on_break' AND NEW.status = 'clocked_in')) THEN");
    expect(body).toContain("IF NOT (c = ANY (ARRAY['status', 'updated_at']))");
  });

  it('every lookup resolves through TG_TABLE_SCHEMA (one function for core and every workspace copy)', () => {
    expect(body).not.toMatch(/\bcore\.(attendance|shift|shift_assignment|shift_report|venue|staff_profile)\b/);
  });

  it('structure level 28 ends with the guard trigger on the workspace attendance, after the offline columns', () => {
    const sql = workspaceAttendanceBreaksReceiptsSql(W);
    expect(sql.endsWith(`;\n${attendanceStaffPunchGuardTriggerSql(W)}`)).toBe(true);
    expect(sql.indexOf('ADD COLUMN IF NOT EXISTS offline_recorded')).toBeLessThan(sql.indexOf('CREATE TRIGGER attendance_staff_punch_guard'));
  });
});
