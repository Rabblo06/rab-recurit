/**
 * Phase X U-1 (integration): the REAL locked runner and the REAL migrate-on-start decision (outcome, serve, the epoch bump)
 * on disposable databases of the disposable test cluster, as crewflow_owner, with the target guard seamed to PRODUCTION
 * (the floor, like N1 before it, applies to production targets only). Every case asserts the database afterwards (ledger,
 * tenant rows), not only the outcome.
 *
 *   Release 0.8.0 (strict upgrade from 0.7.0; only 0.6.0 adopted a history without logbook rows). Lead ruling on #353, test
 *   restatement: the code version here is 0.8.0 (package.json; this spec's start is the real one, not pinned). The 0.6.0-
 *   complete cases of 0.7.0 are REWRITTEN against a 0.7.0-complete baseline (complete070: a 0.6.0-complete copy upgraded by
 *   ONE real 0.7.0 start, in process, the code pinned to 0.7.0 by the testUpgrade seam); the 0.6.0-complete database
 *   becomes a refusal case of its own (NEW).
 *   (The table below is the pre-H140 restatement of #353; the H140 list after it supersedes every row it names.)
 *   fresh             an EMPTY database                                   ok, the whole chain (floor not consulted)
 *   R254              a v0.4.0 / cd7c7e32 / 4c38aa1a ledger + tenant rows  65 behind: the floor passes, the previous-version
 *                                                                          check refuses (never adopts), nothing applied,
 *                                                                          rows and Redis untouched
 *   0.6.0-complete    every 0.6.0 migration + 0.6.0's logbook row          65 behind, serve=false (0.8.0 upgrades from 0.7.0
 *                                                                          only), nothing applied (NEW)
 *   0.7.0-complete    0.6.0-complete + one real 0.7.0 start                ok, exactly the migrations after 0.7.0's, rows intact,
 *                                                                          the entity-cache epoch bumped only when one applied
 *                                                                          (REWRITTEN from 0.6.0-complete)
 *   CURRENT           the upgraded database again                          ok, nothing applied, no bump
 *   AHEAD             + a newer unknown name                               ok, nothing applied
 *   resume            0.7.0-complete + the first of 0.8.0's migrations     ok, exactly the rest (REWRITTEN from "0.6.0-complete
 *                     (an interrupted 0.8.0 start)                        minus 0.6.0's last migration")
 *   older             R254 minus its last four ledger rows + tenant rows   65 behind (UnsupportedUpgradeStartError),
 *                                                                          serve=false, ledger and rows unchanged
 *   unknown (hole)    R254 + 1786721450000 recorded, 1786721440000 not     65 behind, nothing applied
 *   wrong database    the guard names another database                     67 identity (MigrationSessionDatabaseError)
 *   legacy login      the cluster superuser on an R254 database            N1 still refuses there (UnapprovedProduction…)
 *                                                                          (H140 / M-1: superseded below)
 *
 * H140 (owner decision 2026-12-27 22:55, fresh install only: 0.8.0 is the fresh-install floor and upgrades from nothing).
 * The locked runner's floor runs BEFORE the release floor, so at 0.8.0 every pre-floor history is refused by it (65, the
 * owner's message) and the release floor / previous-version check are never reached on these databases. Changed
 * expectations, for review (every "nothing applied, ledger / rows / logbook / Redis unchanged" assertion is kept):
 *   R254       (old) reason /only 0\.6\.0 adopts a database without logbook rows/, line 'upgrade floor: upgrade floor
 *                    passed: the ledger contains R254'
 *              (new) reason exactly 'FreshInstallRequiredError: <owner message>', the floor line 'fresh-install floor:
 *                    refused: this database is not a proven fresh install, has N migration(s) pending ...', and NO
 *                    'upgrade floor:' and NO 'upgrade check (' line (neither later gate ran). Why: no logbook row +
 *                    pending migrations + tenant data = a history a release older than the floor wrote.
 *   0.7.0-complete (old) ok, applies exactly the migrations after 0.7.0's, epoch 3 -> 4
 *              (new) 65 behind, serve=false, nothing applied, ledger / rows / logbook unchanged, epoch stays 3 and every
 *                    other Redis key intact, the floor line 'rows written by 0.6.0, 0.7.0, older than the fresh-install
 *                    floor 0.8.0'. Why: CREWFLOW_UPGRADE_FROM_VERSIONS['0.8.0'] is [] (0.7.0 was never published).
 *              The apply mechanics move to a database 0.8.0 itself installs (FRESH-080, below): applies the whole chain,
 *              bumps the epoch exactly once (3 -> 4), leaves every other Redis key intact.
 *   CURRENT / AHEAD / wrong database (old) on the upgraded 0.7.0-complete database
 *              (new) on FRESH-080 after its install plus one tenant row; same assertions, plus "tenant rows unchanged" on
 *                    CURRENT. Why: the upgraded database no longer exists under H140.
 *   resume     (old) 0.7.0-complete + the first of 0.8.0's migrations applies exactly the rest, tenant row kept
 *              (new) an interrupted FRESH install (R254 + the first later migration, no logbook, no data) applies exactly
 *                    the rest, ledger = before + rest. The tenant-row check moves to INSTALLED-080 (below): a database
 *                    with tenant data and migrations pending is refused by the fresh-install floor UNLESS an upgrade
 *                    logbook row of 0.8.0 or later exists (B3 review-591 L-1 corrected this sentence), and a database
 *                    0.8.0 itself installed has one.
 *   INSTALLED-080 (NEW, B3 review-591 L-1) a NON-fresh database 0.8.0 installed, behind its code (the real start stopped
 *                    after UpgradeMigrationLedger1786721470000 by the test seam, which records the 0.8.0 instance row
 *                    0.8.0_TypeOrmMigrations failed), plus one tenant row. It passes the fresh-install floor and the
 *                    release floor. The real start (production seam) is then refused 65 by the fresh-install replay
 *                    rule (refused-populated: 0.7.0's instance commands never ran on it and it holds data; fail
 *                    closed, existing behaviour), nothing applied, rows intact; the release step (deploy-prepare, owner
 *                    login, mode none, production seam) applies exactly the rest, exit 0, the tenant rows unchanged.
 *   older      (old) reason /UnsupportedUpgradeStartError: .*older than every supported release.*Nothing was applied/
 *              (new) reason exactly 'FreshInstallRequiredError: <owner message>', the not-proven-fresh floor line, no
 *                    'upgrade floor:' line. Same why as R254.
 *   unknown (hole) (old) reason /not a supported release .*not contiguously/
 *              (new) as 'older'; the index is still not created and the ledger unchanged.
 *   legacy login (old) the cluster superuser on an R254 database: N1 refuses (UnapprovedProductionMigrationError)
 *              (new, B3 review-591 M-1, fix (a)) the runner checks the fresh-install floor on the legacy CF-41 branch too,
 *                    before N1: a legacy-login setup-db AND a legacy-login deploy-prepare (an approved apply run, the
 *                    real target guard, DB_TARGET=test, where nothing else would stop it) on R254 each give exit 65 with
 *                    exactly 'FreshInstallRequiredError: <owner message>', the not-proven-fresh floor line where the log
 *                    is visible, ledger and rows unchanged. N1 itself stays pinned on the legacy branch on an EMPTY
 *                    database (a proven fresh install passes the floor; N1 still refuses its unapproved migrations on
 *                    production, nothing created). Why: H140 refuses a pre-floor database on every login.
 *   The release floor's own refusals (older, hole, R254 passes) stay pinned by the pure release-floor.spec.ts.
 *   Fixture complete060 models 0.6.0's own start, so it passes freshInstallFloor: null (test target and disposable
 *   database only; refused anywhere else).
 *
 * GATED: TEST_DATABASE_URL must be crewflow_owner and TEST_DATABASE_URL_UNPOOLED the superuser of a loopback cluster marked
 * crewflow.disposable_cluster=on (ci-server's twenty-mode-check ci-db build). Databases are created per run and dropped.
 */
import { randomBytes } from 'node:crypto';
import { readdirSync } from 'node:fs';
import { join } from 'node:path';

import Redis from 'ioredis';
import { Client } from 'pg';

import { UPGRADE_COMMANDS, WORKSPACE_UPGRADE_COMMANDS } from '../../../../../engine/core-modules/upgrade/upgrade-commands/registry';
import { GuardedTarget, LockedMigrationOptions, runLockedMigrations } from '../locked-migration-runner';
import { codeMigrationNames, runMigrateOnStart } from './migrate-on-start';
import { RELEASE_MANIFESTS } from './release-floor';
import { migrationApprovalToken } from '../migration-approval';
import { runSetupDb, setupDbExitCode } from '../../setup-db';
import { deployPrepare, deployPrepareFailureExitCode } from '../../deploy-prepare';
import { FRESH_INSTALL_REQUIRED_MESSAGE } from '../../../../../engine/core-modules/upgrade/upgrade-version';
import { integrationTestDatabase } from '../../../core/integration-test-database-gate';

jest.setTimeout(900_000);

const OWNER_URL = process.env.TEST_DATABASE_URL?.trim() ?? '';
const ADMIN_URL = integrationTestDatabase().adminUrl;
const REDIS_URL = (process.env.TEST_REDIS_URL ?? process.env.REDIS_URL ?? '').trim();
// DEAD-07: the validated TEST pair decides (throws on an invalid pair); the opt-in is the owner login.
const RUN = integrationTestDatabase().app.login === 'crewflow_owner';
const describeIfOwnerCluster = RUN ? describe : describe.skip;

const MIGRATIONS_DIR = join(__dirname, '..', '..', '..', 'core', 'migrations');
const R254 = RELEASE_MANIFESTS.find((m) => m.id === 'R254')!.names;
// Every migration after R254, read from the chain itself (R256's two index migrations first, then whatever came later, e.g.
// TokenCleanupRotationOrder1786721460000), so a new migration does not need this spec edited.
const NEWER = codeMigrationNames(MIGRATIONS_DIR).filter((n) => !R254.includes(n));
if (NEWER[0] !== 'OutboxClaimIndexes1786721440000' || NEWER[1] !== 'RefreshTokenReplacedByIndex1786721450000') {
  throw new Error('the first two migrations after R254 must be the R256 index migrations (the resume and hole cases name them)');
}
/** Release 0.7.0: the last migration 0.6.0 ships (MetadataVersionState1786721560000, main 6564e74d; the C3 functions merged while the version was 0.6.0; 0.7.0 registers the step). */
const V060_LAST = 1786721560000;
/** Release 0.8.0: the last migration 0.7.0 ships (WorkspacePayrollRunTransitionGuard1786723510000, #370). */
const V070_LAST = 1786723510000;
/** Release 0.7.0's registries (0.8.0's bundles are not 0.7.0's). */
const throughMinor7 = <T,>(r: Readonly<Record<string, readonly T[]>>): Record<string, readonly T[]> => Object.fromEntries(Object.entries(r).filter(([k]) => /^0-[0-7]$/.test(k)));
const filesThrough = (lastTimestamp: number) =>
  readdirSync(MIGRATIONS_DIR)
    .filter((f) => /^\d{13}-[^.]+\.(ts|js)$/.test(f) && Number(f.slice(0, 13)) <= lastTimestamp)
    .map((f) => join(MIGRATIONS_DIR, f));

/** H140: the exact refusal a 0.8.0 start returns for a database a release older than the floor wrote. */
const FRESH_INSTALL_REQUIRED = `FreshInstallRequiredError: ${FRESH_INSTALL_REQUIRED_MESSAGE}`;
/** H140: the locked runner's floor line for a pre-floor history with no logbook row and migrations pending. */
const FLOOR_NOT_FRESH = /fresh-install floor: refused: this database is not a proven fresh install, has [1-9][0-9]* migration\(s\) pending and no upgrade logbook row of 0\.8\.0 or later/;
/** H140: neither later gate ran (the release floor logs 'upgrade floor:', the logbook check 'upgrade check ('). */
const laterGates = (lines: string[]) => lines.filter((l) => l.includes('upgrade floor:') || l.includes('upgrade check ('));

const RUN_ID = randomBytes(4).toString('hex');
const dbName = (kind: string) => `u1a_floor_${RUN_ID}_${kind}`;
const qi = (name: string) => {
  if (!/^u1a_floor_[0-9a-f]{8}_[a-z0-9]+$/.test(name)) throw new Error('not a database this spec creates');
  return `"${name}"`;
};
const withDb = (base: string, db: string) => {
  const u = new URL(base);
  u.pathname = `/${db}`;
  return u.toString();
};

describeIfOwnerCluster('the upgrade floor on real databases (production target seam, crewflow_owner)', () => {
  const created: string[] = [];
  const admin = (db = 'postgres') => new Client({ connectionString: withDb(ADMIN_URL, db), application_name: 'u1a-floor-spec' });
  const adminQuery = async <T = Record<string, unknown>>(db: string, sql: string, params: unknown[] = []): Promise<T[]> => {
    const c = admin(db);
    await c.connect();
    try {
      return (await c.query(sql, params)).rows as T[];
    } finally {
      await c.end();
    }
  };
  const productionSeam =
    (database: string): LockedMigrationOptions['assertTarget'] =>
    async (): Promise<GuardedTarget> => ({ target: 'production', app: { database, host: '127.0.0.1' } });
  const testSeam =
    (database: string): LockedMigrationOptions['assertTarget'] =>
    async (): Promise<GuardedTarget> => ({ target: 'test', app: { database, host: '127.0.0.1' } });

  async function createDatabase(db: string, template?: string): Promise<void> {
    if (template) await adminQuery('postgres', 'SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = $1 AND pid <> pg_backend_pid()', [template]);
    // sql-injection-reviewed: db and template pass qi() (this spec's own name pattern only), nothing else interpolated
    await adminQuery('postgres', `CREATE DATABASE ${qi(db)}${template ? ` TEMPLATE ${qi(template)}` : ''}`);
    created.push(db);
    // sql-injection-reviewed: db passes qi()
    await adminQuery('postgres', `ALTER DATABASE ${qi(db)} SET crewflow.disposable_test_database = 'true'`);
    // sql-injection-reviewed: db passes qi() (the provider grant of 01-crewflow-owner.sql, per database)
    await adminQuery(db, `GRANT CONNECT, CREATE, TEMPORARY ON DATABASE ${qi(db)} TO crewflow_owner WITH GRANT OPTION`);
  }

  const ledger = async (db: string) =>
    (await adminQuery<{ name: string }>(db, 'SELECT name FROM core.migrations ORDER BY timestamp, id')).map((r) => r.name);
  const tenantRows = async (db: string) =>
    (await adminQuery<{ orgs: number; named: number }>(db, `SELECT count(*)::int AS orgs, count(*) FILTER (WHERE slug = $1)::int AS named FROM core.organisation`, [`u1a-floor-${RUN_ID}`]))[0]!;
  const indexExists = async (db: string, name: string) =>
    (await adminQuery<{ ok: boolean }>(db, `SELECT to_regclass($1) IS NOT NULL AS ok`, [`core.${name}`]))[0]!.ok;

  /** The migrate-on-start decision, in process, with the production seam and the owner login on `db`. */
  async function migrateOnStart(db: string, extraEnv: Record<string, string> = {}, seamDatabase = db) {
    const lines: string[] = [];
    const result = await runMigrateOnStart(
      { migrationApprovalMode: 'none' },
      {
        env: { NODE_ENV: 'test', PG_DATABASE_URL: withDb(OWNER_URL, db), ...extraEnv } as NodeJS.ProcessEnv,
        log: (line) => lines.push(line),
        runner: (options) => runLockedMigrations({ ...options, assertTarget: productionSeam(seamDatabase), dotenvValues: {} }),
      },
    );
    return { result, lines };
  }

  const TPL = dbName('tpl');

  beforeAll(async () => {
    const [cluster] = await adminQuery<{ marker: string | null; superuser: boolean }>(
      'postgres',
      `SELECT current_setting('crewflow.disposable_cluster', true) AS marker, (SELECT rolsuper FROM pg_roles WHERE rolname = current_user) AS superuser`,
    );
    if (cluster?.marker !== 'on' || !cluster.superuser) throw new Error('refusing: TEST_DATABASE_URL_UNPOOLED is not the superuser of a disposable cluster');
    // The R254 template: a fresh owner-login install of exactly the v0.4.0 migration set, then one tenant row (so it is an
    // EXISTING database: the fresh-install proof fails from here on, as on a real deployment).
    await createDatabase(TPL);
    const built = await runLockedMigrations({
      label: 'u1a-floor-template',
      env: { NODE_ENV: 'test', PG_DATABASE_URL: withDb(OWNER_URL, TPL) },
      dotenvValues: {},
      mode: 'apply',
      approvalMode: 'none',
      requireOwnerLogin: true,
      assertTarget: testSeam(TPL),
      dataSourceOverrides: { migrations: filesThrough(1786721430000) },
      log: () => undefined,
    });
    expect(built.applied).toHaveLength(254);
    expect(await ledger(TPL)).toEqual([...R254]);
    await adminQuery(TPL, `INSERT INTO core.organisation (name, slug) VALUES ('U-1a floor organisation', $1)`, [`u1a-floor-${RUN_ID}`]);
  });

  afterAll(async () => {
    for (const db of created.reverse()) {
      // sql-injection-reviewed: db passes qi()
      await adminQuery('postgres', `DROP DATABASE IF EXISTS ${qi(db)} WITH (FORCE)`).catch(() => undefined);
    }
  });

  it('fresh: an EMPTY database installs the whole chain (the floor is never consulted on a proven fresh install)', async () => {
    const db = dbName('fresh');
    await createDatabase(db);
    const { result, lines } = await migrateOnStart(db);
    expect(result).toMatchObject({ outcome: 'ok', serve: true, state: 'EMPTY' });
    expect(result.applied.length).toBeGreaterThanOrEqual(256);
    expect(lines.join('\n')).not.toMatch(/upgrade floor:/);
  });

  /**
   * A 0.6.0-complete database: the R254 template upgraded by the migrations through `last` (as 0.6.0's start applied them,
   * through the test seam) plus the logbook row 0.6.0 leaves (superuser fixture on a disposable database).
   */
  async function complete060(db: string, last = V060_LAST): Promise<void> {
    await createDatabase(db, TPL);
    await runLockedMigrations({
      label: 'u1a-floor-060',
      env: { NODE_ENV: 'test', PG_DATABASE_URL: withDb(OWNER_URL, db) },
      dotenvValues: {},
      mode: 'apply',
      approvalMode: 'none',
      requireOwnerLogin: true,
      // H140: this fixture models 0.6.0's OWN start (pre-floor code), so the floor is off for it (test target + the
      // disposable-database marker createDatabase sets; refused anywhere else).
      freshInstallFloor: null,
      assertTarget: testSeam(db),
      dataSourceOverrides: { migrations: filesThrough(last) },
      log: () => undefined,
    });
    await adminQuery(db, `INSERT INTO core.upgrade_migration (name, status, attempt, executed_by_version, is_initial, workspace_id, forced) VALUES ('0.6.0_TypeOrmMigrations', 'completed', 1, '0.6.0', false, NULL, false)`);
  }

  /**
   * A 0.7.0-complete database: a 0.6.0-complete one upgraded by ONE real 0.7.0 start (runMigrateOnStart in process, the test
   * seam, the migrations 0.7.0 ships, the code pinned to 0.7.0 by the testUpgrade seam; HWS on: the template has no
   * workspace, so the HwsCutover has nothing to copy and completes, writing the activation sentinel).
   */
  async function complete070(db: string): Promise<void> {
    await complete060(db);
    const lines: string[] = [];
    const result = await runMigrateOnStart(
      { migrationApprovalMode: 'none' },
      {
        env: { NODE_ENV: 'test', PG_DATABASE_URL: withDb(OWNER_URL, db) } as NodeJS.ProcessEnv,
        log: (line) => lines.push(line),
        runner: (options) => runLockedMigrations({ ...options, assertTarget: testSeam(db), dotenvValues: {}, dataSourceOverrides: { ...options.dataSourceOverrides, migrations: filesThrough(V070_LAST) } }),
        testUpgrade: { codeVersion: '0.7.0', previousVersions: ['0.4.0', '0.5.0', '0.6.0'], upgradeFrom: { '0.7.0': ['0.6.0'] }, registry: throughMinor7(UPGRADE_COMMANDS) },
        testWorkspace: { registry: throughMinor7(WORKSPACE_UPGRADE_COMMANDS), workspaceIds: [] },
      },
    );
    expect([result.outcome, result.serve, lines.filter((l) => /FAILED|ERROR/.test(l))]).toEqual(['ok', true, []]);
    expect(await adminQuery(db, `SELECT count(*)::int AS n FROM core.upgrade_migration WHERE workspace_id IS NULL AND executed_by_version = '0.7.0' AND status = 'completed'`)).toEqual([{ n: 2 }]);
  }

  it('0.6.0-complete under 0.8.0: 65 behind, serve=false, nothing applied, the tenant rows and the logbook unchanged', async () => {
    const db = dbName('behind060');
    await complete060(db);
    const before = { ledger: await ledger(db), rows: await tenantRows(db), logbook: await adminQuery(db, 'SELECT id::text FROM core.upgrade_migration ORDER BY id') };
    const { result, lines } = await migrateOnStart(db);
    expect(result).toMatchObject({ outcome: 'behind', serve: false, applied: [] });
    // H140 (added): refused by the fresh-install floor, naming 0.6.0's row; no later gate ran.
    expect(result.reason).toBe(FRESH_INSTALL_REQUIRED);
    expect(lines.some((l) => l.includes('fresh-install floor: refused: the upgrade logbook holds rows written by 0.6.0, older than the fresh-install floor 0.8.0'))).toBe(true);
    expect(laterGates(lines)).toEqual([]);
    expect(await ledger(db)).toEqual(before.ledger);
    expect(await tenantRows(db)).toEqual(before.rows);
    expect(await adminQuery(db, 'SELECT id::text FROM core.upgrade_migration ORDER BY id')).toEqual(before.logbook);
  });

  describe('R254 and 0.7.0-complete databases are refused by 0.8.0 (H140); a database 0.8.0 installs is CURRENT, then tolerates AHEAD', () => {
    const r254 = dbName('r254');
    const v070 = dbName('v070');
    /** FRESH-080: an EMPTY database the real 0.8.0 start installs (H140: the only way a database reaches 0.8.0). */
    const db = dbName('fresh080');
    const ns = `u1afloor${RUN_ID}`;
    let redis: Redis | null = null;
    const k = (rest: string) => `crewflow:${ns}:${rest}`;

    beforeAll(async () => {
      await createDatabase(r254, TPL);
      await complete070(v070);
      await createDatabase(db);
      if (REDIS_URL) {
        redis = new Redis(REDIS_URL, { lazyConnect: true, maxRetriesPerRequest: 1 });
        await redis.connect();
        await redis.set(k('entitycache:user:u1:epoch'), '3');
        await redis.set(k('entitycache:user:u1:v3'), '{"cached":true}', 'EX', 300);
        await redis.set(`bull:${ns}:queue:1`, 'job', 'EX', 300);
        await redis.set(`${ns}-throttler-key`, '7', 'EX', 300);
        await redis.set(`rab:${ns}:heartbeat`, 'alive', 'EX', 300);
      }
    });

    afterAll(async () => {
      if (redis) {
        await redis.del(k('entitycache:user:u1:epoch'), k('entitycache:user:u1:v3'), `bull:${ns}:queue:1`, `${ns}-throttler-key`, `rab:${ns}:heartbeat`);
        redis.disconnect();
      }
    });

    it('R254 under 0.8.0 (H140): refused by the fresh-install floor (65 behind) before the release floor, nothing applied, rows and Redis untouched', async () => {
      const before = { ledger: await ledger(r254), rows: await tenantRows(r254) };
      expect(before.rows.named).toBe(1);
      const env: Record<string, string> = REDIS_URL ? { REDIS_URL, NODE_ENV: ns } : {};
      const { result, lines } = await migrateOnStart(r254, env);
      expect(result).toMatchObject({ outcome: 'behind', serve: false, applied: [] });
      expect(result.reason).toBe(FRESH_INSTALL_REQUIRED);
      expect(lines.some((l) => FLOOR_NOT_FRESH.test(l))).toBe(true);
      expect(laterGates(lines)).toEqual([]);
      expect(await ledger(r254)).toEqual(before.ledger);
      expect(await tenantRows(r254)).toEqual(before.rows);
      if (redis) {
        expect(lines.join('\n')).not.toMatch(/entity-cache epoch bumped/);
        expect(await redis.get(k('entitycache:user:u1:epoch'))).toBe('3');
      }
    });

    it('0.7.0-complete under 0.8.0 (H140): 65 behind, nothing applied, ledger / rows / logbook unchanged, Redis untouched', async () => {
      const before = { ledger: await ledger(v070), rows: await tenantRows(v070), logbook: await adminQuery(v070, 'SELECT id::text FROM core.upgrade_migration ORDER BY id') };
      expect(before.rows.named).toBe(1);
      const env: Record<string, string> = REDIS_URL ? { REDIS_URL, NODE_ENV: ns } : {};
      const { result, lines } = await migrateOnStart(v070, env);
      expect(result).toMatchObject({ outcome: 'behind', serve: false, applied: [] });
      expect(result.reason).toBe(FRESH_INSTALL_REQUIRED);
      expect(lines.some((l) => l.includes('fresh-install floor: refused: the upgrade logbook holds rows written by 0.6.0, 0.7.0, older than the fresh-install floor 0.8.0'))).toBe(true);
      expect(laterGates(lines)).toEqual([]);
      expect(await ledger(v070)).toEqual(before.ledger);
      expect(await tenantRows(v070)).toEqual(before.rows);
      expect(await adminQuery(v070, 'SELECT id::text FROM core.upgrade_migration ORDER BY id')).toEqual(before.logbook);
      if (redis) {
        expect(lines.join('\n')).not.toMatch(/entity-cache epoch bumped/);
        expect(await redis.get(k('entitycache:user:u1:epoch'))).toBe('3');
        expect(await redis.get(k('entitycache:user:u1:v3'))).toBe('{"cached":true}');
        expect(await redis.get(`bull:${ns}:queue:1`)).toBe('job');
        expect(await redis.get(`${ns}-throttler-key`)).toBe('7');
        expect(await redis.get(`rab:${ns}:heartbeat`)).toBe('alive');
      }
    });

    it('FRESH-080: the real 0.8.0 start installs an EMPTY database (the whole chain), bumps the entity-cache epoch exactly once, leaves every other Redis key intact', async () => {
      const all = codeMigrationNames(MIGRATIONS_DIR);
      const env: Record<string, string> = REDIS_URL ? { REDIS_URL, NODE_ENV: ns } : {};
      const { result, lines } = await migrateOnStart(db, env);
      expect(result).toMatchObject({ outcome: 'ok', serve: true, state: 'EMPTY' });
      expect(result.applied).toEqual(all);
      expect(await ledger(db)).toEqual(all);
      if (redis) {
        expect(lines.join('\n')).toContain(`entity-cache epoch bumped after ${all.length} applied migration`);
        expect(await redis.get(k('entitycache:user:u1:epoch'))).toBe('4');
        expect(await redis.get(k('entitycache:user:u1:v3'))).toBe('{"cached":true}');
        expect(await redis.get(`bull:${ns}:queue:1`)).toBe('job');
        expect(await redis.get(`${ns}-throttler-key`)).toBe('7');
        expect(await redis.get(`rab:${ns}:heartbeat`)).toBe('alive');
      }
      // The tenant row CURRENT then checks (the template's existing statement).
      await adminQuery(db, `INSERT INTO core.organisation (name, slug) VALUES ('U-1a floor organisation', $1)`, [`u1a-floor-${RUN_ID}`]);
      expect((await tenantRows(db)).named).toBe(1);
    });

    it('CURRENT: nothing applied, no epoch bump, the tenant rows unchanged', async () => {
      const epoch = redis ? await redis.get(k('entitycache:user:u1:epoch')) : null;
      const rows = await tenantRows(db);
      const env: Record<string, string> = REDIS_URL ? { REDIS_URL, NODE_ENV: ns } : {};
      const { result, lines } = await migrateOnStart(db, env);
      expect(result).toMatchObject({ outcome: 'ok', serve: true, state: 'CURRENT', applied: [] });
      expect(lines.join('\n')).not.toMatch(/entity-cache epoch bumped/);
      if (redis) expect(await redis.get(k('entitycache:user:u1:epoch'))).toBe(epoch);
      expect(await tenantRows(db)).toEqual(rows);
    });

    it('AHEAD (an image rollback): allowed, nothing applied', async () => {
      const before = await ledger(db);
      await adminQuery(db, `INSERT INTO core.migrations (timestamp, name) VALUES (1799999999999, 'FutureRelease1799999999999')`);
      const { result } = await migrateOnStart(db);
      expect(result).toMatchObject({ outcome: 'ok', serve: true, state: 'AHEAD', applied: [] });
      expect(await ledger(db)).toEqual([...before, 'FutureRelease1799999999999']);
    });

    it('the locked session on another database than the guarded one: identity (67), never a migration failure', async () => {
      const { result } = await migrateOnStart(db, {}, 'some_other_database');
      expect(result).toMatchObject({ outcome: 'identity', serve: false });
      expect(result.reason).toMatch(/MigrationSessionDatabaseError/);
    });
  });

  it('resume (H140): an interrupted FRESH install (R254 + the first later migration, no logbook, no data) applies exactly the rest', async () => {
    const db = dbName('resume');
    await createDatabase(db);
    // What an interrupted fresh install leaves: the migrations through the first one after R254 committed, no logbook row,
    // no tenant data (a fixture build on the test target, as the template is built).
    await runLockedMigrations({
      label: 'u1a-floor-080-partial',
      env: { NODE_ENV: 'test', PG_DATABASE_URL: withDb(OWNER_URL, db) },
      dotenvValues: {},
      mode: 'apply',
      approvalMode: 'none',
      requireOwnerLogin: true,
      assertTarget: testSeam(db),
      dataSourceOverrides: { migrations: filesThrough(Number(NEWER[0]!.slice(-13))) },
      log: () => undefined,
    });
    const before = await ledger(db);
    expect(before).toEqual([...R254, NEWER[0]]);
    const rest = codeMigrationNames(MIGRATIONS_DIR).filter((n) => !before.includes(n));
    expect(rest.length).toBeGreaterThanOrEqual(1);
    const { result, lines } = await migrateOnStart(db);
    expect(result).toMatchObject({ outcome: 'ok', serve: true, applied: rest });
    expect(lines.some((l) => l.includes('fresh-install floor: refused'))).toBe(false);
    expect(await ledger(db)).toEqual([...before, ...rest]);
  });

  it('older than the floor (H140): 65 behind, refused by the fresh-install floor before the release floor, serve=false (Part B: there is no failure policy), ledger and rows unchanged', async () => {
    const db = dbName('older');
    await createDatabase(db, TPL);
    await adminQuery(db, `DELETE FROM core.migrations WHERE name = ANY($1::text[])`, [R254.slice(-4)]);
    const ledgerBefore = await ledger(db);
    const rowsBefore = await tenantRows(db);
    const { result, lines } = await migrateOnStart(db);
    expect(result).toMatchObject({ outcome: 'behind', serve: false, applied: [] });
    expect(result).not.toHaveProperty('policy'); // CREWFLOW_UPGRADE_FAILURE and its policy were removed (Part B3)
    expect(result.reason).toBe(FRESH_INSTALL_REQUIRED);
    expect(lines.some((l) => FLOOR_NOT_FRESH.test(l))).toBe(true);
    expect(laterGates(lines)).toEqual([]);
    expect(await ledger(db)).toEqual(ledgerBefore);
    expect(await tenantRows(db)).toEqual(rowsBefore);
  });

  it('unknown history (a hole: 1786721450000 recorded, 1786721440000 not; H140): 65 behind, refused by the fresh-install floor, nothing applied', async () => {
    const db = dbName('hole');
    await createDatabase(db, TPL);
    await adminQuery(db, `INSERT INTO core.migrations (timestamp, name) VALUES (1786721450000, $1)`, [NEWER[1]]);
    const { result, lines } = await migrateOnStart(db);
    expect(result).toMatchObject({ outcome: 'behind', serve: false, applied: [] });
    expect(result.reason).toBe(FRESH_INSTALL_REQUIRED);
    expect(lines.some((l) => FLOOR_NOT_FRESH.test(l))).toBe(true);
    expect(laterGates(lines)).toEqual([]);
    expect(await ledger(db)).toEqual([...R254, NEWER[1]]);
    expect(await indexExists(db, 'email_outbox_claim_idx')).toBe(false);
  });

  /** B3 review-591 M-1: a legacy (non-owner) login's environment: the cluster superuser, the real target guard, DB_TARGET=test. */
  const legacyEnv = (db: string, extra: Record<string, string> = {}): NodeJS.ProcessEnv => {
    const env: NodeJS.ProcessEnv = { PATH: process.env.PATH, NODE_ENV: 'test', DB_TARGET: 'test', PG_DATABASE_URL: withDb(ADMIN_URL, db), ...extra };
    if (process.platform === 'win32' && process.env.SystemRoot) env.SystemRoot = process.env.SystemRoot;
    return env;
  };

  it('review-591 M-1: a legacy-login setup-db (apply, DB_TARGET=test) on an R254 database: exit 65 with the exact owner line, nothing applied, rows intact', async () => {
    const db = dbName('legacysetup');
    await createDatabase(db, TPL);
    const before = { ledger: await ledger(db), rows: await tenantRows(db) };
    expect(before.ledger).toEqual([...R254]);
    const error = await runSetupDb(legacyEnv(db)).then(
      () => null,
      (e: unknown) => e,
    );
    expect(error).toBeInstanceOf(Error);
    expect(`${(error as Error).name}: ${(error as Error).message}`).toBe(FRESH_INSTALL_REQUIRED);
    expect(setupDbExitCode(error)).toBe(65);
    expect(await ledger(db)).toEqual(before.ledger);
    expect(await tenantRows(db)).toEqual(before.rows);
  });

  it('review-591 M-1: a legacy-login deploy-prepare (an approved apply run, DB_TARGET=test) on an R254 database: exit 65 with the exact owner line, nothing applied, rows intact', async () => {
    const db = dbName('legacyprep');
    await createDatabase(db, TPL);
    const before = { ledger: await ledger(db), rows: await tenantRows(db) };
    expect(before.ledger).toEqual([...R254]);
    // The token of exactly the set pending on R254, so without the floor this run WOULD apply (F5 approves it).
    const token = migrationApprovalToken(codeMigrationNames(MIGRATIONS_DIR).filter((n) => !R254.includes(n)));
    const lines: string[] = [];
    const error = await deployPrepare({
      env: legacyEnv(db, { CREWFLOW_MIGRATION_APPROVED: token }),
      argv: [],
      log: (line) => lines.push(line),
      runner: (options) => runLockedMigrations({ ...options, dotenvValues: {} }),
      deriveGuardEnv: async () => null,
      cacheFlush: async () => {
        throw new Error('not reached: nothing may be flushed');
      },
      postChecks: async () => {
        throw new Error('not reached: nothing was applied');
      },
    }).then(
      () => null,
      (e: unknown) => e,
    );
    expect(error).toBeInstanceOf(Error);
    expect(`${(error as Error).name}: ${(error as Error).message}`).toBe(FRESH_INSTALL_REQUIRED);
    expect(deployPrepareFailureExitCode(error)).toBe(65);
    expect(lines.some((l) => l.startsWith('apply run:'))).toBe(true);
    expect(lines.some((l) => l.includes('LEGACY migration identity'))).toBe(true);
    expect(lines.some((l) => FLOOR_NOT_FRESH.test(l))).toBe(true);
    expect(await ledger(db)).toEqual(before.ledger);
    expect(await tenantRows(db)).toEqual(before.rows);
  });

  it('the legacy (non-owner) login keeps N1 (review-591 M-1: now on an EMPTY database, which passes the floor): the cluster superuser on production is refused by the approval list, nothing created', async () => {
    const db = dbName('legacy');
    await createDatabase(db);
    const lines: string[] = [];
    await expect(
      runLockedMigrations({
        label: 'u1a-floor-legacy',
        env: { NODE_ENV: 'test', PG_DATABASE_URL: withDb(ADMIN_URL, db) },
        dotenvValues: {},
        mode: 'check',
        assertTarget: productionSeam(db),
        log: (line) => lines.push(line),
      }),
    ).rejects.toMatchObject({ name: 'UnapprovedProductionMigrationError' });
    expect(lines.some((l) => l.includes('fresh-install floor: refused'))).toBe(false);
    expect(await indexExists(db, 'migrations')).toBe(false);
  });

  it('INSTALLED-080 (B3 review-591 L-1): a NON-fresh database 0.8.0 installed, behind its code, with tenant data: past the floor; the start refuses it (replay rule), the release step applies exactly the rest and keeps the tenant rows', async () => {
    const db = dbName('installed080');
    await createDatabase(db);
    // The real 0.8.0 start, stopped after UpgradeMigrationLedger1786721470000 by the test seam (test target, the disposable
    // marker): it ends in its post-checks (68, never serving) or ok, and records the 0.8.0 instance row on the way.
    const stopBefore = '1786721480000';
    const built: string[] = [];
    const partial = await runMigrateOnStart(
      { migrationApprovalMode: 'none' },
      {
        env: { NODE_ENV: 'test', PG_DATABASE_URL: withDb(OWNER_URL, db), CREWFLOW_MIGRATION_TEST_STOP_BEFORE: stopBefore } as NodeJS.ProcessEnv,
        log: (line) => built.push(line),
        runner: (options) => runLockedMigrations({ ...options, assertTarget: testSeam(db), dotenvValues: {} }),
      },
    );
    expect(partial.outcome === 'ok' || (partial.outcome === 'postCheck' && partial.serve === false)).toBe(true);
    const all = codeMigrationNames(MIGRATIONS_DIR);
    const before = await ledger(db);
    expect(before).toEqual(all.filter((n) => Number(n.slice(-13)) < Number(stopBefore)));
    expect(built.some((l) => /upgrade logbook: 0\.8\.0_TypeOrmMigrations failed \(attempt \d+\)/.test(l))).toBe(true);
    // Tenant data (the template's existing statement): from here on the fresh-install proof fails, as on a real deployment.
    await adminQuery(db, `INSERT INTO core.organisation (name, slug) VALUES ('U-1a floor organisation', $1)`, [`u1a-floor-${RUN_ID}`]);
    const rows = await tenantRows(db);
    expect(rows.named).toBe(1);
    const rest = all.filter((n) => !before.includes(n));
    expect(rest.length).toBeGreaterThanOrEqual(1);
    // The real start: past the fresh-install floor (its 0.8.0 instance row) and the release floor, then refused by the
    // fresh-install replay rule (refused-populated: 0.7.0's instance commands never ran here and the database holds data;
    // fail closed, existing behaviour). Nothing applied, the rows intact.
    const start = await migrateOnStart(db);
    expect(start.result).toMatchObject({ outcome: 'behind', serve: false, applied: [] });
    expect(start.result.reason).toMatch(/^FreshInstallReplayRefusedError: refused-populated: /);
    expect(start.lines.some((l) => l.includes('fresh-install floor: refused'))).toBe(false);
    expect(start.lines.some((l) => l.includes('fresh install not proven'))).toBe(true);
    expect(start.lines.some((l) => l.includes('upgrade floor: upgrade floor passed'))).toBe(true);
    expect(await ledger(db)).toEqual(before);
    expect(await tenantRows(db)).toEqual(rows);
    // The release step (deploy-prepare, owner login, approval mode none, the production seam): past both floors, it applies
    // exactly the rest and the tenant rows are unchanged (what BEHIND-2b runs as a child, plus the rows).
    const lines: string[] = [];
    const code = await deployPrepare({
      env: { PATH: process.env.PATH, NODE_ENV: 'test', PG_DATABASE_URL: withDb(OWNER_URL, db), ...(process.platform === 'win32' && process.env.SystemRoot ? { SystemRoot: process.env.SystemRoot } : {}) },
      argv: [],
      log: (line) => lines.push(line),
      runner: (options) => runLockedMigrations({ ...options, assertTarget: productionSeam(db), dotenvValues: {} }),
      deriveGuardEnv: async () => null,
      cacheFlush: async () => {
        throw new Error('not reached: no flush was requested');
      },
    });
    expect(code).toBe(0);
    expect(lines.some((l) => l.includes('fresh-install floor: refused'))).toBe(false);
    expect(lines.some((l) => l.includes('fresh install not proven'))).toBe(true);
    expect(lines).toContain(`done: applied ${rest.join(', ')}`);
    expect(await ledger(db)).toEqual([...before, ...rest]);
    expect(await tenantRows(db)).toEqual(rows);
  });
});
