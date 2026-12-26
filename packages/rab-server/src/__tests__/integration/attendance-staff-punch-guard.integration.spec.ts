import 'reflect-metadata';
import { Client } from 'pg';

import { AttendanceStaffScopeRls1786722100000 } from '../../database/typeorm/core/migrations/1786722100000-AttendanceStaffScopeRls';
import { AttendanceStaffPunchGuard1786723220000 } from '../../database/typeorm/core/migrations/1786723220000-AttendanceStaffPunchGuard';
import { AttendanceStaffPunchGuardOffline1786723540000 } from '../../database/typeorm/core/migrations/1786723540000-AttendanceStaffPunchGuardOffline';
import { integrationTestDatabase, integrationTestDatabaseReady } from '../../database/typeorm/core/integration-test-database-gate';
import {
  ATTENDANCE_STAFF_PUNCH_GUARD_OFFLINE_BODY_MD5,
  CORE_STAFF_PUNCH_GUARD_FUNCTION_SQL,
  CORE_STAFF_PUNCH_GUARD_TRIGGER_SQL,
  coreStaffPunchGuardProblems,
} from '../../database/typeorm/workspace-schema/attendance-staff-punch-guard-sql';
import { overrideCutoverState, SeededWorkspace, seedWorkspace } from './helpers/workspace-fixtures';

/**
 * Finding ATT-GUARD (review of #353, with the #368 review follow-ups; DRAFT SQL, throwaway databases only):
 * AttendanceStaffPunchGuard1786723220000. As the RUNTIME login (crewflow_owner) with a tenant context bound — what a request's
 * database session is:
 *  - the staff member the row is about can no longer rewrite their own clock or pay columns, insert a finished, early,
 *    back-dated or "verified" attendance, or delete their record: exactly their live clock-in (inside the booking's clock-in
 *    window) and their live clock-out of an open row (no more minutes than computeWorkedMinutes gives) are admitted, at
 *    server time ±120 s;
 *  - anyone else must positively be the Worker (no user bound), a non-venue manager of the workspace or a Venue Manager of the
 *    shift's venue: Staff C can no longer write Staff A's row.
 * Managers' corrections and recorded attendance, Venue Managers of the venue, the Worker's status writes, definers and
 * foreign-key actions are unchanged. Enforced by the database, not by the service.
 *
 * In the 0.7.0 chain core.attendance also carries the staff-scope RLS predicate (AttendanceStaffScopeRls1786722100000): a write
 * on a row the caller may not see touches nothing (0 rows, the 404 layer) before the guard is reached. Those cases assert both
 * layers: 0 rows as the runtime login, and the guard's own 42501 with the policy put back to tenant-only (`guardAlone`).
 */
jest.setTimeout(300_000);

const RUN = integrationTestDatabaseReady();
const describeIfDb = RUN ? describe : describe.skip;
const SFX = Math.random().toString(36).replace(/[^a-z]/g, '').slice(0, 6) || 'x';

describeIfDb('ATT-GUARD: core.attendance staff punch guard (integration, throwaway database)', () => {
  const { adminUrl, appUrl } = RUN ? integrationTestDatabase() : ({} as never);
  let admin: Client;
  let app: Client;
  let w: SeededWorkspace;
  const u = { manager: '', staffA: '', staffB: '', staffC: '', staffD: '', vm1: '', vm2: '' };
  const p = { a: '', b: '', c: '', d: '' };
  const seat = { a: '', b: '', c: '', a0: '', c5: '', d: '', aLate: '' };
  let shift = '';
  let shift0 = '';
  /** A shift at the second venue that starts in five hours (Staff C is booked on it). */
  let shift5 = '';
  /** A shift at the geofenced venue that ENDED three hours ago (Staff A is booked on it: their clock-out window has closed). */
  let shiftLate = '';
  /** Staff A's OPEN attendance (clocked in an hour ago, on a shift with a 30-minute break) and their CLOSED attendance of yesterday. */
  let openA = '';
  let closedA = '';
  /** Staff B's and Staff D's OPEN attendance on the same shift (D is also a manager of the workspace). */
  let openB = '';
  let openD = '';
  let restoreCutover: (() => Promise<void>) | undefined;
  const runnerOf = (c: Client) => ({ isTransactionActive: true, query: async (sql: string, params?: unknown[]) => (await c.query(sql, params as unknown[])).rows }) as never;

  beforeAll(async () => {
    admin = new Client({ connectionString: adminUrl });
    app = new Client({ connectionString: appUrl });
    await admin.connect();
    await app.connect();
    w = await seedWorkspace(admin, `punch-${SFX}`);
    // The guard under test is on core.attendance, the copy requests use while HWS is off. On an HWS-on CI database the throwaway
    // workspace is cut over, and the core fence (42501) would refuse every runtime write before the guard (refusals for the
    // wrong reason, admitted paths refused). The workspace is taken out of the cutover for this spec; afterAll puts it back.
    restoreCutover = await overrideCutoverState(admin, w.id, w.org, null);
    const one = async (sql: string, params: unknown[]) => (await admin.query(sql, params)).rows[0].id as string;
    const user = (label: string) =>
      one(`INSERT INTO core."user"(organisation_id, email, first_name, last_name, status) VALUES ($1, $2, 'Punch', $3, 'active') RETURNING id`, [
        w.org,
        `punch-${label}-${SFX}@punch.invalid`,
        label,
      ]);
    u.manager = await user('manager');
    await admin.query(`INSERT INTO core.manager_profile (organisation_id, user_id, type, workspace_id) VALUES ($1, $2, 'internal', $3)`, [w.org, u.manager, w.id]);
    const profile = async (label: 'A' | 'B' | 'C' | 'D') => {
      const id = await user(`staff${label}`);
      u[`staff${label}`] = id;
      return one(`INSERT INTO core.staff_profile (organisation_id, workspace_id, user_id, staff_ref, created_by) VALUES ($1, $2, $3, $4, $5) RETURNING id`, [
        w.org,
        w.id,
        id,
        `PUNCH-${label}-${SFX}`,
        u.manager,
      ]);
    };
    p.a = await profile('A');
    p.b = await profile('B');
    p.c = await profile('C');
    p.d = await profile('D');
    // Staff D is ALSO a manager of this workspace (the "manager on their own row" case).
    await admin.query(`INSERT INTO core.manager_profile (organisation_id, user_id, type, workspace_id) VALUES ($1, $2, 'internal', $3)`, [w.org, u.staffD, w.id]);
    // The shift's venue enforces its geofence (a verified staff clock-in is only possible there); venue2 does not.
    const venue = await one(`INSERT INTO core.venue (organisation_id, workspace_id, name, created_by, enforce_geofence) VALUES ($1, $2, $3, $4, true) RETURNING id`, [
      w.org,
      w.id,
      `Punch ${SFX}`,
      u.manager,
    ]);
    const venue2 = await one(`INSERT INTO core.venue (organisation_id, workspace_id, name, created_by) VALUES ($1, $2, $3, $4) RETURNING id`, [w.org, w.id, `Punch two ${SFX}`, u.manager]);
    // Venue Managers: vm1 of the shift's venue, vm2 of venue2 only.
    for (const [key, v] of [['vm1', venue], ['vm2', venue2]] as const) {
      u[key] = await user(key);
      const mp = await one(`INSERT INTO core.manager_profile (organisation_id, user_id, type, workspace_id) VALUES ($1, $2, 'venue', $3) RETURNING id`, [w.org, u[key], w.id]);
      await admin.query(`INSERT INTO core.manager_venue (organisation_id, manager_profile_id, venue_id, workspace_id) VALUES ($1, $2, $3, $4)`, [w.org, mp, v, w.id]);
    }
    const role = await one(`INSERT INTO core.job_role (organisation_id, workspace_id, name) VALUES ($1, $2, $3) RETURNING id`, [w.org, w.id, `Punch role ${SFX}`]);
    shift = await one(
      `INSERT INTO core.shift (organisation_id, workspace_id, venue_id, job_role_id, starts_at, ends_at, required_count, pay_rate_pence, status, created_by, break_minutes)
       VALUES ($1, $2, $3, $4, now() - interval '1 hour', now() + interval '7 hours', 4, 1200, 'in_progress', $5, 30) RETURNING id`,
      [w.org, w.id, venue, role, u.manager],
    );
    shift5 = await one(
      `INSERT INTO core.shift (organisation_id, workspace_id, venue_id, job_role_id, starts_at, ends_at, required_count, pay_rate_pence, status, created_by)
       VALUES ($1, $2, $3, $4, now() + interval '5 hours', now() + interval '9 hours', 1, 1200, 'confirmed', $5) RETURNING id`,
      [w.org, w.id, venue2, role, u.manager],
    );
    shift0 = await one(
      `INSERT INTO core.shift (organisation_id, workspace_id, venue_id, job_role_id, starts_at, ends_at, required_count, pay_rate_pence, status, created_by)
       VALUES ($1, $2, $3, $4, now() - interval '30 hours', now() - interval '26 hours', 1, 1200, 'completed', $5) RETURNING id`,
      [w.org, w.id, venue, role, u.manager],
    );
    shiftLate = await one(
      `INSERT INTO core.shift (organisation_id, workspace_id, venue_id, job_role_id, starts_at, ends_at, required_count, pay_rate_pence, status, created_by)
       VALUES ($1, $2, $3, $4, now() - interval '7 hours', now() - interval '3 hours', 1, 1200, 'in_progress', $5) RETURNING id`,
      [w.org, w.id, venue, role, u.manager],
    );
    const book = (shiftId: string, staffId: string, status: string, from: string, to: string) =>
      one(
        `INSERT INTO core.shift_assignment (organisation_id, workspace_id, shift_id, staff_profile_id, status, pay_rate_snapshot_pence, assigned_by, period)
         VALUES ($1, $2, $3, $4, $5, 1200, $6, tstzrange(now() + $7::interval, now() + $8::interval, '[)')) RETURNING id`,
        [w.org, w.id, shiftId, staffId, status, u.manager, from, to],
      );
    seat.a = await book(shift, p.a, 'confirmed', '-1 hour', '7 hours');
    seat.b = await book(shift, p.b, 'confirmed', '-1 hour', '7 hours');
    // Staff C's seat on today's shift ends in four hours, so their booking on shift5 (in five hours) does not double-book them.
    seat.c = await book(shift, p.c, 'confirmed', '-1 hour', '4 hours');
    seat.a0 = await book(shift0, p.a, 'completed', '-30 hours', '-26 hours');
    seat.c5 = await book(shift5, p.c, 'confirmed', '5 hours', '9 hours');
    seat.d = await book(shift, p.d, 'confirmed', '-1 hour', '7 hours');
    seat.aLate = await book(shiftLate, p.a, 'confirmed', '-7 hours', '-3 hours');
    const open = (seatId: string, staffId: string) =>
      one(
        `INSERT INTO core.attendance (organisation_id, workspace_id, shift_assignment_id, shift_id, staff_profile_id, clock_in_at, status, clock_in_method)
         VALUES ($1, $2, $3, $4, $5, now() - interval '1 hour', 'clocked_in', 'staff') RETURNING id`,
        [w.org, w.id, seatId, shift, staffId],
      );
    openB = await open(seat.b, p.b);
    openD = await open(seat.d, p.d);
    openA = await one(
      `INSERT INTO core.attendance (organisation_id, workspace_id, shift_assignment_id, shift_id, staff_profile_id, clock_in_at, status, clock_in_method)
       VALUES ($1, $2, $3, $4, $5, now() - interval '1 hour', 'clocked_in', 'staff') RETURNING id`,
      [w.org, w.id, seat.a, shift, p.a],
    );
    closedA = await one(
      `INSERT INTO core.attendance (organisation_id, workspace_id, shift_assignment_id, shift_id, staff_profile_id, clock_in_at, clock_out_at, status, clock_in_method,
                                    clock_out_method, worked_minutes, earned_pence)
       VALUES ($1, $2, $3, $4, $5, now() - interval '30 hours', now() - interval '26 hours', 'clocked_out', 'staff', 'manual', 240, 4800) RETURNING id`,
      [w.org, w.id, seat.a0, shift0, p.a],
    );
  });

  afterAll(async () => {
    // The fixtures' core business rows, children first, as the superuser (which the guard lets through).
    for (const table of ['attendance', 'shift_assignment', 'shift', 'manager_venue', 'venue', 'job_role', 'staff_profile', 'manager_profile']) {
      await admin?.query(`DELETE FROM core.${table} WHERE organisation_id = $1`, [w?.org]).catch(() => undefined);
    }
    await restoreCutover?.().catch(() => undefined);
    await app?.end();
    await admin?.end();
  });

  /** As the runtime login with the given tenant context (or none), inside a transaction that is always rolled back. */
  const as = async <T>(who: { user?: string; worker?: boolean } | null, fn: () => Promise<T>): Promise<T> => {
    await app.query('BEGIN');
    try {
      if (who) {
        await app.query(
          `SELECT set_config('rab.organisation_id', $1, true), set_config('rab.workspace_id', $2, true), set_config('rab.user_id', $3, true),
                  set_config('rab.actor_type', $4, true)`,
          [w.org, w.id, who.user ?? '', who.worker ? 'worker' : ''],
        );
      }
      return await fn();
    } finally {
      await app.query('ROLLBACK');
    }
  };
  const asStaffA = <T>(fn: () => Promise<T>) => as({ user: u.staffA }, fn);
  /**
   * One rolled-back transaction on the superuser connection: `setup` runs as the superuser (the guard lets it through, so a
   * second open row can be staged after closing the staff member's other one), then the session becomes the runtime login
   * with `user`'s context and `fn` runs as them.
   */
  const stagedAs = async <T>(user: string, setup: () => Promise<void>, fn: () => Promise<T>): Promise<T> => {
    await admin.query('BEGIN');
    try {
      await setup();
      await admin.query('SET LOCAL ROLE crewflow_owner');
      await admin.query(
        `SELECT set_config('rab.organisation_id', $1, true), set_config('rab.workspace_id', $2, true), set_config('rab.user_id', $3, true), set_config('rab.actor_type', '', true)`,
        [w.org, w.id, user],
      );
      return await fn();
    } finally {
      await admin.query('ROLLBACK');
    }
  };
  /** performClockOut's exact UPDATE, as the service sends it. */
  const PERFORM_CLOCK_OUT_SQL = `UPDATE core.attendance
              SET clock_out_at = $1, status = $2, worked_minutes = $3, earned_pence = $4,
                  clock_out_lat = $5, clock_out_lng = $6, clock_out_accuracy_m = $7,
                  location_verified = location_verified OR $8, clock_out_method = $9,
                  clock_out_by = $12, clock_out_reason = $13, updated_at = now()
            WHERE id = $10 AND status = $11`;
  /** Runs `sql` in a savepoint and returns its error code ('ok' if none), leaving the transaction usable. */
  const savepointCode = async (sql: string, params: unknown[]): Promise<string> => {
    await admin.query('SAVEPOINT attempt');
    try {
      await admin.query(sql, params);
      await admin.query('RELEASE SAVEPOINT attempt');
      return 'ok';
    } catch (e) {
      await admin.query('ROLLBACK TO SAVEPOINT attempt');
      return (e as { code?: string }).code ?? 'error';
    }
  };
  /**
   * The guard on its own, for a row the staff-scope RLS hides from `who`: in one rolled-back transaction on the superuser
   * connection the attendance policy is put back to tenant-only (AttendanceStaffScopeRls1786722100000.down()), then `sql` runs
   * as the runtime login with `who`'s context. Returns its error code ('ok' if none).
   */
  const guardAlone = async (who: { user?: string; worker?: boolean }, sql: string, params: unknown[]): Promise<string> => {
    await admin.query('BEGIN');
    try {
      await new AttendanceStaffScopeRls1786722100000().down(runnerOf(admin));
      await admin.query('SET LOCAL ROLE crewflow_owner');
      await admin.query(
        `SELECT set_config('rab.organisation_id', $1, true), set_config('rab.workspace_id', $2, true), set_config('rab.user_id', $3, true),
                set_config('rab.actor_type', $4, true)`,
        [w.org, w.id, who.user ?? '', who.worker ? 'worker' : ''],
      );
      return await savepointCode(sql, params);
    } finally {
      await admin.query('ROLLBACK');
    }
  };
  /** The row exists, counted by the superuser (the owner side): a 0-row result below is the policy hiding it, not a missing row. */
  const ownerCount = async (id: string) => Number((await admin.query(`SELECT count(*)::int AS n FROM core.attendance WHERE id = $1`, [id])).rows[0].n);
  const code = (q: Promise<unknown>) => q.then(() => 'ok', (e: { code?: string }) => e.code ?? 'error');
  const rowCount = async (sql: string, params: unknown[]) => (await app.query(sql, params)).rowCount;
  const stored = async (id: string) =>
    (
      await admin.query(
        `SELECT status, clock_in_at, clock_out_at, worked_minutes, earned_pence, break_minutes, clock_out_method FROM core.attendance WHERE id = $1`,
        [id],
      )
    ).rows[0];

  it('the runtime login is crewflow_owner (inherits the table owner, no SUPERUSER / BYPASSRLS) and the guard is in place', async () => {
    const { rows } = await app.query(
      `SELECT current_user AS who, pg_has_role(current_user, 'crewflow', 'USAGE') AS owner_member, r.rolsuper AS su, r.rolbypassrls AS bypass
         FROM pg_roles r WHERE r.rolname = current_user`,
    );
    expect(rows[0]).toMatchObject({ who: 'crewflow_owner', owner_member: true, su: false, bypass: false });
    const fns = (await admin.query(CORE_STAFF_PUNCH_GUARD_FUNCTION_SQL)).rows;
    const triggers = (await admin.query(CORE_STAFF_PUNCH_GUARD_TRIGGER_SQL)).rows;
    // In the 0.8.0 chain the function carries Decision 106's body (AttendanceStaffPunchGuardOffline1786723540000); the rules
    // this spec exercises are unchanged by it.
    expect(coreStaffPunchGuardProblems(fns, triggers, ATTENDANCE_STAFF_PUNCH_GUARD_OFFLINE_BODY_MD5)).toEqual([]);
  });

  describe('abuse cases: Staff A on their OWN attendance, as their own database session', () => {
    it('can read their own rows (the guard hides nothing)', async () => {
      expect(await asStaffA(async () => (await app.query(`SELECT id FROM core.attendance WHERE id = ANY ($1)`, [[openA, closedA]])).rowCount)).toBe(2);
    });

    it.each([
      ['move their own clock_in_at back two hours (open row)', 'open', `UPDATE core.attendance SET clock_in_at = clock_in_at - interval '2 hours' WHERE id = $1`],
      ['move their own clock_in_at back (closed row)', 'closed', `UPDATE core.attendance SET clock_in_at = clock_in_at - interval '2 hours' WHERE id = $1`],
      ['set their own break to zero', 'open', `UPDATE core.attendance SET break_minutes = 0 WHERE id = $1`],
      ['inflate worked_minutes of a closed row', 'closed', `UPDATE core.attendance SET worked_minutes = 600 WHERE id = $1`],
      ['inflate earned_pence of a closed row', 'closed', `UPDATE core.attendance SET earned_pence = 999999 WHERE id = $1`],
      ['move clock_out_at of a closed row', 'closed', `UPDATE core.attendance SET clock_out_at = clock_out_at + interval '3 hours' WHERE id = $1`],
      ['approve their own attendance', 'closed', `UPDATE core.attendance SET status = 'approved' WHERE id = $1`],
      ['re-open a closed row', 'closed', `UPDATE core.attendance SET status = 'clocked_in', clock_out_at = NULL, worked_minutes = NULL, earned_pence = NULL WHERE id = $1`],
      ['claim the punch as a manager on-behalf punch', 'open', `UPDATE core.attendance SET clock_in_method = 'manager_on_behalf', clock_in_by = staff_profile_id WHERE id = $1`],
      ['move the punch to another booking', 'open', `UPDATE core.attendance SET shift_assignment_id = '${'0'.repeat(8)}-0000-0000-0000-000000000000' WHERE id = $1`],
      ['clock out with more worked minutes than elapsed', 'open',
        `UPDATE core.attendance SET clock_out_at = now(), status = 'clocked_out', worked_minutes = 600, earned_pence = 12000, clock_out_method = 'manual' WHERE id = $1`],
      ['clock out as a manager correction', 'open',
        `UPDATE core.attendance SET clock_out_at = now(), status = 'clocked_out', worked_minutes = 30, earned_pence = 600, clock_out_method = 'manager_correction' WHERE id = $1`],
      ['delete their closed attendance', 'closed', `DELETE FROM core.attendance WHERE id = $1`],
      ['delete their open attendance', 'open', `DELETE FROM core.attendance WHERE id = $1`],
    ])('refused (42501): %s', async (_label, which, sql) => {
      const id = which === 'open' ? openA : closedA;
      const before = await stored(id);
      expect(await asStaffA(() => code(app.query(sql, [id])))).toBe('42501');
      expect(await stored(id)).toEqual(before);
    });

    it('a clock-out stamped three hours in the future is refused (23514, attendance_staff_punch_window)', async () => {
      const before = await stored(openA);
      const err = await asStaffA(() =>
        app
          .query(
            // 200 worked minutes stays inside computeWorkedMinutes' bound (240 elapsed minus the 30-minute break), so only the window refuses it.
            `UPDATE core.attendance SET clock_out_at = now() + interval '3 hours', status = 'clocked_out', worked_minutes = 200, earned_pence = 4000,
                    clock_out_method = 'manual' WHERE id = $1`,
            [openA],
          )
          .then(() => null, (e: { code?: string; constraint?: string }) => e),
      );
      expect(err).toMatchObject({ code: '23514', constraint: 'attendance_staff_punch_window' });
      expect(await stored(openA)).toEqual(before);
    });

    it.each([
      ['a finished attendance with invented times on their own booking', 'c',
        `INSERT INTO core.attendance (organisation_id, workspace_id, shift_assignment_id, shift_id, staff_profile_id, clock_in_at, clock_out_at, status, clock_in_method, worked_minutes, earned_pence)
         VALUES ($1, $2, $3, $4, $5, now() - interval '9 hours', now(), 'clocked_out', 'staff', 540, 10800)`],
      ['a clock-in on a colleague\'s booking', 'b',
        `INSERT INTO core.attendance (organisation_id, workspace_id, shift_assignment_id, shift_id, staff_profile_id, clock_in_at, status, clock_in_method)
         VALUES ($1, $2, $3, $4, $5, now(), 'clocked_in', 'staff')`],
      ['a clock-in disguised as a manager-recorded one', 'c',
        `INSERT INTO core.attendance (organisation_id, workspace_id, shift_assignment_id, shift_id, staff_profile_id, clock_in_at, status, clock_in_method)
         VALUES ($1, $2, $3, $4, $5, now(), 'clocked_in', 'manager_correction')`],
      ['a clock-in with a break already set', 'c',
        `INSERT INTO core.attendance (organisation_id, workspace_id, shift_assignment_id, shift_id, staff_profile_id, clock_in_at, status, clock_in_method, break_minutes)
         VALUES ($1, $2, $3, $4, $5, now(), 'clocked_in', 'staff', 0)`],
    ])('Staff C cannot insert %s (42501)', async (_label, seatOf, sql) => {
      expect(await as({ user: u.staffC }, () => code(app.query(sql, [w.org, w.id, seat[seatOf as 'b' | 'c'], shift, p.c])))).toBe('42501');
    });

    it('Staff C cannot insert a clock-in back-dated forty minutes, still inside the clock-in window (23514, attendance_staff_punch_window)', async () => {
      const result = await as({ user: u.staffC }, () =>
        code(
          app.query(
            `INSERT INTO core.attendance (organisation_id, workspace_id, shift_assignment_id, shift_id, staff_profile_id, clock_in_at, status, clock_in_method)
             VALUES ($1, $2, $3, $4, $5, now() - interval '40 minutes', 'clocked_in', 'staff')`,
            [w.org, w.id, seat.c, shift, p.c],
          ),
        ),
      );
      expect(result).toBe('23514');
    });

    it.each([
      ['a clock-in back-dated three hours (before the booking start minus 15 minutes)', 'c', `clock_timestamp() - interval '3 hours'`, 'false', 'NULL'],
      ['a clock-in for a shift that starts in five hours (its clock-in window is not open)', 'c5', 'clock_timestamp()', 'false', 'NULL'],
      ['a clock-in marked location_verified with no coordinates', 'c', 'clock_timestamp()', 'true', 'NULL'],
    ])('Staff C cannot insert %s (42501)', async (_label, seatOf, at, verified, lat) => {
      const shiftOf = seatOf === 'c5' ? shift5 : shift;
      const result = await as({ user: u.staffC }, () =>
        code(
          app.query(
            `INSERT INTO core.attendance (organisation_id, workspace_id, shift_assignment_id, shift_id, staff_profile_id, clock_in_at, status, clock_in_method,
                                          location_verified, clock_in_lat, clock_in_lng)
             VALUES ($1, $2, $3, $4, $5, ${at}, 'clocked_in', 'staff', ${verified}, ${lat}, ${lat})`,
            [w.org, w.id, seat[seatOf as 'c' | 'c5'], shiftOf, p.c],
          ),
        ),
      );
      expect(result).toBe('42501');
    });

    it('Staff C cannot pin created_at a day back on their own clock-in (23514, attendance_staff_punch_window)', async () => {
      const err = await as({ user: u.staffC }, () =>
        app
          .query(
            `INSERT INTO core.attendance (organisation_id, workspace_id, shift_assignment_id, shift_id, staff_profile_id, clock_in_at, status, clock_in_method, created_at)
             VALUES ($1, $2, $3, $4, $5, clock_timestamp(), 'clocked_in', 'staff', now() - interval '1 day')`,
            [w.org, w.id, seat.c, shift, p.c],
          )
          .then(() => null, (e: { code?: string; constraint?: string }) => e),
      );
      expect(err).toMatchObject({ code: '23514', constraint: 'attendance_staff_punch_window' });
    });

    it('a clock-out claiming the full elapse on a shift with a 30-minute unpaid break is refused (42501): computeWorkedMinutes allows 30 of 60', async () => {
      const before = await stored(openA);
      expect(
        await asStaffA(() =>
          code(
            app.query(
              `UPDATE core.attendance SET clock_out_at = clock_timestamp(), status = 'clocked_out', worked_minutes = 60, earned_pence = 1200, clock_out_method = 'manual'
                WHERE id = $1`,
              [openA],
            ),
          ),
        ),
      ).toBe('42501');
      expect(await stored(openA)).toEqual(before);
    });

    it("performClockOut's exact UPDATE on an open row whose booking ended three hours ago is refused (42501): past end + 120 min the clock-out is the manager's recovery", async () => {
      let late = '';
      const result = await stagedAs(
        u.staffA,
        async () => {
          // Staff A may hold one open attendance: close today's (as the superuser) and stage the late one, clocked in 6 h ago.
          await admin.query(`UPDATE core.attendance SET status = 'clocked_out', clock_out_at = now(), worked_minutes = 30, earned_pence = 600, clock_out_method = 'manual' WHERE id = $1`, [openA]);
          late = (
            await admin.query(
              `INSERT INTO core.attendance (organisation_id, workspace_id, shift_assignment_id, shift_id, staff_profile_id, clock_in_at, status, clock_in_method)
               VALUES ($1, $2, $3, $4, $5, now() - interval '6 hours', 'clocked_in', 'staff') RETURNING id`,
              [w.org, w.id, seat.aLate, shiftLate, p.a],
            )
          ).rows[0].id;
        },
        async () => {
          const before = (await admin.query(`SELECT status, clock_out_at, worked_minutes FROM core.attendance WHERE id = $1`, [late])).rows[0];
          // clock_out_at = now() with zero worked minutes and pay: every other clause passes whatever the clock skew between
          // the test host and the database, so only the closing bound can refuse it.
          const c = await savepointCode(PERFORM_CLOCK_OUT_SQL, [new Date(), 'clocked_out', 0, 0, null, null, null, false, 'manual', late, 'clocked_in', null, null]);
          const after = (await admin.query(`SELECT status, clock_out_at, worked_minutes FROM core.attendance WHERE id = $1`, [late])).rows[0];
          return { c, before, after };
        },
      );
      expect(result.c).toBe('42501');
      expect(result.before).toMatchObject({ status: 'clocked_in', clock_out_at: null, worked_minutes: null });
      expect(result.after).toEqual(result.before);
    });

    it('a clock-out cannot turn location_verified on at a venue that does not enforce its geofence (42501); unverified, the same clock-out passes', async () => {
      let open5 = '';
      const result = await stagedAs(
        u.staffC,
        async () => {
          open5 = (
            await admin.query(
              `INSERT INTO core.attendance (organisation_id, workspace_id, shift_assignment_id, shift_id, staff_profile_id, clock_in_at, status, clock_in_method)
               VALUES ($1, $2, $3, $4, $5, now() - interval '1 minute', 'clocked_in', 'staff') RETURNING id`,
              [w.org, w.id, seat.c5, shift5, p.c],
            )
          ).rows[0].id;
        },
        async () => {
          // The same method, coordinates and figures in both calls: only the verified flag (the geofence clause) differs.
          const verified = await savepointCode(PERFORM_CLOCK_OUT_SQL, [new Date(), 'clocked_out', 0, 0, 51.5, -0.12, 9, true, 'manual', open5, 'clocked_in', null, null]);
          const stillOpen = (await admin.query(`SELECT status, location_verified FROM core.attendance WHERE id = $1`, [open5])).rows[0];
          const plain = await savepointCode(PERFORM_CLOCK_OUT_SQL, [new Date(), 'clocked_out', 0, 0, 51.5, -0.12, 9, false, 'manual', open5, 'clocked_in', null, null]);
          return { verified, stillOpen, plain };
        },
      );
      expect(result.verified).toBe('42501');
      expect(result.stillOpen).toEqual({ status: 'clocked_in', location_verified: false });
      expect(result.plain).toBe('ok');
    });

    it('a clock-out cannot turn location_verified on without clock-out coordinates, even at a venue that enforces its geofence (42501, row unchanged)', async () => {
      const result = await stagedAs(
        u.staffA,
        async () => undefined,
        async () => {
          const before = (await admin.query(`SELECT status, clock_out_at, location_verified FROM core.attendance WHERE id = $1`, [openA])).rows[0];
          const c = await savepointCode(PERFORM_CLOCK_OUT_SQL, [new Date(), 'clocked_out', 0, 0, null, null, null, true, 'manual', openA, 'clocked_in', null, null]);
          const after = (await admin.query(`SELECT status, clock_out_at, location_verified FROM core.attendance WHERE id = $1`, [openA])).rows[0];
          return { c, before, after };
        },
      );
      expect(result.c).toBe('42501');
      expect(result.before).toMatchObject({ status: 'clocked_in', clock_out_at: null, location_verified: false });
      expect(result.after).toEqual(result.before);
    });

    it('staff_profile_id cannot move: Staff A cannot hand their row to Staff B (42501), nor pull Staff B\'s row onto themselves (hidden: 0 rows; the guard alone: 42501)', async () => {
      const beforeA = await stored(openA);
      const beforeB = await stored(openB);
      const move = `UPDATE core.attendance SET staff_profile_id = $2 WHERE id = $1`;
      expect(await asStaffA(() => code(app.query(move, [openA, p.b])))).toBe('42501');
      expect(await ownerCount(openB)).toBe(1);
      expect(await asStaffA(() => rowCount(move, [openB, p.a]))).toBe(0);
      expect(await guardAlone({ user: u.staffA }, move, [openB, p.a])).toBe('42501');
      expect(await stored(openA)).toEqual(beforeA);
      expect(await stored(openB)).toEqual(beforeB);
    });
  });

  describe("abuse cases: Staff C on Staff A's attendance (not the subject, not a manager)", () => {
    it.each([
      ['UPDATE (moves A\'s clock-in)', 'open', `UPDATE core.attendance SET clock_in_at = clock_in_at - interval '2 hours' WHERE id = $1`],
      ['UPDATE (approves A\'s closed row)', 'closed', `UPDATE core.attendance SET status = 'approved' WHERE id = $1`],
      ['DELETE', 'closed', `DELETE FROM core.attendance WHERE id = $1`],
    ])('%s touches nothing (the staff-scope RLS hides the row: 0 rows), the guard alone refuses it (42501), and the row is unchanged', async (_label, which, sql) => {
      const id = which === 'open' ? openA : closedA;
      const before = await stored(id);
      expect(await ownerCount(id)).toBe(1);
      expect(await as({ user: u.staffC }, () => rowCount(sql, [id]))).toBe(0);
      expect(await guardAlone({ user: u.staffC }, sql, [id])).toBe('42501');
      expect(await stored(id)).toEqual(before);
    });

    it("INSERT of an attendance on Staff A's booking is refused (42501)", async () => {
      const n = Number((await admin.query(`SELECT count(*)::int AS n FROM core.attendance WHERE shift_assignment_id = $1`, [seat.a])).rows[0].n);
      expect(
        await as({ user: u.staffC }, () =>
          code(
            app.query(
              `INSERT INTO core.attendance (organisation_id, workspace_id, shift_assignment_id, shift_id, staff_profile_id, clock_in_at, status, clock_in_method)
               VALUES ($1, $2, $3, $4, $5, clock_timestamp(), 'clocked_in', 'staff')`,
              [w.org, w.id, seat.a, shift, p.a],
            ),
          ),
        ),
      ).toBe('42501');
      expect(Number((await admin.query(`SELECT count(*)::int AS n FROM core.attendance WHERE shift_assignment_id = $1`, [seat.a])).rows[0].n)).toBe(n);
    });

    it('a worker marker with a USER bound is not the Worker (42501, the row is unchanged)', async () => {
      // The staff-scope RLS shows the row to the worker marker, so here the guard itself refuses.
      const before = await stored(openA);
      expect(await as({ user: u.staffC, worker: true }, () => code(app.query(`UPDATE core.attendance SET status = 'missing_clock_out' WHERE id = $1`, [openA])))).toBe('42501');
      expect(await stored(openA)).toEqual(before);
    });

    it("a Venue Manager of ANOTHER venue cannot write it (hidden: 0 rows; the guard alone: 42501); the shift venue's own Venue Manager cannot move it to a venue they do not manage (42501)", async () => {
      const approve = `UPDATE core.attendance SET status = 'approved' WHERE id = $1`;
      expect(await ownerCount(closedA)).toBe(1);
      expect(await as({ user: u.vm2 }, () => rowCount(approve, [closedA]))).toBe(0);
      expect(await guardAlone({ user: u.vm2 }, approve, [closedA])).toBe('42501');
      expect(await as({ user: u.vm1 }, () => code(app.query(`UPDATE core.attendance SET shift_id = $2 WHERE id = $1`, [openA, shift5])))).toBe('42501');
    });
  });

  describe('a manager who is ALSO the row\'s staff member (owner trade-off: nobody reviews their own hours)', () => {
    it('cannot correct their own attendance (42501), but still corrects a colleague\'s', async () => {
      const before = await stored(openD);
      expect(await as({ user: u.staffD }, () => code(app.query(`UPDATE core.attendance SET clock_in_at = clock_in_at - interval '15 minutes' WHERE id = $1`, [openD])))).toBe('42501');
      expect(await stored(openD)).toEqual(before);
      expect(await as({ user: u.staffD }, () => rowCount(`UPDATE core.attendance SET clock_in_at = clock_in_at - interval '15 minutes' WHERE id = $1`, [openA]))).toBe(1);
    });
  });

  describe('the paths the service uses still work', () => {
    it("Staff C's live clock-in (AttendanceService.clockIn's row) is admitted", async () => {
      const n = await as({ user: u.staffC }, () =>
        rowCount(
          `INSERT INTO core.attendance (organisation_id, workspace_id, shift_assignment_id, shift_id, staff_profile_id, clock_in_at, status, clock_in_lat, clock_in_lng,
                                        clock_in_accuracy_m, location_verified, clock_in_method, clock_in_captured_at)
           VALUES ($1, $2, $3, $4, $5, clock_timestamp(), 'clocked_in', 51.5, -0.12, 12, true, 'staff', now())`,
          [w.org, w.id, seat.c, shift, p.c],
        ),
      );
      expect(n).toBe(1);
    });

    it("Staff A's live clock-out (performClockOut's exact UPDATE) is admitted", async () => {
      const n = await asStaffA(() =>
        rowCount(
          `UPDATE core.attendance
              SET clock_out_at = $1, status = $2, worked_minutes = $3, earned_pence = $4,
                  clock_out_lat = $5, clock_out_lng = $6, clock_out_accuracy_m = $7,
                  location_verified = location_verified OR $8, clock_out_method = $9,
                  clock_out_by = $12, clock_out_reason = $13, updated_at = now()
            WHERE id = $10 AND status = $11`,
          // 60 minutes elapsed minus the shift's 30-minute unpaid break (computeWorkedMinutes), as the service computes it.
          [new Date(), 'clocked_out', 30, 600, 51.5, -0.12, 9, false, 'manual', openA, 'clocked_in', null, null],
        ),
      );
      expect(n).toBe(1);
    });

    it("a Venue Manager of the shift's venue approves Staff A's closed attendance and corrects the open one", async () => {
      expect(await as({ user: u.vm1 }, () => rowCount(`UPDATE core.attendance SET status = 'approved' WHERE id = $1`, [closedA]))).toBe(1);
      expect(await as({ user: u.vm1 }, () => rowCount(`UPDATE core.attendance SET clock_in_at = clock_in_at - interval '5 minutes' WHERE id = $1`, [openA]))).toBe(1);
    });

    it('a Manager corrects Staff A\'s clock-in and records attendance for Staff C (not the subject: unchanged)', async () => {
      expect(await as({ user: u.manager }, () => rowCount(`UPDATE core.attendance SET clock_in_at = clock_in_at - interval '15 minutes', break_minutes = 30 WHERE id = $1`, [openA]))).toBe(1);
      const n = await as({ user: u.manager }, () =>
        rowCount(
          `INSERT INTO core.attendance (organisation_id, workspace_id, shift_assignment_id, shift_id, staff_profile_id, clock_in_at, clock_out_at, status, worked_minutes,
                                        earned_pence, clock_in_method, clock_out_method)
           VALUES ($1, $2, $3, $4, $5, now() - interval '1 hour', now() - interval '10 minutes', 'under_review', 50, 1000, 'manager_correction', 'manager_correction')`,
          [w.org, w.id, seat.c, shift, p.c],
        ),
      );
      expect(n).toBe(1);
    });

    it('the Worker (no user bound) flags a missing clock-out and stamps post-shift milestones', async () => {
      expect(await as({ worker: true }, () => rowCount(`UPDATE core.attendance SET status = 'missing_clock_out' WHERE id = $1`, [openA]))).toBe(1);
      expect(
        await as({ worker: true }, () =>
          rowCount(`UPDATE core.attendance SET post_shift_completed_at = clock_out_at + make_interval(hours => 1), updated_at = now() WHERE id = $1`, [closedA]),
        ),
      ).toBe(1);
    });

    it('a definer (SET ROLE crewflow) with Staff A\'s context still passes the guard', async () => {
      await admin.query('BEGIN');
      try {
        await admin.query('SET LOCAL ROLE crewflow');
        await admin.query(`SELECT set_config('rab.organisation_id', $1, true), set_config('rab.workspace_id', $2, true), set_config('rab.user_id', $3, true)`, [
          w.org,
          w.id,
          u.staffA,
        ]);
        expect((await admin.query(`UPDATE core.attendance SET clock_in_at = clock_in_at - interval '1 minute' WHERE id = $1`, [openA])).rowCount).toBe(1);
      } finally {
        await admin.query('ROLLBACK');
      }
    });
  });

  it('zero rows from core.attendance with no tenant context bound (runtime login); an UPDATE touches nothing', async () => {
    const before = await stored(openA);
    expect(await as(null, async () => Number((await app.query(`SELECT count(*)::int AS n FROM core.attendance`)).rows[0].n))).toBe(0);
    expect(await as(null, () => rowCount(`UPDATE core.attendance SET clock_in_at = now() WHERE id = $1`, [openA]))).toBe(0);
    expect(await stored(openA)).toEqual(before);
  });

  it('down() drops the trigger and the function, up() restores them (rolled back); a re-run of up() is a no-op', async () => {
    const migration = new AttendanceStaffPunchGuard1786723220000();
    const state = async () => ({
      fns: (await admin.query(CORE_STAFF_PUNCH_GUARD_FUNCTION_SQL)).rows,
      triggers: (await admin.query(CORE_STAFF_PUNCH_GUARD_TRIGGER_SQL)).rows,
    });
    const before = await state();
    expect(before.triggers).toEqual([{ name: 'attendance_staff_punch_guard', enabled: 'O', tgtype: 31, fn: 'core.attendance_staff_punch_guard()' }]);
    await admin.query('BEGIN');
    try {
      await migration.down(runnerOf(admin));
      expect(await state()).toEqual({ fns: [], triggers: [] });
      await migration.up(runnerOf(admin));
      await migration.up(runnerOf(admin));
      // up() restores #368's body; the 0.8.0 chain then replaces it with Decision 106's, as its migration does.
      await new AttendanceStaffPunchGuardOffline1786723540000().up(runnerOf(admin));
      expect(await state()).toEqual(before);
    } finally {
      await admin.query('ROLLBACK');
    }
    expect(await state()).toEqual(before);
  });
});
