import * as path from 'node:path';

import NodeEnvironment from 'jest-environment-node';
import { Client } from 'pg';

import { DISPOSABLE_TEST_DATABASE_SETTING, resolveIntegrationTestDatabase } from '../../../database/typeorm/core/test-database-guard';
import { bumpFixtureRoutingCache } from '../../../database/typeorm/core/test-routing-cache-bump';

/**
 * Part C1 (C1b, CI scale; C1-STATUS.md §7 and the C1b section): the Jest test environment of the integration suites. After a
 * test file has finished (every hook included), it drops the workspace schemas of the workspaces and organisations that
 * file's fixtures created (fixture-workspace-tracker.ts), so one shared in-band database (CI's model) does not accumulate
 * hundreds of 121-relation schemas.
 *
 * Test-side only, never product code: the superuser fixture connection (TEST_DATABASE_ADMIN_URL, the same identity the
 * suites already use for fixtures) runs `DROP SCHEMA ... CASCADE` and deletes the registry row (its RESTRICT foreign key to
 * core.manager_workspace), exactly as the existing test helpers dropWorkspaceSchema / dropFixtureWorkspaceSchema do. The
 * core rows (organisation, workspace, users) stay; the append-only migration ledger keeps its rows.
 *
 * Fail-safe: runs only on a database that carries the disposable-test marker (ALTER DATABASE ... SET
 * crewflow.disposable_test_database = 'true', read from the catalogue like test-database-guard.ts does); only schema names
 * derived from tracked UUIDs (workspace_<32 hex>); a cleanup error is reported and never fails or hides the file's results.
 * The one deliberate failure is the fleet invariant below (a file that leaves an unadopted READY workspace behind).
 * CREWFLOW_TEST_KEEP_FIXTURE_SCHEMAS=true keeps every schema (debugging a failed run).
 */
/** schema-resolver.service.ts workspaceSchemaName, without loading the Nest service graph into the environment. */
function workspaceSchemaName(workspaceId: string): string {
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(workspaceId)) throw new Error('not a UUID');
  return `workspace_${workspaceId.replace(/-/g, '').toLowerCase()}`;
}

/**
 * Dropping 121-relation schemas leaves thousands of dead catalogue rows (pg_class, pg_attribute, pg_depend, ...), which
 * makes PostgreSQL start autovacuum workers on THIS database a moment later. An autovacuum worker shows in
 * pg_stat_activity as an `active` backend of the database, so the next file's "no other active backend" guards
 * (ops-owner-login, containment-suspend-test-accounts: they refuse to TRUNCATE core.organisation then) saw "1 other
 * backend" in CI. So the file that churned the catalogue cleans it up itself, before the next file starts: VACUUM the
 * catalogue tables the drops touched (synchronously; nothing left there for autovacuum to pick up), then wait (bounded) for
 * any autovacuum worker already running on this database to finish. Only autovacuum workers are waited for — never another
 * client backend (a parallel Jest worker's query must not hold this file's teardown up).
 */
const CHURNED_CATALOGUE = [
  'pg_class', 'pg_attribute', 'pg_depend', 'pg_index', 'pg_type', 'pg_constraint', 'pg_attrdef', 'pg_trigger', 'pg_policy',
  'pg_namespace', 'pg_description', 'pg_shdepend', 'pg_init_privs', 'pg_sequence', 'pg_rewrite', 'pg_statistic',
] as const;

async function settleCatalogue(client: Client): Promise<void> {
  // The churned catalogue only. Never a database-wide ANALYZE: fresh statistics on tiny application tables change the plans
  // the EXPLAIN regression suites assert (index-fix-claim-plans: login_history became a Seq Scan), and the TRUNCATE guards
  // ignore autovacuum workers now (helpers/concurrent-backend-guard.ts), so nothing needs the core tables analysed here.
  await client.query(`VACUUM (ANALYZE) ${CHURNED_CATALOGUE.map((t) => `pg_catalog.${t}`).join(', ')}`);
  const deadline = Date.now() + 60_000;
  while (Date.now() < deadline) {
    const { rows } = await client.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM pg_stat_activity WHERE datname = current_database() AND backend_type = 'autovacuum worker'`,
    );
    if (!rows[0] || rows[0].n === 0) return;
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
}

/** After the drops: make every cached route to the dropped workspaces unreachable (test-routing-cache-bump.ts). Reported, never thrown. */
async function bumpRoutingCacheAfterDrops(ids: readonly string[]): Promise<void> {
  try {
    await bumpFixtureRoutingCache(ids);
  } catch (error) {
    const code = (error as { code?: string }).code ?? (error instanceof Error ? error.name : 'unknown');
    process.stderr.write(`[fixture-schema-cleanup] routing cache not bumped: ${code}\n`);
  }
}

interface TrackerGlobal {
  __crewflowFixtureWorkspaces?: Set<string>;
  __crewflowFixtureOrganisations?: Set<string>;
}

/**
 * The fleet invariant (CI audit 2026-12-10, runs 48536259317 and 48551248899): an integration file must not leave behind a
 * READY workspace that has no upgrade-logbook row. The upgrade status reads such a workspace as not adopted (upgrade-status.service.ts
 * `readyWithoutCursor`), so every later file on the same in-band database sees `failed` (/readyz `upgradeFailed: true`,
 * ledger-http LH-1), far from the file that caused it. The set is read before the file starts and again after its own
 * cleanup; a workspace that is new in the second read fails THIS file, naming it. Workspaces that were there already are
 * never blamed on the file.
 *
 * The same rows readUpgradeStatus counts: every core.manager_workspace row (core.worker_list_workspaces lists them all)
 * whose registry row is READY under its own schema name (scanReadyWorkspaces) and which has no row at all in
 * core.upgrade_migration (workspacesWithoutRows). Read-only, through the superuser fixture connection, on the disposable
 * test database only. No logbook table yet (no ledger: the status is `none`, never `failed`) reads as none.
 *
 * Only for integration files run in band (CI's model, `--runInBand`: maxWorkers 1). With several workers a parallel file's
 * fresh workspace could be blamed on this one. Skipped with CREWFLOW_TEST_KEEP_FIXTURE_SCHEMAS=true (kept schemas keep their
 * READY rows on purpose). A read that fails is reported and skips the check; it never hides the file's own results.
 */
const UNADOPTED_READY_WORKSPACES_SQL = `
  SELECT mw.id::text AS id
    FROM core.manager_workspace mw
    JOIN core.workspace_schema_registry r ON r.workspace_id = mw.id
   WHERE r.status = 'READY'
     AND r.schema_name = 'workspace_' || replace(mw.id::text, '-', '')
     AND NOT EXISTS (SELECT 1 FROM core.upgrade_migration m WHERE m.workspace_id = mw.id)
   ORDER BY mw.id`;

async function readUnadoptedReadyWorkspaces(client: Client): Promise<string[]> {
  const ledger = await client.query<{ present: boolean }>(`SELECT to_regclass('core.upgrade_migration') IS NOT NULL AS present`);
  if (!ledger.rows[0]?.present) return [];
  return (await client.query<{ id: string }>(UNADOPTED_READY_WORKSPACES_SQL)).rows.map((r) => r.id);
}

function reportSkipped(label: string, error: unknown): void {
  const code = (error as { code?: string }).code ?? (error instanceof Error ? error.name : 'unknown');
  // Never the driver message verbatim: it can echo connection details.
  process.stderr.write(`[${label}] skipped: ${code}\n`);
}

export default class FixtureSchemaCleanupEnvironment extends NodeEnvironment {
  private readonly fileLabel: string;
  private readonly checksFleet: boolean;
  private unadoptedBefore: ReadonlySet<string> | null = null;
  private teardownOutcome: Promise<void> | null = null;

  constructor(...args: ConstructorParameters<typeof NodeEnvironment>) {
    super(...args);
    const [config, context] = args;
    this.fileLabel = path.relative(config.projectConfig.rootDir, context.testPath).split(path.sep).join('/');
    this.checksFleet =
      config.globalConfig.maxWorkers === 1 &&
      /\.integration\.spec\.ts$/.test(context.testPath) &&
      process.env.CREWFLOW_TEST_KEEP_FIXTURE_SCHEMAS !== 'true';
  }

  override async setup(): Promise<void> {
    await super.setup();
    if (!this.checksFleet) return;
    try {
      const before = await this.onDisposableDatabase(readUnadoptedReadyWorkspaces);
      this.unadoptedBefore = before ? new Set(before) : null;
    } catch (error) {
      reportSkipped('fleet-invariant', error);
    }
  }

  /** Jest calls teardown() again from its own `finally` when the first call throws (jest-runner runTest.js): one run, one outcome. */
  override teardown(): Promise<void> {
    return (this.teardownOutcome ??= this.runTeardown());
  }

  private async runTeardown(): Promise<void> {
    let leaked: string[] = [];
    try {
      try {
        await this.dropFixtureSchemas();
      } catch (error) {
        reportSkipped('fixture-schema-cleanup', error);
      }
      const before = this.unadoptedBefore;
      if (before) {
        try {
          leaked = ((await this.onDisposableDatabase(readUnadoptedReadyWorkspaces)) ?? []).filter((id) => !before.has(id));
        } catch (error) {
          reportSkipped('fleet-invariant', error);
        }
      }
    } finally {
      await super.teardown();
    }
    if (leaked.length > 0) {
      throw new Error(
        `[fleet-invariant] ${this.fileLabel} left ${leaked.length} READY workspace(s) with no upgrade-logbook row: ${leaked.join(', ')}. ` +
          'Every later file on the same in-band database then reads the upgrade status as failed (/readyz upgradeFailed: true, ' +
          'ledger-http LH-1). Track the fixture (helpers/fixture-workspace-tracker.ts) or remove the workspace in the file itself.',
      );
    }
  }

  /** The superuser fixture connection, only on a database carrying the disposable-test marker (null otherwise). */
  private async onDisposableDatabase<T>(work: (client: Client) => Promise<T>): Promise<T | null> {
    const { adminUrl } = resolveIntegrationTestDatabase(process.env);
    const client = new Client({ connectionString: adminUrl, connectionTimeoutMillis: 10_000, statement_timeout: 120_000 });
    await client.connect();
    try {
      const marker = await client.query<{ marker: string | null }>(
        `SELECT (SELECT split_part(cfg, '=', 2) FROM pg_db_role_setting s JOIN pg_database d ON d.oid = s.setdatabase, unnest(s.setconfig) cfg
                  WHERE d.datname = current_database() AND s.setrole = 0 AND split_part(cfg, '=', 1) = $1 LIMIT 1) AS marker`,
        [DISPOSABLE_TEST_DATABASE_SETTING],
      );
      if (marker.rows[0]?.marker !== 'true') return null;
      return await work(client);
    } finally {
      await client.end().catch(() => undefined);
    }
  }

  private async dropFixtureSchemas(): Promise<void> {
    if (process.env.CREWFLOW_TEST_KEEP_FIXTURE_SCHEMAS === 'true') return;
    const g = this.global as unknown as TrackerGlobal;
    const workspaces = [...(g.__crewflowFixtureWorkspaces ?? [])];
    const organisations = [...(g.__crewflowFixtureOrganisations ?? [])];
    if (workspaces.length === 0 && organisations.length === 0) return;

    await this.onDisposableDatabase(async (client) => {
      const rows = await client.query<{ id: string }>(
        `SELECT id::text AS id FROM core.manager_workspace WHERE id = ANY($1::uuid[]) OR organisation_id = ANY($2::uuid[])`,
        [workspaces, organisations],
      );
      const ids = new Set([...workspaces, ...rows.rows.map((r) => r.id)]);
      for (const id of ids) {
        const schema = workspaceSchemaName(id);
        if (!/^workspace_[0-9a-f]{32}$/.test(schema)) continue;
        await client.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
        await client.query(`DELETE FROM core.workspace_schema_registry WHERE workspace_id = $1`, [id]);
      }
      if (ids.size > 0) await settleCatalogue(client);
      // The routing cache is on by default (owner 1 Jan 2027): the drops above are raw SQL, so bump it (D-3 runbook rule).
      if (ids.size > 0) await bumpRoutingCacheAfterDrops([...ids]);
    });
  }
}
