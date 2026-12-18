import 'reflect-metadata';
import { Client } from 'pg';

import { VenueManagerStaffWorkerScan1786724000000 } from '../../database/typeorm/core/migrations/1786724000000-VenueManagerStaffWorkerScan';
import { WorkspaceVenueManagerStaffWorkerScan1786724010000 } from '../../database/typeorm/core/migrations/1786724010000-WorkspaceVenueManagerStaffWorkerScan';
import { integrationTestDatabase, integrationTestDatabaseReady } from '../../database/typeorm/core/integration-test-database-gate';
import { MIGRATION_LOCK_KEY } from '../../database/typeorm/scripts/migrate/migration-lock';
import { LEVEL_28_COUNTS, VERIFY_WORKSPACE_SCHEMA_V1_LEVEL_28_SQL } from '../../database/typeorm/workspace-schema/structure-level-28';
import { LEVEL_30_COUNTS, LEVEL_30_WORKSPACES_SQL, VERIFY_WORKSPACE_SCHEMA_V1_LEVEL_30_SQL } from '../../database/typeorm/workspace-schema/structure-level-30';
import { selectWorkspaceFingerprintsForServer, workspaceFingerprintMajor } from '../../database/typeorm/workspace-schema/v1/expected-fingerprints';
import { WORKSPACE_CORE_FK_REMOVAL } from '../../engine/core-modules/upgrade/upgrade-commands/0-6/workspace-core-fk-removal';
import { ATTENDANCE_CORRECTION_INSERT_ONLY } from '../../engine/core-modules/upgrade/upgrade-commands/0-7/attendance-correction-insert-only';
import { ATTENDANCE_STAFF_SCOPE } from '../../engine/core-modules/upgrade/upgrade-commands/0-7/attendance-staff-scope';
import { PAYROLL_RUN_TRANSITION_GUARD } from '../../engine/core-modules/upgrade/upgrade-commands/0-7/payroll-run-transition-guard';
import { STAFF_PROFILE_SHIFT_TEAM_MULTI_ROLE } from '../../engine/core-modules/upgrade/upgrade-commands/0-7/staff-profile-shift-team-multi-role';
import { STAFF_PROFILE_WORKSPACE_REQUIRED_VALIDATE } from '../../engine/core-modules/upgrade/upgrade-commands/0-7/staff-profile-workspace-required-validate';
import { ATTENDANCE_BREAKS_RECEIPTS } from '../../engine/core-modules/upgrade/upgrade-commands/0-8/attendance-breaks-receipts';
import { STAFF_WRITE_GUARD } from '../../engine/core-modules/upgrade/upgrade-commands/0-8/staff-write-guard';
import {
  VENUE_MANAGER_STAFF_WORKER_SCAN,
  VENUE_MANAGER_STAFF_WORKER_SCAN_USING,
  workspaceVenueManagerStaffWorkerScanSql,
} from '../../engine/core-modules/upgrade/upgrade-commands/0-8/venue-manager-staff-worker-scan';
import { WORKSPACE_UPGRADE_COMMANDS } from '../../engine/core-modules/upgrade/upgrade-commands/registry';
import { upgradeSessionOf, UpgradeSession } from '../../engine/core-modules/upgrade/upgrade-migration.service';
import { WorkspaceCommandRunner, WorkspaceRunOptions } from '../../engine/core-modules/upgrade/workspace-command-runner';
import { codeWorkspaceStructureLevel, declaredFingerprint } from '../../engine/core-modules/upgrade/workspace-structure-level';
import { takeAttendanceLevelsDownTo } from './helpers/attendance-levels-down';
import { dropWorkspaceSchema, provisionServerPath, provisionTypeScript, registryOf, SeededWorkspace, seedWorkspace } from './helpers/workspace-fixtures';
import { workspaceScanIndexesDownSql } from '../../engine/core-modules/upgrade/upgrade-commands/0-8/workspace-scan-indexes';

/**
 * #334 review L4 (owner-approved policy SQL, §72; throwaway databases only): VenueManagerStaffWorkerScan1786724000000 (core),
 * `0.8.0_VenueManagerStaffWorkerScan_1786724010000` (structure level 30) and WorkspaceVenueManagerStaffWorkerScan1786724010000.
 * Proves: the level-30 fingerprint (`[l30-fp]` prints the measured value); the runner upgrade from level 29 (idempotent) and both
 * provisioners build the same level-30 schema (48 policies, verify clean); the policy as the RUNTIME login on core and on a
 * workspace copy: the Worker bound to (organisation, workspace) reads that workspace's team-pool rows and nothing else, a
 * session without rab.actor_type = 'worker' reads none, no tenant context reads none, the Worker writes nothing; the
 * migrations' core-state, predecessor and down() guards.
 */
jest.setTimeout(900_000);

const RUN = integrationTestDatabaseReady();
const describeIfDb = RUN ? describe : describe.skip;
const SFX = Math.random().toString(36).replace(/[^a-z]/g, '').slice(0, 6) || 'x';
const LOCK = MIGRATION_LOCK_KEY.toString();
const STEP = `0.7.0_${VENUE_MANAGER_STAFF_WORKER_SCAN.name}_${VENUE_MANAGER_STAFF_WORKER_SCAN.timestamp}`;
const L22_STEP = `0.6.0_${WORKSPACE_CORE_FK_REMOVAL.name}_${WORKSPACE_CORE_FK_REMOVAL.timestamp}`;
const L22 = { '0-6': [...(WORKSPACE_UPGRADE_COMMANDS['0-6'] ?? [])] };
// As ws-staff-write-guard.integration.spec.ts: a seeded level-29 workspace records 0.6.0's steps as completed, and the 0.8.0
// structural commands run under the 0.7.0 bucket of this test registry so one runner pass (code version 0.7.0) moves it to 30.
const SYNC_06 = L22['0-6'].find((c) => c.name === 'SyncStandardObjects');
const SYNC_06_STEP = SYNC_06 ? `0.6.0_${SYNC_06.name}_${SYNC_06.timestamp}` : null;
const L29 = {
  ...L22,
  '0-7': [
    STAFF_PROFILE_WORKSPACE_REQUIRED_VALIDATE,
    STAFF_PROFILE_SHIFT_TEAM_MULTI_ROLE,
    ATTENDANCE_STAFF_SCOPE,
    ATTENDANCE_CORRECTION_INSERT_ONLY,
    PAYROLL_RUN_TRANSITION_GUARD,
    ATTENDANCE_BREAKS_RECEIPTS,
    STAFF_WRITE_GUARD,
  ],
};
const L30 = { ...L22, '0-7': [...L29['0-7'], VENUE_MANAGER_STAFF_WORKER_SCAN] };

describeIfDb('#334 L4: the worker-only venue_manager_staff read, core + structure level 30 (integration, throwaway database)', () => {
  const { adminUrl, appUrl } = RUN ? integrationTestDatabase() : ({} as never);
  let admin: Client;
  let app: Client;
  let session: UpgradeSession;
  const created: SeededWorkspace[] = [];
  let seq = 0;

  const make = async (n: string, how: 'level29' | 'level30' | 'sql'): Promise<SeededWorkspace> => {
    seq += 1;
    const ws = await seedWorkspace(admin, `wsl30-${n}-${SFX}-${seq}`);
    created.push(ws);
    if (how === 'level29') {
      expect(await provisionTypeScript(adminUrl, ws, { workspaceRegistry: L29 })).toBe('READY');
      for (const step of [L22_STEP, SYNC_06_STEP].filter((s): s is string => s !== null)) {
        await admin.query(
          `INSERT INTO core.upgrade_migration (name, status, attempt, executed_by_version, is_initial, workspace_id) VALUES ($1, 'completed', 1, '0.6.0', true, $2)`,
          [step, ws.id],
        );
      }
    }
    if (how === 'level30') expect(await provisionTypeScript(adminUrl, ws, { workspaceRegistry: L30 })).toBe('READY');
    if (how === 'sql') expect(await provisionServerPath(appUrl, ws)).toBe('READY');
    return ws;
  };
  const v2 = async (ws: SeededWorkspace) => (await admin.query('SELECT core.workspace_schema_fingerprint_v2($1) AS f', [ws.id])).rows[0].f as string;
  const runner = (o: Partial<WorkspaceRunOptions> & Pick<WorkspaceRunOptions, 'workspaceIds'>) =>
    new WorkspaceCommandRunner({ codeVersion: '0.7.0', versions: ['0.4.0', '0.5.0', '0.6.0'], force: false, adopt: false, log: () => undefined, workspaceRegistry: L30, ...o }).run(session);
  const runnerOf = (c: Client) => ({ isTransactionActive: true, query: async (sql: string, params?: unknown[]) => (await c.query(sql, params as unknown[])).rows }) as never;
  const policyOf = async (schema: string) =>
    (
      await admin.query(
        `SELECT p.polpermissive AS permissive, p.polcmd::text AS cmd, p.polroles = ARRAY[0]::oid[] AS to_public, p.polwithcheck IS NULL AS no_check,
                regexp_replace(pg_get_expr(p.polqual, p.polrelid), '\\s+', ' ', 'g') AS using_expr
           FROM pg_policy p WHERE p.polrelid = ($1 || '.venue_manager_staff')::regclass AND p.polname = 'venue_manager_staff_worker_scan'`,
        [schema],
      )
    ).rows;
  const EXPECTED_POLICY = [{ permissive: true, cmd: 'r', to_public: true, no_check: true, using_expr: VENUE_MANAGER_STAFF_WORKER_SCAN_USING }];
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
      await admin.query('DELETE FROM core.venue_manager_staff WHERE organisation_id = $1', [ws.org]).catch(() => undefined);
      await dropWorkspaceSchema(admin, ws.schema).catch(() => undefined);
      await admin.query('DELETE FROM core.staff_profile WHERE organisation_id = $1', [ws.org]).catch(() => undefined);
      await admin.query('DELETE FROM core.manager_profile WHERE organisation_id = $1', [ws.org]).catch(() => undefined);
      await admin.query(`UPDATE core.workspace_schema_registry SET status = 'FAILED', module_version = LEAST(module_version, 20) WHERE workspace_id = $1`, [ws.id]).catch(() => undefined);
    }
    await app?.end();
    await admin?.end();
  });

  it('the command is level 30 of this code: additive (no drop), a v2 fingerprint declared, its own provision literal; the core copy carries the approved policy', async () => {
    expect(codeWorkspaceStructureLevel()).toBeGreaterThanOrEqual(30);
    expect(VENUE_MANAGER_STAFF_WORKER_SCAN.structure).toMatchObject({ level: 30, provisionFunctionLiteral: 'db:provision_workspace@WorkspaceVenueManagerStaffWorkerScan1786724010000' });
    expect(VENUE_MANAGER_STAFF_WORKER_SCAN.structure?.mayDrop).toBeUndefined();
    expect(declaredFingerprint(30, workspaceFingerprintMajor())).toMatch(/^[0-9a-f]{64}$/);
    expect(await policyOf('core')).toEqual(EXPECTED_POLICY);
  });

  it('measures the level-30 v2 fingerprint of this major (the command SQL on a level-29 workspace, as crewflow, twice)', async () => {
    const m = await make('measure', 'level29');
    const before = await v2(m);
    expect(await counts(m)).toEqual(LEVEL_28_COUNTS);
    const c = new Client({ connectionString: adminUrl });
    await c.connect();
    try {
      for (let i = 0; i < 2; i += 1) {
        await c.query('BEGIN');
        await c.query('SET LOCAL ROLE crewflow');
        await c.query(`SELECT pg_catalog.set_config('search_path', 'pg_catalog, pg_temp', true)`);
        await c.query(workspaceVenueManagerStaffWorkerScanSql(m.schema));
        await c.query('COMMIT');
      }
    } finally {
      await c.end();
    }
    const measured = await v2(m);
    // eslint-disable-next-line no-console
    console.log(`[l30-fp] postgres=${workspaceFingerprintMajor()} level29-v2=${before} level30-v2=${measured} declared=${declaredFingerprint(30, workspaceFingerprintMajor())}`);
    expect(before).toBe(declaredFingerprint(29, workspaceFingerprintMajor()));
    expect(await counts(m)).toEqual(LEVEL_30_COUNTS);
    expect(await policyOf(m.schema)).toEqual(EXPECTED_POLICY);
    expect(measured).toBe(declaredFingerprint(30, workspaceFingerprintMajor()));
  });

  it('existing workspaces: the runner moves them to level 30 (declared v2, verify clean, 48 policies), idempotently; new workspaces (both provisioners) match', async () => {
    const [a, b] = [await make('ex-a', 'level29'), await make('ex-b', 'level29')];
    expect((await registryOf(admin, a.id)).module_version).toBe(29);
    const out = await runner({ workspaceIds: [a.id, b.id] });
    expect(out.failures).toEqual([]);
    for (const w of [a, b]) {
      expect(out.outcomes.find((o) => o.workspaceId === w.id)!.completed).toContain(STEP);
      expect(await registryOf(admin, w.id)).toMatchObject({ status: 'READY', module_version: 30, migration_error: null });
      expect(await v2(w)).toBe(declaredFingerprint(30, workspaceFingerprintMajor()));
      expect(await policyOf(w.schema)).toEqual(EXPECTED_POLICY);
      expect(await counts(w)).toEqual(LEVEL_30_COUNTS);
      expect((await admin.query('SELECT core.verify_workspace_schema_v1($1) AS p', [w.id])).rows[0].p).toBeNull();
    }
    expect((await runner({ workspaceIds: [a.id, b.id] })).outcomes.map((o) => o.status)).toEqual(['up-to-date', 'up-to-date']);
    const nwTs = await make('nw-ts', 'level30');
    const nwSql = await make('nw-sql', 'sql');
    expect((await registryOf(admin, nwSql.id)).module_version).toBe(codeWorkspaceStructureLevel());
    for (const w of codeWorkspaceStructureLevel() === 30 ? [nwTs, nwSql] : [nwTs]) {
      expect((await registryOf(admin, w.id)).module_version).toBe(30);
      expect(await v2(w)).toBe(await v2(a));
      expect(await policyOf(w.schema)).toEqual(EXPECTED_POLICY);
      expect((await admin.query('SELECT core.verify_workspace_schema_v1($1) AS p', [w.id])).rows[0].p).toBeNull();
    }
  });

  it('verify: a level-30 schema missing the policy, or a level-29 schema carrying it, fails the policy count (rolled back)', async () => {
    expect(VERIFY_WORKSPACE_SCHEMA_V1_LEVEL_30_SQL).not.toBe(VERIFY_WORKSPACE_SCHEMA_V1_LEVEL_28_SQL);
    const w = await make('verify', 'sql');
    const verify = async () => (await admin.query('SELECT core.verify_workspace_schema_v1($1) AS p', [w.id])).rows[0].p as string | null;
    expect(await verify()).toBeNull();
    await admin.query('BEGIN');
    try {
      await admin.query(`DROP POLICY venue_manager_staff_worker_scan ON ${w.schema}.venue_manager_staff`);
      expect(await verify()).toBe('policy count');
    } finally {
      await admin.query('ROLLBACK');
    }
    await admin.query('BEGIN');
    try {
      // Level 31 (SW-4/5/6) added three indexes; a level-29 row must also have the level-29 index count, so the policy
      // count is what this case isolates.
      if (codeWorkspaceStructureLevel() >= 31) await admin.query(workspaceScanIndexesDownSql(w.schema));
      await admin.query(`UPDATE core.workspace_schema_registry SET module_version = 29 WHERE workspace_id = $1`, [w.id]);
      expect(await verify()).toBe('policy count');
    } finally {
      await admin.query('ROLLBACK');
    }
  });

  /**
   * The team pool of one Venue Manager in `schema` ('core' or the workspace schema of `w`): one staff member in the pool, one
   * outside it. Seeded as the superuser.
   */
  const seedPool = async (w: SeededWorkspace, schema: string, tag: string) => {
    const q = schema === 'core' ? 'core' : `"${schema}"`;
    const one = async (sql: string, params: unknown[]) => (await admin.query(sql, params)).rows[0].id as string;
    const user = (k: string) =>
      one(`INSERT INTO core."user"(organisation_id, email, first_name, last_name, status) VALUES ($1, $2, 'Vms', $3, 'active') RETURNING id`, [w.org, `vms-${tag}-${k}@vms.invalid`, k]);
    const staff = (u: string, k: string) =>
      one(`INSERT INTO ${q}.staff_profile (organisation_id, workspace_id, user_id, staff_ref, created_by) VALUES ($1, $2, $3, $4, $5) RETURNING id`, [w.org, w.id, u, `VMS-${tag}-${k}`, w.owner]);
    const vm = await one(`INSERT INTO core.manager_profile (organisation_id, user_id, type, workspace_id) VALUES ($1, $2, 'venue', $3) RETURNING id`, [w.org, await user('vm'), w.id]);
    const inPool = await staff(await user('in'), 'in');
    await staff(await user('out'), 'out');
    await admin.query(`INSERT INTO ${q}.venue_manager_staff (organisation_id, workspace_id, manager_profile_id, staff_profile_id) VALUES ($1, $2, $3, $4)`, [w.org, w.id, vm, inPool]);
    return { vm, inPool };
  };

  type Bind = { org?: string; ws?: string; user?: string; actor?: string } | null;
  /** Runs `fn` as the RUNTIME login (crewflow_owner) with the given transaction-local context; always rolled back. */
  const asApp = async <T>(bind: Bind, fn: (c: Client) => Promise<T>): Promise<T> => {
    await app.query('BEGIN');
    try {
      if (bind) {
        await app.query(
          `SELECT set_config('rab.organisation_id', $1, true), set_config('rab.workspace_id', $2, true), set_config('rab.user_id', $3, true), set_config('rab.actor_type', $4, true)`,
          [bind.org ?? '', bind.ws ?? '', bind.user ?? '', bind.actor ?? ''],
        );
      }
      return await fn(app);
    } finally {
      await app.query('ROLLBACK');
    }
  };

  for (const copy of ['core', 'workspace'] as const) {
    describe(`the policy on the ${copy} copy, as the runtime login`, () => {
      let w: SeededWorkspace;
      let other: SeededWorkspace;
      let schema: string;
      let pool: { vm: string; inPool: string };
      let otherPool: { vm: string; inPool: string };
      const read = (c: Client) => c.query(`SELECT staff_profile_id, manager_profile_id, workspace_id FROM ${schema}.venue_manager_staff ORDER BY 1`).then((r) => r.rows);

      beforeAll(async () => {
        w = await make(`${copy}-a`, 'sql');
        other = await make(`${copy}-b`, 'sql');
        schema = copy === 'core' ? 'core' : w.schema;
        pool = await seedPool(w, schema, `${copy}-a-${SFX}`);
        otherPool = await seedPool(other, copy === 'core' ? 'core' : other.schema, `${copy}-b-${SFX}`);
      });

      it('the runtime login is crewflow_owner (no SUPERUSER / BYPASSRLS)', async () => {
        const { rows } = await app.query(`SELECT current_user AS who, r.rolsuper AS su, r.rolbypassrls AS bypass FROM pg_roles r WHERE r.rolname = current_user`);
        expect(rows[0]).toEqual({ who: 'crewflow_owner', su: false, bypass: false });
      });

      it('the Worker bound to (organisation, workspace) reads exactly that workspace team-pool row', async () => {
        expect(await asApp({ org: w.org, ws: w.id, actor: 'worker' }, read)).toEqual([{ staff_profile_id: pool.inPool, manager_profile_id: pool.vm, workspace_id: w.id }]);
      });

      it('never another workspace or organisation: the Worker bound to the other workspace never reads this one', async () => {
        const rows = await asApp({ org: other.org, ws: other.id, actor: 'worker' }, read);
        expect(rows.map((r) => r.staff_profile_id)).not.toContain(pool.inPool);
        if (copy === 'core') expect(rows).toEqual([{ staff_profile_id: otherPool.inPool, manager_profile_id: otherPool.vm, workspace_id: other.id }]);
        else expect(rows).toEqual([]); // the other workspace's rows live in its own schema; this schema's are refused
        expect(await asApp({ org: other.org, ws: w.id, actor: 'worker' }, read)).toEqual([]); // org mismatch
      });

      it('without rab.actor_type = worker the policy reads nothing (a human session with no user, another actor type)', async () => {
        expect(await asApp({ org: w.org, ws: w.id }, read)).toEqual([]);
        expect(await asApp({ org: w.org, ws: w.id, actor: 'user' }, read)).toEqual([]);
        expect(await asApp({ org: w.org, ws: w.id, actor: 'WORKER' }, read)).toEqual([]);
      });

      it('no tenant context bound reads zero rows (with and without the worker actor)', async () => {
        expect(await asApp(null, read)).toEqual([]);
        expect(await asApp({ actor: 'worker' }, read)).toEqual([]);
        expect(await asApp({ org: w.org, actor: 'worker' }, read)).toEqual([]); // no workspace bound
      });

      it('the Worker writes nothing through it (SELECT only): delete and update touch no row, insert is refused', async () => {
        const bound = { org: w.org, ws: w.id, actor: 'worker' };
        expect(await asApp(bound, async (c) => (await c.query(`DELETE FROM ${schema}.venue_manager_staff WHERE staff_profile_id = $1`, [pool.inPool])).rowCount)).toBe(0);
        expect(await asApp(bound, async (c) => (await c.query(`UPDATE ${schema}.venue_manager_staff SET is_favourite = true WHERE staff_profile_id = $1`, [pool.inPool])).rowCount)).toBe(0);
        await expect(
          asApp(bound, (c) =>
            c.query(`INSERT INTO ${schema}.venue_manager_staff (organisation_id, workspace_id, manager_profile_id, staff_profile_id) VALUES ($1, $2, $3, $4)`, [w.org, w.id, otherPool.vm, pool.inPool]),
          ),
        ).rejects.toMatchObject({ code: expect.stringMatching(/^(42501|23503)$/) });
        const left = await admin.query(`SELECT count(*)::int AS n, bool_or(is_favourite) AS fav FROM ${schema}.venue_manager_staff WHERE staff_profile_id = $1`, [pool.inPool]);
        expect(left.rows[0]).toEqual({ n: 1, fav: false });
      });
    });
  }

  it('up() refuses a provision body that is not the level-29 predecessor, and a core policy that is not in place; down() refuses while a level-30 workspace exists', async () => {
    await admin.query('BEGIN');
    try {
      await expect(new WorkspaceVenueManagerStaffWorkerScan1786724010000().up(runnerOf(admin))).rejects.toThrow(/is not the expected predecessor body/);
    } finally {
      await admin.query('ROLLBACK');
    }
    await admin.query('BEGIN');
    try {
      await admin.query('DROP POLICY venue_manager_staff_worker_scan ON core.venue_manager_staff');
      await expect(new WorkspaceVenueManagerStaffWorkerScan1786724010000().up(runnerOf(admin))).rejects.toThrow(/core.venue_manager_staff is not VenueManagerStaffWorkerScan1786724000000's state/);
    } finally {
      await admin.query('ROLLBACK');
    }
    await make('down', 'level30');
    await admin.query('BEGIN');
    try {
      await expect(new WorkspaceVenueManagerStaffWorkerScan1786724010000().down(runnerOf(admin))).rejects.toThrow(/down\(\) refused: \d+ workspace schema\(s\) are at structure level 30/);
    } finally {
      await admin.query('ROLLBACK');
    }
  });

  it('down() with no level-30 workspace left (rolled back) restores the level-29 provision body and the level-28 verify body; up() restores level 30', async () => {
    const prosrc = async (fn: string) => (await admin.query(`SELECT prosrc FROM pg_proc WHERE oid = $1::regprocedure`, [fn])).rows[0].prosrc as string;
    const [provBefore, verifyBefore] = [await prosrc('core.provision_workspace(uuid)'), await prosrc('core.verify_workspace_schema_v1(uuid)')];
    await admin.query('BEGIN');
    try {
      await takeAttendanceLevelsDownTo(admin, 29);
      expect((await admin.query(LEVEL_30_WORKSPACES_SQL)).rows[0].n).toBe(0);
      expect((await prosrc('core.provision_workspace(uuid)')).includes(STAFF_WRITE_GUARD.structure!.provisionFunctionLiteral!)).toBe(true);
      expect(await prosrc('core.provision_workspace(uuid)')).not.toContain('venue_manager_staff_worker_scan');
      expect(await prosrc('core.verify_workspace_schema_v1(uuid)')).toContain("IF v_pol <> 47 THEN RETURN 'policy count'; END IF;");
      await new WorkspaceVenueManagerStaffWorkerScan1786724010000().up(runnerOf(admin));
      expect((await prosrc('core.provision_workspace(uuid)')).includes(VENUE_MANAGER_STAFF_WORKER_SCAN.structure!.provisionFunctionLiteral!)).toBe(true);
    } finally {
      await admin.query('ROLLBACK');
    }
    expect(await prosrc('core.provision_workspace(uuid)')).toBe(provBefore);
    expect(await prosrc('core.verify_workspace_schema_v1(uuid)')).toBe(verifyBefore);
  });

  it('the core migration: down() drops exactly the policy, up() puts the approved one back (idempotently; rolled back)', async () => {
    await admin.query('BEGIN');
    try {
      await new VenueManagerStaffWorkerScan1786724000000().down(runnerOf(admin));
      expect(await policyOf('core')).toEqual([]);
      await new VenueManagerStaffWorkerScan1786724000000().up(runnerOf(admin));
      await new VenueManagerStaffWorkerScan1786724000000().up(runnerOf(admin));
      expect(await policyOf('core')).toEqual(EXPECTED_POLICY);
    } finally {
      await admin.query('ROLLBACK');
    }
    expect(await policyOf('core')).toEqual(EXPECTED_POLICY);
  });
});
