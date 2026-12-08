/**
 * Lead ruling on #353 (2026-12-08), fresh-install cutover option (A): the FRESH-INSTALL REPLAY RULE
 * (engine/core-modules/upgrade/fresh-install-replay.ts) through B1's REAL start path (the migrate-on-start child), as a child
 * process on per-case disposable databases of the test cluster, as crewflow_owner. Every case asserts the database
 * afterwards (core.migrations, core.upgrade_migration, core.hws_cutover_activation), never only the exit code.
 *
 *   FR-1  a fresh 0.8.0 install with HWS on: one start replays 0.7.0's HwsCutover; exactly 1 hws_cutover_activation row;
 *         the 0.7.0 instance steps and 0.8.0's migrations step recorded once each.
 *   FR-2  HWS off: the replayed cutover DEFERS as on a fresh 0.7.0 install (exit 0, no sentinel, only 0.7.0's migrations
 *         step recorded); the next start with HWS on completes it (1 row).
 *   FR-3  an interrupted fresh install (the child SIGKILLed mid-chain) resumes: the next start completes the chain and the
 *         replay, with exactly 1 hws_cutover_activation row (HWS on).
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
 *         migration with no logbook row (exit 0); the API's migrate-on-start that follows (HWS on, B1's child start path) is a
 *         fresh install: fresh-replay, 0.7.0's instance steps before 0.8.0's migrations step, exactly 1 activation, exit 0.
 *         D6 (the gap #353 flagged): that start declares its deployment (test/<id>) and auto-binds the identity marker to it,
 *         exactly as a normal fresh install does; the marker was unbound after deploy-prepare.
 *   FR-9  D6 negatives: deploy-prepare's CURRENT chain, then the same declaring start, does NOT auto-bind when (a) a proof
 *         table was written (a core.organisation row: refused-populated, 65) or (b) the logbook holds a row (an earlier
 *         undeclared start recorded one; the start serves and logs "NOT auto-bound"); the marker stays unbound in both.
 *
 * Gated like ledger-upgrade.integration.spec.ts (B1's modules and an owner-login disposable cluster).
 */
import { randomBytes, randomUUID } from 'node:crypto';

import { resolveIntegrationTestDatabase } from '../../database/typeorm/core/test-database-guard';
import { codeMigrationNames } from '../../database/typeorm/scripts/migrate/owner-login/migrate-on-start';
import { b1, EXIT, LedgerRow, loginOf, migrationsStep, urls } from './ledger-contract';
import { Cluster, RELEASE_081 } from './ledger-fixtures';

jest.setTimeout(1_800_000);

const env = resolveIntegrationTestDatabase(process.env);
const RUN = b1() !== null && loginOf(env.appUrl) === 'crewflow_owner';
const describeIfB1 = RUN ? describe : describe.skip;

describeIfB1('fresh-install replay rule on real databases (lead ruling on #353, the start path)', () => {
  const B1 = b1()!;
  const cl = new Cluster(env.appUrl, env.adminUrl, randomBytes(4).toString('hex'));
  const V = B1.currentVersion;
  const TPL060 = cl.dbName('frtpl060');
  const instance = (rows: LedgerRow[]) => rows.filter((r) => r.workspace_id === null).map((r) => `${r.name}:${r.status}:${r.attempt}`);
  const activations = async (db: string) => Number((await cl.admin<{ n: number }>(db, 'SELECT count(*)::int AS n FROM core.hws_cutover_activation'))[0]!.n);
  const decisionLines = (lines: string[]) => lines.filter((l) => l.includes('upgrade fresh-install decision:'));
  const HWS_ON = { HWS_RUNTIME_ENABLED: 'true' };
  const HWS_OFF = { HWS_RUNTIME_ENABLED: 'false' };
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

  it('FR-1 a fresh 0.8.0 install with HWS on replays 0.7.0\'s cutover: exactly 1 activation row, every instance step once', async () => {
    const db = cl.dbName('fr1');
    await cl.createDatabase(db);
    const out = await B1.start(db, { env: HWS_ON });
    expect([out.exitCode, out.serve]).toEqual([EXIT.ok, true]);
    expect(decisionLines(out.lines).some((l) => l.includes('upgrade fresh-install decision: fresh-replay'))).toBe(true);
    expect(await activations(db)).toBe(1);
    expect(instance(await cl.ledger(db))).toEqual([...steps070(), migrationsStep(V)].map((n) => `${n}:completed:1`));
    // A restart records nothing new.
    const again = await B1.start(db, { env: HWS_ON });
    expect([again.exitCode, again.serve]).toEqual([EXIT.ok, true]);
    expect(instance(await cl.ledger(db))).toEqual([...steps070(), migrationsStep(V)].map((n) => `${n}:completed:1`));
  });

  it('FR-2 HWS off: the replayed cutover defers as on a fresh 0.7.0 install; the next start with HWS on completes it', async () => {
    const db = cl.dbName('fr2');
    await cl.createDatabase(db);
    const off = await B1.start(db, { env: HWS_OFF });
    expect(off.exitCode).toBe(EXIT.ok);
    expect(await activations(db)).toBe(0);
    expect(instance(await cl.ledger(db))).toEqual([`${migrationsStep('0.7.0')}:completed:1`]);
    const offAgain = await B1.start(db, { env: HWS_OFF });
    expect(offAgain.exitCode).toBe(EXIT.ok);
    expect(instance(await cl.ledger(db))).toEqual([`${migrationsStep('0.7.0')}:completed:1`]);
    const on = await B1.start(db, { env: HWS_ON });
    expect([on.exitCode, on.serve]).toEqual([EXIT.ok, true]);
    expect(await activations(db)).toBe(1);
    expect(instance(await cl.ledger(db))).toEqual([...steps070(), migrationsStep(V)].map((n) => `${n}:completed:1`));
  });

  it('FR-3 an interrupted fresh install resumes and completes with exactly 1 activation row (HWS on)', async () => {
    const db = cl.dbName('fr3');
    await cl.createDatabase(db);
    const chain = codeMigrationNames();
    const killAt = chain[Math.floor(chain.length / 2)]!;
    const killed = await B1.start(db, { env: HWS_ON, killOnMigration: killAt });
    expect(killed.killed).toBe(true);
    expect((await cl.migrationNames(db)).length).toBeLessThan(chain.length);
    expect(instance(await cl.ledger(db))).toEqual([]);
    const resumed = await B1.start(db, { env: HWS_ON });
    expect([resumed.exitCode, resumed.serve]).toEqual([EXIT.ok, true]);
    expect(decisionLines(resumed.lines).some((l) => l.includes('upgrade fresh-install decision: fresh-replay'))).toBe(true);
    expect((await cl.migrationNames(db)).length).toBe(chain.length);
    expect(await activations(db)).toBe(1);
    expect(instance(await cl.ledger(db))).toEqual([...steps070(), migrationsStep(V)].map((n) => `${n}:completed:1`));
  });

  it('FR-6 a fresh install whose first start fails at the last migration (logbook already created) still replays on the next start', async () => {
    const db = cl.dbName('fr6');
    await cl.createDatabase(db);
    const chain = codeMigrationNames();
    const last = chain[chain.length - 1]!;
    const failed = await B1.start(db, { env: { ...HWS_ON, ...B1.seams.failMigrationEnv(last) } });
    expect([failed.exitCode, failed.serve]).toEqual([EXIT.migrationFailed, false]);
    expect(instance(await cl.ledger(db))).toEqual([`${migrationsStep(V)}:failed:1`]);
    expect(await activations(db)).toBe(0);
    const next = await B1.start(db, { env: HWS_ON });
    expect([next.exitCode, next.serve]).toEqual([EXIT.ok, true]);
    expect(decisionLines(next.lines).some((l) => l.includes('upgrade fresh-install decision: fresh-replay'))).toBe(true);
    expect((await cl.migrationNames(db)).length).toBe(chain.length);
    expect(await activations(db)).toBe(1);
    expect(instance(await cl.ledger(db))).toEqual([`${migrationsStep(V)}:failed:1`, ...steps070().map((n) => `${n}:completed:1`), `${migrationsStep(V)}:completed:2`]);
    // A restart records nothing new.
    const again = await B1.start(db, { env: HWS_ON });
    expect([again.exitCode, again.serve]).toEqual([EXIT.ok, true]);
    expect(await activations(db)).toBe(1);
    expect(instance(await cl.ledger(db))).toHaveLength(steps070().length + 2);
  });

  it('FR-7 a failed fresh 0.8.0 start, then the hotfix 0.8.1 start, still replays 0.7.0 before the 0.8.0 and 0.8.1 steps', async () => {
    const db = cl.dbName('fr7');
    await cl.createDatabase(db);
    const chain = codeMigrationNames();
    const failed = await B1.start(db, { env: { ...HWS_ON, ...B1.seams.failMigrationEnv(chain[chain.length - 1]!) } });
    expect([failed.exitCode, failed.serve]).toEqual([EXIT.migrationFailed, false]);
    expect(instance(await cl.ledger(db))).toEqual([`${migrationsStep(V)}:failed:1`]);
    const hotfix = await cl.startAs(db, RELEASE_081, HWS_ON);
    expect([hotfix.outcome, hotfix.serve]).toEqual(['ok', true]);
    expect(decisionLines(hotfix.lines).some((l) => l.includes('upgrade fresh-install decision: fresh-replay'))).toBe(true);
    expect((await cl.migrationNames(db)).length).toBe(chain.length);
    expect(await activations(db)).toBe(1);
    expect(instance(await cl.ledger(db))).toEqual([
      `${migrationsStep(V)}:failed:1`,
      ...steps070().map((n) => `${n}:completed:1`),
      `${migrationsStep(V)}:completed:2`,
      `${migrationsStep('0.8.1')}:completed:1`,
    ]);
  });

  it('FR-8 deploy-prepare on an empty database, then the API start with HWS on: fresh-replay, 0.7.0 then 0.8.0, exactly 1 activation, exit 0', async () => {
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
    const out = await B1.start(db, { env: { ...HWS_ON, ...declared } });
    expect([out.exitCode, out.serve]).toEqual([EXIT.ok, true]);
    expect(out.lines.some((l) => l.includes(`upgrade ${V}: every migration was applied by a migrations-only step (state CURRENT, no logbook row, the fresh-install proof holds): a fresh install`))).toBe(true);
    expect(out.lines.some((l) => l.includes(`upgrade check (${V}): fresh:`))).toBe(true);
    expect(decisionLines(out.lines).some((l) => l.includes('upgrade fresh-install decision: fresh-replay'))).toBe(true);
    expect(await activations(db)).toBe(1);
    expect(instance(await cl.ledger(db))).toEqual([...steps070(), migrationsStep(V)].map((n) => `${n}:completed:1`));
    // D6: the first API start after deploy-prepare auto-binds the declared identity, as a normal fresh install does.
    expect(out.lines.some((l) => l.includes(NOT_AUTO_BOUND))).toBe(false);
    expect(out.lines.some((l) => l.includes('FR-8 proof holds): auto-binding as on any fresh install'))).toBe(true);
    expect(await marker(db)).toEqual({ environment: 'test', deployment_id: deploymentId });
    // A restart (and a second deploy-prepare run, nothing pending) records nothing new; the marker keeps its binding.
    expect((await cl.deployPrepare(db)).exitCode).toBe(0);
    const again = await B1.start(db, { env: { ...HWS_ON, ...declared } });
    expect([again.exitCode, again.serve]).toEqual([EXIT.ok, true]);
    expect(await activations(db)).toBe(1);
    expect(instance(await cl.ledger(db))).toEqual([...steps070(), migrationsStep(V)].map((n) => `${n}:completed:1`));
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
    const a = await B1.start(populated, { env: { ...HWS_ON, ...declared } });
    expect([a.exitCode, a.serve]).toEqual([EXIT.behind, false]);
    expect(decisionLines(a.lines).some((l) => l.includes('upgrade fresh-install decision: refused-populated'))).toBe(true);
    expect(a.lines.some((l) => l.includes('FR-8 proof holds'))).toBe(false);
    expect(await marker(populated)).toBeNull();
    expect(await cl.ledger(populated)).toEqual([]);
    // (b) a logbook row: the HWS-off variant of FR-8 leaves 0.7.0's migrations step recorded; deleting nothing else, the
    // next declaring start is the CURRENT chain WITH a logbook row (decision continue): never the FR-8 path, never bound.
    const withRow = cl.dbName('fr9b');
    await cl.createDatabase(withRow);
    expect((await cl.deployPrepare(withRow)).exitCode).toBe(0);
    const off = await B1.start(withRow, { env: HWS_OFF });
    expect(off.exitCode).toBe(EXIT.ok);
    expect(instance(await cl.ledger(withRow))).toEqual([`${migrationsStep('0.7.0')}:completed:1`]);
    expect(await marker(withRow)).toBeNull();
    const b = await B1.start(withRow, { env: { ...HWS_OFF, ...declared } });
    expect(b.exitCode).toBe(EXIT.ok);
    expect(b.lines.some((l) => l.includes(`upgrade ${V}: every migration was applied by a migrations-only step`))).toBe(false);
    expect(b.lines.some((l) => l.includes(NOT_AUTO_BOUND))).toBe(true);
    expect(await marker(withRow)).toBeNull();
  });

  it('FR-4 refused-populated: a populated database whose whole logbook was deleted is refused (65), nothing applied or recorded', async () => {
    const db = cl.dbName('fr4');
    await cl.createDatabase(db, TPL060);
    await cl.admin(db, 'DELETE FROM core.upgrade_migration');
    const before = await cl.migrationNames(db);
    const out = await B1.start(db, { env: HWS_ON });
    expect([out.exitCode, out.serve]).toEqual([EXIT.behind, false]);
    expect(decisionLines(out.lines).some((l) => l.includes('upgrade fresh-install decision: refused-populated'))).toBe(true);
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
    const out = await B1.start(db, { env: HWS_ON });
    expect([out.exitCode, out.serve]).toEqual([EXIT.behind, false]);
    expect(decisionLines(out.lines).some((l) => l.includes('upgrade fresh-install decision: refused-prior-upgrade-rows'))).toBe(true);
    expect({ migrations: await cl.migrationNames(db), ledger: (await cl.ledger(db)).map((r) => r.id).sort() }).toEqual(before);
  });
});
