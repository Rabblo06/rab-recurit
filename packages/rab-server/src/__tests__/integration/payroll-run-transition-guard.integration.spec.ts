import 'reflect-metadata';
import { Client } from 'pg';

import { PayrollRunTransitionGuard1786723500000 } from '../../database/typeorm/core/migrations/1786723500000-PayrollRunTransitionGuard';
import { integrationTestDatabase, integrationTestDatabaseReady } from '../../database/typeorm/core/integration-test-database-gate';
import {
  CORE_PAYROLL_RUN_GUARD_STATE_SQL,
  PAYROLL_RUN_GUARD_FUNCTION_STATE_SQL,
  payrollRunGuardProblems,
} from '../../database/typeorm/workspace-schema/payroll-run-transition-guard-sql';
import { takeAttendanceLevelsDownTo } from './helpers/attendance-levels-down';
import { SeededWorkspace, seedWorkspace } from './helpers/workspace-fixtures';

/**
 * payroll_run state machine in the database (NEW SQL, throwaway databases only): PayrollRunTransitionGuard1786723500000.
 * Abuse cases (architecture §1.2): a payroll manager who may UPDATE the run (RLS, column grant, owner-login parity guard all
 * admit it) still cannot reopen a finalised run (finalised → prepared) or restamp who finalised it; neither can the
 * superuser. The one listed transition (prepared → finalised) and a harmless updated_at touch still work.
 */
jest.setTimeout(300_000);

const RUN = integrationTestDatabaseReady();
const describeIfDb = RUN ? describe : describe.skip;
const SFX = Math.random().toString(36).replace(/[^a-z]/g, '').slice(0, 6) || 'x';

describeIfDb('payroll_run transitions are enforced by the database (integration, throwaway database)', () => {
  const { adminUrl, appUrl } = RUN ? integrationTestDatabase() : ({} as never);
  let admin: Client;
  let app: Client;
  let w: SeededWorkspace;
  let other = '';
  let period = '';
  const runnerOf = (c: Client) => ({ isTransactionActive: true, query: async (sql: string, params?: unknown[]) => (await c.query(sql, params as unknown[])).rows }) as never;
  const code = (p: Promise<unknown>) => p.then(() => 'ok', (e: { code?: string }) => e.code ?? 'error');

  beforeAll(async () => {
    admin = new Client({ connectionString: adminUrl });
    app = new Client({ connectionString: appUrl });
    await admin.connect();
    await app.connect();
    w = await seedWorkspace(admin, `prguard-${SFX}`);
    const one = async (sql: string, params: unknown[]) => (await admin.query(sql, params)).rows[0].id as string;
    await admin.query(`INSERT INTO core.manager_profile (organisation_id, user_id, type, workspace_id) VALUES ($1, $2, 'internal', $3)`, [w.org, w.owner, w.id]);
    other = await one(`INSERT INTO core."user"(organisation_id, email, first_name, last_name, status) VALUES ($1, $2, 'PrGuard', 'Other', 'active') RETURNING id`, [
      w.org,
      `prguard-other-${SFX}@prguard.invalid`,
    ]);
    const cal = await one(`INSERT INTO core.payroll_calendar (organisation_id, year, version, source, created_by) VALUES ($1, 2031, 1, 'prguard', $2) RETURNING id`, [w.org, w.owner]);
    period = await one(
      `INSERT INTO core.payroll_calendar_period (organisation_id, calendar_id, period_start, period_end, payday) VALUES ($1, $2, '2031-03-01', '2031-03-14', '2031-03-18') RETURNING id`,
      [w.org, cal],
    );
  });

  afterAll(async () => {
    await admin?.query(`DELETE FROM core.payroll_run WHERE organisation_id = $1`, [w?.org]).catch(() => undefined);
    await admin?.query(`DELETE FROM core.manager_profile WHERE organisation_id = $1`, [w?.org]).catch(() => undefined);
    await app?.end();
    await admin?.end();
  });

  /** As the runtime login, the payroll manager's tenant context, inside a transaction that is always rolled back. */
  const asManager = async <T>(fn: () => Promise<T>): Promise<T> => {
    await app.query('BEGIN');
    try {
      await app.query(`SELECT set_config('rab.organisation_id', $1, true), set_config('rab.workspace_id', $2, true), set_config('rab.user_id', $3, true)`, [
        w.org,
        w.id,
        w.owner,
      ]);
      return await fn();
    } finally {
      await app.query('ROLLBACK');
    }
  };
  /** A fresh run in the given state, committed by the superuser (cleaned up in afterAll). */
  const runIn = async (status: 'prepared' | 'finalised'): Promise<string> => {
    // One run per (workspace, period): clear the previous fixture first.
    await admin.query(`DELETE FROM core.payroll_run WHERE organisation_id = $1`, [w.org]);
    const { rows } = await admin.query(
      `INSERT INTO core.payroll_run (organisation_id, workspace_id, period_id, prepared_by, status, finalised_at, finalised_by)
       VALUES ($1, $2, $3, $4, $5, CASE WHEN $5 = 'finalised' THEN now() END, CASE WHEN $5 = 'finalised' THEN $4::uuid END) RETURNING id`,
      [w.org, w.id, period, w.owner, status],
    );
    return rows[0].id as string;
  };
  const stored = async (id: string) =>
    (await admin.query(`SELECT status, finalised_by FROM core.payroll_run WHERE id = $1`, [id])).rows[0] as { status: string; finalised_by: string | null };

  it('the guard is installed as reviewed: crewflow-owned INVOKER function, exact body, no PUBLIC/crewflow_app EXECUTE, one BEFORE UPDATE row trigger', async () => {
    const [fn] = (await admin.query(PAYROLL_RUN_GUARD_FUNCTION_STATE_SQL)).rows;
    const triggers = (await admin.query(CORE_PAYROLL_RUN_GUARD_STATE_SQL)).rows;
    expect(payrollRunGuardProblems(fn, triggers)).toEqual([]);
  });

  it('the runtime login is crewflow_owner, not a superuser and not BYPASSRLS', async () => {
    const { rows } = await app.query(`SELECT current_user AS who, r.rolsuper AS su, r.rolbypassrls AS bypass FROM pg_roles r WHERE r.rolname = current_user`);
    expect(rows[0]).toMatchObject({ who: 'crewflow_owner', su: false, bypass: false });
  });

  it('the listed transition works for the payroll manager: prepared → finalised', async () => {
    const id = await runIn('prepared');
    const result = await asManager(async () => {
      const r = await app.query(`UPDATE core.payroll_run SET status = 'finalised', finalised_at = now(), finalised_by = $2, updated_at = now() WHERE id = $1`, [id, w.owner]);
      return r.rowCount;
    });
    expect(result).toBe(1);
  });

  it('abuse: the payroll manager cannot reopen a finalised run (finalised → prepared is refused with 23514)', async () => {
    const id = await runIn('finalised');
    expect(
      await asManager(() => code(app.query(`UPDATE core.payroll_run SET status = 'prepared', finalised_at = NULL, finalised_by = NULL WHERE id = $1`, [id]))),
    ).toBe('23514');
    expect(await stored(id)).toEqual({ status: 'finalised', finalised_by: w.owner });
  });

  it('abuse: the payroll manager cannot restamp who finalised a finalised run (23514)', async () => {
    const id = await runIn('finalised');
    expect(await asManager(() => code(app.query(`UPDATE core.payroll_run SET finalised_by = $2, finalised_at = now() WHERE id = $1`, [id, other])))).toBe('23514');
    expect(await stored(id)).toEqual({ status: 'finalised', finalised_by: w.owner });
  });

  it('abuse: the guard binds every writer, the superuser included (reopen refused)', async () => {
    const id = await runIn('finalised');
    await admin.query('BEGIN');
    try {
      expect(await code(admin.query(`UPDATE core.payroll_run SET status = 'prepared', finalised_at = NULL, finalised_by = NULL WHERE id = $1`, [id]))).toBe('23514');
    } finally {
      await admin.query('ROLLBACK');
    }
    expect(await stored(id)).toEqual({ status: 'finalised', finalised_by: w.owner });
  });

  it('a finalised run may still have updated_at touched (no state or stamp change)', async () => {
    const id = await runIn('finalised');
    expect(await asManager(() => code(app.query(`UPDATE core.payroll_run SET updated_at = now() WHERE id = $1`, [id])))).toBe('ok');
  });

  it('with no tenant context the runtime login updates nothing (RLS, before the guard is even reached)', async () => {
    const id = await runIn('prepared');
    await app.query('BEGIN');
    try {
      const r = await app.query(`UPDATE core.payroll_run SET status = 'finalised', finalised_at = now(), finalised_by = $2 WHERE id = $1`, [id, w.owner]);
      expect(r.rowCount).toBe(0);
    } finally {
      await app.query('ROLLBACK');
    }
    expect((await stored(id)).status).toBe('prepared');
  });

  it('down() then up() restores the same state; up() is idempotent (rolled back)', async () => {
    const migration = new PayrollRunTransitionGuard1786723500000();
    const triggers = async () => (await admin.query(CORE_PAYROLL_RUN_GUARD_STATE_SQL)).rows;
    await admin.query('BEGIN');
    try {
      // Structure level 27 (WorkspacePayrollRunTransitionGuard1786723510000) builds workspace triggers on this function and a
      // provision body that creates them: taken down first, as an owner-run rollback would (core down() otherwise refuses, 2BP01).
      await takeAttendanceLevelsDownTo(admin, 26);
      await migration.down(runnerOf(admin));
      expect(await triggers()).toEqual([]);
      expect((await admin.query(PAYROLL_RUN_GUARD_FUNCTION_STATE_SQL)).rows).toEqual([]);
      await migration.up(runnerOf(admin));
      await migration.up(runnerOf(admin));
      const [fn] = (await admin.query(PAYROLL_RUN_GUARD_FUNCTION_STATE_SQL)).rows;
      expect(payrollRunGuardProblems(fn, await triggers())).toEqual([]);
    } finally {
      await admin.query('ROLLBACK');
    }
  });
});
