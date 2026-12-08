import { Client } from 'pg';

import { SeededWorkspace } from './workspace-fixtures';

/**
 * Test-only fixture and abuse cases for the ATT-REF-01 staff write guard (core.staff_write_guard on shift_assignment, shift,
 * venue and shift_report), in `core` or the workspace schema of `w`. Seeded as the superuser (the guard lets it through).
 *
 * Venue X (geofence enforced) and venue Y; one job role. Shifts:
 *  - run     (X, in_progress, -2 h .. +6 h): Staff A's confirmed seat, not checked in, with an OPEN attendance;
 *  - fin     (X, completed, -30 h .. -26 h): Staff A's completed, reviewed seat; the shift report is FINALISED;
 *  - offer   (Y, offered, +24 h .. +30 h): Staff A's offered seat with a pending offer;
 *  - old     (Y, completed, -54 h .. -50 h): Staff A's no_show seat;
 *  - soon    (Y, confirmed, -10 min .. +4 h): Staff B's confirmed seat (the clock-in roll-up);
 *  - closing (Y, in_progress, -3 h .. -15 min): Staff B's confirmed seat with a CLOSED attendance (the clock-out completion);
 *  - settled (X, in_progress, -9 h .. -4 h): Staff B's completed seat only (no open seat: the completion roll-up).
 * A Manager of the workspace, a Venue Manager per venue, and a custom-role member with no staff or manager profile.
 */
export type GuardFixtureUser = 'staffA' | 'staffB' | 'manager' | 'vmX' | 'vmY' | 'member';

export interface GuardFixture {
  schema: string;
  users: Record<GuardFixtureUser, string>;
  profiles: { a: string; b: string };
  venues: { x: string; y: string };
  shifts: { run: string; fin: string; offer: string; old: string; soon: string; closing: string; settled: string };
  seats: { runA: string; finA: string; offerA: string; oldA: string; soonB: string; closingB: string; settledB: string };
  report: string;
}

export async function seedStaffWriteGuardFixture(admin: Client, w: SeededWorkspace, schema: string, tag: string): Promise<GuardFixture> {
  if (schema !== 'core' && schema !== w.schema) throw new Error('fixture schema must be core or the workspace schema');
  const q = `"${schema}"`;
  const one = async (sql: string, params: unknown[]) => (await admin.query(sql, params)).rows[0].id as string;
  const users = { staffA: '', staffB: '', manager: '', vmX: '', vmY: '', member: '' } as Record<GuardFixtureUser, string>;
  for (const k of Object.keys(users) as GuardFixtureUser[]) {
    users[k] = await one(`INSERT INTO core."user"(organisation_id, email, first_name, last_name, status) VALUES ($1, $2, 'Swg', $3, 'active') RETURNING id`, [
      w.org,
      `swg-${tag}-${k}@swg.invalid`,
      k,
    ]);
  }
  const profile = (user: string, label: string) =>
    one(`INSERT INTO ${q}.staff_profile (organisation_id, workspace_id, user_id, staff_ref, created_by) VALUES ($1, $2, $3, $4, $5) RETURNING id`, [
      w.org,
      w.id,
      user,
      `SWG-${tag}-${label}`,
      w.owner,
    ]);
  const profiles = { a: await profile(users.staffA, 'a'), b: await profile(users.staffB, 'b') };
  const manager = (user: string, type: string) =>
    one(`INSERT INTO core.manager_profile (organisation_id, user_id, type, workspace_id) VALUES ($1, $2, $3, $4) RETURNING id`, [w.org, user, type, w.id]);
  await manager(users.manager, 'internal');
  const vmX = await manager(users.vmX, 'venue');
  const vmY = await manager(users.vmY, 'venue');
  const venues = {
    x: await one(
      `INSERT INTO ${q}.venue (organisation_id, workspace_id, name, created_by, enforce_geofence, lat, lng, geofence_radius_m)
       VALUES ($1, $2, $3, $4, true, 51.5, -0.12, 150) RETURNING id`,
      [w.org, w.id, `SWG X ${tag}`, w.owner],
    ),
    y: await one(`INSERT INTO ${q}.venue (organisation_id, workspace_id, name, created_by) VALUES ($1, $2, $3, $4) RETURNING id`, [w.org, w.id, `SWG Y ${tag}`, w.owner]),
  };
  for (const [vm, v] of [[vmX, venues.x], [vmY, venues.y]]) {
    await admin.query(`INSERT INTO ${q}.manager_venue (organisation_id, manager_profile_id, venue_id, workspace_id) VALUES ($1, $2, $3, $4)`, [w.org, vm, v, w.id]);
  }
  const role = await one(`INSERT INTO ${q}.job_role (organisation_id, workspace_id, name) VALUES ($1, $2, $3) RETURNING id`, [w.org, w.id, `SWG role ${tag}`]);
  const shift = (venue: string, status: string, from: string, to: string) =>
    one(
      `INSERT INTO ${q}.shift (organisation_id, workspace_id, venue_id, job_role_id, starts_at, ends_at, required_count, pay_rate_pence, status, created_by, break_minutes)
       VALUES ($1, $2, $3, $4, now() + $5::interval, now() + $6::interval, 3, 1200, $7, $8, 30) RETURNING id`,
      [w.org, w.id, venue, role, from, to, status, w.owner],
    );
  const shifts = {
    run: await shift(venues.x, 'in_progress', '-2 hours', '6 hours'),
    fin: await shift(venues.x, 'completed', '-30 hours', '-26 hours'),
    offer: await shift(venues.y, 'offered', '24 hours', '30 hours'),
    old: await shift(venues.y, 'completed', '-54 hours', '-50 hours'),
    soon: await shift(venues.y, 'confirmed', '-10 minutes', '4 hours'),
    closing: await shift(venues.y, 'in_progress', '-3 hours', '-15 minutes'),
    settled: await shift(venues.x, 'in_progress', '-9 hours', '-4 hours'),
  };
  const seat = (s: string, p: string, status: string, from: string, to: string, reviewed = false) =>
    one(
      `INSERT INTO ${q}.shift_assignment (organisation_id, workspace_id, shift_id, staff_profile_id, status, pay_rate_snapshot_pence, assigned_by, period,
                                          attendance_reviewed_at, attendance_reviewed_by)
       VALUES ($1, $2, $3, $4, $5, 1200, $6, tstzrange(now() + $7::interval, now() + $8::interval, '[)'),
               CASE WHEN $9 THEN now() - interval '20 hours' END, CASE WHEN $9 THEN $6::uuid END) RETURNING id`,
      [w.org, w.id, s, p, status, w.owner, from, to, reviewed],
    );
  const seats = {
    runA: await seat(shifts.run, profiles.a, 'confirmed', '-2 hours', '6 hours'),
    finA: await seat(shifts.fin, profiles.a, 'completed', '-30 hours', '-26 hours', true),
    offerA: await seat(shifts.offer, profiles.a, 'offered', '24 hours', '30 hours'),
    oldA: await seat(shifts.old, profiles.a, 'no_show', '-54 hours', '-50 hours'),
    soonB: await seat(shifts.soon, profiles.b, 'confirmed', '-10 minutes', '4 hours'),
    closingB: await seat(shifts.closing, profiles.b, 'confirmed', '-3 hours', '-15 minutes'),
    settledB: await seat(shifts.settled, profiles.b, 'completed', '-9 hours', '-4 hours'),
  };
  await admin.query(
    `INSERT INTO ${q}.job_offer (organisation_id, shift_assignment_id, staff_profile_id, status, sent_at, expires_at, estimated_pay_pence, created_by, workspace_id)
     VALUES ($1, $2, $3, 'pending', now(), now() + interval '12 hours', 7200, $4, $5)`,
    [w.org, seats.offerA, profiles.a, w.owner, w.id],
  );
  await admin.query(
    `INSERT INTO ${q}.attendance (organisation_id, workspace_id, shift_assignment_id, shift_id, staff_profile_id, clock_in_at, status)
     VALUES ($1, $2, $3, $4, $5, now() - interval '1 hour', 'clocked_in')`,
    [w.org, w.id, seats.runA, shifts.run, profiles.a],
  );
  await admin.query(
    `INSERT INTO ${q}.attendance (organisation_id, workspace_id, shift_assignment_id, shift_id, staff_profile_id, clock_in_at, clock_out_at, status)
     VALUES ($1, $2, $3, $4, $5, now() - interval '3 hours', now() - interval '20 minutes', 'clocked_out')`,
    [w.org, w.id, seats.closingB, shifts.closing, profiles.b],
  );
  const report = await one(
    `INSERT INTO ${q}.shift_report (organisation_id, workspace_id, shift_id, status, finalised_at, finalised_by) VALUES ($1, $2, $3, 'finalised', now() - interval '20 hours', $4) RETURNING id`,
    [w.org, w.id, shifts.fin, users.manager],
  );
  return { schema, users, profiles, venues, shifts, seats, report };
}

export interface GuardCaseContext {
  app: () => Client;
  admin: () => Client;
  w: () => SeededWorkspace;
  fx: () => GuardFixture;
}

type Who = { user?: string; worker?: boolean } | null;
const GUARDED = ['shift_assignment', 'shift', 'venue', 'shift_report'] as const;

/**
 * The ATT-REF-01 abuse cases and the admitted paths, as the RUNTIME login (crewflow_owner) on one copy. Registered inside the
 * caller's describe. A refused statement runs in its own transaction and the row is re-read by the superuser afterwards
 * (unchanged); an admitted write runs in a transaction that is always rolled back, so the fixture never changes.
 */
export function registerStaffWriteGuardCases(ctx: GuardCaseContext): void {
  const q = () => `"${ctx.fx().schema}"`;
  const bind = async (c: Client, who: Who) => {
    if (!who) return;
    await c.query(
      `SELECT set_config('rab.organisation_id', $1, true), set_config('rab.workspace_id', $2, true), set_config('rab.user_id', $3, true),
              set_config('rab.actor_type', $4, true)`,
      [ctx.w().org, ctx.w().id, who.user ?? '', who.worker ? 'worker' : ''],
    );
  };
  /** The stored row (superuser read). */
  const row = async (table: string, id: string) => (await ctx.admin().query(`SELECT pg_catalog.to_jsonb(t) AS r FROM ${q()}.${table} t WHERE t.id = $1`, [id])).rows[0]?.r ?? null;
  /** Runs `sql` as `who` in its own transaction; returns the SQLSTATE ('ok' if none) and the error message. Always rolled back. */
  const attempt = async (who: Who, sql: string, params: unknown[] = []): Promise<{ code: string; message?: string; rows?: number }> => {
    const app = ctx.app();
    await app.query('BEGIN');
    try {
      await bind(app, who);
      const r = await app.query(sql, params);
      return { code: 'ok', rows: r.rowCount ?? 0 };
    } catch (e) {
      const err = e as { code?: string; message?: string };
      return { code: err.code ?? 'error', message: err.message };
    } finally {
      await app.query('ROLLBACK');
    }
  };
  /** A refusal: 42501 with the guard's prefix, and the row the statement targeted is unchanged. */
  const refused = async (who: Who, table: string, id: string, sql: string, params: unknown[] = []) => {
    const before = await row(table, id);
    expect(before).not.toBeNull();
    const out = await attempt(who, sql, params);
    expect(out).toMatchObject({ code: '42501', message: expect.stringMatching(/^staff write guard: /) });
    expect(await row(table, id)).toEqual(before);
  };
  /** An admitted write: no error, exactly `rows` rows touched (rolled back). */
  const admitted = async (who: Who, sql: string, params: unknown[] = [], rows = 1) => {
    expect(await attempt(who, sql, params)).toEqual({ code: 'ok', rows });
  };
  const A = (): Who => ({ user: ctx.fx().users.staffA });
  const B = (): Who => ({ user: ctx.fx().users.staffB });
  const M = (): Who => ({ user: ctx.fx().users.manager });
  const WORKER: Who = { worker: true };

  describe('Staff A (their own runtime session) is refused, 42501, the row unchanged', () => {
    it('their own seat: period widened and break_minutes = 0 (the ATT-REF-01 case)', async () => {
      const { seats } = ctx.fx();
      await refused(A(), 'shift_assignment', seats.runA, `UPDATE ${q()}.shift_assignment SET period = tstzrange(lower(period) - interval '1 hour', upper(period) + interval '2 hours', '[)'), break_minutes = 0 WHERE id = $1`, [seats.runA]);
      await refused(A(), 'shift_assignment', seats.runA, `UPDATE ${q()}.shift_assignment SET break_minutes = 0 WHERE id = $1`, [seats.runA]);
    });

    it('their own seat: the rate snapshot, the staff member, the shift, the review stamp', async () => {
      const { seats, profiles, shifts } = ctx.fx();
      await refused(A(), 'shift_assignment', seats.runA, `UPDATE ${q()}.shift_assignment SET pay_rate_snapshot_pence = 99999 WHERE id = $1`, [seats.runA]);
      await refused(A(), 'shift_assignment', seats.runA, `UPDATE ${q()}.shift_assignment SET staff_profile_id = $2 WHERE id = $1`, [seats.runA, profiles.b]);
      await refused(A(), 'shift_assignment', seats.runA, `UPDATE ${q()}.shift_assignment SET shift_id = $2 WHERE id = $1`, [seats.runA, shifts.settled]);
      await refused(A(), 'shift_assignment', seats.finA, `UPDATE ${q()}.shift_assignment SET attendance_reviewed_at = NULL, attendance_reviewed_by = NULL WHERE id = $1`, [seats.finA]);
    });

    it('their own seat: a status the staff paths never set (revive a no-show, self-confirm, complete with an open attendance, un-complete)', async () => {
      const { seats } = ctx.fx();
      await refused(A(), 'shift_assignment', seats.oldA, `UPDATE ${q()}.shift_assignment SET status = 'confirmed' WHERE id = $1`, [seats.oldA]);
      await refused(A(), 'shift_assignment', seats.offerA, `UPDATE ${q()}.shift_assignment SET status = 'confirmed' WHERE id = $1`, [seats.offerA]);
      await refused(A(), 'shift_assignment', seats.runA, `UPDATE ${q()}.shift_assignment SET status = 'completed' WHERE id = $1`, [seats.runA]);
      await refused(A(), 'shift_assignment', seats.finA, `UPDATE ${q()}.shift_assignment SET status = 'confirmed' WHERE id = $1`, [seats.finA]);
    });

    it("another staff member's seat, an inserted seat, a deleted seat, a rewritten check-in", async () => {
      const { seats, shifts, profiles } = ctx.fx();
      await refused(A(), 'shift_assignment', seats.closingB, `UPDATE ${q()}.shift_assignment SET status = 'completed' WHERE id = $1`, [seats.closingB]);
      const inserted = await attempt(
        A(),
        `INSERT INTO ${q()}.shift_assignment (organisation_id, workspace_id, shift_id, staff_profile_id, status, pay_rate_snapshot_pence, period)
         VALUES ($1, $2, $3, $4, 'confirmed', 99999, tstzrange(now() - interval '9 hours', now() - interval '4 hours', '[)'))`,
        [ctx.w().org, ctx.w().id, shifts.settled, profiles.a],
      );
      expect(inserted).toMatchObject({ code: '42501', message: expect.stringMatching(/^staff write guard: /) });
      await refused(A(), 'shift_assignment', seats.finA, `DELETE FROM ${q()}.shift_assignment WHERE id = $1`, [seats.finA]);
      // The check-in is written once; a second write that moves it is refused (in one transaction, so the first is staged).
      const app = ctx.app();
      await app.query('BEGIN');
      try {
        await bind(app, A());
        await app.query(`UPDATE ${q()}.shift_assignment SET checked_in_at = now(), check_in_source = 'qr' WHERE id = $1 AND status = 'confirmed' AND checked_in_at IS NULL`, [seats.runA]);
        await expect(app.query(`UPDATE ${q()}.shift_assignment SET checked_in_at = now() - interval '2 hours' WHERE id = $1`, [seats.runA])).rejects.toMatchObject({ code: '42501' });
      } finally {
        await app.query('ROLLBACK');
      }
    });

    it("the venue's enforce_geofence, offline_attendance_enabled and geofence fields", async () => {
      const { venues } = ctx.fx();
      await refused(A(), 'venue', venues.x, `UPDATE ${q()}.venue SET enforce_geofence = false WHERE id = $1`, [venues.x]);
      await refused(A(), 'venue', venues.x, `UPDATE ${q()}.venue SET offline_attendance_enabled = true WHERE id = $1`, [venues.x]);
      await refused(A(), 'venue', venues.x, `UPDATE ${q()}.venue SET lat = 0, lng = 0, geofence_radius_m = 100000 WHERE id = $1`, [venues.x]);
      await refused(A(), 'venue', venues.y, `UPDATE ${q()}.venue SET enforce_geofence = true WHERE id = $1`, [venues.y]);
      await refused(A(), 'venue', venues.y, `DELETE FROM ${q()}.venue WHERE id = $1`, [venues.y]);
    });

    it('a finalised shift report reset to pending (and restored), deleted, or a report inserted', async () => {
      const { report, shifts } = ctx.fx();
      await refused(A(), 'shift_report', report, `UPDATE ${q()}.shift_report SET status = 'pending', finalised_at = NULL, finalised_by = NULL WHERE id = $1`, [report]);
      await refused(A(), 'shift_report', report, `UPDATE ${q()}.shift_report SET finalised_at = now() WHERE id = $1`, [report]);
      await refused(A(), 'shift_report', report, `DELETE FROM ${q()}.shift_report WHERE id = $1`, [report]);
      const inserted = await attempt(A(), `INSERT INTO ${q()}.shift_report (organisation_id, workspace_id, shift_id) VALUES ($1, $2, $3)`, [ctx.w().org, ctx.w().id, shifts.run]);
      expect(inserted).toMatchObject({ code: '42501', message: expect.stringMatching(/^staff write guard: /) });
    });

    it("a shift's scheduling and pay fields, and any status move the staff paths never make", async () => {
      const { shifts } = ctx.fx();
      await refused(A(), 'shift', shifts.run, `UPDATE ${q()}.shift SET starts_at = starts_at - interval '1 hour', ends_at = ends_at + interval '3 hours' WHERE id = $1`, [shifts.run]);
      await refused(A(), 'shift', shifts.run, `UPDATE ${q()}.shift SET break_minutes = 0 WHERE id = $1`, [shifts.run]);
      await refused(A(), 'shift', shifts.run, `UPDATE ${q()}.shift SET pay_rate_pence = 99999 WHERE id = $1`, [shifts.run]);
      await refused(A(), 'shift', shifts.run, `UPDATE ${q()}.shift SET status = 'cancelled' WHERE id = $1`, [shifts.run]);
      // in_progress -> completed while Staff A's own seat is still open; confirmed -> in_progress without a confirmed seat.
      await refused(A(), 'shift', shifts.run, `UPDATE ${q()}.shift SET status = 'completed', updated_at = now() WHERE id = $1`, [shifts.run]);
      await refused(A(), 'shift', shifts.soon, `UPDATE ${q()}.shift SET status = 'in_progress', updated_at = now() WHERE id = $1`, [shifts.soon]);
      await refused(A(), 'shift', shifts.fin, `DELETE FROM ${q()}.shift WHERE id = $1`, [shifts.fin]);
    });
  });

  describe('the same refusal for a Venue Manager outside their venue and for a session with no user bound', () => {
    it('Venue Manager Y on venue X, its shift and its seat', async () => {
      const { venues, shifts, seats, users } = ctx.fx();
      const vmY: Who = { user: users.vmY };
      await refused(vmY, 'venue', venues.x, `UPDATE ${q()}.venue SET enforce_geofence = false WHERE id = $1`, [venues.x]);
      await refused(vmY, 'shift', shifts.run, `UPDATE ${q()}.shift SET pay_rate_pence = 99999 WHERE id = $1`, [shifts.run]);
      await refused(vmY, 'shift_assignment', seats.runA, `UPDATE ${q()}.shift_assignment SET break_minutes = 0 WHERE id = $1`, [seats.runA]);
      // A shift moved from venue Y (theirs) to venue X (not theirs): before AND after are checked.
      await refused(vmY, 'shift', shifts.soon, `UPDATE ${q()}.shift SET venue_id = $2 WHERE id = $1`, [shifts.soon, venues.x]);
    });

    it('tenant bound, no user, not the Worker', async () => {
      const { venues, report } = ctx.fx();
      await refused({}, 'venue', venues.x, `UPDATE ${q()}.venue SET enforce_geofence = false WHERE id = $1`, [venues.x]);
      await refused({}, 'shift_report', report, `UPDATE ${q()}.shift_report SET status = 'pending' WHERE id = $1`, [report]);
    });
  });

  describe('Staff paths the service makes still pass (each rolled back)', () => {
    it('OfferService.staffAccept / decline: offered -> staff_accepted, offered -> declined on their own seat', async () => {
      const { seats } = ctx.fx();
      await admitted(A(), `UPDATE ${q()}.shift_assignment SET status = 'staff_accepted' WHERE id = $1`, [seats.offerA]);
      await admitted(A(), `UPDATE ${q()}.shift_assignment SET status = 'declined' WHERE id = $1`, [seats.offerA]);
    });

    it("AttendanceService.checkIn's compare-and-set on their confirmed seat", async () => {
      const { seats } = ctx.fx();
      await admitted(
        A(),
        `UPDATE ${q()}.shift_assignment
            SET checked_in_at = now(), check_in_source = $2, check_in_location_verified = $3,
                check_in_distance_m = $4, check_in_accuracy_m = $5, check_in_captured_at = $6
          WHERE id = $1 AND status = 'confirmed' AND checked_in_at IS NULL`,
        [seats.runA, 'qr', true, 12, 8, new Date()],
      );
    });

    it('performClockOut: their confirmed seat -> completed once its attendance is clocked out', async () => {
      await admitted(B(), `UPDATE ${q()}.shift_assignment SET status = 'completed' WHERE id = $1`, [ctx.fx().seats.closingB]);
    });

    it('markShiftInProgress (a confirmed seat on the shift) and completeShiftIfSettled (no open seat left)', async () => {
      const { shifts } = ctx.fx();
      await admitted(B(), `UPDATE ${q()}.shift SET status = 'in_progress', updated_at = now() WHERE id = $1 AND status = 'confirmed'`, [shifts.soon]);
      await admitted(A(), `UPDATE ${q()}.shift SET status = 'completed', updated_at = now() WHERE id = $1 AND status = 'in_progress'`, [shifts.settled]);
    });
  });

  describe('managers, Venue Managers of the venue, the Worker and a custom-role member are unchanged (each rolled back)', () => {
    it('a Manager of the workspace changes the seat, the venue, the shift and the report, inserts and deletes', async () => {
      const { seats, venues, shifts, report } = ctx.fx();
      await admitted(M(), `UPDATE ${q()}.shift_assignment SET period = tstzrange(lower(period) - interval '30 minutes', upper(period), '[)'), break_minutes = 15, pay_rate_snapshot_pence = 1300 WHERE id = $1`, [seats.runA]);
      await admitted(M(), `UPDATE ${q()}.shift_assignment SET attendance_reviewed_at = NULL, attendance_reviewed_by = NULL WHERE id = $1`, [seats.finA]);
      await admitted(M(), `UPDATE ${q()}.venue SET enforce_geofence = false, geofence_radius_m = 300 WHERE id = $1`, [venues.x]);
      await admitted(M(), `UPDATE ${q()}.shift SET starts_at = starts_at - interval '1 hour', pay_rate_pence = 1300, status = 'cancelled' WHERE id = $1`, [shifts.run]);
      await admitted(M(), `UPDATE ${q()}.shift_report SET status = 'pending', finalised_at = NULL, finalised_by = NULL WHERE id = $1`, [report]);
      await admitted(M(), `DELETE FROM ${q()}.shift_report WHERE id = $1`, [report]);
      await admitted(M(), `INSERT INTO ${q()}.shift_report (organisation_id, workspace_id, shift_id) VALUES ($1, $2, $3)`, [ctx.w().org, ctx.w().id, shifts.run]);
    });

    it('Venue Manager X changes venue X, its shift and its seat', async () => {
      const { venues, shifts, seats, users } = ctx.fx();
      const vmX: Who = { user: users.vmX };
      await admitted(vmX, `UPDATE ${q()}.venue SET enforce_geofence = false WHERE id = $1`, [venues.x]);
      await admitted(vmX, `UPDATE ${q()}.shift SET notes = 'vm note' WHERE id = $1`, [shifts.run]);
      await admitted(vmX, `UPDATE ${q()}.shift_assignment SET break_minutes = 20 WHERE id = $1`, [seats.runA]);
    });

    it('the Worker (no user bound) moves seats, shifts and reports', async () => {
      const { seats, shifts, report } = ctx.fx();
      await admitted(WORKER, `UPDATE ${q()}.shift_assignment SET status = 'no_show' WHERE id = $1 AND status = 'confirmed'`, [seats.runA]);
      await admitted(WORKER, `UPDATE ${q()}.shift SET status = 'completed', updated_at = now() WHERE id = $1`, [shifts.run]);
      await admitted(WORKER, `UPDATE ${q()}.shift_report SET status = 'ready' WHERE id = $1`, [report]);
    });

    it('a custom-role workspace member (no staff or manager profile) is not a staff session: unchanged', async () => {
      await admitted({ user: ctx.fx().users.member }, `UPDATE ${q()}.shift SET notes = 'member note' WHERE id = $1`, [ctx.fx().shifts.run]);
    });
  });

  it('zero rows from the four tables with no tenant context bound (runtime login); an UPDATE touches nothing', async () => {
    const app = ctx.app();
    await app.query('BEGIN');
    try {
      for (const t of GUARDED) {
        expect((await app.query(`SELECT count(*)::int AS n FROM ${q()}.${t}`)).rows[0].n).toBe(0);
        expect((await app.query(`UPDATE ${q()}.${t} SET organisation_id = organisation_id`)).rowCount).toBe(0);
      }
    } finally {
      await app.query('ROLLBACK');
    }
  });
}
