import 'reflect-metadata';
import { Client } from 'pg';

import { integrationTestDatabase, integrationTestDatabaseReady } from '../../database/typeorm/core/integration-test-database-gate';
import {
  AttendancePayrollOrganisationRestrict1786724520000,
  ORGANISATION_RESTRICT_TABLES,
} from '../../database/typeorm/core/migrations/1786724520000-AttendancePayrollOrganisationRestrict';
import { refusalOf } from './helpers/workspace-fixtures';

/**
 * BUG-015 (AttendancePayrollOrganisationRestrict1786724520000, SQL-REVIEW §97 A, owner H39 A): the 16 attendance and payroll
 * foreign keys to core.organisation are ON DELETE RESTRICT, so a hard delete of an organisation can never remove its 6-year
 * attendance and payroll records (A11).
 *  - the deployed constraints are the validated RESTRICT keys, same names, columns and key;
 *  - per table, with the privilege walls that block every organisation delete today lifted (inside a rolled-back
 *    transaction, as #452's spec): an organisation with one row in that table cannot be deleted (23503; 23001 on PG 18),
 *    the refusal names that table's constraint, and the row stays; under down()'s CASCADE the same delete erases them all;
 *  - the indirect path: an organisation with a shift, a confirmed seat and an attendance row (with and without a payroll
 *    record) is still refused although shift → seat → attendance also cascades, and every row survives;
 *  - with the deployed grants unchanged the delete is refused too; an organisation with no such row still deletes;
 *  - the migration is re-runnable, resumes an interrupted run, round-trips, skips absent tables (C5) and refuses without
 *    crewflow authority;
 *  - the runtime login with no tenant context bound reads zero rows of every one of the 16 tables (FORCE RLS unchanged).
 * Fixtures as the disposable cluster's superuser. A row that only needs to exist is inserted with triggers off
 * (`SET LOCAL session_replication_role = replica`: its other references are left dangling, so the organisation has
 * nothing else that could refuse or cascade first); referential checks are back on (`origin`) before every DELETE.
 * Every write is inside a transaction that is rolled back.
 */
jest.setTimeout(180_000);

const RUN = integrationTestDatabaseReady();
const describeIfDb = RUN ? describe : describe.skip;
const SFX = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
const G = 'gen_random_uuid()';
const THUMB = `left(md5(random()::text) || md5(random()::text), 43)`;
type Table = (typeof ORGANISATION_RESTRICT_TABLES)[number];

/** One row of each table for organisation $1; every other reference is a fresh (dangling) uuid. */
const CHILD_ROW: Record<Table, string> = {
  attendance: `INSERT INTO core.attendance (organisation_id, shift_assignment_id, shift_id, staff_profile_id, clock_in_at, clock_out_at, status) VALUES ($1, ${G}, ${G}, ${G}, now() - interval '2 hours', now() - interval '1 hour', 'approved')`,
  attendance_correction: `INSERT INTO core.attendance_correction (organisation_id, attendance_id, field, old_value, new_value, reason, corrected_by) VALUES ($1, ${G}, 'clockInAt', 'a', 'b', 'b015 test', ${G})`,
  attendance_break: `INSERT INTO core.attendance_break (organisation_id, workspace_id, attendance_id, staff_profile_id, started_at, start_source) VALUES ($1, ${G}, ${G}, ${G}, now(), 'staff')`,
  attendance_sync_receipt: `INSERT INTO core.attendance_sync_receipt (organisation_id, workspace_id, staff_profile_id, user_id, idempotency_key, request_sha256, channel, event_type, outcome, time_trust) VALUES ($1, ${G}, ${G}, ${G}, ${G}, repeat('a', 64), 'online', 'clock_in', 'duplicate', 'server')`,
  attendance_device_key: `INSERT INTO core.attendance_device_key (organisation_id, user_id, session_family_id, install_id, platform, public_key_spki, key_thumbprint) VALUES ($1, ${G}, ${G}, 'b015-install-' || md5(random()::text), 'ios', decode(repeat('ab', 64), 'hex'), ${THUMB})`,
  payroll_record: `INSERT INTO core.payroll_record (organisation_id, workspace_id, attendance_id, shift_id, staff_profile_id, worked_minutes, pay_rate_pence, amount_pence) VALUES ($1, ${G}, ${G}, ${G}, ${G}, 60, 1000, 1000)`,
  payroll_run: `INSERT INTO core.payroll_run (organisation_id, workspace_id, period_id, prepared_by) VALUES ($1, ${G}, ${G}, ${G})`,
  payroll_run_line: `INSERT INTO core.payroll_run_line (organisation_id, workspace_id, run_id, payroll_record_id, staff_profile_id, work_date, worked_minutes, pay_rate_pence, amount_pence) VALUES ($1, ${G}, ${G}, ${G}, ${G}, current_date, 60, 1000, 1000)`,
  payslip: `INSERT INTO core.payslip (organisation_id, workspace_id, run_id, staff_profile_id) VALUES ($1, ${G}, ${G}, ${G})`,
  payslip_document: `INSERT INTO core.payslip_document (organisation_id, workspace_id, payslip_id, version, file_id, sha256, uploaded_by) VALUES ($1, ${G}, ${G}, 1, ${G}, repeat('a', 64), ${G})`,
  payroll_calendar: `INSERT INTO core.payroll_calendar (organisation_id, year, version, source, created_by) VALUES ($1, 2026, 1, 'b015', ${G})`,
  payroll_calendar_period: `INSERT INTO core.payroll_calendar_period (organisation_id, calendar_id, period_start, period_end, payday) VALUES ($1, ${G}, DATE '2026-01-01', DATE '2026-01-14', DATE '2026-01-15')`,
  payroll_adjustment: `INSERT INTO core.payroll_adjustment (organisation_id, workspace_id, staff_profile_id, staff_user_id, kind, amount_pence, reason, created_by) VALUES ($1, ${G}, ${G}, ${G}, 'bonus', 100, 'b015 test', ${G})`,
  payroll_run_event: `INSERT INTO core.payroll_run_event (organisation_id, workspace_id, run_id, event, created_by) VALUES ($1, ${G}, ${G}, 'opened', ${G})`,
  organisation_payroll_setting: `INSERT INTO core.organisation_payroll_setting (organisation_id, holiday_pay_mode, updated_by) VALUES ($1, 'provider', ${G})`,
  payroll_record_holiday_pay: `INSERT INTO core.payroll_record_holiday_pay (organisation_id, workspace_id, payroll_record_id, staff_profile_id, staff_user_id, mode, base_pence, holiday_pay_pence, created_by) VALUES ($1, ${G}, ${G}, ${G}, ${G}, 'provider', 100, 0, ${G})`,
};

/** DropCoreWorkspaceCopies (C5, on hold) drops these nine; the other seven stay. */
const C5_DROPPED: readonly Table[] = [
  'attendance',
  'attendance_correction',
  'attendance_break',
  'attendance_sync_receipt',
  'payroll_record',
  'payroll_run',
  'payroll_run_line',
  'payslip',
  'payslip_document',
];

const STATE_SQL = `SELECT c.conrelid::regclass::text AS table, c.conname, c.confdeltype AS action, c.convalidated AS validated, pg_get_constraintdef(c.oid) AS definition
                     FROM pg_catalog.pg_constraint c
                    WHERE c.contype = 'f' AND c.confrelid = 'core.organisation'::regclass AND c.conname = ANY($1::text[])
                      AND c.connamespace = 'core'::regnamespace
                    ORDER BY 1`;
const NAMES = ORGANISATION_RESTRICT_TABLES.map((t) => `${t}_organisation_id_fkey`);
const definition = (action: 'RESTRICT' | 'CASCADE') => `FOREIGN KEY (organisation_id) REFERENCES core.organisation(id) ON DELETE ${action}`;

describeIfDb('BUG-015: attendance and payroll rows block an organisation hard delete (ON DELETE RESTRICT)', () => {
  let admin: Client;
  let restrictRefused = '23503';
  let seq = 0;

  const state = async () => (await admin.query(STATE_SQL, [NAMES])).rows as Array<{ table: string; conname: string; action: string; validated: boolean; definition: string }>;
  const count = async (table: string, org: string): Promise<number> =>
    (await admin.query(`SELECT count(*)::int AS n FROM core.${table} WHERE organisation_id = $1`, [org])).rows[0].n as number;
  /** A new organisation with no user (user_organisation_id_fkey is RESTRICT by design and would refuse first). */
  const newOrganisation = async (label: string): Promise<string> => {
    seq += 1;
    const slug = `b015-${label}-${SFX}-${seq}`.replace(/_/g, '-');
    return (await admin.query(`INSERT INTO core.organisation (name, slug) VALUES ($1::text, $1::text) RETURNING id`, [slug])).rows[0].id as string;
  };
  const withTriggersOff = async (fn: () => Promise<unknown>): Promise<void> => {
    await admin.query('SET LOCAL session_replication_role = replica');
    await fn();
    await admin.query('SET LOCAL session_replication_role = origin');
  };
  /**
   * The walls that refuse every organisation delete today, as #452's spec lifts them, inside the caller's rolled-back
   * transaction only: crewflow has no DELETE / UPDATE on insert-only core.audit_log, rab_secure_owner no DELETE on
   * core.report_export_file. Lifted, the RESTRICT foreign keys are shown to hold on their own.
   */
  const removePrivilegeWalls = async (): Promise<void> => {
    await admin.query('GRANT DELETE, UPDATE ON core.audit_log TO crewflow');
    await admin.query('GRANT DELETE ON core.report_export_file TO rab_secure_owner');
  };
  /** A QueryRunner over the admin client, as the migrate child drives a `transaction = false` migration. */
  const runner = (sent: string[], isTransactionActive: boolean) => ({
    isTransactionActive,
    query: async (sql: string, params?: unknown[]) => {
      sent.push(sql.replace(/\s+/g, ' ').trim());
      return (await admin.query(sql, params)).rows;
    },
  });
  const alters = (sent: string[]) => sent.filter((q) => q.startsWith('ALTER TABLE'));
  const swap = (t: string, action: 'RESTRICT' | 'CASCADE') =>
    `ALTER TABLE core.${t} DROP CONSTRAINT IF EXISTS ${t}_organisation_id_fkey, ADD CONSTRAINT ${t}_organisation_id_fkey FOREIGN KEY (organisation_id) REFERENCES core.organisation(id) ON DELETE ${action} NOT VALID`;
  const validate = (t: string) => `ALTER TABLE core.${t} VALIDATE CONSTRAINT ${t}_organisation_id_fkey`;

  /**
   * A real chain in organisation `org`: venue, job role, staff profile, a past shift, a confirmed seat and its attendance row,
   * optionally an approved payroll record. Triggers off for the inserts only (users and the workspace are dangling ids, so
   * the organisation has no user); the foreign keys between these rows are real, so the cascade shift → seat → attendance
   * runs on the delete.
   */
  const seedChain = async (org: string, paid: boolean) => {
    const one = async (sql: string, params: unknown[]) => (await admin.query(sql, params)).rows[0].id as string;
    const ws = (await admin.query('SELECT gen_random_uuid() AS id')).rows[0].id as string;
    const out: Record<string, string> = {};
    await withTriggersOff(async () => {
      const venue = await one(`INSERT INTO core.venue (organisation_id, workspace_id, name) VALUES ($1, $2, 'B015 venue') RETURNING id`, [org, ws]);
      const role = await one(`INSERT INTO core.job_role (organisation_id, workspace_id, name) VALUES ($1, $2, 'B015 role') RETURNING id`, [org, ws]);
      const sp = await one(`INSERT INTO core.staff_profile (organisation_id, workspace_id, user_id, staff_ref) VALUES ($1, $2, gen_random_uuid(), $3) RETURNING id`, [org, ws, `B015-${SFX}-${seq}`]);
      const shift = await one(
        `INSERT INTO core.shift (organisation_id, workspace_id, venue_id, job_role_id, starts_at, ends_at, required_count, pay_rate_pence, created_by)
         VALUES ($1, $2, $3, $4, now() - interval '5 hours', now() - interval '1 hour', 1, 1200, gen_random_uuid()) RETURNING id`,
        [org, ws, venue, role],
      );
      const sa = await one(
        `INSERT INTO core.shift_assignment (organisation_id, workspace_id, shift_id, staff_profile_id, status, pay_rate_snapshot_pence, confirmed_at, period)
         VALUES ($1, $2, $3, $4, 'confirmed', 1200, now() - interval '1 day', tstzrange(now() - interval '5 hours', now() - interval '1 hour')) RETURNING id`,
        [org, ws, shift, sp],
      );
      const att = await one(
        `INSERT INTO core.attendance (organisation_id, workspace_id, shift_assignment_id, shift_id, staff_profile_id, clock_in_at, clock_out_at, status)
         VALUES ($1, $2, $3, $4, $5, now() - interval '5 hours', now() - interval '1 hour', 'approved') RETURNING id`,
        [org, ws, sa, shift, sp],
      );
      Object.assign(out, { shift, sa, att });
      if (paid) {
        out.pr = await one(
          `INSERT INTO core.payroll_record (organisation_id, workspace_id, attendance_id, shift_id, staff_profile_id, worked_minutes, pay_rate_pence, amount_pence, status, approved_at, approved_by)
           VALUES ($1, $2, $3, $4, $5, 240, 1200, 4800, 'approved', now(), gen_random_uuid()) RETURNING id`,
          [org, ws, att, shift, sp],
        );
      }
    });
    return out;
  };

  beforeAll(async () => {
    admin = new Client({ connectionString: integrationTestDatabase().adminUrl });
    await admin.connect();
    // PostgreSQL 18 reports an ON DELETE RESTRICT violation as restrict_violation (23001); 16 and 17 as 23503.
    restrictRefused = Number((await admin.query('SHOW server_version_num')).rows[0].server_version_num) >= 180000 ? '23001' : '23503';
  });

  afterAll(async () => {
    await admin?.query('ROLLBACK').catch(() => undefined);
    await admin?.end().catch(() => undefined);
  });

  it('the 16 deployed constraints are the validated ON DELETE RESTRICT foreign keys, same names, column and key', async () => {
    expect(ORGANISATION_RESTRICT_TABLES).toHaveLength(16);
    const rows = await state();
    expect(rows).toHaveLength(16);
    for (const r of rows) {
      expect(r).toEqual({ table: r.table, conname: `${r.table.replace(/^core\./, '')}_organisation_id_fkey`, action: 'r', validated: true, definition: definition('RESTRICT') });
    }
    expect(rows.map((r) => r.table.replace(/^core\./, '')).sort()).toEqual([...ORGANISATION_RESTRICT_TABLES].sort());
  });

  it.each(ORGANISATION_RESTRICT_TABLES.map((t) => [t]))(
    'core.%s: deleting an organisation with one row there is refused by its RESTRICT key (23503; 23001 on PG 18) with every privilege wall lifted, and the row stays',
    async (table) => {
      await admin.query('BEGIN');
      try {
        const org = await newOrganisation(table);
        await withTriggersOff(() => admin.query(CHILD_ROW[table], [org]));
        expect(await count(table, org)).toBe(1);
        await removePrivilegeWalls();
        await admin.query('SAVEPOINT b015');
        await expect(refusalOf(admin.query(`DELETE FROM core.organisation WHERE id = $1`, [org]))).resolves.toEqual({
          code: restrictRefused,
          constraint: `${table}_organisation_id_fkey`,
        });
        await admin.query('ROLLBACK TO SAVEPOINT b015');
        expect(await count(table, org)).toBe(1);
        expect((await admin.query('SELECT count(*)::int AS n FROM core.organisation WHERE id = $1', [org])).rows[0].n).toBe(1);
      } finally {
        await admin.query('ROLLBACK');
      }
    },
  );

  it('regression: under down() (ON DELETE CASCADE) with the walls lifted, the same delete erases a row of every one of the 16 tables', async () => {
    await admin.query('BEGIN');
    try {
      await new AttendancePayrollOrganisationRestrict1786724520000().down(runner([], true) as never);
      const org = await newOrganisation('cascade');
      await withTriggersOff(async () => {
        for (const table of ORGANISATION_RESTRICT_TABLES) await admin.query(CHILD_ROW[table], [org]);
      });
      for (const table of ORGANISATION_RESTRICT_TABLES) expect(await count(table, org)).toBe(1);
      await removePrivilegeWalls();
      await admin.query(`DELETE FROM core.organisation WHERE id = $1`, [org]);
      for (const table of ORGANISATION_RESTRICT_TABLES) expect(await count(table, org)).toBe(0);
    } finally {
      await admin.query('ROLLBACK');
    }
    expect((await state()).every((r) => r.action === 'r' && r.validated)).toBe(true);
  });

  it('the indirect path: shift → seat → attendance also cascades, yet the attendance RESTRICT check still refuses the delete and every row survives', async () => {
    await admin.query('BEGIN');
    try {
      const org = await newOrganisation('indirect');
      const chain = await seedChain(org, false);
      await removePrivilegeWalls();
      await admin.query('SAVEPOINT b015');
      await expect(refusalOf(admin.query(`DELETE FROM core.organisation WHERE id = $1`, [org]))).resolves.toEqual({
        code: restrictRefused,
        constraint: 'attendance_organisation_id_fkey',
      });
      await admin.query('ROLLBACK TO SAVEPOINT b015');
      for (const [table, id] of [['shift', chain.shift], ['shift_assignment', chain.sa], ['attendance', chain.att]] as const) {
        expect((await admin.query(`SELECT count(*)::int AS n FROM core.${table} WHERE id = $1`, [id])).rows[0].n).toBe(1);
      }
    } finally {
      await admin.query('ROLLBACK');
    }
  });

  it('the indirect path with an approved payroll record: the delete is refused and the attendance and payroll rows survive', async () => {
    await admin.query('BEGIN');
    try {
      const org = await newOrganisation('indirect-paid');
      const chain = await seedChain(org, true);
      await removePrivilegeWalls();
      await admin.query('SAVEPOINT b015');
      const refusal = await refusalOf(admin.query(`DELETE FROM core.organisation WHERE id = $1`, [org]));
      expect(refusal.code).toBe(restrictRefused);
      expect(['attendance_organisation_id_fkey', 'payroll_record_organisation_id_fkey']).toContain(refusal.constraint);
      await admin.query('ROLLBACK TO SAVEPOINT b015');
      expect((await admin.query(`SELECT count(*)::int AS n FROM core.attendance WHERE id = $1`, [chain.att])).rows[0].n).toBe(1);
      expect((await admin.query(`SELECT count(*)::int AS n FROM core.payroll_record WHERE id = $1`, [chain.pr])).rows[0].n).toBe(1);
    } finally {
      await admin.query('ROLLBACK');
    }
  });

  it('with the deployed privileges unchanged an organisation with attendance and payroll rows is still refused, and the rows remain', async () => {
    await admin.query('BEGIN');
    try {
      const org = await newOrganisation('asis');
      const chain = await seedChain(org, true);
      await admin.query('SAVEPOINT b015');
      const refusal = await refusalOf(admin.query(`DELETE FROM core.organisation WHERE id = $1`, [org]));
      // Refused by a RESTRICT key or, first, by a cascade into an owner without DELETE / a check without UPDATE (42501).
      expect(['23503', '23001', '42501']).toContain(refusal.code);
      await admin.query('ROLLBACK TO SAVEPOINT b015');
      expect((await admin.query(`SELECT count(*)::int AS n FROM core.attendance WHERE id = $1`, [chain.att])).rows[0].n).toBe(1);
      expect((await admin.query(`SELECT count(*)::int AS n FROM core.payroll_record WHERE id = $1`, [chain.pr])).rows[0].n).toBe(1);
    } finally {
      await admin.query('ROLLBACK');
    }
  });

  it('control: an organisation with no attendance or payroll row is still deleted once the walls are lifted (only these links changed)', async () => {
    await admin.query('BEGIN');
    try {
      const org = await newOrganisation('empty');
      await removePrivilegeWalls();
      await admin.query(`DELETE FROM core.organisation WHERE id = $1`, [org]);
      expect((await admin.query('SELECT count(*)::int AS n FROM core.organisation WHERE id = $1', [org])).rows[0].n).toBe(0);
    } finally {
      await admin.query('ROLLBACK');
    }
  });

  it('RLS unchanged: the runtime login with no tenant context bound reads zero rows of each of the 16 tables while rows exist (rolled back)', async () => {
    await admin.query('BEGIN');
    try {
      const org = await newOrganisation('rls');
      await withTriggersOff(async () => {
        for (const table of ORGANISATION_RESTRICT_TABLES) await admin.query(CHILD_ROW[table], [org]);
      });
      // sql-injection-reviewed: the runtime login name comes from the validated test configuration, quoted as an identifier.
      await admin.query(`SET LOCAL ROLE ${admin.escapeIdentifier(integrationTestDatabase().app.login)}`);
      await admin.query(`SELECT set_config('rab.organisation_id', '', true), set_config('rab.workspace_id', '', true), set_config('rab.user_id', '', true)`);
      for (const table of ORGANISATION_RESTRICT_TABLES) {
        expect([table, (await admin.query(`SELECT count(*)::int AS n FROM core.${table}`)).rows[0].n]).toEqual([table, 0]);
      }
    } finally {
      await admin.query('ROLLBACK');
    }
  });

  it('the migration is re-runnable: up() on the deployed state sends no ALTER TABLE', async () => {
    const sent: string[] = [];
    await new AttendancePayrollOrganisationRestrict1786724520000().up(runner(sent, false) as never);
    expect(alters(sent)).toEqual([]);
    expect(sent.filter((q) => q === 'BEGIN')).toHaveLength(16);
    expect(sent.filter((q) => q === 'COMMIT')).toHaveLength(16);
    expect(sent.filter((q) => q === `SET LOCAL lock_timeout = '10s'`)).toHaveLength(16);
    expect((await state()).every((r) => r.action === 'r' && r.validated)).toBe(true);
  });

  it('down() restores ON DELETE CASCADE on all 16 and up() then restores the validated RESTRICT, in the listed order (rolled back)', async () => {
    const sent: string[] = [];
    const migration = new AttendancePayrollOrganisationRestrict1786724520000();
    await admin.query('BEGIN');
    try {
      await migration.down(runner(sent, true) as never);
      expect((await state()).map((r) => [r.action, r.validated, r.definition])).toEqual(Array(16).fill(['c', true, definition('CASCADE')]));
      await migration.up(runner(sent, true) as never);
      expect((await state()).map((r) => [r.action, r.validated, r.definition])).toEqual(Array(16).fill(['r', true, definition('RESTRICT')]));
      // Inside a caller's transaction the migration never opens or ends one of its own.
      expect(sent.filter((q) => q === 'BEGIN' || q === 'COMMIT' || q === 'ROLLBACK')).toEqual([]);
      expect(alters(sent)).toEqual([
        ...ORGANISATION_RESTRICT_TABLES.flatMap((t) => [swap(t, 'CASCADE'), validate(t)]),
        ...ORGANISATION_RESTRICT_TABLES.flatMap((t) => [swap(t, 'RESTRICT'), validate(t)]),
      ]);
    } finally {
      await admin.query('ROLLBACK');
    }
    expect((await state()).every((r) => r.action === 'r' && r.validated)).toBe(true);
  });

  it('an interrupted run (one table swapped, VALIDATE not yet run) resumes with VALIDATE only (rolled back)', async () => {
    const sent: string[] = [];
    await admin.query('BEGIN');
    try {
      await admin.query(swap('payroll_run', 'CASCADE'));
      await admin.query(swap('payroll_run', 'RESTRICT'));
      expect((await state()).find((r) => r.table === 'core.payroll_run')).toEqual(expect.objectContaining({ action: 'r', validated: false }));
      await new AttendancePayrollOrganisationRestrict1786724520000().up(runner(sent, true) as never);
      expect(alters(sent)).toEqual([validate('payroll_run')]);
      expect((await state()).every((r) => r.action === 'r' && r.validated)).toBe(true);
    } finally {
      await admin.query('ROLLBACK');
    }
  });

  it("with C5's nine tables absent the seven remaining swaps run and nothing fails (rolled back)", async () => {
    const sent: string[] = [];
    const migration = new AttendancePayrollOrganisationRestrict1786724520000();
    await admin.query('BEGIN');
    try {
      for (const t of C5_DROPPED) await admin.query(`DROP TABLE IF EXISTS core.${t} CASCADE`);
      await migration.down(runner([], true) as never);
      await migration.up(runner(sent, true) as never);
      const kept = ORGANISATION_RESTRICT_TABLES.filter((t) => !C5_DROPPED.includes(t));
      expect(kept).toHaveLength(7);
      expect(alters(sent)).toEqual(kept.flatMap((t) => [swap(t, 'RESTRICT'), validate(t)]));
      const rows = await state();
      expect(rows.map((r) => r.table.replace(/^core\./, '')).sort()).toEqual([...kept].sort());
      expect(rows.every((r) => r.action === 'r' && r.validated)).toBe(true);
    } finally {
      await admin.query('ROLLBACK');
    }
    expect(await state()).toHaveLength(16);
  });

  it('refuses to run without authority over the tables (the runtime login is not crewflow), before any DDL', async () => {
    const sent: string[] = [];
    const denied = {
      isTransactionActive: false,
      query: async (sql: string) => {
        sent.push(sql);
        return sql.includes('pg_has_role') ? [{ ok: false }] : [];
      },
    };
    await expect(new AttendancePayrollOrganisationRestrict1786724520000().up(denied as never)).rejects.toThrow(/must run as crewflow/);
    await expect(new AttendancePayrollOrganisationRestrict1786724520000().down(denied as never)).rejects.toThrow(/must run as crewflow/);
    expect(sent).toHaveLength(2);
  });
});
