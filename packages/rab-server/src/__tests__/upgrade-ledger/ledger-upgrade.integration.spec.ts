/**
 * B2 tests (OWNER-DB-ULTIMATE.md Part B3; UPGRADE-LEDGER-INTERFACE.md §3): the upgrade logbook driven by B1's REAL start path
 * (the migrate-on-start child twenty-migrate.ts) and the manual `upgrade --force` command, as CHILD PROCESSES on per-case
 * disposable databases of the test cluster, as crewflow_owner. Every case asserts the database afterwards (core.migrations,
 * core.upgrade_migration, the seeded tenant data), never only the exit code.
 *
 *   Release 0.8.0 (strict upgrade from 0.7.0; lead ruling on #353, test restatement): the code version is 0.8.0, and the
 *   child-process start path cannot be pinned to an older one (CREWFLOW_APP_VERSION must equal package.json). So:
 *   - PINNED to 0.7.0: LU-2a, the 0.7.0 upgrade itself (0.6.0-complete -> 0.7.0), through the REAL start path IN PROCESS
 *     with the code pinned by the testUpgrade seam (Cluster.start070 / start070Published);
 *   - REWRITTEN against a "0.7.0-COMPLETE" baseline (Cluster.build070Complete: a 0.6.0-complete copy whose seeded staffing
 *     rows are in the workspace schemas, that ONE 0.7.0 start upgraded: cutover done, one activation row, every workspace
 *     at level 27, 0.7.0's logbook): LU-2b, LU-4, LU-5, LU-6, LU-7, LU-8, LU-9, LU-10, LU-11, LU-12 (the --force cases),
 *     LU-13, LU-14;
 *   - NEW for 0.8.0: LU-15 a 0.6.0-complete database is refused with 65 (behind, serve=false), and LU-16 a database that
 *     is not 0.7.0-complete (0.7.0's cutover refused) is refused with 65;
 *   - UNCHANGED (no version-specific baseline): LU-1, LU-3, LU-12 (superuser, BYPASSRLS).
 *   §84 C5 (DropCoreWorkspaceCopies1786724500000, a 0.8.0 migration): this code's 0.7.0 HwsCutover is the reduced step: it
 *   refuses while any old core copy table exists, so a 0.7.0 start of THIS code never completes its cutover (LU-2a, LU-16).
 *   The published 0.7.0 copied the core rows; that copy is gone from the code. The 0.7.0-complete baseline therefore starts
 *   from the state the copy left once the core copies are empty (Cluster.buildWorkspaceData060: the seeded rows moved into
 *   the workspace schemas by a superuser fixture) and runs 0.7.0 with the published step's "nothing to copy" path
 *   (Cluster.start070Published, which answers the reduced step's table probe only after reading all 23 copies empty).
 *   C5's own cases (owner's rule (b): refuse rows a verified cutover did not cover): LU-17 a database whose core copies
 *   still hold rows and that never cut over: the migration
 *   refuses with exactly PRE_HWS_DATA_REFUSAL ("this database still holds pre-HWS data; upgrading from 0.6.0 or 0.7.0 is not supported: start from a fresh install"), nothing dropped; LU-18 (R4)
 *   a statement pointer still naming a core row refuses too; LU-19 rows left in the copies by a finished, verified cutover
 *   are dropped (one workspace not verified refuses); LU-2b the 0.7.0-complete baseline (copies empty) drops them.
 *   (Fresh install, no data: fresh-install-replay.integration.spec.ts FR-1.)
 *   The 0.6.0 adoption rules themselves are pinned by the pure decision specs (ledger-decision.spec, upgrade-version-check.spec).
 *   LU-1   the code version never adopts: an R254 / R256 history (no logbook) on a production target is refused with 65.
 *   LU-2a  (pinned 0.7.0) from a 0.6.0-complete database whose rows are still in core: this code's cutover step refuses
 *          (CORE_COPIES_PRESENT: 70, serves, nothing written, no activation); from the same database with its rows in the
 *          workspaces, the published step's path: one start applies 0.7.0, every step recorded once, every workspace
 *          verified at level 27 (lead decision (e) on a real 0.7.0 schema), seeded facts identical, a restart adds NO row.
 *   LU-2b  from a 0.7.0-complete database: one 0.8.0 start applies 0.8.0 (DropCoreWorkspaceCopies1786724500000 included:
 *          the 23 copies and the checkpoint table gone), its one instance step recorded once, every workspace at the code
 *          level, seeded facts identical, a restart adds NO row.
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
 *   LU-16  a database whose 0.7.0 did not complete (its cutover refused: 70, workspaces pending): 0.8.0 refuses with 65.
 *   LU-17  §84 C5 owner rule: seeded core rows and no cutover (a 0.6.0-complete database): a migrations-only release step and
 *          `upgrade --force` both reach DropCoreWorkspaceCopies1786724500000, which refuses with the owner's exact message;
 *          the migration is not recorded, the 23 copies stay, every seeded fact identical.
 *   LU-19  §84 C5 rule (b): a 0.7.0-complete database (every workspace verified, released) whose core copies hold the copied
 *          rows again, as a real cutover leaves them: one workspace not verified refuses (exact message, nothing dropped);
 *          every workspace verified, the 0.8.0 start drops the copies, workspace facts identical.
 *   LU-18  §84 C5 R4: a 0.7.0-complete database (copies empty) holding a statement pointer that names a core row: the 0.8.0
 *          start refuses at the migration (66), nothing dropped; the pointer removed, the next start applies it.
 *          (PG < 16: the container suite, L10, with a real PostgreSQL 15 image.)
 *
 * Gated on b1() (B1's modules on the branch) and an owner-login disposable cluster (crewflow.disposable_cluster=on).
 */
import { randomBytes } from 'node:crypto';

import { Client } from 'pg';

import { resolveIntegrationTestDatabase } from '../../database/typeorm/core/test-database-guard';
import { codeMigrationNames } from '../../database/typeorm/scripts/migrate/owner-login/migrate-on-start';
import { CORE_WORKSPACE_COPY_TABLES, DROPPED_OTHER_TABLES, PRE_HWS_DATA_REFUSAL } from '../../database/typeorm/core/drop-core-workspace-copies-sql';
import { codeWorkspaceStructureLevel } from '../../engine/core-modules/upgrade/workspace-structure-level';
import { apiBootGateRefusal, b1, EXIT, LedgerRow, loginOf, migrationsStep, Query, urls, withDatabase } from './ledger-contract';
import { attemptProblems, Cluster, factDifferences, R254_LAST, R256_LAST, V070 } from './ledger-fixtures';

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
  /**
   * 0.6.0-complete (every 0.6.0 migration, 0.6.0's logbook, the seeded rows in the core copies); the same with the seeded
   * staffing rows moved into the workspace schemas (§84 C5); and 0.7.0-complete (that, upgraded by ONE 0.7.0 start).
   */
  const TPL060 = cl.dbName('tpl060');
  const TPL060W = cl.dbName('tpl060w');
  const TPL070 = cl.dbName('tpl070');
  const C5 = 'DropCoreWorkspaceCopies1786724500000';
  /** The 23 old core copies and the checkpoint table that still exist in `db` (superuser catalog read). */
  const coreCopiesLeft = async (db: string) =>
    (await cl.admin<{ t: string }>(db, `SELECT t FROM unnest($1::text[]) t WHERE to_regclass('core.' || t) IS NOT NULL ORDER BY 1`, [[...CORE_WORKSPACE_COPY_TABLES, ...DROPPED_OTHER_TABLES]])).map((r) => r.t);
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
    expect((await cl.nonEmptyCoreCopies(TPL060)).length).toBeGreaterThan(0);
    await cl.buildWorkspaceData060(TPL060W, TPL060);
    await cl.build070Complete(TPL070, TPL060W);
    expect(await cl.nonEmptyCoreCopies(TPL070)).toEqual([]);
    // The 0.8.0 start of a 0.7.0-complete copy has migrations to apply (0.8.0's own), for the migrations-step cases.
    const names070 = await cl.migrationNames(TPL070);
    expect(codeMigrationNames().filter((n) => !names070.includes(n)).length).toBeGreaterThan(0);
  });

  afterAll(async () => {
    await cl.dropAll();
  });

  /** The start path (§84 C5: no backup marker any more; the reduced cutover copies nothing). */
  const start = async (db: string, opts: Parameters<typeof B1.start>[1] = {}) => B1.start(db, opts);
  /** A per-case copy of a template (default: 0.7.0-complete, what 0.8.0 upgrades from). */
  async function from070(kind: string, template: string = TPL070): Promise<string> {
    const db = cl.dbName(kind);
    await cl.createDatabase(db, template);
    return db;
  }
  /** A 0.7.0-complete database upgraded to the code version by one start (exit 0). */
  async function upgradedFrom(template: string, kind: string): Promise<string> {
    const db = await from070(kind, template);
    const out = await start(db);
    expect([out.exitCode, out.serve]).toEqual([EXIT.ok, true]);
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

  it('LU-2a (pinned to 0.7.0) rows still in core: the cutover step refuses (CORE_COPIES_PRESENT, 70, nothing written); rows in the workspaces: one 0.7.0 start applies 0.7.0, every step once, every workspace verified at level 27, facts identical, a restart adds nothing', async () => {
    const cutoverStep = B1.stepsOf(V070).find((n) => /_HwsCutover_/.test(n))!;
    expect(cutoverStep).toBeTruthy();
    // This code's reduced step, on a database whose seeded rows are still in the core copies: refused before anything is
    // written (no activation, no state, nothing moved); the step is recorded failed and the API serves (70).
    const inCore = await from070('from060core', TPL060);
    const coreFacts = await cl.facts(inCore);
    const refused = await cl.start070(inCore);
    expect([refused.outcome, refused.serve]).toEqual(['degradedContinue', true]);
    expect(refused.upgrade?.commandFailure).toMatchObject({ name: cutoverStep, errorName: 'HwsCutoverRefused' });
    const failedRow = await cl.admin<{ m: string }>(inCore, 'SELECT error_message AS m FROM core.upgrade_migration WHERE name = $1', [cutoverStep]);
    expect(failedRow).toHaveLength(1);
    expect(failedRow[0]!.m).toMatch(/old core copy table\(s\) still hold rows \(core\./);
    expect(of(await cl.ledger(inCore), cutoverStep)).toEqual([['failed', 1]]);
    expect(await cl.admin(inCore, 'SELECT count(*)::int AS n FROM core.hws_cutover_activation')).toEqual([{ n: 0 }]);
    expect(await cl.admin(inCore, 'SELECT count(*)::int AS n FROM core.hws_cutover_state')).toEqual([{ n: 0 }]);
    expect(factDifferences(coreFacts, await cl.facts(inCore))).toEqual([]);
    expect(await complete(inCore, V070)).toBe(false);

    // The same database with its staffing rows in the workspaces (core copies empty): the published step's path.
    const db = await from070('from060', TPL060W);
    const before = { facts: await cl.facts(db), ids: ids(await cl.ledger(db)) };
    // The move kept every seeded fact (data-facts.sql reads core and the workspaces together).
    expect(factDifferences(coreFacts, before.facts)).toEqual([]);
    const workspaces = (await cl.admin<{ id: string }>(db, 'SELECT id::text AS id FROM core.manager_workspace ORDER BY id')).map((r) => r.id);
    expect(workspaces.length).toBeGreaterThan(0);
    const first = await cl.start070Published(db);
    expect([first.outcome, first.serve]).toEqual(['ok', true]);
    expect(first.upgrade).toMatchObject({ codeVersion: V070, adoptedFrom: null, forced: false });
    const rows = await cl.ledger(db);
    expect(instanceInitial(rows)).toEqual([]);
    expect(of(rows, migrationsStep(V070))).toEqual([['completed', 1]]);
    expect(of(rows, cutoverStep)).toEqual([['completed', 1]]);
    expect(attemptProblems(rows)).toEqual([]);
    expect(await complete(db, V070)).toBe(true);
    // Lead decision (e), on a real 0.7.0 schema: the level-22 workspaces 0.6.0 provisioned are verified and the workspace
    // pass brings each to 0.7.0's level 27.
    expect(await cl.admin(db, 'SELECT count(*)::int AS n FROM core.hws_cutover_activation')).toEqual([{ n: 1 }]);
    expect(
      await cl.admin(db, `SELECT r.module_version, r.status, s.state FROM core.workspace_schema_registry r LEFT JOIN core.hws_cutover_state s USING (workspace_id) WHERE r.workspace_id = ANY ($1::uuid[]) ORDER BY r.workspace_id`, [workspaces]),
    ).toEqual(workspaces.map(() => ({ module_version: 27, status: 'READY', state: 'verified' })));
    // Every seeded fact is identical, except the ONE insert-only audit record per verified workspace the cutover writes by
    // design (C3: workspace.hws_cutover_verified; one per seeded org).
    const diff = factDifferences(before.facts, await cl.facts(db));
    expect(diff.filter((d) => !d.startsWith('rows|audit_log|'))).toEqual([]);
    expect(diff.filter((d) => d.startsWith('rows|audit_log|')).map((d) => d.replace(/^(rows\|audit_log\|[^:]+): 0:- -> 1:[0-9a-f]{32}$/, '$1 +1'))).toEqual(
      diff.filter((d) => d.startsWith('rows|audit_log|')).map((d) => `${d.split(':')[0]} +1`),
    );
    expect(before.ids.every((id) => ids(rows).includes(id))).toBe(true);
    const again = await cl.start070Published(db);
    expect([again.outcome, again.serve]).toEqual(['ok', true]);
    expect(ids(await cl.ledger(db))).toEqual(ids(rows));
  });

  it('LU-2b from a 0.7.0-complete database: one 0.8.0 start applies 0.8.0, its instance step once, every workspace at the code level, core facts identical, a restart adds nothing', async () => {
    const db = await from070('from070');
    const before = { facts: await cl.facts(db), ids: ids(await cl.ledger(db)), names: await cl.migrationNames(db) };
    expect(await complete(db, V070)).toBe(true);
    expect(await complete(db)).toBe(false);
    const first = await start(db);
    expect([first.exitCode, first.serve, first.upgradeStatus]).toEqual([EXIT.ok, true, 'ok']);
    expect(first.upgrade).toMatchObject({ codeVersion: V, adoptedFrom: null, forced: false });
    const pending = codeMigrationNames().filter((n) => !before.names.includes(n));
    expect(pending.length).toBeGreaterThan(0);
    expect(await cl.migrationNames(db)).toEqual([...before.names, ...pending]);
    // §84 C5: the copies were empty, so 0.8.0's DropCoreWorkspaceCopies1786724500000 dropped them (and the checkpoint table).
    expect(pending).toContain(C5);
    expect(await coreCopiesLeft(db)).toEqual([]);
    const rows = await cl.ledger(db);
    expect(instanceInitial(rows)).toEqual([]);
    // §78: 0.8.0's two instance commands are the organisation commands StaffDocumentPermissionsBackfill (§75) and
    // FlagCeoRoleWideCategories (§76a); each instance row completes once, in that order, after the migrations step. 0.7.0's
    // rows are untouched.
    expect(B1.stepsOf(V)).toEqual([migrationsStep(V), ...ORG_STEPS]);
    expect(of(rows, migrationsStep(V))).toEqual([['completed', 1]]);
    for (const step of ORG_STEPS) expect([step, of(rows, step)]).toEqual([step, [['completed', 1]]]);
    expect(rows.filter((r) => r.workspace_id === null && !before.ids.includes(r.id)).map((r) => r.name)).toEqual([migrationsStep(V), ...ORG_STEPS]);
    expect(attemptProblems(rows)).toEqual([]);
    expect(await complete(db)).toBe(true);
    expect(await cl.admin(db, 'SELECT count(*)::int AS n FROM core.hws_cutover_activation')).toEqual([{ n: 1 }]);
    const levels = await cl.admin<{ module_version: number; status: string }>(db, 'SELECT module_version, status FROM core.workspace_schema_registry ORDER BY workspace_id');
    expect(levels.length).toBeGreaterThan(0);
    expect(levels.filter((l) => l.status !== 'READY' || l.module_version !== codeWorkspaceStructureLevel())).toEqual([]);
    // Lead ruling on the 4095edb9f reds (item 3): the ONE allowed difference is the metadata 0.8.0_SyncStandardObjects writes
    // (item C), exactly the current definitions per seeded organisation: 27 objects, 393 fields, 122 options. The fixture's
    // workspaces have none before: build060Complete provisions them directly and records 0.6.0's last step as their initial
    // cursor, so 0.6.0's SyncStandardObjects (and createFor's sync) never ran for them. Every other fact: no difference.
    const META = /^rows\|(object_metadata|field_metadata|field_metadata_option)\|(dot-seed-[a-z0-9-]+): 0:- -> (\d+):[0-9a-f]{32}$/;
    const diffs = factDifferences(before.facts, await cl.facts(db));
    expect(diffs.filter((d) => !META.test(d))).toEqual([]);
    const seededOrgs = [...before.facts.keys()].filter((k) => k.startsWith('rows|object_metadata|')).map((k) => k.split('|')[2]!).sort();
    expect(seededOrgs.length).toBeGreaterThan(0);
    const expectedCounts: Record<string, number> = { object_metadata: 27, field_metadata: 393, field_metadata_option: 122 };
    expect(diffs.filter((d) => META.test(d)).map((d) => d.replace(META, '$1|$2|$3')).sort()).toEqual(
      seededOrgs.flatMap((o) => Object.entries(expectedCounts).map(([t, n]) => `${t}|${o}|${n}`)).sort(),
    );
    // ... and 0.8.0_SyncStandardObjects is what wrote them: one completed attempt per workspace.
    const syncStep = rows.filter((r) => r.workspace_id !== null && /^0\.8\.0_SyncStandardObjects_\d{13}$/.test(r.name));
    expect(syncStep.map((r) => `${r.status}:${r.attempt}`)).toEqual(levels.map(() => 'completed:1'));
    expect(before.ids.every((id) => ids(rows).includes(id))).toBe(true);
    const again = await start(db);
    expect([again.exitCode, again.serve]).toEqual([EXIT.ok, true]);
    expect(ids(await cl.ledger(db))).toEqual(ids(rows));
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
    // A 0.7.0 start of this code on this POPULATED database: the reduced cutover refuses (the old core copies exist, as in
    // LU-2a), the step is recorded failed, the API serves (70), nothing is written; so 0.7.0 is not complete. (§84 C5: the
    // former refusal here, no backup marker, went with the copy; the state and the 0.8.0 assertions below are unchanged.)
    const refused = await cl.start070(db);
    expect([refused.outcome, refused.serve]).toEqual(['degradedContinue', true]);
    expect(refused.upgrade?.commandFailure).toMatchObject({ name: cutoverStep });
    expect(of(await cl.ledger(db), cutoverStep)).toEqual([['failed', 1]]);
    // The reduced step refuses before its one-way sentinel (step 0), so the refusal leaves no activation row.
    const sentinelAfterRefusal = await cl.admin(db, 'SELECT count(*)::int AS n FROM core.hws_cutover_activation');
    expect(sentinelAfterRefusal).toEqual([{ n: 0 }]);
    expect(await complete(db, V070)).toBe(false);
    const before = { names: await cl.migrationNames(db), ledger: ids(await cl.ledger(db)) };
    const out = await start(db);
    expect([out.exitCode, out.serve]).toEqual([EXIT.behind, false]);
    expect(await cl.migrationNames(db)).toEqual(before.names);
    expect(ids(await cl.ledger(db))).toEqual(before.ledger);
    // Nothing applied by the refused 0.8.0 start: the activation count is the one the 0.7.0 refusal left.
    expect(await cl.admin(db, 'SELECT count(*)::int AS n FROM core.hws_cutover_activation')).toEqual(sentinelAfterRefusal);
  });

  // ---------------------------------------------------------------------------------------------- LU-17 / LU-18 (§84 C5)
  it('LU-17 §84 C5 owner rule: core rows and no cutover -> DropCoreWorkspaceCopies refuses with the exact message, nothing dropped, facts identical (deploy-prepare and upgrade --force)', async () => {
    // A migrations-only release step (deploy-prepare: no version gate, no logbook hooks) on a 0.6.0-complete database whose
    // seeded rows are in the core copies and that never ran a cutover (no activation, no state).
    const db = await from070('c5core', TPL060);
    expect(await cl.admin(db, 'SELECT (SELECT count(*) FROM core.hws_cutover_activation)::int AS a, (SELECT count(*) FROM core.hws_cutover_state)::int AS s')).toEqual([{ a: 0, s: 0 }]);
    const before = { facts: await cl.facts(db) };
    // deploy-prepare propagates a failed migration (its CLI exits non-zero): the refusal is the owner's exact message.
    await expect(cl.deployPrepare(db)).rejects.toThrow(PRE_HWS_DATA_REFUSAL);
    expect(await cl.migrationNames(db)).toEqual(appliedBefore(await cl.migrationNames(TPL060), C5));
    // Nothing dropped: every copy (0.8.0's two new ones created by the migrations before it) and the checkpoint table remain.
    expect(await coreCopiesLeft(db)).toEqual([...CORE_WORKSPACE_COPY_TABLES, ...DROPPED_OTHER_TABLES].sort());
    expect(factDifferences(before.facts, await cl.facts(db))).toEqual([]);
    // The forced start path reaches the same migration and is refused the same way (66: a migration failed, never serves).
    const forced = await B1.forceUpgrade(db);
    expect(forced.exitCode).toBe(EXIT.migrationFailed);
    expect(forced.lines.some((l) => l.includes(PRE_HWS_DATA_REFUSAL))).toBe(true);
    expect(await cl.migrationNames(db)).not.toContain(C5);
    expect(await cl.nonEmptyCoreCopies(db)).not.toEqual([]);
    expect(factDifferences(before.facts, await cl.facts(db))).toEqual([]);
  });

  it('LU-18 §84 C5 R4: a statement pointer that still names a core row refuses the drop (66), nothing dropped; removed, the next start applies it', async () => {
    const db = await from070('c5pointer');
    expect(await cl.nonEmptyCoreCopies(db)).toEqual([]);
    const [{ org, ws }] = await cl.admin<{ org: string; ws: string }>(db, "SELECT w.organisation_id::text AS org, w.id::text AS ws FROM core.manager_workspace w JOIN core.organisation o ON o.id = w.organisation_id WHERE o.slug = 'dot-seed-a'");
    await cl.admin(db, "INSERT INTO core.worker_dispatch_pointer (queue, subject_id, organisation_id, workspace_id, due_at, source_schema) VALUES ('statement', gen_random_uuid(), $1::uuid, $2::uuid, now(), 'core')", [org, ws]);
    const before = await cl.migrationNames(db);
    const refused = await start(db);
    expect([refused.exitCode, refused.serve]).toEqual([EXIT.migrationFailed, false]);
    expect(refused.lines.join('\n')).toMatch(/statement pointer\(s\) to core rows/);
    expect(await cl.migrationNames(db)).toEqual(appliedBefore(before, C5));
    expect(await coreCopiesLeft(db)).not.toEqual([]);
    await cl.admin(db, "DELETE FROM core.worker_dispatch_pointer WHERE source_schema = 'core'");
    const applied = await start(db);
    expect([applied.exitCode, applied.serve]).toEqual([EXIT.ok, true]);
    expect(await cl.migrationNames(db)).toContain(C5);
    expect(await coreCopiesLeft(db)).toEqual([]);
  });

  it('LU-19 §84 C5 rule (b): rows still in the core copies after a finished, verified cutover are dropped with them; one workspace not verified refuses, nothing dropped', async () => {
    // A 0.7.0-complete database whose cutover finished (released, every workspace verified) and whose core copies still hold
    // the copied rows, as a real 0.7.0 cutover leaves them.
    const db = await from070('c5verified');
    const facts = await cl.facts(db);
    expect(await cl.admin(db, 'SELECT count(*)::int AS n FROM core.hws_cutover_activation')).toEqual([{ n: 1 }]);
    const states = await cl.admin<{ ws: string; state: string }>(db, 'SELECT workspace_id::text AS ws, state FROM core.hws_cutover_state ORDER BY 1');
    const workspaces = await cl.admin<{ id: string }>(db, 'SELECT id::text AS id FROM core.manager_workspace ORDER BY 1');
    expect(workspaces.length).toBeGreaterThan(1);
    expect(states).toEqual(workspaces.map((w) => ({ ws: w.id, state: 'verified' })));
    const refilled = await cl.refillCoreCopiesFromWorkspaces(db);
    expect(refilled).toEqual(expect.arrayContaining(['attendance', 'shift', 'staff_profile']));

    // One workspace not verified: its rows were never checked, so the drop refuses with the exact message, nothing dropped.
    const [{ verified_at: verifiedAt }] = await cl.admin<{ verified_at: Date }>(db, 'SELECT verified_at FROM core.hws_cutover_state WHERE workspace_id = $1::uuid', [states[0]!.ws]);
    await cl.admin(db, "UPDATE core.hws_cutover_state SET state = 'started', verified_at = NULL WHERE workspace_id = $1::uuid", [states[0]!.ws]);
    const before = await cl.migrationNames(db);
    const refused = await start(db);
    expect([refused.exitCode, refused.serve]).toEqual([EXIT.migrationFailed, false]);
    expect(refused.lines.some((l) => l.includes(PRE_HWS_DATA_REFUSAL))).toBe(true);
    expect(await cl.migrationNames(db)).toEqual(appliedBefore(before, C5));
    expect(await coreCopiesLeft(db)).toEqual([...CORE_WORKSPACE_COPY_TABLES, ...DROPPED_OTHER_TABLES].sort());
    expect((await cl.nonEmptyCoreCopies(db)).map((r) => r.tbl)).toEqual(refilled);

    // Every workspace verified again: the next start applies C5, the copies go with their copied rows, the workspace data
    // is untouched (the one allowed difference is LU-2b's: the metadata 0.8.0_SyncStandardObjects writes).
    await cl.admin(db, "UPDATE core.hws_cutover_state SET state = 'verified', verified_at = $2 WHERE workspace_id = $1::uuid", [states[0]!.ws, verifiedAt]);
    const applied = await start(db);
    expect([applied.exitCode, applied.serve]).toEqual([EXIT.ok, true]);
    expect(await cl.migrationNames(db)).toContain(C5);
    expect(await coreCopiesLeft(db)).toEqual([]);
    const META = /^rows\|(object_metadata|field_metadata|field_metadata_option)\|(dot-seed-[a-z0-9-]+): 0:- -> (\d+):[0-9a-f]{32}$/;
    expect(factDifferences(facts, await cl.facts(db)).filter((d) => !META.test(d))).toEqual([]);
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
    const db = await from070('migfail');
    const before = await cl.migrationNames(db);
    const pending = codeMigrationNames().find((n) => !before.includes(n))!;
    const first = await start(db, { env: B1.seams.failMigrationEnv(pending) });
    expect([first.exitCode, first.serve]).toEqual([EXIT.migrationFailed, false]);
    // Everything before the failing migration applied and stays; the failing one and everything after it did not.
    expect(await cl.migrationNames(db)).toEqual(appliedBefore(before, pending));
    expect(await cl.migrationNames(db)).not.toContain(pending);
    // The failed migrations step is recorded failed (the logbook exists on a 0.7.0-complete database), never completed.
    expect(of(await cl.ledger(db), migrationsStep(V))).toEqual([['failed', 1]]);
    const retry = await start(db);
    expect([retry.exitCode, retry.serve]).toEqual([EXIT.ok, true]);
    expect(of(await cl.ledger(db), migrationsStep(V))).toEqual([['failed', 1], ['completed', 2]]);
  });

  // ------------------------------------------------------------------------------------------------ LU-4 / LU-10 (70)
  it('LU-4/LU-10 a failing upgrade COMMAND: 70 and serves with status failed; attempt 1, then 2; fixed -> completed 3', async () => {
    const command = lastCommand();
    const db = await from070('cmdfail');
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
    const db = await upgradedFrom(TPL070, 'postfail');
    // The code version's own steps only, no previous-version row (superuser fixture: the 0.6.0 and 0.7.0 instance rows
    // removed). Nothing previous is complete, so the gate could only pass on this version.
    await cl.admin(db, `DELETE FROM core.upgrade_migration WHERE workspace_id IS NULL AND executed_by_version IN ('0.6.0', '0.7.0')`);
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
    const db = await from070('crash');
    const before = await cl.migrationNames(db);
    const ledgerBefore = ids(await cl.ledger(db));
    const pending = codeMigrationNames().find((n) => !before.includes(n))!;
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
    const db = await from070('race');
    const [a, b] = await Promise.all([B1.start(db), B1.start(db)]);
    expect([a.serve, b.serve]).toEqual([true, true]);
    const rows = await cl.ledger(db);
    expect(attemptProblems(rows)).toEqual([]);
    expect(instanceInitial(rows)).toEqual([]);
    expect(rows.filter((r) => r.attempt !== 1)).toEqual([]);
  });

  it('LU-6 two FAILING starts at once: attempts 1 and 2, never two attempt-1 rows', async () => {
    const command = lastCommand();
    const db = await from070('racefail');
    const env = { ...failEnv };
    await Promise.all([B1.start(db, { env }), B1.start(db, { env })]);
    expect(of(await cl.ledger(db), command).map((x) => x[1]).sort()).toEqual([1, 2]);
    expect(attemptProblems(await cl.ledger(db))).toEqual([]);
  });

  // ------------------------------------------------------------------------------------------------------------ LU-7
  it('LU-7 every upgrade command run twice is idempotent; a whole upgrade run twice records nothing new', async () => {
    const db = await upgradedFrom(TPL070, 'idem');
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
      const db = await upgradedFrom(TPL070, kind);
      await cl.admin(db, 'DELETE FROM core.upgrade_migration WHERE workspace_id IS NULL');
      await cl.admin(db, "INSERT INTO core.upgrade_migration (name, status, attempt, executed_by_version, is_initial, workspace_id, forced) VALUES ('0.3.0_TypeOrmMigrations', 'completed', 1, '0.3.0', false, NULL, false)");
      return db;
    }

    it('LU-8 previous version incomplete -> 65, nothing applied; then upgrade --force applies with forced = true; then normal starts serve', async () => {
      const db = await skippedRelease('skipped');
      const before = { names: await cl.migrationNames(db), ledger: ids(await cl.ledger(db)) };
      const refused = await start(db);
      expect([refused.exitCode, refused.serve]).toEqual([EXIT.behind, false]);
      expect(await cl.migrationNames(db)).toEqual(before.names);
      expect(ids(await cl.ledger(db))).toEqual(before.ledger);

      const forced = await B1.forceUpgrade(db);
      expect(forced.exitCode).toBe(EXIT.ok);
      const added = (await cl.ledger(db)).filter((r) => !before.ledger.includes(r.id));
      expect(added.length).toBeGreaterThan(0);
      expect(added.filter((r) => !r.forced)).toEqual([]);
      expect(await complete(db)).toBe(true);

      const after = await start(db);
      expect([after.exitCode, after.serve]).toEqual([EXIT.ok, true]);
      expect((await cl.ledger(db)).length).toBe(before.ledger.length + added.length);
    });

    it('LU-14 (review L1) a workspace is_initial row at the code version is not "version started": nothing previous complete -> still 65', async () => {
      const db = await skippedRelease('wsinitial');
      const [{ id: ws }] = await cl.admin<{ id: string }>(db, 'SELECT id::text AS id FROM core.manager_workspace ORDER BY id LIMIT 1');
      // What workspace creation writes at the code version (markNewWorkspaceInitial), superuser fixture.
      await cl.admin(
        db,
        "INSERT INTO core.upgrade_migration (name, status, attempt, executed_by_version, is_initial, workspace_id, forced) VALUES ($1, 'completed', 1, $2, true, $3::uuid, false)",
        [migrationsStep(V), V, ws],
      );
      const rows = await cl.ledger(db);
      expect(rows.filter((r) => r.executed_by_version === V && r.workspace_id === null)).toEqual([]);
      expect(rows.some((r) => r.executed_by_version === V && r.is_initial && r.workspace_id === ws)).toBe(true);
      const before = { names: await cl.migrationNames(db), ledger: ids(rows) };
      const refused = await B1.start(db);
      expect([refused.exitCode, refused.serve]).toEqual([EXIT.behind, false]);
      expect(await cl.migrationNames(db)).toEqual(before.names);
      expect(ids(await cl.ledger(db))).toEqual(before.ledger);
    });

    it('LU-9 --force is unreachable from the environment: every candidate variable leaves the start path refusing', async () => {
      const db = await skippedRelease('forceenv');
      const before = ids(await cl.ledger(db));
      const candidates = ['CREWFLOW_UPGRADE_FORCE', 'CREWFLOW_FORCE_UPGRADE', 'UPGRADE_FORCE', 'FORCE_UPGRADE', 'CREWFLOW_FORCE', 'FORCE', 'CREWFLOW_UPGRADE_ARGS', 'npm_config_force', 'NODE_OPTIONS'];
      for (const value of ['true', '1', '--force']) {
        const extra = Object.fromEntries(candidates.map((k) => [k, k === 'NODE_OPTIONS' ? '' : value]));
        const out = await B1.start(db, { env: extra });
        // The previous-version refusal (65) or env validation refusing an unknown variable (64): never applied, never served.
        expect([value, [EXIT.behind, EXIT.config].includes(out.exitCode as 64 | 65), out.serve]).toEqual([value, true, false]);
      }
      // The manual command itself takes `--force` / `-f` only: look-alikes are a usage refusal (64), never a forced run.
      for (const args of [['--force=true'], ['--forced'], ['force'], ['--FORCE'], ['--force', 'extra']]) {
        const out = await B1.upgradeCommand(db, args);
        expect([args.join(' '), out.exitCode]).toEqual([args.join(' '), EXIT.config]);
      }
      // And the command WITHOUT --force refuses like the start path.
      expect((await B1.upgradeCommand(db, [])).exitCode).toBe(EXIT.behind);
      expect(ids(await cl.ledger(db))).toEqual(before);
    });

    it('LU-12 --force never skips a security refusal: RLS disabled on a tenant table -> the post-check refuses (68), nothing completed', async () => {
      const db = await skippedRelease('forcesec');
      await cl.admin(db, 'ALTER TABLE core.payroll_adjustment DISABLE ROW LEVEL SECURITY');
      const before = ids(await cl.ledger(db));
      const out = await B1.forceUpgrade(db);
      expect(out.exitCode).toBe(EXIT.postCheck);
      // A refused run may log its own failure (failed, forced), never a completed step.
      const added = (await cl.ledger(db)).filter((r) => !before.includes(r.id));
      expect(added.filter((r) => r.status !== 'failed')).toEqual([]);
      expect(await apiBootGateRefusal(db)).toBe('force-rls');
      // A FORCED run that failed does not open the previous-version check for normal starts (its rows are forced):
      // repaired, a normal start is still refused 65 and needs --force again.
      await cl.admin(db, 'ALTER TABLE core.payroll_adjustment ENABLE ROW LEVEL SECURITY');
      const normal = await B1.start(db);
      expect([normal.exitCode, normal.serve]).toEqual([EXIT.behind, false]);
    });

    it('LU-12 posture drift the migrate child does not check (NO FORCE on a tenant table): --force or not, the API boot gate refuses', async () => {
      // The migrate child's post-checks test ENABLE (deploy-post-checks.ts rls-disabled), the FORCE spot check is the API /
      // Worker boot gate (database-boot-gate-rules.ts assertForceRlsGate, main.js after the child). --force skips neither:
      // the start is refused at the gate whatever the upgrade did.
      const db = await skippedRelease('forcenoforce');
      await cl.admin(db, 'ALTER TABLE core.payroll_adjustment NO FORCE ROW LEVEL SECURITY');
      expect(await apiBootGateRefusal(db)).toBe('force-rls');
      const out = await B1.forceUpgrade(db);
      expect([EXIT.ok, EXIT.postCheck]).toContain(out.exitCode);
      expect(await apiBootGateRefusal(db)).toBe('force-rls');
    });
  });

  // ----------------------------------------------------------------------------------------------------------- LU-11
  it('LU-11 rollback: a newer version completed in the ledger serves with a WARNING; a loosened known security object blocks', async () => {
    const db = await upgradedFrom(TPL070, 'rollback');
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
    await cl.admin(db, 'ALTER TABLE core.payroll_adjustment NO FORCE ROW LEVEL SECURITY');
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
