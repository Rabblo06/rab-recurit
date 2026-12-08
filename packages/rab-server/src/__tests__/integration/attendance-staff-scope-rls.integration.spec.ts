import 'reflect-metadata';
import { randomUUID } from 'node:crypto';
import { Client } from 'pg';

import { AttendanceStaffScopeRls1786722100000 } from '../../database/typeorm/core/migrations/1786722100000-AttendanceStaffScopeRls';
import { integrationTestDatabase, integrationTestDatabaseReady } from '../../database/typeorm/core/integration-test-database-gate';
import {
  ATTENDANCE_TENANT_HASH,
  CORE_ATTENDANCE_POLICY_SQL,
  CORE_ATTENDANCE_SCOPE_DEPARSED,
  CORE_ATTENDANCE_SCOPE_HASH,
  CORE_CORRECTION_POLICY_SQL,
  CORE_CORRECTION_SCOPE_HASH,
} from '../../database/typeorm/workspace-schema/attendance-staff-scope-sql';
import { overrideCutoverState, SeededWorkspace, seedWorkspace } from './helpers/workspace-fixtures';

/**
 * M4 design §11 LOW finding (DRAFT SQL, throwaway databases only): AttendanceStaffScopeRls1786722100000, the fifth enforcement
 * layer on core.attendance (the copy every request uses while HWS is off). As the RUNTIME login (crewflow_owner), in one
 * workspace with two venues (shift X: Staff A and Staff B attended; shift Y: Staff B attended):
 *  - Staff A cannot read, update or insert Staff B's attendance in the same workspace (the abuse case);
 *  - a Manager of the workspace reads every row; a manager bound to another workspace reads none;
 *  - a Venue Manager reads only the rows of shifts at their own venues;
 *  - the worker marker reads every row; an unrelated user, an unknown user id, another organisation, another workspace and
 *    no tenant context read nothing;
 *  - the migration replaces only a known pair of expressions, and down() / up() round-trip (rolled back).
 */
jest.setTimeout(300_000);

const RUN = integrationTestDatabaseReady();
const describeIfDb = RUN ? describe : describe.skip;
const SFX = Math.random().toString(36).replace(/[^a-z]/g, '').slice(0, 6) || 'x';

describeIfDb('M4 §11: core.attendance staff-own-or-manager RLS predicate (integration, throwaway database)', () => {
  const { adminUrl, appUrl } = RUN ? integrationTestDatabase() : ({} as never);
  let admin: Client;
  let app: Client;
  let w: SeededWorkspace;
  let other: SeededWorkspace;
  const users: Record<'staffA' | 'staffB' | 'manager' | 'vmX' | 'vmY' | 'stranger' | 'otherManager', string> = {
    staffA: '',
    staffB: '',
    manager: '',
    vmX: '',
    vmY: '',
    stranger: '',
    otherManager: '',
  };
  const att = { xA: '', xB: '', yB: '' };
  let profileB = '';
  let freeSeat = '';
  let freeProfileId = '';
  /** The free staff member's seat on a shift that started an hour ago (its clock-in window is open now: the punch guard admits a live clock-in). */
  let liveSeat = '';
  let shiftNow = '';
  let restoreCutover: (() => Promise<void>) | undefined;
  const corrections = { a: '', b: '' };
  let shiftX = '';
  const runnerOf = (c: Client) => ({ isTransactionActive: true, query: async (sql: string, params?: unknown[]) => (await c.query(sql, params as unknown[])).rows }) as never;

  beforeAll(async () => {
    admin = new Client({ connectionString: adminUrl });
    app = new Client({ connectionString: appUrl });
    await admin.connect();
    await app.connect();
    w = await seedWorkspace(admin, `attscope-${SFX}`);
    other = await seedWorkspace(admin, `attscope-other-${SFX}`);
    // core.attendance is the copy requests use while HWS is off. On an HWS-on CI database the throwaway workspace is cut over,
    // and the core fence (42501) would refuse every runtime write before the policy under test (a refusal for the wrong
    // reason). The workspace is taken out of the cutover for this spec and its state is put back in afterAll.
    restoreCutover = await overrideCutoverState(admin, w.id, w.org, null);
    const one = async (sql: string, params: unknown[]) => (await admin.query(sql, params)).rows[0].id as string;
    for (const k of Object.keys(users) as Array<keyof typeof users>) {
      users[k] = await one(`INSERT INTO core."user"(organisation_id, email, first_name, last_name, status) VALUES ($1, $2, 'AttScope', $3, 'active') RETURNING id`, [
        w.org,
        `attscope-${k}-${SFX}@attscope.invalid`,
        k,
      ]);
    }
    const profile = (user: string, label: string) =>
      one(`INSERT INTO core.staff_profile (organisation_id, workspace_id, user_id, staff_ref, created_by) VALUES ($1, $2, $3, $4, $5) RETURNING id`, [
        w.org,
        w.id,
        user,
        `ATTSCOPE-${label}-${SFX}`,
        w.owner,
      ]);
    const profileA = await profile(users.staffA, 'a');
    profileB = await profile(users.staffB, 'b');
    const freeProfile = await profile(users.stranger, 'free');
    const manager = (user: string, type: string, workspaceId: string) =>
      one(`INSERT INTO core.manager_profile (organisation_id, user_id, type, workspace_id) VALUES ($1, $2, $3, $4) RETURNING id`, [w.org, user, type, workspaceId]);
    await manager(users.manager, 'internal', w.id);
    // A second workspace of the SAME organisation (manager_profile's (workspace_id, organisation_id) key), owned by otherManager.
    const sibling = await one(
      // name and subdomain are bound separately: their column types differ, so one shared $3 makes Postgres refuse the statement
      // ("inconsistent types deduced for parameter $3").
      `INSERT INTO core.manager_workspace (organisation_id, owner_user_id, name, subdomain, status, schema_status) VALUES ($1, $2, $3, $4, 'active', 'CREATING') RETURNING id`,
      [w.org, users.otherManager, `attscope-sibling-${SFX}`, `attscope-sibling-${SFX}`],
    );
    await manager(users.otherManager, 'internal', sibling);
    const vmX = await manager(users.vmX, 'venue', w.id);
    const vmY = await manager(users.vmY, 'venue', w.id);
    const venue = (name: string) => one(`INSERT INTO core.venue (organisation_id, workspace_id, name, created_by) VALUES ($1, $2, $3, $4) RETURNING id`, [w.org, w.id, name, w.owner]);
    const [venueX, venueY] = [await venue(`AttScope X ${SFX}`), await venue(`AttScope Y ${SFX}`)];
    for (const [vm, v] of [
      [vmX, venueX],
      [vmY, venueY],
    ]) {
      await admin.query(`INSERT INTO core.manager_venue (organisation_id, manager_profile_id, venue_id, workspace_id) VALUES ($1, $2, $3, $4)`, [w.org, vm, v, w.id]);
    }
    const role = await one(`INSERT INTO core.job_role (organisation_id, workspace_id, name) VALUES ($1, $2, $3) RETURNING id`, [w.org, w.id, `AttScope role ${SFX}`]);
    const shift = (v: string, startsAt = '2030-11-02T22:00:00Z', endsAt = '2030-11-03T07:00:00Z') =>
      one(
        `INSERT INTO core.shift (organisation_id, workspace_id, venue_id, job_role_id, starts_at, ends_at, required_count, pay_rate_pence, status, created_by)
         VALUES ($1, $2, $3, $4, $6, $7, 3, 1200, 'in_progress', $5) RETURNING id`,
        [w.org, w.id, v, role, w.owner, startsAt, endsAt],
      );
    shiftX = await shift(venueX);
    // Shift Y does not overlap shift X: Staff B works both, and shift_assignment_no_double_booking refuses overlapping seats.
    const shiftY = await shift(venueY, '2030-11-04T22:00:00Z', '2030-11-05T07:00:00Z');
    const seat = (s: string, p: string) =>
      one(
        `INSERT INTO core.shift_assignment (organisation_id, workspace_id, shift_id, staff_profile_id, status, pay_rate_snapshot_pence, assigned_by, period)
         VALUES ($1, $2, $3, $4, 'confirmed', 1200, $5, (SELECT tstzrange(sh.starts_at, sh.ends_at, '[)') FROM core.shift sh WHERE sh.id = $3)) RETURNING id`,
        [w.org, w.id, s, p, w.owner],
      );
    const attend = async (s: string, p: string) =>
      one(
        `INSERT INTO core.attendance (organisation_id, workspace_id, shift_assignment_id, shift_id, staff_profile_id, clock_in_at, clock_out_at, status)
         VALUES ($1, $2, $3, $4, $5, (SELECT sh.starts_at FROM core.shift sh WHERE sh.id = $4), (SELECT sh.ends_at FROM core.shift sh WHERE sh.id = $4), 'clocked_out') RETURNING id`,
        [w.org, w.id, await seat(s, p), s, p],
      );
    att.xA = await attend(shiftX, profileA);
    att.xB = await attend(shiftX, profileB);
    att.yB = await attend(shiftY, profileB);
    freeSeat = await seat(shiftX, freeProfile);
    freeProfileId = freeProfile;
    const { s: nowStart, e: nowEnd } = (await admin.query(`SELECT now() - interval '1 hour' AS s, now() + interval '7 hours' AS e`)).rows[0] as { s: Date; e: Date };
    shiftNow = await shift(venueX, nowStart.toISOString(), nowEnd.toISOString());
    liveSeat = await seat(shiftNow, freeProfile);
    for (const [a, label] of [[att.xA, 'a'], [att.xB, 'b']] as const) {
      corrections[label] = await one(
        `INSERT INTO core.attendance_correction (organisation_id, workspace_id, attendance_id, field, old_value, new_value, reason, corrected_by)
         VALUES ($1, $2, $3, 'breakMinutes', '30', '45', 'longer break agreed with the venue', $4) RETURNING id`,
        [w.org, w.id, a, w.owner],
      );
    }
  });

  afterAll(async () => {
    // The core business rows of these fixtures only (by organisation), children first; the users and organisations stay.
    for (const table of ['attendance_correction', 'attendance', 'shift_assignment', 'shift', 'manager_venue', 'venue', 'job_role', 'staff_profile', 'manager_profile']) {
      await admin?.query(`DELETE FROM core.${table} WHERE organisation_id = $1`, [w?.org]).catch(() => undefined);
    }
    await restoreCutover?.().catch(() => undefined);
    await app?.end();
    await admin?.end();
  });

  /** Runs `fn` as the runtime login with the given GUCs, inside a transaction that is always rolled back. */
  const as = async <T>(o: { user?: string; actor?: string; org?: string; workspace?: string; bind?: boolean }, fn: () => Promise<T>): Promise<T> => {
    await app.query('BEGIN');
    try {
      if (o.bind !== false) {
        await app.query(`SELECT set_config('rab.organisation_id', $1, true), set_config('rab.workspace_id', $2, true)`, [o.org ?? w.org, o.workspace ?? w.id]);
        await app.query(`SELECT set_config('rab.user_id', $1, true), set_config('rab.actor_type', $2, true)`, [o.user ?? '', o.actor ?? '']);
      }
      return await fn();
    } finally {
      await app.query('ROLLBACK');
    }
  };
  const visible = (o: Parameters<typeof as>[0]) =>
    as(o, async () =>
      (await app.query(`SELECT id FROM core.attendance WHERE id = ANY($1::uuid[]) ORDER BY id`, [Object.values(att)])).rows.map((r) => String(r.id)).sort(),
    );
  const sorted = (...ids: string[]) => [...ids].sort();

  it('the runtime login is crewflow_owner (the owner login), not SUPERUSER / BYPASSRLS: what the policy binds', async () => {
    const { rows } = await app.query(`SELECT current_user AS who, r.rolsuper AS su, r.rolbypassrls AS bypass FROM pg_roles r WHERE r.rolname = current_user`);
    expect(rows[0]).toMatchObject({ who: 'crewflow_owner', su: false, bypass: false });
  });

  it("Staff A sees only their own attendance (never Staff B's, same workspace)", async () => {
    expect(await visible({ user: users.staffA })).toEqual([att.xA]);
    expect(await as({ user: users.staffA }, async () => (await app.query(`SELECT id FROM core.attendance WHERE id = $1`, [att.xB])).rows)).toEqual([]);
  });

  it('Staff B sees both of their own rows', async () => {
    expect(await visible({ user: users.staffB })).toEqual(sorted(att.xB, att.yB));
  });

  it("Staff A cannot update Staff B's attendance (0 rows) and cannot insert attendance for Staff B (WITH CHECK, 42501)", async () => {
    const updated = await as({ user: users.staffA }, async () => (await app.query(`UPDATE core.attendance SET clock_out_at = clock_out_at + interval '1 hour' WHERE id = $1`, [att.xB])).rowCount);
    expect(updated).toBe(0);
    await expect(
      as({ user: users.staffA }, () =>
        app.query(
          `INSERT INTO core.attendance (organisation_id, workspace_id, shift_assignment_id, shift_id, staff_profile_id, clock_in_at, status)
           VALUES ($1, $2, $3, $4, $5, now(), 'clocked_in')`,
          [w.org, w.id, freeSeat, shiftX, profileB],
        ),
      ),
    ).rejects.toMatchObject({ code: '42501' });
    expect((await admin.query(`SELECT clock_out_at FROM core.attendance WHERE id = $1`, [att.xB])).rows[0].clock_out_at.toISOString()).toBe('2030-11-03T07:00:00.000Z');
  });

  it('a Manager of the workspace sees every row; a manager bound to another workspace sees none', async () => {
    expect(await visible({ user: users.manager })).toEqual(sorted(att.xA, att.xB, att.yB));
    expect(await visible({ user: users.otherManager })).toEqual([]);
  });

  it('a Venue Manager sees only the rows of shifts at their own venues', async () => {
    expect(await visible({ user: users.vmX })).toEqual(sorted(att.xA, att.xB));
    expect(await visible({ user: users.vmY })).toEqual([att.yB]);
  });

  it('the worker marker (no user) sees every row; without the marker no user sees nothing', async () => {
    expect(await visible({ user: '', actor: 'worker' })).toEqual(sorted(att.xA, att.xB, att.yB));
    expect(await visible({ user: '' })).toEqual([]);
    expect(await visible({ user: '', actor: 'human' })).toEqual([]);
  });

  it('an unrelated user, an unknown user id, another organisation and another workspace see nothing', async () => {
    expect(await visible({ user: users.stranger })).toEqual([]);
    expect(await visible({ user: randomUUID() })).toEqual([]);
    expect(await visible({ user: users.manager, org: other.org, workspace: other.id })).toEqual([]);
    expect(await visible({ user: users.manager, workspace: other.id })).toEqual([]);
    expect(await visible({ user: '', actor: 'worker', workspace: other.id })).toEqual([]);
  });

  it('corrections inherit the attendance scope: Staff A reads only their own correction, never those of Staff B', async () => {
    const corr = (o: Parameters<typeof as>[0]) =>
      as(o, async () => (await app.query(`SELECT id FROM core.attendance_correction WHERE id = ANY($1::uuid[]) ORDER BY id`, [Object.values(corrections)])).rows.map((r) => String(r.id)).sort());
    expect(await corr({ user: users.staffA })).toEqual([corrections.a]);
    expect(await corr({ user: users.staffB })).toEqual([corrections.b]);
    expect(await corr({ user: users.manager })).toEqual(sorted(corrections.a, corrections.b));
    expect(await corr({ user: users.vmY })).toEqual([]);
    expect(await corr({ user: '', actor: 'worker' })).toEqual(sorted(corrections.a, corrections.b));
    expect(await corr({ user: users.stranger })).toEqual([]);
    expect(await corr({ bind: false })).toEqual([]);
    // WITH CHECK: Staff A cannot write a correction on the attendance of Staff B.
    await expect(
      as({ user: users.staffA }, () =>
        app.query(
          `INSERT INTO core.attendance_correction (organisation_id, workspace_id, attendance_id, field, old_value, new_value, reason, corrected_by)
           VALUES ($1, $2, $3, 'breakMinutes', '30', '0', 'no break taken at all', $4)`,
          [w.org, w.id, att.xB, users.staffA],
        ),
      ),
    ).rejects.toMatchObject({ code: '42501' });
  });

  it('positive paths still work as the runtime login: own clock-in INSERT, own clock-out UPDATE, on-behalf punches by a Manager and the venue Venue Manager', async () => {
    // The staff member's own punches are the live ones the punch guard (AttendanceStaffPunchGuard1786723220000) admits: a
    // clock-in at server time inside the booking's clock-in window, then the clock-out of that open row at server time.
    const own = await as({ user: users.stranger }, async () => {
      const inserted = await app.query(
        `INSERT INTO core.attendance (organisation_id, workspace_id, shift_assignment_id, shift_id, staff_profile_id, clock_in_at, status, clock_in_method)
         VALUES ($1, $2, $3, $4, $5, clock_timestamp(), 'clocked_in', 'staff') RETURNING id`,
        [w.org, w.id, liveSeat, shiftNow, freeProfileId],
      );
      const clockedOut = await app.query(
        `UPDATE core.attendance SET clock_out_at = clock_timestamp(), status = 'clocked_out', worked_minutes = 0, earned_pence = 0, clock_out_method = 'manual',
                updated_at = now()
          WHERE id = $1 AND status = 'clocked_in'`,
        [inserted.rows[0].id],
      );
      return { inserted: inserted.rowCount, clockedOut: clockedOut.rowCount };
    });
    expect(own).toEqual({ inserted: 1, clockedOut: 1 });
    const bump = (who: string, id: string) =>
      as({ user: who }, async () => (await app.query(`UPDATE core.attendance SET clock_out_at = clock_out_at + interval '1 minute' WHERE id = $1`, [id])).rowCount);
    expect(await bump(users.manager, att.xB)).toBe(1);
    expect(await bump(users.vmX, att.xB)).toBe(1);
    expect(await bump(users.vmY, att.xB)).toBe(0);
  });

  it('finalise path: a payroll_record that mirrors approved attendance can still be inserted (its policy reads attendance under the new RLS)', async () => {
    await admin.query(`UPDATE core.attendance SET status = 'approved', worked_minutes = 480, earned_pence = 9600 WHERE id = $1`, [att.xA]);
    try {
      const staff = (await admin.query(`SELECT staff_profile_id FROM core.attendance WHERE id = $1`, [att.xA])).rows[0].staff_profile_id as string;
      const insertAs = (who: string) =>
        as({ user: who }, async () =>
          (
            await app.query(
              `INSERT INTO core.payroll_record (organisation_id, workspace_id, attendance_id, shift_id, staff_profile_id, status, worked_minutes, pay_rate_pence, amount_pence)
               VALUES ($1, $2, $3, $4, $5, 'pending_approval', 480, 1200, 9600)`,
              [w.org, w.id, att.xA, shiftX, staff],
            )
          ).rowCount,
        );
      // The Venue Manager linked to the shift's venue finalises (payroll_record_insert's canReadShift). No RETURNING, as in
      // PayrollService: a Venue Manager may insert the record but not read it back (payroll_record_select), and a RETURNING
      // row that fails the SELECT policy is refused as an RLS violation.
      expect(await insertAs(users.vmX)).toBe(1);
      // A Venue Manager of another venue cannot see the attendance, so the mirror check fails closed.
      await expect(insertAs(users.vmY)).rejects.toMatchObject({ code: '42501' });
    } finally {
      await admin.query(`UPDATE core.attendance SET status = 'clocked_out', worked_minutes = NULL, earned_pence = NULL WHERE id = $1`, [att.xA]);
    }
  });


  it('zero rows with no tenant context bound (runtime login)', async () => {
    expect(await visible({ bind: false })).toEqual([]);
    const { rows } = await app.query(`SELECT count(*)::int AS n FROM core.attendance`);
    expect(Number(rows[0].n)).toBe(0);
  });

  it('core.attendance carries the predicate on both expressions, deparsed exactly as reviewed', async () => {
    const [corr] = (await admin.query(CORE_CORRECTION_POLICY_SQL)).rows;
    // eslint-disable-next-line no-console
    console.log(`[att-scope-correction] using=${corr?.using_hash} check=${corr?.check_hash}`);
    expect(corr).toMatchObject({ using_hash: CORE_CORRECTION_SCOPE_HASH, check_hash: CORE_CORRECTION_SCOPE_HASH, permissive: true, cmd: '*', to_public: true });
    const [core] = (await admin.query(CORE_ATTENDANCE_POLICY_SQL)).rows;
    const { rows } = await admin.query(
      `SELECT pg_get_expr(p.polqual, p.polrelid) AS using, pg_get_expr(p.polwithcheck, p.polrelid) AS check FROM pg_policy p
        WHERE p.polrelid = 'core.attendance'::regclass AND p.polname = 'attendance_tenant'`,
    );
    // eslint-disable-next-line no-console
    console.log(`[att-scope-core] using=${core?.using_hash} check=${core?.check_hash} deparsed=${String(rows[0]?.using).replace(/\s+/g, ' ')}`);
    expect(core).toMatchObject({ using_hash: CORE_ATTENDANCE_SCOPE_HASH, check_hash: CORE_ATTENDANCE_SCOPE_HASH, permissive: true, cmd: '*', to_public: true });
    expect(String(rows[0].using).replace(/\s+/g, ' ')).toBe(CORE_ATTENDANCE_SCOPE_DEPARSED);
    expect(rows[0].check).toBe(rows[0].using);
  });

  it('down() restores the tenant-only predicate, up() refuses an unknown expression and restores the predicate (rolled back)', async () => {
    const migration = new AttendanceStaffScopeRls1786722100000();
    const hashes = async () => (await admin.query(CORE_ATTENDANCE_POLICY_SQL)).rows[0] as { using_hash: string; check_hash: string };
    const before = await hashes();
    await admin.query('BEGIN');
    try {
      await migration.down(runnerOf(admin));
      expect(await hashes()).toMatchObject({ using_hash: ATTENDANCE_TENANT_HASH, check_hash: ATTENDANCE_TENANT_HASH });
      await admin.query('SAVEPOINT tamper');
      await admin.query(`ALTER POLICY attendance_tenant ON core.attendance USING (organisation_id = core.current_org()) WITH CHECK (organisation_id = core.current_org())`);
      await expect(migration.up(runnerOf(admin))).rejects.toThrow(/is not a known policy/);
      await admin.query('ROLLBACK TO SAVEPOINT tamper');
      await migration.up(runnerOf(admin));
      expect(await hashes()).toMatchObject({ using_hash: CORE_ATTENDANCE_SCOPE_HASH, check_hash: CORE_ATTENDANCE_SCOPE_HASH });
      // A re-run is a no-op on the same expressions.
      await migration.up(runnerOf(admin));
      expect(await hashes()).toMatchObject({ using_hash: CORE_ATTENDANCE_SCOPE_HASH, check_hash: CORE_ATTENDANCE_SCOPE_HASH });
    } finally {
      await admin.query('ROLLBACK');
    }
    expect(await hashes()).toEqual(before);
  });
});
