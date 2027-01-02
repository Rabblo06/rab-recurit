'use strict';
/**
 * DEPLOY-ORDER REAL-CONTAINER TESTS: "deploy exactly like Twenty" (owner decisions 2026-11-11; H250 2027-01-02 05:55, the
 * Twenty Helm way). One command updates the API and the Worker together from ONE image variable (CREWFLOW_IMAGE_TAG = a
 * sha256 digest). H250: the ONE start-up job db-setup (the only service with the admin URL) sets up crewflow_owner with the
 * password derived from APP_SECRET, migrates, removes CREATEROLE, hands the credential-free address over and exits 0; only
 * then the API starts (it never migrates) and becomes healthy; the Worker starts after it. C5 STOP-THEN-START: when db-setup
 * is recreated (a new image) compose stops the old Worker and API FIRST (depends_on restart: true), so no old process runs
 * while it migrates, and an old Worker never runs beside a new API.
 *
 * The production file UNCHANGED (docker-compose.image.yml, with its bundled `db` service) plus the test-only overlays
 * deploy-order-tests/docker-compose.deploy-order.yml (infrastructure) and docker-compose.deploy-order-owner.yml (the db's
 * first start runs the shipped 01-crewflow-owner.sql: the hand-made crewflow_owner of an R254/R256 deployment, which NEW's
 * db-setup resets to the derived password, H42), deployed with THE documented command, exactly:
 *
 *   docker compose pull && docker compose up -d
 *
 * (project, files and env file through COMPOSE_PROJECT_NAME / COMPOSE_FILE / COMPOSE_ENV_FILES). Images come from a LOCAL
 * registry (never Docker Hub) so each has a real registry digest:
 *
 *   DOT_REPOSITORY=127.0.0.1:5055/adolphus DOT_PREV_DIGEST=sha256:<previous release> DOT_NEW_DIGEST=sha256:<new release> \
 *   DOT_PG_IMAGE=postgres@sha256:<DEBIAN postgres 16, 17 or 18> DOT_REDIS_IMAGE=redis@sha256:<7> \
 *   [DOT_PREV_PRE_DB_SETUP=1 | DOT_PREV_PRE_DB_SETUP=0 DOT_PREV_COMPOSE_REF=<git ref>] \
 *     node packages/rab-docker/deploy-order-tests/run-deploy-order-tests.cjs <16|17|18> <out-dir> [--keep] [--only=T1,...]
 *
 * The previous digest is deployed in one of two ways:
 *   DOT_PREV_PRE_DB_SETUP=1 (default): it predates DB-SETUP (R254 / R256: no worker-start.sh): THIS release's files plus
 *     docker-compose.deploy-order-prev.yml (that release's own start-up) and the generated legacy-app overlay, with the
 *     legacy compose.env shape (the crewflow_owner URL with the password that logs in now).
 *   DOT_PREV_PRE_DB_SETUP=0 + DOT_PREV_COMPOSE_REF: a DB-SETUP-era image older than H250 (the H203 deploy image): the
 *     PREVIOUS RELEASE'S OWN FILES at that git ref (db-setup + db-harden, PG_DATABASE_APP_PASSWORD, APP_SECRET in
 *     runtime.env). T3 is then the operator's rollback across H250: refused without CREWFLOW_ROTATE_APP_PASSWORD, =1 for
 *     ONE deploy, then removed.
 *
 * Cases (T1-T3 share one project dot-pg<major>; T4 and T5 run their own):
 *   T1 fresh deploy of the previous digest: rab-api healthy BEFORE rab-worker starts (docker events + inspect);
 *   T2 deploy of the new digest: both recreated on the same new digest; STOP-THEN-START (the old Worker and API died before
 *      db-setup started, db-setup exited 0 before the new API started, nothing started while it ran, the new API healthy
 *      before the new Worker started); db-setup reset the hand-made password to the derived one (H42), migrated, wrote the
 *      hand-over; the owner-login shape; the admin URL never reached rab-api / rab-worker; the new API registered the
 *      schedulers, the new Worker consumes them and runs the new image's code for a scheduled job;
 *   T3 rollback to the previous digest: both go back together (same event order); the old API warns that the schema is
 *      AHEAD and serves;
 *   T4 an API that fails to start (its Redis login is wrong: the entity-cache epoch bump refuses, exit 68): db-setup
 *      completed, the Worker never starts and compose reports the dependency failure;
 *   T5 db-setup fails (database.env names another database): neither the API nor the Worker is ever started.
 *
 * At most six of this run's containers at once (db, rab-redis, rab-api, rab-worker, db-setup + the registry the operator
 * started). Redis data is a tmpfs; the db's data and CA are the project's own named volumes. Cleanup removes only this run's
 * projects (`down --volumes` by project name; never a prune, never another project). Secrets are generated per run under
 * <out-dir>/secrets-<project> (outside the repository), reach the containers only through env files, and every captured
 * output is redacted before it is written. Results: <out-dir>/RESULTS.json and SUMMARY.md; raw evidence under
 * <out-dir>/evidence.
 */
const fs = require('node:fs');
const path = require('node:path');

const L = require('./upgrade-lib.cjs');

const argv = process.argv.slice(2);
const MAJOR = argv[0];
const OUT = argv[1] ? path.resolve(process.platform === 'win32' ? argv[1].replace(/^\/([a-z])\//i, '$1:/') : argv[1]) : '';
const KEEP = argv.includes('--keep');
const ONLY = (argv.find((a) => a.startsWith('--only=')) ?? '').slice(7).split(',').filter(Boolean);
function fail(msg) {
  console.error(msg);
  process.exit(2);
}
if (!['16', '17', '18'].includes(MAJOR) || !OUT) fail('usage: run-deploy-order-tests.cjs <16|17|18> <out-dir> [--keep] [--only=T1,T2,T3,T4,T5]');
const DIGEST = /^sha256:[0-9a-f]{64}$/;
const REF = /^[a-z0-9./_:-]+@sha256:[0-9a-f]{64}$/;
for (const k of ['DOT_PREV_DIGEST', 'DOT_NEW_DIGEST']) if (!DIGEST.test(process.env[k] ?? '')) fail(`${k} must be sha256:<64 hex>`);
for (const k of ['DOT_PG_IMAGE', 'DOT_REDIS_IMAGE']) if (!REF.test(process.env[k] ?? '')) fail(`${k} must be <repository>@sha256:<64 hex>`);
if (!/^127\.0\.0\.1:\d+\/[a-z0-9._/-]+$/.test(process.env.DOT_REPOSITORY ?? '')) fail('DOT_REPOSITORY must be a LOCAL registry repository (127.0.0.1:<port>/<name>)');
if (process.env.DOT_PREV_DIGEST === process.env.DOT_NEW_DIGEST) fail('DOT_PREV_DIGEST and DOT_NEW_DIGEST must differ');
const PREV_PRE_DB_SETUP = (process.env.DOT_PREV_PRE_DB_SETUP ?? '1') !== '0';
const PREV_COMPOSE_REF = process.env.DOT_PREV_COMPOSE_REF || null;
// H250: a DB-SETUP-era previous image cannot run under THIS release's files (its rab-api needs the crewflow_owner URL, which
// the H250 files pin ""): it needs its own release's files.
if (!PREV_PRE_DB_SETUP && !PREV_COMPOSE_REF) fail('DOT_PREV_PRE_DB_SETUP=0 needs DOT_PREV_COMPOSE_REF (the git ref of the previous release files): an image older than H250 cannot run under the H250 files');
if (PREV_COMPOSE_REF && !/^[0-9a-f]{7,40}$|^[A-Za-z0-9][A-Za-z0-9._/-]{0,99}$/.test(PREV_COMPOSE_REF)) fail('DOT_PREV_COMPOSE_REF must be a commit id or a plain ref name');
const REPO_ROOT = path.resolve(__dirname, '..', '..', '..');
const rel = path.relative(REPO_ROOT.toLowerCase(), OUT.toLowerCase());
if (rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel))) fail('the output directory must be OUTSIDE the repository (it holds per-run secrets)');

const REPO = process.env.DOT_REPOSITORY;
const PREV = process.env.DOT_PREV_DIGEST;
const NEW = process.env.DOT_NEW_DIGEST;
/** Project-name prefix (default dot: projects dot-pg<major>, dot-pg<major>-t4, -t5), so two runs or agents never share one. */
const PREFIX = process.env.DOT_PROJECT_PREFIX || 'dot';
if (!/^[a-z][a-z0-9-]{0,15}$/.test(PREFIX)) fail('DOT_PROJECT_PREFIX must match ^[a-z][a-z0-9-]{0,15}$');
const REGISTRY_CONTAINER = process.env.DOT_REGISTRY_CONTAINER || 'deploy-order-registry';
// db, rab-redis, rab-api, rab-worker, the one-shot db-setup (it runs while the stack it serves is stopped, C5) + registry.
const MAX_CONTAINERS = 6;

fs.mkdirSync(path.join(OUT, 'evidence'), { recursive: true });
const secrets = L.secrets;
const results = [];
const logLines = [];
let peak = { count: 0, at: '', names: [] };
const { iso, nowS, stopThenStart, checkAll, runningApps } = L;
const redact = (text) => L.redact(text);

function note(line) {
  const l = redact(line);
  logLines.push(l);
  console.log(`[${PREFIX}-pg${MAJOR}] ${l}`);
}
function evidence(name, text) {
  fs.writeFileSync(path.join(OUT, 'evidence', name), redact(text));
}

/** Every BullMQ job scheduler id: the `<prefix>:<queue>:repeat` sorted sets and their members. */
function schedulers(p) {
  const keys = new Set();
  let cursor = '0';
  do {
    const r = p.redis(['SCAN', cursor, 'MATCH', '*:repeat', 'COUNT', '1000']);
    if (r.code !== 0) throw new Error(`redis SCAN failed: ${redact(r.out)}`);
    const lines = r.stdout.trim().split('\n');
    cursor = lines[0].trim();
    for (const k of lines.slice(1)) if (k.trim()) keys.add(k.trim());
  } while (cursor !== '0');
  const out = [];
  for (const key of [...keys].sort()) {
    if (p.redis(['TYPE', key]).stdout.trim() !== 'zset') continue;
    for (const m of p.redis(['ZRANGE', key, '0', '-1']).stdout.trim().split('\n').filter(Boolean)) out.push(`${key}|${m.trim()}`);
  }
  return out.sort();
}

/** Peak number of THIS run's running containers (its projects + the local registry), sampled every 2 s. */
function startPeakSampler(projects) {
  const names = projects.map((p) => p.name);
  const timer = setInterval(() => {
    const r = L.run('docker', ['ps', '--format', '{{.Names}}|{{.Label "com.docker.compose.project"}}'], { timeout: 20_000 });
    const mine = r.stdout
      .split('\n')
      .filter(Boolean)
      .filter((l) => {
        const [n, proj] = l.split('|');
        return n === REGISTRY_CONTAINER || names.includes(proj);
      })
      .map((l) => l.split('|')[0]);
    if (mine.length > peak.count) peak = { count: mine.length, at: new Date().toISOString(), names: mine };
  }, 2000);
  timer.unref();
  return () => clearInterval(timer);
}

// ------------------------------------------------------------------------------------------------------- compose.env
let prevFiles = null; // materialiseReleaseFiles(PREV_COMPOSE_REF), when the previous release deploys with its own files
/**
 * Points `project` at `digest`. NEW: this release's files and secrets templates, the H250 compose.env (APP_SECRET + the
 * bundled superuser as db-setup's admin URL; no crewflow_owner password). PREV: the legacy shape; pre-DB-SETUP under this
 * release's files + the prev and legacy-app overlays (the crewflow_owner URL with the password that logs in now), or the
 * previous release's own files (PG_DATABASE_APP_PASSWORD = `appPassword`, default the hand-made one; `extra` e.g. the
 * one-deploy CREWFLOW_ROTATE_APP_PASSWORD=1).
 */
function writeComposeEnv(project, digest, { appPassword, extra = {}, secretsOpts = {} } = {}) {
  const common = { repository: REPO, digest, pgImage: process.env.DOT_PG_IMAGE, redisImage: process.env.DOT_REDIS_IMAGE, extra };
  if (digest !== PREV) {
    project.setBase(null);
    project.setPrev(false);
    L.writeSecrets(project.secretsDir, secretsOpts);
    L.writeComposeEnv(project, common);
  } else if (PREV_PRE_DB_SETUP) {
    project.setBase(null);
    project.setPrev(true);
    L.writeSecrets(project.secretsDir, secretsOpts);
    L.writeComposeEnv(project, { ...common, legacy: true, databaseUrl: L.ownerUrl(project.ownerPasswordNow()) });
  } else {
    prevFiles = prevFiles ?? L.materialiseReleaseFiles(PREV_COMPOSE_REF, OUT);
    project.setPrev(false);
    project.setBase(prevFiles.compose);
    L.writeSecrets(project.secretsDir, { ...secretsOpts, templateDir: prevFiles.envDir });
    L.writeComposeEnv(project, { ...common, legacy: true, appPassword: appPassword ?? secrets.owner });
  }
}

// ------------------------------------------------------------------------------------------------------------- cases
async function step(id, title, fn, project) {
  if (ONLY.length && !ONLY.includes(id)) return;
  const r = { id, title, status: 'NOT RUN', checks: [], notes: [] };
  results.push(r);
  note(`=== ${id} ${title}`);
  const check = (ok, what) => {
    r.checks.push({ ok: Boolean(ok), what: redact(what) });
    note(`  ${ok ? 'ok  ' : 'FAIL'} ${what}`);
    return Boolean(ok);
  };
  try {
    await fn(check, (n) => {
      r.notes.push(redact(n));
      note(`  note: ${n}`);
    });
    r.status = r.checks.length && r.checks.every((c) => c.ok) ? 'PASS' : 'FAIL';
  } catch (e) {
    r.status = 'FAIL';
    r.checks.push({ ok: false, what: `threw: ${redact(e && e.message ? e.message : String(e))}` });
    note(`  FAIL threw: ${e && e.message ? e.message : e}`);
  }
  if (project && r.status === 'FAIL') for (const svc of ['db-setup', 'rab-api', 'rab-worker']) evidence(`${id}-failure-${svc}.log`, L.run('docker', ['logs', '--tail', '400', project.container(svc)]).out);
  note(`=== ${id} ${r.status}`);
  fs.writeFileSync(path.join(OUT, 'RESULTS.json'), JSON.stringify({ major: MAJOR, prev: PREV, next: NEW, prevComposeRef: PREV_COMPOSE_REF, peak, results }, null, 2));
}

const fmtEvents = L.fmtEvents;
const imageRef = (digest) => `${REPO}@${digest}`;

/** The image reference each app container was created from, and its id. */
function appState(p) {
  const out = {};
  for (const s of ['rab-api', 'rab-worker']) out[s] = { id: p.inspect(s, '{{.Id}}').slice(0, 12), image: p.inspect(s, '{{.Config.Image}}'), started: p.inspect(s, '{{.State.StartedAt}}'), health: p.health(s) };
  return out;
}

/** Ordering proof for a REDEPLOY: the old Worker died before the new API started, and the new Worker started after the new API was healthy. */
function redeployOrder(check, evs, before, after) {
  const find = (action, id) => evs.find((e) => e.action === action && e.id === id);
  const oldWorkerDie = find('die', before['rab-worker'].id);
  const oldApiDie = find('die', before['rab-api'].id);
  const newApiStart = find('start', after['rab-api'].id);
  const newApiHealthy = evs.find((e) => e.action.startsWith('health_status: healthy') && e.id === after['rab-api'].id);
  const newWorkerStart = find('start', after['rab-worker'].id);
  check(Boolean(oldWorkerDie && oldApiDie && newApiStart && newApiHealthy && newWorkerStart), 'events: old Worker die, old API die, new API start, new API healthy, new Worker start all recorded');
  if (!(oldWorkerDie && newApiStart && newApiHealthy && newWorkerStart)) return {};
  check(oldWorkerDie.t < newApiStart.t, `the OLD Worker died (${iso(oldWorkerDie.t)}) BEFORE the NEW API started (${iso(newApiStart.t)}): no old Worker beside the new API`);
  check(newApiHealthy.t < newWorkerStart.t, `the NEW API was healthy (${iso(newApiHealthy.t)}) BEFORE the NEW Worker started (${iso(newWorkerStart.t)})`);
  return { oldWorkerDie: iso(oldWorkerDie.t), oldApiDie: oldApiDie ? iso(oldApiDie.t) : null, newApiStart: iso(newApiStart.t), newApiHealthy: iso(newApiHealthy.t), newWorkerStart: iso(newWorkerStart.t) };
}

async function main() {
  L.newSecrets();
  const main = new L.Project(`${PREFIX}-pg${MAJOR}`, OUT);
  const t4 = new L.Project(`${PREFIX}-pg${MAJOR}-t4`, OUT, { shortHealth: true });
  const t5 = new L.Project(`${PREFIX}-pg${MAJOR}-t5`, OUT);
  const stopSampler = startPeakSampler([main, t4, t5]);
  note(`projects ${main.name}, ${t4.name}, ${t5.name}; PostgreSQL ${process.env.DOT_PG_IMAGE}; previous ${imageRef(PREV)} (${PREV_PRE_DB_SETUP ? 'pre-DB-SETUP: this release files + prev overlay' : `its own release files at ${PREV_COMPOSE_REF}`}); new ${imageRef(NEW)}`);
  const state = {};

  // ------------------------------------------------------------------------------------------------------------ T1
  await step('T1', 'fresh deploy (previous digest) with the one command: rab-api healthy BEFORE rab-worker starts', async (check, n) => {
    writeComposeEnv(main, PREV);
    const since = L.watchEvents(main.name); // live stream: the daemon's replay buffer overflows on a busy host
    const d = main.deploy();
    evidence('T1-deploy.log', d.out);
    check(d.code === 0, `\`docker compose pull && docker compose up -d\` exit ${d.code} after ${Math.round(d.ms / 1000)} s`);
    await main.waitHealthy('rab-api', 300_000);
    await main.waitHealthy('rab-worker', 300_000);
    const evs = main.events(since, nowS() + 1);
    evidence('T1-events.txt', fmtEvents(evs));
    const after = appState(main);
    state.t1 = after;
    const apiHealthy = evs.find((e) => e.action.startsWith('health_status: healthy') && e.service === 'rab-api');
    const workerStart = evs.find((e) => e.action === 'start' && e.service === 'rab-worker');
    const workerCreate = evs.find((e) => e.action === 'create' && e.service === 'rab-worker');
    check(Boolean(apiHealthy && workerStart), 'events: rab-api healthy and rab-worker start recorded');
    if (apiHealthy && workerStart) {
      check(apiHealthy.t < workerStart.t, `rab-api healthy ${iso(apiHealthy.t)} BEFORE rab-worker started ${iso(workerStart.t)} (+${Number((workerStart.t - apiHealthy.t) / 1_000_000n)} ms)`);
      n(`rab-worker container was created at ${workerCreate ? iso(workerCreate.t) : '?'} but only STARTED after the API was healthy`);
    }
    const apiStartedAt = new Date(after['rab-api'].started).getTime();
    const workerStartedAt = new Date(after['rab-worker'].started).getTime();
    check(workerStartedAt > apiStartedAt, `inspect: rab-api StartedAt ${after['rab-api'].started} < rab-worker StartedAt ${after['rab-worker'].started}`);
    for (const s of ['rab-api', 'rab-worker']) check(after[s].image === imageRef(PREV), `${s} runs ${after[s].image}`);
    const pg = main.psql('SHOW server_version_num');
    check(pg.startsWith(MAJOR), `PostgreSQL major ${MAJOR} (server_version_num ${pg})`);
    const hz = main.readyz();
    check(hz.code === 0 && /"upgradeFailed":\s*false/.test(hz.body), `/readyz answers with upgradeFailed:false (${hz.body.slice(0, 160)})`);
    state.prevLedger = main.psql('SELECT count(*) FROM core.migrations');
    n(`ledger after the fresh install: ${state.prevLedger} migrations`);
    const scheds = schedulers(main);
    state.prevSchedulers = scheds;
    evidence('T1-schedulers.txt', scheds.join('\n'));
    check(scheds.length > 0, `the API registered ${scheds.length} BullMQ job schedulers`);
    const wl = main.logs('rab-worker');
    evidence('T1-worker.log', wl);
    evidence('T1-api.log', main.logs('rab-api'));
    check(/consume only, DISABLE_CRON_JOBS_REGISTRATION=true\): all \d+ enabled Crewflow schedulers present/.test(wl), 'the Worker found every scheduler present (consume only, registers none)');
    check(main.ownerLoginWorks(secrets.owner), 'the previous release runs on the hand-made crewflow_owner password');
  }, main);

  // ------------------------------------------------------------------------------------------------------------ T2
  await step('T2', 'deploy the NEW digest with the same command: db-setup first (stop-then-start), both recreated on the same new digest; the old Worker stops before the new API starts; the new Worker runs the new code', async (check, n) => {
    const before = appState(main);
    writeComposeEnv(main, NEW);
    const ce = fs.readFileSync(main.envFile, 'utf8');
    check(/^APP_SECRET=/m.test(ce) && !/^PG_DATABASE_APP_PASSWORD=/m.test(ce) && !/^PG_ADMIN_URL=/m.test(ce), "H250 compose.env: APP_SECRET + the bundled db's PG_DATABASE_PASSWORD only (no PG_DATABASE_APP_PASSWORD, no PG_ADMIN_URL)");
    const since = L.watchEvents(main.name); // live stream: the daemon's replay buffer overflows on a busy host
    const was = runningApps(main);
    const d = main.deploy();
    evidence('T2-deploy.log', d.out);
    check(d.code === 0, `\`docker compose pull && docker compose up -d\` exit ${d.code} after ${Math.round(d.ms / 1000)} s`);
    await main.waitHealthy('rab-api', 300_000);
    await main.waitHealthy('rab-worker', 300_000);
    const evs = main.events(since, nowS() + 1);
    evidence('T2-events.txt', fmtEvents(evs));
    const after = appState(main);
    state.t2 = after;
    for (const s of ['rab-api', 'rab-worker']) {
      check(after[s].id !== before[s].id, `${s} recreated (${before[s].id} -> ${after[s].id})`);
      check(after[s].image === imageRef(NEW), `${s} runs the NEW digest ${after[s].image}`);
    }
    state.t2order = redeployOrder(check, evs, before, after);
    checkAll(check, stopThenStart(evs, { wasRunning: was }));
    // H250: db-setup (the admin URL: the bundled superuser) reset the hand-made password to the derived one (H42), migrated
    // AS crewflow_owner, removed CREATEROLE, wrote the hand-over and exited 0. Before H250 it used the crewflow_owner URL and
    // changed nothing, so the same compose.env served a rollback; that is no longer true (T3 says what a rollback needs).
    const sl = main.logs('db-setup');
    evidence('T2-db-setup.log', sl);
    check(main.inspect('db-setup', '{{.State.ExitCode}}') === '0' && /db-setup: done \(crewflow_owner ready, no CREATEROLE, schema current/.test(sl), 'db-setup ran with the admin URL and exited 0 (done)');
    check(/AUDIT crewflow_owner password reset \(owner decision H42\)/.test(sl), 'H42: db-setup reset the hand-made crewflow_owner password to the one derived from APP_SECRET (one AUDIT line)');
    const derived = L.derivedOwnerPassword(main.appSecret);
    check(main.ownerLoginWorks(derived) && !main.ownerLoginWorks(secrets.owner), 'the derived password logs in; the hand-made one no longer does');
    const vols = L.run('docker', ['volume', 'ls', '--format', '{{.Name}}', '--filter', `label=com.docker.compose.project=${main.name}`], { timeout: 60_000 }).stdout;
    check(/crewflow-db-target/.test(vols), `the hand-over volume crewflow-db-target exists (${vols.split('\n').filter(Boolean).join(', ')})`);
    checkAll(check, L.adminUrlIsolation(main));
    const shape = main.ownerShape();
    check(shape === 'f|f|f|f|t', `owner-login shape: crewflow_owner NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE LOGIN (${shape})`);
    const ledger = main.psql('SELECT count(*) FROM core.migrations');
    n(`ledger: ${state.prevLedger} -> ${ledger} migrations (db-setup migrated)`);
    // A pre-DB-SETUP previous image (R254 / R256) is always behind NEW; a pre-H250 DB-SETUP-era one may have the same set.
    if (PREV_PRE_DB_SETUP) check(Number(ledger) > Number(state.prevLedger), "db-setup applied the new release's migrations");
    else check(Number(ledger) >= Number(state.prevLedger) && /TWENTY_MIGRATE_RESULT /.test(sl), `db-setup ran the migrate step (ledger ${state.prevLedger} -> ${ledger})`);
    const al = main.logs('rab-api');
    check(/DISABLE_DB_MIGRATIONS=true - this process never migrates/.test(al) && /\[cache-epoch\] entity-cache epoch bumped before serving/.test(al), 'the new API did not migrate, and bumped the entity-cache epoch before serving');
    const scheds = schedulers(main);
    evidence('T2-schedulers.txt', scheds.join('\n'));
    check(scheds.length >= state.prevSchedulers.length, `schedulers after the new API: ${scheds.length} (before ${state.prevSchedulers.length})`);
    // The new Worker runs the new code for a SCHEDULED job: queue one email row (as the superuser, the way an API write
    // would leave it), then the email dispatch sweep (scheduler) claims it on the NEW Worker, whose result line carries
    // generationsExhausted= (only releases since PR #89 print that field).
    const outbox = queueProbeEmail(main);
    n(`queued probe email_outbox row ${outbox}`);
    const ms = await L.waitFor('the new Worker to claim the probe email', () => /email dispatch: claimed=\d+ .*generationsExhausted=\d+/.test(main.logs('rab-worker')), 420_000, 5000);
    const wl = main.logs('rab-worker');
    evidence('T2-worker.log', wl);
    evidence('T2-api.log', al);
    const line = (wl.match(/.*email dispatch: claimed=\d+ .*generationsExhausted=\d+.*/) || [''])[0];
    check(Boolean(line), `the NEW Worker ran the scheduled email dispatch with the new code after ${Math.round(ms / 1000)} s: ${line.trim().slice(0, 220)}`);
    check(/consume only, DISABLE_CRON_JOBS_REGISTRATION=true\): all \d+ enabled Crewflow schedulers present/.test(wl), 'the new Worker found every scheduler present');
    const row = main.psql(`SELECT status || '|' || dispatch_generation FROM core.email_outbox WHERE id = '${outbox}'`);
    n(`probe row now: status|generation = ${row}`);
    check(!row.startsWith('PENDING|'), `the probe row left PENDING: claimed by the new Worker (${row})`);
  }, main);

  // ------------------------------------------------------------------------------------------------------------ T3
  await step('T3', 'rollback to the previous digest: both go back together; the old API warns the schema is AHEAD and serves' + (PREV_PRE_DB_SETUP ? '' : ' (previous release files: CREWFLOW_ROTATE_APP_PASSWORD=1 for one deploy)'), async (check, n) => {
    const before = appState(main);
    const derived = L.derivedOwnerPassword(main.appSecret);
    let d;
    let since;
    if (PREV_PRE_DB_SETUP) {
      // This release's files + the previous start-up: that image reads the crewflow_owner URL, built with the password that
      // logs in now (the derived one NEW's db-setup set).
      writeComposeEnv(main, PREV);
      check(main.appPassword === derived, "the rollback's crewflow_owner URL carries the derived password (the one that logs in now)");
      since = L.watchEvents(main.name);
      d = main.deploy();
      evidence('T3-deploy.log', d.out);
    } else {
      // The operator's rollback across H250: the previous release files and compose.env shape (PG_DATABASE_APP_PASSWORD:
      // the value the operator had before, here the hand-made one). Without the flag the old db-setup refuses.
      writeComposeEnv(main, PREV, { appPassword: secrets.owner });
      since = L.watchEvents(main.name); // from the refused deploy on: it may already stop the NEW containers (C5)
      const r0 = main.deploy(900_000);
      evidence('T3-noflag-deploy.log', r0.out);
      check(r0.code !== 0 && main.dbSetupExit().code === 64, `without CREWFLOW_ROTATE_APP_PASSWORD the previous release's deploy is REFUSED (exit ${r0.code}, db-setup ${main.dbSetupExit().code})`);
      check(main.ownerLoginWorks(derived), 'the refused deploy changed nothing: the derived password still logs in');
      writeComposeEnv(main, PREV, { appPassword: secrets.owner, extra: { CREWFLOW_ROTATE_APP_PASSWORD: '1' } });
      d = main.deploy();
      evidence('T3-deploy.log', d.out);
      check(/crewflow_owner's password is now the one inside PG_DATABASE_URL/.test(main.logs('db-setup')), 'CREWFLOW_ROTATE_APP_PASSWORD=1: the old db-setup set crewflow_owner to the compose.env value');
    }
    check(d.code === 0, `\`docker compose pull && docker compose up -d\` exit ${d.code} after ${Math.round(d.ms / 1000)} s`);
    await main.waitHealthy('rab-api', 300_000);
    await main.waitHealthy('rab-worker', 300_000);
    const evs = main.events(since, nowS() + 1);
    evidence('T3-events.txt', fmtEvents(evs));
    const after = appState(main);
    state.t3 = after;
    for (const s of ['rab-api', 'rab-worker']) {
      check(after[s].id !== before[s].id, `${s} recreated (${before[s].id} -> ${after[s].id})`);
      check(after[s].image === imageRef(PREV), `${s} back on the PREVIOUS digest ${after[s].image}`);
    }
    state.t3order = redeployOrder(check, evs, before, after);
    const al = main.logs('rab-api');
    evidence('T3-api.log', al);
    evidence('T3-worker.log', main.logs('rab-worker'));
    const ahead = (al.match(/.*\bAHEAD\b.*/i) || al.match(/.*schema.*ahead.*/i) || [''])[0];
    if (PREV_PRE_DB_SETUP || state.prevLedger !== main.psql('SELECT count(*) FROM core.migrations')) check(Boolean(ahead), `the old API warned that the schema is ahead: ${ahead.trim().slice(0, 240)}`);
    else n('the previous release has the same migration set as NEW: nothing is AHEAD');
    const hz = main.readyz();
    check(hz.code === 0, `the old API serves: /readyz ${hz.body.slice(0, 160)}`);
    if (!PREV_PRE_DB_SETUP) {
      writeComposeEnv(main, PREV, { appPassword: secrets.owner });
      const r2 = main.deploy();
      evidence('T3-flag-removed-deploy.log', r2.out);
      check(r2.code === 0, `CREWFLOW_ROTATE_APP_PASSWORD removed: the next deploy of the previous release succeeds (exit ${r2.code})`);
    }
  }, main);

  if (!KEEP) {
    const r = main.down();
    note(`cleanup ${main.name}: compose down exit ${r.code}`);
  }

  // ------------------------------------------------------------------------------------------------------------ T4
  await step('T4', 'an API that fails to start (its Redis login is wrong: the epoch bump refuses): db-setup completed, the Worker never starts and compose reports the dependency failure', async (check, n) => {
    if (KEEP && !ONLY.includes('T4')) {
      n('skipped: --keep leaves the T1-T3 stack running and T4 would exceed the container cap');
      check(false, 'T4 not run because of --keep');
      return;
    }
    writeComposeEnv(t4, NEW);
    // runtime.env only (rab-api / rab-worker): the Redis ACL keeps the real password, so the API's login is refused.
    const rt = path.join(t4.secretsDir, 'runtime.env');
    fs.writeFileSync(rt, fs.readFileSync(rt, 'utf8').split(secrets.redis).join(L.rememberSecret(L.hex(24))));
    n("the T4 runtime.env carries a WRONG Redis password (rab-api's entity-cache epoch bump then refuses, exit 68); the T4 overlay shortens the API health window only");
    const since = L.watchEvents(t4.name); // live stream: the daemon's replay buffer overflows on a busy host
    const d = t4.deploy(900_000);
    evidence('T4-deploy.log', d.out);
    check(d.code !== 0, `\`docker compose pull && docker compose up -d\` FAILED as it must (exit ${d.code}) after ${Math.round(d.ms / 1000)} s`);
    const msg = (d.out.match(/.*dependency failed to start.*|.*is unhealthy.*|.*exited \(\d+\).*/i) || [''])[0];
    check(Boolean(msg), `compose reported the dependency failure: ${msg.trim().slice(0, 200)}`);
    await L.sleep(15_000);
    check(t4.dbSetupExit().code === 0, `db-setup completed (exit ${t4.dbSetupExit().code}): the failure is the API's own`);
    const workerStarted = t4.inspect('rab-worker', '{{.State.StartedAt}}');
    const workerStatus = t4.inspect('rab-worker', '{{.State.Status}}');
    check(!workerStarted || workerStarted.startsWith('0001-01-01'), `rab-worker NEVER started (State.StartedAt=${workerStarted || '(no container)'}, status=${workerStatus || 'none'})`);
    const evs = t4.events(since, nowS() + 1);
    evidence('T4-events.txt', fmtEvents(evs));
    check(!evs.some((e) => e.service === 'rab-worker' && e.action === 'start'), 'no rab-worker start event');
    check(!evs.some((e) => e.service === 'rab-api' && e.action.startsWith('health_status: healthy')), 'rab-api never became healthy');
    n(`rab-api: ${t4.health('rab-api')}`);
    const al = L.run('docker', ['logs', '--tail', '200', t4.container('rab-api')]).out;
    evidence('T4-api.log', al);
    check(/\[cache-epoch\]/.test(al) && /entity-cache epoch could not be bumped/.test(al), 'the API refused to serve: the entity-cache epoch could not be bumped (fail closed, 68)');
  }, t4);
  if (!KEEP) {
    const r = t4.down();
    note(`cleanup ${t4.name}: compose down exit ${r.code}`);
  }

  // ------------------------------------------------------------------------------------------------------------ T5
  await step('T5', 'db-setup fails (database.env names another database): neither the API nor the Worker is ever started', async (check, n) => {
    if (KEEP && !ONLY.includes('T5')) {
      n('skipped: --keep leaves the T1-T3 stack running and T5 would exceed the container cap');
      check(false, 'T5 not run because of --keep');
      return;
    }
    writeComposeEnv(t5, NEW, { secretsOpts: { expectedDatabase: 'crewflow_wrong_on_purpose' } });
    n('the T5 database.env names PG_EXPECTED_DATABASE_NAME=crewflow_wrong_on_purpose (db-setup reads database.env and refuses)');
    const since = L.watchEvents(t5.name);
    const d = t5.deploy(900_000);
    evidence('T5-deploy.log', d.out);
    check(d.code !== 0, `\`docker compose pull && docker compose up -d\` FAILED as it must (exit ${d.code})`);
    check(/db-setup.*(didn't complete successfully|exited with code)/i.test(d.out), `compose reported db-setup's failure: ${((d.out.match(/.*db-setup.*(didn't complete successfully|exited with code).*/i) || [''])[0]).trim().slice(0, 200)}`);
    const x = t5.dbSetupExit();
    check(x.code !== null && x.code !== 0 && x.restarts === 0, `db-setup exited ${x.code} and was not restarted (${x.restarts})`);
    const evs = t5.events(since, nowS() + 1);
    evidence('T5-events.txt', fmtEvents(evs));
    check(!evs.some((e) => (e.service === 'rab-api' || e.service === 'rab-worker') && e.action === 'start'), 'no rab-api / rab-worker start event');
    check(t5.neverStarted('rab-api') && t5.neverStarted('rab-worker'), 'rab-api and rab-worker were never started');
    const dl = t5.logs('db-setup');
    evidence('T5-db-setup.log', dl);
    n(`db-setup refusal: ${((dl.match(/.*(REFUSED|expected database|crewflow_wrong_on_purpose).*/i) || [''])[0]).trim().slice(0, 240)}`);
  }, t5);
  if (!KEEP) {
    const r = t5.down();
    note(`cleanup ${t5.name}: compose down exit ${r.code}`);
  }

  stopSampler();
  note(`peak of this run's running containers: ${peak.count} at ${peak.at} (${peak.names.join(', ')})`);
  fs.writeFileSync(path.join(OUT, 'RESULTS.json'), JSON.stringify({ major: MAJOR, prev: PREV, next: NEW, prevComposeRef: PREV_COMPOSE_REF, peak, order: { t2: state.t2order, t3: state.t3order }, results }, null, 2));
  const summary = [
    `# Deploy-order tests, PostgreSQL ${MAJOR}`,
    '',
    `previous \`${imageRef(PREV)}\`, new \`${imageRef(NEW)}\`; command \`docker compose pull && docker compose up -d\``,
    `peak running containers of this run: ${peak.count} (cap ${MAX_CONTAINERS})`,
    '',
    '| case | status | checks |',
    '|---|---|---|',
    ...results.map((r) => `| ${r.id} | ${r.status} | ${r.checks.filter((c) => c.ok).length}/${r.checks.length} |`),
    '',
    ...results.flatMap((r) => [`## ${r.id} ${r.status}: ${r.title}`, ...r.checks.map((c) => `- ${c.ok ? 'ok' : '**FAIL**'} ${c.what}`), ...r.notes.map((x) => `- note: ${x}`), '']),
  ].join('\n');
  fs.writeFileSync(path.join(OUT, 'SUMMARY.md'), summary);
  fs.writeFileSync(path.join(OUT, 'run.log'), logLines.join('\n'));
  if (peak.count > MAX_CONTAINERS) note(`CONTAINER CAP EXCEEDED: ${peak.count} > ${MAX_CONTAINERS}`);
  process.exitCode = results.length > 0 && results.every((r) => r.status === 'PASS') && peak.count <= MAX_CONTAINERS ? 0 : 1;
}

/**
 * One PENDING email_outbox row (and a throwaway organisation for it), inserted as the superuser: the state an API write
 * leaves. The recipient is an .invalid address and SMTP does not resolve, so nothing is ever delivered; the row only has to
 * be CLAIMED by the scheduled dispatch sweep.
 */
function queueProbeEmail(p) {
  const slug = `deploy-order-probe-${L.hex(4)}`;
  return p
    .psql(
      `WITH o AS (INSERT INTO core.organisation (name, slug) VALUES ('Deploy-order probe', '${slug}') RETURNING id)
       INSERT INTO core.email_outbox (organisation_id, job_type, status, recipient_email, rendered_subject, rendered_text)
       SELECT id, 'NOTIFICATION', 'PENDING', 'probe@deploy-order.invalid', 'Deploy-order probe', 'probe' FROM o RETURNING id;`,
    )
    .split('\n')
    .pop()
    .trim();
}

main().catch((e) => {
  console.error(redact(e && e.stack ? e.stack : String(e)));
  process.exit(1);
});
