/**
 * B2 tests (OWNER-DB-ULTIMATE.md Part B3; UPGRADE-LEDGER-INTERFACE.md §3): the upgrade logbook driven by B1's REAL start path
 * (the migrate-on-start child twenty-migrate.ts) and the manual `upgrade --force` command, as CHILD PROCESSES on per-case
 * disposable databases of the test cluster, as crewflow_owner. Every case asserts the database afterwards (core.migrations,
 * core.upgrade_migration, the seeded tenant data), never only the exit code.
 *
 *   Release 0.8.0 (strict upgrade from 0.7.0; lead ruling on #353, test restatement): the code version is 0.8.0, and the
 *   child-process start path cannot be pinned to an older one (CREWFLOW_APP_VERSION must equal package.json). So:
 *   - PINNED to 0.7.0: LU-2a, the 0.7.0 upgrade itself (0.6.0-complete -> 0.7.0, HwsCutover with and without the backup),
 *     through the REAL start path IN PROCESS with the code pinned by the testUpgrade seam (Cluster.start070);
 *   - REWRITTEN against a "0.7.0-COMPLETE" baseline (Cluster.build070Complete: a 0.6.0-complete copy that ONE real 0.7.0
 *     start upgraded with a verified backup: cutover done, one activation row, every workspace at level 27,
 *     0.7.0's logbook): LU-2b, LU-4, LU-5, LU-6, LU-7, LU-8, LU-9, LU-10, LU-11, LU-12 (the --force cases), LU-13, LU-14;
 *   - NEW for 0.8.0: LU-15 a 0.6.0-complete database is refused with 65 (behind, serve=false), and LU-16 a database that
 *     is not 0.7.0-complete (0.7.0's cutover refused: no backup marker) is refused with 65;
 *   - UNCHANGED (no version-specific baseline): LU-1, LU-3, LU-12 (superuser, BYPASSRLS).
 *   Every start carries a backup marker the cutover's REAL checks accept (Cluster.backupEnv). No seam skips the cutover.
 *   The 0.6.0 adoption rules themselves are pinned by the pure decision specs (ledger-decision.spec, upgrade-version-check.spec).
 *   LU-1   the code version never adopts: an R254 / R256 history (no logbook) on a production target is refused with 65.
 *   LU-2a  (pinned 0.7.0) from a 0.6.0-complete database: without the backup the cutover step fails (70, serves, nothing
 *          copied); with it one start applies 0.7.0, every step recorded once, every workspace verified at level 27 (lead
 *          decision (e) on a real 0.7.0 schema), seeded core facts identical, a restart adds NO row.
 *   LU-2b  from a 0.7.0-complete database: one 0.8.0 start applies 0.8.0, its one instance step recorded once, every
 *          workspace at the code level, seeded core facts identical, a restart adds NO row.
 *   LU-3   an older history (R254 minus its last four) and a holed one -> 65, nothing applied, no logbook row.
 *   LU-4   a failed upgrade COMMAND -> `failed` attempt 1, the next start attempt 2, fixed -> completed 3; never `started`.
 *   LU-5   a crash inside the migrations step (SIGKILL on the ledger migration's start event) -> no row; the next start
 *          re-runs it and records attempt 1.
 *   LU-6   the lock race: two starts at once -> no duplicate (name, attempt); both serve.
 *   LU-7   every upgrade command run twice is idempotent.
 *   LU-8   previous version incomplete (a skipped release) -> 65, nothing applied; `upgrade --force` applies with forced = true.
 *   LU-9   --force is unreachable from the environment.
 *   LU-10  a failed MIGRATION -> 66, refused, retried next start; a failed COMMAND only -> 70, serves (readyz upgradeFailed true).
 *   LU-11  rollback (a newer version completed in the ledger) -> serves with a WARNING (child 0, API boot gates pass); a
 *          loosened known object (NO FORCE) -> refused at the API boot gate (`force-rls`).
 *   LU-12  security refusals stay fatal, also under --force: the superuser login, BYPASSRLS, RLS disabled (post-check 68),
 *          NO FORCE (the API boot gate; the migrate child checks ENABLE only).
 *   LU-15  a 0.6.0-complete database under 0.8.0: 65 (behind, serve=false), nothing applied, nothing recorded.
 *   LU-16  a database whose 0.7.0 did not complete (its cutover refused without a backup marker: 70, workspaces pending): 0.8.0
 *          refuses with 65.
 *          (PG < 16: the container suite, L10, with a real PostgreSQL 15 image.)
 *
 * Gated on b1() (B1's modules on the branch) and an owner-login disposable cluster (crewflow.disposable_cluster=on).
 *
 * H140 (owner decision 2026-12-27 22:55, fresh install only: 0.8.0 is the fresh-install floor, CREWFLOW_UPGRADE_FROM_VERSIONS
 * ['0.8.0'] = []). A 0.8.0 start refuses every database a release older than the floor wrote, so the "0.7.0-COMPLETE"
 * baseline above is now a refusal case, and every mechanics case is re-based on a database 0.8.0 ITSELF installed. Same
 * number of mechanics cases (attempts, lock race, SIGKILL, --force, rollback, post-check); changed expectations, for review:
 *   Baselines (new): TPL080 = an EMPTY database the REAL 0.8.0 child start installed fresh, then the deploy-order seed and
 *     its workspaces provisioned at 0.8.0 as workspace creation leaves them (Cluster.seedAt, the statements of
 *     build060Complete); EMPTY = a new empty database (a fresh install, for the cases that need migrations pending: under
 *     H140 a database with tenant data and migrations pending is refused unless an upgrade logbook row of 0.8.0 or later
 *     exists (B3 review-591 L-1 corrected this sentence); these cases need no tenant data, and the apply-keeps-tenant-data
 *     check on such a database is release-floor.integration.spec.ts INSTALLED-080);
 *     FORCED = an EMPTY database installed by `upgrade --force` whose last (probe) command failed (only forced 0.8.0 rows,
 *     0.8.0 not complete), then seeded like TPL080: the one H140 history where the --force mechanics still apply.
 *   LU-2b (old) from 0.7.0-complete: one 0.8.0 start applies 0.8.0 (exit 0), steps once, workspaces at the code level,
 *               0.8.0_SyncStandardObjects wrote 27 / 393 / 122 per organisation, a restart adds nothing
 *         (new) from 0.7.0-complete: 65 behind, serve=false, migrations / logbook / facts identical, the activation row
 *               count unchanged, the floor line naming 0.6.0 and 0.7.0's rows; AND on TPL080: every instance step
 *               (0.7.0's replayed ones, 0.8.0's migrations step and both organisation steps) completed exactly once, the
 *               workspaces READY at the code level, one activation row, a restart adds NO row and NO fact difference
 *               (stronger than the old META allowance). Note (B3 review-591 I-1): on TPL080 "READY at the code level" comes
 *               from the seedAt fixture (it provisions the workspaces at the current template), not from the start's
 *               workspace stepping. The SyncStandardObjects-on-existing-workspaces count has no H140
 *               path (a workspace 0.8.0 creates is built from the current template, its cursor at 0.8.0's last step);
 *               a new workspace's 27 objects / 393 fields stay pinned by standard-objects-new-workspace.integration.spec.ts.
 *   LU-10 (66) (old) from 0.7.0-complete (new) EMPTY, the failing migration = the code's last one (after the logbook
 *               migration, so the failed step is recorded); every assertion unchanged.
 *   LU-4/LU-10 (70), LU-6 (failing race), LU-7, LU-11, LU-13 (old) from / upgraded from 0.7.0-complete (new) TPL080;
 *               every assertion unchanged. LU-13's fixture DELETE of the 0.6.0 / 0.7.0 instance rows is replaced by an
 *               assertion that no instance row was executed by another version (the floor has no previous version).
 *   LU-5, LU-6 (race) (old) from 0.7.0-complete (new) EMPTY (LU-5 kills on the code's last migration); unchanged.
 *   LU-8  (old) a skipped release (only 0.3.0 completed): 65; `upgrade --force` applies (forced = true); normal starts serve
 *         (new) FORCED (with the probes): 65 ('upgrade check (0.8.0): refused: the upgrade logbook holds rows of 0.8.0 but no
 *               completed or unforced start'); `upgrade --force` applies (every added row forced); normal starts serve.
 *               ADDED (LU-8b): the skipped release (TPL080, the same two fixture statements) is refused 65 by the start AND
 *               by `upgrade --force` (H140: --force never skips the floor), nothing applied or recorded.
 *   LU-14, LU-9, LU-12 (RLS disabled), LU-12 (NO FORCE) (old) the skipped release (new) FORCED, every start and command
 *               carrying the probe env (without it 0.8.0's own last step is complete and the start would serve);
 *               every assertion unchanged except one in LU-14: (old) "no instance row executed by 0.8.0" (new) "no UNFORCED
 *               instance row executed by 0.8.0" (FORCED has forced 0.8.0 rows by construction; "version started" counts
 *               unforced rows only, so the case still proves the workspace is_initial row does not count). Why: the skipped release is now refused by the floor under --force too, so it
 *               no longer separates "--force applies" from "the environment cannot force".
 *   Added (B3 review-591 L-2): LU-2b's 0.7.0-complete refusal, LU-8's refused start and both LU-8b refusals pin the exact
 *     user-visible line 'FreshInstallRequiredError: <owner message>' (LU-8b's --force check was a bare
 *     'FreshInstallRequiredError'; now the whole line).
 */
import { randomBytes } from 'node:crypto';

import { Client } from 'pg';

import { resolveIntegrationTestDatabase } from '../../database/typeorm/core/test-database-guard';
import { codeMigrationNames } from '../../database/typeorm/scripts/migrate/owner-login/migrate-on-start';
import { codeWorkspaceStructureLevel } from '../../engine/core-modules/upgrade/workspace-structure-level';
import { apiBootGateRefusal, b1, EXIT, LedgerRow, loginOf, migrationsStep, Query, urls, withDatabase } from './ledger-contract';
import { attemptProblems, Cluster, factDifferences, R254_LAST, R256_LAST, V070 } from './ledger-fixtures';
import { FRESH_INSTALL_REQUIRED_MESSAGE } from '../../engine/core-modules/upgrade/upgrade-version';

jest.setTimeout(1_800_000);

const env = resolveIntegrationTestDatabase(process.env);
const RUN = b1() !== null && loginOf(env.appUrl) === 'crewflow_owner';
const describeIfB1 = RUN ? describe : describe.skip;

const instanceInitial = (rows: LedgerRow[]) => rows.filter((r) => r.is_initial && r.workspace_id === null);
const ids = (rows: LedgerRow[]) => rows.map((r) => r.id);
/**
 * What a start that stops AT `stopAt` (failed or killed there) leaves in core.migrations: the starting set plus every code
 * migration ordered before `stopAt` (each commits on its own; e.g. XP-09's TokenCleanupRotationOrder1786721460000 sorts
 * just before the logbook migration), and nothing at or after it. Derived from the code, never a literal list.
 */
const appliedBefore = (before: string[], stopAt: string): string[] => {
  const ts = (n: string) => Number(n.slice(-13));
  const names = new Set(before);
  for (const n of codeMigrationNames()) if (ts(n) < ts(stopAt)) names.add(n);
  return [...names].sort((a, b) => ts(a) - ts(b));
};
const of = (rows: LedgerRow[], name: string) => rows.filter((r) => r.name === name && r.workspace_id === null).map((r) => [r.status, r.attempt]);

describeIfB1("the upgrade logbook on real databases (Part B3, B1's start path and upgrade --force)", () => {
  const B1 = b1()!;
  const cl = new Cluster(env.appUrl, env.adminUrl, randomBytes(4).toString('hex'));
  const TPL254 = cl.dbName('tpl254');
  const TPL256 = cl.dbName('tpl256');
  /** 0.6.0-complete (every 0.6.0 migration, 0.6.0's logbook), and 0.7.0-complete (that, upgraded by ONE real 0.7.0 start). */
  const TPL060 = cl.dbName('tpl060');
  const TPL070 = cl.dbName('tpl070');
  /** H140: a database the REAL 0.8.0 start installed fresh, then seeded (Cluster.seedAt). */
  const TPL080 = cl.dbName('tpl080');
  const V = B1.currentVersion;
  const commands = B1.upgradeCommands();
  /** §78: 0.8.0's organisation commands' instance steps, in registration order (§75 StaffDocumentPermissionsBackfill, §76a FlagCeoRoleWideCategories). */
  const ORG_STEPS = [`${V}_StaffDocumentPermissionsBackfill_1786724200000`, `${V}_FlagCeoRoleWideCategories_1786724260000`];
  /**
   * The command cases use B1's test probes (interface §4): two no-op commands appended to the code version (after 0.8.0's
   * own organisation command); the LAST one is the one made to fail.
   */
  const PROBES = ['B2ProbeAlpha', 'B2ProbeOmega'] as const;
  const probeEnv = B1.seams.probeEnv(PROBES);
  const failEnv = { ...probeEnv, ...B1.seams.failCommandEnv(PROBES[1]) };
  const lastCommand = () => {
    const s = B1.stepsOf(V, PROBES);
    return s[s.length - 1]!;
  };

  /** B1's isVersionComplete as crewflow_owner on `db` (one transaction, rolled back). */
  async function complete(db: string, version = V, probes: readonly string[] = []): Promise<boolean> {
    const c = new Client({ connectionString: withDatabase(env.appUrl, db), application_name: 'b2-ledger-upgrade-spec' });
    await c.connect();
    try {
      await c.query('BEGIN');
      const q: Query = async (sql, params) => (await c.query(sql, params as unknown[])).rows;
      return await B1.isVersionComplete(q, version, probes);
    } finally {
      await c.query('ROLLBACK').catch(() => undefined);
      await c.end();
    }
  }

  beforeAll(async () => {
    urls.owner = env.appUrl;
    urls.admin = env.adminUrl;
    await cl.assertDisposable();
    expect(await cl.buildRelease(TPL254, R254_LAST)).toBe(254);
    await cl.seed(TPL254);
    expect(await cl.buildRelease(TPL256, R256_LAST)).toBe(256);
    await cl.seed(TPL256);
    // R254 / R256 carry no logbook: adoption reads that as "no record" (Twenty skips the check when nothing is recorded).
    expect([await cl.ledgerExists(TPL254), await cl.ledgerExists(TPL256)]).toEqual([false, false]);
    expect(V).toBe('0.8.0');
    await cl.build060Complete(TPL060);
    await cl.build070Complete(TPL070, TPL060);
    // The 0.8.0 start of a 0.7.0-complete copy has migrations to apply (0.8.0's own): H140 refuses it (LU-2b).
    const names070 = await cl.migrationNames(TPL070);
    expect(codeMigrationNames().filter((n) => !names070.includes(n)).length).toBeGreaterThan(0);
    // H140: TPL080, installed by the real 0.8.0 child start on an EMPTY database, then seeded.
    await cl.createDatabase(TPL080);
    const installed = await B1.start(TPL080);
    expect([installed.exitCode, installed.serve]).toEqual([EXIT.ok, true]);
    await cl.seedAt(TPL080, V);
  });

  afterAll(async () => {
    await cl.dropAll();
    cl.removeBackups();
  });

  /** Per database: the backup marker env (made once, the first time a start needs it). */
  const backups = new Map<string, Record<string, string>>();
  const backupOf = async (db: string) => {
    if (!backups.has(db)) backups.set(db, { ...(await cl.backupEnv(db)) });
    return backups.get(db)!;
  };
  /** The start path with this database's verified backup marker (the HwsCutover refuses to copy without one). */
  const start = async (db: string, opts: Parameters<typeof B1.start>[1] = {}) => B1.start(db, { ...opts, env: { ...(await backupOf(db)), ...(opts?.env ?? {}) } });
  /** A per-case copy of a template (default: 0.7.0-complete, what 0.8.0 upgrades from). */
  async function from070(kind: string, template: string = TPL070): Promise<string> {
    const db = cl.dbName(kind);
    await cl.createDatabase(db, template);
    return db;
  }
  /** H140: a per-case copy of TPL080 (a database 0.8.0 installed, seeded). */
  const from080 = (kind: string) => from070(kind, TPL080);
  /** H140: a per-case EMPTY database (a fresh install: the only place migrations are pending under the floor). */
  async function emptyDb(kind: string): Promise<string> {
    const db = cl.dbName(kind);
    await cl.createDatabase(db);
    return db;
  }
  /** H140: the code's last migration (after UpgradeMigrationLedger1786721470000, so a failure there is recorded). */
  const lastMigration = () => codeMigrationNames().at(-1)!;
  /** H140: the logbook check's refusal of a database with only forced rows of the floor release. */
  const FORCED_ONLY_REFUSED = 'upgrade check (0.8.0): refused: the upgrade logbook holds rows of 0.8.0 but no completed or unforced start';
  /** B3 review-591 L-2: the exact user-visible refusal (the owner's H140 text), pinned wherever FreshInstallRequiredError is the outcome. */
  const FRESH_INSTALL_REQUIRED = `FreshInstallRequiredError: ${FRESH_INSTALL_REQUIRED_MESSAGE}`;
  /**
   * H140 FORCED: an EMPTY database installed by `upgrade --force` whose last probe command failed, so every instance row is
   * forced and 0.8.0 (with the probes) is not complete; then seeded like TPL080 (data written after the install).
   */
  async function forcedHistory(kind: string): Promise<string> {
    const db = await emptyDb(kind);
    const forced = await B1.forceUpgrade(db, { env: { ...(await backupOf(db)), ...failEnv } });
    expect(forced.exitCode).not.toBe(EXIT.ok);
    const rows = (await cl.ledger(db)).filter((r) => r.workspace_id === null);
    expect(rows.length).toBeGreaterThan(0);
    expect(rows.filter((r) => !r.forced)).toEqual([]);
    expect(of(rows, lastCommand())).toEqual([['failed', 1]]);
    await cl.seedAt(db, V);
    return db;
  }

  // ------------------------------------------------------------------------------------------------------- LU-1 / LU-2
  for (const [release, template] of [
    ['R254', () => TPL254],
    ['R256', () => TPL256],
  ] as const) {
    it(`LU-1 the code version never adopts: an ${release} history (no logbook) on a production target is refused with 65, nothing applied`, async () => {
      const db = cl.dbName(`noadopt${release.toLowerCase()}`);
      await cl.createDatabase(db, template());
      const before = { names: await cl.migrationNames(db), facts: await cl.facts(db) };
      const out = await B1.startProduction(db);
      expect([out.exitCode, out.serve]).toEqual([EXIT.behind, false]);
      expect(await cl.migrationNames(db)).toEqual(before.names);
      expect(await cl.ledgerExists(db)).toBe(false);
      expect(factDifferences(before.facts, await cl.facts(db))).toEqual([]);
    });
  }

  it('LU-2a (pinned to 0.7.0) from a 0.6.0-complete database: no backup -> the cutover step fails (70, serves); with it one 0.7.0 start applies 0.7.0, every step once, every workspace verified at level 27, core facts identical, a restart adds nothing', async () => {
    const db = await from070('from060', TPL060);
    const before = { facts: await cl.facts(db), ids: ids(await cl.ledger(db)) };
    const cutoverStep = B1.stepsOf(V070).find((n) => /_HwsCutover_/.test(n))!;
    expect(cutoverStep).toBeTruthy();
    const workspaces = (await cl.admin<{ id: string }>(db, 'SELECT id::text AS id FROM core.manager_workspace ORDER BY id')).map((r) => r.id);
    expect(workspaces.length).toBeGreaterThan(0);
    // Without the backup marker: the cutover refuses to copy (owner rule), the step fails, the API serves (70).
    const refused = await cl.start070(db);
    expect([refused.outcome, refused.serve]).toEqual(['degradedContinue', true]);
    expect(of(await cl.ledger(db), cutoverStep)).toEqual([['failed', 1]]);
    expect(factDifferences(before.facts, await cl.facts(db))).toEqual([]);
    // With the verified backup: the release completes in one start.
    const first = await cl.start070(db, await backupOf(db));
    expect([first.outcome, first.serve]).toEqual(['ok', true]);
    expect(first.upgrade).toMatchObject({ codeVersion: V070, adoptedFrom: null, forced: false });
    const rows = await cl.ledger(db);
    expect(instanceInitial(rows)).toEqual([]);
    expect(of(rows, migrationsStep(V070))).toEqual([['completed', 1]]);
    expect(of(rows, cutoverStep)).toEqual([['failed', 1], ['completed', 2]]);
    expect(attemptProblems(rows)).toEqual([]);
    expect(await complete(db, V070)).toBe(true);
    // Lead decision (e), on a real 0.7.0 schema: the level-22 workspaces 0.6.0 provisioned are verified (no column gap
    // below 0.7.0's core columns) and the workspace pass brings each to 0.7.0's level 27.
    expect(await cl.admin(db, 'SELECT count(*)::int AS n FROM core.hws_cutover_activation')).toEqual([{ n: 1 }]);
    expect(
      await cl.admin(db, `SELECT r.module_version, r.status, s.state FROM core.workspace_schema_registry r LEFT JOIN core.hws_cutover_state s USING (workspace_id) WHERE r.workspace_id = ANY ($1::uuid[]) ORDER BY r.workspace_id`, [workspaces]),
    ).toEqual(workspaces.map(() => ({ module_version: 27, status: 'READY', state: 'verified' })));
    // The core copies are never written by the cutover: every seeded fact is identical, except the ONE insert-only audit
    // record per verified workspace the cutover writes by design (C3: workspace.hws_cutover_verified; one per seeded org).
    const diff = factDifferences(before.facts, await cl.facts(db));
    expect(diff.filter((d) => !d.startsWith('rows|audit_log|'))).toEqual([]);
    expect(diff.filter((d) => d.startsWith('rows|audit_log|')).map((d) => d.replace(/^(rows\|audit_log\|[^:]+): 0:- -> 1:[0-9a-f]{32}$/, '$1 +1'))).toEqual(
      diff.filter((d) => d.startsWith('rows|audit_log|')).map((d) => `${d.split(':')[0]} +1`),
    );
    expect(before.ids.every((id) => ids(rows).includes(id))).toBe(true);
    const again = await cl.start070(db, await backupOf(db));
    expect([again.outcome, again.serve]).toEqual(['ok', true]);
    expect(ids(await cl.ledger(db))).toEqual(ids(rows));
  });

  it('LU-2b (H140) from a 0.7.0-complete database: 0.8.0 refuses with 65, nothing applied or recorded; a database 0.8.0 installed has every instance step once, its workspaces at the code level, and a restart adds nothing', async () => {
    const db = await from070('from070');
    const before = { facts: await cl.facts(db), ids: ids(await cl.ledger(db)), names: await cl.migrationNames(db) };
    expect(await complete(db, V070)).toBe(true);
    expect(await complete(db)).toBe(false);
    const activationsBefore = await cl.admin(db, 'SELECT count(*)::int AS n FROM core.hws_cutover_activation');
    expect(activationsBefore).toEqual([{ n: 1 }]);
    const refused = await start(db);
    expect([refused.exitCode, refused.serve]).toEqual([EXIT.behind, false]);
    expect(refused.lines.some((l) => l.includes('fresh-install floor: refused: the upgrade logbook holds rows written by 0.6.0, 0.7.0, older than the fresh-install floor 0.8.0'))).toBe(true);
    expect(refused.lines.some((l) => l.includes(FRESH_INSTALL_REQUIRED))).toBe(true);
    expect(await cl.migrationNames(db)).toEqual(before.names);
    expect(ids(await cl.ledger(db))).toEqual(before.ids);
    expect(factDifferences(before.facts, await cl.facts(db))).toEqual([]);
    expect(await cl.admin(db, 'SELECT count(*)::int AS n FROM core.hws_cutover_activation')).toEqual(activationsBefore);

    // TPL080: what the real 0.8.0 start recorded on its fresh install (0.7.0's replayed steps, then 0.8.0's), each once.
    const installed = await from080('installed080');
    const rows = await cl.ledger(installed);
    expect(instanceInitial(rows)).toEqual([]);
    expect(B1.stepsOf(V)).toEqual([migrationsStep(V), ...ORG_STEPS]);
    expect(rows.filter((r) => r.workspace_id === null).map((r) => `${r.name}:${r.status}:${r.attempt}`)).toEqual(
      [...B1.stepsOf(V070), migrationsStep(V), ...ORG_STEPS].map((n) => `${n}:completed:1`),
    );
    expect(attemptProblems(rows)).toEqual([]);
    expect(await complete(installed)).toBe(true);
    expect(await cl.migrationNames(installed)).toEqual(codeMigrationNames());
    expect(await cl.admin(installed, 'SELECT count(*)::int AS n FROM core.hws_cutover_activation')).toEqual([{ n: 1 }]);
    const levels = await cl.admin<{ module_version: number; status: string }>(installed, 'SELECT module_version, status FROM core.workspace_schema_registry ORDER BY workspace_id');
    expect(levels.length).toBeGreaterThan(0);
    expect(levels.filter((l) => l.status !== 'READY' || l.module_version !== codeWorkspaceStructureLevel())).toEqual([]);
    const facts = await cl.facts(installed);
    const again = await start(installed);
    expect([again.exitCode, again.serve, again.upgradeStatus]).toEqual([EXIT.ok, true, 'ok']);
    expect(again.upgrade).toMatchObject({ codeVersion: V, adoptedFrom: null, forced: false });
    expect(ids(await cl.ledger(installed))).toEqual(ids(rows));
    expect(factDifferences(facts, await cl.facts(installed))).toEqual([]);
  });

  // ---------------------------------------------------------------------------------------------------- LU-15 / LU-16
  it('LU-15 a 0.6.0-complete database under 0.8.0 is refused with 65 (behind, serve=false): nothing applied, nothing recorded', async () => {
    const db = await from070('behind060', TPL060);
    const before = { names: await cl.migrationNames(db), ledger: ids(await cl.ledger(db)), facts: await cl.facts(db) };
    const out = await start(db);
    expect([out.exitCode, out.serve]).toEqual([EXIT.behind, false]);
    expect(await cl.migrationNames(db)).toEqual(before.names);
    expect(ids(await cl.ledger(db))).toEqual(before.ledger);
    expect(factDifferences(before.facts, await cl.facts(db))).toEqual([]);
    expect(await cl.admin(db, 'SELECT count(*)::int AS n FROM core.hws_cutover_activation')).toEqual([{ n: 0 }]);
  });

  it('LU-16 a database whose 0.7.0 did not complete (its HwsCutover refused) is refused by 0.8.0 with 65, nothing applied', async () => {
    const db = await from070('not070', TPL060);
    const cutoverStep = B1.stepsOf(V070).find((n) => /_HwsCutover_/.test(n))!;
    expect(cutoverStep).toBeTruthy();
    expect((await cl.admin<{ n: number }>(db, 'SELECT count(*)::int AS n FROM core.manager_workspace'))[0].n).toBeGreaterThan(0);
    // The real 0.7.0 start on this POPULATED database without its verified backup marker: the cutover refuses to copy (the
    // owner rule, as in LU-2a), the step is recorded failed, the API serves (70), nothing is copied; so 0.7.0 is not
    // complete. (Part C4: the former way to get here, the HWS-off refusal, is gone with the off path; the state and
    // every assertion below are unchanged.)
    const refused = await cl.start070(db);
    expect([refused.outcome, refused.serve]).toEqual(['degradedContinue', true]);
    expect(refused.upgrade?.commandFailure).toMatchObject({ name: cutoverStep });
    expect(of(await cl.ledger(db), cutoverStep)).toEqual([['failed', 1]]);
    // The 0.7.0 step writes its one-way sentinel (step 0) before the backup check, so the refusal leaves exactly one row.
    const sentinelAfterRefusal = await cl.admin(db, 'SELECT count(*)::int AS n FROM core.hws_cutover_activation');
    expect(sentinelAfterRefusal).toEqual([{ n: 1 }]);
    expect(await complete(db, V070)).toBe(false);
    const before = { names: await cl.migrationNames(db), ledger: ids(await cl.ledger(db)) };
    const out = await start(db);
    expect([out.exitCode, out.serve]).toEqual([EXIT.behind, false]);
    expect(await cl.migrationNames(db)).toEqual(before.names);
    expect(ids(await cl.ledger(db))).toEqual(before.ledger);
    // Nothing applied by the refused 0.8.0 start: the activation count is the one the 0.7.0 refusal left.
    expect(await cl.admin(db, 'SELECT count(*)::int AS n FROM core.hws_cutover_activation')).toEqual(sentinelAfterRefusal);
  });

  // ------------------------------------------------------------------------------------------------------------ LU-3
  it('LU-3 an older history (R254 minus its last four) is refused with 65 and nothing is applied', async () => {
    const db = cl.dbName('older');
    await cl.createDatabase(db, TPL254);
    const names = await cl.migrationNames(db);
    await cl.admin(db, 'DELETE FROM core.migrations WHERE name = ANY ($1::text[])', [names.slice(-4)]);
    const before = { names: await cl.migrationNames(db), facts: await cl.facts(db) };
    // A production target: a local / test target deliberately leaves an unattributable history unchecked (B1 `unchecked`).
    const out = await B1.startProduction(db);
    expect([out.exitCode, out.serve]).toEqual([EXIT.behind, false]);
    expect(await cl.migrationNames(db)).toEqual(before.names);
    expect(await cl.ledgerExists(db)).toBe(false);
    expect(factDifferences(before.facts, await cl.facts(db))).toEqual([]);
  });

  it('LU-3 an unknown history (a hole: 1786721450000 recorded, 1786721440000 not) is refused with 65, nothing applied', async () => {
    const db = cl.dbName('hole');
    await cl.createDatabase(db, TPL254);
    await cl.admin(db, "INSERT INTO core.migrations (timestamp, name) VALUES (1786721450000, 'RefreshTokenReplacedByIndex1786721450000')");
    const before = await cl.migrationNames(db);
    // A production target: a local / test target deliberately leaves an unattributable history unchecked (B1 `unchecked`).
    const out = await B1.startProduction(db);
    expect([out.exitCode, out.serve]).toEqual([EXIT.behind, false]);
    expect(await cl.migrationNames(db)).toEqual(before);
    expect(await cl.ledgerExists(db)).toBe(false);
  });

  // ------------------------------------------------------------------------------------------------------ LU-10 (66)
  it('LU-10 a failing MIGRATION is refused with 66 (never serves) and retried on the next start', async () => {
    const db = await emptyDb('migfail');
    const before: string[] = []; // an EMPTY database: no core.migrations yet
    const pending = lastMigration();
    const first = await start(db, { env: B1.seams.failMigrationEnv(pending) });
    expect([first.exitCode, first.serve]).toEqual([EXIT.migrationFailed, false]);
    // Everything before the failing migration applied and stays; the failing one and everything after it did not.
    expect(await cl.migrationNames(db)).toEqual(appliedBefore(before, pending));
    expect(await cl.migrationNames(db)).not.toContain(pending);
    // The failed migrations step is recorded failed (the logbook migration ran before the failing one), never completed.
    expect(of(await cl.ledger(db), migrationsStep(V))).toEqual([['failed', 1]]);
    const retry = await start(db);
    expect([retry.exitCode, retry.serve]).toEqual([EXIT.ok, true]);
    expect(of(await cl.ledger(db), migrationsStep(V))).toEqual([['failed', 1], ['completed', 2]]);
  });

  // ------------------------------------------------------------------------------------------------ LU-4 / LU-10 (70)
  it('LU-4/LU-10 a failing upgrade COMMAND: 70 and serves with status failed; attempt 1, then 2; fixed -> completed 3', async () => {
    const command = lastCommand();
    const db = await from080('cmdfail');
    const first = await start(db, { env: failEnv });
    expect([first.exitCode, first.serve, first.upgradeStatus]).toEqual([EXIT.commandFailedServing, true, 'failed']);
    expect(of(await cl.ledger(db), command)).toEqual([['failed', 1]]);
    expect((await cl.ledger(db)).find((r) => r.name === command)!.error_message).toBeTruthy();
    expect(await complete(db, V, PROBES)).toBe(false);
    // The first probe (before the failing one) completed once and is not re-run or re-recorded.
    expect(of(await cl.ledger(db), B1.stepsOf(V, PROBES).at(-2)!)).toEqual([['completed', 1]]);
    const second = await start(db, { env: failEnv });
    expect([second.exitCode, second.serve]).toEqual([EXIT.commandFailedServing, true]);
    expect(of(await cl.ledger(db), command)).toEqual([['failed', 1], ['failed', 2]]);
    const fixed = await start(db, { env: probeEnv });
    expect([fixed.exitCode, fixed.serve, fixed.upgradeStatus]).toEqual([EXIT.ok, true, 'ok']);
    const all = await cl.ledger(db);
    expect(of(all, command)).toEqual([['failed', 1], ['failed', 2], ['completed', 3]]);
    expect(of(all, B1.stepsOf(V, PROBES).at(-2)!)).toEqual([['completed', 1]]);
    expect(attemptProblems(all)).toEqual([]);
    expect(await complete(db, V, PROBES)).toBe(true);
  });

  // ----------------------------------------------------------------------------------------------------------- LU-13
  it('LU-13 (CI POST-1) a version an unforced start already moved on to is retried after a post-check failure, never refused 65', async () => {
    const db = await from080('postfail');
    // The code version's own steps only, no previous-version row (H140: the floor has no previous version; no fixture
    // DELETE is needed). Nothing previous is complete, so the gate could only pass on this version.
    expect((await cl.ledger(db)).filter((r) => r.workspace_id === null && r.executed_by_version !== V)).toEqual([]);
    expect(of(await cl.ledger(db), migrationsStep(V))).toEqual([['completed', 1]]);
    await cl.admin(db, 'ALTER TABLE core.audit_log DISABLE ROW LEVEL SECURITY');
    let refused: Awaited<ReturnType<typeof B1.start>>;
    try {
      refused = await start(db);
    } finally {
      await cl.admin(db, 'ALTER TABLE core.audit_log ENABLE ROW LEVEL SECURITY');
    }
    expect([refused.exitCode, refused.serve]).toEqual([EXIT.postCheck, false]);
    expect(of(await cl.ledger(db), migrationsStep(V))).toEqual([['completed', 1], ['failed', 2]]);
    // Repaired: the next start retries the version (attempt 3), it is not sent back to the previous-version check.
    const retry = await start(db);
    expect([retry.exitCode, retry.serve]).toEqual([EXIT.ok, true]);
    expect(of(await cl.ledger(db), migrationsStep(V))).toEqual([['completed', 1], ['failed', 2], ['completed', 3]]);
    expect(attemptProblems(await cl.ledger(db))).toEqual([]);
    expect(await complete(db)).toBe(true);
  });

  // ------------------------------------------------------------------------------------------------------------ LU-5
  it('LU-5 a crash inside the migrations step leaves no row; the next start re-runs it as attempt 1', async () => {
    const db = await emptyDb('crash');
    const before: string[] = []; // an EMPTY database: no core.migrations yet
    const ledgerBefore = ids(await cl.ledger(db));
    const pending = lastMigration();
    const crashed = await start(db, { killOnMigration: pending });
    expect(crashed.killed).toBe(true);
    expect(await cl.migrationNames(db)).toEqual(appliedBefore(before, pending));
    expect(await cl.migrationNames(db)).not.toContain(pending);
    expect(ids(await cl.ledger(db))).toEqual(ledgerBefore);
    // The session lock went with the process.
    expect(await cl.admin(db, "SELECT pid FROM pg_locks WHERE locktype = 'advisory' AND classid = 1668441463 AND objid = 1835624306 AND granted")).toEqual([]);
    const resumed = await start(db);
    expect([resumed.exitCode, resumed.serve]).toEqual([EXIT.ok, true]);
    expect(of(await cl.ledger(db), migrationsStep(V))).toEqual([['completed', 1]]);
    expect(await complete(db)).toBe(true);
  });

  // ------------------------------------------------------------------------------------------------------------ LU-6
  it('LU-6 two starts at once never duplicate an attempt (the count is taken under the migration lock)', async () => {
    const db = await emptyDb('race');
    const env = await backupOf(db);
    const [a, b] = await Promise.all([B1.start(db, { env }), B1.start(db, { env })]);
    expect([a.serve, b.serve]).toEqual([true, true]);
    const rows = await cl.ledger(db);
    expect(attemptProblems(rows)).toEqual([]);
    expect(instanceInitial(rows)).toEqual([]);
    expect(rows.filter((r) => r.attempt !== 1)).toEqual([]);
  });

  it('LU-6 two FAILING starts at once: attempts 1 and 2, never two attempt-1 rows', async () => {
    const command = lastCommand();
    const db = await from080('racefail');
    const env = { ...(await backupOf(db)), ...failEnv };
    await Promise.all([B1.start(db, { env }), B1.start(db, { env })]);
    expect(of(await cl.ledger(db), command).map((x) => x[1]).sort()).toEqual([1, 2]);
    expect(attemptProblems(await cl.ledger(db))).toEqual([]);
  });

  // ------------------------------------------------------------------------------------------------------------ LU-7
  it('LU-7 every upgrade command run twice is idempotent; a whole upgrade run twice records nothing new', async () => {
    const db = await from080('idem');
    // The real instance commands of this release, each run alone twice. 0.8.0 has two, both ORGANISATION commands:
    // StaffDocumentPermissionsBackfill (§75/§78) and FlagCeoRoleWideCategories (§76a). They run only through the organisation
    // runner (per organisation, SET ROLE crewflow, their own state), so their re-run, newer-schema and hold-back cases are
    // pinned in organisation-commands.integration.spec.ts and role-wide-categories.integration.spec.ts (the step runner
    // block: a re-run visits nobody, a fresh step changes nothing); the whole start below runs both twice through the real
    // path. 0.7.0's HwsCutover run twice is pinned in hws-c3-cutover.integration.spec.ts ('idempotent: a second run ...').
    expect(commands.map((c) => c.name)).toEqual(['StaffDocumentPermissionsBackfill', 'FlagCeoRoleWideCategories']);
    expect(commands.map((c) => (c as { kind?: string }).kind)).toEqual(['organisation', 'organisation']);
    for (const cmd of commands.filter((c) => (c as { kind?: string }).kind !== 'organisation')) {
      await B1.runCommand(db, cmd.name);
      const once = await cl.facts(db);
      await B1.runCommand(db, cmd.name);
      expect([cmd.name, factDifferences(once, await cl.facts(db))]).toEqual([cmd.name, []]);
    }
    // The whole start path with the probe commands, twice: the second run re-runs nothing and records nothing.
    const first = await start(db, { env: probeEnv });
    expect([first.exitCode, first.serve]).toEqual([EXIT.ok, true]);
    const once = { ids: ids(await cl.ledger(db)), facts: await cl.facts(db) };
    const second = await start(db, { env: probeEnv });
    expect([second.exitCode, second.serve]).toEqual([EXIT.ok, true]);
    expect(ids(await cl.ledger(db))).toEqual(once.ids);
    expect(factDifferences(once.facts, await cl.facts(db))).toEqual([]);
    for (const step of B1.stepsOf(V, PROBES).slice(1)) expect([step, of(await cl.ledger(db), step)]).toEqual([step, [['completed', 1]]]);
  });

  // ------------------------------------------------------------------------------------------------- LU-8 / LU-9 / LU-12
  describe('the previous-version check and --force', () => {
    /**
     * A skipped release: a database at the current schema whose logbook says only that 0.3.0 completed (fixture written by
     * the superuser on a disposable database): not an adoption (rows exist), the current version not complete, and no
     * accepted previous version complete.
     */
    async function skippedRelease(kind: string): Promise<string> {
      const db = await from080(kind);
      await cl.admin(db, 'DELETE FROM core.upgrade_migration WHERE workspace_id IS NULL');
      await cl.admin(db, "INSERT INTO core.upgrade_migration (name, status, attempt, executed_by_version, is_initial, workspace_id, forced) VALUES ('0.3.0_TypeOrmMigrations', 'completed', 1, '0.3.0', false, NULL, false)");
      return db;
    }

    it('LU-8 (H140) 0.8.0 not complete with only FORCED rows -> 65, nothing applied; then upgrade --force applies with forced = true; then normal starts serve', async () => {
      const db = await forcedHistory('skipped');
      const before = { names: await cl.migrationNames(db), ledger: ids(await cl.ledger(db)) };
      const refused = await start(db, { env: probeEnv });
      expect([refused.exitCode, refused.serve]).toEqual([EXIT.behind, false]);
      expect(refused.lines.some((l) => l.includes(FORCED_ONLY_REFUSED))).toBe(true);
      expect(refused.lines.some((l) => l.includes(FRESH_INSTALL_REQUIRED))).toBe(true);
      expect(await cl.migrationNames(db)).toEqual(before.names);
      expect(ids(await cl.ledger(db))).toEqual(before.ledger);

      const forced = await B1.forceUpgrade(db, { env: { ...(await backupOf(db)), ...probeEnv } });
      expect(forced.exitCode).toBe(EXIT.ok);
      const added = (await cl.ledger(db)).filter((r) => !before.ledger.includes(r.id));
      expect(added.length).toBeGreaterThan(0);
      expect(added.filter((r) => !r.forced)).toEqual([]);
      expect(await complete(db, V, PROBES)).toBe(true);

      const after = await start(db, { env: probeEnv });
      expect([after.exitCode, after.serve]).toEqual([EXIT.ok, true]);
      expect((await cl.ledger(db)).length).toBe(before.ledger.length + added.length);
    });

    it('LU-8b (H140, added) a skipped release (only 0.3.0 completed) is refused 65 by the start AND by upgrade --force: the floor, nothing applied or recorded', async () => {
      const db = await skippedRelease('skipped030');
      const before = { names: await cl.migrationNames(db), ledger: ids(await cl.ledger(db)) };
      const refused = await start(db);
      expect([refused.exitCode, refused.serve]).toEqual([EXIT.behind, false]);
      expect(refused.lines.some((l) => l.includes('fresh-install floor: refused: the upgrade logbook holds rows written by 0.3.0, older than the fresh-install floor 0.8.0'))).toBe(true);
      expect(refused.lines.some((l) => l.includes(FRESH_INSTALL_REQUIRED))).toBe(true);
      const forced = await B1.forceUpgrade(db, { env: await backupOf(db) });
      expect(forced.exitCode).toBe(EXIT.behind);
      expect(forced.lines.some((l) => l.includes(FRESH_INSTALL_REQUIRED))).toBe(true);
      expect(await cl.migrationNames(db)).toEqual(before.names);
      expect(ids(await cl.ledger(db))).toEqual(before.ledger);
    });

    it('LU-14 (review L1) a workspace is_initial row at the code version is not "version started": nothing previous complete -> still 65', async () => {
      const db = await forcedHistory('wsinitial');
      const [{ id: ws }] = await cl.admin<{ id: string }>(db, 'SELECT id::text AS id FROM core.manager_workspace ORDER BY id LIMIT 1');
      // What workspace creation writes at the code version (markNewWorkspaceInitial), superuser fixture.
      await cl.admin(
        db,
        "INSERT INTO core.upgrade_migration (name, status, attempt, executed_by_version, is_initial, workspace_id, forced) VALUES ($1, 'completed', 1, $2, true, $3::uuid, false)",
        [migrationsStep(V), V, ws],
      );
      const rows = await cl.ledger(db);
      // H140: FORCED holds 0.8.0 instance rows, every one forced; none unforced (what "version started" counts).
      expect(rows.filter((r) => r.executed_by_version === V && r.workspace_id === null && !r.forced)).toEqual([]);
      expect(rows.some((r) => r.executed_by_version === V && r.is_initial && r.workspace_id === ws)).toBe(true);
      const before = { names: await cl.migrationNames(db), ledger: ids(rows) };
      const refused = await B1.start(db, { env: probeEnv });
      expect([refused.exitCode, refused.serve]).toEqual([EXIT.behind, false]);
      expect(await cl.migrationNames(db)).toEqual(before.names);
      expect(ids(await cl.ledger(db))).toEqual(before.ledger);
    });

    it('LU-9 --force is unreachable from the environment: every candidate variable leaves the start path refusing', async () => {
      const db = await forcedHistory('forceenv');
      const before = ids(await cl.ledger(db));
      const candidates = ['CREWFLOW_UPGRADE_FORCE', 'CREWFLOW_FORCE_UPGRADE', 'UPGRADE_FORCE', 'FORCE_UPGRADE', 'CREWFLOW_FORCE', 'FORCE', 'CREWFLOW_UPGRADE_ARGS', 'npm_config_force', 'NODE_OPTIONS'];
      for (const value of ['true', '1', '--force']) {
        const extra = Object.fromEntries(candidates.map((k) => [k, k === 'NODE_OPTIONS' ? '' : value]));
        const out = await B1.start(db, { env: { ...probeEnv, ...extra } });
        // The previous-version refusal (65) or env validation refusing an unknown variable (64): never applied, never served.
        expect([value, [EXIT.behind, EXIT.config].includes(out.exitCode as 64 | 65), out.serve]).toEqual([value, true, false]);
      }
      // The manual command itself takes `--force` / `-f` only: look-alikes are a usage refusal (64), never a forced run.
      for (const args of [['--force=true'], ['--forced'], ['force'], ['--FORCE'], ['--force', 'extra']]) {
        const out = await B1.upgradeCommand(db, args, { env: probeEnv });
        expect([args.join(' '), out.exitCode]).toEqual([args.join(' '), EXIT.config]);
      }
      // And the command WITHOUT --force refuses like the start path.
      expect((await B1.upgradeCommand(db, [], { env: probeEnv })).exitCode).toBe(EXIT.behind);
      expect(ids(await cl.ledger(db))).toEqual(before);
    });

    it('LU-12 --force never skips a security refusal: RLS disabled on a tenant table -> the post-check refuses (68), nothing completed', async () => {
      const db = await forcedHistory('forcesec');
      await cl.admin(db, 'ALTER TABLE core.payroll_record DISABLE ROW LEVEL SECURITY');
      const before = ids(await cl.ledger(db));
      const out = await B1.forceUpgrade(db, { env: probeEnv });
      expect(out.exitCode).toBe(EXIT.postCheck);
      // A refused run may log its own failure (failed, forced), never a completed step.
      const added = (await cl.ledger(db)).filter((r) => !before.includes(r.id));
      expect(added.filter((r) => r.status !== 'failed')).toEqual([]);
      expect(await apiBootGateRefusal(db)).toBe('force-rls');
      // A FORCED run that failed does not open the previous-version check for normal starts (its rows are forced):
      // repaired, a normal start is still refused 65 and needs --force again.
      await cl.admin(db, 'ALTER TABLE core.payroll_record ENABLE ROW LEVEL SECURITY');
      const normal = await B1.start(db, { env: probeEnv });
      expect([normal.exitCode, normal.serve]).toEqual([EXIT.behind, false]);
    });

    it('LU-12 posture drift the migrate child does not check (NO FORCE on a tenant table): --force or not, the API boot gate refuses', async () => {
      // The migrate child's post-checks test ENABLE (deploy-post-checks.ts rls-disabled), the FORCE spot check is the API /
      // Worker boot gate (database-boot-gate-rules.ts assertForceRlsGate, main.js after the child). --force skips neither:
      // the start is refused at the gate whatever the upgrade did.
      const db = await forcedHistory('forcenoforce');
      await cl.admin(db, 'ALTER TABLE core.payroll_record NO FORCE ROW LEVEL SECURITY');
      expect(await apiBootGateRefusal(db)).toBe('force-rls');
      const out = await B1.forceUpgrade(db, { env: probeEnv });
      expect([EXIT.ok, EXIT.postCheck]).toContain(out.exitCode);
      expect(await apiBootGateRefusal(db)).toBe('force-rls');
    });
  });

  // ----------------------------------------------------------------------------------------------------------- LU-11
  it('LU-11 rollback: a newer version completed in the ledger serves with a WARNING; a loosened known security object blocks', async () => {
    const db = await from080('rollback');
    await cl.admin(db, "INSERT INTO core.migrations (timestamp, name) VALUES (1799999999999, 'FutureRelease1799999999999')");
    await cl.admin(db, "INSERT INTO core.upgrade_migration (name, status, attempt, executed_by_version, is_initial, workspace_id, forced) VALUES ('9.9.0_TypeOrmMigrations', 'completed', 1, '9.9.0', false, NULL, false)");
    const before = ids(await cl.ledger(db));
    const served = await B1.start(db);
    expect([served.exitCode, served.serve]).toEqual([EXIT.ok, true]);
    expect(served.lines.join('\n')).toMatch(/WARN/i);
    expect(ids(await cl.ledger(db))).toEqual(before);
    // The API (main.js boot gates) serves this AHEAD database: the schema gate tolerates a newer ledger (C-1).
    expect(await apiBootGateRefusal(db)).toBeNull();
    // A loosened known security object: the start is refused at the API boot gate (the FORCE spot check), with or without
    // a successful migrate child.
    await cl.admin(db, 'ALTER TABLE core.payroll_record NO FORCE ROW LEVEL SECURITY');
    const child = await B1.start(db);
    expect([EXIT.ok, EXIT.postCheck]).toContain(child.exitCode);
    expect(await apiBootGateRefusal(db)).toBe('force-rls');
    expect(ids(await cl.ledger(db))).toEqual(before);
  });

  // ----------------------------------------------------------------------------------------------------------- LU-12
  it('LU-12 the superuser login is refused (fatal), nothing applied', async () => {
    const db = cl.dbName('superuser');
    await cl.createDatabase(db, TPL256);
    const before = await cl.migrationNames(db);
    const out = await B1.start(db, { asSuperuser: true });
    expect(out.serve).toBe(false);
    expect(out.exitCode).not.toBe(EXIT.ok);
    expect(await cl.migrationNames(db)).toEqual(before);
    expect(await cl.ledgerExists(db)).toBe(false);
  });

  it('LU-12 a BYPASSRLS runtime login is refused (fatal), also under --force; nothing applied', async () => {
    const db = cl.dbName('bypassrls');
    await cl.createDatabase(db, TPL256);
    const before = await cl.migrationNames(db);
    await cl.admin('postgres', 'ALTER ROLE crewflow_owner BYPASSRLS');
    try {
      expect((await B1.start(db)).serve).toBe(false);
      expect((await B1.forceUpgrade(db)).exitCode).not.toBe(EXIT.ok);
    } finally {
      await cl.admin('postgres', 'ALTER ROLE crewflow_owner NOBYPASSRLS');
    }
    expect(await cl.migrationNames(db)).toEqual(before);
    expect(await cl.ledgerExists(db)).toBe(false);
  });
});
