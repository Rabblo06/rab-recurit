import 'reflect-metadata';
import { Client } from 'pg';

import { AttendanceStaffPunchGuard1786722160000 } from '../../database/typeorm/core/migrations/1786722160000-AttendanceStaffPunchGuard';
import { integrationTestDatabase, integrationTestDatabaseReady } from '../../database/typeorm/core/integration-test-database-gate';
import {
  CORE_STAFF_PUNCH_GUARD_FUNCTION_SQL,
  CORE_STAFF_PUNCH_GUARD_TRIGGER_SQL,
  coreStaffPunchGuardProblems,
} from '../../database/typeorm/workspace-schema/attendance-staff-punch-guard-sql';
import { SeededWorkspace, seedWorkspace } from './helpers/workspace-fixtures';

/**
 * Finding ATT-GUARD (review of #353; DRAFT SQL, throwaway databases only): AttendanceStaffPunchGuard1786722160000.
 * As the RUNTIME login (crewflow_owner) with a staff member's own tenant context bound — what a staff request's database session
 * is — the staff member can no longer rewrite their own clock or pay columns, insert a finished or back-dated attendance, or
 * delete their record: exactly their live clock-in and their live clock-out of an open row are admitted, at server time ±120 s.
 * Managers' corrections and recorded attendance, the Worker's status writes and definers are unchanged. Enforced by the
 * database, not by the service.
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
  const u = { manager: '', staffA: '', staffB: '', staffC: '' };
  const p = { a: '', b: '', c: '' };
  const seat = { a: '', b: '', c: '', a0: '' };
  let shift = '';
  let shift0 = '';
  /** Staff A's OPEN attendance (clocked in an hour ago) and their CLOSED attendance of yesterday. */
  let openA = '';
  let closedA = '';
  const runnerOf = (c: Client) => ({ isTransactionActive: true, query: async (sql: string, params?: unknown[]) => (await c.query(sql, params as unknown[])).rows }) as never;

  beforeAll(async () => {
    admin = new Client({ connectionString: adminUrl });
    app = new Client({ connectionString: appUrl });
    await admin.connect();
    await app.connect();
    w = await seedWorkspace(admin, `punch-${SFX}`);
    const one = async (sql: string, params: unknown[]) => (await admin.query(sql, params)).rows[0].id as string;
    const user = (label: string) =>
      one(`INSERT INTO core."user"(organisation_id, email, first_name, last_name, status) VALUES ($1, $2, 'Punch', $3, 'active') RETURNING id`, [
        w.org,
        `punch-${label}-${SFX}@punch.invalid`,
        label,
      ]);
    u.manager = await user('manager');
    await admin.query(`INSERT INTO core.manager_profile (organisation_id, user_id, type, workspace_id) VALUES ($1, $2, 'internal', $3)`, [w.org, u.manager, w.id]);
    const profile = async (label: 'A' | 'B' | 'C') => {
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
    const venue = await one(`INSERT INTO core.venue (organisation_id, workspace_id, name, created_by) VALUES ($1, $2, $3, $4) RETURNING id`, [w.org, w.id, `Punch ${SFX}`, u.manager]);
    const role = await one(`INSERT INTO core.job_role (organisation_id, workspace_id, name) VALUES ($1, $2, $3) RETURNING id`, [w.org, w.id, `Punch role ${SFX}`]);
    shift = await one(
      `INSERT INTO core.shift (organisation_id, workspace_id, venue_id, job_role_id, starts_at, ends_at, required_count, pay_rate_pence, status, created_by)
       VALUES ($1, $2, $3, $4, now() - interval '1 hour', now() + interval '7 hours', 3, 1200, 'in_progress', $5) RETURNING id`,
      [w.org, w.id, venue, role, u.manager],
    );
    shift0 = await one(
      `INSERT INTO core.shift (organisation_id, workspace_id, venue_id, job_role_id, starts_at, ends_at, required_count, pay_rate_pence, status, created_by)
       VALUES ($1, $2, $3, $4, now() - interval '30 hours', now() - interval '26 hours', 1, 1200, 'completed', $5) RETURNING id`,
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
    seat.c = await book(shift, p.c, 'confirmed', '-1 hour', '7 hours');
    seat.a0 = await book(shift0, p.a, 'completed', '-30 hours', '-26 hours');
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
    for (const table of ['attendance', 'shift_assignment', 'shift', 'venue', 'job_role', 'staff_profile', 'manager_profile']) {
      await admin?.query(`DELETE FROM core.${table} WHERE organisation_id = $1`, [w?.org]).catch(() => undefined);
    }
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
    expect(coreStaffPunchGuardProblems(fns, triggers)).toEqual([]);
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
            `UPDATE core.attendance SET clock_out_at = now() + interval '3 hours', status = 'clocked_out', worked_minutes = 240, earned_pence = 4800,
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

    it('Staff C cannot insert a clock-in back-dated three hours (23514, attendance_staff_punch_window)', async () => {
      const result = await as({ user: u.staffC }, () =>
        code(
          app.query(
            `INSERT INTO core.attendance (organisation_id, workspace_id, shift_assignment_id, shift_id, staff_profile_id, clock_in_at, status, clock_in_method)
             VALUES ($1, $2, $3, $4, $5, now() - interval '3 hours', 'clocked_in', 'staff')`,
            [w.org, w.id, seat.c, shift, p.c],
          ),
        ),
      );
      expect(result).toBe('23514');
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
          [new Date(), 'clocked_out', 60, 1200, 51.5, -0.12, 9, false, 'manual', openA, 'clocked_in', null, null],
        ),
      );
      expect(n).toBe(1);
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
    const migration = new AttendanceStaffPunchGuard1786722160000();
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
      expect(await state()).toEqual(before);
    } finally {
      await admin.query('ROLLBACK');
    }
    expect(await state()).toEqual(before);
  });
});
