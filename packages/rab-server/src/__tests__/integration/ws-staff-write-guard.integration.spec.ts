import 'reflect-metadata';
import { Client } from 'pg';

import { StaffWriteGuard1786723610000 } from '../../database/typeorm/core/migrations/1786723610000-StaffWriteGuard';
import { WorkspaceStaffWriteGuard1786723620000 } from '../../database/typeorm/core/migrations/1786723620000-WorkspaceStaffWriteGuard';
import { integrationTestDatabase, integrationTestDatabaseReady } from '../../database/typeorm/core/integration-test-database-gate';
import { MIGRATION_LOCK_KEY } from '../../database/typeorm/scripts/migrate/migration-lock';
import { LEVEL_28_COUNTS } from '../../database/typeorm/workspace-schema/structure-level-28';
import { LEVEL_29_WORKSPACES_SQL } from '../../database/typeorm/workspace-schema/structure-level-29';
import { selectWorkspaceFingerprintsForServer, workspaceFingerprintMajor } from '../../database/typeorm/workspace-schema/v1/expected-fingerprints';
import { WORKSPACE_CORE_FK_REMOVAL } from '../../engine/core-modules/upgrade/upgrade-commands/0-6/workspace-core-fk-removal';
import { ATTENDANCE_CORRECTION_INSERT_ONLY } from '../../engine/core-modules/upgrade/upgrade-commands/0-7/attendance-correction-insert-only';
import { ATTENDANCE_STAFF_SCOPE } from '../../engine/core-modules/upgrade/upgrade-commands/0-7/attendance-staff-scope';
import { PAYROLL_RUN_TRANSITION_GUARD } from '../../engine/core-modules/upgrade/upgrade-commands/0-7/payroll-run-transition-guard';
import { STAFF_PROFILE_SHIFT_TEAM_MULTI_ROLE } from '../../engine/core-modules/upgrade/upgrade-commands/0-7/staff-profile-shift-team-multi-role';
import { STAFF_PROFILE_WORKSPACE_REQUIRED_VALIDATE } from '../../engine/core-modules/upgrade/upgrade-commands/0-7/staff-profile-workspace-required-validate';
import { ATTENDANCE_BREAKS_RECEIPTS } from '../../engine/core-modules/upgrade/upgrade-commands/0-8/attendance-breaks-receipts';
import { STAFF_WRITE_GUARD, workspaceStaffWriteGuardSql } from '../../engine/core-modules/upgrade/upgrade-commands/0-8/staff-write-guard';
import { WORKSPACE_UPGRADE_COMMANDS } from '../../engine/core-modules/upgrade/upgrade-commands/registry';
import { upgradeSessionOf, UpgradeSession } from '../../engine/core-modules/upgrade/upgrade-migration.service';
import { WorkspaceCommandRunner, WorkspaceRunOptions } from '../../engine/core-modules/upgrade/workspace-command-runner';
import { codeWorkspaceStructureLevel, declaredFingerprint } from '../../engine/core-modules/upgrade/workspace-structure-level';
import { takeAttendanceLevelsDownTo } from './helpers/attendance-levels-down';
import { GuardFixture, registerStaffWriteGuardCases, seedStaffWriteGuardFixture } from './helpers/staff-write-guard-fixture';
import { dropWorkspaceSchema, provisionServerPath, provisionTypeScript, registryOf, SeededWorkspace, seedWorkspace } from './helpers/workspace-fixtures';

/**
 * Security finding ATT-REF-01, the workspace-schema copies (NEW SQL, throwaway databases only): `0.8.0_StaffWriteGuard_
 * 1786723620000` (structure level 29) and WorkspaceStaffWriteGuard1786723620000.
 * Proves: the level-29 fingerprint (`[l29-fp]` prints the measured value); the runner upgrade from level 28 (idempotent) and
 * both provisioners build the same level-29 schema (the level-28 counts unchanged, verify clean); the four triggers call the
 * core function; the abuse cases (architecture §1.2) as Staff A's RUNTIME session against `workspace_<hex>.shift_assignment`,
 * `.shift`, `.venue` and `.shift_report` (42501, rows unchanged), the staff paths, managers, Venue Managers of the venue and
 * the Worker unchanged, no tenant context reads nothing (helpers/staff-write-guard-fixture.ts); the migration's core-state,
 * predecessor and down() guards, and the core migration's down() refusal while a level-29 workspace exists.
 */
jest.setTimeout(900_000);

const RUN = integrationTestDatabaseReady();
const describeIfDb = RUN ? describe : describe.skip;
const SFX = Math.random().toString(36).replace(/[^a-z]/g, '').slice(0, 6) || 'x';
const LOCK = MIGRATION_LOCK_KEY.toString();
const STEP = `0.7.0_${STAFF_WRITE_GUARD.name}_${STAFF_WRITE_GUARD.timestamp}`;
const L22_STEP = `0.6.0_${WORKSPACE_CORE_FK_REMOVAL.name}_${WORKSPACE_CORE_FK_REMOVAL.timestamp}`;
const L22 = { '0-6': [...(WORKSPACE_UPGRADE_COMMANDS['0-6'] ?? [])] };
// 0.6.0's SyncStandardObjects: a workspace that reached level 28 ran it long before (its FROZEN 21-table definitions refuse a
// level-28 schema, CATALOG_MISMATCH: standard-objects-catalog.integration.spec.ts), so a seeded level-28 workspace records it
// as completed, as it records the level-22 step.
const SYNC_06 = L22['0-6'].find((c) => c.name === 'SyncStandardObjects');
const SYNC_06_STEP = SYNC_06 ? `0.6.0_${SYNC_06.name}_${SYNC_06.timestamp}` : null;
const L27 = { ...L22, '0-7': [STAFF_PROFILE_WORKSPACE_REQUIRED_VALIDATE, STAFF_PROFILE_SHIFT_TEAM_MULTI_ROLE, ATTENDANCE_STAFF_SCOPE, ATTENDANCE_CORRECTION_INSERT_ONLY, PAYROLL_RUN_TRANSITION_GUARD] };
// Test registry: levels 28 and 29 are 0.8.0 commands; the runner below runs them under the 0.7.0 bucket so one runner pass (code
// version 0.7.0, no 0.7.0 completion needed) moves a level-28 workspace to 29. Structure levels only need to be contiguous;
// 0.8.0's SyncStandardObjects is a data step (no structure level) and is not part of this test registry.
const L28 = { ...L22, '0-7': [...L27['0-7'], ATTENDANCE_BREAKS_RECEIPTS] };
const L29 = { ...L22, '0-7': [...L28['0-7'], STAFF_WRITE_GUARD] };

describeIfDb('ATT-REF-01: the staff write guard in workspace schemas, structure level 29 (integration, throwaway database)', () => {
  const { adminUrl, appUrl } = RUN ? integrationTestDatabase() : ({} as never);
  let admin: Client;
  let app: Client;
  let session: UpgradeSession;
  const created: SeededWorkspace[] = [];
  let seq = 0;

  const make = async (n: string, how: 'level28' | 'level29' | 'sql'): Promise<SeededWorkspace> => {
    seq += 1;
    const ws = await seedWorkspace(admin, `wsl29-${n}-${SFX}-${seq}`);
    created.push(ws);
    if (how === 'level28') {
      expect(await provisionTypeScript(adminUrl, ws, { workspaceRegistry: L28 })).toBe('READY');
      await admin.query(
        `INSERT INTO core.upgrade_migration (name, status, attempt, executed_by_version, is_initial, workspace_id) VALUES ($1, 'completed', 1, '0.6.0', true, $2)`,
        [L22_STEP, ws.id],
      );
      if (SYNC_06_STEP) {
        await admin.query(
          `INSERT INTO core.upgrade_migration (name, status, attempt, executed_by_version, is_initial, workspace_id) VALUES ($1, 'completed', 1, '0.6.0', true, $2)`,
          [SYNC_06_STEP, ws.id],
        );
      }
    }
    if (how === 'level29') expect(await provisionTypeScript(adminUrl, ws, { workspaceRegistry: L29 })).toBe('READY');
    if (how === 'sql') expect(await provisionServerPath(appUrl, ws)).toBe('READY');
    return ws;
  };
  const v2 = async (ws: SeededWorkspace) => (await admin.query('SELECT core.workspace_schema_fingerprint_v2($1) AS f', [ws.id])).rows[0].f as string;
  const runner = (o: Partial<WorkspaceRunOptions> & Pick<WorkspaceRunOptions, 'workspaceIds'>) =>
    new WorkspaceCommandRunner({ codeVersion: '0.7.0', versions: ['0.4.0', '0.5.0', '0.6.0'], force: false, adopt: false, log: () => undefined, workspaceRegistry: L29, ...o }).run(session);
  const runnerOf = (c: Client) => ({ isTransactionActive: true, query: async (sql: string, params?: unknown[]) => (await c.query(sql, params as unknown[])).rows }) as never;
  const guardsOf = async (ws: SeededWorkspace) =>
    (
      await admin.query(
        `SELECT c.relname::text AS "table", t.tgenabled::text AS enabled, t.tgtype::int AS tgtype, t.tgfoid::regprocedure::text AS fn
           FROM pg_trigger t JOIN pg_class c ON c.oid = t.tgrelid JOIN pg_namespace n ON n.oid = c.relnamespace
          WHERE n.nspname = $1 AND NOT t.tgisinternal AND t.tgname = 'staff_write_guard' ORDER BY 1`,
        [ws.schema],
      )
    ).rows;
  const EXPECTED_GUARDS = ['shift', 'shift_assignment', 'shift_report', 'venue'].map((table) => ({ table, enabled: 'O', tgtype: 31, fn: 'core.staff_write_guard()' }));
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
      await admin.query(`DELETE FROM core.manager_profile WHERE organisation_id = $1`, [ws.org]).catch(() => undefined);
      await admin.query(`UPDATE core.workspace_schema_registry SET status = 'FAILED', module_version = LEAST(module_version, 20) WHERE workspace_id = $1`, [ws.id]).catch(() => undefined);
    }
    await app?.end();
    await admin?.end();
  });

  it('the command is level 29 of this code: additive (no drop), a v2 fingerprint declared, its own provision literal', () => {
    expect(codeWorkspaceStructureLevel()).toBeGreaterThanOrEqual(29);
    expect(STAFF_WRITE_GUARD.structure).toMatchObject({ level: 29, provisionFunctionLiteral: 'db:provision_workspace@WorkspaceStaffWriteGuard1786723620000' });
    expect(STAFF_WRITE_GUARD.structure?.mayDrop).toBeUndefined();
    expect(declaredFingerprint(29, workspaceFingerprintMajor())).toMatch(/^[0-9a-f]{64}$/);
  });

  it('measures the level-29 v2 fingerprint of this major (the command SQL on a level-28 workspace, as crewflow, twice)', async () => {
    const m = await make('measure', 'level28');
    const before = await v2(m);
    const c = new Client({ connectionString: adminUrl });
    await c.connect();
    try {
      for (let i = 0; i < 2; i += 1) {
        await c.query('BEGIN');
        await c.query('SET LOCAL ROLE crewflow');
        await c.query(`SELECT pg_catalog.set_config('search_path', 'pg_catalog, pg_temp', true)`);
        await c.query(workspaceStaffWriteGuardSql(m.schema));
        await c.query('COMMIT');
      }
    } finally {
      await c.end();
    }
    const measured = await v2(m);
    // eslint-disable-next-line no-console
    console.log(`[l29-fp] postgres=${workspaceFingerprintMajor()} level28-v2=${before} level29-v2=${measured} declared=${declaredFingerprint(29, workspaceFingerprintMajor())}`);
    expect(before).toBe(declaredFingerprint(28, workspaceFingerprintMajor()));
    expect(await counts(m)).toEqual(LEVEL_28_COUNTS);
    expect(await guardsOf(m)).toEqual(EXPECTED_GUARDS);
    expect(measured).toBe(declaredFingerprint(29, workspaceFingerprintMajor()));
  });

  it('existing workspaces: the runner moves them to level 29 (declared v2, verify clean, counts unchanged), idempotently; new workspaces (both provisioners) match', async () => {
    const [a, b] = [await make('ex-a', 'level28'), await make('ex-b', 'level28')];
    const out = await runner({ workspaceIds: [a.id, b.id] });
    expect(out.failures).toEqual([]);
    for (const w of [a, b]) {
      expect(out.outcomes.find((o) => o.workspaceId === w.id)!.completed).toContain(STEP);
      expect(await registryOf(admin, w.id)).toMatchObject({ status: 'READY', module_version: 29, migration_error: null });
      expect(await v2(w)).toBe(declaredFingerprint(29, workspaceFingerprintMajor()));
      expect(await guardsOf(w)).toEqual(EXPECTED_GUARDS);
      expect(await counts(w)).toEqual(LEVEL_28_COUNTS);
      expect((await admin.query('SELECT core.verify_workspace_schema_v1($1) AS p', [w.id])).rows[0].p).toBeNull();
    }
    expect((await runner({ workspaceIds: [a.id, b.id] })).outcomes.map((o) => o.status)).toEqual(['up-to-date', 'up-to-date']);
    const nwTs = await make('nw-ts', 'level29');
    const nwSql = await make('nw-sql', 'sql');
    expect((await registryOf(admin, nwSql.id)).module_version).toBe(codeWorkspaceStructureLevel());
    for (const w of codeWorkspaceStructureLevel() === 29 ? [nwTs, nwSql] : [nwTs]) {
      expect((await registryOf(admin, w.id)).module_version).toBe(29);
      expect(await v2(w)).toBe(await v2(a));
      expect(await guardsOf(w)).toEqual(EXPECTED_GUARDS);
    }
  });

  describe('Staff A as the runtime login in a level-29 workspace schema', () => {
    let w: SeededWorkspace;
    let fx: GuardFixture;
    beforeAll(async () => {
      w = await make('rls', 'sql');
      fx = await seedStaffWriteGuardFixture(admin, w, w.schema, `ws-${SFX}`);
    });

    it('the runtime login is crewflow_owner (no SUPERUSER / BYPASSRLS) and the four workspace tables carry the core guard', async () => {
      const { rows } = await app.query(`SELECT current_user AS who, r.rolsuper AS su, r.rolbypassrls AS bypass FROM pg_roles r WHERE r.rolname = current_user`);
      expect(rows[0]).toEqual({ who: 'crewflow_owner', su: false, bypass: false });
      expect(await guardsOf(w)).toEqual(EXPECTED_GUARDS);
    });

    registerStaffWriteGuardCases({ app: () => app, admin: () => admin, w: () => w, fx: () => fx });
  });

  it('up() refuses a provision body that is not the level-28 predecessor, and a core guard that is not in place; down() of both migrations refuses while a level-29 workspace exists', async () => {
    await admin.query('BEGIN');
    try {
      await expect(new WorkspaceStaffWriteGuard1786723620000().up(runnerOf(admin))).rejects.toThrow(/is not the expected predecessor body/);
    } finally {
      await admin.query('ROLLBACK');
    }
    await admin.query('BEGIN');
    try {
      await admin.query('ALTER TABLE core.venue DISABLE TRIGGER staff_write_guard');
      await expect(new WorkspaceStaffWriteGuard1786723620000().up(runnerOf(admin))).rejects.toThrow(/the core guard is not StaffWriteGuard1786723610000's state/);
    } finally {
      await admin.query('ROLLBACK');
    }
    await make('down', 'level29');
    await admin.query('BEGIN');
    try {
      await expect(new WorkspaceStaffWriteGuard1786723620000().down(runnerOf(admin))).rejects.toThrow(/down\(\) refused: \d+ workspace schema\(s\) are at structure level 29/);
    } finally {
      await admin.query('ROLLBACK');
    }
    await admin.query('BEGIN');
    try {
      await expect(new StaffWriteGuard1786723610000().down(runnerOf(admin))).rejects.toThrow(/down\(\) refused: \d+ workspace schema\(s\) carry the staff write guard/);
    } finally {
      await admin.query('ROLLBACK');
    }
  });

  it('down() with no level-29 workspace left (rolled back) restores the level-28 provision body; up() restores level 29', async () => {
    const prosrc = async () => (await admin.query(`SELECT prosrc FROM pg_proc WHERE oid = 'core.provision_workspace(uuid)'::regprocedure`)).rows[0].prosrc as string;
    const before = await prosrc();
    await admin.query('BEGIN');
    try {
      await takeAttendanceLevelsDownTo(admin, 28);
      expect((await admin.query(LEVEL_29_WORKSPACES_SQL)).rows[0].n).toBe(0);
      expect((await prosrc()).includes(ATTENDANCE_BREAKS_RECEIPTS.structure!.provisionFunctionLiteral!)).toBe(true);
      expect(await prosrc()).not.toContain('staff_write_guard');
      await new WorkspaceStaffWriteGuard1786723620000().up(runnerOf(admin));
      expect((await prosrc()).includes(STAFF_WRITE_GUARD.structure!.provisionFunctionLiteral!)).toBe(true);
    } finally {
      await admin.query('ROLLBACK');
    }
    expect(await prosrc()).toBe(before);
  });
});
