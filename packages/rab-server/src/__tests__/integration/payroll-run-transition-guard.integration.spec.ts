import 'reflect-metadata';
import { Client } from 'pg';

import { PayrollRunTransitionGuard1786723500000 } from '../../database/typeorm/core/migrations/1786723500000-PayrollRunTransitionGuard';
import { integrationTestDatabase, integrationTestDatabaseReady } from '../../database/typeorm/core/integration-test-database-gate';
import {
  CORE_PAYROLL_RUN_GUARD_STATE_SQL,
  PAYROLL_RUN_GUARD_FUNCTION_STATE_SQL,
  payrollRunGuardProblems,
} from '../../database/typeorm/workspace-schema/payroll-run-transition-guard-sql';
import { selectWorkspaceFingerprintsForServer } from '../../database/typeorm/workspace-schema/v1/expected-fingerprints';
import { takeAttendanceLevelsDownTo } from './helpers/attendance-levels-down';
import { dropWorkspaceSchema, provisionServerPath, SeededWorkspace, seedWorkspace } from './helpers/workspace-fixtures';

/**
 * payroll_run state machine in the database (NEW SQL, throwaway databases only): PayrollRunTransitionGuard1786723500000.
 * Abuse cases (architecture §1.2): a payroll manager who may UPDATE the run (RLS, column grant, owner-login parity guard all
 * admit it) still cannot reopen a finalised run (finalised → prepared) or restamp who finalised it; neither can the
 * superuser. The one listed transition (prepared → finalised) and a harmless updated_at touch still work.
 *
 * Release 0.7.0: on a database whose HWS cutover is active (the in-band CI database of an HWS-on job), a workspace created now is
 * verified at insertion, so its core copy is read-only (the core fence) and its runs are written to its own schema. The same
 * cases then run against that schema (`S`; the same core.payroll_run_transition_guard() function, structure level 27) and the
 * core copy is proven read-only for the runtime login. The fence is never lifted for this spec. With the cutover inactive (HWS
 * off) `S` is core.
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
  /** Where this workspace's runs live: core, or its own schema once the cutover is active (set in beforeAll). */
  let S = 'core';
  let activated = false;
  const runnerOf = (c: Client) => ({ isTransactionActive: true, query: async (sql: string, params?: unknown[]) => (await c.query(sql, params as unknown[])).rows }) as never;
  const code = (p: Promise<unknown>) => p.then(() => 'ok', (e: { code?: string }) => e.code ?? 'error');

  beforeAll(async () => {
    admin = new Client({ connectionString: adminUrl });
    app = new Client({ connectionString: appUrl });
    await admin.connect();
    await app.connect();
    // down()/up() below read the workspace fingerprints (the level-27 command's structure), which need this server's major.
    await selectWorkspaceFingerprintsForServer(async (sql) => (await admin.query(sql)).rows);
    w = await seedWorkspace(admin, `prguard-${SFX}`);
    activated = (await admin.query(`SELECT EXISTS (SELECT 1 FROM core.hws_cutover_state WHERE workspace_id = $1) AS v`, [w.id])).rows[0].v === true;
    if (activated) {
      expect(await provisionServerPath(appUrl, w)).toBe('READY');
      S = w.schema;
    }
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
    await admin?.query(`DELETE FROM ${S}.payroll_run WHERE organisation_id = $1`, [w?.org]).catch(() => undefined);
    await admin?.query(`DELETE FROM core.manager_profile WHERE organisation_id = $1`, [w?.org]).catch(() => undefined);
    if (activated && w) {
      await dropWorkspaceSchema(admin, w.schema).catch(() => undefined);
      await admin.query(`UPDATE core.workspace_schema_registry SET status = 'FAILED', module_version = LEAST(module_version, 20) WHERE workspace_id = $1`, [w.id]).catch(() => undefined);
    }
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
  /** A fresh run in the given state, prepared by `preparedBy` (default: the payroll manager), committed by the superuser (cleaned up in afterAll). */
  const runIn = async (status: 'prepared' | 'finalised', preparedBy: string = w.owner): Promise<string> => {
    // One run per (workspace, period): clear the previous fixture first.
    await admin.query(`DELETE FROM ${S}.payroll_run WHERE organisation_id = $1`, [w.org]);
    const { rows } = await admin.query(
      `INSERT INTO ${S}.payroll_run (organisation_id, workspace_id, period_id, prepared_by, status, finalised_at, finalised_by)
       VALUES ($1, $2, $3, $4, $5, CASE WHEN $5 = 'finalised' THEN now() END, CASE WHEN $5 = 'finalised' THEN $4::uuid END) RETURNING id`,
      [w.org, w.id, period, preparedBy, status],
    );
    return rows[0].id as string;
  };
  const stored = async (id: string) =>
    (await admin.query(`SELECT status, finalised_by FROM ${S}.payroll_run WHERE id = $1`, [id])).rows[0] as { status: string; finalised_by: string | null };

  it('the guard is installed as reviewed: crewflow-owned INVOKER function, exact body, no PUBLIC/crewflow_app EXECUTE, one BEFORE UPDATE row trigger', async () => {
    const [fn] = (await admin.query(PAYROLL_RUN_GUARD_FUNCTION_STATE_SQL)).rows;
    const triggers = (await admin.query(CORE_PAYROLL_RUN_GUARD_STATE_SQL)).rows;
    expect(payrollRunGuardProblems(fn, triggers)).toEqual([]);
  });

  it('the runtime login is crewflow_owner, not a superuser and not BYPASSRLS', async () => {
    const { rows } = await app.query(`SELECT current_user AS who, r.rolsuper AS su, r.rolbypassrls AS bypass FROM pg_roles r WHERE r.rolname = current_user`);
    expect(rows[0]).toMatchObject({ who: 'crewflow_owner', su: false, bypass: false });
  });

  it('cutover active: the core copy is read-only for the runtime login (core fence, 42501); cutover inactive: the runs are in core', async () => {
    if (!activated) {
      expect(S).toBe('core');
      return;
    }
    const refused = await asManager(() =>
      app
        .query(`INSERT INTO core.payroll_run (organisation_id, workspace_id, period_id, prepared_by, status) VALUES ($1, $2, $3, $4, 'prepared')`, [w.org, w.id, period, w.owner])
        .then(
          () => ({ code: 'ok', message: '' }),
          (e: { code?: string; message?: string }) => ({ code: e.code ?? 'error', message: e.message ?? '' }),
        ),
    );
    expect(refused).toEqual({ code: '42501', message: expect.stringContaining('its core copy is read-only') });
  });

  it('the listed transition works for the payroll manager: prepared → finalised (a run another user prepared)', async () => {
    const id = await runIn('prepared', other);
    const result = await asManager(async () => {
      const r = await app.query(`UPDATE ${S}.payroll_run SET status = 'finalised', finalised_at = now(), finalised_by = $2, updated_at = now() WHERE id = $1`, [id, w.owner]);
      return r.rowCount;
    });
    expect(result).toBe(1);
  });

  it('abuse (maker-checker, owner decision 5): whoever prepared the run cannot finalise it (42501); a missing finaliser is refused too', async () => {
    const id = await runIn('prepared'); // prepared by the payroll manager
    const refused = await asManager(() =>
      app
        .query(`UPDATE ${S}.payroll_run SET status = 'finalised', finalised_at = now(), finalised_by = $2, updated_at = now() WHERE id = $1`, [id, w.owner])
        .then(
          () => ({ code: 'ok', message: '' }),
          (e: { code?: string; message?: string }) => ({ code: e.code ?? 'error', message: e.message ?? '' }),
        ),
    );
    expect(refused).toEqual({ code: '42501', message: expect.stringContaining('whoever prepared a payroll_run cannot finalise it') });
    expect(await asManager(() => code(app.query(`UPDATE ${S}.payroll_run SET status = 'finalised', finalised_at = now(), finalised_by = NULL WHERE id = $1`, [id])))).toBe('42501');
    // Every writer: the superuser is refused the same way (rolled back).
    await admin.query('BEGIN');
    try {
      expect(await code(admin.query(`UPDATE ${S}.payroll_run SET status = 'finalised', finalised_at = now(), finalised_by = $2 WHERE id = $1`, [id, w.owner]))).toBe('42501');
    } finally {
      await admin.query('ROLLBACK');
    }
    expect(await stored(id)).toEqual({ status: 'prepared', finalised_by: null });
  });

  it('abuse: the payroll manager cannot reopen a finalised run (finalised → prepared is refused with 23514)', async () => {
    const id = await runIn('finalised');
    expect(
      await asManager(() => code(app.query(`UPDATE ${S}.payroll_run SET status = 'prepared', finalised_at = NULL, finalised_by = NULL WHERE id = $1`, [id]))),
    ).toBe('23514');
    expect(await stored(id)).toEqual({ status: 'finalised', finalised_by: w.owner });
  });

  it('abuse: the payroll manager cannot restamp who finalised a finalised run (23514)', async () => {
    const id = await runIn('finalised');
    expect(await asManager(() => code(app.query(`UPDATE ${S}.payroll_run SET finalised_by = $2, finalised_at = now() WHERE id = $1`, [id, other])))).toBe('23514');
    expect(await stored(id)).toEqual({ status: 'finalised', finalised_by: w.owner });
  });

  it('abuse: the guard binds every writer, the superuser included (reopen refused)', async () => {
    const id = await runIn('finalised');
    await admin.query('BEGIN');
    try {
      expect(await code(admin.query(`UPDATE ${S}.payroll_run SET status = 'prepared', finalised_at = NULL, finalised_by = NULL WHERE id = $1`, [id]))).toBe('23514');
    } finally {
      await admin.query('ROLLBACK');
    }
    expect(await stored(id)).toEqual({ status: 'finalised', finalised_by: w.owner });
  });

  it('a finalised run may still have updated_at touched (no state or stamp change)', async () => {
    const id = await runIn('finalised');
    expect(await asManager(() => code(app.query(`UPDATE ${S}.payroll_run SET updated_at = now() WHERE id = $1`, [id])))).toBe('ok');
  });

  it('with no tenant context the runtime login updates nothing (RLS, before the guard is even reached)', async () => {
    const id = await runIn('prepared');
    await app.query('BEGIN');
    try {
      const r = await app.query(`UPDATE ${S}.payroll_run SET status = 'finalised', finalised_at = now(), finalised_by = $2 WHERE id = $1`, [id, w.owner]);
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
