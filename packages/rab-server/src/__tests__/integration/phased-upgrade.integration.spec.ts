import 'reflect-metadata';
import { join } from 'node:path';
import { Client } from 'pg';
import type { MigrationInterface, QueryRunner } from 'typeorm';

import { integrationTestDatabase, integrationTestDatabaseReady } from '../../database/typeorm/core/integration-test-database-gate';
import { STARTUP_EXIT_CODES } from '../../database/owner-login/runtime-db-config';
import { runLockedMigrations } from '../../database/typeorm/scripts/migrate/locked-migration-runner';
import { MIGRATION_LOCK_KEY } from '../../database/typeorm/scripts/migrate/migration-lock';
import { codeMigrationNames, runMigrateOnStart } from '../../database/typeorm/scripts/migrate/owner-login/migrate-on-start';
import { manifestDigest, RELEASE_MANIFESTS, ReleaseManifest } from '../../database/typeorm/scripts/migrate/owner-login/release-floor';
import { selectWorkspaceFingerprintsForServer } from '../../database/typeorm/workspace-schema/v1/expected-fingerprints';
import type { WorkspaceMetadataCacheService } from '../../engine/core-modules/entity-cache/workspace-metadata-cache.service';
import { SchemaResolverService, WorkspaceRoutingError } from '../../engine/core-modules/tenant/schema-resolver.service';
import type { UpgradeCommand } from '../../engine/core-modules/upgrade/upgrade-commands/upgrade-command';
import type { WorkspaceUpgradeCommand } from '../../engine/core-modules/upgrade/upgrade-commands/workspace-upgrade-command';
import { UPGRADE_COMMANDS, WORKSPACE_UPGRADE_COMMANDS } from '../../engine/core-modules/upgrade/upgrade-commands/registry';
import { upgradeSessionOf } from '../../engine/core-modules/upgrade/upgrade-migration.service';
import { commandStepName, workspaceCommandsForVersion } from '../../engine/core-modules/upgrade/upgrade-sequence';
import { CREWFLOW_PREVIOUS_VERSIONS } from '../../engine/core-modules/upgrade/upgrade-version';
import { WorkspaceCommandRunner } from '../../engine/core-modules/upgrade/workspace-command-runner';
import { codeWorkspaceStructureLevel } from '../../engine/core-modules/upgrade/workspace-structure-level';
import { withCutoverInactive } from './helpers/hws-fixtures';
import { captureInstanceRows, dropWorkspaceSchema, FROZEN_TEMPLATE_REGISTRY, hideInstanceRowsNewerThan, provisionTypeScript, registryOf, SeededWorkspace, seedWorkspace, workspaceRegistryBefore } from './helpers/workspace-fixtures';

/**
 * H83 (owner decision 2026-12-26 18:20, option B): the PHASED 0.8.0 start on a database that completed 0.6.0, over the
 * never-published 0.7.0, through the REAL locked start (runMigrateOnStart -> runLockedMigrations, owner-login apply path, one
 * locked session) on a real, disposable database. The pure version is upgrade-phased-start.spec.ts; the published-image walk
 * (R254 -> published 0.6.0 -> this code, real HWS cutover and real data) is the upgrade-with-data harness (U1).
 *
 * The shared CI database already carries every migration of this code, so the phased boundary here is a TEST manifest (the
 * testUpgrade seam's releaseManifests / unpublishedManifests): this code's chain plus a probe migration P1, and a second probe
 * migration P2 after it. 0.7.0's instance step is a PROBE cutover (the real one needs HWS on and a verified backup); 0.8.0's
 * instance step is a probe too (the real organisation backfills would touch every organisation of the shared database). The
 * workspace steps are this code's REAL 0.7.0 (levels 23-27) and 0.8.0 (levels 28-31) commands, each release followed by one
 * structure-neutral probe that records when it ran. Proves, through the real runner:
 *   A. one start from 0.6.0: P1 -> 0.7.0_TypeOrmMigrations -> the cutover (P2 NOT applied yet) -> 0.7.0's workspace steps ->
 *      P2 -> 0.8.0_TypeOrmMigrations -> 0.8.0's step -> 0.8.0's workspace steps; exit 0; 0.7.0's rows executed by 0.8.0; the
 *      workspace at this code's structure level and served; a further start runs nothing;
 *   B1. the cutover FAILS: 66, the refusal names the step and the fix-and-restart path, P1 applied, P2 NOT applied, no 0.8.0 row;
 *   B2. --force does not get past it (a deliberate departure from --force's usual "serve degraded"): 66 again, P2 NOT applied;
 *   B3. the cutover completes, a 0.7.0 WORKSPACE step fails: 66, P2 NOT applied, the workspace blocked (503 'upgrading');
 *   B4. fixed: the start resumes at that workspace step, then P2 and 0.8.0's steps; exit 0; the workspace served again.
 * Self-sufficient on the shared database: the instance rows named 0.7.0_* / 0.8.0_* and those executed by a version newer than
 * 0.6.0 are captured, hidden for this file and put back exactly in afterAll; P1 / P2 are removed from core.migrations; the
 * workspaces created here are removed. No schema, role or grant SQL: the fixture statements are those of
 * cross-upgrade-resume.integration.spec.ts.
 */
jest.setTimeout(300_000);

const RUN = integrationTestDatabaseReady();
const describeIfDb = RUN ? describe : describe.skip;
const SFX = Math.random().toString(36).replace(/[^a-z]/g, '').slice(0, 6) || 'x';
const LOCK = MIGRATION_LOCK_KEY.toString();
const T0 = 1786996100000;
const P1_NAME = 'PhasedUpgradeProbeBoundary1799999990101';
const P2_NAME = 'PhasedUpgradeProbeAfter1799999990102';
const CUTOVER = commandStepName('0.7.0', { name: 'ProbePhasedHwsCutover', timestamp: T0 + 1 });
const OWN080 = commandStepName('0.8.0', { name: 'ProbePhasedOwn080', timestamp: T0 + 4 });
const WS07 = commandStepName('0.7.0', { name: 'ProbePhasedWs07', timestamp: T0 + 2 });
const WS08 = commandStepName('0.8.0', { name: 'ProbePhasedWs08', timestamp: T0 + 3 });
/** 0.6.0's workspace registry (a 0.6.0 runner's code structure level), as patch-release-upgrade / cross-upgrade-resume. */
const W06 = workspaceRegistryBefore('0.7.0');
/** A LIKE pattern that matches `s` literally (backslash is LIKE's default escape character). */
const likeLiteral = (s: string): string => s.replace(/[\\%_]/g, (c) => `\\${c}`);
const MIGRATIONS_GLOB = join(__dirname, '..', '..', 'database', 'typeorm', 'core', 'migrations', '*.{ts,js}');
/** Test-only diagnostic helper (as cross-upgrade-resume): no connection URL or password-like value is ever printed. */
const redactDiagnostic = (l: string): string =>
  l
    .replace(/([a-z][a-z0-9+.-]*):\/\/[^\s'"`]+/gi, '$1://<redacted>')
    .replace(/(password|passwd|pwd|secret|token|api[_-]?key)(\s*[=:]\s*)[^\s,;'"`]+/gi, '$1$2<redacted>');
/** What ran, in order: the probe migrations, the probe instance commands and the probe workspace commands. */
const events: string[] = [];

/** The test boundary manifest: this code's chain (run order) plus P1, exactly as release-floor.ts records a release. */
const RX_NAMES = [...codeMigrationNames(), P1_NAME];
const RX: ReleaseManifest = { id: 'RX', refs: ['test: phased-upgrade.integration.spec.ts'], count: RX_NAMES.length, last: P1_NAME, sha256: manifestDigest(RX_NAMES), names: RX_NAMES };

describeIfDb('H83: the phased 0.8.0 start on a 0.6.0 database, through the real locked start (integration)', () => {
  const { adminUrl, appUrl } = RUN ? integrationTestDatabase() : ({} as never);
  let admin: Client;
  const created: SeededWorkspace[] = [];
  const seeded: string[] = [];
  let restoreCutover: (() => Promise<void>) | undefined;
  let restoreInstanceRows: (() => Promise<void>) | undefined;
  let restoreNewerRows: (() => Promise<void>) | undefined;
  const lines: string[] = [];
  let seq = 0;
  let cutoverFails = false;
  let ws07Fails = false;

  const applied = async (name: string, q: (sql: string, params: unknown[]) => Promise<unknown>) => {
    const r = (await q('SELECT EXISTS (SELECT 1 FROM core.migrations WHERE name = $1) AS applied', [name])) as Array<{ applied: boolean }> | { rows: Array<{ applied: boolean }> };
    const rows = Array.isArray(r) ? r : r.rows;
    return rows[0]?.applied === true;
  };
  const isApplied = (name: string) => applied(name, (sql, params) => admin.query(sql, params));

  const probeCutover: UpgradeCommand = {
    name: 'ProbePhasedHwsCutover',
    timestamp: T0 + 1,
    run: async (ctx) => {
      events.push(`cutover(P1=${await applied(P1_NAME, ctx.query)}, P2=${await applied(P2_NAME, ctx.query)})`);
      if (cutoverFails) throw Object.assign(new Error('probe cutover refused: no verified backup'), { name: 'HwsCutoverRefused' });
    },
  };
  const probeOwn080: UpgradeCommand = {
    name: 'ProbePhasedOwn080',
    timestamp: T0 + 4,
    run: async (ctx) => {
      events.push(`own080(P2=${await applied(P2_NAME, ctx.query)})`);
    },
  };
  const probeWs07: WorkspaceUpgradeCommand = {
    kind: 'workspace',
    name: 'ProbePhasedWs07',
    timestamp: T0 + 2,
    run: async ({ query, schemaName }) => {
      await query(`SELECT count(*) FROM ${schemaName}.venue`);
      events.push('ws07');
      if (ws07Fails) throw new Error('probe 0.7.0 workspace step: not yet');
    },
  };
  const probeWs08: WorkspaceUpgradeCommand = {
    kind: 'workspace',
    name: 'ProbePhasedWs08',
    timestamp: T0 + 3,
    run: async ({ query, schemaName }) => {
      await query(`SELECT count(*) FROM ${schemaName}.venue`);
      events.push('ws08');
    },
  };
  const REGISTRY: Record<string, readonly UpgradeCommand[]> = { ...UPGRADE_COMMANDS, '0-7': [probeCutover], '0-8': [probeOwn080] };
  const WS_REGISTRY: Record<string, readonly WorkspaceUpgradeCommand[]> = {
    ...WORKSPACE_UPGRADE_COMMANDS,
    '0-7': [...(WORKSPACE_UPGRADE_COMMANDS['0-7'] ?? []), probeWs07],
    '0-8': [...(WORKSPACE_UPGRADE_COMMANDS['0-8'] ?? []), probeWs08],
  };

  class PhasedProbeBoundary implements MigrationInterface {
    name = P1_NAME;
    async up(queryRunner: QueryRunner): Promise<void> {
      events.push('P1');
      await queryRunner.query('SELECT 1');
    }
    async down(): Promise<void> {
      // nothing to undo
    }
  }
  class PhasedProbeAfter implements MigrationInterface {
    name = P2_NAME;
    async up(queryRunner: QueryRunner): Promise<void> {
      events.push('P2');
      await queryRunner.query('SELECT 1');
    }
    async down(): Promise<void> {
      // nothing to undo
    }
  }

  const make = async (n: string): Promise<SeededWorkspace> => {
    seq += 1;
    const ws = await seedWorkspace(admin, `ph-${n}-${SFX}-${String.fromCharCode(97 + seq)}`);
    created.push(ws);
    expect(await provisionTypeScript(adminUrl, ws, { workspaceRegistry: FROZEN_TEMPLATE_REGISTRY })).toBe('READY');
    return ws;
  };
  /** Adoption on 0.6.0 + this code's real 0.6.0 workspace commands: the workspace has finished 0.6.0. */
  const finish060 = async (ws: SeededWorkspace) => {
    // As cross-upgrade-resume: the one runtime login, holding the migration lock (released before any real locked start).
    const c = new Client({ connectionString: appUrl });
    await c.connect();
    try {
      await c.query('SELECT pg_advisory_lock($1::bigint)', [LOCK]);
      const r = await new WorkspaceCommandRunner({ codeVersion: '0.6.0', versions: ['0.4.0', '0.5.0'], force: false, adopt: true, log: (l) => lines.push(l), workspaceRegistry: W06, workspaceIds: [ws.id] }).run(
        upgradeSessionOf(c),
      );
      expect(r.failures).toEqual([]);
    } finally {
      await c.query('SELECT pg_advisory_unlock($1::bigint)', [LOCK]).catch(() => undefined);
      await c.end();
    }
  };
  const instanceRows = async (name: string) =>
    (
      await admin.query(`SELECT status, attempt, executed_by_version AS v, forced FROM core.upgrade_migration WHERE workspace_id IS NULL AND name = $1 ORDER BY attempt`, [name])
    ).rows as Array<{ status: string; attempt: number; v: string; forced: boolean }>;
  const workspaceRows = async (ws: SeededWorkspace, pattern: string) =>
    (
      await admin.query(`SELECT name, status, attempt, executed_by_version AS v FROM core.upgrade_migration WHERE workspace_id = $1 AND name LIKE $2 ORDER BY created_at, attempt`, [ws.id, pattern])
    ).rows as Array<{ name: string; status: string; attempt: number; v: string }>;
  const dropOwnInstanceRows = () => admin.query(`DELETE FROM core.upgrade_migration WHERE workspace_id IS NULL AND (name LIKE '0.7.0\\_%' OR name LIKE '0.8.0\\_%')`);
  const dropProbeMigrations = async () => {
    for (const name of [P1_NAME, P2_NAME]) await admin.query('DELETE FROM core.migrations WHERE name = $1', [name]);
  };
  /** The resolver every API / Worker workspace bind passes through (cache stubbed to "always ask Postgres"), as cross-upgrade-resume. */
  const resolveAs = async (ws: SeededWorkspace): Promise<string> => {
    const cache = { resolveSchema: (_id: string, fetch: () => Promise<unknown>) => fetch(), invalidate: async () => undefined } as unknown as WorkspaceMetadataCacheService;
    const c = new Client({ connectionString: appUrl });
    await c.connect();
    try {
      await c.query('BEGIN');
      await c.query(`SELECT set_config('rab.organisation_id', $1, true), set_config('rab.workspace_id', $2, true)`, [ws.org, ws.id]);
      const manager = { query: (sql: string, params?: unknown[]) => c.query(sql, params).then((r) => r.rows) } as never;
      try {
        return await new SchemaResolverService(cache).resolve(manager, ws.id);
      } catch (error) {
        return error instanceof WorkspaceRoutingError ? `refused:${error.code}` : `error:${(error as Error).name}`;
      }
    } finally {
      await c.query('ROLLBACK').catch(() => undefined);
      await c.end();
    }
  };

  let startFrom = 0;
  const explainOutcome = (result: { outcome: string; reason: string }, expected: string) => {
    if (result.outcome === expected) return;
    // eslint-disable-next-line no-console
    console.log([`[diagnostic] outcome ${result.outcome} (expected ${expected}): ${redactDiagnostic(result.reason)}`, ...lines.slice(startFrom).map(redactDiagnostic)].join('\n'));
  };
  /** The real migrate-on-start child as a 0.8.0 image with the shipped release history; the seams add only the probes and RX. */
  const start080 = async (ws: SeededWorkspace, force = false) => {
    startFrom = lines.length;
    events.length = 0;
    const env: NodeJS.ProcessEnv = { PATH: process.env.PATH, NODE_ENV: 'test', PG_DATABASE_URL: appUrl, CREWFLOW_MIGRATE_ON_START: 'true' };
    if (process.platform === 'win32' && process.env.SystemRoot) env.SystemRoot = process.env.SystemRoot;
    return runMigrateOnStart(
      { migrationApprovalMode: 'none' },
      {
        env,
        log: (l) => lines.push(l),
        cacheFlush: async () => undefined,
        ...(force ? { upgradeForce: true as const } : {}),
        // No upgradeFrom: the shipped lists ('0.8.0': ['0.6.0']) and the shipped never-published list (['0.7.0']).
        testUpgrade: { codeVersion: '0.8.0', previousVersions: CREWFLOW_PREVIOUS_VERSIONS, registry: REGISTRY, unpublishedManifests: { '0.7.0': 'RX' }, releaseManifests: [...RELEASE_MANIFESTS, RX] },
        testWorkspace: { registry: WS_REGISTRY, workspaceIds: [ws.id] },
        runner: (options) =>
          runLockedMigrations({ ...options, dataSourceOverrides: { ...options.dataSourceOverrides, migrations: [MIGRATIONS_GLOB, PhasedProbeBoundary, PhasedProbeAfter] } }),
      },
    );
  };
  const since = () => lines.slice(startFrom);

  beforeAll(async () => {
    admin = new Client({ connectionString: adminUrl });
    await admin.connect();
    await selectWorkspaceFingerprintsForServer(async (sql) => (await admin.query(sql)).rows);
    // A 0.6.0 database has no cutover yet (as cross-upgrade-resume): the sentinel is lifted for this file, restored in afterAll.
    restoreCutover = await withCutoverInactive({ query: async (sql: string, params?: unknown[]) => (await admin.query(sql, params as unknown[])).rows });
    // The CI database was built by this code's start: its 0.7.0 / 0.8.0 rows (and every row executed by 0.7.0 or later) are
    // captured and hidden for this file, so the logbook is a completed 0.6.0's; all are put back exactly in afterAll.
    restoreInstanceRows = await captureInstanceRows(admin, ['0.7.0\\_%', '0.8.0\\_%']);
    await dropOwnInstanceRows();
    restoreNewerRows = await hideInstanceRowsNewerThan(admin, '0.6.0');
    const [latest] = (
      await admin.query(`SELECT status, attempt FROM core.upgrade_migration WHERE name = '0.6.0_TypeOrmMigrations' AND workspace_id IS NULL ORDER BY attempt DESC LIMIT 1`)
    ).rows as Array<{ status: string; attempt: number }>;
    if (latest?.status !== 'completed') {
      const r = await admin.query(
        `INSERT INTO core.upgrade_migration (name, status, attempt, executed_by_version, is_initial) VALUES ('0.6.0_TypeOrmMigrations', 'completed', $1, '0.6.0', false) RETURNING id`,
        [(latest?.attempt ?? 0) + 1],
      );
      seeded.push(String(r.rows[0].id));
    }
    await dropProbeMigrations();
  });

  afterAll(async () => {
    try {
      await dropProbeMigrations().catch(() => undefined);
      await dropOwnInstanceRows().catch(() => undefined);
      await restoreInstanceRows?.();
      await restoreNewerRows?.();
      for (const id of seeded) await admin.query('DELETE FROM core.upgrade_migration WHERE id = $1', [id]).catch(() => undefined);
      for (const ws of created) {
        await admin.query('DELETE FROM core.upgrade_migration WHERE workspace_id = $1', [ws.id]).catch(() => undefined);
        await dropWorkspaceSchema(admin, ws.schema).catch(() => undefined);
        await admin.query(`UPDATE core.workspace_schema_registry SET status = 'FAILED', migration_error = NULL, module_version = LEAST(module_version, 20) WHERE workspace_id = $1`, [ws.id]).catch(() => undefined);
        await admin.query('DELETE FROM core.manager_workspace WHERE id = $1', [ws.id]).catch(() => undefined);
      }
    } finally {
      try {
        await restoreCutover?.();
      } finally {
        await admin?.end();
      }
    }
  });

  it('the test boundary is this code chain plus P1 (RX), and P2 is after it; neither probe is applied yet', async () => {
    expect(RX.names.slice(0, -1)).toEqual(codeMigrationNames());
    expect(await isApplied(P1_NAME)).toBe(false);
    expect(await isApplied(P2_NAME)).toBe(false);
    expect(await instanceRows('0.7.0_TypeOrmMigrations')).toEqual([]);
  });

  describe('A. one start from a completed 0.6.0', () => {
    let a: SeededWorkspace;
    beforeAll(async () => {
      a = await make('one');
      await finish060(a);
    });

    it('runs P1 -> 0.7.0 cutover -> 0.7.0 workspace steps -> P2 -> 0.8.0 steps, in one locked start (exit 0)', async () => {
      const result = await start080(a);
      explainOutcome(result, 'ok');
      expect([result.outcome, STARTUP_EXIT_CODES[result.outcome]]).toEqual(['ok', 0]);
      expect(events).toEqual(['P1', 'cutover(P1=true, P2=false)', 'ws07', 'P2', 'own080(P2=true)', 'ws08']);
      expect(since().some((l) => /phased start over the never-published 0\.7\.0: migrations up to PhasedUpgradeProbeBoundary1799999990101 \(RX\)/.test(l))).toBe(true);
      expect(since().some((l) => l.includes('phased apply: every migration up to 1799999990101 is applied'))).toBe(true);
      expect(result.upgrade?.phased).toMatchObject({ minor: '0.7.0', manifest: 'RX', upToTimestamp: 1799999990101, between: 'done' });
      // 0.7.0's steps under their own names, executed by 0.8.0 (no row of a 0.7.0 image exists).
      expect(await instanceRows('0.7.0_TypeOrmMigrations')).toEqual([{ status: 'completed', attempt: 1, v: '0.8.0', forced: false }]);
      expect(await instanceRows(CUTOVER)).toEqual([{ status: 'completed', attempt: 1, v: '0.8.0', forced: false }]);
      expect(await instanceRows('0.8.0_TypeOrmMigrations')).toEqual([{ status: 'completed', attempt: 1, v: '0.8.0', forced: false }]);
      expect(await instanceRows(OWN080)).toEqual([{ status: 'completed', attempt: 1, v: '0.8.0', forced: false }]);
      // Every 0.7.0 workspace step (the real levels 23-27, then the probe) completed, then every 0.8.0 one.
      const ws07 = await workspaceRows(a, '0.7.0\\_%');
      expect(ws07.map((r) => r.name)).toEqual(workspaceCommandsForVersion('0.7.0', WS_REGISTRY).map((c) => commandStepName('0.7.0', c)));
      expect(ws07.every((r) => r.status === 'completed' && r.v === '0.8.0')).toBe(true);
      expect(ws07[ws07.length - 1]?.name).toBe(WS07);
      const ws08 = await workspaceRows(a, '0.8.0\\_%');
      expect(ws08.map((r) => r.name)).toEqual(workspaceCommandsForVersion('0.8.0', WS_REGISTRY).map((c) => commandStepName('0.8.0', c)));
      expect(ws08.every((r) => r.status === 'completed' && r.v === '0.8.0')).toBe(true);
      expect(ws08[ws08.length - 1]?.name).toBe(WS08);
      expect((await registryOf(admin, a.id))?.module_version).toBe(codeWorkspaceStructureLevel());
      expect(await resolveAs(a)).toBe(a.schema);
    });

    it('a further start is an ordinary one: nothing pending, nothing runs, nothing recorded', async () => {
      const result = await start080(a);
      explainOutcome(result, 'ok');
      expect([result.outcome, STARTUP_EXIT_CODES[result.outcome]]).toEqual(['ok', 0]);
      expect(events).toEqual([]);
      expect(result.upgrade?.phased ?? null).toBeNull();
      expect(result.upgrade?.recorded).toEqual([]);
    });

    afterAll(async () => {
      // Back to a completed 0.6.0 for B (the probes unapplied, this file's 0.7.0 / 0.8.0 instance rows removed).
      await dropProbeMigrations();
      await dropOwnInstanceRows();
    });
  });

  describe('B. a failed 0.7.0 step stops the start before the later migrations, also under --force; the next start resumes', () => {
    let b: SeededWorkspace;
    beforeAll(async () => {
      b = await make('two');
      await finish060(b);
    });
    afterAll(() => {
      cutoverFails = false;
      ws07Fails = false;
    });

    it('B1. the cutover fails: 66, the refusal names the step and what to do, P1 applied, P2 NOT applied, no 0.8.0 row', async () => {
      cutoverFails = true;
      const result = await start080(b);
      explainOutcome(result, 'migrationFailed');
      expect([result.outcome, STARTUP_EXIT_CODES[result.outcome]]).toEqual(['migrationFailed', 66]);
      expect(result.failedMigration ?? null).toBeNull();
      expect(events).toEqual(['P1', 'cutover(P1=true, P2=false)']);
      const refusal = since().find((l) => /FAILED \(migrationFailed\): MinorReleaseResumeFailedError: /.test(l)) ?? '';
      expect(refusal).toContain(`${CUTOVER} failed (attempt 1, recorded)`);
      expect(refusal).toContain('the migrations after PhasedUpgradeProbeBoundary1799999990101 were NOT applied');
      expect(refusal).toContain(`Fix the cause of ${CUTOVER}`);
      expect(refusal).toContain('start 0.8.0 again: it resumes at this step');
      expect(refusal).toContain('Do not use --force to get past it');
      // The operator line says what was and was not applied (P1 was, by this start), never "before any migration".
      expect(since().some((l) => l.startsWith(`ERROR: the never-published 0.7.0's step ${CUTOVER} (attempt 1) failed after the migrations up to RX's boundary were applied; the later migrations were NOT applied`))).toBe(true);
      expect(since().some((l) => l.includes('before any migration of this start'))).toBe(false);
      expect(await isApplied(P1_NAME)).toBe(true);
      expect(await isApplied(P2_NAME)).toBe(false);
      expect(await instanceRows(CUTOVER)).toEqual([{ status: 'failed', attempt: 1, v: '0.8.0', forced: false }]);
      expect(await instanceRows('0.8.0_TypeOrmMigrations')).toEqual([]);
      expect(await workspaceRows(b, '0.7.0\\_%')).toEqual([]);
    });

    it('B2. --force does not get past it (deliberate departure from --force serving degraded): 66 again, P2 NOT applied', async () => {
      const result = await start080(b, true);
      explainOutcome(result, 'migrationFailed');
      expect([result.outcome, STARTUP_EXIT_CODES[result.outcome]]).toEqual(['migrationFailed', 66]);
      expect(events).toEqual(['cutover(P1=true, P2=false)']);
      const refusal = since().find((l) => /FAILED \(migrationFailed\): MinorReleaseResumeFailedError: /.test(l)) ?? '';
      expect(refusal).toContain('(also under --force: the cutover cannot run after them)');
      expect(await isApplied(P2_NAME)).toBe(false);
      expect((await instanceRows(CUTOVER)).map((r) => [r.status, r.attempt, r.v])).toEqual([
        ['failed', 1, '0.8.0'],
        ['failed', 2, '0.8.0'],
      ]);
      expect(await instanceRows('0.8.0_TypeOrmMigrations')).toEqual([]);
    });

    it('B3. the cutover completes, a 0.7.0 WORKSPACE step fails: 66, P2 NOT applied, the workspace blocked (upgrading)', async () => {
      cutoverFails = false;
      ws07Fails = true;
      const result = await start080(b);
      explainOutcome(result, 'migrationFailed');
      expect([result.outcome, STARTUP_EXIT_CODES[result.outcome]]).toEqual(['migrationFailed', 66]);
      expect(events).toEqual(['cutover(P1=true, P2=false)', 'ws07']);
      const refusal = since().find((l) => /FAILED \(migrationFailed\): MinorReleaseResumeFailedError: /.test(l)) ?? '';
      expect(refusal).toContain(`first: ${b.id} at ${WS07}`);
      expect(refusal).toContain('start 0.8.0 again: it resumes at this step');
      expect(await isApplied(P2_NAME)).toBe(false);
      expect((await instanceRows(CUTOVER)).slice(-1).map((r) => [r.status, r.attempt, r.v])).toEqual([['completed', 3, '0.8.0']]);
      expect((await workspaceRows(b, likeLiteral(WS07))).map((r) => [r.status, r.attempt, r.v])).toEqual([['failed', 1, '0.8.0']]);
      expect(await workspaceRows(b, '0.8.0\\_%')).toEqual([]);
      expect(await instanceRows('0.8.0_TypeOrmMigrations')).toEqual([]);
      expect(await resolveAs(b)).toBe('refused:upgrading');
    });

    it('B4. fixed: resumes at that workspace step, then P2 and 0.8.0 (exit 0); the workspace is served again', async () => {
      ws07Fails = false;
      const result = await start080(b);
      explainOutcome(result, 'ok');
      expect([result.outcome, STARTUP_EXIT_CODES[result.outcome]]).toEqual(['ok', 0]);
      expect(events).toEqual(['ws07', 'P2', 'own080(P2=true)', 'ws08']);
      expect(await isApplied(P2_NAME)).toBe(true);
      expect((await workspaceRows(b, likeLiteral(WS07))).map((r) => [r.status, r.attempt, r.v])).toEqual([
        ['failed', 1, '0.8.0'],
        ['completed', 2, '0.8.0'],
      ]);
      expect(await instanceRows('0.8.0_TypeOrmMigrations')).toEqual([{ status: 'completed', attempt: 1, v: '0.8.0', forced: false }]);
      expect((await workspaceRows(b, '0.8.0\\_%')).every((r) => r.status === 'completed')).toBe(true);
      expect((await registryOf(admin, b.id))?.module_version).toBe(codeWorkspaceStructureLevel());
      expect(await resolveAs(b)).toBe(b.schema);
    });
  });
});
