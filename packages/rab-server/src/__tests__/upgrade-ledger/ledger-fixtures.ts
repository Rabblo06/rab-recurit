/**
 * B2 tests: disposable per-case databases on the test cluster (the release-floor.integration.spec.ts pattern), R254 / R256
 * migration histories, the synthetic seed and the before/after facts of the deploy-order suite (read-only reuse of
 * packages/rab-docker/deploy-order-tests/seed-organisations.sql and data-facts.sql, owned by agent A2).
 *
 * Every database this module creates matches DB_NAME_RE and is dropped by dropAll(). The admin URL is the disposable
 * cluster's superuser (fixtures only); the owner URL is crewflow_owner (what the start path connects as). No URL is logged.
 */
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

import { Client } from 'pg';

import { CORE_WORKSPACE_COPY_TABLES } from '../../database/typeorm/core/drop-core-workspace-copies-sql';
import { deployPrepare } from '../../database/typeorm/scripts/deploy-prepare';
import { GuardedTarget, LockedMigrationOptions, runLockedMigrations } from '../../database/typeorm/scripts/migrate/locked-migration-runner';
import { MigrateOnStartResult, runMigrateOnStart } from '../../database/typeorm/scripts/migrate/owner-login/migrate-on-start';
import { provisionWorkspaceSchema } from '../../database/typeorm/workspace-schema/provision-workspace-schema';
import { selectWorkspaceFingerprintsForServer } from '../../database/typeorm/workspace-schema/v1/expected-fingerprints';
import { createHwsCutoverCommand, HWS_CUTOVER_CORE_COPIES_SQL, HWS_CUTOVER_NAME } from '../../engine/core-modules/upgrade/upgrade-commands/0-7/hws-cutover';
import { UPGRADE_COMMANDS, WORKSPACE_UPGRADE_COMMANDS } from '../../engine/core-modules/upgrade/upgrade-commands/registry';
import type { UpgradeCommand } from '../../engine/core-modules/upgrade/upgrade-commands/upgrade-command';
import type { WorkspaceUpgradeCommand } from '../../engine/core-modules/upgrade/upgrade-commands/workspace-upgrade-command';
import { lastStepOfVersion } from '../../engine/core-modules/upgrade/upgrade-sequence';
import { LEDGER_SELECT_SQL, LedgerRow, withDatabase } from './ledger-contract';

export const REPO_ROOT = join(__dirname, '..', '..', '..', '..', '..');
const MIGRATIONS_DIR = join(__dirname, '..', '..', 'database', 'typeorm', 'core', 'migrations');
const DEPLOY_ORDER_TESTS = join(REPO_ROOT, 'packages', 'rab-docker', 'deploy-order-tests');

/** The last migration of each release (release-floor.ts RELEASE_MANIFESTS). */
export const R254_LAST = 1786721430000;
export const R256_LAST = 1786721450000;
/**
 * Release 0.7.0: the last migration 0.6.0 ships (MetadataVersionState1786721560000, main 6564e74d; the C3 functions,
 * HwsCutoverCopyFunctions1786721540000, merged while the version was still 0.6.0; the step is registered by 0.7.0). A
 * "0.6.0-complete" template holds every migration through it.
 */
export const V060_LAST = 1786721560000;
export const V060 = '0.6.0';
/**
 * Release 0.8.0: the last migration 0.7.0 ships (WorkspacePayrollRunTransitionGuard1786723510000, #370). 0.8.0's own core
 * migrations start at AttendanceBreaksReceipts1786723520000. A "0.7.0-complete" template holds every migration through it.
 */
export const V070_LAST = 1786723510000;
export const V070 = '0.7.0';
/**
 * Release 0.7.0 as it was published: its version, the published list before it, its reviewed upgrade-from entry
 * (upgrade-version.ts), and the instance and workspace registries up to 0-7 (0.8.0's bundles are not 0.7.0's).
 */
const throughMinor7 = <T>(r: Readonly<Record<string, readonly T[]>>): Record<string, readonly T[]> =>
  Object.fromEntries(Object.entries(r).filter(([k]) => /^0-[0-7]$/.test(k)));
export const RELEASE_070 = {
  codeVersion: V070,
  previousVersions: ['0.4.0', '0.5.0', '0.6.0'] as readonly string[],
  upgradeFrom: { '0.7.0': ['0.6.0'] } as Readonly<Record<string, readonly string[]>>,
  registry: throughMinor7(UPGRADE_COMMANDS),
  workspaceRegistry: throughMinor7(WORKSPACE_UPGRADE_COMMANDS),
};

/** A release pinned for an in-process start (Cluster.startAs). */
export interface PinnedRelease {
  codeVersion: string;
  previousVersions: readonly string[];
  upgradeFrom: Readonly<Record<string, readonly string[]>>;
  registry: Readonly<Record<string, readonly UpgradeCommand[]>>;
  workspaceRegistry: Readonly<Record<string, readonly WorkspaceUpgradeCommand[]>>;
  /** The last migration timestamp the release ships; every code migration when omitted. */
  lastMigration?: number;
}

/**
 * Review R1 of c6b9e86cb: a hypothetical hotfix 0.8.1 of the code (the same instance and workspace registries and migrations
 * as 0.8.0; 0.8.0 published before it), for the "failed fresh 0.8.0 install, then the documented hotfix start" case.
 */
export const RELEASE_081: PinnedRelease = {
  codeVersion: '0.8.1',
  previousVersions: ['0.4.0', '0.5.0', '0.6.0', '0.7.0', '0.8.0'],
  upgradeFrom: { '0.7.0': ['0.6.0'], '0.8.0': ['0.7.0'] },
  registry: UPGRADE_COMMANDS,
  workspaceRegistry: WORKSPACE_UPGRADE_COMMANDS,
};

const DB_NAME_RE = /^b2_ledger_[0-9a-f]{8}_[a-z0-9]+$/;

export function qi(name: string): string {
  if (!DB_NAME_RE.test(name)) throw new Error('not a database this spec creates');
  return `"${name}"`;
}

export function filesThrough(lastTimestamp: number): string[] {
  return readdirSync(MIGRATIONS_DIR)
    .filter((f) => /^\d{13}-[^.]+\.(ts|js)$/.test(f) && Number(f.slice(0, 13)) <= lastTimestamp)
    .map((f) => join(MIGRATIONS_DIR, f));
}

/** psql meta-commands (`\set ...`) removed: the files are run over the wire protocol (simple query, several statements). */
function sqlFile(name: string): string {
  return readFileSync(join(DEPLOY_ORDER_TESTS, name), 'utf8')
    .split('\n')
    .filter((l) => !l.startsWith('\\'))
    .join('\n');
}

export class Cluster {
  readonly created: string[] = [];
  constructor(
    readonly ownerUrl: string,
    readonly adminUrl: string,
    readonly runId: string,
  ) {}

  dbName(kind: string): string {
    return `b2_ledger_${this.runId}_${kind}`;
  }

  async admin<T = Record<string, unknown>>(db: string, sql: string, params: unknown[] = []): Promise<T[]> {
    const c = new Client({ connectionString: withDatabase(this.adminUrl, db), application_name: 'b2-ledger-spec' });
    await c.connect();
    try {
      return (await c.query(sql, params)).rows as T[];
    } finally {
      await c.end();
    }
  }

  /** Several statements in one simple-protocol round trip; returns the LAST result's rows. */
  async adminScript(db: string, sql: string): Promise<Record<string, unknown>[]> {
    const c = new Client({ connectionString: withDatabase(this.adminUrl, db), application_name: 'b2-ledger-spec' });
    await c.connect();
    try {
      const r = (await c.query(sql)) as unknown;
      const list = Array.isArray(r) ? r : [r];
      return (list[list.length - 1] as { rows: Record<string, unknown>[] }).rows;
    } finally {
      await c.end();
    }
  }

  async assertDisposable(): Promise<void> {
    const [row] = await this.admin<{ marker: string | null; superuser: boolean }>(
      'postgres',
      "SELECT current_setting('crewflow.disposable_cluster', true) AS marker, (SELECT rolsuper FROM pg_roles WHERE rolname = current_user) AS superuser",
    );
    if (row?.marker !== 'on' || !row.superuser) throw new Error('refusing: the test admin URL (TEST_DATABASE_ADMIN_URL, or the deprecated TEST_DATABASE_URL_UNPOOLED) is not the superuser of a disposable cluster');
  }

  async createDatabase(db: string, template?: string): Promise<void> {
    if (template) await this.admin('postgres', 'SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = $1 AND pid <> pg_backend_pid()', [template]);
    // sql-injection-reviewed: db and template pass qi() (this module's own name pattern only)
    await this.admin('postgres', `CREATE DATABASE ${qi(db)}${template ? ` TEMPLATE ${qi(template)}` : ''}`);
    this.created.push(db);
    // sql-injection-reviewed: db passes qi()
    await this.admin('postgres', `ALTER DATABASE ${qi(db)} SET crewflow.disposable_test_database = 'true'`);
    // sql-injection-reviewed: db passes qi() (the provider grant of 01-crewflow-owner.sql, per database)
    await this.admin(db, `GRANT CONNECT, CREATE, TEMPORARY ON DATABASE ${qi(db)} TO crewflow_owner WITH GRANT OPTION`);
  }

  async dropAll(): Promise<void> {
    for (const db of [...this.created].reverse()) {
      // sql-injection-reviewed: db passes qi()
      await this.admin('postgres', `DROP DATABASE IF EXISTS ${qi(db)} WITH (FORCE)`).catch(() => undefined);
    }
  }

  /** An owner-login install of exactly the migrations up to `last` (R254 or R256), as the release-floor spec builds it. */
  async buildRelease(db: string, last: number): Promise<number> {
    await this.createDatabase(db);
    const seam: LockedMigrationOptions['assertTarget'] = async (): Promise<GuardedTarget> => ({ target: 'test', app: { database: db, host: '127.0.0.1' } });
    const built = await runLockedMigrations({
      label: 'b2-ledger-template',
      env: { NODE_ENV: 'test', PG_DATABASE_URL: withDatabase(this.ownerUrl, db) },
      dotenvValues: {},
      mode: 'apply',
      approvalMode: 'none',
      requireOwnerLogin: true,
      assertTarget: seam,
      dataSourceOverrides: { migrations: filesThrough(last) },
      log: () => undefined,
    });
    return built.applied.length;
  }

  /**
   * Release 0.7.0: a "0.6.0-complete" template, as a database that 0.6.0 installed and served looks:
   *   - the migrations through `last` (V060_LAST; one earlier to leave exactly one migration pending for the 0.7.0 start);
   *   - the deploy-order seed, every seeded workspace provisioned as 0.6.0 provisions it (the 0.6.0 workspace commands);
   *   - the logbook 0.6.0 leaves (superuser fixture on a disposable database): `0.6.0_TypeOrmMigrations` completed, and each
   *     workspace's creation cursor at 0.6.0's last step.
   * No activation sentinel (0.6.0 never runs the cutover).
   */
  async build060Complete(db: string, last: number = V060_LAST): Promise<void> {
    await this.buildRelease(db, last);
    await this.seed(db);
    const registry = { '0-6': [...(WORKSPACE_UPGRADE_COMMANDS['0-6'] ?? [])] };
    const c = new Client({ connectionString: withDatabase(this.adminUrl, db), application_name: 'b2-ledger-060' });
    await c.connect();
    try {
      await selectWorkspaceFingerprintsForServer(async (sql) => (await c.query(sql)).rows);
      const ids = (await c.query('SELECT id::text AS id FROM core.manager_workspace ORDER BY id')).rows.map((r) => String(r.id));
      await c.query('SET ROLE crewflow');
      for (const id of ids) {
        const out = await provisionWorkspaceSchema(c, id, { workspaceRegistry: registry });
        if (out.outcome !== 'READY') throw new Error(`0.6.0 template: workspace provisioning returned ${out.outcome}`);
      }
      await c.query('RESET ROLE');
      await c.query("INSERT INTO core.upgrade_migration (name, status, attempt, executed_by_version, is_initial, workspace_id, forced) VALUES ('0.6.0_TypeOrmMigrations', 'completed', 1, $1, false, NULL, false)", [V060]);
      const cursor = lastStepOfVersion(V060, undefined, registry);
      for (const id of ids) {
        await c.query("INSERT INTO core.upgrade_migration (name, status, attempt, executed_by_version, is_initial, workspace_id, forced) VALUES ($1, 'completed', 1, $2, true, $3::uuid, false)", [cursor, V060, id]);
      }
    } finally {
      await c.end();
    }
  }

  /**
   * Release 0.8.0 (lead ruling on #353: the 0.7.0 cases are pinned to 0.7.0 where the harness allows): ONE start of release
   * 0.7.0 on `db`, IN PROCESS, through the REAL start path (runMigrateOnStart -> runLockedMigrations, the owner login, the
   * migration lock, the 0.7.0 HwsCutover and workspace pass, the post-checks), with the code pinned to 0.7.0 by the
   * testUpgrade / testWorkspace seams (NODE_ENV=test on a disposable test database only) and the migrations 0.7.0 ships
   * (through V070_LAST). The child-process start path cannot be pinned: CREWFLOW_APP_VERSION must equal package.json.
   */
  async start070(db: string, env: Record<string, string> = {}): Promise<MigrateOnStartResult & { lines: string[] }> {
    return this.startAs(db, { ...RELEASE_070, lastMigration: V070_LAST }, env);
  }

  /**
   * §84 C5: ONE start of release 0.7.0 as start070, but with the PUBLISHED 0.7.0 HwsCutover's "nothing to copy" behaviour
   * in place of the reduced step this code carries. The reduced step refuses while any old core copy table EXISTS (they do
   * through V070_LAST: only DropCoreWorkspaceCopies1786724500000, a 0.8.0 migration, drops them), so a 0.7.0 start of this
   * code can never complete its cutover. The published 0.7.0 marked a workspace verified with nothing copied when its core
   * rows were absent; this stand-in answers the reduced step's table-existence probe with "none" ONLY after the cluster
   * superuser (RLS does not apply to it) has read every one of the 23 copies empty, and throws otherwise. Every other step,
   * the activation, the per-workspace verification, the audit record and the logbook are the code's own.
   */
  async start070Published(db: string): Promise<MigrateOnStartResult & { lines: string[] }> {
    const real = createHwsCutoverCommand();
    const published: UpgradeCommand = {
      name: real.name,
      timestamp: real.timestamp,
      run: async (ctx) =>
        real.run({
          ...ctx,
          query: async (sql, params) => {
            if (sql !== HWS_CUTOVER_CORE_COPIES_SQL) return ctx.query(sql, params);
            const nonEmpty = await this.nonEmptyCoreCopies(db);
            if (nonEmpty.length) throw new Error(`fixture: the published 0.7.0 cutover would have copied core rows (${nonEmpty.map((r) => r.tbl).join(', ')}); not simulated`);
            return [];
          },
        }),
    };
    const registry = Object.fromEntries(Object.entries(RELEASE_070.registry).map(([k, cmds]) => [k, cmds.map((c) => (c.name === HWS_CUTOVER_NAME ? published : c))]));
    return this.startAs(db, { ...RELEASE_070, registry, lastMigration: V070_LAST });
  }

  /**
   * §84 C5: a copy of a 0.6.0-complete template whose seeded staffing rows were MOVED (superuser fixture on a disposable
   * database) out of the 23 old core copies into each seeded workspace's own schema, ids and values unchanged, and the core
   * statement pointers of the moved payroll records removed: the state a populated database is in after the 0.7.0 cutover
   * once its core copies are empty, which DropCoreWorkspaceCopies1786724500000 requires. Triggers and foreign-key checks are
   * off for the move only (session_replication_role = replica, this transaction): the rows are the seed's own, already
   * checked when it wrote them; the columns copied are the ones both tables have (generated ones recompute).
   */
  async buildWorkspaceData060(db: string, template060: string): Promise<void> {
    await this.createDatabase(db, template060);
    const c = new Client({ connectionString: withDatabase(this.adminUrl, db), application_name: 'b2-ledger-move' });
    await c.connect();
    try {
      await c.query('BEGIN');
      await c.query('SET LOCAL session_replication_role = replica');
      const spaces = (await c.query(`SELECT w.id::text AS id, 'workspace_' || replace(w.id::text, '-', '') AS schema FROM core.manager_workspace w ORDER BY w.id`)).rows as Array<{ id: string; schema: string }>;
      // A copy that 0.6.0 does not have yet (attendance_break, attendance_sync_receipt: 0.8.0 content) is skipped.
      const present = (await c.query(`SELECT t FROM unnest($1::text[]) t WHERE to_regclass('core.' || t) IS NOT NULL`, [[...CORE_WORKSPACE_COPY_TABLES]])).rows.map((r) => String(r.t));
      for (const t of present) {
        const scoped = (await c.query(`SELECT 1 FROM information_schema.columns WHERE table_schema = 'core' AND table_name = $1 AND column_name = 'workspace_id'`, [t])).rowCount === 1;
        if (!scoped) {
          // core.user_note: no workspace column (the workspace copy maps it differently); the seed writes none.
          // sql-injection-reviewed: t is from the frozen CORE_WORKSPACE_COPY_TABLES
          const [{ n }] = (await c.query(`SELECT count(*)::int AS n FROM core.${t}`)).rows as Array<{ n: number }>;
          if (n !== 0) throw new Error(`fixture: core.${t} holds ${n} row(s) and has no workspace column to move them by`);
          continue;
        }
        for (const w of spaces) {
          const cols = (
            await c.query(
              `SELECT pg_catalog.string_agg(pg_catalog.quote_ident(a.column_name::text), ', ' ORDER BY a.ordinal_position) AS cols
                 FROM information_schema.columns a
                WHERE a.table_schema = 'core' AND a.table_name = $1 AND a.is_generated = 'NEVER'
                  AND EXISTS (SELECT 1 FROM information_schema.columns b WHERE b.table_schema = $2 AND b.table_name = $1 AND b.column_name = a.column_name AND b.is_generated = 'NEVER')`,
              [t, w.schema],
            )
          ).rows[0]?.cols as string | null;
          if (!cols) {
            // sql-injection-reviewed: t is from the frozen CORE_WORKSPACE_COPY_TABLES
            const [{ n }] = (await c.query(`SELECT count(*)::int AS n FROM core.${t} WHERE workspace_id = $1::uuid`, [w.id])).rows as Array<{ n: number }>;
            if (n !== 0) throw new Error(`fixture: ${w.schema}.${t} does not exist but core.${t} holds ${n} row(s) of that workspace`);
            continue;
          }
          // sql-injection-reviewed: t is from the frozen CORE_WORKSPACE_COPY_TABLES, schema is derived from a uuid, cols are quote_ident'ed
          await c.query(`INSERT INTO "${w.schema}".${t} (${cols}) SELECT ${cols} FROM core.${t} WHERE workspace_id = $1::uuid`, [w.id]);
        }
      }
      for (const t of [...present].reverse()) await c.query(`DELETE FROM core.${t}`);
      await c.query(`DELETE FROM core.worker_dispatch_pointer WHERE source_schema = 'core'`);
      await c.query('COMMIT');
    } catch (error) {
      await c.query('ROLLBACK').catch(() => undefined);
      throw error;
    } finally {
      await c.end();
    }
    const left = await this.nonEmptyCoreCopies(db);
    if (left.length) throw new Error(`fixture: core copies still hold rows after the move (${left.map((r) => r.tbl).join(', ')})`);
  }

  /**
   * §84 C5 rule (b), case (iii): a real 0.7.0 cutover COPIES the rows and leaves them in the core copies (fenced read-only).
   * On a copy of the 0.7.0-complete template (every workspace verified, the cutover released), this puts each workspace's
   * rows back into the core copies that exist, ids and values unchanged (superuser fixture on a disposable database;
   * triggers, the cutover fence included, and foreign-key checks off for this transaction only). Columns copied: the ones
   * both tables have (generated ones recompute). Returns the copies that now hold rows.
   */
  async refillCoreCopiesFromWorkspaces(db: string): Promise<string[]> {
    const c = new Client({ connectionString: withDatabase(this.adminUrl, db), application_name: 'b2-ledger-refill' });
    await c.connect();
    try {
      await c.query('BEGIN');
      await c.query('SET LOCAL session_replication_role = replica');
      const spaces = (await c.query(`SELECT 'workspace_' || replace(w.id::text, '-', '') AS schema FROM core.manager_workspace w ORDER BY w.id`)).rows as Array<{ schema: string }>;
      const present = (await c.query(`SELECT t FROM unnest($1::text[]) t WHERE to_regclass('core.' || t) IS NOT NULL`, [[...CORE_WORKSPACE_COPY_TABLES]])).rows.map((r) => String(r.t));
      for (const t of present) {
        for (const w of spaces) {
          const cols = (
            await c.query(
              `SELECT pg_catalog.string_agg(pg_catalog.quote_ident(a.column_name::text), ', ' ORDER BY a.ordinal_position) AS cols
                 FROM information_schema.columns a
                WHERE a.table_schema = 'core' AND a.table_name = $1 AND a.is_generated = 'NEVER'
                  AND EXISTS (SELECT 1 FROM information_schema.columns b WHERE b.table_schema = $2 AND b.table_name = $1 AND b.column_name = a.column_name AND b.is_generated = 'NEVER')`,
              [t, w.schema],
            )
          ).rows[0]?.cols as string | null;
          if (!cols) continue;
          // sql-injection-reviewed: t is from the frozen CORE_WORKSPACE_COPY_TABLES, schema is derived from a uuid, cols are quote_ident'ed
          await c.query(`INSERT INTO core.${t} (${cols}) SELECT ${cols} FROM "${w.schema}".${t}`);
        }
      }
      await c.query('COMMIT');
    } catch (error) {
      await c.query('ROLLBACK').catch(() => undefined);
      throw error;
    } finally {
      await c.end();
    }
    return (await this.nonEmptyCoreCopies(db)).map((r) => r.tbl);
  }

  /**
   * ONE start of `release` on `db`, IN PROCESS, through the same real start path as start070, with the code pinned by the
   * testUpgrade / testWorkspace seams (NODE_ENV=test on a disposable test database only) and the migrations through
   * `release.lastMigration` (every code migration when omitted). Review R1 of c6b9e86cb: also a hypothetical patch (0.8.1).
   */
  async startAs(db: string, release: PinnedRelease, env: Record<string, string> = {}): Promise<MigrateOnStartResult & { lines: string[] }> {
    const workspaceIds = (await this.admin<{ id: string }>(db, 'SELECT id::text AS id FROM core.manager_workspace ORDER BY id')).map((r) => r.id);
    const lines: string[] = [];
    const seam: LockedMigrationOptions['assertTarget'] = async (): Promise<GuardedTarget> => ({ target: 'test', app: { database: db, host: '127.0.0.1' } });
    const last = release.lastMigration;
    const result = await runMigrateOnStart(
      { migrationApprovalMode: 'none' },
      {
        env: { NODE_ENV: 'test', PG_DATABASE_URL: withDatabase(this.ownerUrl, db), ...env } as NodeJS.ProcessEnv,
        log: (l) => lines.push(l.replace(/postgres(ql)?:\/\/[^\s'"]+/g, 'postgres://<redacted>')),
        runner: (options) =>
          runLockedMigrations({
            ...options,
            assertTarget: seam,
            dotenvValues: {},
            ...(last === undefined ? {} : { dataSourceOverrides: { ...options.dataSourceOverrides, migrations: filesThrough(last) } }),
          }),
        testUpgrade: { codeVersion: release.codeVersion, previousVersions: release.previousVersions, upgradeFrom: release.upgradeFrom, registry: release.registry },
        testWorkspace: { registry: release.workspaceRegistry, workspaceIds },
      },
    );
    return { ...result, lines };
  }

  /**
   * Review L3 of #379 (D6 on a production target): ONE start of the current code on `db`, IN PROCESS, through the real start
   * path, with the target guard seamed to PRODUCTION at a network host name (a production bind refuses a loopback or
   * single-label host, planBind F7) and `env` carrying the declared production identity. The child's own production logic
   * runs unchanged (synthesiseGuardEnv: DB_TARGET=production, the one-time bootstrap flag, PG_EXPECTED_DATABASE_NAME; the
   * D6 bind with production authority). Only the CONNECTION is resolved as the test cluster's (DB_TARGET / production
   * authority removed from the environment the locked runner resolves its URL from), because the disposable cluster has
   * no verified TLS, which a production URL requires. No testUpgrade / testWorkspace seam (they refuse production).
   */
  async startProductionDeclared(db: string, host: string, env: Record<string, string> = {}): Promise<MigrateOnStartResult & { lines: string[] }> {
    const lines: string[] = [];
    const seam: LockedMigrationOptions['assertTarget'] = async (): Promise<GuardedTarget> => ({ target: 'production', app: { database: db, host } });
    const result = await runMigrateOnStart(
      { migrationApprovalMode: 'none' },
      {
        env: { NODE_ENV: 'test', PG_DATABASE_URL: withDatabase(this.ownerUrl, db), ...env } as NodeJS.ProcessEnv,
        log: (l) => lines.push(l.replace(/postgres(ql)?:\/\/[^\s'"]+/g, 'postgres://<redacted>')),
        runner: (options) => {
          const connectionEnv: Record<string, string | undefined> = { ...options.env };
          delete connectionEnv.DB_TARGET;
          delete connectionEnv.ALLOW_PRODUCTION_DB_COMMANDS;
          return runLockedMigrations({ ...options, env: connectionEnv as NodeJS.ProcessEnv, assertTarget: seam, dotenvValues: {} });
        },
      },
    );
    return { ...result, lines };
  }

  /**
   * FR-8 (lead ruling on #353): ONE migrations-only release step on `db`, as a platform release job runs it before the API
   * starts: deploy-prepare (deploy-prepare.ts) IN PROCESS, with the REAL locked runner and post-checks and WITHOUT the upgrade
   * logbook hooks (deploy-prepare passes none), owner login, CREWFLOW_MIGRATION_APPROVAL_MODE=none, every code migration,
   * and the target pinned to test as in startAs. Resolves to deploy-prepare's exit code and its log lines.
   */
  async deployPrepare(db: string): Promise<{ exitCode: number; lines: string[] }> {
    const lines: string[] = [];
    const seam: LockedMigrationOptions['assertTarget'] = async (): Promise<GuardedTarget> => ({ target: 'test', app: { database: db, host: '127.0.0.1' } });
    const exitCode = await deployPrepare({
      env: { NODE_ENV: 'test', PG_DATABASE_URL: withDatabase(this.ownerUrl, db), CREWFLOW_MIGRATION_APPROVAL_MODE: 'none' } as NodeJS.ProcessEnv,
      argv: [],
      log: (l) => lines.push(l.replace(/postgres(ql)?:\/\/[^\s'"]+/g, 'postgres://<redacted>')),
      runner: (options) => runLockedMigrations({ ...options, assertTarget: seam, dotenvValues: {} }),
      deriveGuardEnv: async () => null,
    });
    return { exitCode, lines };
  }

  /**
   * Release 0.8.0: a "0.7.0-complete" database, as one that 0.7.0 upgraded from 0.6.0 and served looks once its core copies
   * are empty (§84 C5): a copy of a 0.6.0-complete template whose staffing rows are already in the workspace schemas
   * (buildWorkspaceData060), then ONE 0.7.0 start (start070Published): every 0.7.0 migration, the HwsCutover (each seeded
   * workspace verified, one hws_cutover_activation row), the 0.7.0 workspace pass (every workspace at level 27) and 0.7.0's
   * logbook rows, written by the code.
   */
  async build070Complete(db: string, template060WorkspaceData: string): Promise<void> {
    await this.createDatabase(db, template060WorkspaceData);
    const out = await this.start070Published(db);
    if (out.outcome !== 'ok' || !out.serve) throw new Error(`0.7.0 template: the 0.7.0 start ended ${out.outcome} (${out.reason}): ${out.lines.slice(-6).join(' | ')}`);
    const [a] = await this.admin<{ n: number }>(db, 'SELECT count(*)::int AS n FROM core.hws_cutover_activation');
    if (a?.n !== 1) throw new Error(`0.7.0 template: ${a?.n ?? 0} hws_cutover_activation row(s), expected 1`);
  }

  /**
   * §84 C5: the old core copies that exist and hold at least one row, read by the cluster superuser (RLS does not apply to
   * it, so FORCE cannot hide a row). Before 0.8.0 two of the 23 do not exist yet (attendance_break, attendance_sync_receipt).
   */
  async nonEmptyCoreCopies(db: string): Promise<Array<{ tbl: string }>> {
    const present = (await this.admin<{ t: string }>(db, `SELECT t FROM unnest($1::text[]) t WHERE to_regclass('core.' || t) IS NOT NULL ORDER BY 1`, [[...CORE_WORKSPACE_COPY_TABLES]])).map((r) => r.t);
    if (!present.length) return [];
    // sql-injection-reviewed: every name is from the frozen CORE_WORKSPACE_COPY_TABLES
    return this.admin<{ tbl: string }>(db, present.map((t) => `SELECT '${t}'::text AS tbl FROM core.${t} HAVING count(*) > 0`).join(' UNION ALL ') + ' ORDER BY 1');
  }

  /** The deploy-order seed: two synthetic organisations with staff, shifts, attendance and payroll (superuser). */
  async seed(db: string): Promise<void> {
    await this.adminScript(db, sqlFile('seed-organisations.sql'));
  }

  /** data-facts.sql as `kind|key -> value` (the `ledger|count` fact excluded: an upgrade changes it by design). */
  async facts(db: string): Promise<Map<string, string>> {
    const rows = await this.adminScript(db, sqlFile('data-facts.sql'));
    const map = new Map<string, string>();
    for (const r of rows) {
      const line = String(Object.values(r)[0]);
      const k = line.slice(0, line.lastIndexOf('|'));
      if (k !== 'ledger|count') map.set(k, line.slice(line.lastIndexOf('|') + 1));
    }
    return map;
  }

  async migrationNames(db: string): Promise<string[]> {
    return (await this.admin<{ name: string }>(db, 'SELECT name FROM core.migrations ORDER BY timestamp, id')).map((r) => r.name);
  }

  async ledgerExists(db: string): Promise<boolean> {
    return (await this.admin<{ ok: boolean }>(db, "SELECT to_regclass('core.upgrade_migration') IS NOT NULL AS ok"))[0]!.ok;
  }

  async ledger(db: string): Promise<LedgerRow[]> {
    if (!(await this.ledgerExists(db))) return [];
    return this.admin<LedgerRow>(db, LEDGER_SELECT_SQL);
  }
}

/**
 * The facts that must be identical before and after an upgrade: every seeded row set / content / money fact recorded
 * BEFORE, plus every foreign-key and tenant-ownership fact AFTER must be 0. Returns the differences (empty = identical).
 */
export function factDifferences(before: Map<string, string>, after: Map<string, string>): string[] {
  const out: string[] = [];
  for (const [k, v] of before) {
    if (k.startsWith('fk|') || k.startsWith('own|')) continue;
    // §84 C5: DropCoreWorkspaceCopies1786724500000 drops tables only while they are EMPTY, so an empty row set whose table
    // is gone is no difference. A row set that held rows must still be there (data-facts.sql reads core and the workspace
    // schemas together, so rows moved to a workspace are the same fact).
    if (k.startsWith('rows|') && v === '0:-' && !after.has(k)) continue;
    if (after.get(k) !== v) out.push(`${k}: ${v} -> ${after.get(k) ?? '<missing>'}`);
  }
  for (const [k, v] of after) if ((k.startsWith('fk|') || k.startsWith('own|')) && v !== '0') out.push(`${k}=${v}`);
  const seeded = [...before.keys()].filter((k) => k.startsWith('rows|') && !before.get(k)!.startsWith('0:'));
  if (seeded.length < 20) out.push(`the seed is not really there (${seeded.length} non-empty row sets)`);
  return out;
}

/** Rows grouped by (name, workspace): attempts must be 1..n with no gap and no duplicate. */
export function attemptProblems(rows: readonly LedgerRow[]): string[] {
  const groups = new Map<string, number[]>();
  for (const r of rows) {
    if (r.is_initial) continue;
    const k = `${r.name}@${r.workspace_id ?? 'instance'}`;
    groups.set(k, [...(groups.get(k) ?? []), r.attempt]);
  }
  const out: string[] = [];
  for (const [k, list] of groups) {
    const sorted = [...list].sort((a, b) => a - b);
    if (sorted.some((a, i) => a !== i + 1)) out.push(`${k}: attempts ${sorted.join(',')}`);
  }
  return out;
}
