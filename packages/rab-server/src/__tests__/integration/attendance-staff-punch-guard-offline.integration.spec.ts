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
 * Decision 106 and its review (DRAFT SQL, throwaway databases only): AttendanceStaffPunchGuardOffline1786723540000 replaces
 * #368's core.attendance_staff_punch_guard() for #353's offline provenance columns, and structure level 28 puts its trigger on
 * every workspace attendance. As the RUNTIME login with the staff member's tenant context bound:
 *  - a live punch is today's rule (offline_recorded false, no claimed time, time source NULL / 'server');
 *  - an offline punch is refused while the venue's offline attendance is disabled (D1 / D12: the venue CHECK keeps it so);
 *    with it enabled (the CHECK dropped inside a rolled-back transaction) it needs a claimed time and an offline source, the
 *    applied time the design derives (trusted clock-in = greatest(claim, start), untrusted = sync arrival, clock-out =
 *    least(claim, end)), inside the booking, never in the future, no untrusted clock-out, synced at server time, only on a
 *    seat not yet reviewed before the report is finalised, and offline_recorded never goes back to false;
 *  - a break start / end moves an open row between clocked_in and on_break and changes nothing else;
 *  - 'manager' is never a staff member's own time source.
 * Runs on core (HWS off) or, once the cutover is active, in the workspace's own schema (the level-28 trigger), so a refusal is
 * the guard's and never the core fence's. Every refusal is matched on its code AND its own message.
 */
jest.setTimeout(300_000);

const RUN = integrationTestDatabaseReady();
const describeIfDb = RUN ? describe : describe.skip;
const SFX = Math.random().toString(36).replace(/[^a-z]/g, '').slice(0, 6) || 'x';

type Who = 'a' | 'b' | 'c' | 'd' | 'e';
/** A time: an interval from the statement's server time, or an exact timestamptz (text). */
type At = { iv: string } | { ts: string };
interface RunOptions {
  /** Run with the venue's offline attendance enabled (the CHECK dropped and the flag set, all rolled back). */
  offline?: boolean;
  /** Bootstrap-identity statements run first, inside the same rolled-back transaction. */
  setup?: Array<[string, unknown[]]>;
}

describeIfDb('Decision 106: staff punch guard, offline provenance (integration, throwaway database)', () => {
  const resolved = RUN ? integrationTestDatabase() : ({} as never);
  let admin: Client;
  let app: Client;
  let w: SeededWorkspace;
  /** Where this workspace's business rows live: core, or its own schema once the cutover is active (set in beforeAll). */
  let S = 'core';
  let activated = false;
  let venue = '';
  const u = { manager: '', a: '', b: '', c: '', d: '', e: '' };
  const p = { a: '', b: '', c: '', d: '', e: '' };
  /** a: no attendance yet; b: open live attendance; c: reviewed seat; d: shift whose report is finalised; e: shift ended 30 min ago (open row). */
  const seat = { a: '', b: '', c: '', d: '', e: '' };
  const shift = { main: '', fin: '', late: '' };
  /** Each seat's effective start and end, as exact timestamptz text. */
  const bounds: Record<Who, { start: string; end: string }> = {} as never;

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
    venue = await one(`INSERT INTO ${S}.venue (organisation_id, workspace_id, name, created_by) VALUES ($1, $2, $3, $4) RETURNING id`, [w.org, w.id, `OffPunch ${SFX}`, u.manager]);
    const role = await one(`INSERT INTO ${S}.job_role (organisation_id, workspace_id, name) VALUES ($1, $2, $3) RETURNING id`, [w.org, w.id, `OffPunch role ${SFX}`]);
    const mkShift = (from: string, to: string) =>
      one(
        `INSERT INTO ${S}.shift (organisation_id, workspace_id, venue_id, job_role_id, starts_at, ends_at, required_count, pay_rate_pence, status, created_by)
         VALUES ($1, $2, $3, $4, now() + $5::interval, now() + $6::interval, 4, 1200, 'in_progress', $7) RETURNING id`,
        [w.org, w.id, venue, role, from, to, u.manager],
      );
    shift.main = await mkShift('-1 hour', '7 hours');
    shift.fin = await mkShift('-1 hour', '7 hours');
    shift.late = await mkShift('-7 hours', '-30 minutes');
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
    for (const k of ['a', 'b', 'c', 'd', 'e'] as const) {
      const [r] = (await admin.query(`SELECT lower(period)::text AS start, upper(period)::text AS "end" FROM ${S}.shift_assignment WHERE id = $1`, [seat[k]])).rows;
      bounds[k] = { start: r.start, end: r.end };
    }
    await admin.query(`INSERT INTO ${S}.shift_report (organisation_id, workspace_id, shift_id, status, finalised_at, finalised_by) VALUES ($1, $2, $3, 'finalised', now(), $4)`, [
      w.org,
      w.id,
      shift.fin,
      u.manager,
    ]);
    const openRow = (k: 'b' | 'e', shiftId: string, at: string) =>
      admin.query(
        `INSERT INTO ${S}.attendance (organisation_id, workspace_id, shift_assignment_id, shift_id, staff_profile_id, clock_in_at, status, clock_in_method)
         VALUES ($1, $2, $3, $4, $5, now() + $6::interval, 'clocked_in', 'staff')`,
        [w.org, w.id, seat[k], shiftId, p[k], at],
      );
    await openRow('b', shift.main, '-1 hour');
    await openRow('e', shift.late, '-7 hours');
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

  const shiftOf = (who: Who) => (who === 'd' ? shift.fin : who === 'e' ? shift.late : shift.main);
  const bind = (c: Client, user: string) =>
    c.query(
      `SELECT set_config('rab.organisation_id', $1, true), set_config('rab.workspace_id', $2, true), set_config('rab.user_id', $3, true), set_config('rab.actor_type', '', true)`,
      [w.org, w.id, user],
    );
  /**
   * One statement as the runtime login bound to `user`, in a transaction that is always rolled back; returns the row. With
   * `offline` / `setup` it runs on the bootstrap connection: the setup (and, for `offline`, dropping the venue CHECK and setting
   * the flag) first, then SET LOCAL ROLE to the runtime login.
   */
  const run = async (user: string, sql: string, params: unknown[], opts: RunOptions = {}): Promise<Record<string, unknown> | undefined> => {
    if (!opts.offline && !opts.setup) {
      await app.query('BEGIN');
      try {
        await bind(app, user);
        return (await app.query(sql, params)).rows[0];
      } finally {
        await app.query('ROLLBACK');
      }
    }
    await admin.query('BEGIN');
    try {
      if (opts.offline) {
        await admin.query(`ALTER TABLE ${S}.venue DROP CONSTRAINT venue_offline_attendance_disabled`);
        await admin.query(`UPDATE ${S}.venue SET offline_attendance_enabled = true WHERE id = $1`, [venue]);
      }
      for (const [q, ps] of opts.setup ?? []) await admin.query(q, ps);
      await admin.query(`SET LOCAL ROLE "${resolved.app.login}"`);
      await bind(admin, user);
      return (await admin.query(sql, params)).rows[0];
    } finally {
      await admin.query('ROLLBACK');
    }
  };
  const ts = (at: At | undefined) => (at && 'ts' in at ? at.ts : null);
  const iv = (at: At | undefined) => (at && 'iv' in at ? at.iv : null);
  /** A time expression for parameters $n (timestamptz) and $n+1 (interval): NULL when both are NULL. */
  const timeExpr = (n: number) => `COALESCE($${n}::timestamptz, statement_timestamp() + $${n + 1}::interval)`;

  interface InOpts extends RunOptions {
    source?: string | null;
    claimed?: At;
    createdAt?: string;
  }
  /** A staff member's own clock-in on their seat. */
  const clockIn = (who: Who, offline: boolean, at: At, o: InOpts = {}) =>
    run(
      u[who],
      `INSERT INTO ${S}.attendance (organisation_id, workspace_id, shift_assignment_id, shift_id, staff_profile_id, clock_in_at, status, clock_in_method,
                                    offline_recorded, clock_in_time_source, clock_in_claimed_at, created_at)
       VALUES ($1, $2, $3, $4, $5, ${timeExpr(6)}, 'clocked_in', 'staff', $8, $9, ${timeExpr(10)}, statement_timestamp() + COALESCE($12::interval, interval '0'))
       RETURNING offline_recorded, clock_in_time_source`,
      [w.org, w.id, seat[who], shiftOf(who), p[who], ts(at), iv(at), offline, o.source ?? null, ts(o.claimed), iv(o.claimed), o.createdAt ?? null],
      o,
    );
  interface OutOpts extends RunOptions {
    source?: string | null;
    claimed?: At;
    updatedAt?: string;
    worked?: number;
  }
  /** A staff member's own clock-out of their open row (by seat). */
  const clockOut = (who: Who, offline: boolean, at: At, o: OutOpts = {}) =>
    run(
      u[who],
      `UPDATE ${S}.attendance SET status = 'clocked_out', clock_out_at = ${timeExpr(2)}, clock_out_method = 'manual', worked_minutes = $4, earned_pence = 0,
              offline_recorded = $5, clock_out_time_source = $6, clock_out_claimed_at = ${timeExpr(7)},
              updated_at = statement_timestamp() + COALESCE($9::interval, interval '0')
        WHERE shift_assignment_id = $1 RETURNING offline_recorded, clock_out_time_source`,
      [seat[who], ts(at), iv(at), o.worked ?? 0, offline, o.source ?? null, ts(o.claimed), iv(o.claimed), o.updatedAt ?? null],
      o,
    );
  const refused = (fragment: string) => ({ code: '42501', message: expect.stringContaining(fragment) });
  const window = (fragment: string) => ({ code: '23514', constraint: 'attendance_staff_punch_window', message: expect.stringContaining(fragment) });
  const NOT_ENABLED = 'attendance: offline attendance is not enabled at this venue';
  const NEEDS_IN = 'an offline clock-in needs';
  const NEEDS_OUT = 'an offline clock-out needs';
  const UNREVIEWED = 'a seat not yet reviewed';
  const ON = { offline: true } as const;
  /** Staff e's open row marked offline-recorded (an offline clock-in), inside the rolled-back transaction. */
  const eOfflineRow: Array<[string, unknown[]]> = [];
  const statusOf = async (who: Who) => (await admin.query(`SELECT status FROM ${S}.attendance WHERE shift_assignment_id = $1`, [seat[who]])).rows[0]?.status;

  beforeAll(() => {
    eOfflineRow.push([
      `UPDATE ${S}.attendance SET offline_recorded = true, clock_in_time_source = 'offline_anchored', clock_in_claimed_at = clock_in_at WHERE shift_assignment_id = $1`,
      [seat.e],
    ]);
  });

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
    expect((await admin.query(`SELECT offline_attendance_enabled FROM ${S}.venue WHERE id = $1`, [venue])).rows[0].offline_attendance_enabled).toBe(false);
  });

  it('a live clock-in still passes (offline_recorded false, no claimed time, server or no time source)', async () => {
    await expect(clockIn('a', false, { iv: '0 seconds' })).resolves.toEqual({ offline_recorded: false, clock_in_time_source: null });
    await expect(clockIn('a', false, { iv: '0 seconds' }, { source: 'server' })).resolves.toEqual({ offline_recorded: false, clock_in_time_source: 'server' });
  });

  it('F1: while the venue has offline attendance disabled (the CHECK), valid offline punches are refused with their own message; nothing changes', async () => {
    await expect(clockIn('a', true, { iv: '-30 minutes' }, { source: 'offline_anchored', claimed: { iv: '-30 minutes' } })).rejects.toMatchObject({ code: '42501', message: NOT_ENABLED });
    await expect(clockOut('b', true, { iv: '-2 minutes' }, { source: 'offline_anchored', claimed: { iv: '-2 minutes' } })).rejects.toMatchObject({ code: '42501', message: NOT_ENABLED });
    expect(await statusOf('a')).toBeUndefined();
    expect(await statusOf('b')).toBe('clocked_in');
  });

  it('a live punch with offline_recorded but no claimed time, with an offline source, or an offline punch with the server source is refused', async () => {
    await expect(clockIn('a', true, { iv: '-10 minutes' }, { ...ON, source: 'offline_anchored' })).rejects.toMatchObject(refused(NEEDS_IN));
    await expect(clockIn('a', false, { iv: '0 seconds' }, { source: 'offline_anchored', claimed: { iv: '0 seconds' } })).rejects.toMatchObject(refused('a live staff clock-in carries no claimed time'));
    await expect(clockIn('a', false, { iv: '0 seconds' }, { source: 'offline_anchored' })).rejects.toMatchObject(refused('a live staff clock-in carries no claimed time'));
    await expect(clockIn('a', true, { iv: '-10 minutes' }, { ...ON, source: 'server', claimed: { iv: '-10 minutes' } })).rejects.toMatchObject(refused(NEEDS_IN));
  });

  it("'manager' is never a staff member's own time source (clock-in and clock-out)", async () => {
    await expect(clockIn('a', true, { iv: '-10 minutes' }, { ...ON, source: 'manager', claimed: { iv: '-10 minutes' } })).rejects.toMatchObject(refused('the manager time source'));
    await expect(clockOut('b', true, { iv: '-1 minute' }, { ...ON, source: 'manager', claimed: { iv: '-1 minute' } })).rejects.toMatchObject(refused('the manager time source'));
  });

  it('valid offline clock-ins pass with offline attendance enabled: trusted (also clamped to the start), untrusted at sync arrival', async () => {
    await expect(clockIn('a', true, { iv: '-30 minutes' }, { ...ON, source: 'offline_anchored', claimed: { iv: '-30 minutes' } })).resolves.toEqual({
      offline_recorded: true,
      clock_in_time_source: 'offline_anchored',
    });
    // Claimed ten minutes before the start: applied at the start (D3).
    const tenBefore = (await admin.query(`SELECT ($1::timestamptz - interval '10 minutes')::text AS t`, [bounds.a.start])).rows[0].t as string;
    await expect(clockIn('a', true, { ts: bounds.a.start }, { ...ON, source: 'offline_anchored', claimed: { ts: tenBefore } })).resolves.toMatchObject({ offline_recorded: true });
    await expect(clockIn('a', true, { iv: '0 seconds' }, { ...ON, source: 'offline_untrusted', claimed: { iv: '-50 minutes' } })).resolves.toEqual({
      offline_recorded: true,
      clock_in_time_source: 'offline_untrusted',
    });
    expect((await admin.query(`SELECT attendance_reviewed_at FROM ${S}.shift_assignment WHERE id = $1`, [seat.a])).rows[0].attendance_reviewed_at).toBeNull();
  });

  it('F3: an offline clock-in whose applied time is not the one its source derives is refused', async () => {
    // Trusted: applied must equal greatest(claim, start).
    await expect(clockIn('a', true, { iv: '-29 minutes' }, { ...ON, source: 'offline_anchored', claimed: { iv: '-30 minutes' } })).rejects.toMatchObject(refused(NEEDS_IN));
    const tenBefore = (await admin.query(`SELECT ($1::timestamptz - interval '10 minutes')::text AS t`, [bounds.a.start])).rows[0].t as string;
    const fiveAfter = (await admin.query(`SELECT ($1::timestamptz + interval '5 minutes')::text AS t`, [bounds.a.start])).rows[0].t as string;
    await expect(clockIn('a', true, { ts: fiveAfter }, { ...ON, source: 'offline_anchored', claimed: { ts: tenBefore } })).rejects.toMatchObject(refused(NEEDS_IN));
    // Untrusted: applied at the sync arrival, not 30 minutes ago, nor in the future.
    await expect(clockIn('a', true, { iv: '-30 minutes' }, { ...ON, source: 'offline_untrusted', claimed: { iv: '-30 minutes' } })).rejects.toMatchObject(refused(NEEDS_IN));
    await expect(clockIn('a', true, { iv: '10 minutes' }, { ...ON, source: 'offline_untrusted', claimed: { iv: '10 minutes' } })).rejects.toMatchObject(refused(NEEDS_IN));
  });

  it('L1: the derived time compares at millisecond precision: a trusted clamp to a microsecond start, written truncated to the millisecond, passes; a claim 1 ms after the start applied at the start is refused', async () => {
    // Staff a's booking starts at a microsecond instant (456 µs past a millisecond); the service writes JS Dates (milliseconds).
    const { us, ms, tenBefore, oneMsAfter } = (
      await admin.query(
        `SELECT (date_trunc('milliseconds', $1::timestamptz) + interval '456 microseconds')::text AS us, date_trunc('milliseconds', $1::timestamptz)::text AS ms,
                (date_trunc('milliseconds', $1::timestamptz) + interval '456 microseconds' - interval '10 minutes')::text AS "tenBefore",
                (date_trunc('milliseconds', $1::timestamptz) + interval '456 microseconds' + interval '1 millisecond')::text AS "oneMsAfter"`,
        [bounds.a.start],
      )
    ).rows[0] as { us: string; ms: string; tenBefore: string; oneMsAfter: string };
    const usStart: Array<[string, unknown[]]> = [[`UPDATE ${S}.shift_assignment SET period = tstzrange($2::timestamptz, upper(period), '[)') WHERE id = $1`, [seat.a, us]]];
    await expect(clockIn('a', true, { ts: ms }, { ...ON, source: 'offline_anchored', claimed: { ts: tenBefore }, setup: usStart })).resolves.toEqual({
      offline_recorded: true,
      clock_in_time_source: 'offline_anchored',
    });
    // greatest(claim, start) is the claim here, 1 ms after the start: applying the start is not the derived time.
    await expect(clockIn('a', true, { ts: ms }, { ...ON, source: 'offline_anchored', claimed: { ts: oneMsAfter }, setup: usStart })).rejects.toMatchObject(refused(NEEDS_IN));
  });

  it('an offline clock-in in the future, before the start (D3), before start - 15 min, untrusted before the start, or after the end is refused', async () => {
    await expect(clockIn('a', true, { iv: '10 minutes' }, { ...ON, source: 'offline_anchored', claimed: { iv: '10 minutes' } })).rejects.toMatchObject(refused(NEEDS_IN));
    await expect(clockIn('a', true, { iv: '-65 minutes' }, { ...ON, source: 'offline_anchored', claimed: { iv: '-65 minutes' } })).rejects.toMatchObject(refused(NEEDS_IN));
    // Before start - 15 min the live clock-in window already refuses it.
    await expect(clockIn('a', true, { iv: '-80 minutes' }, { ...ON, source: 'offline_anchored', claimed: { iv: '-80 minutes' } })).rejects.toMatchObject(
      refused('inside its clock-in window'),
    );
    await expect(clockIn('a', true, { iv: '-65 minutes' }, { ...ON, source: 'offline_untrusted', claimed: { iv: '-65 minutes' } })).rejects.toMatchObject(refused(NEEDS_IN));
    // Staff e's booking ended 30 minutes ago: an offline clock-in 10 minutes ago is after its end (their open row removed first).
    await expect(
      clockIn('e', true, { iv: '-10 minutes' }, { ...ON, source: 'offline_anchored', claimed: { iv: '-10 minutes' }, setup: [[`DELETE FROM ${S}.attendance WHERE shift_assignment_id = $1`, [seat.e]]] }),
    ).rejects.toMatchObject(refused(NEEDS_IN));
  });

  it('F4: an offline clock-in synced a day ago (created_at) is outside the server-time window (23514)', async () => {
    await expect(clockIn('a', true, { iv: '-30 minutes' }, { ...ON, source: 'offline_anchored', claimed: { iv: '-30 minutes' }, createdAt: '-1 day' })).rejects.toMatchObject(
      window('an offline clock-in must be synced'),
    );
  });

  it('an offline write on a reviewed seat, or after the shift report is finalised, is refused (clock-in and clock-out)', async () => {
    const valid = { ...ON, source: 'offline_anchored', claimed: { iv: '-10 minutes' } as At };
    await expect(clockIn('c', true, { iv: '-10 minutes' }, valid)).rejects.toMatchObject(refused(UNREVIEWED));
    await expect(clockIn('d', true, { iv: '-10 minutes' }, valid)).rejects.toMatchObject(refused(UNREVIEWED));
    const reviewB: [string, unknown[]] = [`UPDATE ${S}.shift_assignment SET attendance_reviewed_at = now(), attendance_reviewed_by = $2 WHERE id = $1`, [seat.b, u.manager]];
    await expect(clockOut('b', true, { iv: '-2 minutes' }, { ...ON, source: 'offline_anchored', claimed: { iv: '-2 minutes' }, setup: [reviewB] })).rejects.toMatchObject(refused(UNREVIEWED));
    // An open row on the finalised shift, closed offline.
    const openD: [string, unknown[]] = [
      `INSERT INTO ${S}.attendance (organisation_id, workspace_id, shift_assignment_id, shift_id, staff_profile_id, clock_in_at, status, clock_in_method)
       VALUES ($1, $2, $3, $4, $5, now() - interval '50 minutes', 'clocked_in', 'staff')`,
      [w.org, w.id, seat.d, shift.fin, p.d],
    ];
    await expect(clockOut('d', true, { iv: '-2 minutes' }, { ...ON, source: 'offline_anchored', claimed: { iv: '-2 minutes' }, setup: [openD] })).rejects.toMatchObject(refused(UNREVIEWED));
  });

  it('a valid offline clock-out passes (least(claim, end)), sets offline_recorded and leaves the seat unreviewed; a live clock-out still passes', async () => {
    await expect(clockOut('b', true, { iv: '-2 minutes' }, { ...ON, source: 'offline_anchored', claimed: { iv: '-2 minutes' } })).resolves.toEqual({
      offline_recorded: true,
      clock_out_time_source: 'offline_anchored',
    });
    // Staff e's booking ended 30 minutes ago: a claim 10 minutes ago is applied at the end (D3).
    await expect(clockOut('e', true, { ts: bounds.e.end }, { ...ON, source: 'offline_anchored', claimed: { iv: '-10 minutes' } })).resolves.toMatchObject({ offline_recorded: true });
    await expect(clockOut('b', false, { iv: '0 seconds' })).resolves.toEqual({ offline_recorded: false, clock_out_time_source: null });
    expect((await admin.query(`SELECT attendance_reviewed_at FROM ${S}.shift_assignment WHERE id = $1`, [seat.b])).rows[0].attendance_reviewed_at).toBeNull();
  });

  it('an offline clock-out that is untrusted, future, unflagged, without a claim, not least(claim, end), after the end or inflated is refused', async () => {
    const ok = { ...ON, source: 'offline_anchored', claimed: { iv: '-2 minutes' } as At };
    await expect(clockOut('b', true, { iv: '-1 minute' }, { ...ON, source: 'offline_untrusted', claimed: { iv: '-1 minute' } })).rejects.toMatchObject(
      refused('without a trusted time is never applied'),
    );
    await expect(clockOut('b', true, { iv: '10 minutes' }, { ...ON, source: 'offline_anchored', claimed: { iv: '10 minutes' } })).rejects.toMatchObject(refused(NEEDS_OUT));
    await expect(clockOut('b', false, { iv: '-2 minutes' }, ok)).rejects.toMatchObject(refused(NEEDS_OUT));
    await expect(clockOut('b', true, { iv: '-2 minutes' }, { ...ON, source: 'offline_anchored' })).rejects.toMatchObject(refused(NEEDS_OUT));
    await expect(clockOut('b', true, { iv: '-1 minute' }, ok)).rejects.toMatchObject(refused(NEEDS_OUT));
    // After the end (D3): applied at the claim, ten minutes after the booking ended.
    await expect(clockOut('e', true, { iv: '-10 minutes' }, { ...ON, source: 'offline_anchored', claimed: { iv: '-10 minutes' } })).rejects.toMatchObject(
      refused('never later than the booking'),
    );
    await expect(clockOut('b', true, { iv: '-2 minutes' }, { ...ok, worked: 500 })).rejects.toMatchObject(refused('may only clock out their own open attendance'));
  });

  it("L2: a clock-out of an open row whose booking is already 'completed' is refused (the lookup is the own CONFIRMED booking)", async () => {
    const completeB: Array<[string, unknown[]]> = [[`UPDATE ${S}.shift_assignment SET status = 'completed' WHERE id = $1`, [seat.b]]];
    await expect(clockOut('b', false, { iv: '0 seconds' }, { setup: completeB })).rejects.toMatchObject(refused('may only clock out their own open attendance'));
    expect(await statusOf('b')).toBe('clocked_in');
  });

  it("L2: performClockOut's order passes: the attendance clock-out, then the booking to completed, in one transaction", async () => {
    await app.query('BEGIN');
    try {
      await bind(app, u.b);
      const closed = await app.query(
        `UPDATE ${S}.attendance SET status = 'clocked_out', clock_out_at = statement_timestamp(), clock_out_method = 'manual', worked_minutes = 0, earned_pence = 0,
                updated_at = now()
          WHERE shift_assignment_id = $1 AND status = 'clocked_in' RETURNING status`,
        [seat.b],
      );
      const completed = await app.query(`UPDATE ${S}.shift_assignment SET status = 'completed' WHERE id = $1 RETURNING status`, [seat.b]);
      expect({ attendance: closed.rows, booking: completed.rows }).toEqual({ attendance: [{ status: 'clocked_out' }], booking: [{ status: 'completed' }] });
    } finally {
      await app.query('ROLLBACK');
    }
    expect(await statusOf('b')).toBe('clocked_in');
  });

  it('F4: an offline clock-out synced a day ago (updated_at) is outside the server-time window (23514)', async () => {
    await expect(clockOut('b', true, { iv: '-2 minutes' }, { ...ON, source: 'offline_anchored', claimed: { iv: '-2 minutes' }, updatedAt: '-1 day' })).rejects.toMatchObject(
      window('an offline clock-out must be synced'),
    );
  });

  it('a live clock-out of an offline-recorded row after the end is refused even inside the grace (D3); a plain row closes there', async () => {
    // A live clock-out (no time source) that keeps offline_recorded true; writing it false would be refused earlier, by the
    // "stays offline-recorded" rule, and never reach the booking-end rule this case is about.
    await expect(clockOut('e', true, { iv: '0 seconds' }, { setup: eOfflineRow })).rejects.toMatchObject(refused('never later than the booking'));
    await expect(clockOut('e', false, { iv: '0 seconds' }, { setup: eOfflineRow })).rejects.toMatchObject(refused('stays offline-recorded'));
    await expect(clockOut('e', false, { iv: '0 seconds' })).resolves.toEqual({ offline_recorded: false, clock_out_time_source: null });
  });

  it('offline_recorded never goes from true to false; an offline clock-in closed by a live clock-out keeps it', async () => {
    const offlineB: Array<[string, unknown[]]> = [
      [`UPDATE ${S}.attendance SET offline_recorded = true, clock_in_time_source = 'offline_anchored', clock_in_claimed_at = clock_in_at WHERE shift_assignment_id = $1`, [seat.b]],
    ];
    await expect(clockOut('b', false, { iv: '0 seconds' }, { setup: offlineB })).rejects.toMatchObject(refused('stays offline-recorded'));
    await expect(clockOut('b', true, { iv: '0 seconds' }, { source: 'server', setup: offlineB })).resolves.toEqual({ offline_recorded: true, clock_out_time_source: 'server' });
  });

  it('the clock-in columns are never writable by the staff member (clock_in_at, clock_in_time_source, clock_in_claimed_at)', async () => {
    for (const set of [`clock_in_at = clock_in_at - interval '1 minute'`, `clock_in_time_source = 'server'`, `clock_in_claimed_at = clock_in_at`]) {
      const column = set.split(' ')[0];
      await expect(run(u.b, `UPDATE ${S}.attendance SET ${set} WHERE shift_assignment_id = $1 RETURNING id`, [seat.b])).rejects.toMatchObject(
        refused(`column ${column} is not writable`),
      );
    }
  });

  it('a break start / end moves an open row between clocked_in and on_break; any other column, or a stale time, is refused', async () => {
    const toggle = (to: string, extra = '', updatedAt = '0 seconds', setup?: Array<[string, unknown[]]>) =>
      run(
        u.b,
        `UPDATE ${S}.attendance SET status = $2, updated_at = statement_timestamp() + $3::interval${extra} WHERE shift_assignment_id = $1 RETURNING status`,
        [seat.b, to, updatedAt],
        setup ? { setup } : {},
      );
    await expect(toggle('on_break')).resolves.toEqual({ status: 'on_break' });
    const onBreak: Array<[string, unknown[]]> = [[`UPDATE ${S}.attendance SET status = 'on_break' WHERE shift_assignment_id = $1`, [seat.b]]];
    await expect(toggle('clocked_in', '', '0 seconds', onBreak)).resolves.toEqual({ status: 'clocked_in' });
    await expect(toggle('on_break', ', break_minutes = 5')).rejects.toMatchObject(refused('column break_minutes is not writable'));
    await expect(toggle('on_break', ', worked_minutes = 60')).rejects.toMatchObject(refused('column worked_minutes is not writable'));
    await expect(toggle('on_break', '', '-1 day')).rejects.toMatchObject(window('a staff break start or end'));
  });
});
