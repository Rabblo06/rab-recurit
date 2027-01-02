'use strict';
/**
 * UPGRADE-WITH-DATA REAL-CONTAINER TESTS (Phase X U-1b, TEST-ONLY; rewritten for H250, the ONE db-setup job). Proves the
 * U-1 upgrade floor (release-floor.ts), the H250 start-up order and the kept controls on REAL containers with a SEEDED
 * database, on one PostgreSQL major per run (16, 17 or 18), with the production compose files unchanged and THE documented
 * command `docker compose pull && docker compose up -d`:
 *
 *   DOT_REPOSITORY=127.0.0.1:<port>/adolphus            a LOCAL registry (never Docker Hub)
 *   DOT_PREV_DIGEST=sha256:...      R254: the published cd7c7e32 image (adhin007/adolphus:cd7c7e32...), re-pushed locally
 *   DOT_NEW_DIGEST=sha256:...       the image under test (H250 or later), built locally
 *   DOT_PROBE_FAIL_DIGEST=sha256:...     NEW + probe/1786799990001-DotProbeFail.js      (probe/build-probe-images.cjs)
 *   DOT_PROBE_PARTIAL_DIGEST=sha256:...  NEW + probe/1786799990002-DotProbePartial.js   (probe/build-probe-images.cjs)
 *   [DOT_CONTROL_DIGEST=sha256:...] optional RED CONTROL: an image that still has N1 on the owner-login path (0e0a6edd / main
 *                                 before U-1a); it must refuse the seeded R254 database (SU-01), proving the test can fail
 *   [DOT_ROLLBACK_DIGEST=sha256:... DOT_ROLLBACK_COMPOSE_REF=<git ref>]  optional together, U8: a DB-SETUP-era image OLDER
 *                                 than H250 (db-setup + db-harden, PG_DATABASE_APP_PASSWORD; e.g. the H203 deploy image,
 *                                 or e0558bf3) and the git commit whose packages/rab-docker files deploy it (e.g. the
 *                                 H203 deploy commit, or a6f603cf6). Unset: U8 is SKIPPED (reported, not failed).
 *   DOT_PG_IMAGE=postgres@sha256:...  DOT_REDIS_IMAGE=redis@sha256:...
 *     node packages/rab-docker/deploy-order-tests/run-upgrade-with-data-tests.cjs <16|17|18> <out-dir> [--only=U1,U2,...]
 *     node packages/rab-docker/deploy-order-tests/run-upgrade-with-data-tests.cjs --self-test     (static: no Docker, no env)
 *
 *   [DOT_PROJECT_PREFIX=dou]       project names <prefix>-pg<major>-<case> (per agent / per run; never shared)
 *   <out-dir> must be OUTSIDE the repository (it holds the per-run secrets).
 *
 * H250 (owner 2027-01-02 05:55): db-setup is the ONE start-up job and the only service with the admin URL (here the bundled
 * superuser, built by compose from PG_DATABASE_PASSWORD; compose.env carries APP_SECRET, no PG_DATABASE_APP_PASSWORD). It
 * resets the hand-made crewflow_owner of R254 to the password derived from APP_SECRET (H42, one AUDIT line), applies the
 * migrations AS crewflow_owner (the floor, the migrate result line and every refusal are in ITS log now, not rab-api's),
 * removes CREATEROLE, runs db:doctor, writes the hand-over and exits 0; a refusal is its exit code (64-69) and fails
 * `up -d`; it is never restarted (restart "no": no restart loop any more). rab-api / rab-worker start only after it
 * (service_completed_successfully, restart: true). C5 stop-then-start: when db-setup is recreated, compose stops the OLD
 * Worker and API FIRST, so no old process serves while it migrates; a refused upgrade therefore leaves the old stack
 * STOPPED (fail closed) until a fixed or a previous release is deployed. rab-api never migrates (DISABLE_DB_MIGRATIONS):
 * it checks the schema read-only and bumps the entity-cache epoch at every start ([cache-epoch], exit 68 on failure).
 *
 * Cases (each its own disposable project <prefix>-pg<major>-<case>; run one after another):
 *   U1  seed-then-upgrade: fresh PREV, SEED (seed-organisations.sql: 2 organisations, users, staff, venues, shifts,
 *       assignments, offers, attendance, payroll), facts; [control: N1 image refuses, 65, Worker never started, nothing
 *       applied]; NEW: db-setup's floor passes, 254 -> 256, the hand-made crewflow_owner password reset to the derived one
 *       (H42 AUDIT), owner-login shape f|f|f|f, the hand-over written; STOP-THEN-START by container events (old Worker and
 *       API die before db-setup starts; db-setup exits 0 before the new API starts; no API/Worker starts while it runs; API
 *       healthy before the Worker starts); rab-api bumped the epoch and did not migrate; the seeded row sets, money, FKs and
 *       tenant ownership unchanged; RLS regression as crewflow_owner; in-harness rollback to PREV (this release's files +
 *       the previous start-up overlay, the derived password): AHEAD, serves, data unchanged; the comparator SELF-CHECK.
 *   U2  skipped / unknown history refused: seeded PREV with its last four ledger rows removed: NEW's db-setup refuses
 *       (UnsupportedUpgradeStartError, exit 65), `up -d` fails, never restarted, nothing applied, no API/Worker started (the
 *       old ones stopped, C5); a hole (1786721450000 recorded, 1786721440000 not) refused by the next `up -d` too; the ledger
 *       repaired -> ONE documented command applies both, API then Worker start (the old SU-02 "second up -d" is gone).
 *   U3  crash mid-upgrade, then resume: the second index of OutboxClaimIndexes1786721440000 is blocked by a lock holder;
 *       while it waits no API/Worker runs; the db-setup container is SIGKILLed; it stays down (restart "no"); the first
 *       index is left VALID without a ledger row (partial DDL), the migration lock is free; the documented command resumes:
 *       256, both indexes VALID, data unchanged.
 *   U4  failed transactional migration: PROBE_FAIL -> db-setup exit 66 (OWNER-DB-ULTIMATE Part B3, 2026-11-13: a failed
 *       MIGRATION never serves; the relay vetoes a 70 that names one), `up -d` fails, no API/Worker started, the two real
 *       migrations applied and recorded, the probe not; data unchanged. NEW again -> CURRENT, serves, upgradeFailed:false.
 *   U5  failed NON-transactional migration: PROBE_PARTIAL -> 66, no API/Worker; its committed first step (an index)
 *       stays, the probe is not recorded; NEW again -> CURRENT.
 *   U6  foreign database: an EMPTY database with a non-Crewflow table in `public` -> FOREIGN, DatabaseStateError (67) from
 *       db-setup, nothing created (no core schema), the API and the Worker never started.
 *   U7  two db-setup runs racing for the migration lock on a seeded R254 database (`run --rm db-setup` twice, while a
 *       holder keeps the advisory lock; before H250 two rab-api migrate one-offs, which the H250 one-off allow-list now
 *       refuses): both wait, one applies exactly 2, the other applies 0 and finds CURRENT, both exit 0; no duplicate ledger
 *       rows; then the old one-off is REFUSED (64, allow-list) and an allow-listed one (check-pending-migrations) passes.
 *   U8  ROLLBACK ACROSS H250 with the previous release's files (DOT_ROLLBACK_*): seeded NEW (crewflow_owner = derived) ->
 *       the old files + the old compose.env shape (PG_DATABASE_APP_PASSWORD = a new value, APP_SECRET in runtime.env):
 *       without the flag the old db-setup REFUSES (password mismatch, 64) and the old API never starts; with
 *       CREWFLOW_ROTATE_APP_PASSWORD=1 for ONE deploy it rotates and the old stack serves on the same data; left on, the next
 *       deploy is refused (nothing to rotate, 64); removed, it deploys; then ROLL FORWARD with this release's files and
 *       compose.env: the new db-setup resets the password to the derived one (H42), serves, data unchanged.
 *
 * The bundled db (DOT_PG_IMAGE = a DEBIAN postgres image of the major: the db service runs as 999:999 with the Debian
 * volume layout). Its first start runs the shipped 01-crewflow-owner.sql (docker-compose.deploy-order-owner.yml), so every
 * case starts from the hand-made crewflow_owner every R254 deployment has. PREV and the red control have no worker-start.sh:
 * their deploys add docker-compose.deploy-order-prev.yml (the previous release's own start-up) and the generated
 * legacy-app overlay (upgrade-lib.cjs legacyAppOverlay), with the legacy compose.env shape (the crewflow_owner URL).
 *
 * Limits kept: at most six running containers of this run (db, rab-redis, rab-api, rab-worker, db-setup + the operator's
 * registry; U7: two one-off db-setup containers instead of rab-api/rab-worker); redis on a tmpfs, the db in the project's
 * own named volumes; cleanup is `down --volumes` of this run's own projects only (never a prune, never another project).
 * Secrets per run under <out>/secrets-<project>, redacted from every output. Results: <out>/RESULTS.json, SUMMARY.md,
 * run.log, evidence/.
 */
const fs = require('node:fs');
const path = require('node:path');

const L = require('./upgrade-lib.cjs');

const argv = process.argv.slice(2);
const SELF_TEST = argv.includes('--self-test');
const MAJOR = argv[0];
const OUT = !SELF_TEST && argv[1] ? path.resolve(process.platform === 'win32' ? argv[1].replace(/^\/([a-z])\//i, '$1:/') : argv[1]) : '';
const ONLY = (argv.find((a) => a.startsWith('--only=')) ?? '').slice(7).split(',').filter(Boolean);
const KEEP = argv.includes('--keep');
function fail(msg) {
  console.error(msg);
  process.exit(2);
}
const DIGEST = /^sha256:[0-9a-f]{64}$/;
const REF = /^[a-z0-9./_:-]+@sha256:[0-9a-f]{64}$/;
if (!SELF_TEST) {
  if (!['16', '17', '18'].includes(MAJOR) || !OUT) fail('usage: run-upgrade-with-data-tests.cjs <16|17|18> <out-dir> [--only=U1,...] [--keep] | --self-test');
  for (const k of ['DOT_PREV_DIGEST', 'DOT_NEW_DIGEST', 'DOT_PROBE_FAIL_DIGEST', 'DOT_PROBE_PARTIAL_DIGEST']) if (!DIGEST.test(process.env[k] ?? '')) fail(`${k} must be sha256:<64 hex>`);
  if (process.env.DOT_CONTROL_DIGEST && !DIGEST.test(process.env.DOT_CONTROL_DIGEST)) fail('DOT_CONTROL_DIGEST must be sha256:<64 hex> when set');
  if (Boolean(process.env.DOT_ROLLBACK_DIGEST) !== Boolean(process.env.DOT_ROLLBACK_COMPOSE_REF)) fail('DOT_ROLLBACK_DIGEST and DOT_ROLLBACK_COMPOSE_REF are set together, or neither');
  if (process.env.DOT_ROLLBACK_DIGEST && !DIGEST.test(process.env.DOT_ROLLBACK_DIGEST)) fail('DOT_ROLLBACK_DIGEST must be sha256:<64 hex> when set');
  if (process.env.DOT_ROLLBACK_COMPOSE_REF && !/^[0-9a-f]{7,40}$|^[A-Za-z0-9][A-Za-z0-9._/-]{0,99}$/.test(process.env.DOT_ROLLBACK_COMPOSE_REF)) fail('DOT_ROLLBACK_COMPOSE_REF must be a commit id or a plain ref name');
  for (const k of ['DOT_PG_IMAGE', 'DOT_REDIS_IMAGE']) if (!REF.test(process.env[k] ?? '')) fail(`${k} must be <repository>@sha256:<64 hex>`);
  if (!/^127\.0\.0\.1:\d+\/[a-z0-9._/-]+$/.test(process.env.DOT_REPOSITORY ?? '')) fail('DOT_REPOSITORY must be a LOCAL registry repository (127.0.0.1:<port>/<name>)');
}

// Review note 7: outputs (which hold per-run secrets) never go inside the repository.
const REPO_ROOT = path.resolve(__dirname, '..', '..', '..');
const inside = (child, parent) => {
  const rel = path.relative(parent.toLowerCase(), child.toLowerCase());
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
};
if (!SELF_TEST && inside(OUT, REPO_ROOT)) fail('the output directory must be OUTSIDE the repository (it holds per-run secrets)');
// Review note 6: the project-name prefix, so two runs (or two agents) never share or tear down each other's projects.
const PREFIX = process.env.DOT_PROJECT_PREFIX || 'dou';
if (!/^[a-z][a-z0-9-]{0,15}$/.test(PREFIX)) fail('DOT_PROJECT_PREFIX must match ^[a-z][a-z0-9-]{0,15}$');

const REPO = process.env.DOT_REPOSITORY;
const IMG = {
  prev: process.env.DOT_PREV_DIGEST,
  next: process.env.DOT_NEW_DIGEST,
  probeFail: process.env.DOT_PROBE_FAIL_DIGEST,
  probePartial: process.env.DOT_PROBE_PARTIAL_DIGEST,
  control: process.env.DOT_CONTROL_DIGEST || null,
  rollback: process.env.DOT_ROLLBACK_DIGEST || null,
};
const ROLLBACK_REF = process.env.DOT_ROLLBACK_COMPOSE_REF || null;
const REGISTRY_CONTAINER = process.env.DOT_REGISTRY_CONTAINER || 'deploy-order-registry';
// db, rab-redis, rab-api, rab-worker, the one-shot db-setup (it runs while the stack it serves is stopped, C5) + registry.
const MAX_CONTAINERS = 6;
const NEWER = ['OutboxClaimIndexes1786721440000', 'RefreshTokenReplacedByIndex1786721450000'];
const { SEEDED_TABLES, facts, compareFacts, rlsCheck } = L; // shared with run-db-setup-tests.cjs (S7)
const OLD_MIGRATE_ONEOFF = ['node', 'packages/rab-server/dist/database/typeorm/scripts/migrate/twenty/twenty-migrate.js'];
const PENDING_CHECK_ONEOFF = ['node', 'packages/rab-server/dist/database/typeorm/scripts/check-pending-migrations.js'];

if (!SELF_TEST) fs.mkdirSync(path.join(OUT, 'evidence'), { recursive: true });
const results = [];
const logLines = [];
let peak = { count: 0, at: '', names: [] };
const projects = [];

function note(line) {
  const l = L.redact(line);
  logLines.push(l);
  console.log(`[${PREFIX}-pg${MAJOR}] ${l}`);
}
function evidence(name, text) {
  fs.writeFileSync(path.join(OUT, 'evidence', name), L.redact(text));
}
const imageRef = (digest) => `${REPO}@${digest}`;

function startPeakSampler() {
  const timer = setInterval(() => {
    const names = projects.map((p) => p.name);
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

function project(kind, opts) {
  const p = new L.Project(`${PREFIX}-pg${MAJOR}-${kind}`, OUT, opts);
  projects.push(p);
  L.writeSecrets(p.secretsDir);
  return p;
}
/**
 * Points the project at `digest` with THIS release's files. PREV (R254) and the red control predate DB-SETUP: their own
 * start-up (the prev overlay + the generated legacy-app overlay) and the LEGACY compose.env shape, the crewflow_owner URL
 * with the password that logs in now (the hand-made one before NEW ran; the derived one after NEW's db-setup reset it, H42).
 * Every NEW image: the H250 shape (APP_SECRET + the bundled superuser as db-setup's admin URL; no crewflow_owner password).
 */
function use(p, digest, { extra = {} } = {}) {
  const prev = digest === IMG.prev || digest === IMG.control;
  p.setBase(null);
  p.setPrev(prev);
  const common = { repository: REPO, digest, pgImage: process.env.DOT_PG_IMAGE, redisImage: process.env.DOT_REDIS_IMAGE, extra };
  L.writeComposeEnv(p, prev ? { ...common, legacy: true, databaseUrl: L.ownerUrl(p.ownerPasswordNow()) } : common);
}

/** `p`: the case's project (failure logs, teardown). `down: false` keeps it running for the next case (U4 -> U5). */
async function step(id, title, fn, p, { down = true } = {}) {
  if (ONLY.length && !ONLY.includes(id)) return;
  const r = { id, title, status: 'NOT RUN', checks: [], notes: [] };
  results.push(r);
  note(`=== ${id} ${title}`);
  const check = (ok, what) => {
    r.checks.push({ ok: Boolean(ok), what: L.redact(what) });
    note(`  ${ok ? 'ok  ' : 'FAIL'} ${what}`);
    return Boolean(ok);
  };
  try {
    await fn(check, (n) => {
      r.notes.push(L.redact(n));
      note(`  note: ${n}`);
    });
    r.status = r.checks.length && r.checks.every((c) => c.ok) ? 'PASS' : 'FAIL';
  } catch (e) {
    r.status = 'FAIL';
    r.checks.push({ ok: false, what: `threw: ${L.redact(e && e.message ? e.message : String(e))}` });
    note(`  FAIL threw: ${e && e.message ? e.message : e}`);
  } finally {
    // A failed case (a failed check or a throw) keeps its containers' logs, before any teardown.
    if (p && r.status === 'FAIL') for (const svc of ['db-setup', 'rab-api', 'rab-worker']) evidence(`${id}-failure-${svc}.log`, L.run('docker', ['logs', '--tail', '400', p.container(svc)]).out);
    if (p && down && !KEEP) {
      const d = p.down();
      note(`  cleanup ${p.name}: compose down exit ${d.code}`);
    }
  }
  note(`=== ${id} ${r.status}`);
  writeResults();
}
/** A case that cannot run in this environment: reported as SKIPPED with the reason (never a silent pass). */
function skip(id, title, reason) {
  if (ONLY.length && !ONLY.includes(id)) return;
  results.push({ id, title, status: 'SKIPPED', checks: [], notes: [reason] });
  note(`=== ${id} SKIPPED: ${reason}`);
  writeResults();
}

function writeResults() {
  fs.writeFileSync(path.join(OUT, 'RESULTS.json'), JSON.stringify({ major: MAJOR, images: IMG, rollbackComposeRef: ROLLBACK_REF, peak, results }, null, 2));
}

// ------------------------------------------------------------------------------------------------------- shared checks
/** A fresh deploy of PREV (R254), waited until both are healthy, then the seed. */
async function freshSeeded(p, check, { seed = true } = {}) {
  use(p, IMG.prev);
  const d = p.deploy();
  evidence(`${p.name}-prev-deploy.log`, d.out);
  check(d.code === 0, `fresh deploy of PREV (R254) exit ${d.code} after ${Math.round(d.ms / 1000)} s`);
  await p.waitHealthy('rab-api', 300_000);
  await p.waitHealthy('rab-worker', 300_000);
  check(p.psql('SELECT count(*) FROM core.migrations') === '254', 'PREV installed exactly the R254 set (254 ledger rows)');
  const pg = p.psql('SHOW server_version_num');
  check(pg.startsWith(MAJOR), `PostgreSQL major ${MAJOR} (server_version_num ${pg})`);
  if (seed) {
    p.psqlFile('seed-organisations.sql');
    check(p.psql(`SELECT count(*) FROM core.organisation WHERE slug::text LIKE 'dot-seed-%'`) === '2', 'seeded 2 synthetic organisations (users, staff, venues, shifts, offers, attendance, payroll)');
  }
}

/** Runs `fn` with a collecting `check` and returns the failed descriptions (the step's own checks are not touched). */
function failuresOf(fn) {
  const failed = [];
  fn((ok, what) => {
    if (!ok) failed.push(what);
    return Boolean(ok);
  });
  return failed;
}

const { stopThenStart, checkAll, runningApps } = L;

/** db-setup's verdict of this deploy, from its container (restart "no": it never restarts). */
function dbSetupRefused(p, check, code, label) {
  const x = p.dbSetupExit();
  check(x.code === code && x.status === 'exited', `${label}: db-setup exited ${x.code} (expected ${code}), status ${x.status}`);
  check(x.restarts === 0, `${label}: db-setup was not restarted (restart "no": ${x.restarts} restarts; no restart loop)`);
  check(p.notRunning('rab-api') && p.notRunning('rab-worker'), `${label}: neither rab-api nor rab-worker runs (api ${p.health('rab-api') || 'none'}, worker ${p.health('rab-worker') || 'none'})`);
}

/**
 * Review note 2: the comparators can FAIL. On the disposable database, after the real comparisons: (a) one seeded value is
 * rewritten -> compareFacts reports the content change; (b) one row is moved to the other organisation with FK triggers
 * off (session_replication_role = replica, superuser, this disposable database only) -> compareFacts reports the tenant
 * ownership violation; (c) rlsCheck is given a wrong expectation -> it fails. Each mutation is reverted and the facts are
 * proven equal again, so the case still ends on unchanged data.
 */
function comparatorSelfCheck(p, check, baseline) {
  const orgA = `(SELECT id FROM core.organisation WHERE slug = 'dot-seed-a')`;
  const orgB = `(SELECT id FROM core.organisation WHERE slug = 'dot-seed-b')`;
  const asg = p.psql(`SELECT id FROM core.shift_assignment WHERE organisation_id = ${orgA} ORDER BY id LIMIT 1`);
  const att = p.psql(`SELECT id FROM core.attendance WHERE organisation_id = ${orgA} ORDER BY id LIMIT 1`);
  if (!/^[0-9a-f-]{36}$/.test(asg) || !/^[0-9a-f-]{36}$/.test(att)) throw new Error('self-check: cannot pick the seeded rows');
  p.psql(`UPDATE core.shift_assignment SET pay_rate_snapshot_pence = pay_rate_snapshot_pence + 1 WHERE id = '${asg}'`);
  const a = failuresOf((c) => compareFacts(c, baseline, facts(p), 'self-check'));
  check(a.some((w) => /CONTENT is identical.*changed: content\|shift_assignment\|dot-seed-a/.test(w)), `SELF-CHECK: a rewritten pay_rate_snapshot_pence makes compareFacts FAIL (${a.length} failure(s))`);
  p.psql(`UPDATE core.shift_assignment SET pay_rate_snapshot_pence = pay_rate_snapshot_pence - 1 WHERE id = '${asg}'`);
  p.psql(`SET session_replication_role = replica; UPDATE core.attendance SET organisation_id = ${orgB} WHERE id = '${att}'`);
  const b = failuresOf((c) => compareFacts(c, baseline, facts(p), 'self-check'));
  check(b.some((w) => /tenant ownership holds.*violations: .*payroll_record\.payroll_record_attendance_id_fkey=1/.test(w)), `SELF-CHECK: an attendance row moved to the other organisation makes compareFacts FAIL on tenant ownership (${b.length} failure(s))`);
  p.psql(`SET session_replication_role = replica; UPDATE core.attendance SET organisation_id = ${orgA} WHERE id = '${att}'`);
  const r = failuresOf((c) => rlsCheck(p, c, 'self-check', { tamperExpected: true }));
  check(r.some((w) => /organisation A's context/.test(w)), 'SELF-CHECK: rlsCheck FAILS when given a wrong expectation');
  const back = failuresOf((c) => compareFacts(c, baseline, facts(p), 'self-check'));
  check(back.length === 0, `SELF-CHECK: both mutations reverted, the facts equal the baseline again${back.length ? ` (${back.join('; ')})` : ''}`);
}

function migrateResult(log) {
  const lines = [...String(log).matchAll(/TWENTY_MIGRATE_RESULT (\{.*\})/g)].map((m) => {
    try {
      return JSON.parse(m[1]);
    } catch {
      return null;
    }
  });
  return lines.filter(Boolean);
}

/** The owner-login shape (never loosened): crewflow_owner NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE, LOGIN. */
function ownerShapeHolds(p, check, label) {
  const shape = p.ownerShape();
  check(shape === 'f|f|f|f|t', `${label}: crewflow_owner is NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE LOGIN (${shape})`);
}

// ----------------------------------------------------------------------------------------------------------- self-test
/** Static self-test (no Docker, no environment): the pieces of this harness that decide a verdict without containers. */
function selfTest() {
  const res = [];
  const t = (ok, what) => res.push({ ok: Boolean(ok), what });
  const v = L.selfTestDerivedOwnerPassword();
  t(v.ok, 'derivedOwnerPassword matches one-url.spec.ts golden vector');
  t(/DISABLE_DB_MIGRATIONS: ""/.test(L.LEGACY_APP_OVERLAY_TEXT) && /CREWFLOW_MIGRATE_ON_START: "true"/.test(L.LEGACY_APP_OVERLAY_TEXT) && /CREWFLOW_PROVISIONER_ENABLED=false/.test(L.LEGACY_APP_OVERLAY_TEXT), 'legacy-app overlay: DISABLE_DB_MIGRATIONS empty, migrate on start, the old Worker health prefix');
  const ev = (ms, service, action, exitCode) => ({ t: BigInt(ms) * 1_000_000n, service, action, exitCode, id: '', image: '' });
  const good = [ev(1, 'rab-worker', 'die'), ev(2, 'rab-api', 'die'), ev(3, 'db-setup', 'start'), ev(9, 'db-setup', 'die', '0'), ev(10, 'rab-api', 'start'), ev(20, 'rab-api', 'health_status: healthy'), ev(21, 'rab-worker', 'start')];
  t(stopThenStart(good).every(([ok]) => ok), 'stopThenStart: a stop-then-start deploy passes');
  const overlap = [ev(3, 'db-setup', 'start'), ev(4, 'rab-api', 'die'), ev(5, 'rab-worker', 'die'), ev(9, 'db-setup', 'die', '0'), ev(10, 'rab-api', 'start'), ev(20, 'rab-api', 'health_status: healthy'), ev(21, 'rab-worker', 'start')];
  t(stopThenStart(overlap).some(([ok]) => !ok), 'stopThenStart: an old API still running when db-setup starts FAILS');
  const during = [ev(1, 'rab-worker', 'die'), ev(2, 'rab-api', 'die'), ev(3, 'db-setup', 'start'), ev(5, 'rab-api', 'start'), ev(9, 'db-setup', 'die', '0'), ev(20, 'rab-api', 'health_status: healthy'), ev(21, 'rab-worker', 'start')];
  t(stopThenStart(during).some(([ok]) => !ok), 'stopThenStart: an API started while db-setup runs FAILS');
  const early = [ev(1, 'rab-worker', 'die'), ev(2, 'rab-api', 'die'), ev(3, 'db-setup', 'start'), ev(9, 'db-setup', 'die', '0'), ev(10, 'rab-api', 'start'), ev(11, 'rab-worker', 'start'), ev(20, 'rab-api', 'health_status: healthy')];
  t(stopThenStart(early).some(([ok]) => !ok), 'stopThenStart: a Worker started before the API is healthy FAILS');
  const refused = [ev(1, 'rab-worker', 'die'), ev(2, 'rab-api', 'die'), ev(3, 'db-setup', 'start'), ev(9, 'db-setup', 'die', '65')];
  t(stopThenStart(refused, { expectServe: false }).every(([ok]) => ok), 'stopThenStart: a refused db-setup with nothing started passes (expectServe false)');
  t(stopThenStart([...refused, ev(10, 'rab-api', 'start')], { expectServe: false }).some(([ok]) => !ok), 'stopThenStart: an API started after a refused db-setup FAILS');
  t(stopThenStart(refused).some(([ok]) => !ok), 'stopThenStart: a refused db-setup FAILS a deploy that must serve');
  const fakeP = (env) => ({ inspect: () => JSON.stringify(env) });
  const adm = { adminPassword: 'self-test-admin-password-0123456789' };
  t(L.adminUrlIsolation(fakeP(['PG_DATABASE_URL=', 'PG_ADMIN_URL=', 'APP_SECRET=x']), adm).every(([ok]) => ok), 'adminUrlIsolation: pinned-empty URLs and no admin value pass');
  t(L.adminUrlIsolation(fakeP([`PG_DATABASE_URL=postgresql://postgres:${adm.adminPassword}@db:5432/crewflow`, 'PG_ADMIN_URL=']), adm).some(([ok]) => !ok), 'adminUrlIsolation: an admin URL in the app environment FAILS');
  t(L.adminUrlIsolation(fakeP(['PG_DATABASE_URL=', 'PG_ADMIN_URL=', `X=${adm.adminPassword}`]), adm).some(([ok]) => !ok), 'adminUrlIsolation: the admin password anywhere in the app environment FAILS');
  t(L.adminUrlIsolation(fakeP(['PG_ADMIN_URL=']), adm).some(([ok]) => !ok), 'adminUrlIsolation: a missing PG_DATABASE_URL pin FAILS');
  const mr = migrateResult('x\nTWENTY_MIGRATE_RESULT {"state":"CURRENT","applied":[],"exitCode":0}\nTWENTY_MIGRATE_RESULT {bad\n');
  t(mr.length === 1 && mr[0].state === 'CURRENT', 'migrateResult: parses result lines, ignores a broken one');
  for (const r of res) console.log(`${r.ok ? 'ok  ' : 'FAIL'} ${r.what}`);
  process.exitCode = res.every((r) => r.ok) ? 0 : 1;
}

// ------------------------------------------------------------------------------------------------------------- main
async function main() {
  L.newSecrets();
  const stopSampler = startPeakSampler();
  note(`PostgreSQL ${process.env.DOT_PG_IMAGE}; PREV ${imageRef(IMG.prev)}; NEW ${imageRef(IMG.next)}; control ${IMG.control ? imageRef(IMG.control) : '(not set)'}; rollback ${IMG.rollback ? `${imageRef(IMG.rollback)} with the files of ${ROLLBACK_REF}` : '(not set)'}`);

  // ---------------------------------------------------------------------------------------------------------------- U1
  const u1 = project('u1');
  await step('U1', 'seed-then-upgrade R254 -> NEW: db-setup migrates (floor passes), stop-then-start, data intact, RLS holds; [control refuses]; rollback is AHEAD and serves', async (check, n) => {
    await freshSeeded(u1, check);
    const before = facts(u1);
    evidence('U1-facts-before.txt', before.lines.join('\n'));
    rlsCheck(u1, check, 'before');
    check(u1.ownerLoginWorks(L.secrets.owner), 'before NEW: the hand-made crewflow_owner password (01-crewflow-owner.sql, as on every R254 deployment) logs in');
    if (IMG.control) {
      u1.setShortHealth(true);
      use(u1, IMG.control);
      const since = L.watchEvents(u1.name); // live stream: the daemon's replay buffer overflows on a busy host
      const d = u1.deploy(900_000);
      evidence('U1-control-deploy.log', d.out);
      check(d.code !== 0, `RED CONTROL (N1 image ${IMG.control.slice(0, 19)}...): the deploy FAILS on the seeded R254 database (exit ${d.code})`);
      const al = u1.logs('rab-api');
      evidence('U1-control-api.log', al);
      check(/UnapprovedProductionMigrationError/.test(al) && /"exitCode":65/.test(al), 'RED CONTROL: N1 refused (UnapprovedProductionMigrationError, exit 65): the SU-01 outage this item removes');
      check(u1.neverStarted('rab-worker'), 'RED CONTROL: the Worker was never started');
      check(!u1.events(since, L.nowS() + 1).some((e) => e.service === 'rab-worker' && e.action === 'start'), 'RED CONTROL: no rab-worker start event');
      check(u1.psql('SELECT count(*) FROM core.migrations') === '254', 'RED CONTROL: nothing applied (254)');
      u1.setShortHealth(false);
    } else n('red control skipped (DOT_CONTROL_DIGEST not set)');
    use(u1, IMG.next);
    const since = L.watchEvents(u1.name); // before reading what runs: a restart-looping control API may die in between
    const was = runningApps(u1);
    const d = u1.deploy();
    evidence('U1-new-deploy.log', d.out);
    check(d.code === 0, `deploy of NEW on the seeded R254 database: exit ${d.code} after ${Math.round(d.ms / 1000)} s`);
    await u1.waitHealthy('rab-api', 300_000);
    await u1.waitHealthy('rab-worker', 300_000);
    const evs = u1.events(since, L.nowS() + 1);
    evidence('U1-new-events.txt', L.fmtEvents(evs));
    checkAll(check, stopThenStart(evs, { wasRunning: was }));
    const dl = u1.logs('db-setup');
    evidence('U1-new-db-setup.log', dl);
    check(/upgrade floor: upgrade floor passed: the ledger contains R254; 2 migration\(s\) to apply/.test(dl), "db-setup's log shows the floor admitting R254 (2 to apply)");
    check(/fresh install not proven/.test(dl), 'the database was NOT a fresh install (tenant rows exist)');
    const res = migrateResult(dl).pop() || {};
    check(res.exitCode === 0 && res.state === 'CHAIN-PARTIAL' && JSON.stringify(res.applied) === JSON.stringify(NEWER), `db-setup's migrate result: exit ${res.exitCode}, ${res.state}, applied ${JSON.stringify(res.applied)}`);
    check((dl.match(/AUDIT crewflow_owner password reset \(owner decision H42\)/g) || []).length === 1, "H42: the hand-made crewflow_owner password was reset to the one derived from APP_SECRET, with exactly one AUDIT line");
    check(/the entity-cache epoch is not bumped here/.test(dl), 'db-setup (no Redis secret) does not bump the entity-cache epoch itself');
    check(/db-setup: done \(crewflow_owner ready, no CREATEROLE, schema current/.test(dl), 'db-setup: done, exit 0');
    const derived = L.derivedOwnerPassword(u1.appSecret);
    check(u1.ownerLoginWorks(derived), 'the derived crewflow_owner password logs in');
    check(!u1.ownerLoginWorks(L.secrets.owner), 'the hand-made password no longer logs in');
    check(u1.hasDbTargetVolume(), 'the hand-over volume (crewflow-db-target) exists');
    checkAll(check, L.adminUrlIsolation(u1));
    ownerShapeHolds(u1, check, 'after NEW');
    const al = u1.logs('rab-api');
    evidence('U1-new-api.log', al);
    evidence('U1-new-worker.log', u1.logs('rab-worker'));
    check(/DISABLE_DB_MIGRATIONS=true - this process never migrates/.test(al) && !/applying pending migrations on start/.test(al), 'rab-api did not migrate (read-only schema check only)');
    check(/\[cache-epoch\] entity-cache epoch bumped before serving/.test(al), 'rab-api bumped the allow-listed entity-cache epoch before serving');
    check(u1.psql('SELECT count(*) FROM core.migrations') === '256', 'ledger 254 -> 256');
    for (const s of ['rab-api', 'rab-worker']) check(u1.inspect(s, '{{.Config.Image}}') === imageRef(IMG.next), `${s} runs NEW`);
    const after = facts(u1);
    evidence('U1-facts-after.txt', after.lines.join('\n'));
    compareFacts(check, before, after, 'after the upgrade');
    rlsCheck(u1, check, 'after the upgrade');
    const hz = u1.readyz();
    check(hz.code === 0 && /"upgradeFailed":\s*false/.test(hz.body), `/readyz upgradeFailed:false (${hz.body.slice(0, 120)})`);
    // In-harness rollback to PREV (this release's files + PREV's own start-up), the legacy compose.env shape with the
    // password that logs in now (the derived one): AHEAD, serves, data unchanged. The operator's rollback across H250 uses
    // the previous release's files: U8.
    use(u1, IMG.prev);
    check(u1.appPassword === derived, "the rollback's crewflow_owner URL carries the derived password (the one that logs in now)");
    const r = u1.deploy();
    evidence('U1-rollback-deploy.log', r.out);
    check(r.code === 0, `rollback to PREV: exit ${r.code}`);
    await u1.waitHealthy('rab-api', 300_000);
    await u1.waitHealthy('rab-worker', 300_000);
    const rl = u1.logs('rab-api');
    evidence('U1-rollback-api.log', rl);
    check(/database state AHEAD/.test(rl), 'the old API classified the database AHEAD and served');
    compareFacts(check, before, facts(u1), 'after the rollback');
    comparatorSelfCheck(u1, check, before);
  }, u1);

  // ---------------------------------------------------------------------------------------------------------------- U2
  const u2 = project('u2');
  await step('U2', 'older and holed histories are refused by db-setup (65, no restart loop, nothing applied, no API/Worker started); a repaired ledger then upgrades in ONE command', async (check, n) => {
    await freshSeeded(u2, check);
    const removed = u2.psql(`DELETE FROM core.migrations WHERE id IN (SELECT id FROM core.migrations ORDER BY timestamp DESC, id DESC LIMIT 4) RETURNING name || '|' || timestamp`).split('\n');
    n(`removed the last 4 ledger rows (an older history than R254): ${removed.map((x) => x.split('|')[0]).join(', ')}`);
    const before = facts(u2);
    use(u2, IMG.next);
    let since = L.watchEvents(u2.name);
    const was = runningApps(u2);
    const d = u2.deploy(900_000);
    evidence('U2-older-deploy.log', d.out);
    check(d.code !== 0, `deploy of NEW on the older history FAILS (exit ${d.code}): db-setup did not complete successfully`);
    let evs = u2.events(since, L.nowS() + 1);
    evidence('U2-older-events.txt', L.fmtEvents(evs));
    checkAll(check, stopThenStart(evs, { wasRunning: was, expectServe: false }));
    dbSetupRefused(u2, check, 65, 'older history');
    let dl = u2.logs('db-setup');
    evidence('U2-older-db-setup.log', dl);
    check(/older than every supported release/.test(dl) && migrateResult(dl).length >= 1 && migrateResult(dl).every((r) => r.exitCode === 65 && r.serve === false), `refused with UnsupportedUpgradeStartError, the run's result (${migrateResult(dl).length}) exit 65, serve:false`);
    check(u2.psql('SELECT count(*) FROM core.migrations') === '250', 'nothing applied (250 ledger rows)');
    compareFacts(check, before, facts(u2), 'after the refusal');
    n('C5 consequence: the refused upgrade left the OLD API and Worker stopped (fail closed); the operator deploys a fixed or the previous release');
    // A hole is refused by the next documented command too (db-setup runs again; no restart loop re-reads it any more).
    const values = removed.map((row) => {
      const [name, ts] = row.split('|');
      if (!/^[A-Za-z0-9]+$/.test(name) || !/^\d{13}$/.test(ts)) throw new Error('unexpected ledger row');
      return `(${ts}, '${name}')`;
    });
    u2.psql(`INSERT INTO core.migrations (timestamp, name) VALUES ${[...values, `(1786721450000, '${NEWER[1]}')`].join(', ')}`);
    since = L.watchEvents(u2.name);
    const h = u2.deploy(900_000);
    evidence('U2-hole-deploy.log', h.out);
    check(h.code !== 0, `the documented command on the holed history FAILS (exit ${h.code})`);
    evs = u2.events(since, L.nowS() + 1);
    checkAll(check, stopThenStart(evs, { wasRunning: [], expectServe: false }));
    dbSetupRefused(u2, check, 65, 'hole');
    dl = u2.logs('db-setup');
    evidence('U2-hole-db-setup.log', dl);
    check(/not contiguously/.test(dl), 'hole (1786721450000 recorded, 1786721440000 not): refused (not contiguously)');
    check(u2.psql(`SELECT indisvalid FROM pg_index WHERE indexrelid = to_regclass('core.email_outbox_claim_idx')`) === '', 'the 1786721440000 index was not built');
    // Repair: ONE documented command applies both and starts the API, then the Worker (before H250 a restarting API
    // applied them and the Worker needed a second `up -d`, SU-02).
    u2.psql(`DELETE FROM core.migrations WHERE name = '${NEWER[1]}'`);
    since = L.watchEvents(u2.name);
    const up = u2.deploy();
    evidence('U2-repaired-deploy.log', up.out);
    check(up.code === 0, `after the ledger repair the documented command succeeds (exit ${up.code})`);
    await u2.waitHealthy('rab-api', 300_000);
    await u2.waitHealthy('rab-worker', 300_000);
    evs = u2.events(since, L.nowS() + 1);
    evidence('U2-repaired-events.txt', L.fmtEvents(evs));
    checkAll(check, stopThenStart(evs, { wasRunning: [] }));
    check(u2.psql('SELECT count(*) FROM core.migrations') === '256', 'both migrations applied (256)');
    compareFacts(check, before, facts(u2), 'after the repair');
    ownerShapeHolds(u2, check, 'after the repair');
    evidence('U2-api-final.log', u2.logs('rab-api'));
  }, u2);

  // ---------------------------------------------------------------------------------------------------------------- U3
  const u3 = project('u3');
  await step('U3', 'crash in the middle of the upgrade (db-setup SIGKILLed inside a transaction=false migration), then resume', async (check, n) => {
    await freshSeeded(u3, check);
    const before = facts(u3);
    const holder = await u3.holdLock('LOCK TABLE core.push_delivery IN SHARE MODE');
    n(`lock holder pid ${holder.pid}: core.push_delivery SHARE (blocks the second CREATE INDEX CONCURRENTLY of ${NEWER[0]} for up to its 60 s lock_timeout)`);
    use(u3, IMG.next);
    const since = L.watchEvents(u3.name);
    const dep = u3.deployAsync();
    try {
      await L.waitFor("db-setup's migrate child to block on the push_delivery index", () => u3.psql(`SELECT count(*) FROM pg_stat_activity WHERE wait_event_type = 'Lock' AND query ILIKE 'CREATE INDEX CONCURRENTLY%push_delivery_claim_idx%'`) === '1', 180_000, 1000);
      check(true, "db-setup's migrate child is inside OutboxClaimIndexes1786721440000, waiting for its second index");
      check(u3.inspect('db-setup', '{{.State.Running}}') === 'true', 'db-setup is the container running the migration');
      check(u3.notRunning('rab-api') && u3.notRunning('rab-worker'), 'C5: while db-setup migrates neither an old nor a new API / Worker runs');
      check(u3.psql(`SELECT indisvalid FROM pg_index WHERE indexrelid = to_regclass('core.email_outbox_claim_idx')`) === 't', 'the first index (email_outbox_claim_idx) is already built: partial DDL of a transaction=false migration');
      const k = L.run('docker', ['kill', '--signal', 'KILL', u3.container('db-setup')]);
      check(k.code === 0, 'SIGKILL of the db-setup container mid-migration');
      await holder.release();
      await L.waitFor('the killed session to end', () => u3.psql(`SELECT count(*) FROM pg_locks WHERE locktype = 'advisory' AND granted AND ((classid::bigint << 32) | objid::bigint) = ${L.MIGRATION_LOCK_KEY_SQL}`) === '0', 60_000, 1000);
      check(true, 'the killed migration session ended and released the migration lock');
      const x = u3.dbSetupExit();
      check(x.status === 'exited' && x.code !== 0 && x.restarts === 0, `the killed db-setup stays down (exit ${x.code}, ${x.restarts} restarts: restart "no")`);
      check(u3.psql(`SELECT count(*) FROM core.migrations`) === '254', 'just after the kill: the ledger is still 254 (nothing of the interrupted run recorded)');
      check(
        u3.psql(`SELECT (SELECT count(*) FROM core.migrations WHERE name = '${NEWER[0]}') || '|' || coalesce((SELECT indisvalid::text FROM pg_index WHERE indexrelid = to_regclass('core.email_outbox_claim_idx')), 'absent')`) === '0|true',
        'the first index stays (VALID) WITHOUT a ledger row for OutboxClaimIndexes1786721440000: partial DDL of the killed transaction=false migration',
      );
    } finally {
      await holder.release().catch(() => undefined);
    }
    const dr = await dep.done;
    evidence('U3-deploy.log', dr.out);
    check(dr.code !== 0, `the interrupted deploy command FAILED (exit ${dr.code}): db-setup did not complete, so nothing served the half-upgraded schema`);
    const evs = u3.events(since, L.nowS() + 1);
    evidence('U3-events.txt', L.fmtEvents(evs));
    const started = evs.filter((e) => (e.service === 'rab-api' || e.service === 'rab-worker') && e.action === 'start');
    check(started.length === 0, `no rab-api / rab-worker started in the interrupted deploy${started.length ? ` (${started.map((e) => e.service).join(', ')})` : ''}`);
    const up = u3.deploy();
    evidence('U3-resume-deploy.log', up.out);
    check(up.code === 0, `the documented command again resumes: exit ${up.code}`);
    await u3.waitHealthy('rab-api', 300_000);
    await u3.waitHealthy('rab-worker', 300_000);
    check(u3.psql('SELECT count(*) FROM core.migrations') === '256', 'resumed: ledger 256');
    check(u3.psql(`SELECT string_agg(c.relname || '=' || i.indisvalid, ',' ORDER BY c.relname) FROM pg_index i JOIN pg_class c ON c.oid = i.indexrelid WHERE c.relname IN ('email_outbox_claim_idx', 'push_delivery_claim_idx')`) === 'email_outbox_claim_idx=true,push_delivery_claim_idx=true', 'both indexes VALID (no INVALID leftover)');
    check(u3.psql(`SELECT count(*) - count(DISTINCT name) FROM core.migrations`) === '0', 'no migration recorded twice');
    evidence('U3-db-setup.log', u3.logs('db-setup'));
    compareFacts(check, before, facts(u3), 'after the crash and resume');
    ownerShapeHolds(u3, check, 'after the resume');
  }, u3);

  // ---------------------------------------------------------------------------------------------------------- U4 + U5
  // OWNER-DB-ULTIMATE Part B3 (e0c07a666, 2026-11-13) removed the C3 continue path: a failed MIGRATION never serves (66;
  // only a failed upgrade COMMAND, every migration applied, serves with exit 70 / upgradeFailed:true). Before H250 these two
  // cases still expected "exit 70, serves"; they follow the current contract now.
  const u4 = project('u4');
  await step('U4', 'a failed TRANSACTIONAL upgrade migration: db-setup refuses (66), no API/Worker, the real migrations stay applied, data intact; NEW then CURRENT', async (check, n) => {
    await freshSeeded(u4, check);
    const before = facts(u4);
    use(u4, IMG.probeFail);
    const since = L.watchEvents(u4.name);
    const was = runningApps(u4);
    const d = u4.deploy(900_000);
    evidence('U4-deploy.log', d.out);
    check(d.code !== 0, `deploy of NEW+DotProbeFail FAILS (exit ${d.code})`);
    checkAll(check, stopThenStart(u4.events(since, L.nowS() + 1), { wasRunning: was, expectServe: false }));
    dbSetupRefused(u4, check, 66, 'failed migration');
    const dl = u4.logs('db-setup');
    evidence('U4-db-setup.log', dl);
    const res = migrateResult(dl).pop() || {};
    check(res.exitCode === 66 && res.serve === false && res.failedMigration === 'DotProbeFail1786799990001', `migrate result: exit ${res.exitCode}, serve ${res.serve}, failed ${res.failedMigration}`);
    check(/upgrade floor passed/.test(dl), 'the floor admitted R254');
    check(u4.psql(`SELECT count(*) FROM core.migrations WHERE name IN ('${NEWER[0]}', '${NEWER[1]}')`) === '2', 'the two real migrations were applied (and recorded) before the probe failed');
    check(u4.psql(`SELECT count(*) FROM core.migrations WHERE name LIKE 'DotProbe%'`) === '0', 'the failed probe is not recorded');
    compareFacts(check, before, facts(u4), 'after the failed upgrade');
    n(`crewflow_owner after the refused run (harden runs only after a complete schema): ${u4.ownerShape()}`);
    use(u4, IMG.next);
    const s2 = L.watchEvents(u4.name);
    const r = u4.deploy();
    check(r.code === 0, `NEW (without the probe): exit ${r.code}`);
    await u4.waitHealthy('rab-api', 300_000);
    await u4.waitHealthy('rab-worker', 300_000);
    checkAll(check, stopThenStart(u4.events(s2, L.nowS() + 1), { wasRunning: [] }));
    check(/"upgradeFailed":\s*false/.test(u4.readyz().body), 'NEW: CURRENT, serves, upgradeFailed:false');
    ownerShapeHolds(u4, check, 'after NEW');
  }, u4, { down: Boolean(ONLY.length) && !ONLY.includes('U5') }); // U5 continues on this stack; tear it down here only when U5 will not run

  await step('U5', 'a failed NON-transactional migration: db-setup refuses (66), no API/Worker (the running ones stopped first); its committed first step stays, the probe is not recorded; NEW then CURRENT', async (check) => {
    if (!u4.inspect('rab-api', '{{.Id}}')) await freshSeeded(u4, check);
    const before = facts(u4);
    use(u4, IMG.probePartial);
    const since = L.watchEvents(u4.name);
    const was = runningApps(u4);
    const d = u4.deploy(900_000);
    evidence('U5-deploy.log', d.out);
    check(d.code !== 0, `deploy of NEW+DotProbePartial FAILS (exit ${d.code})`);
    checkAll(check, stopThenStart(u4.events(since, L.nowS() + 1), { wasRunning: was, expectServe: false }));
    dbSetupRefused(u4, check, 66, 'partial failure');
    const dl = u4.logs('db-setup');
    evidence('U5-db-setup.log', dl);
    const res = migrateResult(dl).pop() || {};
    check(res.exitCode === 66 && res.serve === false && res.failedMigration === 'DotProbePartial1786799990002', `migrate result: exit ${res.exitCode}, serve ${res.serve}, failed ${res.failedMigration}`);
    check(u4.psql(`SELECT indisvalid FROM pg_index WHERE indexrelid = to_regclass('core.dot_probe_partial_idx')`) === 't', "partial DDL: the probe's committed first step (dot_probe_partial_idx) exists without a ledger row");
    check(u4.psql(`SELECT count(*) FROM core.migrations WHERE name LIKE 'DotProbe%'`) === '0', 'the probe is not recorded');
    compareFacts(check, before, facts(u4), 'after the partial failure');
    use(u4, IMG.next);
    const r = u4.deploy();
    check(r.code === 0, `NEW (without the probe): exit ${r.code}`);
    await u4.waitHealthy('rab-api', 300_000);
    check(/"upgradeFailed":\s*false/.test(u4.readyz().body), 'NEW: CURRENT, upgradeFailed:false');
  }, u4);

  // ---------------------------------------------------------------------------------------------------------------- U6
  const u6 = project('u6');
  await step('U6', 'a FOREIGN database is refused by db-setup (67), nothing created, the API and the Worker never started', async (check) => {
    use(u6, IMG.next);
    const pg = u6.compose(['up', '-d', '--wait', L.DB_SERVICE], { timeout: 300_000 });
    check(pg.code === 0, `db up (exit ${pg.code})`);
    u6.psql(`CREATE TABLE public.not_crewflow (id int); INSERT INTO public.not_crewflow VALUES (1);`);
    const d = u6.deploy(900_000);
    evidence('U6-deploy.log', d.out);
    check(d.code !== 0, `deploy of NEW on a foreign database FAILS (exit ${d.code})`);
    dbSetupRefused(u6, check, 67, 'foreign database');
    const dl = u6.logs('db-setup');
    evidence('U6-db-setup.log', dl);
    check(/state FOREIGN/.test(dl) && /DatabaseStateError/.test(dl) && migrateResult(dl).length >= 1 && migrateResult(dl).every((r) => r.exitCode === 67), `classified FOREIGN, refused with DatabaseStateError, the run's result (${migrateResult(dl).length}) exit 67`);
    check(u6.psql(`SELECT count(*) FROM pg_namespace WHERE nspname = 'core'`) === '0', 'nothing created (no core schema)');
    check(u6.psql('SELECT count(*) FROM public.not_crewflow') === '1', 'the foreign table is untouched');
    check(u6.neverStarted('rab-api') && u6.neverStarted('rab-worker'), 'the API and the Worker were never started');
  }, u6);

  // ---------------------------------------------------------------------------------------------------------------- U7
  const u7 = project('u7');
  await step('U7', 'two db-setup runs race for the migration lock on a seeded R254 database: one applies 2, the other waits and finds CURRENT; the old migrate one-off is refused', async (check, n) => {
    await freshSeeded(u7, check);
    const stop = u7.compose(['stop', 'rab-worker', 'rab-api'], { timeout: 300_000 });
    check(stop.code === 0, 'rab-api and rab-worker stopped (the race is between two one-off db-setup runs)');
    use(u7, IMG.next);
    const pull = u7.compose(['pull', 'db-setup', 'rab-api'], { timeout: 600_000 });
    check(pull.code === 0, 'NEW pulled');
    // Before H250 the racing children were `run --rm --no-deps rab-api node .../twenty-migrate.js`; the H250 one-off
    // allow-list refuses that (checked below), and db-setup is where the migrations run now: each child is a whole db-setup
    // run (bootstrap under its own advisory lock, then the migrate child under the migration lock, harden, hand-over).
    const holder = await u7.holdLock(`SELECT pg_advisory_lock(${L.MIGRATION_LOCK_KEY_SQL})`);
    const child = () => u7.composeAsync(['run', '--rm', '-T', '--no-deps', 'db-setup']);
    const c1 = child();
    const c2 = child();
    try {
      await L.waitFor('both db-setup runs to wait for the migration lock', () => (c1.output().match(/taking the migration lock/g) || []).length + (c2.output().match(/taking the migration lock/g) || []).length >= 2, 300_000, 2000);
      check(true, 'both db-setup runs are waiting on the migration advisory lock');
    } finally {
      await holder.release();
    }
    const [r1, r2] = await Promise.all([c1.done, c2.done]);
    evidence('U7-db-setup-1.log', r1.out);
    evidence('U7-db-setup-2.log', r2.out);
    const a = migrateResult(r1.out).pop() || {};
    const b = migrateResult(r2.out).pop() || {};
    n(`db-setup 1: exit ${r1.code} applied ${JSON.stringify(a.applied)} state ${a.state}; db-setup 2: exit ${r2.code} applied ${JSON.stringify(b.applied)} state ${b.state}`);
    check(r1.code === 0 && r2.code === 0 && /db-setup: done/.test(r1.out) && /db-setup: done/.test(r2.out), 'both db-setup runs exit 0 (done)');
    const applied = [a.applied || [], b.applied || []].sort((x, y) => y.length - x.length);
    check(JSON.stringify(applied[0]) === JSON.stringify(NEWER) && applied[1].length === 0, 'exactly one applied the two migrations; the other applied nothing');
    check([a.state, b.state].sort().join(',') === 'CHAIN-PARTIAL,CURRENT', `the second found the database CURRENT after waiting (${a.state}, ${b.state})`);
    check(u7.psql(`SELECT count(*) || '|' || count(DISTINCT name) FROM core.migrations`) === '256|256', 'ledger 256, no duplicate rows');
    check(((r1.out + r2.out).match(/AUDIT crewflow_owner password reset/g) || []).length === 1, 'the H42 reset happened once across both runs (the bootstrap lock serialises them)');
    ownerShapeHolds(u7, check, 'after the race');
    // The H250 one-off allow-list: the pre-H250 migrate one-off is refused before anything runs; an allow-listed one passes.
    const old = u7.compose(['run', '--rm', '-T', '--no-deps', 'rab-api', ...OLD_MIGRATE_ONEOFF], { timeout: 300_000 });
    evidence('U7-old-oneoff.log', old.out);
    check(old.code === 64 && /a one-off of rab-api runs only an allow-listed entry point/.test(old.out), `the old migrate one-off of rab-api is REFUSED (exit ${old.code}, allow-list)`);
    const ok = u7.compose(['run', '--rm', '-T', '--no-deps', 'rab-api', ...PENDING_CHECK_ONEOFF], { timeout: 300_000 });
    evidence('U7-pending-check-oneoff.log', ok.out);
    check(ok.code === 0, `the allow-listed read-only pending-migration check runs (exit ${ok.code}): the schema is current`);
  }, u7);

  // ---------------------------------------------------------------------------------------------------------------- U8
  const U8_TITLE = 'ROLLBACK across H250 with the previous release files: refused without the flag, CREWFLOW_ROTATE_APP_PASSWORD=1 for one deploy, refused if left on, removed; then roll forward (H42 reset)';
  if (!IMG.rollback) {
    skip('U8', U8_TITLE, 'DOT_ROLLBACK_DIGEST / DOT_ROLLBACK_COMPOSE_REF not set: needs a DB-SETUP-era image older than H250 (the H203 deploy image, or e0558bf3) and its release commit');
  } else {
    const u8 = project('u8');
    await step('U8', U8_TITLE, async (check, n) => {
      const rel = L.materialiseReleaseFiles(ROLLBACK_REF, OUT);
      const relText = fs.readFileSync(rel.compose, 'utf8');
      n(`previous release files: ${ROLLBACK_REF} = ${rel.commit.slice(0, 12)} (${rel.dir})`);
      check(/^\s{2}db-harden:/m.test(relText) && /CREWFLOW_ROTATE_APP_PASSWORD/.test(relText) && /PG_DATABASE_APP_PASSWORD/.test(relText), 'the previous release files are pre-H250: db-setup + db-harden, PG_DATABASE_APP_PASSWORD, the one-deploy rotation opt-in');
      await freshSeeded(u8, check);
      use(u8, IMG.next);
      const d = u8.deploy();
      evidence('U8-new-deploy.log', d.out);
      check(d.code === 0, `NEW on the seeded database: exit ${d.code}`);
      await u8.waitHealthy('rab-api', 300_000);
      await u8.waitHealthy('rab-worker', 300_000);
      const derived = L.derivedOwnerPassword(u8.appSecret);
      check(u8.ownerLoginWorks(derived), 'NEW: crewflow_owner has the derived password');
      const before = facts(u8);
      const ledger = u8.psql('SELECT count(*) FROM core.migrations');
      // The operator's rollback: the previous release's compose file and env templates, the old compose.env shape.
      const oldPw = L.rememberSecret(L.hex(32));
      const toOld = (extra) => {
        u8.setPrev(false);
        u8.setBase(rel.compose);
        L.writeSecrets(u8.secretsDir, { templateDir: rel.envDir });
        L.writeComposeEnv(u8, { repository: REPO, digest: IMG.rollback, pgImage: process.env.DOT_PG_IMAGE, redisImage: process.env.DOT_REDIS_IMAGE, legacy: true, appPassword: oldPw, extra });
      };
      toOld({});
      const ce = fs.readFileSync(u8.envFile, 'utf8');
      const rt = fs.readFileSync(path.join(u8.secretsDir, 'runtime.env'), 'utf8');
      check(/^PG_DATABASE_APP_PASSWORD=/m.test(ce) && !/^CREWFLOW_ROTATE_APP_PASSWORD=/m.test(ce) && /^APP_SECRET=/m.test(rt), 'old shape: compose.env has PG_DATABASE_APP_PASSWORD (a new value), no rotation flag; runtime.env has APP_SECRET again (the same value)');
      // R1: without the flag the old db-setup refuses (the password inside PG_DATABASE_URL does not log in).
      let since = L.watchEvents(u8.name);
      const r1 = u8.deploy(900_000);
      evidence('U8-old-noflag-deploy.log', r1.out);
      check(r1.code !== 0, `without CREWFLOW_ROTATE_APP_PASSWORD the previous release's deploy FAILS (exit ${r1.code})`);
      let evs = u8.events(since, L.nowS() + 1);
      evidence('U8-old-noflag-events.txt', L.fmtEvents(evs));
      const dl1 = u8.logs('db-setup');
      evidence('U8-old-noflag-db-setup.log', dl1);
      check(u8.dbSetupExit().code === 64 && /(doesn't|does not) match crewflow_owner/.test(dl1), `the old db-setup refused: password mismatch (exit ${u8.dbSetupExit().code})`);
      check(!evs.some((e) => e.service === 'rab-api' && e.action === 'start' && e.image === imageRef(IMG.rollback)), 'the OLD API never started');
      check(u8.ownerLoginWorks(derived) && !u8.ownerLoginWorks(oldPw), 'nothing rotated: the derived password still logs in, the new value does not');
      n(`after the refused deploy: rab-api ${u8.health('rab-api') || 'none'} (${u8.inspect('rab-api', '{{.Config.Image}}') || 'no container'})`);
      // R2: CREWFLOW_ROTATE_APP_PASSWORD=1 for ONE deploy: the old db-setup sets crewflow_owner to the new value; serves.
      toOld({ CREWFLOW_ROTATE_APP_PASSWORD: '1' });
      const r2 = u8.deploy();
      evidence('U8-old-rotate-deploy.log', r2.out);
      check(r2.code === 0, `with CREWFLOW_ROTATE_APP_PASSWORD=1 the previous release deploys (exit ${r2.code})`);
      await u8.waitHealthy('rab-api', 600_000);
      await u8.waitHealthy('rab-worker', 300_000);
      const dl2 = u8.logs('db-setup');
      evidence('U8-old-rotate-db-setup.log', dl2);
      check(/crewflow_owner's password is now the one inside PG_DATABASE_URL: remove CREWFLOW_ROTATE_APP_PASSWORD/.test(dl2), 'the old db-setup rotated the password and asks to remove the flag');
      check(u8.ownerLoginWorks(oldPw) && !u8.ownerLoginWorks(derived), 'crewflow_owner now has the compose.env value; the derived one no longer logs in');
      for (const s of ['rab-api', 'rab-worker']) check(u8.inspect(s, '{{.Config.Image}}') === imageRef(IMG.rollback), `${s} runs the previous release`);
      const al2 = u8.logs('rab-api');
      evidence('U8-old-api.log', al2);
      n(`the old API's database state: ${(al2.match(/database state ([A-Z-]+)/) || [])[1] || 'not logged'}`);
      check(u8.readyz().code === 0, 'the old API serves /readyz');
      check(u8.psql('SELECT count(*) FROM core.migrations') === ledger, `the ledger is unchanged by the rollback (${ledger})`);
      compareFacts(check, before, facts(u8), 'on the previous release');
      ownerShapeHolds(u8, check, 'on the previous release (its db-harden ran)');
      // R3: the flag left on: the next deploy is refused (nothing to rotate).
      const r3 = u8.deploy(900_000);
      evidence('U8-old-flag-left-deploy.log', r3.out);
      const dl3 = u8.logs('db-setup');
      check(r3.code !== 0 && /nothing to rotate/.test(dl3), `the flag LEFT ON refuses the next deploy (exit ${r3.code}, nothing to rotate)`);
      n(`after the refused deploy with the flag left on: rab-api ${u8.health('rab-api') || 'none'}`);
      // R4: the flag removed: the previous release deploys again.
      toOld({});
      const r4 = u8.deploy();
      evidence('U8-old-flag-removed-deploy.log', r4.out);
      check(r4.code === 0, `the flag removed: the previous release deploys (exit ${r4.code})`);
      await u8.waitHealthy('rab-api', 300_000);
      // ROLL FORWARD: this release's files, templates and compose.env (no PG_DATABASE_APP_PASSWORD): H42 resets.
      u8.setBase(null);
      L.writeSecrets(u8.secretsDir);
      use(u8, IMG.next);
      since = L.watchEvents(u8.name);
      const was = runningApps(u8);
      const f = u8.deploy();
      evidence('U8-forward-deploy.log', f.out);
      check(f.code === 0, `roll forward with this release's files: exit ${f.code}`);
      await u8.waitHealthy('rab-api', 300_000);
      await u8.waitHealthy('rab-worker', 300_000);
      evs = u8.events(since, L.nowS() + 1);
      evidence('U8-forward-events.txt', L.fmtEvents(evs));
      checkAll(check, stopThenStart(evs, { wasRunning: was }));
      const dl5 = u8.logs('db-setup');
      evidence('U8-forward-db-setup.log', dl5);
      check(/AUDIT crewflow_owner password reset \(owner decision H42\)/.test(dl5), 'H42: the new db-setup reset crewflow_owner to the derived password (one AUDIT line)');
      check(u8.ownerLoginWorks(derived) && !u8.ownerLoginWorks(oldPw), 'the derived password logs in again; the rollback value no longer does');
      for (const s of ['rab-api', 'rab-worker']) check(u8.inspect(s, '{{.Config.Image}}') === imageRef(IMG.next), `${s} runs NEW again`);
      check(/"upgradeFailed":\s*false/.test(u8.readyz().body), 'NEW serves, upgradeFailed:false');
      compareFacts(check, before, facts(u8), 'after the roll forward');
      ownerShapeHolds(u8, check, 'after the roll forward');
      n(`orphan db-harden container of the previous release's files: ${/orphan/i.test(f.out) ? 'reported by compose (remove it with `docker compose up -d --remove-orphans` or `docker rm`)' : 'not reported'}`);
    }, u8);
  }

  stopSampler();
  note(`peak of this run's running containers: ${peak.count} at ${peak.at} (${peak.names.join(', ')})`);
  writeResults();
  const summary = [
    `# Upgrade-with-data tests, PostgreSQL ${MAJOR}`,
    '',
    `PREV \`${imageRef(IMG.prev)}\`, NEW \`${imageRef(IMG.next)}\`; command \`docker compose pull && docker compose up -d\``,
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
  const ran = results.filter((r) => r.status !== 'SKIPPED');
  process.exitCode = ran.length > 0 && ran.every((r) => r.status === 'PASS') && peak.count <= MAX_CONTAINERS ? 0 : 1;
}

if (SELF_TEST) selfTest();
else
  main().catch((e) => {
    console.error(L.redact(e && e.stack ? e.stack : String(e)));
    for (const p of projects) if (!KEEP) p.down();
    process.exit(1);
  });
