/**
 * Lead ruling on #353 (2026-12-08), fresh-install cutover option (A): the FRESH-INSTALL REPLAY RULE
 * (engine/core-modules/upgrade/fresh-install-replay.ts) through B1's REAL start path (the migrate-on-start child), as a child
 * process on per-case disposable databases of the test cluster, as crewflow_owner. Every case asserts the database
 * afterwards (core.migrations, core.upgrade_migration, core.hws_cutover_activation), never only the exit code.
 *
 *   FR-1  a fresh 0.8.0 install: one start replays 0.7.0's HwsCutover; exactly 1 hws_cutover_activation row; the 0.7.0
 *         instance steps and 0.8.0's migrations step recorded once each. (Part C4: one schema per workspace is the only mode,
 *         so a brand-new database comes up HWS-only on its first migrate-on-start with no manual step. The former FR-2, the
 *         HWS-off deferral, is gone with the off path.)
 *   FR-3  an interrupted fresh install (the child SIGKILLed mid-chain) resumes: the next start completes the chain and the
 *         replay, with exactly 1 hws_cutover_activation row.
 *   FR-4  refused-populated: a populated (0.6.0-complete) database whose whole logbook was deleted is refused with 65,
 *         nothing applied, nothing recorded.
 *   FR-5  refused-prior-upgrade-rows: the same database with only its INSTANCE rows deleted (the workspace cursors remain)
 *         is refused with 65, nothing applied, nothing recorded.
 *   FR-6  review F1 of ff7342076: a fresh install whose first start FAILS at the code's last migration (after
 *         core.upgrade_migration exists) exits 66 with only '<code>_TypeOrmMigrations' failed recorded; the next clean start
 *         still replays (fresh-replay), 0.7.0's steps before 0.8.0's completed migrations step, exactly 1 activation row.
 *   FR-7  review R1 of c6b9e86cb: the same failed first 0.8.0 start, then the documented hotfix start as 0.8.1 (in process,
 *         the testUpgrade seam, 0.8.0 published before it): fresh-replay, 0.7.0's steps before the 0.8.0 and 0.8.1 migrations
 *         steps, exactly 1 activation row.
 *   FR-8  lead ruling on #353 (deploy-prepare): on an empty database a migrations-only deploy-prepare run applies every
 *         migration with no logbook row (exit 0); the API's migrate-on-start that follows (B1's child start path) is a
 *         fresh install: fresh-replay, 0.7.0's instance steps before 0.8.0's migrations step, exactly 1 activation, exit 0.
 *         D6 (the gap #353 flagged): that start declares its deployment (test/<id>) and auto-binds the identity marker to it,
 *         exactly as a normal fresh install does; the marker was unbound after deploy-prepare.
 *   FR-9  D6 negatives: deploy-prepare's CURRENT chain, then the same declaring start, does NOT auto-bind when (a) a proof
 *         table was written (a core.organisation row: refused-populated, 65) or (b) the logbook holds a row (an earlier
 *         undeclared start recorded one; the start serves and logs "NOT auto-bound"), or (c) the logbook holds only a
 *         WORKSPACE row (refused-prior-upgrade-rows, 65); the marker stays unbound in all three.
 *   FR-10 review L3 of #379: the same on a PRODUCTION target (in process, the guard seamed to production at a network host,
 *         a declared production identity): deploy-prepare then the start binds production/<id> (the one-time bootstrap);
 *         a populated database is refused (65) and stays unbound.
 *   FR-11 review L3 of #379: afterApply failing AFTER the bind (a replayed instance command fails: exit 70) leaves the marker
 *         bound, on the FR-8 path exactly as on the EMPTY path.
 *
 * Gated like ledger-upgrade.integration.spec.ts (B1's modules and an owner-login disposable cluster).
 *
 * H140 (owner decision 2026-12-27 22:55, fresh install only; 0.8.0 is the fresh-install floor) — changed expectations, for
 * review. Every exit code (65), serve=false and every "nothing applied / nothing recorded / marker unbound" assertion is kept
 * unchanged; only WHICH gate refuses changed, because the floor refuses before the fresh-install replay decision is reached:
 *   FR-4  (old) decision line 'refused-populated'
 *         (new) the locked runner's floor line 'fresh-install floor: refused: this database is not a proven fresh install,
 *               has N migration(s) pending and no upgrade logbook row of 0.8.0 or later', NO 'upgrade check (' line (the
 *               logbook check never ran) and NO decision line. Why: no logbook row + pending migrations = a pre-floor history.
 *   FR-5  (old) decision line 'refused-prior-upgrade-rows'
 *         (new) the same floor line as FR-4, no 'upgrade check (' line, no decision line. Why: the floor counts INSTANCE rows;
 *               with them deleted, the workspace rows alone are no 0.8.0-or-later instance row.
 *   FR-9a (old) decision line 'refused-populated'
 *         (new) 'upgrade check (0.8.0): refused: this database has a migration history but no upgrade logbook row', no
 *               decision line. Why: deploy-prepare left nothing pending (the runner's floor passes), and decideUpgradeStart's
 *               H140 no-instance-row branch refuses before the replay decision.
 *   FR-9c (old) decision line 'refused-prior-upgrade-rows'
 *         (new) the same 'upgrade check' refusal as FR-9a, no decision line. Why: a workspace-only row is no instance row.
 * Added (B3 review-591 L-2): FR-4, FR-5, FR-9a, FR-9c and FR-10's populated case also pin the exact user-visible line
 * 'FreshInstallRequiredError: <owner message>' (FRESH_INSTALL_REQUIRED_MESSAGE), the H140 text the operator sees.
 * The replay decision's own refused-populated / refused-prior-upgrade-rows branches stay pinned by the unit model
 * (upgrade-fresh-install-replay.spec.ts, freshInstallFloor: null) and by FR-6 / FR-7 / FR-10 here.
 */
import { randomBytes, randomUUID } from 'node:crypto';

import { resolveIntegrationTestDatabase } from '../../database/typeorm/core/test-database-guard';
import { codeMigrationNames } from '../../database/typeorm/scripts/migrate/owner-login/migrate-on-start';
import { b1, EXIT, LedgerRow, loginOf, migrationsStep, urls } from './ledger-contract';
import { lastStepOfVersion } from '../../engine/core-modules/upgrade/upgrade-sequence';
import { WORKSPACE_UPGRADE_COMMANDS } from '../../engine/core-modules/upgrade/upgrade-commands/registry';
import { Cluster, RELEASE_081 } from './ledger-fixtures';
import { FRESH_INSTALL_REQUIRED_MESSAGE } from '../../engine/core-modules/upgrade/upgrade-version';

jest.setTimeout(1_800_000);

const env = resolveIntegrationTestDatabase(process.env);
const RUN = b1() !== null && loginOf(env.appUrl) === 'crewflow_owner';
const describeIfB1 = RUN ? describe : describe.skip;

describeIfB1('fresh-install replay rule on real databases (lead ruling on #353, the start path)', () => {
  const B1 = b1()!;
  const cl = new Cluster(env.appUrl, env.adminUrl, randomBytes(4).toString('hex'));
  const V = B1.currentVersion;
  /**
   * 0.8.0's organisation commands' instance steps, in registration order, recorded on a fresh install after 0.8.0's
   * migrations step: §75/§78 StaffDocumentPermissionsBackfill, then §76a FlagCeoRoleWideCategories.
   */
  const ORG_STEPS = ['0.8.0_StaffDocumentPermissionsBackfill_1786724200000', '0.8.0_FlagCeoRoleWideCategories_1786724260000'];
  const TPL060 = cl.dbName('frtpl060');
  const instance = (rows: LedgerRow[]) => rows.filter((r) => r.workspace_id === null).map((r) => `${r.name}:${r.status}:${r.attempt}`);
  const activations = async (db: string) => Number((await cl.admin<{ n: number }>(db, 'SELECT count(*)::int AS n FROM core.hws_cutover_activation'))[0]!.n);
  const decisionLines = (lines: string[]) => lines.filter((l) => l.includes('upgrade fresh-install decision:'));
  /** H140: the locked runner's floor refusal of a pre-floor history with migrations pending (before the logbook check). */
  const FLOOR_REFUSED_PENDING = /fresh-install floor: refused: this database is not a proven fresh install, has [1-9][0-9]* migration\(s\) pending and no upgrade logbook row of 0\.8\.0 or later/;
  /** H140: decideUpgradeStart's refusal of a history with no instance row (nothing pending: the runner's floor passed). */
  const FLOOR_REFUSED_NO_ROW = `upgrade check (0.8.0): refused: this database has a migration history but no upgrade logbook row`;
  /** B3 review-591 L-2: the exact user-visible refusal (the owner's H140 text), pinned wherever FreshInstallRequiredError is the outcome. */
  const FRESH_INSTALL_REQUIRED = `FreshInstallRequiredError: ${FRESH_INSTALL_REQUIRED_MESSAGE}`;
  const logbookCheckLines = (lines: string[]) => lines.filter((l) => l.includes('upgrade check ('));
  /** D6: the deployment identity marker of `db` (null: unbound), read as the cluster superuser. */
  const marker = async (db: string) =>
    (await cl.admin<{ environment: string; deployment_id: string }>(db, 'SELECT environment, deployment_id::text AS deployment_id FROM core.deployment_identity'))[0] ?? null;
  const NOT_AUTO_BOUND = 'deployment identity marker is unbound on an existing database: NOT auto-bound (fresh install only)';
  /** 0.7.0's instance steps (its migrations step, then HwsCutover), as the code registers them. */
  const steps070 = () => B1.stepsOf('0.7.0');

  beforeAll(async () => {
    urls.owner = env.appUrl;
    urls.admin = env.adminUrl;
    await cl.assertDisposable();
    expect(V).toBe('0.8.0');
    expect(steps070().some((s) => /_HwsCutover_/.test(s))).toBe(true);
    await cl.build060Complete(TPL060);
  });

  afterAll(async () => {
    await cl.dropAll();
    cl.removeBackups();
  });

  it('FR-1 a fresh 0.8.0 install replays 0.7.0\'s cutover: exactly 1 activation row, every instance step once', async () => {
    const db = cl.dbName('fr1');
    await cl.createDatabase(db);
    const out = await B1.start(db, {});
    expect([out.exitCode, out.serve]).toEqual([EXIT.ok, true]);
    expect(decisionLines(out.lines).some((l) => l.includes('upgrade fresh-install decision: fresh-replay'))).toBe(true);
    expect(await activations(db)).toBe(1);
    expect(instance(await cl.ledger(db))).toEqual([...steps070(), migrationsStep(V), ...ORG_STEPS].map((n) => `${n}:completed:1`));
    // A restart records nothing new.
    const again = await B1.start(db, {});
    expect([again.exitCode, again.serve]).toEqual([EXIT.ok, true]);
    expect(instance(await cl.ledger(db))).toEqual([...steps070(), migrationsStep(V), ...ORG_STEPS].map((n) => `${n}:completed:1`));
  });

  it('FR-3 an interrupted fresh install resumes and completes with exactly 1 activation row', async () => {
    const db = cl.dbName('fr3');
    await cl.createDatabase(db);
    const chain = codeMigrationNames();
    const killAt = chain[Math.floor(chain.length / 2)]!;
    const killed = await B1.start(db, { killOnMigration: killAt });
    expect(killed.killed).toBe(true);
    expect((await cl.migrationNames(db)).length).toBeLessThan(chain.length);
    expect(instance(await cl.ledger(db))).toEqual([]);
    const resumed = await B1.start(db, {});
    expect([resumed.exitCode, resumed.serve]).toEqual([EXIT.ok, true]);
    expect(decisionLines(resumed.lines).some((l) => l.includes('upgrade fresh-install decision: fresh-replay'))).toBe(true);
    expect((await cl.migrationNames(db)).length).toBe(chain.length);
    expect(await activations(db)).toBe(1);
    expect(instance(await cl.ledger(db))).toEqual([...steps070(), migrationsStep(V), ...ORG_STEPS].map((n) => `${n}:completed:1`));
  });

  it('FR-6 a fresh install whose first start fails at the last migration (logbook already created) still replays on the next start', async () => {
    const db = cl.dbName('fr6');
    await cl.createDatabase(db);
    const chain = codeMigrationNames();
    const last = chain[chain.length - 1]!;
    const failed = await B1.start(db, { env: { ...B1.seams.failMigrationEnv(last) } });
    expect([failed.exitCode, failed.serve]).toEqual([EXIT.migrationFailed, false]);
    expect(instance(await cl.ledger(db))).toEqual([`${migrationsStep(V)}:failed:1`]);
    expect(await activations(db)).toBe(0);
    const next = await B1.start(db, {});
    expect([next.exitCode, next.serve]).toEqual([EXIT.ok, true]);
    expect(decisionLines(next.lines).some((l) => l.includes('upgrade fresh-install decision: fresh-replay'))).toBe(true);
    expect((await cl.migrationNames(db)).length).toBe(chain.length);
    expect(await activations(db)).toBe(1);
    expect(instance(await cl.ledger(db))).toEqual([`${migrationsStep(V)}:failed:1`, ...steps070().map((n) => `${n}:completed:1`), `${migrationsStep(V)}:completed:2`, ...ORG_STEPS.map((n) => `${n}:completed:1`)]);
    // A restart records nothing new.
    const again = await B1.start(db, {});
    expect([again.exitCode, again.serve]).toEqual([EXIT.ok, true]);
    expect(await activations(db)).toBe(1);
    expect(instance(await cl.ledger(db))).toHaveLength(steps070().length + 2 + ORG_STEPS.length);
  });

  it('FR-7 a failed fresh 0.8.0 start, then the hotfix 0.8.1 start, still replays 0.7.0 before the 0.8.0 and 0.8.1 steps', async () => {
    const db = cl.dbName('fr7');
    await cl.createDatabase(db);
    const chain = codeMigrationNames();
    const failed = await B1.start(db, { env: { ...B1.seams.failMigrationEnv(chain[chain.length - 1]!) } });
    expect([failed.exitCode, failed.serve]).toEqual([EXIT.migrationFailed, false]);
    expect(instance(await cl.ledger(db))).toEqual([`${migrationsStep(V)}:failed:1`]);
    const hotfix = await cl.startAs(db, RELEASE_081);
    expect([hotfix.outcome, hotfix.serve]).toEqual(['ok', true]);
    expect(decisionLines(hotfix.lines).some((l) => l.includes('upgrade fresh-install decision: fresh-replay'))).toBe(true);
    expect((await cl.migrationNames(db)).length).toBe(chain.length);
    expect(await activations(db)).toBe(1);
    expect(instance(await cl.ledger(db))).toEqual([
      `${migrationsStep(V)}:failed:1`,
      ...steps070().map((n) => `${n}:completed:1`),
      `${migrationsStep(V)}:completed:2`,
      ...ORG_STEPS.map((n) => `${n}:completed:1`),
      `${migrationsStep('0.8.1')}:completed:1`,
    ]);
  });

  it('FR-8 deploy-prepare on an empty database, then the API start: fresh-replay, 0.7.0 then 0.8.0, exactly 1 activation, exit 0', async () => {
    const db = cl.dbName('fr8');
    await cl.createDatabase(db);
    const chain = codeMigrationNames();
    const prepared = await cl.deployPrepare(db);
    expect(prepared.exitCode).toBe(0);
    expect((await cl.migrationNames(db)).length).toBe(chain.length);
    expect(await cl.ledgerExists(db)).toBe(true);
    expect(await cl.ledger(db)).toEqual([]);
    expect(await activations(db)).toBe(0);
    // deploy-prepare never binds: the marker exists and is unbound.
    expect(await marker(db)).toBeNull();
    const deploymentId = randomUUID();
    const declared = { CREWFLOW_DEPLOYMENT_ENVIRONMENT: 'test', CREWFLOW_DEPLOYMENT_ID: deploymentId };
    const out = await B1.start(db, { env: { ...declared } });
    expect([out.exitCode, out.serve]).toEqual([EXIT.ok, true]);
    expect(out.lines.some((l) => l.includes(`upgrade ${V}: every migration was applied by a migrations-only step (state CURRENT, no logbook row, the fresh-install proof holds): a fresh install`))).toBe(true);
    expect(out.lines.some((l) => l.includes(`upgrade check (${V}): fresh:`))).toBe(true);
    expect(decisionLines(out.lines).some((l) => l.includes('upgrade fresh-install decision: fresh-replay'))).toBe(true);
    expect(await activations(db)).toBe(1);
    expect(instance(await cl.ledger(db))).toEqual([...steps070(), migrationsStep(V), ...ORG_STEPS].map((n) => `${n}:completed:1`));
    // D6: the first API start after deploy-prepare auto-binds the declared identity, as a normal fresh install does.
    expect(out.lines.some((l) => l.includes(NOT_AUTO_BOUND))).toBe(false);
    expect(out.lines.some((l) => l.includes('FR-8 proof holds): auto-binding as on any fresh install'))).toBe(true);
    expect(await marker(db)).toEqual({ environment: 'test', deployment_id: deploymentId });
    // A restart (and a second deploy-prepare run, nothing pending) records nothing new; the marker keeps its binding.
    expect((await cl.deployPrepare(db)).exitCode).toBe(0);
    const again = await B1.start(db, { env: { ...declared } });
    expect([again.exitCode, again.serve]).toEqual([EXIT.ok, true]);
    expect(await activations(db)).toBe(1);
    expect(instance(await cl.ledger(db))).toEqual([...steps070(), migrationsStep(V), ...ORG_STEPS].map((n) => `${n}:completed:1`));
    expect(await marker(db)).toEqual({ environment: 'test', deployment_id: deploymentId });
  });

  it('FR-9 D6 negatives: after deploy-prepare, a written proof table or any logbook row means the declaring start does NOT auto-bind', async () => {
    const declared = { CREWFLOW_DEPLOYMENT_ENVIRONMENT: 'test', CREWFLOW_DEPLOYMENT_ID: randomUUID() };
    // (a) populated: one organisation row written after deploy-prepare (as the cluster superuser): the physical proof fails,
    // so the start is not FR-8's fresh install (0.8.0 then refuses it, refused-populated, 65) and nothing is bound.
    const populated = cl.dbName('fr9a');
    await cl.createDatabase(populated);
    expect((await cl.deployPrepare(populated)).exitCode).toBe(0);
    await cl.admin(populated, "INSERT INTO core.organisation (name, slug) VALUES ('fr9 probe', 'fr9-probe')");
    const a = await B1.start(populated, { env: { ...declared } });
    expect([a.exitCode, a.serve]).toEqual([EXIT.behind, false]);
    // H140 (see the header): refused by the floor in the logbook check, before the replay decision.
    expect(a.lines.some((l) => l.includes(FLOOR_REFUSED_NO_ROW))).toBe(true);
    expect(a.lines.some((l) => l.includes(FRESH_INSTALL_REQUIRED))).toBe(true);
    expect(decisionLines(a.lines)).toEqual([]);
    expect(a.lines.some((l) => l.includes('FR-8 proof holds'))).toBe(false);
    expect(await marker(populated)).toBeNull();
    expect(await cl.ledger(populated)).toEqual([]);
    // (b) a logbook row: a first start that declares nothing records the logbook (Part C4: the former HWS-off variant of
    // FR-8, which left only 0.7.0's migrations step, no longer exists); the next declaring start is the CURRENT chain WITH a
    // logbook row (decision continue): never the FR-8 path, never bound.
    const withRow = cl.dbName('fr9b');
    await cl.createDatabase(withRow);
    expect((await cl.deployPrepare(withRow)).exitCode).toBe(0);
    const first = await B1.start(withRow);
    expect(first.exitCode).toBe(EXIT.ok);
    expect(instance(await cl.ledger(withRow))).toEqual([...steps070(), migrationsStep(V), ...ORG_STEPS].map((n) => `${n}:completed:1`));
    expect(await marker(withRow)).toBeNull();
    const b = await B1.start(withRow, { env: { ...declared } });
    expect(b.exitCode).toBe(EXIT.ok);
    expect(b.lines.some((l) => l.includes(`upgrade ${V}: every migration was applied by a migrations-only step`))).toBe(false);
    expect(b.lines.some((l) => l.includes(NOT_AUTO_BOUND))).toBe(true);
    expect(await marker(withRow)).toBeNull();
  });

  it('FR-9c D6: after deploy-prepare, a logbook holding only a WORKSPACE row is refused (65) and the marker stays unbound', async () => {
    const db = cl.dbName('fr9c');
    await cl.createDatabase(db);
    expect((await cl.deployPrepare(db)).exitCode).toBe(0);
    // Fixture only: one workspace-scoped row, its FK to core.manager_workspace switched off for this one statement, so no proof
    // table is written (the row alone is what is under test). session_replication_role is the cluster superuser's.
    const step = lastStepOfVersion('0.6.0', undefined, WORKSPACE_UPGRADE_COMMANDS);
    expect(step).toMatch(/^0\.6\.0_[A-Za-z0-9]+(_[0-9]{13})?$/);
    await cl.adminScript(
      db,
      `BEGIN; SET LOCAL session_replication_role = replica; ` +
        `INSERT INTO core.upgrade_migration (name, status, attempt, executed_by_version, is_initial, workspace_id, forced) ` +
        `VALUES ('${step}', 'completed', 1, '0.6.0', true, '${randomUUID()}'::uuid, false); COMMIT;`,
    );
    expect((await cl.ledger(db)).map((r) => r.workspace_id === null)).toEqual([false]);
    const out = await B1.start(db, { env: { CREWFLOW_DEPLOYMENT_ENVIRONMENT: 'test', CREWFLOW_DEPLOYMENT_ID: randomUUID() } });
    expect([out.exitCode, out.serve]).toEqual([EXIT.behind, false]);
    // H140 (see the header): refused by the floor in the logbook check, before the replay decision.
    expect(out.lines.some((l) => l.includes(FLOOR_REFUSED_NO_ROW))).toBe(true);
    expect(out.lines.some((l) => l.includes(FRESH_INSTALL_REQUIRED))).toBe(true);
    expect(decisionLines(out.lines)).toEqual([]);
    expect(out.lines.some((l) => l.includes(`upgrade ${V}: every migration was applied by a migrations-only step`))).toBe(false);
    expect(await marker(db)).toBeNull();
    expect((await cl.ledger(db)).length).toBe(1);
  });

  it('FR-10 D6 on a production target: deploy-prepare then the declaring start binds production/<id>; a populated database stays unbound (65)', async () => {
    // A network host name: a production bind refuses loopback and single-label hosts (planBind F7).
    const HOST = 'db.fr10.example.net';
    const id = randomUUID();
    const declared = { CREWFLOW_DEPLOYMENT_ENVIRONMENT: 'production', CREWFLOW_DEPLOYMENT_ID: id };
    const db = cl.dbName('fr10');
    await cl.createDatabase(db);
    expect((await cl.deployPrepare(db)).exitCode).toBe(0);
    expect(await marker(db)).toBeNull();
    const out = await cl.startProductionDeclared(db, HOST, { ...declared });
    expect([out.outcome, out.serve]).toEqual(['ok', true]);
    expect(out.lines.some((l) => l.includes(`upgrade ${V}: every migration was applied by a migrations-only step`))).toBe(true);
    expect(out.lines.some((l) => l.includes(`upgrade check (${V}): fresh:`))).toBe(true);
    expect(out.lines.some((l) => l.includes('FR-8 proof holds): auto-binding as on any fresh install'))).toBe(true);
    expect(out.lines.some((l) => l.includes('target=production'))).toBe(true);
    expect(await marker(db)).toEqual({ environment: 'production', deployment_id: id });
    const [hosts] = await cl.admin<{ bound_hosts: string[] }>(db, 'SELECT bound_hosts FROM core.deployment_identity');
    expect(hosts?.bound_hosts).toEqual([HOST]);
    expect(instance(await cl.ledger(db))).toEqual([...steps070(), migrationsStep(V), ...ORG_STEPS].map((n) => `${n}:completed:1`));
    // Populated after deploy-prepare: refused before anything is applied or recorded; never bound.
    const populated = cl.dbName('fr10p');
    await cl.createDatabase(populated);
    expect((await cl.deployPrepare(populated)).exitCode).toBe(0);
    await cl.admin(populated, "INSERT INTO core.organisation (name, slug) VALUES ('fr10 probe', 'fr10-probe')");
    const refused = await cl.startProductionDeclared(populated, HOST, { CREWFLOW_DEPLOYMENT_ENVIRONMENT: 'production', CREWFLOW_DEPLOYMENT_ID: randomUUID() });
    expect([refused.outcome, refused.serve]).toEqual(['behind', false]);
    expect(refused.lines.some((l) => l.includes('FR-8 proof holds'))).toBe(false);
    expect(refused.lines.some((l) => l.includes(FRESH_INSTALL_REQUIRED))).toBe(true);
    expect(await marker(populated)).toBeNull();
    expect(await cl.ledger(populated)).toEqual([]);
  });

  it('FR-11 D6: afterApply failing after the bind (a replayed command fails, exit 70) leaves the marker bound, on the FR-8 path as on the EMPTY path', async () => {
    const failCutover = B1.seams.failCommandEnv('HwsCutover');
    const results: Array<{ path: string; exitCode: number | null; serve: boolean; bound: unknown }> = [];
    for (const path of ['empty', 'deploy-prepare'] as const) {
      const db = cl.dbName(path === 'empty' ? 'fr11e' : 'fr11d');
      await cl.createDatabase(db);
      if (path === 'deploy-prepare') expect((await cl.deployPrepare(db)).exitCode).toBe(0);
      const id = randomUUID();
      const out = await B1.start(db, { env: { ...failCutover, CREWFLOW_DEPLOYMENT_ENVIRONMENT: 'test', CREWFLOW_DEPLOYMENT_ID: id } });
      expect(instance(await cl.ledger(db)).some((r) => /_HwsCutover_[0-9]{13}:failed:1$/.test(r))).toBe(true);
      results.push({ path, exitCode: out.exitCode, serve: out.serve, bound: await marker(db) });
      expect(await marker(db)).toEqual({ environment: 'test', deployment_id: id });
    }
    expect(results.map((r) => [r.exitCode, r.serve])).toEqual([
      [EXIT.commandFailedServing, true],
      [EXIT.commandFailedServing, true],
    ]);
  });

  it('FR-4 refused-populated: a populated database whose whole logbook was deleted is refused (65), nothing applied or recorded', async () => {
    const db = cl.dbName('fr4');
    await cl.createDatabase(db, TPL060);
    await cl.admin(db, 'DELETE FROM core.upgrade_migration');
    const before = await cl.migrationNames(db);
    const out = await B1.start(db, {});
    expect([out.exitCode, out.serve]).toEqual([EXIT.behind, false]);
    // H140 (see the header): refused by the locked runner's floor, before the logbook check and the replay decision.
    expect(out.lines.some((l) => FLOOR_REFUSED_PENDING.test(l))).toBe(true);
    expect(out.lines.some((l) => l.includes(FRESH_INSTALL_REQUIRED))).toBe(true);
    expect(logbookCheckLines(out.lines)).toEqual([]);
    expect(decisionLines(out.lines)).toEqual([]);
    expect(await cl.migrationNames(db)).toEqual(before);
    expect(await cl.ledger(db)).toEqual([]);
    expect(await activations(db)).toBe(0);
  });

  it('FR-5 refused-prior-upgrade-rows: workspace rows but no instance row is refused (65), nothing applied or recorded', async () => {
    const db = cl.dbName('fr5');
    await cl.createDatabase(db, TPL060);
    await cl.admin(db, 'DELETE FROM core.upgrade_migration WHERE workspace_id IS NULL');
    const before = { migrations: await cl.migrationNames(db), ledger: (await cl.ledger(db)).map((r) => r.id).sort() };
    expect(before.ledger.length).toBeGreaterThan(0);
    const out = await B1.start(db, {});
    expect([out.exitCode, out.serve]).toEqual([EXIT.behind, false]);
    // H140 (see the header): refused by the locked runner's floor, before the logbook check and the replay decision.
    expect(out.lines.some((l) => FLOOR_REFUSED_PENDING.test(l))).toBe(true);
    expect(out.lines.some((l) => l.includes(FRESH_INSTALL_REQUIRED))).toBe(true);
    expect(logbookCheckLines(out.lines)).toEqual([]);
    expect(decisionLines(out.lines)).toEqual([]);
    expect({ migrations: await cl.migrationNames(db), ledger: (await cl.ledger(db)).map((r) => r.id).sort() }).toEqual(before);
  });
});
