import 'reflect-metadata';
import { Client } from 'pg';

import { integrationTestDatabase, integrationTestDatabaseReady } from '../../database/typeorm/core/integration-test-database-gate';
import {
  ATTENDANCE_STAFF_PUNCH_GUARD_OFFLINE_BODY_MD5,
  CORE_STAFF_PUNCH_GUARD_FUNCTION_SQL,
  CORE_STAFF_PUNCH_GUARD_TRIGGER_SQL,
  coreStaffPunchGuardProblems,
} from '../../database/typeorm/workspace-schema/attendance-staff-punch-guard-sql';
import { dropWorkspaceSchema, provisionServerPath, SeededWorkspace, seedWorkspace } from './helpers/workspace-fixtures';

/**
 * Decision 106 (DRAFT SQL, throwaway databases only): AttendanceStaffPunchGuardOffline1786723540000 replaces #368's
 * core.attendance_staff_punch_guard() for #353's offline provenance columns, and structure level 28 puts its trigger on every
 * workspace attendance. As the RUNTIME login with the staff member's tenant context bound:
 *  - a live punch is today's rule (offline_recorded false, no claimed time, time source NULL / 'server');
 *  - an offline punch needs a claimed time and an offline source, lands inside the booking (D3: start..end, no allowance), never
 *    in the future, never as an untrusted clock-out (D4), only on a seat not yet reviewed before the shift report is
 *    finalised, and offline_recorded never goes back to false;
 *  - 'manager' is never a staff member's own time source.
 * Runs on core (HWS off) or, once the cutover is active, in the workspace's own schema (the level-28 trigger), so a refusal is
 * the guard's and never the core fence's.
 */
jest.setTimeout(300_000);

const RUN = integrationTestDatabaseReady();
const describeIfDb = RUN ? describe : describe.skip;
const SFX = Math.random().toString(36).replace(/[^a-z]/g, '').slice(0, 6) || 'x';

describeIfDb('Decision 106: staff punch guard, offline provenance (integration, throwaway database)', () => {
  const resolved = RUN ? integrationTestDatabase() : ({} as never);
  let admin: Client;
  let app: Client;
  let w: SeededWorkspace;
  /** Where this workspace's business rows live: core, or its own schema once the cutover is active (set in beforeAll). */
  let S = 'core';
  let activated = false;
  const u = { manager: '', a: '', b: '', c: '', d: '', e: '' };
  const p = { a: '', b: '', c: '', d: '', e: '' };
  /** a: no attendance yet; b: open live attendance; c: reviewed seat; d: shift whose report is finalised; e: shift ended 30 min ago. */
  const seat = { a: '', b: '', c: '', d: '', e: '' };
  const shift = { main: '', fin: '', late: '' };
  const open = { b: '', e: '' };

  beforeAll(async () => {
    admin = new Client({ connectionString: resolved.adminUrl });
    app = new Client({ connectionString: resolved.appUrl });
    await admin.connect();
    await app.connect();
    w = await seedWorkspace(admin, `offpunch-${SFX}`);
    activated = (await admin.query(`SELECT EXISTS (SELECT 1 FROM core.hws_cutover_state WHERE workspace_id = $1) AS v`, [w.id])).rows[0].v === true;
    if (activated) {
      expect(await provisionServerPath(resolved.appUrl, w)).toBe('READY');
      S = w.schema;
    }
    const one = async (sql: string, params: unknown[]) => (await admin.query(sql, params)).rows[0].id as string;
    for (const k of Object.keys(u) as Array<keyof typeof u>) {
      u[k] = await one(`INSERT INTO core."user"(organisation_id, email, first_name, last_name, status) VALUES ($1, $2, 'OffPunch', $3, 'active') RETURNING id`, [
        w.org,
        `offpunch-${k}-${SFX}@offpunch.invalid`,
        k,
      ]);
    }
    await admin.query(`INSERT INTO core.manager_profile (organisation_id, user_id, type, workspace_id) VALUES ($1, $2, 'internal', $3)`, [w.org, u.manager, w.id]);
    for (const k of ['a', 'b', 'c', 'd', 'e'] as const) {
      p[k] = await one(`INSERT INTO ${S}.staff_profile (organisation_id, workspace_id, user_id, staff_ref, created_by) VALUES ($1, $2, $3, $4, $5) RETURNING id`, [
        w.org,
        w.id,
        u[k],
        `OFFPUNCH-${k}-${SFX}`,
        u.manager,
      ]);
    }
    const venue = await one(`INSERT INTO ${S}.venue (organisation_id, workspace_id, name, created_by) VALUES ($1, $2, $3, $4) RETURNING id`, [w.org, w.id, `OffPunch ${SFX}`, u.manager]);
    const role = await one(`INSERT INTO ${S}.job_role (organisation_id, workspace_id, name) VALUES ($1, $2, $3) RETURNING id`, [w.org, w.id, `OffPunch role ${SFX}`]);
    const mkShift = (from: string, to: string, status: string) =>
      one(
        `INSERT INTO ${S}.shift (organisation_id, workspace_id, venue_id, job_role_id, starts_at, ends_at, required_count, pay_rate_pence, status, created_by)
         VALUES ($1, $2, $3, $4, now() + $5::interval, now() + $6::interval, 4, 1200, $7, $8) RETURNING id`,
        [w.org, w.id, venue, role, from, to, status, u.manager],
      );
    shift.main = await mkShift('-1 hour', '7 hours', 'in_progress');
    shift.fin = await mkShift('-1 hour', '7 hours', 'in_progress');
    shift.late = await mkShift('-7 hours', '-30 minutes', 'in_progress');
    const book = (shiftId: string, staffId: string, from: string, to: string, reviewed = false) =>
      one(
        `INSERT INTO ${S}.shift_assignment (organisation_id, workspace_id, shift_id, staff_profile_id, status, pay_rate_snapshot_pence, assigned_by, period,
                                            attendance_reviewed_at, attendance_reviewed_by)
         VALUES ($1, $2, $3, $4, 'confirmed', 1200, $5, tstzrange(now() + $6::interval, now() + $7::interval, '[)'),
                 CASE WHEN $8::boolean THEN now() END, CASE WHEN $8::boolean THEN $5::uuid END) RETURNING id`,
        [w.org, w.id, shiftId, staffId, u.manager, from, to, reviewed],
      );
    seat.a = await book(shift.main, p.a, '-1 hour', '7 hours');
    seat.b = await book(shift.main, p.b, '-1 hour', '7 hours');
    seat.c = await book(shift.main, p.c, '-1 hour', '7 hours', true);
    seat.d = await book(shift.fin, p.d, '-1 hour', '7 hours');
    seat.e = await book(shift.late, p.e, '-7 hours', '-30 minutes');
    await admin.query(`INSERT INTO ${S}.shift_report (organisation_id, workspace_id, shift_id, status, finalised_at, finalised_by) VALUES ($1, $2, $3, 'finalised', now(), $4)`, [
      w.org,
      w.id,
      shift.fin,
      u.manager,
    ]);
    const openRow = (seatId: string, shiftId: string, staffId: string, at: string) =>
      one(
        `INSERT INTO ${S}.attendance (organisation_id, workspace_id, shift_assignment_id, shift_id, staff_profile_id, clock_in_at, status, clock_in_method)
         VALUES ($1, $2, $3, $4, $5, now() + $6::interval, 'clocked_in', 'staff') RETURNING id`,
        [w.org, w.id, seatId, shiftId, staffId, at],
      );
    open.b = await openRow(seat.b, shift.main, p.b, '-1 hour');
    open.e = await openRow(seat.e, shift.late, p.e, '-7 hours');
  });

  afterAll(async () => {
    for (const table of ['attendance', 'shift_report', 'shift_assignment', 'shift', 'job_role', 'venue', 'staff_profile']) {
      await admin?.query(`DELETE FROM ${S}.${table} WHERE organisation_id = $1`, [w?.org]).catch(() => undefined);
    }
    await admin?.query(`DELETE FROM core.manager_profile WHERE organisation_id = $1`, [w?.org]).catch(() => undefined);
    if (activated && w) {
      await dropWorkspaceSchema(admin, w.schema).catch(() => undefined);
      await admin.query(`UPDATE core.workspace_schema_registry SET status = 'FAILED', module_version = LEAST(module_version, 20) WHERE workspace_id = $1`, [w.id]).catch(() => undefined);
    }
    await app?.end();
    await admin?.end();
  });

  /** One statement as the runtime login bound to `user`, in a transaction that is always rolled back; returns the row. */
  const as = async (user: string, sql: string, params: unknown[]): Promise<Record<string, unknown> | undefined> => {
    await app.query('BEGIN');
    try {
      await app.query(
        `SELECT set_config('rab.organisation_id', $1, true), set_config('rab.workspace_id', $2, true), set_config('rab.user_id', $3, true), set_config('rab.actor_type', '', true)`,
        [w.org, w.id, user],
      );
      return (await app.query(sql, params)).rows[0];
    } finally {
      await app.query('ROLLBACK');
    }
  };
  /** A staff member's own clock-in. `at` / `claimed` are intervals from now(); claimed NULL when undefined. */
  const clockIn = (who: 'a' | 'c' | 'd', offline: boolean, source: string | null, at: string, claimed?: string) => {
    const seatId = who === 'a' ? seat.a : who === 'c' ? seat.c : seat.d;
    const shiftId = who === 'd' ? shift.fin : shift.main;
    return as(
      u[who],
      `INSERT INTO ${S}.attendance (organisation_id, workspace_id, shift_assignment_id, shift_id, staff_profile_id, clock_in_at, status, clock_in_method,
                                    offline_recorded, clock_in_time_source, clock_in_claimed_at)
       VALUES ($1, $2, $3, $4, $5, statement_timestamp() + $6::interval, 'clocked_in', 'staff', $7, $8, statement_timestamp() + $9::interval)
       RETURNING offline_recorded, clock_in_time_source`,
      [w.org, w.id, seatId, shiftId, p[who], at, offline, source, claimed ?? null],
    );
  };
  /** A staff member's own clock-out of their open row. `at` / `claimed` are intervals from now(). */
  const clockOut = (who: 'b' | 'e', offline: boolean, source: string | null, at: string, claimed?: string) =>
    as(
      u[who],
      `UPDATE ${S}.attendance SET status = 'clocked_out', clock_out_at = statement_timestamp() + $2::interval, clock_out_method = 'manual', worked_minutes = 0,
              earned_pence = 0, offline_recorded = $3, clock_out_time_source = $4, clock_out_claimed_at = statement_timestamp() + $5::interval, updated_at = statement_timestamp()
        WHERE id = $1 RETURNING offline_recorded, clock_out_time_source`,
      [who === 'b' ? open.b : open.e, at, offline, source, claimed ?? null],
    );
  const refused = (fragment: string) => ({ code: '42501', message: expect.stringContaining(fragment) });

  it('runs as the runtime login; the replaced guard is in the catalog; the copy under test carries the trigger', async () => {
    const { rows } = await app.query(`SELECT current_user = $1 AS is_runtime, r.rolsuper AS su, r.rolbypassrls AS bypass FROM pg_roles r WHERE r.rolname = current_user`, [resolved.app.login]);
    expect(rows[0]).toMatchObject({ is_runtime: true, su: false, bypass: false });
    const fns = (await admin.query(CORE_STAFF_PUNCH_GUARD_FUNCTION_SQL)).rows;
    const triggers = (await admin.query(CORE_STAFF_PUNCH_GUARD_TRIGGER_SQL)).rows;
    expect(coreStaffPunchGuardProblems(fns, triggers, ATTENDANCE_STAFF_PUNCH_GUARD_OFFLINE_BODY_MD5)).toEqual([]);
    const { rows: t } = await admin.query(
      `SELECT t.tgfoid::regprocedure::text AS fn, t.tgtype::int AS tgtype FROM pg_trigger t WHERE t.tgrelid = ($1 || '.attendance')::regclass AND t.tgname = 'attendance_staff_punch_guard'`,
      [`"${S}"`],
    );
    expect(t).toEqual([{ fn: 'core.attendance_staff_punch_guard()', tgtype: 31 }]);
  });

  it('a live clock-in still passes (offline_recorded false, no claimed time, server or no time source)', async () => {
    await expect(clockIn('a', false, null, '0 seconds')).resolves.toEqual({ offline_recorded: false, clock_in_time_source: null });
    await expect(clockIn('a', false, 'server', '0 seconds')).resolves.toEqual({ offline_recorded: false, clock_in_time_source: 'server' });
  });

  it('a live punch with offline_recorded set but no claimed time, or with an offline source, is refused (42501)', async () => {
    await expect(clockIn('a', true, 'offline_anchored', '-10 minutes')).rejects.toMatchObject(refused('an offline clock-in needs a claimed time'));
    await expect(clockIn('a', false, 'offline_anchored', '0 seconds', '0 seconds')).rejects.toMatchObject(refused('a live staff clock-in carries no claimed time'));
    await expect(clockIn('a', false, 'offline_anchored', '0 seconds')).rejects.toMatchObject(refused('a live staff clock-in carries no claimed time'));
  });

  it("'manager' is never a staff member's own time source (clock-in and clock-out, 42501)", async () => {
    await expect(clockIn('a', true, 'manager', '-10 minutes', '-10 minutes')).rejects.toMatchObject(refused('the manager time source'));
    await expect(clockOut('b', true, 'manager', '-1 minute', '-1 minute')).rejects.toMatchObject(refused('the manager time source'));
  });

  it('an offline clock-in in the future, before the start (D3, also before start - 15 min) or untrusted before the start is refused (42501)', async () => {
    await expect(clockIn('a', true, 'offline_anchored', '10 minutes', '10 minutes')).rejects.toMatchObject(refused('an offline clock-in needs'));
    await expect(clockIn('a', true, 'offline_anchored', '-65 minutes', '-65 minutes')).rejects.toMatchObject(refused('an offline clock-in needs'));
    // Before start - 15 min the live clock-in window already refuses it.
    await expect(clockIn('a', true, 'offline_anchored', '-80 minutes', '-80 minutes')).rejects.toMatchObject(refused('inside its clock-in window'));
    await expect(clockIn('a', true, 'offline_untrusted', '-65 minutes', '-65 minutes')).rejects.toMatchObject(refused('an offline clock-in needs'));
  });

  it('an offline write on a reviewed seat, or after the shift report is finalised, is refused (42501)', async () => {
    await expect(clockIn('c', true, 'offline_anchored', '-10 minutes', '-10 minutes')).rejects.toMatchObject(refused('a seat not yet reviewed'));
    await expect(clockIn('d', true, 'offline_anchored', '-10 minutes', '-10 minutes')).rejects.toMatchObject(refused('a seat not yet reviewed'));
    await admin.query(`UPDATE ${S}.shift_assignment SET attendance_reviewed_at = now(), attendance_reviewed_by = $2 WHERE id = $1`, [seat.b, u.manager]);
    try {
      await expect(clockOut('b', true, 'offline_anchored', '-1 minute', '-1 minute')).rejects.toMatchObject(refused('a seat not yet reviewed'));
    } finally {
      await admin.query(`UPDATE ${S}.shift_assignment SET attendance_reviewed_at = NULL, attendance_reviewed_by = NULL WHERE id = $1`, [seat.b]);
    }
  });

  it('valid offline clock-ins (trusted and untrusted) pass and land offline-recorded on an unreviewed seat', async () => {
    await expect(clockIn('a', true, 'offline_anchored', '-30 minutes', '-31 minutes')).resolves.toEqual({ offline_recorded: true, clock_in_time_source: 'offline_anchored' });
    await expect(clockIn('a', true, 'offline_untrusted', '0 seconds', '-50 minutes')).resolves.toEqual({ offline_recorded: true, clock_in_time_source: 'offline_untrusted' });
    expect((await admin.query(`SELECT attendance_reviewed_at FROM ${S}.shift_assignment WHERE id = $1`, [seat.a])).rows[0].attendance_reviewed_at).toBeNull();
  });

  it('a valid offline clock-out passes, sets offline_recorded and leaves the seat unreviewed; a live clock-out still passes', async () => {
    await expect(clockOut('b', true, 'offline_anchored', '-1 minute', '-2 minutes')).resolves.toEqual({ offline_recorded: true, clock_out_time_source: 'offline_anchored' });
    await expect(clockOut('b', false, null, '0 seconds')).resolves.toEqual({ offline_recorded: false, clock_out_time_source: null });
    expect((await admin.query(`SELECT attendance_reviewed_at FROM ${S}.shift_assignment WHERE id = $1`, [seat.b])).rows[0].attendance_reviewed_at).toBeNull();
  });

  it('an offline clock-out that is untrusted, in the future, without offline_recorded or after the effective end is refused (42501)', async () => {
    await expect(clockOut('b', true, 'offline_untrusted', '-1 minute', '-1 minute')).rejects.toMatchObject(refused('without a trusted time is never applied'));
    await expect(clockOut('b', true, 'offline_anchored', '10 minutes', '10 minutes')).rejects.toMatchObject(refused('an offline clock-out needs'));
    await expect(clockOut('b', false, 'offline_anchored', '-1 minute', '-1 minute')).rejects.toMatchObject(refused('an offline clock-out needs'));
    // Shift e ended 30 minutes ago: a live clock-out now is inside the grace, an offline clock-out after the end is not (D3).
    await expect(clockOut('e', true, 'offline_anchored', '-10 minutes', '-10 minutes')).rejects.toMatchObject(refused('never later than the booking'));
    await expect(clockOut('e', false, null, '0 seconds')).resolves.toEqual({ offline_recorded: false, clock_out_time_source: null });
  });

  it('offline_recorded never goes from true to false (42501)', async () => {
    await admin.query(`UPDATE ${S}.attendance SET offline_recorded = true, clock_in_time_source = 'offline_anchored', clock_in_claimed_at = clock_in_at WHERE id = $1`, [open.b]);
    try {
      await expect(clockOut('b', false, null, '0 seconds')).rejects.toMatchObject(refused('stays offline-recorded'));
      // An offline clock-in closed by a live clock-out keeps the flag.
      await expect(clockOut('b', true, 'server', '0 seconds')).resolves.toEqual({ offline_recorded: true, clock_out_time_source: 'server' });
    } finally {
      await admin.query(`UPDATE ${S}.attendance SET offline_recorded = false, clock_in_time_source = NULL, clock_in_claimed_at = NULL WHERE id = $1`, [open.b]);
    }
  });
});
