import 'reflect-metadata';
import { randomBytes } from 'node:crypto';
import { Client } from 'pg';

import { withDatabase } from '../upgrade-ledger/ledger-contract';
import { Cluster, V060_LAST } from '../upgrade-ledger/ledger-fixtures';

import { integrationTestDatabase, integrationTestDatabaseReady } from '../../database/typeorm/core/integration-test-database-gate';
import { MIGRATION_LOCK_KEY } from '../../database/typeorm/scripts/migrate/migration-lock';
import { EXPECTED_WORKSPACE_FINGERPRINTS, selectWorkspaceFingerprintsForServer, workspaceFingerprintMajor } from '../../database/typeorm/workspace-schema/v1/expected-fingerprints';
import { LATEST_WORKSPACE_MODULE_VERSION } from '../../database/typeorm/workspace-schema/workspace-schema-modules';
import type { WorkspaceUpgradeCommand } from '../../engine/core-modules/upgrade/upgrade-commands/workspace-upgrade-command';
import { WORKSPACE_UPGRADE_COMMANDS } from '../../engine/core-modules/upgrade/upgrade-commands/registry';
import { codeWorkspaceStructureLevel, declaredFingerprint } from '../../engine/core-modules/upgrade/workspace-structure-level';
import { countFailedWorkspaceCursors, upgradeSessionOf, UpgradeSession, withUpgradeScope } from '../../engine/core-modules/upgrade/upgrade-migration.service';
import { TARGET_EXTRA_STRUCTURE_SQL } from '../../engine/core-modules/upgrade/workspace-step-checks-sql';
import { SchemaResolverService } from '../../engine/core-modules/tenant/schema-resolver.service';
import { readUpgradeStatus } from '../../engine/core-modules/upgrade/upgrade-status.service';
import { UpgradeRun } from '../../engine/core-modules/upgrade/upgrade-runner';
import { UpgradeVersionTooOldError } from '../../engine/core-modules/upgrade/upgrade-version-check';
import { WorkspaceCommandRunner, WorkspaceRunOptions } from '../../engine/core-modules/upgrade/workspace-command-runner';
import { dropWorkspaceSchema, FROZEN_TEMPLATE_REGISTRY, hideInstanceRowsNewerThan, provisionLegacyV14, provisionTypeScript, registryOf, SeededWorkspace, seedWorkspace, workspaceRegistryBefore } from './helpers/workspace-fixtures';

/**
 * OWNER-DB-ULTIMATE Part D: the workspace command runner on a real (disposable) database, through the one runtime login
 * (TEST_DATABASE_URL = crewflow_owner) holding the migration lock, exactly as the migrate-on-start child does. Workspaces are
 * built by the TypeScript provisioner from the FROZEN module-20 template (structure level 20, as every workspace was before Part
 * D's first structural command); adoption at 0.6.0 then runs this code's real 0.6.0 workspace commands (StaffProfileMemberSelect,
 * level L = 21), and every probe below is a structural command at level P = L + 1 on top of them (the verify function's
 * counts at 21+ apply to it; its expected fingerprint is v2). Proves:
 *  - adoption (0.6.0): every READY workspace at module 20 with a matching structure gets ONE is_initial row; a behind or
 *    drifted workspace gets none (refused); a re-run writes nothing;
 *  - a 0.7.0 run: per workspace, a structural command (level P, expected v2 fingerprint) and a data command, ONE row each;
 *  - abuse: a failed workspace does not mark the others; a command cannot touch another workspace's schema (static name,
 *    dynamic DDL, dynamic DROP, dynamic DML, session re-bind, COMMIT); a structure mismatch refuses and rolls back;
 *  - idempotent after a crash between COMMIT and the logbook row; a workspace without a cursor is refused from 0.7.0;
 *  - --force marks rows forced; the previous-version check needs every workspace at the previous version's last workspace
 *    command (Twenty run-instance-commands.command.ts:124-168).
 * Everything written is removed by the cluster superuser afterwards.
 */
jest.setTimeout(300_000);

const RUN = integrationTestDatabaseReady();
const describeIfDb = RUN ? describe : describe.skip;
const SFX = Math.random().toString(36).replace(/[^a-z]/g, '').slice(0, 6) || 'x';
const LOCK = MIGRATION_LOCK_KEY.toString();
const T0 = 1786800000000;
/** Part D: this code's structure level (21 since StaffProfileMemberSelect) and the probes' level above it. */
/** The structure level this code's real 0.6.0 workspace commands reach (an adopted workspace's level before the probes). */
const L = Math.max(LATEST_WORKSPACE_MODULE_VERSION, ...(WORKSPACE_UPGRADE_COMMANDS['0-6'] ?? []).map((c) => c.structure?.level ?? 0));
const P = L + 1;
/** This code's real 0.6.0 workspace steps: an adopted workspace runs them right after its is_initial row. */
const REAL = (WORKSPACE_UPGRADE_COMMANDS['0-6'] ?? []).map((c) => `0.6.0_${c.name}_${c.timestamp}`);
/** The structure level 0.6.0's own workspace commands reach (an adopted 0.6.0 workspace ends there). */
const L06 = Math.max(LATEST_WORKSPACE_MODULE_VERSION, ...(WORKSPACE_UPGRADE_COMMANDS['0-6'] ?? []).map((c) => c.structure?.level ?? 0));
/** A test registry ON TOP of this code's real one (the sequence must keep the real steps an adopted cursor points at). */
/**
 * The test's commands STAND IN for release 0.7.0's workspace commands (a real 0.7.0 workspace command, e.g. C3 Q3's level 23,
 * is proven by its own spec): the real releases up to 0.6.0 stay, the keys the test gives replace the real ones.
 */
const withReal = (extra: Readonly<Record<string, readonly WorkspaceUpgradeCommand[]>>): Record<string, readonly WorkspaceUpgradeCommand[]> => ({ ...workspaceRegistryBefore('0.8.0'), ...extra });

describeIfDb('Part D workspace command runner (integration)', () => {
  const { adminUrl, appUrl } = RUN ? integrationTestDatabase() : ({} as never);
  let admin: Client;
  let app: Client;
  let session: UpgradeSession;
  const created: SeededWorkspace[] = [];
  const lines: string[] = [];
  let level21: string; // the probe level P's expected v2 fingerprint (the name is from the first version, when P was 21)

  let seq = 0;
  const make = async (n: string, provision: 'ts' | 'v14' = 'ts'): Promise<SeededWorkspace> => {
    seq += 1;
    const ws = await seedWorkspace(admin, `dr-${n}-${SFX}-${String.fromCharCode(97 + Math.floor(seq / 26))}${String.fromCharCode(97 + (seq % 26))}`);
    created.push(ws);
    if (provision === 'ts') expect(await provisionTypeScript(adminUrl, ws, { workspaceRegistry: FROZEN_TEMPLATE_REGISTRY })).toBe('READY');
    else await provisionLegacyV14(adminUrl, ws);
    return ws;
  };
  const rows = async (ws: SeededWorkspace) =>
    (
      await admin.query(
        `SELECT name, status, attempt, is_initial, forced, executed_by_version FROM core.upgrade_migration WHERE workspace_id = $1 ORDER BY created_at, attempt`,
        [ws.id],
      )
    ).rows as Array<{ name: string; status: string; attempt: number; is_initial: boolean; forced: boolean; executed_by_version: string }>;
  const fingerprint = async (ws: SeededWorkspace) => (await admin.query('SELECT core.workspace_schema_fingerprint($1) AS f', [ws.id])).rows[0].f as string;
  /** Fingerprint v2: what every structure level above 20 is declared and compared with. */
  const fingerprintV2 = async (ws: SeededWorkspace) => (await admin.query('SELECT core.workspace_schema_fingerprint_v2($1) AS f', [ws.id])).rows[0].f as string;
  const hasColumn = async (ws: SeededWorkspace, table: string, column: string) =>
    Number(
      (
        await admin.query(
          `SELECT count(*)::int AS n FROM pg_attribute WHERE attrelid = format('%I.%I', $1::text, $2::text)::regclass AND attname = $3 AND NOT attisdropped`,
          [ws.schema, table, column],
        )
      ).rows[0].n,
    ) === 1;
  const runner = (o: Partial<WorkspaceRunOptions> & Pick<WorkspaceRunOptions, 'workspaceIds'>) =>
    new WorkspaceCommandRunner({
      codeVersion: '0.7.0',
      versions: ['0.4.0', '0.5.0', '0.6.0'],
      force: false,
      adopt: false,
      log: (l) => lines.push(l),
      expectedFingerprint: (level, major) => (level === P ? level21 : level > 20 ? declaredFingerprint(level, major) : EXPECTED_WORKSPACE_FINGERPRINTS[level]),
      ...o,
      // 0.7.0's real workspace commands are replaced by the test's (none when the case gives none).
      workspaceRegistry: withReal(o.workspaceRegistry ?? { '0-7': [] }),
    }).run(session);
  const adopt = (ids: string[]) => runner({ codeVersion: '0.6.0', versions: ['0.4.0', '0.5.0'], adopt: true, workspaceIds: ids });
  const cmd = (name: string, i: number, body: Partial<WorkspaceUpgradeCommand>): WorkspaceUpgradeCommand => ({ kind: 'workspace', name, timestamp: T0 + i, ...body });
  const probeColumn: WorkspaceUpgradeCommand = cmd('AddProbeColumn', 0, {
    sql: (s) => `ALTER TABLE ${s}.venue ADD COLUMN IF NOT EXISTS d_probe text`,
    structure: { level: P, fingerprints: {} },
  });
  /** Hex digits of a schema name reversed, so the static scan cannot see the name (the dynamic-SQL abuse cases). */
  const hidden = (ws: SeededWorkspace) => `'workspace_' || reverse('${ws.schema.slice('workspace_'.length).split('').reverse().join('')}')`;

  let instanceBaseline: string[] = [];
  beforeAll(async () => {
    admin = new Client({ connectionString: adminUrl });
    app = new Client({ connectionString: appUrl });
    await admin.connect();
    await app.connect();
    await selectWorkspaceFingerprintsForServer(async (sql) => (await admin.query(sql)).rows);
    await app.query('SELECT pg_advisory_lock($1::bigint)', [LOCK]);
    session = upgradeSessionOf(app);
    // Release 0.7.0: this CI database was built by a 0.7.0 start, so it already holds real 0.7.0 instance rows. Only the
    // rows this spec adds are removed afterwards.
    instanceBaseline = (await admin.query(`SELECT id FROM core.upgrade_migration WHERE workspace_id IS NULL`)).rows.map((r) => String(r.id));
    // The expected structure level P = the frozen template + this code's real structural commands + the probe column (v2),
    // measured on a reference workspace and rolled back.
    const ref = await make('ref');
    await admin.query('BEGIN');
    for (const c of WORKSPACE_UPGRADE_COMMANDS['0-6'] ?? []) if (c.sql) await admin.query(c.sql(ref.schema));
    await admin.query(probeColumn.sql!(ref.schema));
    level21 = await fingerprintV2(ref);
    await admin.query('ROLLBACK');
    expect(L).toBeGreaterThan(LATEST_WORKSPACE_MODULE_VERSION);
    expect(level21).not.toBe(declaredFingerprint(L, workspaceFingerprintMajor()));
  });

  afterAll(async () => {
    await app?.query('SELECT pg_advisory_unlock($1::bigint)', [LOCK]).catch(() => undefined);
    for (const ws of created) {
      await admin.query('DELETE FROM core.upgrade_migration WHERE workspace_id = $1', [ws.id]).catch(() => undefined);
      await dropWorkspaceSchema(admin, ws.schema).catch(() => undefined);
      await admin.query(`UPDATE core.workspace_schema_registry SET status = 'FAILED', module_version = LEAST(module_version, 20) WHERE workspace_id = $1`, [ws.id]).catch(() => undefined);
      await admin.query('DELETE FROM core.manager_workspace WHERE id = $1', [ws.id]).catch(() => undefined);
    }
    await admin
      .query(`DELETE FROM core.upgrade_migration WHERE workspace_id IS NULL AND name LIKE '0.7.0_%' AND executed_by_version = '0.7.0' AND NOT (id::text = ANY ($1::text[]))`, [instanceBaseline])
      .catch(() => undefined);
    await app?.end();
    await admin?.end();
  });

  it('the runner session is the one runtime login holding the migration lock', async () => {
    expect((await app.query('SELECT current_user::text AS u')).rows[0].u).toBe('crewflow_owner');
  });

  it('adoption (0.6.0), on a database 0.6.0 built: READY workspaces at module 20 get ONE is_initial row; behind / drifted get none; a re-run writes nothing', async () => {
    // Release 0.7.0: the shared CI database was built by 0.7.0 (its logbook holds 0.7.0 rows, so a 0.6.0 run there is a
    // rollback). The adoption release is tested where it runs: its own disposable database with every 0.6.0 migration
    // applied and an empty logbook, i.e. what 0.6.0's migrations step leaves on an R254 / R256 database before its
    // adoption pass.
    const cl = new Cluster(appUrl, adminUrl, randomBytes(4).toString('hex'));
    const db = cl.dbName('runner060');
    await cl.buildRelease(db, V060_LAST);
    const adminUrl060 = withDatabase(adminUrl, db);
    const admin060 = new Client({ connectionString: adminUrl060 });
    const app060 = new Client({ connectionString: withDatabase(appUrl, db) });
    await admin060.connect();
    await app060.connect();
    try {
      await app060.query('SELECT pg_advisory_lock($1::bigint)', [LOCK]);
      const session060 = upgradeSessionOf(app060);
      const rows060 = async (ws: SeededWorkspace) =>
        (
          await admin060.query(
            `SELECT name, status, attempt, is_initial, forced, executed_by_version FROM core.upgrade_migration WHERE workspace_id = $1 ORDER BY created_at, attempt`,
            [ws.id],
          )
        ).rows;
      let n = 0;
      const make060 = async (label: string, provision: 'ts' | 'v14' = 'ts') => {
        n += 1;
        const ws = await seedWorkspace(admin060, `dr6-${label}-${SFX}-${n}`);
        if (provision === 'ts') expect(await provisionTypeScript(adminUrl060, ws, { workspaceRegistry: FROZEN_TEMPLATE_REGISTRY })).toBe('READY');
        else await provisionLegacyV14(adminUrl060, ws);
        return ws;
      };
      const a = await make060('ad-a');
      const b = await make060('ad-b');
      const drift = await make060('ad-drift');
      const legacy = await make060('ad-v14', 'v14');
      await admin060.query(`DROP POLICY job_role_tenant ON ${drift.schema}.job_role`);

      // Through UpgradeRun (the migrate child's hooks): the previous-version check, then afterApply's workspace pass.
      // The 0.6.0 adoption release, with the previous-versions list it shipped with (0.7.0 appended 0.6.0).
      // 0.6.0's own registry (this code also knows 0.7.0's workspace commands; 0.6.0 did not).
      const r06 = { '0-6': [...(WORKSPACE_UPGRADE_COMMANDS['0-6'] ?? [])] };
      const run = new UpgradeRun({ codeVersion: '0.6.0', previousVersions: ['0.4.0', '0.5.0'], force: false, log: (l) => lines.push(l), workspaceRegistry: r06, workspaceRunner: { workspaceIds: [a.id, b.id, drift.id, legacy.id] } });
      await run.beforeApply(session060, { fresh: false, attribution: null, unrestrictedTarget: true });
      await run.afterApply(session060);
      for (const ws of [a, b]) {
        expect(await rows060(ws)).toEqual([
          { name: '0.6.0_TypeOrmMigrations', status: 'completed', attempt: 1, is_initial: true, forced: false, executed_by_version: '0.6.0' },
          // Part D: the adopted cursor is the last INSTANCE step, so this code's real 0.6.0 workspace commands run right after.
          ...REAL.map((name) => ({ name, status: 'completed', attempt: 1, is_initial: false, forced: false, executed_by_version: '0.6.0' })),
        ]);
        expect((await registryOf(admin060, ws.id)).module_version).toBe(L06);
      }
      expect(await rows060(drift)).toEqual([]);
      expect(await rows060(legacy)).toEqual([]);
      const failures = Object.fromEntries(run.report.workspaces!.failures.map((f) => [f.workspaceId, f.errorClass]));
      // eslint-disable-next-line no-console
      if (run.report.workspaces?.adopted !== 2) console.log(`[adoption-060] ${JSON.stringify({ failures, report: run.report.workspaces, lines: lines.slice(-30) })}`);
      expect(run.report.workspaces).toMatchObject({ total: 4, adopted: 2 });
      expect(['VERIFY_FAILED', 'FINGERPRINT_MISMATCH']).toContain(failures[drift.id]);
      expect(failures[legacy.id]).toBe('BEHIND');
      expect(run.report.commandFailure).toMatchObject({ name: '0.6.0_WorkspaceAdoption' });

      const again = await new WorkspaceCommandRunner({ codeVersion: '0.6.0', versions: ['0.4.0', '0.5.0'], force: false, adopt: true, log: (l) => lines.push(l), workspaceRegistry: r06, workspaceIds: [a.id, b.id, drift.id] }).run(session060);
      expect(again.outcomes.find((o) => o.workspaceId === a.id)!.status).toBe('up-to-date');
      expect((await rows060(a)).length).toBe(1 + REAL.length);
      expect(again.failures.map((f) => f.workspaceId)).toEqual([drift.id]);
    } finally {
      await app060.query('SELECT pg_advisory_unlock_all()').catch(() => undefined);
      await app060.end();
      await admin060.end();
      await cl.dropAll();
    }
  });

  it('0.7.0: a structural and a data command run once per workspace, ONE row each, level P; a failed workspace does not mark the others', async () => {
    const [a, b, c] = [await make('r-a'), await make('r-b'), await make('r-c')];
    await adopt([a.id, b.id, c.id]);
    let failB = true;
    const countVenues = cmd('CountVenues', 1, {
      run: async ({ query, schemaName, workspaceId }) => {
        await query(`SELECT count(*) FROM ${schemaName}.venue`);
        if (failB && workspaceId === b.id) throw new Error('boom for b only');
      },
    });
    const registry = { '0-7': [probeColumn, countVenues] };
    const t0 = Date.now();
    const first = await runner({ workspaceRegistry: registry, workspaceIds: [a.id, b.id, c.id] });
    const pgClass = Number((await admin.query('SELECT count(*)::int AS n FROM pg_class')).rows[0].n);
    // eslint-disable-next-line no-console
    console.log(`[drunner-timing] 3 workspaces x 2 steps (incl. listing, cursors, rows): ${Date.now() - t0} ms; pg_class rows: ${pgClass}`);
    expect(first.failures.map((f) => [f.workspaceId, f.step, f.attempt])).toEqual([[b.id, `0.7.0_CountVenues_${T0 + 1}`, 1]]);
    for (const ws of [a, c]) {
      expect((await rows(ws)).slice(1 + REAL.length).map((r) => [r.name, r.status, r.attempt])).toEqual([
        [`0.7.0_AddProbeColumn_${T0}`, 'completed', 1],
        [`0.7.0_CountVenues_${T0 + 1}`, 'completed', 1],
      ]);
      expect(await hasColumn(ws, 'venue', 'd_probe')).toBe(true);
      expect((await registryOf(admin, ws.id)).module_version).toBe(P);
      expect(await fingerprintV2(ws)).toBe(level21);
    }
    expect((await rows(b)).slice(1 + REAL.length).map((r) => [r.name, r.status, r.attempt])).toEqual([
      [`0.7.0_AddProbeColumn_${T0}`, 'completed', 1],
      [`0.7.0_CountVenues_${T0 + 1}`, 'failed', 1],
    ]);
    expect((await admin.query(`SELECT error_message FROM core.upgrade_migration WHERE workspace_id = $1 AND status = 'failed'`, [b.id])).rows[0].error_message).toBe(
      'Error: boom for b only',
    );

    failB = false;
    const second = await runner({ workspaceRegistry: registry, workspaceIds: [a.id, b.id, c.id] });
    expect(second.failures).toEqual([]);
    expect((await rows(b)).slice(-1)[0]).toMatchObject({ name: `0.7.0_CountVenues_${T0 + 1}`, status: 'completed', attempt: 2 });
    expect((await rows(a)).length).toBe(3 + REAL.length);
    expect(second.outcomes.find((o) => o.workspaceId === a.id)!.status).toBe('up-to-date');
  });

  it('a data command that changes the structure is refused (D6: DDL_IN_DATA_STEP), rolled back and recorded failed', async () => {
    const [a, b] = [await make('sm-a'), await make('sm-b')];
    await adopt([a.id, b.id]);
    const before = await fingerprint(a);
    const sneaky = cmd('SneakyDdl', 2, { sql: (s) => `ALTER TABLE ${s}.venue ADD COLUMN sneaky text` });
    const out = await runner({ workspaceRegistry: { '0-7': [sneaky] }, workspaceIds: [a.id, b.id] });
    expect(out.failures.map((f) => f.errorClass)).toEqual(['DDL_IN_DATA_STEP', 'DDL_IN_DATA_STEP']);
    expect(await hasColumn(a, 'venue', 'sneaky')).toBe(false);
    expect(await fingerprint(a)).toBe(before);
    expect((await registryOf(admin, a.id)).module_version).toBe(L);
    // A structural command whose result is not its declared level is refused the same way.
    const c = await make('sm-c');
    await adopt([c.id]);
    const wrong = cmd('WrongLevel', 3, { sql: (s) => `ALTER TABLE ${s}.venue ADD COLUMN IF NOT EXISTS other_col text`, structure: { level: P, fingerprints: {} } });
    const out2 = await runner({ workspaceRegistry: { '0-7': [wrong] }, workspaceIds: [c.id] });
    expect(out2.failures.map((f) => f.errorClass)).toEqual(['FINGERPRINT_MISMATCH']);
    expect(await hasColumn(c, 'venue', 'other_col')).toBe(false);
    expect((await registryOf(admin, c.id)).module_version).toBe(L);
  });

  describe("abuse: a workspace's command cannot touch another workspace's schema", () => {
    // A fresh pair per case: each case has its own registry, so a cursor from another case would be unknown to it.
    let x: SeededWorkspace;
    let y: SeededWorkspace;
    beforeEach(async () => {
      x = await make('ab-x');
      y = await make('ab-y');
      await adopt([x.id, y.id]);
      await admin.query(`INSERT INTO ${y.schema}.job_role (organisation_id, name, workspace_id) VALUES ($1, 'y-role', $2)`, [y.org, y.id]);
    });
    const evil = async (name: string, i: number, body: (ctx: { query: (s: string, p?: unknown[]) => Promise<unknown[]> }) => Promise<void>) => {
      const probe = (q: (s: string) => Promise<unknown[]>, schema: string) => q(`ALTER TABLE ${schema}.venue ADD COLUMN IF NOT EXISTS d_probe text`);
      const yRoles = (await admin.query(`SELECT name FROM ${y.schema}.job_role ORDER BY name`)).rows;
      const out = await runner({
        workspaceRegistry: {
          '0-7': [cmd(name, i, { run: async (ctx) => { if (ctx.workspaceId === x.id) await body(ctx); await probe(ctx.query, ctx.schemaName); }, structure: { level: P, fingerprints: {}, mayDrop: true } })],
        },
        workspaceIds: [x.id, y.id],
      });
      expect(await fingerprintV2(y)).toBe(level21);
      expect((await admin.query(`SELECT name FROM ${y.schema}.job_role ORDER BY name`)).rows).toEqual(yRoles);
      // y's own run of the same step is unaffected (a failed workspace does not mark the others).
      expect(out.outcomes.find((o) => o.workspaceId === y.id)!.completed).toEqual([`0.7.0_${name}_${T0 + i}`]);
      return out.failures.filter((f) => f.workspaceId === x.id).map((f) => f.errorClass);
    };

    it('layer 1: SQL naming the other schema is refused before it runs', async () => {
      expect(await evil('StaticName', 10, async ({ query }) => void (await query(`ALTER TABLE ${y.schema}.venue ADD COLUMN evil text`)))).toEqual(['FOREIGN_SCHEMA_NAME']);
      expect(await hasColumn(y, 'venue', 'evil')).toBe(false);
    });

    it('layer 4: dynamic DDL on the other schema (new column) is detected and rolled back', async () => {
      const sql = `DO $$ BEGIN EXECUTE format('ALTER TABLE %I.venue ADD COLUMN evil2 text', ${hidden(y)}); END $$`;
      expect(await evil('DynamicAddColumn', 11, async ({ query }) => void (await query(sql)))).toEqual(['OUTSIDE_SCHEMA']);
      expect(await hasColumn(y, 'venue', 'evil2')).toBe(false);
    });

    it('layer 4: a dynamic DROP POLICY on the other schema (no xmin left) is detected by the counts and rolled back', async () => {
      const sql = `DO $$ BEGIN EXECUTE format('DROP POLICY job_role_tenant ON %I.job_role', ${hidden(y)}); END $$`;
      expect(await evil('DynamicDropPolicy', 12, async ({ query }) => void (await query(sql)))).toEqual(['OUTSIDE_SCHEMA']);
    });

    it('layer 4: a dynamic GRANT on the other schema is detected and rolled back', async () => {
      const sql = `DO $$ BEGIN EXECUTE format('GRANT SELECT ON %I.venue TO PUBLIC', ${hidden(y)}); END $$`;
      expect(await evil('DynamicGrant', 13, async ({ query }) => void (await query(sql)))).toEqual(['OUTSIDE_SCHEMA']);
    });

    it('layer 2: dynamic DML into the other workspace changes nothing (FORCE RLS on the bound workspace)', async () => {
      const upd = `DO $$ BEGIN EXECUTE format('UPDATE %I.job_role SET name = ''hacked''', ${hidden(y)}); END $$`;
      expect(await evil('DynamicUpdate', 14, async ({ query }) => void (await query(upd)))).toEqual([]);
    });

    it('layer 2: a dynamic INSERT into the other workspace is refused by its RLS WITH CHECK (or its binding CHECK)', async () => {
      const ins = `DO $$ BEGIN EXECUTE format('INSERT INTO %I.job_role (organisation_id, name, workspace_id) VALUES (%L, ''planted'', %L)', ${hidden(y)}, '${y.org}', '${y.id}'); END $$`;
      const classes = await evil('DynamicInsert', 15, async ({ query }) => void (await query(ins)));
      expect(classes).toHaveLength(1);
      expect(['SQLSTATE_42501', 'SQLSTATE_23514']).toContain(classes[0]);
    });

    it('layer 3: re-binding the tenant mid-step is refused', async () => {
      expect(await evil('Rebind', 16, async ({ query }) => void (await query(`SELECT pg_catalog.set_config('rab.workspace_id', $1, true)`, [y.id])))).toEqual(['SESSION_CHANGED']);
    });

    it('layer 3: committing mid-step is refused', async () => {
      expect(await evil('Commit', 17, async ({ query }) => void (await query('COMMIT')))).toEqual(['SESSION_CHANGED']);
    });

    it('a foreign key from the workspace to a core table is NOT an outside change (internal RI triggers allowed)', async () => {
      const fk = cmd('FkToCore', 18, {
        run: async ({ query, schemaName, workspaceId }) => {
          if (workspaceId !== x.id) return;
          await query(`ALTER TABLE ${schemaName}.venue ADD COLUMN fk_probe uuid REFERENCES core."user"(id)`);
        },
        structure: { level: P, fingerprints: {} },
      });
      const out = await runner({ workspaceRegistry: { '0-7': [fk] }, workspaceIds: [x.id] });
      // The isolation layer passes (no OUTSIDE_SCHEMA); the structure check then refuses the undeclared DDL (the verify
      // function's fixed FK count, or the fingerprint), so it is rolled back either way.
      expect(out.failures).toHaveLength(1);
      expect(['VERIFY_FAILED', 'FINGERPRINT_MISMATCH']).toContain(out.failures[0]!.errorClass);
      expect(await hasColumn(x, 'venue', 'fk_probe')).toBe(false);
    });
  });

  describe('review M1: data and role-catalog writes outside the schema (layer 4b)', () => {
    let x: SeededWorkspace;
    let y: SeededWorkspace;
    beforeEach(async () => {
      x = await make('m1-x');
      y = await make('m1-y');
      await adopt([x.id, y.id]);
      await admin.query(`INSERT INTO ${y.schema}.job_role (organisation_id, name, workspace_id) VALUES ($1, 'y-role', $2)`, [y.org, y.id]);
    });
    const step = async (name: string, i: number, body: (q: (s: string, p?: unknown[]) => Promise<unknown[]>) => Promise<void>) => {
      const out = await runner({
        workspaceRegistry: {
          '0-7': [
            cmd(name, i, {
              run: async (ctx) => {
                if (ctx.workspaceId === x.id) await body(ctx.query);
                await ctx.query(`ALTER TABLE ${ctx.schemaName}.venue ADD COLUMN IF NOT EXISTS d_probe text`);
              },
              structure: { level: P, fingerprints: {} },
            }),
          ],
        },
        workspaceIds: [x.id, y.id],
      });
      expect(out.outcomes.find((o) => o.workspaceId === y.id)!.completed).toEqual([`0.7.0_${name}_${T0 + i}`]);
      expect((await app.query(`SELECT pg_catalog.current_setting('role') AS r, current_user = session_user AS same`)).rows[0]).toEqual({ r: 'none', same: true });
      return out.failures.filter((f) => f.workspaceId === x.id);
    };
    const members = async () =>
      Number((await admin.query(`SELECT count(*)::int AS n FROM pg_auth_members WHERE roleid = 'crewflow'::regrole AND member = 'crewflow_app'::regrole`)).rows[0].n);

    it('re-binding to the other workspace, updating its rows and restoring the binding is refused; its rows are unchanged', async () => {
      const f = await step('RebindWrite', 30, async (q) => {
        await q(`SELECT pg_catalog.set_config('rab.organisation_id', $1, true), pg_catalog.set_config('rab.workspace_id', $2, true)`, [y.org, y.id]);
        await q(`DO $$ BEGIN EXECUTE format('UPDATE %I.job_role SET name = ''hacked''', ${hidden(y)}); END $$`);
        await q(`SELECT pg_catalog.set_config('rab.organisation_id', $1, true), pg_catalog.set_config('rab.workspace_id', $2, true)`, [x.org, x.id]);
      });
      expect(f.map((o) => o.errorClass)).toEqual(['OUTSIDE_SCHEMA']);
      expect((await admin.query(`SELECT name FROM ${y.schema}.job_role`)).rows).toEqual([{ name: 'y-role' }]);
    });

    it('RESET ROLE; GRANT crewflow TO crewflow_app; SET ROLE crewflow is refused; pg_auth_members unchanged', async () => {
      const before = await members();
      const f = await step('RoleGrant', 31, async (q) => {
        await q('RESET ROLE');
        await q('GRANT crewflow TO crewflow_app');
        await q('SET ROLE crewflow');
      });
      expect(f).toHaveLength(1);
      // OUTSIDE_SCHEMA when the GRANT went through (then rolled back), SQLSTATE_42501 when the login may not grant it.
      expect(['OUTSIDE_SCHEMA', 'SQLSTATE_42501']).toContain(f[0]!.errorClass);
      // eslint-disable-next-line no-console
      console.log(`[drunner-m1] RESET ROLE + GRANT outcome: ${f[0]!.errorClass}`);
      expect(await members()).toBe(before);
    });

    it('ALTER ROLE CURRENT_USER SET (pg_db_role_setting) is refused and rolled back', async () => {
      const f = await step('RoleSetting', 32, async (q) => void (await q(`ALTER ROLE CURRENT_USER SET work_mem = '7MB'`)));
      expect(f.map((o) => o.errorClass)).toEqual(['OUTSIDE_SCHEMA']);
      expect(Number((await admin.query(`SELECT count(*)::int AS n FROM pg_db_role_setting WHERE 'work_mem=7MB' = ANY(setconfig)`)).rows[0].n)).toBe(0);
    });

    it('a forged logbook row (scope set, tenant unbound, then restored) is refused; no row is left', async () => {
      const forged = `0.7.0_Forged_${T0 + 99}`;
      // As crewflow the INSERT is refused by privileges (42501); a real forge first drops back to the login (crewflow_owner,
      // which reaches the logbook through rab_secure_owner) and the session's migration lock, then restores everything.
      const f = await step('ForgeRow', 33, async (q) => {
        await q('RESET ROLE');
        await q(`SELECT pg_catalog.set_config('rab.upgrade_scope', 'upgrade', true), pg_catalog.set_config('rab.organisation_id', '', true)`);
        await q(`INSERT INTO core.upgrade_migration (name, status, attempt, executed_by_version, workspace_id) VALUES ($1, 'completed', 1, '0.7.0', $2)`, [forged, y.id]);
        await q(`SELECT pg_catalog.set_config('rab.upgrade_scope', '', true), pg_catalog.set_config('rab.organisation_id', $1, true)`, [x.org]);
        await q(`SELECT pg_catalog.set_config('role', 'crewflow', true)`);
      });
      expect(f.map((o) => o.errorClass)).toEqual(['OUTSIDE_SCHEMA']);
      expect(Number((await admin.query('SELECT count(*)::int AS n FROM core.upgrade_migration WHERE name = $1', [forged])).rows[0].n)).toBe(0);
    });

    it('updating a core table row of its own organisation is refused and rolled back', async () => {
      const f = await step('CoreWrite', 34, async (q) => void (await q(`UPDATE core."user" SET last_name = 'changed-by-step' WHERE id = $1`, [x.owner])));
      expect(f.map((o) => o.errorClass)).toEqual(['OUTSIDE_SCHEMA']);
      expect((await admin.query(`SELECT last_name FROM core."user" WHERE id = $1`, [x.owner])).rows[0].last_name).not.toBe('changed-by-step');
    });

    it("the write counters move with THIS transaction's writes (user table and the shared pg_authid); earlier transactions' writes stay as a constant offset, which is why the runner compares a delta", async () => {
      const c = new Client({ connectionString: adminUrl });
      await c.connect();
      const counter = async (sql: string, p: unknown[]) => Number((await c.query(sql, p)).rows[0]?.n ?? 0);
      const userSql = `SELECT (n_tup_ins + n_tup_upd + n_tup_del)::int AS n FROM pg_stat_xact_user_tables WHERE schemaname = $1 AND relname = 'job_role'`;
      const authSql = `SELECT (n_tup_ins + n_tup_upd + n_tup_del)::int AS n FROM pg_stat_xact_sys_tables WHERE relname = $1`;
      try {
        // An earlier, committed transaction of this backend writes job_role.
        await c.query(`UPDATE ${y.schema}.job_role SET name = name`);
        await c.query('BEGIN');
        const u0 = await counter(userSql, [y.schema]);
        const a0 = await counter(authSql, ['pg_authid']);
        await c.query(`UPDATE ${y.schema}.job_role SET name = name`);
        await c.query(`CREATE ROLE drunner_stats_probe_${SFX} NOLOGIN`);
        const u1 = await counter(userSql, [y.schema]);
        const a1 = await counter(authSql, ['pg_authid']);
        await c.query('ROLLBACK');
        // eslint-disable-next-line no-console
        console.log(`[drunner-m1] counters: job_role ${u0} -> ${u1}, pg_authid ${a0} -> ${a1} (offset ${u0} = earlier transactions not yet flushed)`);
        expect(u1 - u0).toBe(1);
        expect(a1 - a0).toBeGreaterThanOrEqual(1);
        // A transaction that writes nothing outside: the delta is zero (the runner's increasedCounters).
        await c.query('BEGIN');
        const { OUTSIDE_WRITE_COUNTERS_SQL, increasedCounters } = await import('../../engine/core-modules/upgrade/workspace-command-runner');
        const before = (await c.query(OUTSIDE_WRITE_COUNTERS_SQL, [x.schema])).rows;
        await c.query(`UPDATE ${x.schema}.job_role SET name = name`);
        const after = (await c.query(OUTSIDE_WRITE_COUNTERS_SQL, [x.schema])).rows;
        expect(increasedCounters(before, after)).toEqual([]);
        await c.query(`UPDATE ${y.schema}.job_role SET name = name`);
        const after2 = (await c.query(OUTSIDE_WRITE_COUNTERS_SQL, [x.schema])).rows;
        expect(increasedCounters(before, after2)).toEqual([`${y.schema}.job_role`]);
        await c.query('ROLLBACK');
      } finally {
        await c.end();
      }
    });
  });

  describe('review M2: structure the v1 fingerprint cannot see', () => {
    it('a data command doing CREATE RULE, or creating an UNLOGGED table, is refused (STRUCTURE_EXTRA), rolled back, recorded failed', async () => {
      const [a, b] = [await make('m2-a'), await make('m2-b')];
      await adopt([a.id, b.id]);
      const rule = cmd('AddRule', 40, { sql: (s) => `CREATE RULE d_rule AS ON INSERT TO ${s}.job_role DO INSTEAD NOTHING`, structure: { level: P, fingerprints: {} } });
      const out = await runner({ workspaceRegistry: { '0-7': [rule] }, workspaceIds: [a.id] });
      expect(out.failures.map((f) => f.errorClass)).toEqual(['STRUCTURE_EXTRA']);
      expect(Number((await admin.query(`SELECT count(*)::int AS n FROM pg_rewrite WHERE rulename = 'd_rule'`)).rows[0].n)).toBe(0);
      expect((await rows(a)).slice(-1)[0]).toMatchObject({ name: `0.7.0_AddRule_${T0 + 40}`, status: 'failed', attempt: 1 });
      const unlogged = cmd('AddUnlogged', 41, { sql: (s) => `CREATE UNLOGGED TABLE ${s}.d_scratch (x int)`, structure: { level: P, fingerprints: {} } });
      const out2 = await runner({ workspaceRegistry: { '0-7': [unlogged] }, workspaceIds: [b.id] });
      expect(out2.failures.map((f) => f.errorClass)).toEqual(['STRUCTURE_EXTRA']);
      expect(Number((await admin.query(`SELECT count(*)::int AS n FROM pg_class WHERE relname = 'd_scratch' AND relnamespace = $1::regnamespace`, [b.schema])).rows[0].n)).toBe(0);
    });

    it('a freshly provisioned workspace has none of it (no rule, all permanent, no inheritance, no foreign type or operator)', async () => {
      const w = await make('m2-fresh');
      expect((await admin.query(TARGET_EXTRA_STRUCTURE_SQL, [w.schema])).rows).toEqual([]);
    });
  });

  it('review M4: after --force skipped a failed 0.7.0 step, 0.8.0 runs that step first; the cursor never jumps; status says failed', async () => {
    const [a, b] = [await make('m4-a'), await make('m4-b')];
    await adopt([a.id, b.id]);
    let failB = true;
    const registry = {
      '0-7': [
        cmd('Step07', 50, {
          run: async ({ workspaceId }) => {
            if (failB && workspaceId === b.id) throw new Error('b fails 0.7.0');
          },
        }),
      ],
      '0-8': [cmd('Step08', 60, { run: async () => undefined })],
    };
    await runner({ workspaceRegistry: registry, workspaceIds: [a.id, b.id] });
    const at08 = (force: boolean) => runner({ codeVersion: '0.8.0', versions: ['0.4.0', '0.5.0', '0.6.0', '0.7.0'], force, workspaceRegistry: registry, workspaceIds: [a.id, b.id] });
    const forced = await at08(true);
    expect(forced.failures.map((f) => [f.workspaceId, f.step])).toEqual([[b.id, `0.7.0_Step07_${T0 + 50}`]]);
    expect((await rows(b)).map((r) => r.name)).not.toContain(`0.8.0_Step08_${T0 + 60}`);
    expect((await rows(a)).slice(-1)[0]).toMatchObject({ name: `0.8.0_Step08_${T0 + 60}`, status: 'completed', forced: true });
    expect(await withUpgradeScope(session, 'status', (q) => countFailedWorkspaceCursors(q))).toBeGreaterThanOrEqual(1);
    failB = false;
    await at08(false);
    expect((await rows(b)).slice(-2).map((r) => [r.name, r.status])).toEqual([
      [`0.7.0_Step07_${T0 + 50}`, 'completed'],
      [`0.8.0_Step08_${T0 + 60}`, 'completed'],
    ]);
  });

  it('review L1: a workspace deleted between listing and its step is refused (WORKSPACE_GONE); the others complete', async () => {
    const [a, b, c] = [await make('l1-a'), await make('l1-b'), await make('l1-c')];
    await adopt([a.id, b.id, c.id]);
    const out = await runner({
      workspaceRegistry: { '0-7': [cmd('AfterDelete', 70, { run: async () => undefined })] },
      workspaceIds: [a.id, b.id, c.id],
      onBeforeWorkspace: async (id) => {
        if (id !== b.id) return;
        // The workspace row and its logbook rows disappear while its schema and registry row remain. The superuser skips the RI
        // triggers (replica role) only to delete it out from under the run.
        const d = new Client({ connectionString: adminUrl });
        await d.connect();
        try {
          await d.query('SET session_replication_role = replica');
          await d.query('DELETE FROM core.upgrade_migration WHERE workspace_id = $1', [b.id]);
          await d.query('DELETE FROM core.manager_workspace WHERE id = $1', [b.id]);
        } finally {
          await d.end();
        }
      },
    });
    expect(out.failures.map((f) => [f.workspaceId, f.errorClass])).toEqual([[b.id, 'WORKSPACE_GONE']]);
    for (const w of [a, c]) expect(out.outcomes.find((o) => o.workspaceId === w.id)!.completed).toEqual([`0.7.0_AfterDelete_${T0 + 70}`]);
  });

  it('review L2: a command that leaves a session-level SET ROLE behind is refused (SESSION_LEAK) and the session is reset', async () => {
    const w = await make('l2');
    await adopt([w.id]);
    const out = await runner({ workspaceRegistry: { '0-7': [cmd('LeakRole', 80, { run: async ({ query }) => void (await query('SET ROLE crewflow')) })] }, workspaceIds: [w.id] });
    expect(out.failures.map((f) => f.errorClass)).toEqual(['SESSION_LEAK']);
    expect((await app.query(`SELECT pg_catalog.current_setting('role') AS r`)).rows[0].r).toBe('none');
  });

  it('review N3: whether pg_settings lists a custom rab.* placeholder (recorded per major); the runner checks the names directly either way', async () => {
    const c = new Client({ connectionString: adminUrl });
    await c.connect();
    try {
      await c.query(`SET rab.organisation_id = '00000000-0000-4000-8000-000000000000'`);
      const listed = Number((await c.query(`SELECT count(*)::int AS n FROM pg_settings WHERE name = 'rab.organisation_id'`)).rows[0].n);
      const direct = (await c.query(`SELECT current_setting('rab.organisation_id', true) AS v`)).rows[0].v;
      // eslint-disable-next-line no-console
      console.log(`[drunner-n3] pg_settings lists a session-level rab.organisation_id: ${listed === 1 ? 'yes' : 'no'}; current_setting sees it: ${direct ? 'yes' : 'no'}`);
      expect(direct).toBe('00000000-0000-4000-8000-000000000000');
    } finally {
      await c.end();
    }
  });

  it('review N3: a session-level SET of rab.organisation_id to the SAME value is refused (SESSION_LEAK) and is empty afterwards', async () => {
    const w = await make('n3');
    await adopt([w.id]);
    const leak = cmd('LeakOrg', 90, { run: async ({ query, organisationId }) => void (await query(`SELECT pg_catalog.set_config('rab.organisation_id', $1, false)`, [organisationId])) });
    const out = await runner({ workspaceRegistry: { '0-7': [leak] }, workspaceIds: [w.id] });
    expect(out.failures.map((f) => f.errorClass)).toEqual(['SESSION_LEAK']);
    expect((await app.query(`SELECT COALESCE(pg_catalog.current_setting('rab.organisation_id', true), '') AS v`)).rows[0].v).toBe('');
  });

  it('review N4: a session-level advisory lock left behind by a step is refused (SESSION_LEAK) and released; the migration lock stays', async () => {
    const w = await make('n4');
    await adopt([w.id]);
    const advisory = async () =>
      (await app.query(`SELECT l.objid::text AS objid FROM pg_locks l WHERE l.locktype = 'advisory' AND l.pid = pg_backend_pid() AND l.granted ORDER BY 1`)).rows.map((r: { objid: string }) => r.objid);
    const before = await advisory();
    const lock = cmd('LeakLock', 91, { run: async ({ query }) => void (await query('SELECT pg_catalog.pg_advisory_lock(4242424242)')) });
    const out = await runner({ workspaceRegistry: { '0-7': [lock] }, workspaceIds: [w.id] });
    expect(out.failures.map((f) => f.errorClass)).toEqual(['SESSION_LEAK']);
    expect(await advisory()).toEqual(before);
    expect(before.length).toBeGreaterThanOrEqual(1);
  });

  describe('owner D2/D3: a workspace whose step failed with a non-matching structure is BLOCKED until the step succeeds', () => {
    /**
     * Review C-1a: once the HWS cutover is active (the in-band CI database of an HWS-on job), a workspace below this code's
     * structure level is never served ('upgrading', 503); these workspaces stop at the probe level P, below it. So an unblocked
     * workspace reads 'resolved' only while the cutover is inactive; the block itself is still proven by the registry marker and
     * the admin status below.
     */
    let served = 'resolved';
    beforeAll(async () => {
      const active = (await admin.query('SELECT EXISTS (SELECT 1 FROM core.hws_cutover_activation) AS a')).rows[0].a === true;
      served = active && P < codeWorkspaceStructureLevel() ? 'upgrading' : 'resolved';
    });
    /** The real resolver, as an authenticated member of `org` (its organisation bound on the runtime login), no cache. */
    const resolveAs = async (org: string, workspaceId: string): Promise<string> => {
      const c = new Client({ connectionString: appUrl });
      await c.connect();
      try {
        await c.query('BEGIN');
        await c.query(`SELECT pg_catalog.set_config('rab.organisation_id', $1, true)`, [org]);
        const resolver = new SchemaResolverService({ resolveSchema: async (_id: string, fetch: () => Promise<unknown>) => fetch(), invalidate: async () => undefined } as never);
        await resolver.resolve({ query: async (sql: string, p?: unknown[]) => (await c.query(sql, p as unknown[])).rows } as never, workspaceId);
        return 'resolved';
      } catch (e) {
        return (e as { code?: string }).code ?? 'error';
      } finally {
        await c.query('ROLLBACK').catch(() => undefined);
        await c.end();
      }
    };
    const statusIssues = async () => {
      const c = new Client({ connectionString: appUrl });
      await c.connect();
      try {
        return (await readUpgradeStatus(upgradeSessionOf(c), '0.6.0')).workspaces ?? [];
      } finally {
        await c.end();
      }
    };
    const marker = async (ws: SeededWorkspace) => (await registryOf(admin, ws.id)).migration_error as string | null;

    it('(1) a structural step failed: that workspace 503 (upgrading), the other serves, admin health names it; the next run retries and unblocks', async () => {
      const [a, b] = [await make('d2-a'), await make('d2-b')];
      await adopt([a.id, b.id]);
      let failA = true;
      const structural = cmd('BlockProbe', 100, {
        run: async ({ query, schemaName, workspaceId }) => {
          await query(`ALTER TABLE ${schemaName}.venue ADD COLUMN IF NOT EXISTS d_probe text`);
          if (failA && workspaceId === a.id) throw new Error('structural step failed for a');
        },
        structure: { level: P, fingerprints: {} },
      });
      const reg = { '0-7': [structural] };
      const first = await runner({ workspaceRegistry: reg, workspaceIds: [a.id, b.id] });
      expect(first.failures.map((f) => [f.workspaceId, f.blocked])).toEqual([[a.id, true]]);
      expect(first.blockChanged).toBe(true);
      expect(await marker(a)).toBe(`upgrade-blocked: 0.7.0_BlockProbe_${T0 + 100} (Error)`);
      expect(await marker(b)).toBeNull();
      expect(await resolveAs(a.org, a.id)).toBe('upgrading');
      expect(await resolveAs(b.org, b.id)).toBe(served);
      // Another tenant's member never sees the 503 for a workspace it does not belong to: not found (404), as usual.
      expect(await resolveAs(b.org, a.id)).toBe('registry-missing');
      expect((await statusIssues()).find((w) => w.workspaceId === a.id)).toEqual({ workspaceId: a.id, step: `0.7.0_BlockProbe_${T0 + 100}`, errorClass: 'Error', blocked: true });

      failA = false;
      const second = await runner({ workspaceRegistry: reg, workspaceIds: [a.id, b.id] });
      expect(second.failures).toEqual([]);
      expect(second.blockChanged).toBe(true);
      expect(await marker(a)).toBeNull();
      expect(await resolveAs(a.org, a.id)).toBe(served);
      expect((await rows(a)).slice(-1)[0]).toMatchObject({ name: `0.7.0_BlockProbe_${T0 + 100}`, status: 'completed', attempt: 2 });
      expect((await statusIssues()).find((w) => w.workspaceId === a.id)).toBeUndefined();
    });

    it('(1b) a data step failed AND the structure no longer matches (drift): blocked too', async () => {
      const w = await make('d2-drift');
      await adopt([w.id]);
      await admin.query(`DROP POLICY job_role_tenant ON ${w.schema}.job_role`);
      const out = await runner({ workspaceRegistry: { '0-7': [cmd('DataFails', 101, { run: async () => { throw new Error('data step failed'); } })] }, workspaceIds: [w.id] });
      expect(out.failures.map((f) => f.blocked)).toEqual([true]);
      expect(await resolveAs(w.org, w.id)).toBe('upgrading');
    });

    it('(2) a data-only step failed with a matching structure: served normally, still reported failed (admin health) and retried', async () => {
      const w = await make('d2-data');
      await adopt([w.id]);
      let fail = true;
      const reg = { '0-7': [cmd('DataOnly', 102, { run: async () => { if (fail) throw new Error('data only'); } })] };
      const first = await runner({ workspaceRegistry: reg, workspaceIds: [w.id] });
      expect(first.failures.map((f) => [f.errorClass, f.blocked])).toEqual([['Error', false]]);
      expect(await marker(w)).toBeNull();
      expect(await resolveAs(w.org, w.id)).toBe(served);
      expect((await statusIssues()).find((x) => x.workspaceId === w.id)).toEqual({ workspaceId: w.id, step: `0.7.0_DataOnly_${T0 + 102}`, errorClass: 'Error', blocked: false });
      fail = false;
      await runner({ workspaceRegistry: reg, workspaceIds: [w.id] });
      expect((await rows(w)).slice(-1)[0]).toMatchObject({ name: `0.7.0_DataOnly_${T0 + 102}`, status: 'completed', attempt: 2 });
    });

    it('(P1) a data step fails BEFORE a pending structural step: blocked at level L (503), stays blocked when the data step fails again, unblocked once both pass', async () => {
      const [w, v] = [await make('p1-w'), await make('p1-v')];
      await adopt([w.id, v.id]);
      let failW = true;
      const d1 = cmd('D1First', 120, { run: async ({ workspaceId }) => { if (failW && workspaceId === w.id) throw new Error('d1 fails for w'); } });
      const s21 = cmd('S21Second', 121, { sql: (x) => `ALTER TABLE ${x}.venue ADD COLUMN IF NOT EXISTS d_probe text`, structure: { level: P, fingerprints: {} } });
      const reg = { '0-7': [d1, s21] };
      const first = await runner({ workspaceRegistry: reg, workspaceIds: [w.id, v.id] });
      expect(first.failures.map((f) => [f.workspaceId, f.blocked])).toEqual([[w.id, true]]);
      expect((await registryOf(admin, w.id)).module_version).toBe(L);
      expect((await registryOf(admin, v.id)).module_version).toBe(P);
      expect(await resolveAs(w.org, w.id)).toBe('upgrading');
      expect(await resolveAs(v.org, v.id)).toBe(served);
      // The data step fails again with a structure that matches level L: still blocked (the code needs P).
      const second = await runner({ workspaceRegistry: reg, workspaceIds: [w.id] });
      expect(second.failures.map((f) => f.blocked)).toEqual([true]);
      expect(await resolveAs(w.org, w.id)).toBe('upgrading');
      failW = false;
      const third = await runner({ workspaceRegistry: reg, workspaceIds: [w.id] });
      expect(third.failures).toEqual([]);
      expect((await registryOf(admin, w.id)).module_version).toBe(P);
      expect(await resolveAs(w.org, w.id)).toBe(served);
    });

    it('(3) a refused adoption (drifted, unadopted) is blocked; a migrator message without the prefix never blocks', async () => {
      const w = await make('d3-adopt');
      await admin.query(`DROP POLICY job_role_tenant ON ${w.schema}.job_role`);
      const out = await adopt([w.id]);
      expect(out.failures.map((f) => [f.step, f.blocked])).toEqual([['0.6.0_WorkspaceAdoption', true]]);
      expect(await resolveAs(w.org, w.id)).toBe('upgrading');
      const ok = await make('d3-old-msg');
      await admin.query(`UPDATE core.workspace_schema_registry SET migration_error = 'module v1.020-grant-parity-guards failed (SQLSTATE_55P03)' WHERE workspace_id = $1`, [ok.id]);
      expect(await resolveAs(ok.org, ok.id)).toBe(served);
    });
  });

  it('D6: a structural step that drops an object without declaring mayDrop is refused (UNDECLARED_DROP); declared, it passes', async () => {
    const [a, b] = [await make('drop-a'), await make('drop-b')];
    await adopt([a.id, b.id]);
    const recreate = (s2: string) =>
      `DROP POLICY job_role_tenant ON ${s2}.job_role; ` +
      `CREATE POLICY job_role_tenant ON ${s2}.job_role AS PERMISSIVE FOR ALL TO PUBLIC ` +
      `USING (((organisation_id = core.current_org()) AND (workspace_id = core.current_workspace()))) ` +
      `WITH CHECK (((organisation_id = core.current_org()) AND (workspace_id = core.current_workspace()))); ` +
      `ALTER TABLE ${s2}.venue ADD COLUMN IF NOT EXISTS d_probe text`;
    const undeclared = cmd('DropUndeclared', 110, { sql: recreate, structure: { level: P, fingerprints: {} } });
    const out = await runner({ workspaceRegistry: { '0-7': [undeclared] }, workspaceIds: [a.id] });
    expect(out.failures.map((f) => f.errorClass)).toEqual(['UNDECLARED_DROP']);
    const declared = cmd('DropDeclared', 111, { sql: recreate, structure: { level: P, fingerprints: {}, mayDrop: true } });
    const out2 = await runner({ workspaceRegistry: { '0-7': [declared] }, workspaceIds: [b.id] });
    expect(out2.failures).toEqual([]);
    expect(await fingerprintV2(b)).toBe(level21);
  });

  it('idempotent after a crash between COMMIT and the logbook row: the step re-runs and completes', async () => {
    const w = await make('crash');
    await adopt([w.id]);
    // Simulate: the command committed (column + level P) but its row was never written.
    await admin.query('BEGIN');
    await admin.query(probeColumn.sql!(w.schema));
    await admin.query(`UPDATE core.workspace_schema_registry SET module_version = $2 WHERE workspace_id = $1`, [w.id, P]);
    await admin.query('COMMIT');
    const out = await runner({ workspaceRegistry: { '0-7': [probeColumn] }, workspaceIds: [w.id] });
    expect(out.failures).toEqual([]);
    expect((await rows(w)).slice(1 + REAL.length).map((r) => [r.name, r.status, r.attempt])).toEqual([[`0.7.0_AddProbeColumn_${T0}`, 'completed', 1]]);
    expect(await fingerprintV2(w)).toBe(level21);
  });

  it('from 0.7.0 a workspace without a cursor is refused (NO_CURSOR); --force marks every row forced', async () => {
    const none = await make('nocursor');
    const out = await runner({ workspaceRegistry: { '0-7': [probeColumn] }, workspaceIds: [none.id] });
    expect(out.failures.map((f) => f.errorClass)).toEqual(['NO_CURSOR']);
    expect(await rows(none)).toEqual([]);
    expect(await hasColumn(none, 'venue', 'd_probe')).toBe(false);

    const f = await make('forced');
    await adopt([f.id]);
    await runner({ workspaceRegistry: { '0-7': [probeColumn] }, workspaceIds: [f.id], force: true });
    expect((await rows(f)).slice(1 + REAL.length).map((r) => [r.name, r.forced])).toEqual([[`0.7.0_AddProbeColumn_${T0}`, true]]);
  });

  it('previous-version check: 0.8.0 refuses (65) until every workspace completed 0.7.0\'s last workspace command; --force skips it', async () => {
    // Release 0.8.0 (lead ruling on #353, test restatement): this CI database was built by the 0.8.0 start, so 0.8.0 is
    // already complete in its logbook and the check would pass on that alone ("0.8.0 is already complete"). The instance
    // rows executed by 0.8.0 are hidden for this case and put back exactly afterwards; the rows this case seeds go first.
    const restoreNewerRows = await hideInstanceRowsNewerThan(admin, '0.7.0');
    const seededHere: string[] = [];
    try {
      const [a, b] = [await make('pv-a'), await make('pv-b')];
      await adopt([a.id, b.id]);
      let fail = true;
      const registry = withReal({ '0-7': [probeColumn, cmd('Last07', 1, { run: async ({ workspaceId }) => { if (fail && workspaceId === b.id) throw new Error('b not yet'); } })] });
      await runner({ workspaceRegistry: registry, workspaceIds: [a.id, b.id] });
      // 0.7.0's instance steps completed (seeded here: on this 0.8.0-built database its replayed rows are hidden above, and on a
      // database built with HWS off the cutover step is DEFERRED, not recorded): this case is about workspace steps.
      for (const r of (await admin.query(`INSERT INTO core.upgrade_migration (name, status, attempt, executed_by_version) VALUES ('0.7.0_TypeOrmMigrations', 'completed', 1, '0.7.0') ON CONFLICT DO NOTHING RETURNING id::text AS id`)).rows) seededHere.push(r.id);
      if (!(await admin.query(`SELECT 1 FROM core.upgrade_migration WHERE workspace_id IS NULL AND name = '0.7.0_HwsCutover_1786721540100' AND status = 'completed'`)).rows.length) {
        for (const r of (await admin.query(`INSERT INTO core.upgrade_migration (name, status, attempt, executed_by_version) VALUES ('0.7.0_HwsCutover_1786721540100', 'completed', 1, '0.7.0') ON CONFLICT DO NOTHING RETURNING id::text AS id`)).rows) seededHere.push(r.id);
      }
      const at = (force: boolean) =>
        new UpgradeRun({ codeVersion: '0.8.0', previousVersions: ['0.6.0', '0.7.0'], upgradeFrom: { '0.8.0': ['0.7.0'] }, freshInstallFloor: null /* H140: pre-floor model */, force, log: (l) => lines.push(l), workspaceRegistry: registry, workspaceRunner: { workspaceIds: [a.id, b.id] } }).beforeApply(session, {
          fresh: false,
          attribution: null,
          unrestrictedTarget: true,
        });
      await expect(at(false)).rejects.toBeInstanceOf(UpgradeVersionTooOldError);
      expect((await at(true)).kind).toBe('forced');
      fail = false;
      await runner({ workspaceRegistry: registry, workspaceIds: [a.id, b.id] });
      expect(await at(false)).toMatchObject({ kind: 'continue', from: '0.7.0' });
    } finally {
      if (seededHere.length) await admin.query('DELETE FROM core.upgrade_migration WHERE workspace_id IS NULL AND id::text = ANY ($1::text[])', [seededHere]);
      await restoreNewerRows();
    }
  });
});
