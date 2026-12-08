import { createHash } from 'node:crypto';

import {
  CORE_STAFF_WRITE_GUARD_FUNCTION_SQL,
  CORE_STAFF_WRITE_GUARD_TRIGGER_SQL,
  coreStaffWriteGuardProblems,
  STAFF_WRITE_GUARD_BODY_MD5,
} from './staff-write-guard-sql';
import {
  STAFF_WRITE_GUARD_ASSIGNMENT_COLUMNS,
  STAFF_WRITE_GUARD_CHECK_IN_COLUMNS,
  STAFF_WRITE_GUARD_CHECK_IN_SKEW_SECONDS,
  STAFF_WRITE_GUARD_CHECK_IN_SOURCES,
  STAFF_WRITE_GUARD_FUNCTION_SQL,
  STAFF_WRITE_GUARD_MESSAGE_PREFIX,
  STAFF_WRITE_GUARD_SHIFT_COLUMNS,
  STAFF_WRITE_GUARD_TABLES,
  staffWriteGuardBody,
  staffWriteGuardTriggerDownSql,
  staffWriteGuardTriggerSql,
} from '../../../engine/core-modules/upgrade/upgrade-commands/0-8/staff-write-guard';
import { SEMANTIC_GOLDEN_PG16 } from '../../posture-drift/semantic-golden.pg16';
import { SEMANTIC_GOLDEN_PG17 } from '../../posture-drift/semantic-golden.pg17';
import { SEMANTIC_GOLDEN_PG18 } from '../../posture-drift/semantic-golden.pg18';

/** ATT-REF-01 (NEW SQL): the staff write guard on shift_assignment, shift, venue and shift_report, statically. Behaviour: staff-write-guard.integration.spec.ts. */
describe('ATT-REF-01: core.staff_write_guard()', () => {
  const W = 'workspace_0123456789abcdef0123456789abcdef';
  const fn = { owner: 'crewflow', definer: false, config: 'search_path=pg_catalog, pg_temp', body_md5: STAFF_WRITE_GUARD_BODY_MD5, public_execute: false, app_execute: false };
  const trgs = ['shift', 'shift_assignment', 'shift_report', 'venue'].map((table) => ({ table, name: 'staff_write_guard', enabled: 'O', tgtype: 31, fn: 'core.staff_write_guard()' }));

  it('an INVOKER plpgsql function with a pinned search_path; no grant, policy, table or DROP in it', () => {
    const sql = STAFF_WRITE_GUARD_FUNCTION_SQL;
    expect(sql.startsWith('CREATE FUNCTION core.staff_write_guard()\nRETURNS trigger\nLANGUAGE plpgsql\nSET search_path = pg_catalog, pg_temp\nAS $guard$\n')).toBe(true);
    expect(sql).not.toMatch(/SECURITY DEFINER|\b(GRANT|REVOKE|DROP|POLICY|ALTER|TRUNCATE|INSERT INTO|DELETE FROM)\b|UPDATE\s+[a-z%"]/);
    // Owner roles and superusers pass, exactly as #368's guard does; then the Worker with no user bound.
    expect(sql).toContain(`IF current_user IN ('crewflow'::name, 'rab_secure_owner'::name)`);
    expect(sql).toContain(`IF pg_catalog.current_setting('rab.actor_type', true) = 'worker' AND core.current_uid() IS NULL THEN`);
    // A non-venue manager of this workspace (#368's rule), then a Venue Manager of the row's venue before AND after the change.
    expect(sql).toContain(`AND mp.workspace_id = core.current_workspace() AND mp.type <> 'venue')`);
    expect(sql).toContain(`v_keys := v_keys || (pg_catalog.to_jsonb(OLD) ->> v_col)::uuid;`);
    expect(sql).toContain(`v_keys := v_keys || (pg_catalog.to_jsonb(NEW) ->> v_col)::uuid;`);
    expect(sql).toContain('v_ok := v_ok AND coalesce(v_vm, false);');
    // The restricted session: the owner of a staff_profile (#368's subject), a Venue Manager outside their venue, or no user.
    expect(sql).toContain(
      `SELECT NOT EXISTS (SELECT 1 FROM %I.staff_profile sp WHERE sp.user_id = core.current_uid()) AND NOT EXISTS (SELECT 1 FROM core.manager_profile mp WHERE mp.user_id = core.current_uid() AND mp.organisation_id = core.current_org() AND mp.workspace_id = core.current_workspace() AND mp.type = ''venue'')`,
    );
    // The only dynamic SQL names the trigger's own schema with %I (never a value): 2 Venue Manager reads, the Venue Manager's
    // own-seat read (F2), the custom-member read, the own-seat read, the offer-status read (F3b), the clock-out read, the
    // own-clocked-in-seat read (F3c), the own-seat-on-shift read (F4) and the open-seat read.
    const formats = [...sql.matchAll(/pg_catalog\.format\('((?:[^']|'')*)'((?:, [A-Z_]+)+)\)/g)];
    expect(formats).toHaveLength(10);
    for (const m of formats) {
      const args = m[2]!.split(', ').filter(Boolean);
      expect(new Set(args)).toEqual(new Set(['TG_TABLE_SCHEMA']));
      expect(m[1]!.match(/%I/g)).toHaveLength(args.length);
      expect(m[1]).not.toMatch(/%[sL]/);
      expect(m[1]).toMatch(/^SELECT (NOT )?EXISTS \(SELECT 1 FROM /);
    }
    expect(sql.match(/\bEXECUTE pg_catalog\.format\(/g)).toHaveLength(10);
    // No staff INSERT or DELETE, and no staff UPDATE of a venue or a shift_report at all.
    expect(sql).toContain(`IF TG_OP <> 'UPDATE' OR TG_TABLE_NAME IN ('venue', 'shift_report') THEN`);
    // Any other table: every write refused.
    expect(sql).toContain(`RAISE EXCEPTION '${STAFF_WRITE_GUARD_MESSAGE_PREFIX}% is not a guarded table'`);
    // shift_assignment: own seat, status and the check-in columns only; nothing that decides pay, hours or review.
    expect(sql).toContain(`ARRAY[${STAFF_WRITE_GUARD_ASSIGNMENT_COLUMNS.map((c) => `'${c}'`).join(', ')}]`);
    for (const frozen of ['period', 'break_minutes', 'pay_rate_snapshot_pence', 'staff_profile_id', 'shift_id', 'attendance_reviewed_at', 'attendance_reviewed_by', 'assigned_by', 'confirmed_at', 'check_in_offline']) {
      expect(STAFF_WRITE_GUARD_ASSIGNMENT_COLUMNS as readonly string[]).not.toContain(frozen);
    }
    expect(sql).toContain(`INTO v_ok USING OLD.staff_profile_id;`);
    expect(sql).toContain(`(${STAFF_WRITE_GUARD_CHECK_IN_COLUMNS.map((c) => `NEW.${c}`).join(', ')}) IS DISTINCT FROM (${STAFF_WRITE_GUARD_CHECK_IN_COLUMNS.map((c) => `OLD.${c}`).join(', ')})`);
    // F3a: the check-in once, with a source checkIn writes and a time within 120 s of now() (checkIn writes now()).
    expect(STAFF_WRITE_GUARD_CHECK_IN_SOURCES).toEqual(['staff', 'qr']);
    expect(STAFF_WRITE_GUARD_CHECK_IN_SKEW_SECONDS).toBe(120);
    expect(sql).toContain(`AND NOT coalesce(OLD.checked_in_at IS NULL AND OLD.status = 'confirmed' AND NEW.checked_in_at IS NOT NULL
                        AND NEW.check_in_source IN ('staff', 'qr')
                        AND pg_catalog.abs(EXTRACT(EPOCH FROM (NEW.checked_in_at - pg_catalog.now()))) <= 120, false) THEN`);
    // F2: a Venue Manager never passes on a seat that is, or becomes, their own (a NULL read also withdraws the pass).
    expect(sql).toContain(`IF v_ok IS TRUE AND TG_TABLE_NAME = 'shift_assignment' THEN`);
    expect(sql).toContain(`v_subjects := v_subjects || (pg_catalog.to_jsonb(OLD) ->> 'staff_profile_id')::uuid;`);
    expect(sql).toContain(`v_subjects := v_subjects || (pg_catalog.to_jsonb(NEW) ->> 'staff_profile_id')::uuid;`);
    expect(sql).toContain(`'SELECT EXISTS (SELECT 1 FROM %I.staff_profile sp WHERE sp.id = ANY ($1) AND sp.user_id = core.current_uid())', TG_TABLE_SCHEMA) INTO v_vm USING v_subjects;
        IF v_vm IS NOT FALSE THEN
          v_ok := false;`);
    // F3b: offered -> staff_accepted / declined only once the seat's offer carries that status.
    expect(sql).toContain(`'SELECT EXISTS (SELECT 1 FROM %I.job_offer jo WHERE jo.shift_assignment_id = $1 AND jo.status = $2)', TG_TABLE_SCHEMA) INTO v_ok USING OLD.id, NEW.status;`);
    // F3c: the clock-in roll-up only with the caller's clocked-in attendance on their confirmed seat.
    expect(sql).toContain(`JOIN %I.attendance a ON a.shift_assignment_id = sa.id WHERE sa.shift_id = $1 AND sa.status = ''confirmed'' AND sp.user_id = core.current_uid() AND a.clock_in_at IS NOT NULL)'`);
    // F4: the completion roll-up only by a caller holding a seat on that shift, then only with no open seat.
    expect(sql).toContain(`'SELECT EXISTS (SELECT 1 FROM %I.shift_assignment sa JOIN %I.staff_profile sp ON sp.id = sa.staff_profile_id WHERE sa.shift_id = $1 AND sp.user_id = core.current_uid())', TG_TABLE_SCHEMA, TG_TABLE_SCHEMA) INTO v_ok USING OLD.id;
      IF v_ok IS TRUE THEN`);
    expect(sql).toContain(
      `AND NOT ((OLD.status = 'offered' AND NEW.status IN ('staff_accepted', 'declined')) OR (OLD.status = 'confirmed' AND NEW.status = 'completed')) THEN`,
    );
    expect(sql).toContain(`'SELECT EXISTS (SELECT 1 FROM %I.attendance a WHERE a.shift_assignment_id = $1 AND a.clock_out_at IS NOT NULL)', TG_TABLE_SCHEMA`);
    // shift: status (and updated_at) only, along the clock-in and completion roll-ups.
    expect(STAFF_WRITE_GUARD_SHIFT_COLUMNS).toEqual(['status', 'updated_at']);
    expect(sql).toContain(`ARRAY['status', 'updated_at']`);
    // Both column loops skip STORED generated columns (shift.search_vector reads NULL in NEW in a BEFORE trigger; it is
    // derived from columns the loop does check). Without this every staff roll-up on shift was refused (phase-d CI, 862e4135d).
    expect(
      sql.match(
        /FOR c IN SELECT k FROM pg_catalog\.jsonb_object_keys\(pg_catalog\.to_jsonb\(NEW\)\) AS j\(k\)\n\s+WHERE NOT EXISTS \(SELECT 1 FROM pg_catalog\.pg_attribute a WHERE a\.attrelid = TG_RELID AND a\.attname = j\.k AND a\.attgenerated <> ''\) LOOP/g,
      ),
    ).toHaveLength(2);
    expect(sql.match(/jsonb_object_keys/g)).toHaveLength(2);
    expect(sql).toContain(`IF OLD.status IN ('partially_filled', 'fully_filled', 'confirmed') AND NEW.status = 'in_progress' THEN`);
    expect(sql).toContain(`ELSIF OLD.status = 'in_progress' AND NEW.status = 'completed' THEN`);
    expect(sql).toContain(`sa.status IN (''offered'', ''staff_accepted'', ''confirmed'')`);
    // Every decision is fail-closed: a NULL never admits a write.
    expect(sql.match(/IF v_ok IS NOT TRUE THEN/g)!.length).toBeGreaterThanOrEqual(5);
    expect(sql).not.toMatch(/IF NOT v_ok\b|IF v_ok THEN/);
    // Every refusal is 42501 and carries the prefix.
    const raises = [...sql.matchAll(/RAISE EXCEPTION '((?:[^']|'')*)'/g)].map((m) => m[1]!);
    expect(raises).toHaveLength(10);
    for (const r of raises) expect(r.startsWith(STAFF_WRITE_GUARD_MESSAGE_PREFIX)).toBe(true);
    expect(sql.match(/USING ERRCODE = '42501'/g)).toHaveLength(10);
    // The only clock read is the check-in bound (F3a).
    expect(sql.match(/\bnow\(\)/g)).toHaveLength(1);
    expect(sql).not.toMatch(/clock_timestamp|statement_timestamp|current_timestamp/i);
  });

  it('the stored body (prosrc) is the text between the $guard$ markers; the semantic goldens pin it and the four triggers', () => {
    const body = staffWriteGuardBody();
    expect(body.startsWith('\nDECLARE\n')).toBe(true);
    expect(body.endsWith('\nEND\n')).toBe(true);
    expect(STAFF_WRITE_GUARD_BODY_MD5).toBe(createHash('md5').update(body).digest('hex'));
    const semantic = createHash('md5').update(`${body}|`).digest('hex'); // semantic-posture.ts: md5(prosrc || '|' || sqlbody)
    // def = md5(tgtype 31 = ROW BEFORE INSERT/DELETE/UPDATE | no columns | no WHEN | not deferrable | no args | no transition tables).
    const def = createHash('md5').update('31|-|-|false|false||-|-').digest('hex');
    for (const g of [SEMANTIC_GOLDEN_PG16, SEMANTIC_GOLDEN_PG17, SEMANTIC_GOLDEN_PG18]) {
      expect(g.filter((l) => l.startsWith('function|staff_write_guard('))).toEqual([
        `function|staff_write_guard()|owner=crewflow|definer=false|lang=plpgsql|vol=v|strict=false|leakproof=false|config=search_path=pg_catalog, pg_temp|body=${semantic}`,
      ]);
      expect(g.filter((l) => l.includes('|staff_write_guard|'))).toEqual(
        ['shift_assignment', 'shift_report', 'shift', 'venue'].map((t) => `trigger|${t}|staff_write_guard|enabled=O|core.staff_write_guard()|def=${def}`),
      );
    }
  });

  it('one DO block creating the ROW BEFORE INSERT OR UPDATE OR DELETE trigger on the four tables of its own schema, each only when missing', () => {
    const sql = staffWriteGuardTriggerSql(W);
    const block = (t: string) => `  IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_trigger t WHERE t.tgrelid = '"${W}".${t}'::pg_catalog.regclass AND t.tgname = 'staff_write_guard') THEN
    CREATE TRIGGER staff_write_guard BEFORE INSERT OR UPDATE OR DELETE ON "${W}".${t} FOR EACH ROW EXECUTE FUNCTION core.staff_write_guard();
  END IF;`;
    expect(STAFF_WRITE_GUARD_TABLES).toEqual(['shift_assignment', 'shift', 'venue', 'shift_report']);
    expect(sql).toBe(`DO $staff_write_guard$\nBEGIN\n${STAFF_WRITE_GUARD_TABLES.map(block).join('\n')}\nEND\n$staff_write_guard$`);
    expect(staffWriteGuardTriggerSql('core')).toBe(sql.split(W).join('core'));
    for (const bad of ['public', 'workspace_x', `${W}; DROP TABLE x`, `"${W}"`]) {
      expect(() => staffWriteGuardTriggerSql(bad)).toThrow('Invalid workspace schema');
      expect(() => staffWriteGuardTriggerDownSql(bad)).toThrow('Invalid workspace schema');
    }
    expect(staffWriteGuardTriggerDownSql('core')).toBe(
      [
        'DROP TRIGGER IF EXISTS staff_write_guard ON "core".shift_assignment',
        'DROP TRIGGER IF EXISTS staff_write_guard ON "core".shift',
        'DROP TRIGGER IF EXISTS staff_write_guard ON "core".venue',
        'DROP TRIGGER IF EXISTS staff_write_guard ON "core".shift_report',
      ].join(';\n'),
    );
  });

  it('the end-state check accepts exactly the reviewed function and the four triggers', () => {
    expect(coreStaffWriteGuardProblems([fn], trgs)).toEqual([]);
    expect(coreStaffWriteGuardProblems([], trgs)).toEqual([expect.stringContaining('missing')]);
    expect(coreStaffWriteGuardProblems([fn], trgs.slice(1))).toEqual([expect.stringContaining('expected exactly [shift, shift_assignment, shift_report, venue]')]);
    expect(coreStaffWriteGuardProblems([fn], [])).toHaveLength(1);
    expect(coreStaffWriteGuardProblems([fn, fn], trgs)).toHaveLength(1);
    expect(coreStaffWriteGuardProblems([{ ...fn, owner: 'crewflow_owner' }], trgs)).toHaveLength(1);
    expect(coreStaffWriteGuardProblems([{ ...fn, definer: true }], trgs)).toHaveLength(1);
    expect(coreStaffWriteGuardProblems([{ ...fn, config: null }], trgs)).toHaveLength(1);
    expect(coreStaffWriteGuardProblems([{ ...fn, body_md5: '0'.repeat(32) }], trgs)).toHaveLength(1);
    expect(coreStaffWriteGuardProblems([{ ...fn, public_execute: true }], trgs)).toHaveLength(1);
    expect(coreStaffWriteGuardProblems([{ ...fn, app_execute: true }], trgs)).toHaveLength(1);
    expect(coreStaffWriteGuardProblems([fn], [{ ...trgs[0]!, enabled: 'D' }, ...trgs.slice(1)])).toHaveLength(1);
    expect(coreStaffWriteGuardProblems([fn], [{ ...trgs[0]!, tgtype: 23 }, ...trgs.slice(1)])).toHaveLength(1);
    expect(coreStaffWriteGuardProblems([fn], [{ ...trgs[0]!, fn: 'core.other()' }, ...trgs.slice(1)])).toHaveLength(1);
  });

  it('the migration checks read the catalog only', () => {
    for (const q of [CORE_STAFF_WRITE_GUARD_FUNCTION_SQL, CORE_STAFF_WRITE_GUARD_TRIGGER_SQL]) {
      expect(q).toMatch(/^SELECT /);
      expect(q.replace(/'EXECUTE'/g, '')).not.toMatch(/\b(INSERT|UPDATE|DELETE|ALTER|DROP|CREATE|EXECUTE)\b/);
    }
  });
});
