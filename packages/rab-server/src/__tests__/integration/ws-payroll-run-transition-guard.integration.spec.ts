import 'reflect-metadata';
import { Client } from 'pg';

import { WorkspacePayrollRunTransitionGuard1786723510000 } from '../../database/typeorm/core/migrations/1786723510000-WorkspacePayrollRunTransitionGuard';
import { integrationTestDatabase, integrationTestDatabaseReady } from '../../database/typeorm/core/integration-test-database-gate';
import { MIGRATION_LOCK_KEY } from '../../database/typeorm/scripts/migrate/migration-lock';
import { LEVEL_27_WORKSPACES_SQL } from '../../database/typeorm/workspace-schema/structure-level-27';
import { selectWorkspaceFingerprintsForServer, workspaceFingerprintMajor } from '../../database/typeorm/workspace-schema/v1/expected-fingerprints';
import { WORKSPACE_CORE_FK_REMOVAL } from '../../engine/core-modules/upgrade/upgrade-commands/0-6/workspace-core-fk-removal';
import { ATTENDANCE_CORRECTION_INSERT_ONLY } from '../../engine/core-modules/upgrade/upgrade-commands/0-7/attendance-correction-insert-only';
import { ATTENDANCE_STAFF_SCOPE } from '../../engine/core-modules/upgrade/upgrade-commands/0-7/attendance-staff-scope';
import {
  PAYROLL_RUN_GUARD_TGTYPE,
  PAYROLL_RUN_TRANSITION_GUARD,
  workspacePayrollRunTransitionGuardSql,
} from '../../engine/core-modules/upgrade/upgrade-commands/0-7/payroll-run-transition-guard';
import { STAFF_PROFILE_SHIFT_TEAM_MULTI_ROLE } from '../../engine/core-modules/upgrade/upgrade-commands/0-7/staff-profile-shift-team-multi-role';
import { STAFF_PROFILE_WORKSPACE_REQUIRED_VALIDATE } from '../../engine/core-modules/upgrade/upgrade-commands/0-7/staff-profile-workspace-required-validate';
import { WORKSPACE_UPGRADE_COMMANDS } from '../../engine/core-modules/upgrade/upgrade-commands/registry';
import { upgradeSessionOf, UpgradeSession } from '../../engine/core-modules/upgrade/upgrade-migration.service';
import { WorkspaceCommandRunner, WorkspaceRunOptions } from '../../engine/core-modules/upgrade/workspace-command-runner';
import { codeWorkspaceStructureLevel, declaredFingerprint } from '../../engine/core-modules/upgrade/workspace-structure-level';
import { takeAttendanceLevelsDownTo } from './helpers/attendance-levels-down';
import { dropWorkspaceSchema, provisionServerPath, provisionTypeScript, registryOf, SeededWorkspace, seedWorkspace } from './helpers/workspace-fixtures';

/**
 * Review C-1 (release gate), the workspace-schema copies of the payroll_run state machine (NEW SQL, throwaway databases only):
 * `0.7.0_PayrollRunTransitionGuard_1786723510000` (structure level 27) and WorkspacePayrollRunTransitionGuard1786723510000.
 * Proves: the level-27 fingerprint (`[l27-fp]` prints the measured value); the runner upgrade from level 26 (idempotent) and both
 * provisioners build the same level-27 schema (the level-26 counts unchanged, verify clean); the trigger is the core one; the
 * abuse cases (architecture §1.2) against a provisioned `workspace_<hex>.payroll_run` — the payroll manager as the RUNTIME
 * login cannot reopen a finalised run or restamp it (23514), neither can the superuser, the listed transition still works, a
 * historical finalised run can still be INSERTed (the cutover copy), no tenant context updates nothing; the migration's
 * core-state, predecessor and down() guards.
 */
jest.setTimeout(900_000);

const RUN = integrationTestDatabaseReady();
const describeIfDb = RUN ? describe : describe.skip;
const SFX = Math.random().toString(36).replace(/[^a-z]/g, '').slice(0, 6) || 'x';
const LOCK = MIGRATION_LOCK_KEY.toString();
const STEP = `0.7.0_${PAYROLL_RUN_TRANSITION_GUARD.name}_${PAYROLL_RUN_TRANSITION_GUARD.timestamp}`;
const L22_STEP = `0.6.0_${WORKSPACE_CORE_FK_REMOVAL.name}_${WORKSPACE_CORE_FK_REMOVAL.timestamp}`;
const L22 = { '0-6': [...(WORKSPACE_UPGRADE_COMMANDS['0-6'] ?? [])] };
const L26 = {
  ...L22,
  '0-7': [STAFF_PROFILE_WORKSPACE_REQUIRED_VALIDATE, STAFF_PROFILE_SHIFT_TEAM_MULTI_ROLE, ATTENDANCE_STAFF_SCOPE, ATTENDANCE_CORRECTION_INSERT_ONLY],
};
const L27 = { ...L22, '0-7': [...L26['0-7'], PAYROLL_RUN_TRANSITION_GUARD] };

describeIfDb('review C-1: the payroll_run transition guard in workspace schemas, structure level 27 (integration, throwaway database)', () => {
  const { adminUrl, appUrl } = RUN ? integrationTestDatabase() : ({} as never);
  let admin: Client;
  let app: Client;
  let session: UpgradeSession;
  const created: SeededWorkspace[] = [];
  let seq = 0;

  const make = async (n: string, how: 'level26' | 'level27' | 'sql'): Promise<SeededWorkspace> => {
    seq += 1;
    const ws = await seedWorkspace(admin, `wsl27-${n}-${SFX}-${seq}`);
    created.push(ws);
    if (how === 'level26') {
      expect(await provisionTypeScript(adminUrl, ws, { workspaceRegistry: L26 })).toBe('READY');
      await admin.query(
        `INSERT INTO core.upgrade_migration (name, status, attempt, executed_by_version, is_initial, workspace_id) VALUES ($1, 'completed', 1, '0.6.0', true, $2)`,
        [L22_STEP, ws.id],
      );
    }
    if (how === 'level27') expect(await provisionTypeScript(adminUrl, ws, { workspaceRegistry: L27 })).toBe('READY');
    if (how === 'sql') expect(await provisionServerPath(appUrl, ws)).toBe('READY');
    return ws;
  };
  const v2 = async (ws: SeededWorkspace) => (await admin.query('SELECT core.workspace_schema_fingerprint_v2($1) AS f', [ws.id])).rows[0].f as string;
  const runner = (o: Partial<WorkspaceRunOptions> & Pick<WorkspaceRunOptions, 'workspaceIds'>) =>
    new WorkspaceCommandRunner({ codeVersion: '0.7.0', versions: ['0.4.0', '0.5.0', '0.6.0'], force: false, adopt: false, log: () => undefined, workspaceRegistry: L27, ...o }).run(session);
  const runnerOf = (c: Client) => ({ isTransactionActive: true, query: async (sql: string, params?: unknown[]) => (await c.query(sql, params as unknown[])).rows }) as never;
  const code = (p: Promise<unknown>) => p.then(() => 'ok', (e: { code?: string }) => e.code ?? 'error');
  const guardOf = async (ws: SeededWorkspace) =>
    (
      await admin.query(
        `SELECT t.tgname::text AS name, t.tgenabled::text AS enabled, t.tgtype::int AS tgtype, t.tgfoid::regprocedure::text AS fn
           FROM pg_trigger t WHERE t.tgrelid = ('"' || $1 || '".payroll_run')::regclass AND NOT t.tgisinternal AND t.tgname = 'payroll_run_transition_guard'`,
        [ws.schema],
      )
    ).rows;
  const counts = async (ws: SeededWorkspace) =>
    (
      await admin.query(
        `SELECT (SELECT count(*)::int FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace WHERE n.nspname = $1 AND c.relkind = 'r') AS tables,
                (SELECT count(*)::int FROM pg_indexes WHERE schemaname = $1) AS indexes,
                (SELECT count(*)::int FROM pg_policies WHERE schemaname = $1) AS policies,
                (SELECT count(*)::int FROM pg_constraint k JOIN pg_namespace n ON n.oid = k.connamespace WHERE n.nspname = $1 AND k.contype = 'f') AS "foreignKeys"`,
        [ws.schema],
      )
    ).rows[0];

  beforeAll(async () => {
    admin = new Client({ connectionString: adminUrl });
    app = new Client({ connectionString: appUrl });
    await admin.connect();
    await app.connect();
    await selectWorkspaceFingerprintsForServer(async (sql) => (await admin.query(sql)).rows);
    await app.query('SELECT pg_advisory_lock($1::bigint)', [LOCK]);
    session = upgradeSessionOf(app);
  });

  afterAll(async () => {
    await app?.query('SELECT pg_advisory_unlock($1::bigint)', [LOCK]).catch(() => undefined);
    for (const ws of created) {
      await admin.query('DELETE FROM core.upgrade_migration WHERE workspace_id = $1', [ws.id]).catch(() => undefined);
      await dropWorkspaceSchema(admin, ws.schema).catch(() => undefined);
      await admin.query(`DELETE FROM core.payroll_calendar_period WHERE organisation_id = $1`, [ws.org]).catch(() => undefined);
      await admin.query(`DELETE FROM core.payroll_calendar WHERE organisation_id = $1`, [ws.org]).catch(() => undefined);
      await admin.query(`DELETE FROM core.manager_profile WHERE organisation_id = $1`, [ws.org]).catch(() => undefined);
      await admin.query(`UPDATE core.workspace_schema_registry SET status = 'FAILED', module_version = LEAST(module_version, 20) WHERE workspace_id = $1`, [ws.id]).catch(() => undefined);
    }
    await app?.end();
    await admin?.end();
  });

  it('the command is level 27 of this code: additive (no drop), a v2 fingerprint declared, its own provision literal', () => {
    expect(codeWorkspaceStructureLevel()).toBeGreaterThanOrEqual(27);
    expect(PAYROLL_RUN_TRANSITION_GUARD.structure).toMatchObject({ level: 27, provisionFunctionLiteral: 'db:provision_workspace@WorkspacePayrollRunTransitionGuard1786723510000' });
    expect(PAYROLL_RUN_TRANSITION_GUARD.structure?.mayDrop).toBeUndefined();
    expect(declaredFingerprint(27, workspaceFingerprintMajor())).toMatch(/^[0-9a-f]{64}$/);
  });

  it('measures the level-27 v2 fingerprint of this major (the command SQL on a level-26 workspace, as crewflow, twice)', async () => {
    const m = await make('measure', 'level26');
    const before = await v2(m);
    const c = new Client({ connectionString: adminUrl });
    await c.connect();
    try {
      for (let i = 0; i < 2; i += 1) {
        await c.query('BEGIN');
        await c.query('SET LOCAL ROLE crewflow');
        await c.query(`SELECT pg_catalog.set_config('search_path', 'pg_catalog, pg_temp', true)`);
        await c.query(workspacePayrollRunTransitionGuardSql(m.schema));
        await c.query('COMMIT');
      }
    } finally {
      await c.end();
    }
    const measured = await v2(m);
    // eslint-disable-next-line no-console
    console.log(`[l27-fp] postgres=${workspaceFingerprintMajor()} level26-v2=${before} level27-v2=${measured} declared=${declaredFingerprint(27, workspaceFingerprintMajor())}`);
    expect(before).toBe(declaredFingerprint(26, workspaceFingerprintMajor()));
    expect(await guardOf(m)).toEqual([{ name: 'payroll_run_transition_guard', enabled: 'O', tgtype: PAYROLL_RUN_GUARD_TGTYPE, fn: 'core.payroll_run_transition_guard()' }]);
    expect(measured).toBe(declaredFingerprint(27, workspaceFingerprintMajor()));
  });

  it('existing workspaces: the runner moves them to level 27 (declared v2, verify clean, counts unchanged), idempotently; new workspaces (both provisioners) match', async () => {
    const [a, b] = [await make('ex-a', 'level26'), await make('ex-b', 'level26')];
    const before = { [a.id]: await counts(a), [b.id]: await counts(b) }; // a trigger changes none of these
    const out = await runner({ workspaceIds: [a.id, b.id] });
    expect(out.failures).toEqual([]);
    for (const w of [a, b]) {
      expect(out.outcomes.find((o) => o.workspaceId === w.id)!.completed).toContain(STEP);
      expect(await registryOf(admin, w.id)).toMatchObject({ status: 'READY', module_version: 27, migration_error: null });
      expect(await v2(w)).toBe(declaredFingerprint(27, workspaceFingerprintMajor()));
      expect((await admin.query('SELECT core.verify_workspace_schema_v1($1) AS p', [w.id])).rows[0].p).toBeNull();
      expect(await counts(w)).toEqual(before[w.id]);
      expect(await guardOf(w)).toHaveLength(1);
    }
    expect((await runner({ workspaceIds: [a.id, b.id] })).outcomes.map((o) => o.status)).toEqual(['up-to-date', 'up-to-date']);
    const nwTs = await make('nw-ts', 'level27');
    const nwSql = await make('nw-sql', 'sql');
    expect((await registryOf(admin, nwSql.id)).module_version).toBe(codeWorkspaceStructureLevel());
    for (const w of codeWorkspaceStructureLevel() === 27 ? [nwTs, nwSql] : [nwTs]) {
      expect((await registryOf(admin, w.id)).module_version).toBe(27);
      expect(await v2(w)).toBe(await v2(a));
      expect(await guardOf(w)).toEqual(await guardOf(a));
    }
  });

  describe('abuse cases against a provisioned workspace_<hex>.payroll_run', () => {
    let w: SeededWorkspace;
    let other = '';
    let period = '';

    beforeAll(async () => {
      w = await make('abuse', 'sql');
      const one = async (sql: string, params: unknown[]) => (await admin.query(sql, params)).rows[0].id as string;
      // The workspace owner is its payroll manager (the same fixture as the core guard spec).
      await admin.query(`INSERT INTO core.manager_profile (organisation_id, user_id, type, workspace_id) VALUES ($1, $2, 'internal', $3)`, [w.org, w.owner, w.id]);
      other = await one(`INSERT INTO core."user"(organisation_id, email, first_name, last_name, status) VALUES ($1, $2, 'L27', 'Other', 'active') RETURNING id`, [
        w.org,
        `l27-other-${SFX}@l27.invalid`,
      ]);
      const cal = await one(`INSERT INTO core.payroll_calendar (organisation_id, year, version, source, created_by) VALUES ($1, 2032, 1, 'l27', $2) RETURNING id`, [w.org, w.owner]);
      period = await one(
        `INSERT INTO core.payroll_calendar_period (organisation_id, calendar_id, period_start, period_end, payday) VALUES ($1, $2, '2032-03-01', '2032-03-14', '2032-03-18') RETURNING id`,
        [w.org, cal],
      );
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
    /** A fresh run in the given state, prepared by `preparedBy` (default: the payroll manager), INSERTed by the superuser (as the cutover copy inserts historical runs). */
    const runIn = async (status: 'prepared' | 'finalised', preparedBy: string = w.owner): Promise<string> => {
      await admin.query(`DELETE FROM "${w.schema}".payroll_run`);
      const { rows } = await admin.query(
        `INSERT INTO "${w.schema}".payroll_run (organisation_id, workspace_id, period_id, prepared_by, status, finalised_at, finalised_by)
         VALUES ($1, $2, $3, $4, $5, CASE WHEN $5 = 'finalised' THEN now() END, CASE WHEN $5 = 'finalised' THEN $4::uuid END) RETURNING id`,
        [w.org, w.id, period, preparedBy, status],
      );
      return rows[0].id as string;
    };
    const stored = async (id: string) =>
      (await admin.query(`SELECT status, finalised_by FROM "${w.schema}".payroll_run WHERE id = $1`, [id])).rows[0] as { status: string; finalised_by: string | null };

    it('the workspace schema is at level 27 and its payroll_run carries the guard (the core function)', async () => {
      expect((await registryOf(admin, w.id)).module_version).toBe(codeWorkspaceStructureLevel());
      expect(await guardOf(w)).toEqual([{ name: 'payroll_run_transition_guard', enabled: 'O', tgtype: PAYROLL_RUN_GUARD_TGTYPE, fn: 'core.payroll_run_transition_guard()' }]);
    });

    it('the runtime login is crewflow_owner, not a superuser and not BYPASSRLS', async () => {
      const { rows } = await app.query(`SELECT current_user AS who, r.rolsuper AS su, r.rolbypassrls AS bypass FROM pg_roles r WHERE r.rolname = current_user`);
      expect(rows[0]).toMatchObject({ who: 'crewflow_owner', su: false, bypass: false });
    });

    it('a historical finalised run can be INSERTed (the HWS cutover copy): the guard judges UPDATEs only', async () => {
      const id = await runIn('finalised');
      expect(await stored(id)).toEqual({ status: 'finalised', finalised_by: w.owner });
    });

    it('the listed transition works for the payroll manager: prepared → finalised (a run another user prepared)', async () => {
      const id = await runIn('prepared', other);
      const n = await asManager(async () => {
        const r = await app.query(`UPDATE "${w.schema}".payroll_run SET status = 'finalised', finalised_at = now(), finalised_by = $2, updated_at = now() WHERE id = $1`, [id, w.owner]);
        return r.rowCount;
      });
      expect(n).toBe(1);
    });

    it('abuse (maker-checker, owner decision 5): whoever prepared the run cannot finalise it (42501); a missing finaliser is refused too', async () => {
      const id = await runIn('prepared'); // prepared by the payroll manager
      const refused = await asManager(() =>
        app
          .query(`UPDATE "${w.schema}".payroll_run SET status = 'finalised', finalised_at = now(), finalised_by = $2, updated_at = now() WHERE id = $1`, [id, w.owner])
          .then(
            () => ({ code: 'ok', message: '' }),
            (e: { code?: string; message?: string }) => ({ code: e.code ?? 'error', message: e.message ?? '' }),
          ),
      );
      expect(refused).toEqual({ code: '42501', message: expect.stringContaining('whoever prepared a payroll_run cannot finalise it') });
      expect(await asManager(() => code(app.query(`UPDATE "${w.schema}".payroll_run SET status = 'finalised', finalised_at = now(), finalised_by = NULL WHERE id = $1`, [id])))).toBe('42501');
      // Every writer: the superuser is refused the same way (rolled back).
      await admin.query('BEGIN');
      try {
        expect(await code(admin.query(`UPDATE "${w.schema}".payroll_run SET status = 'finalised', finalised_at = now(), finalised_by = $2 WHERE id = $1`, [id, w.owner]))).toBe('42501');
      } finally {
        await admin.query('ROLLBACK');
      }
      expect(await stored(id)).toEqual({ status: 'prepared', finalised_by: null });
    });

    it('abuse: the payroll manager cannot reopen a finalised run (finalised → prepared is refused with 23514)', async () => {
      const id = await runIn('finalised');
      expect(
        await asManager(() => code(app.query(`UPDATE "${w.schema}".payroll_run SET status = 'prepared', finalised_at = NULL, finalised_by = NULL WHERE id = $1`, [id]))),
      ).toBe('23514');
      expect(await stored(id)).toEqual({ status: 'finalised', finalised_by: w.owner });
    });

    it('abuse: the payroll manager cannot restamp who finalised a finalised run (23514)', async () => {
      const id = await runIn('finalised');
      expect(await asManager(() => code(app.query(`UPDATE "${w.schema}".payroll_run SET finalised_by = $2, finalised_at = now() WHERE id = $1`, [id, other])))).toBe('23514');
      expect(await stored(id)).toEqual({ status: 'finalised', finalised_by: w.owner });
    });

    it('abuse: the guard binds every writer, the superuser included (reopen refused with 23514)', async () => {
      const id = await runIn('finalised');
      await admin.query('BEGIN');
      try {
        expect(await code(admin.query(`UPDATE "${w.schema}".payroll_run SET status = 'prepared', finalised_at = NULL, finalised_by = NULL WHERE id = $1`, [id]))).toBe('23514');
      } finally {
        await admin.query('ROLLBACK');
      }
      expect(await stored(id)).toEqual({ status: 'finalised', finalised_by: w.owner });
    });

    it('a finalised run may still have updated_at touched (no state or stamp change)', async () => {
      const id = await runIn('finalised');
      expect(await asManager(() => code(app.query(`UPDATE "${w.schema}".payroll_run SET updated_at = now() WHERE id = $1`, [id])))).toBe('ok');
    });

    it('with no tenant context the runtime login reads and updates nothing (RLS, before the guard is reached)', async () => {
      const id = await runIn('prepared');
      await app.query('BEGIN');
      try {
        expect(Number((await app.query(`SELECT count(*)::int AS n FROM "${w.schema}".payroll_run`)).rows[0].n)).toBe(0);
        const r = await app.query(`UPDATE "${w.schema}".payroll_run SET status = 'finalised', finalised_at = now(), finalised_by = $2 WHERE id = $1`, [id, w.owner]);
        expect(r.rowCount).toBe(0);
      } finally {
        await app.query('ROLLBACK');
      }
      expect((await stored(id)).status).toBe('prepared');
    });
  });

  it('up() refuses a provision body that is not the level-26 predecessor, and a core guard that is not in place; down() refuses while a level-27 workspace exists', async () => {
    await admin.query('BEGIN');
    try {
      await expect(new WorkspacePayrollRunTransitionGuard1786723510000().up(runnerOf(admin))).rejects.toThrow(/is not the expected predecessor body/);
    } finally {
      await admin.query('ROLLBACK');
    }
    await admin.query('BEGIN');
    try {
      await admin.query('ALTER TABLE core.payroll_run DISABLE TRIGGER payroll_run_transition_guard');
      await expect(new WorkspacePayrollRunTransitionGuard1786723510000().up(runnerOf(admin))).rejects.toThrow(/the core guard is not PayrollRunTransitionGuard1786723500000's state/);
    } finally {
      await admin.query('ROLLBACK');
    }
    await make('down', 'level27');
    await admin.query('BEGIN');
    try {
      await expect(new WorkspacePayrollRunTransitionGuard1786723510000().down(runnerOf(admin))).rejects.toThrow(/down\(\) refused: \d+ workspace schema\(s\) are at structure level 27/);
    } finally {
      await admin.query('ROLLBACK');
    }
  });

  it('down() with no level-27 workspace left (rolled back) restores the level-26 provision body; up() restores level 27', async () => {
    const prosrc = async () => (await admin.query(`SELECT prosrc FROM pg_proc WHERE oid = 'core.provision_workspace(uuid)'::regprocedure`)).rows[0].prosrc as string;
    const before = await prosrc();
    await admin.query('BEGIN');
    try {
      await takeAttendanceLevelsDownTo(admin, 26);
      expect((await admin.query(LEVEL_27_WORKSPACES_SQL)).rows[0].n).toBe(0);
      expect((await prosrc()).includes(ATTENDANCE_CORRECTION_INSERT_ONLY.structure!.provisionFunctionLiteral!)).toBe(true);
      expect(await prosrc()).not.toContain('payroll_run_transition_guard');
      await new WorkspacePayrollRunTransitionGuard1786723510000().up(runnerOf(admin));
      expect((await prosrc()).includes(PAYROLL_RUN_TRANSITION_GUARD.structure!.provisionFunctionLiteral!)).toBe(true);
    } finally {
      await admin.query('ROLLBACK');
    }
    expect(await prosrc()).toBe(before);
  });
});
