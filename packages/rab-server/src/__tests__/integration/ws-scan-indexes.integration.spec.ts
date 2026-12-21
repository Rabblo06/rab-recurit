import 'reflect-metadata';
import { Client } from 'pg';

import { WorkspaceScanIndexes1786724360000 } from '../../database/typeorm/core/migrations/1786724360000-WorkspaceScanIndexes';
import { integrationTestDatabase, integrationTestDatabaseReady } from '../../database/typeorm/core/integration-test-database-gate';
import { MIGRATION_LOCK_KEY } from '../../database/typeorm/scripts/migrate/migration-lock';
import { LEVEL_30_COUNTS } from '../../database/typeorm/workspace-schema/structure-level-30';
import { LEVEL_31_COUNTS, LEVEL_31_WORKSPACES_SQL, VERIFY_WORKSPACE_SCHEMA_V1_LEVEL_31_SQL } from '../../database/typeorm/workspace-schema/structure-level-31';
import { selectWorkspaceFingerprintsForServer, workspaceFingerprintMajor } from '../../database/typeorm/workspace-schema/v1/expected-fingerprints';
import { checkWorkspaceSchemaDrift } from '../../database/typeorm/workspace-schema/workspace-schema-drift';
import { ATTENDANCE_CORRECTION_INSERT_ONLY } from '../../engine/core-modules/upgrade/upgrade-commands/0-7/attendance-correction-insert-only';
import { ATTENDANCE_STAFF_SCOPE } from '../../engine/core-modules/upgrade/upgrade-commands/0-7/attendance-staff-scope';
import { PAYROLL_RUN_TRANSITION_GUARD } from '../../engine/core-modules/upgrade/upgrade-commands/0-7/payroll-run-transition-guard';
import { STAFF_PROFILE_SHIFT_TEAM_MULTI_ROLE } from '../../engine/core-modules/upgrade/upgrade-commands/0-7/staff-profile-shift-team-multi-role';
import { STAFF_PROFILE_WORKSPACE_REQUIRED_VALIDATE } from '../../engine/core-modules/upgrade/upgrade-commands/0-7/staff-profile-workspace-required-validate';
import { ATTENDANCE_BREAKS_RECEIPTS } from '../../engine/core-modules/upgrade/upgrade-commands/0-8/attendance-breaks-receipts';
import { STAFF_WRITE_GUARD } from '../../engine/core-modules/upgrade/upgrade-commands/0-8/staff-write-guard';
import { VENUE_MANAGER_STAFF_WORKER_SCAN } from '../../engine/core-modules/upgrade/upgrade-commands/0-8/venue-manager-staff-worker-scan';
import {
  WORKSPACE_SCAN_INDEXES,
  WORKSPACE_SCAN_INDEXES_COMMAND,
  WORKSPACE_SCAN_INDEXES_STATE_SQL,
  workspaceIndexDefinition,
  workspaceScanIndexesSql,
} from '../../engine/core-modules/upgrade/upgrade-commands/0-8/workspace-scan-indexes';
import { WORKSPACE_UPGRADE_COMMANDS } from '../../engine/core-modules/upgrade/upgrade-commands/registry';
import { upgradeSessionOf, UpgradeSession } from '../../engine/core-modules/upgrade/upgrade-migration.service';
import { OUTSIDE_TRANSACTION_SQL, WorkspaceCommandRunner, WorkspaceRunOptions } from '../../engine/core-modules/upgrade/workspace-command-runner';
import { codeWorkspaceStructureLevel, declaredFingerprint } from '../../engine/core-modules/upgrade/workspace-structure-level';
import { takeAttendanceLevelsDownTo } from './helpers/attendance-levels-down';
import { dropWorkspaceSchema, provisionServerPath, provisionTypeScript, registryOf, SeededWorkspace, seedWorkspace } from './helpers/workspace-fixtures';

/**
 * Backend speed sweep SW-4 / SW-5 / SW-6 (owner-approved with corrections, 2026-12-18; throwaway databases only):
 * `0.8.0_WorkspaceScanIndexes_1786724360000` (structure level 31) and WorkspaceScanIndexes1786724360000.
 * Proves: the level-31 fingerprint (`[l31-fp]` prints the measured value); the runner builds the three indexes on an existing
 * level-30 workspace with CREATE INDEX CONCURRENTLY outside any transaction, as crewflow (the table owner, never the runtime
 * login), VALID and exactly as declared, then moves it to level 31 (declared v2, verify clean, 117 indexes), idempotently; an
 * INVALID leftover of a failed build is rebuilt (re-runnable); a session inside a transaction and an index of that name with
 * another definition are refused (nothing built, nothing dropped, the workspace blocked until a clean run); the runtime login
 * cannot build an index on a workspace table; both provisioners build the same level-31 schema; the drift check reports a
 * missing or INVALID index; the migration's predecessor and down() guards.
 */
jest.setTimeout(900_000);

const RUN = integrationTestDatabaseReady();
const describeIfDb = RUN ? describe : describe.skip;
const SFX = Math.random().toString(36).replace(/[^a-z]/g, '').slice(0, 6) || 'x';
const LOCK = MIGRATION_LOCK_KEY.toString();
const STEP = `0.7.0_${WORKSPACE_SCAN_INDEXES_COMMAND.name}_${WORKSPACE_SCAN_INDEXES_COMMAND.timestamp}`;
const L30_STEP = `0.7.0_${VENUE_MANAGER_STAFF_WORKER_SCAN.name}_${VENUE_MANAGER_STAFF_WORKER_SCAN.timestamp}`;
const L22 = { '0-6': [...(WORKSPACE_UPGRADE_COMMANDS['0-6'] ?? [])] };
// As ws-venue-manager-staff-worker-scan.integration.spec.ts, the 0.8.0 structural commands run under the 0.7.0 bucket of this
// test registry, so one runner pass (code version 0.7.0) moves a level-30 workspace to 31.
const L30_07 = [
  STAFF_PROFILE_WORKSPACE_REQUIRED_VALIDATE,
  STAFF_PROFILE_SHIFT_TEAM_MULTI_ROLE,
  ATTENDANCE_STAFF_SCOPE,
  ATTENDANCE_CORRECTION_INSERT_ONLY,
  PAYROLL_RUN_TRANSITION_GUARD,
  ATTENDANCE_BREAKS_RECEIPTS,
  STAFF_WRITE_GUARD,
  VENUE_MANAGER_STAFF_WORKER_SCAN,
];
const L30 = { ...L22, '0-7': L30_07 };
const L31 = { ...L22, '0-7': [...L30_07, WORKSPACE_SCAN_INDEXES_COMMAND] };

interface Recorded {
  sql: string;
  inTransaction: boolean;
}

describeIfDb('SW-4/5/6: the workspace scan indexes, structure level 31 (integration, throwaway database)', () => {
  const { adminUrl, appUrl } = RUN ? integrationTestDatabase() : ({} as never);
  let admin: Client;
  let app: Client;
  let crewflow: Client;
  const created: SeededWorkspace[] = [];
  let seq = 0;

  const make = async (n: string, how: 'level30' | 'level31' | 'sql'): Promise<SeededWorkspace> => {
    seq += 1;
    const ws = await seedWorkspace(admin, `wsl31-${n}-${SFX}-${seq}`);
    created.push(ws);
    if (how === 'level30') {
      expect(await provisionTypeScript(adminUrl, ws, { workspaceRegistry: L30 })).toBe('READY');
      // Its cursor: the level-30 step completed, so the level-31 step is the only pending one (as on a real 0.8.0 upgrade).
      await admin.query(
        `INSERT INTO core.upgrade_migration (name, status, attempt, executed_by_version, is_initial, workspace_id) VALUES ($1, 'completed', 1, '0.7.0', true, $2)`,
        [L30_STEP, ws.id],
      );
    }
    if (how === 'level31') expect(await provisionTypeScript(adminUrl, ws, { workspaceRegistry: L31 })).toBe('READY');
    if (how === 'sql') expect(await provisionServerPath(appUrl, ws)).toBe('READY');
    return ws;
  };
  const v2 = async (ws: SeededWorkspace) => (await admin.query('SELECT core.workspace_schema_fingerprint_v2($1) AS f', [ws.id])).rows[0].f as string;
  const verify = async (ws: SeededWorkspace) => (await admin.query('SELECT core.verify_workspace_schema_v1($1) AS p', [ws.id])).rows[0].p as string | null;
  const indexes = async (ws: SeededWorkspace) => {
    await admin.query('BEGIN');
    try {
      await admin.query(`SELECT set_config('search_path', 'pg_catalog, pg_temp', true)`);
      return (await admin.query(WORKSPACE_SCAN_INDEXES_STATE_SQL, [ws.schema])).rows as Array<{ name: string; present: boolean; valid: boolean; ready: boolean; def: string; owner: string }>;
    } finally {
      await admin.query('ROLLBACK');
    }
  };
  const expectedIndexes = (ws: SeededWorkspace) =>
    WORKSPACE_SCAN_INDEXES.map((i) => ({ name: i.name, present: true, valid: true, ready: true, def: `CREATE INDEX ${i.name} ${workspaceIndexDefinition(i, ws.schema)}`, owner: 'crewflow' }));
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

  /**
   * The runner on the RUNTIME login (crewflow_owner, which may SET ROLE crewflow), holding the migration lock, with every
   * statement recorded together with whether a transaction block was open when it was sent. `insideTransaction` makes the
   * outside-transaction probe run inside a real transaction block (so PostgreSQL itself answers "inside").
   */
  const runner = (o: Partial<WorkspaceRunOptions> & Pick<WorkspaceRunOptions, 'workspaceIds'>, opts: { insideTransaction?: boolean } = {}) => {
    const recorded: Recorded[] = [];
    const logs: string[] = [];
    let depth = false;
    const base = upgradeSessionOf(app);
    const session: UpgradeSession = {
      upgradeSession: true,
      query: async (sql, params) => {
        if (opts.insideTransaction && sql === OUTSIDE_TRANSACTION_SQL) {
          await app.query('BEGIN');
          try {
            return await base.query(sql, params);
          } finally {
            await app.query('ROLLBACK');
          }
        }
        recorded.push({ sql, inTransaction: depth });
        if (/^BEGIN\b/i.test(sql)) depth = true;
        if (/^(COMMIT|ROLLBACK)\b/i.test(sql)) depth = false;
        return base.query(sql, params);
      },
    };
    const run = new WorkspaceCommandRunner({ codeVersion: '0.7.0', versions: ['0.4.0', '0.5.0', '0.6.0'], force: false, adopt: false, log: (l) => logs.push(l), workspaceRegistry: L31, ...o }).run(session);
    return { run, recorded, logs };
  };
  const runnerOf = (c: Client) => ({ isTransactionActive: true, query: async (sql: string, params?: unknown[]) => (await c.query(sql, params as unknown[])).rows }) as never;

  beforeAll(async () => {
    admin = new Client({ connectionString: adminUrl });
    app = new Client({ connectionString: appUrl });
    crewflow = new Client({ connectionString: adminUrl });
    await admin.connect();
    await app.connect();
    await crewflow.connect();
    await crewflow.query('SET ROLE crewflow');
    await selectWorkspaceFingerprintsForServer(async (sql) => (await admin.query(sql)).rows);
    await app.query('SELECT pg_advisory_lock($1::bigint)', [LOCK]);
  });

  afterAll(async () => {
    await app?.query('SELECT pg_advisory_unlock($1::bigint)', [LOCK]).catch(() => undefined);
    for (const ws of created) {
      await admin.query('DELETE FROM core.upgrade_migration WHERE workspace_id = $1', [ws.id]).catch(() => undefined);
      await dropWorkspaceSchema(admin, ws.schema).catch(() => undefined);
      await admin.query(`UPDATE core.workspace_schema_registry SET status = 'FAILED', module_version = LEAST(module_version, 20) WHERE workspace_id = $1`, [ws.id]).catch(() => undefined);
    }
    await crewflow?.end();
    await app?.end();
    await admin?.end();
  });

  it('the command is level 31 of this code: additive (no drop), the three indexes built concurrently, a v2 fingerprint declared, its own provision literal', async () => {
    expect(codeWorkspaceStructureLevel()).toBeGreaterThanOrEqual(31);
    expect(WORKSPACE_SCAN_INDEXES_COMMAND.structure).toMatchObject({ level: 31, provisionFunctionLiteral: 'db:provision_workspace@WorkspaceScanIndexes1786724360000' });
    expect(WORKSPACE_SCAN_INDEXES_COMMAND.structure?.mayDrop).toBeUndefined();
    expect(WORKSPACE_SCAN_INDEXES_COMMAND.concurrentIndexes!.map((i) => i.name)).toEqual(['shift_live_ends_idx', 'job_offer_owner_active_idx', 'shift_cancelled_idx']);
    expect(declaredFingerprint(31, workspaceFingerprintMajor())).toMatch(/^[0-9a-f]{64}$/);
    // No now() (or any volatile function) in an index: the windows live in the queries (owner correction 2026-12-18).
    for (const i of WORKSPACE_SCAN_INDEXES) expect(i.definition).not.toMatch(/now\(|current_|clock_|statement_timestamp|interval/i);
  });

  it('measures the level-31 v2 fingerprint of this major (the command SQL on a level-30 workspace, as crewflow, twice)', async () => {
    const m = await make('measure', 'level30');
    const before = await v2(m);
    expect(await counts(m)).toEqual(LEVEL_30_COUNTS);
    const c = new Client({ connectionString: adminUrl });
    await c.connect();
    try {
      for (let i = 0; i < 2; i += 1) {
        await c.query('BEGIN');
        await c.query('SET LOCAL ROLE crewflow');
        await c.query(`SELECT pg_catalog.set_config('search_path', 'pg_catalog, pg_temp', true)`);
        await c.query(workspaceScanIndexesSql(m.schema));
        await c.query('COMMIT');
      }
    } finally {
      await c.end();
    }
    const measured = await v2(m);
    // eslint-disable-next-line no-console
    console.log(`[l31-fp] postgres=${workspaceFingerprintMajor()} level30-v2=${before} level31-v2=${measured} declared=${declaredFingerprint(31, workspaceFingerprintMajor())}`);
    expect(before).toBe(declaredFingerprint(30, workspaceFingerprintMajor()));
    expect(await counts(m)).toEqual(LEVEL_31_COUNTS);
    expect(await indexes(m)).toEqual(expectedIndexes(m));
    expect(measured).toBe(declaredFingerprint(31, workspaceFingerprintMajor()));
  });

  it('existing workspaces: the runner builds the indexes CONCURRENTLY outside any transaction, as crewflow, then moves them to level 31, idempotently; new workspaces (both provisioners) match', async () => {
    const [a, b] = [await make('ex-a', 'level30'), await make('ex-b', 'level30')];
    expect((await registryOf(admin, a.id)).module_version).toBe(30);
    const first = runner({ workspaceIds: [a.id, b.id] });
    const out = await first.run;
    expect(out.failures).toEqual([]);
    for (const w of [a, b]) {
      expect(out.outcomes.find((o) => o.workspaceId === w.id)!.completed).toContain(STEP);
      expect(await registryOf(admin, w.id)).toMatchObject({ status: 'READY', module_version: 31, migration_error: null });
      expect(await v2(w)).toBe(declaredFingerprint(31, workspaceFingerprintMajor()));
      expect(await indexes(w)).toEqual(expectedIndexes(w));
      expect(await counts(w)).toEqual(LEVEL_31_COUNTS);
      expect(await verify(w)).toBeNull();
      for (const i of WORKSPACE_SCAN_INDEXES) {
        const builds = first.recorded.filter((r) => r.sql === `CREATE INDEX CONCURRENTLY IF NOT EXISTS ${i.name} ${workspaceIndexDefinition(i, w.schema)}`);
        expect(builds).toEqual([{ sql: builds[0]!.sql, inTransaction: false }]);
        expect(first.logs).toContain(`workspace ${w.id}: ${STEP}: built ${i.name} CONCURRENTLY`);
      }
    }
    // Never a plain CREATE INDEX on an existing workspace from the runner, and nothing CONCURRENTLY inside a transaction.
    expect(first.recorded.filter((r) => /CONCURRENTLY/.test(r.sql) && r.inTransaction)).toEqual([]);
    const second = runner({ workspaceIds: [a.id, b.id] });
    expect((await second.run).outcomes.map((o) => o.status)).toEqual(['up-to-date', 'up-to-date']);
    expect(second.recorded.filter((r) => /CONCURRENTLY/.test(r.sql))).toEqual([]);
    const nwTs = await make('nw-ts', 'level31');
    const nwSql = await make('nw-sql', 'sql');
    expect((await registryOf(admin, nwSql.id)).module_version).toBe(codeWorkspaceStructureLevel());
    for (const w of codeWorkspaceStructureLevel() === 31 ? [nwTs, nwSql] : [nwTs]) {
      expect((await registryOf(admin, w.id)).module_version).toBe(31);
      expect(await v2(w)).toBe(await v2(a));
      expect(await indexes(w)).toEqual(expectedIndexes(w));
      expect(await verify(w)).toBeNull();
    }
  });

  it('re-runnable: an INVALID leftover of a failed concurrent build is dropped CONCURRENTLY and built again', async () => {
    const w = await make('invalid', 'level30');
    // A failed CREATE INDEX CONCURRENTLY leaves an INVALID index of that name behind (modelled with the catalog flag, as superuser
    // on this throwaway database).
    await crewflow.query(`CREATE INDEX shift_cancelled_idx ON ${w.schema}.shift (id) WHERE (status = 'cancelled'::text)`);
    await admin.query(`UPDATE pg_index SET indisvalid = false WHERE indexrelid = '${w.schema}.shift_cancelled_idx'::regclass`);
    expect((await indexes(w)).find((r) => r.name === 'shift_cancelled_idx')).toMatchObject({ present: true, valid: false });
    const r = runner({ workspaceIds: [w.id] });
    expect((await r.run).failures).toEqual([]);
    expect(r.recorded.some((x) => x.sql === `DROP INDEX CONCURRENTLY IF EXISTS ${w.schema}.shift_cancelled_idx` && !x.inTransaction)).toBe(true);
    expect(r.logs).toContain(`workspace ${w.id}: ${STEP}: dropped the INVALID leftover shift_cancelled_idx of a failed build`);
    expect(await indexes(w)).toEqual(expectedIndexes(w));
    expect(await registryOf(admin, w.id)).toMatchObject({ module_version: 31, migration_error: null });
  });

  it('refuses inside a transaction: nothing built, the step failed and the workspace blocked; a clean run then finishes it', async () => {
    const w = await make('in-tx', 'level30');
    const refused = runner({ workspaceIds: [w.id] }, { insideTransaction: true });
    const out = await refused.run;
    expect(out.failures.map((f) => [f.workspaceId, f.step, f.errorClass])).toEqual([[w.id, STEP, 'CONCURRENT_INDEX_IN_TRANSACTION']]);
    expect(refused.recorded.filter((x) => /CONCURRENTLY/.test(x.sql))).toEqual([]);
    expect((await indexes(w)).every((i) => !i.present)).toBe(true);
    expect(await registryOf(admin, w.id)).toMatchObject({ module_version: 30, migration_error: expect.stringMatching(/^upgrade-blocked: /) });
    expect((await runner({ workspaceIds: [w.id] }).run).failures).toEqual([]);
    expect(await registryOf(admin, w.id)).toMatchObject({ module_version: 31, migration_error: null });
    expect(await indexes(w)).toEqual(expectedIndexes(w));
  });

  it('refuses an index of that name with another definition (nothing dropped, nothing else built, blocked)', async () => {
    const w = await make('other-def', 'level30');
    await crewflow.query(`CREATE INDEX shift_cancelled_idx ON ${w.schema}.shift (starts_at)`);
    const r = runner({ workspaceIds: [w.id] });
    const out = await r.run;
    expect(out.failures.map((f) => [f.step, f.errorClass])).toEqual([[STEP, 'CONCURRENT_INDEX_DEFINITION']]);
    expect(r.recorded.filter((x) => /DROP INDEX/.test(x.sql))).toEqual([]);
    const state = await indexes(w);
    expect(state.find((i) => i.name === 'shift_cancelled_idx')!.def).toBe(`CREATE INDEX shift_cancelled_idx ON ${w.schema}.shift USING btree (starts_at)`);
    expect(await registryOf(admin, w.id)).toMatchObject({ module_version: 30, migration_error: expect.stringMatching(/^upgrade-blocked: /) });
  });

  it('owner: the runner session is the runtime login, yet every index belongs to crewflow (the table owner), never crewflow_owner', async () => {
    const w = await make('owner', 'level30');
    const { rows } = await app.query(`SELECT current_user AS who, r.rolsuper AS su, r.rolbypassrls AS bypass FROM pg_roles r WHERE r.rolname = current_user`);
    expect(rows[0]).toEqual({ who: 'crewflow_owner', su: false, bypass: false });
    expect((await runner({ workspaceIds: [w.id] }).run).failures).toEqual([]);
    expect((await indexes(w)).map((i) => i.owner)).toEqual(['crewflow', 'crewflow', 'crewflow']);
    // The session is back to its own role, search_path and lock_timeout afterwards (assertSessionClean also checks).
    const after = await app.query(`SELECT current_setting('role') AS role, current_user AS who, current_setting('lock_timeout') AS lt`);
    expect(after.rows[0]).toEqual({ role: 'none', who: 'crewflow_owner', lt: expect.not.stringMatching(/^(60s|1min)$/) });
  });

  it('verify: a level-31 schema missing an index, or a level-30 schema carrying them, fails the index count (rolled back)', async () => {
    expect(VERIFY_WORKSPACE_SCHEMA_V1_LEVEL_31_SQL).toContain(`ARRAY[${LEVEL_31_COUNTS.indexes}]`);
    const w = await make('verify', 'level31');
    expect(await verify(w)).toBeNull();
    await admin.query('BEGIN');
    try {
      await admin.query(`DROP INDEX ${w.schema}.job_offer_owner_active_idx`);
      expect(await verify(w)).toBe('index count');
    } finally {
      await admin.query('ROLLBACK');
    }
    await admin.query('BEGIN');
    try {
      await admin.query(`UPDATE core.workspace_schema_registry SET module_version = 30 WHERE workspace_id = $1`, [w.id]);
      expect(await verify(w)).toBe('index count');
    } finally {
      await admin.query('ROLLBACK');
    }
  });

  it('drift check: every level-31 workspace has every index, VALID; an INVALID one (which no fingerprint sees) or a missing one is reported DRIFTED', async () => {
    const w = await make('drift', 'level31');
    const mine = async () => (await checkWorkspaceSchemaDrift(crewflow)).findings.filter((f) => f.workspaceId === w.id);
    expect(await mine()).toEqual([]);
    await admin.query(`UPDATE pg_index SET indisvalid = false WHERE indexrelid = '${w.schema}.shift_live_ends_idx'::regclass`);
    try {
      expect(await mine()).toEqual([{ workspaceId: w.id, status: 'DRIFTED', moduleVersion: 31, detail: 'index shift_live_ends_idx INVALID (a failed concurrent build)' }]);
    } finally {
      await admin.query(`UPDATE pg_index SET indisvalid = true WHERE indexrelid = '${w.schema}.shift_live_ends_idx'::regclass`);
    }
    // A missing index also changes the recorded fingerprint and the index count: the recorder itself reports it.
    await crewflow.query(`DROP INDEX ${w.schema}.shift_cancelled_idx`);
    const found = await mine();
    expect(found).toHaveLength(1);
    expect(found[0]).toMatchObject({ workspaceId: w.id, status: 'DRIFTED' });
  });

  it('up() refuses a provision body that is not the level-30 predecessor; down() refuses while a level-31 workspace exists', async () => {
    await admin.query('BEGIN');
    try {
      await expect(new WorkspaceScanIndexes1786724360000().up(runnerOf(admin))).rejects.toThrow(/is not the expected predecessor body/);
    } finally {
      await admin.query('ROLLBACK');
    }
    await make('down', 'level31');
    expect((await admin.query(LEVEL_31_WORKSPACES_SQL)).rows[0].n).toBeGreaterThan(0);
    await admin.query('BEGIN');
    try {
      await expect(new WorkspaceScanIndexes1786724360000().down(runnerOf(admin))).rejects.toThrow(/down\(\) refused: \d+ workspace schema\(s\) are at structure level 31/);
    } finally {
      await admin.query('ROLLBACK');
    }
  });

  it('down() with no level-31 workspace left (rolled back) restores the level-30 provision and verify bodies; up() restores level 31', async () => {
    const prosrc = async (fn: string) => (await admin.query(`SELECT prosrc FROM pg_proc WHERE oid = $1::regprocedure`, [fn])).rows[0].prosrc as string;
    const [provBefore, verifyBefore] = [await prosrc('core.provision_workspace(uuid)'), await prosrc('core.verify_workspace_schema_v1(uuid)')];
    await admin.query('BEGIN');
    try {
      await takeAttendanceLevelsDownTo(admin, 30);
      expect((await admin.query(LEVEL_31_WORKSPACES_SQL)).rows[0].n).toBe(0);
      expect((await prosrc('core.provision_workspace(uuid)')).includes(VENUE_MANAGER_STAFF_WORKER_SCAN.structure!.provisionFunctionLiteral!)).toBe(true);
      expect(await prosrc('core.provision_workspace(uuid)')).not.toContain('shift_live_ends_idx');
      expect(await prosrc('core.verify_workspace_schema_v1(uuid)')).toContain("IF v_idx <> 114 THEN RETURN 'index count'; END IF;");
      await new WorkspaceScanIndexes1786724360000().up(runnerOf(admin));
      expect((await prosrc('core.provision_workspace(uuid)')).includes(WORKSPACE_SCAN_INDEXES_COMMAND.structure!.provisionFunctionLiteral!)).toBe(true);
    } finally {
      await admin.query('ROLLBACK');
    }
    expect(await prosrc('core.provision_workspace(uuid)')).toBe(provBefore);
    expect(await prosrc('core.verify_workspace_schema_v1(uuid)')).toBe(verifyBefore);
  });
});
