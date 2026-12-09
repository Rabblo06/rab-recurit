import 'reflect-metadata';
import { Client } from 'pg';

import { AttendanceCorrectionInsertOnly1786722110000 } from '../../database/typeorm/core/migrations/1786722110000-AttendanceCorrectionInsertOnly';
import { integrationTestDatabase, integrationTestDatabaseReady } from '../../database/typeorm/core/integration-test-database-gate';
import { CORE_CORRECTION_GUARD_STATE_SQL } from '../../database/typeorm/workspace-schema/attendance-correction-insert-only-sql';
import { dropWorkspaceSchema, provisionServerPath, SeededWorkspace, seedWorkspace } from './helpers/workspace-fixtures';

/**
 * Security finding S11 / architecture §5.7 (DRAFT SQL, throwaway databases only): AttendanceCorrectionInsertOnly1786722110000.
 * core.attendance_correction is insert-only for the RUNTIME login (crewflow_owner, which inherits the table owner, so grants
 * never bound it): UPDATE, DELETE and TRUNCATE are refused with 42501 per statement — even a statement RLS leaves with no row,
 * even by a manager who can read the row — while INSERT and SELECT work as before. Definers and real FK actions (they run
 * as the table owner) still pass; since AttendanceCorrectionEvidenceRestrict1786722115000 (owner decision 46) deleting the
 * parent attendance is refused instead of cascading the corrections away. Enforced by the database, not by the service.
 *
 * Release 0.7.0: on a database whose HWS cutover is active (the in-band CI database of an HWS-on job), a workspace created now is
 * verified at insertion, so its core copy is read-only (the core fence) and its rows are written to its own schema. The same
 * cases then run against that schema (`S`; its guard is structure level 26) and the core copy is proven read-only for the
 * runtime login. The fence is never lifted for this spec. With the cutover inactive (HWS off) `S` is core.
 */
jest.setTimeout(300_000);

const RUN = integrationTestDatabaseReady();
const describeIfDb = RUN ? describe : describe.skip;
const SFX = Math.random().toString(36).replace(/[^a-z]/g, '').slice(0, 6) || 'x';

describeIfDb('S11: core.attendance_correction is insert-only in the database (integration, throwaway database)', () => {
  const { adminUrl, appUrl } = RUN ? integrationTestDatabase() : ({} as never);
  let admin: Client;
  let app: Client;
  let w: SeededWorkspace;
  let manager = '';
  let attendanceId = '';
  let correctionId = '';
  /** Where this workspace's business rows live: core, or its own schema once the cutover is active (set in beforeAll). */
  let S = 'core';
  let activated = false;
  const runnerOf = (c: Client) => ({ isTransactionActive: true, query: async (sql: string, params?: unknown[]) => (await c.query(sql, params as unknown[])).rows }) as never;

  beforeAll(async () => {
    admin = new Client({ connectionString: adminUrl });
    app = new Client({ connectionString: appUrl });
    await admin.connect();
    await app.connect();
    w = await seedWorkspace(admin, `corrins-${SFX}`);
    activated = (await admin.query(`SELECT EXISTS (SELECT 1 FROM core.hws_cutover_state WHERE workspace_id = $1) AS v`, [w.id])).rows[0].v === true;
    if (activated) {
      expect(await provisionServerPath(appUrl, w)).toBe('READY');
      S = w.schema;
    }
    const one = async (sql: string, params: unknown[]) => (await admin.query(sql, params)).rows[0].id as string;
    const user = (label: string) =>
      one(`INSERT INTO core."user"(organisation_id, email, first_name, last_name, status) VALUES ($1, $2, 'CorrIns', $3, 'active') RETURNING id`, [
        w.org,
        `corrins-${label}-${SFX}@corrins.invalid`,
        label,
      ]);
    manager = await user('manager');
    await admin.query(`INSERT INTO core.manager_profile (organisation_id, user_id, type, workspace_id) VALUES ($1, $2, 'internal', $3)`, [w.org, manager, w.id]);
    const staff = await one(`INSERT INTO ${S}.staff_profile (organisation_id, workspace_id, user_id, staff_ref, created_by) VALUES ($1, $2, $3, $4, $5) RETURNING id`, [
      w.org,
      w.id,
      await user('staff'),
      `CORRINS-${SFX}`,
      w.owner,
    ]);
    const venue = await one(`INSERT INTO ${S}.venue (organisation_id, workspace_id, name, created_by) VALUES ($1, $2, $3, $4) RETURNING id`, [w.org, w.id, `CorrIns ${SFX}`, w.owner]);
    const role = await one(`INSERT INTO ${S}.job_role (organisation_id, workspace_id, name) VALUES ($1, $2, $3) RETURNING id`, [w.org, w.id, `CorrIns role ${SFX}`]);
    const shift = await one(
      `INSERT INTO ${S}.shift (organisation_id, workspace_id, venue_id, job_role_id, starts_at, ends_at, required_count, pay_rate_pence, status, created_by)
       VALUES ($1, $2, $3, $4, '2030-11-02T22:00:00Z', '2030-11-03T07:00:00Z', 1, 1200, 'in_progress', $5) RETURNING id`,
      [w.org, w.id, venue, role, manager],
    );
    const seat = await one(
      `INSERT INTO ${S}.shift_assignment (organisation_id, workspace_id, shift_id, staff_profile_id, status, pay_rate_snapshot_pence, assigned_by, period)
       VALUES ($1, $2, $3, $4, 'confirmed', 1200, $5, tstzrange('2030-11-02T22:00:00Z', '2030-11-03T07:00:00Z', '[)')) RETURNING id`,
      [w.org, w.id, shift, staff, manager],
    );
    attendanceId = await one(
      `INSERT INTO ${S}.attendance (organisation_id, workspace_id, shift_assignment_id, shift_id, staff_profile_id, clock_in_at, clock_out_at, status)
       VALUES ($1, $2, $3, $4, $5, '2030-11-02T22:00:00Z', '2030-11-03T07:00:00Z', 'clocked_out') RETURNING id`,
      [w.org, w.id, seat, shift, staff],
    );
    correctionId = await one(
      `INSERT INTO ${S}.attendance_correction (organisation_id, workspace_id, attendance_id, field, old_value, new_value, reason, corrected_by)
       VALUES ($1, $2, $3, 'clockOutAt', '2030-11-03T07:00:00.000Z', '2030-11-03T06:30:00.000Z', 'left early, confirmed by the venue', $4) RETURNING id`,
      [w.org, w.id, attendanceId, manager],
    );
  });

  afterAll(async () => {
    // The fixtures' core business rows (corrections as the superuser, which the guard lets through), children first.
    for (const table of ['attendance_correction', 'attendance', 'shift_assignment', 'shift', 'venue', 'job_role', 'staff_profile']) {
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

  /** As the runtime login, the Manager's tenant context, inside a transaction that is always rolled back. */
  const asManager = async <T>(fn: () => Promise<T>, bind = true): Promise<T> => {
    await app.query('BEGIN');
    try {
      if (bind) {
        await app.query(`SELECT set_config('rab.organisation_id', $1, true), set_config('rab.workspace_id', $2, true), set_config('rab.user_id', $3, true)`, [
          w.org,
          w.id,
          manager,
        ]);
      }
      return await fn();
    } finally {
      await app.query('ROLLBACK');
    }
  };
  const code = (p: Promise<unknown>) => p.then(() => 'ok', (e: { code?: string }) => e.code ?? 'error');
  const stored = async () => (await admin.query(`SELECT new_value, reason FROM ${S}.attendance_correction WHERE id = $1`, [correctionId])).rows;

  it('the runtime login is crewflow_owner (inherits the table owner: grants alone never bound it)', async () => {
    const { rows } = await app.query(
      `SELECT current_user AS who, pg_has_role(current_user, 'crewflow', 'USAGE') AS owner_member, r.rolsuper AS su, r.rolbypassrls AS bypass
         FROM pg_roles r WHERE r.rolname = current_user`,
    );
    expect(rows[0]).toMatchObject({ who: 'crewflow_owner', owner_member: true, su: false, bypass: false });
  });

  it('cutover active: the core copy is read-only for the runtime login (core fence, 42501); cutover inactive: the rows are in core', async () => {
    if (!activated) {
      expect(S).toBe('core');
      return;
    }
    const refused = await asManager(() =>
      app
        .query(
          `INSERT INTO core.attendance_correction (organisation_id, workspace_id, attendance_id, field, old_value, new_value, reason, corrected_by)
           VALUES ($1, $2, gen_random_uuid(), 'breakMinutes', '30', '45', 'a write to the read-only core copy', $3)`,
          [w.org, w.id, manager],
        )
        .then(
          () => ({ code: 'ok', message: '' }),
          (e: { code?: string; message?: string }) => ({ code: e.code ?? 'error', message: e.message ?? '' }),
        ),
    );
    expect(refused).toEqual({ code: '42501', message: expect.stringContaining('its core copy is read-only') });
  });

  it('the Manager can read the correction (the guard does not hide rows)', async () => {
    expect(await asManager(async () => (await app.query(`SELECT id FROM ${S}.attendance_correction WHERE id = $1`, [correctionId])).rows.length)).toBe(1);
  });

  it.each([
    ['UPDATE of a visible row', `UPDATE __S__.attendance_correction SET new_value = '2030-11-03T09:00:00.000Z' WHERE id = $1`],
    ['DELETE of a visible row', `DELETE FROM __S__.attendance_correction WHERE id = $1`],
    ['UPDATE that matches no row', `UPDATE __S__.attendance_correction SET reason = 'rewritten reason text' WHERE id = $1 AND false`],
    ['DELETE that matches no row', `DELETE FROM __S__.attendance_correction WHERE id = $1 AND false`],
  ])('%s is refused with 42501 for the runtime login (per statement)', async (_label, sql) => {
    expect(await asManager(() => code(app.query(sql.split('__S__').join(S), [correctionId])))).toBe('42501');
    expect(await stored()).toEqual([{ new_value: '2030-11-03T06:30:00.000Z', reason: 'left early, confirmed by the venue' }]);
  });

  it('TRUNCATE (which RLS never filters) is refused with 42501 for the runtime login', async () => {
    expect(await asManager(() => code(app.query(`TRUNCATE ${S}.attendance_correction`)))).toBe('42501');
    expect(await asManager(() => code(app.query(`TRUNCATE ${S}.attendance_correction`)), false)).toBe('42501');
    expect(await stored()).toHaveLength(1);
  });

  it('INSERT still works for the runtime login (the correction write path is unchanged)', async () => {
    const inserted = await asManager(async () =>
      (
        await app.query(
          `INSERT INTO ${S}.attendance_correction (organisation_id, workspace_id, attendance_id, field, old_value, new_value, reason, corrected_by)
           VALUES ($1, $2, $3, 'breakMinutes', '30', '45', 'longer break agreed on the night', $4) RETURNING id`,
          [w.org, w.id, attendanceId, manager],
        )
      ).rows.length,
    );
    expect(inserted).toBe(1);
  });

  it('a definer (SET ROLE crewflow) still passes the guard', async () => {
    await admin.query('BEGIN');
    try {
      await admin.query('SET LOCAL ROLE crewflow');
      await admin.query(`SELECT set_config('rab.organisation_id', $1, true), set_config('rab.workspace_id', $2, true), set_config('rab.user_id', $3, true)`, [
        w.org,
        w.id,
        manager,
      ]);
      expect((await admin.query(`DELETE FROM ${S}.attendance_correction WHERE id = $1`, [correctionId])).rowCount).toBe(1);
    } finally {
      await admin.query('ROLLBACK');
    }
    expect(await stored()).toHaveLength(1);
  });

  it('a REAL foreign-key action started by the runtime login passes the guard (FK actions run as the table owner)', async () => {
    // Rolled back: a probe parent table and a probe CASCADE column (the only real cascade left on corrections is the
    // organisation FK, which a populated organisation can never reach). The DELETE is issued AS crewflow_owner (the runtime
    // login, SET ROLE from the test superuser) on the parent; PostgreSQL runs the cascade as the table owner crewflow.
    await admin.query('BEGIN');
    try {
      await admin.query('CREATE TABLE core.zz_cascade_probe (id uuid PRIMARY KEY)');
      await admin.query('GRANT SELECT, DELETE ON core.zz_cascade_probe TO crewflow_owner');
      await admin.query(`ALTER TABLE ${S}.attendance_correction ADD COLUMN zz_probe uuid REFERENCES core.zz_cascade_probe(id) ON DELETE CASCADE`);
      const probe = (await admin.query(`INSERT INTO core.zz_cascade_probe VALUES (gen_random_uuid()) RETURNING id`)).rows[0].id as string;
      await admin.query(`UPDATE ${S}.attendance_correction SET zz_probe = $1 WHERE id = $2`, [probe, correctionId]); // superuser: passes the guard
      await admin.query('SET LOCAL ROLE crewflow_owner');
      await admin.query(`SELECT set_config('rab.organisation_id', $1, true), set_config('rab.workspace_id', $2, true), set_config('rab.user_id', $3, true)`, [
        w.org,
        w.id,
        manager,
      ]);
      expect((await admin.query(`SELECT current_user AS u`)).rows[0].u).toBe('crewflow_owner');
      // A direct DELETE by the runtime is refused ...
      await admin.query('SAVEPOINT direct');
      expect(await code(admin.query(`DELETE FROM ${S}.attendance_correction WHERE id = $1`, [correctionId]))).toBe('42501');
      await admin.query('ROLLBACK TO SAVEPOINT direct');
      // ... the cascade it starts is an FK action (owner) and passes.
      expect((await admin.query(`DELETE FROM core.zz_cascade_probe WHERE id = $1`, [probe])).rowCount).toBe(1);
      await admin.query('RESET ROLE');
      expect((await admin.query(`SELECT count(*)::int AS n FROM ${S}.attendance_correction WHERE id = $1`, [correctionId])).rows[0].n).toBe(0);
    } finally {
      await admin.query('ROLLBACK');
    }
    expect(await stored()).toHaveLength(1);
  });

  it('owner decision 46 (RESTRICT): the runtime cannot remove a correction by deleting its attendance; the correction stays', async () => {
    const result = await asManager(() => code(app.query(`DELETE FROM ${S}.attendance WHERE id = $1`, [attendanceId])));
    expect(['23503', '23001']).toContain(result); // 23001 restrict_violation on PostgreSQL 18
    expect(await stored()).toHaveLength(1);
    expect((await admin.query(`SELECT count(*)::int AS n FROM ${S}.attendance WHERE id = $1`, [attendanceId])).rows[0].n).toBe(1);
  });

  it('zero rows from the correction table (core, or the workspace schema once activated) with no tenant context bound (runtime login)', async () => {
    const { rows } = await app.query(`SELECT count(*)::int AS n FROM ${S}.attendance_correction`);
    expect(Number(rows[0].n)).toBe(0);
  });

  it('down() drops the three triggers and up() restores them (rolled back); a re-run of up() is a no-op', async () => {
    const migration = new AttendanceCorrectionInsertOnly1786722110000();
    const names = async () => (await admin.query(CORE_CORRECTION_GUARD_STATE_SQL)).rows.map((r) => `${r.name}:${r.tgtype}:${r.fn}`);
    const before = await names();
    expect(before).toEqual([
      'attendance_correction_insert_only_delete:10:core.owner_login_grant_parity_guard()',
      'attendance_correction_insert_only_truncate:34:core.owner_login_grant_parity_guard()',
      'attendance_correction_insert_only_update:18:core.owner_login_grant_parity_guard()',
    ]);
    await admin.query('BEGIN');
    try {
      await migration.down(runnerOf(admin));
      expect(await names()).toEqual([]);
      await migration.up(runnerOf(admin));
      await migration.up(runnerOf(admin));
      expect(await names()).toEqual(before);
    } finally {
      await admin.query('ROLLBACK');
    }
    expect(await names()).toEqual(before);
  });
});
