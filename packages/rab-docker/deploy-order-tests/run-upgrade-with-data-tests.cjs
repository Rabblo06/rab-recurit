'use strict';
/**
 * UPGRADE-WITH-DATA REAL-CONTAINER TESTS (Phase X U-1b, TEST-ONLY). Proves the U-1 upgrade floor (release-floor.ts) and the
 * kept controls on REAL containers with a SEEDED database, on one PostgreSQL major per run (16, 17 or 18), with the production
 * compose files unchanged and THE documented command `docker compose pull && docker compose up -d`:
 *
 *   DOT_REPOSITORY=127.0.0.1:<port>/adolphus            a LOCAL registry (never Docker Hub)
 *   DOT_PREV_DIGEST=sha256:…      R254: the published cd7c7e32 image (adhin007/adolphus:cd7c7e32…), re-pushed locally
 *   DOT_NEW_DIGEST=sha256:…       the image under test (U-1a or later), built locally
 *   DOT_PROBE_FAIL_DIGEST=sha256:…     NEW + probe/1786799990001-DotProbeFail.js      (probe/build-probe-images.cjs)
 *   DOT_PROBE_PARTIAL_DIGEST=sha256:…  NEW + probe/1786799990002-DotProbePartial.js   (probe/build-probe-images.cjs)
 *   [DOT_CONTROL_DIGEST=sha256:…] optional RED CONTROL: an image that still has N1 on the owner-login path (0e0a6edd / main
 *                                 before U-1a); it must refuse the seeded R254 database (SU-01), proving the test can fail
 *   DOT_PG_IMAGE=postgres@sha256:…  DOT_REDIS_IMAGE=redis@sha256:…
 *     node packages/rab-docker/deploy-order-tests/run-upgrade-with-data-tests.cjs <16|17|18> <out-dir> [--only=U1,U2,...]
 *
 *   [DOT_PROJECT_PREFIX=dou]       project names <prefix>-pg<major>-<case> (per agent / per run; never shared)
 *   <out-dir> must be OUTSIDE the repository (it holds the per-run secrets).
 *
 * Cases (each its own disposable project <prefix>-pg<major>-<case>; run one after another):
 *   U1  seed-then-upgrade: fresh PREV, SEED (seed-organisations.sql: 2 organisations, users, staff, venues, shifts,
 *       assignments, offers, attendance, payroll), facts; [control: N1 image refuses, 65, Worker never started, nothing
 *       applied]; NEW: floor passes, 254 -> every migration of NEW (NEW_NAMES), entity-cache epoch bump logged, API healthy
 *       before the Worker starts; the
 *       seeded row sets, money, FKs and tenant ownership unchanged (data-facts.sql); RLS regression as crewflow_owner;
 *       rollback to PREV: AHEAD, serves, data unchanged; then the comparator SELF-CHECK: a rewritten seeded value and a
 *       row moved to the other organisation make compareFacts FAIL, a wrong expectation makes rlsCheck FAIL, and the
 *       reverted data compares equal again.
 *   U2  skipped / unknown history refused: seeded PREV with its last four ledger rows removed (older than R254): NEW
 *       refuses (UnsupportedUpgradeStartError, exit 65) in a restart loop, nothing applied, Worker never started; the
 *       loop re-reads the ledger: a hole (1786721450000 recorded, 1786721440000 not) is refused too; the ledger repaired
 *       -> the same container applies and becomes healthy; the Worker starts on the next `up -d` (SU-02 behaviour).
 *   U3  crash mid-upgrade, then resume: the second index of OutboxClaimIndexes1786721440000 is blocked by a lock holder;
 *       while it waits the Worker is NOT started; the API container is SIGKILLed; the first index is left VALID without
 *       a ledger row (partial DDL), the migration lock is free; `up -d` resumes: every migration of NEW, both indexes VALID,
 *       data unchanged.
 *   U4  failed transactional migration (OWNER-DB-ULTIMATE Part B3, which retired C3 "continue"): PROBE_FAIL -> every
 *       attempt exit 66, serve:false, the API never healthy, the NEW Worker never started; NEW's real migrations applied,
 *       the probe not recorded; data unchanged. NEW again (the probe removed) -> CURRENT, healthy, upgradeFailed:false.
 *   U5  failed NON-transactional migration (B3): PROBE_PARTIAL -> exit 66, never serves; its first step (an index) stays,
 *       the probe is not recorded; NEW again -> CURRENT.
 *   U6  foreign database: an EMPTY database with a non-Crewflow table in `public` -> FOREIGN, DatabaseStateError (67),
 *       nothing created (no core schema), the Worker never started.
 *   U7  two migrate children racing for the lock on a seeded R254 database (the NEW image's migrate child, twice, while
 *       a holder keeps the advisory lock): both wait, one applies exactly NEW's migrations after R254, the other applies 0
 *       and finds CURRENT; no duplicate ledger rows.
 *   U8  R254 -> NEW directly (owner decision H34 (c)): NEW's previous-version check refuses the seeded R254 database
 *       (UpgradeVersionTooOldError "only 0.6.0 adopts a database without logbook rows", exit 65, serve:false) in a
 *       restart loop; nothing applied, the ledger unchanged name for name, the data and RLS unchanged, Worker never started.
 *
 * H83 (owner decision 2026-12-26 18:20, option B; lane h83): NEW (0.8.0) upgrades only a database that completed 0.6.0
 * (CREWFLOW_UPGRADE_FROM_VERSIONS['0.8.0'] = ['0.6.0']; 0.7.0 was never published), running 0.7.0's steps itself between its
 * migrations (the phased start, upgrade-runner.ts). So U1-U5 and U7 now go R254 (seeded) -> the PUBLISHED 0.6.0 image
 * (DOT_V060_DIGEST, pulled only, deployed with its OWN 0afc7651 compose files from DOT_V060_FILES_DIR: to060) -> NEW, and
 * take the backup the real 0.7.0 HwsCutover requires before NEW (runbook §4.7; cutoverBackup; test SQL of owner review §118,
 * queue H94). U1 also reports the 23 core copies' row counts and the cutover state per workspace (#425), and its last step
 * is DOT_U1_ROLLBACK (queue H94: restore the backup, then 0.6.0 serves; or the pre-H83 image rollback; or none). U3's
 * crash moves to LoadTestListIndexes1786724310000 (test-only), U2's histories are cut from 0.6.0's ledger. U8 is unchanged
 * (R254 -> NEW directly refused, 65).
 *
 * PostgreSQL 17 (owner decision H31, 2026-12-23): R254 never ran on 17 (it refuses 17 at boot: UnsupportedPostgresVersionError,
 * its workspace fingerprints exist for 16 and 18 only), so the cases that start from an R254 database (U1-U5, U7, U8) are
 * reported N/A on 17 with that reason, exactly as run-db-setup-tests.cjs reports S7 (R256). U6 runs on 17.
 *
 * DB-SETUP: the database is docker-compose.image.yml's bundled `db` (DOT_PG_IMAGE = a DEBIAN postgres image of the major:
 * the db service runs as 999:999 with the Debian volume layout; an alpine image does not fit it). Its first start runs the
 * shipped 01-crewflow-owner.sql (docker-compose.deploy-order-owner.yml), so every case starts from the hand-made
 * crewflow_owner every R254 deployment has, and compose.env holds that crewflow_owner URL as PG_DATABASE_URL (and its
 * password as PG_DATABASE_APP_PASSWORD). Owner decision 2026-11-18 (Twenty's way): db-setup, rab-api and rab-worker all
 * receive that crewflow_owner URL; db-setup finds the password logs in and changes nothing (it only marks, then removes,
 * CREATEROLE). There is no setup volume, target file or password file. PREV and the red control have no worker-start.sh:
 * their deploys add docker-compose.deploy-order-prev.yml (the previous release's own start-up), with the same URL.
 *
 * Limits kept: at most five running containers of this run (db, rab-redis, rab-api, rab-worker + the operator's
 * registry; U7: two one-off migrate containers instead of rab-api/rab-worker); redis on a tmpfs, the db in the project's own
 * named volumes; cleanup is `down --volumes` of
 * this run's own projects only (never a prune, never another project). Secrets per run under <out>/secrets-<project>,
 * redacted from every output. Results: <out>/RESULTS.json, SUMMARY.md, run.log, evidence/.
 */
const fs = require('node:fs');
const path = require('node:path');

const L = require('./upgrade-lib.cjs');

const argv = process.argv.slice(2);
const MAJOR = argv[0];
const OUT = argv[1] ? path.resolve(process.platform === 'win32' ? argv[1].replace(/^\/([a-z])\//i, '$1:/') : argv[1]) : '';
const ONLY = (argv.find((a) => a.startsWith('--only=')) ?? '').slice(7).split(',').filter(Boolean);
const KEEP = argv.includes('--keep');
function fail(msg) {
  console.error(msg);
  process.exit(2);
}
if (!['16', '17', '18'].includes(MAJOR) || !OUT) fail('usage: run-upgrade-with-data-tests.cjs <16|17|18> <out-dir> [--only=U1,...] [--keep]');
const DIGEST = /^sha256:[0-9a-f]{64}$/;
const REF = /^[a-z0-9./_:-]+@sha256:[0-9a-f]{64}$/;
for (const k of ['DOT_PREV_DIGEST', 'DOT_NEW_DIGEST', 'DOT_V060_DIGEST', 'DOT_PROBE_FAIL_DIGEST', 'DOT_PROBE_PARTIAL_DIGEST']) if (!DIGEST.test(process.env[k] ?? '')) fail(`${k} must be sha256:<64 hex>`);
if (process.env.DOT_CONTROL_DIGEST && !DIGEST.test(process.env.DOT_CONTROL_DIGEST)) fail('DOT_CONTROL_DIGEST must be sha256:<64 hex> when set');
for (const k of ['DOT_PG_IMAGE', 'DOT_REDIS_IMAGE']) if (!REF.test(process.env[k] ?? '')) fail(`${k} must be <repository>@sha256:<64 hex>`);
if (!/^127\.0\.0\.1:\d+\/[a-z0-9._/-]+$/.test(process.env.DOT_REPOSITORY ?? '')) fail('DOT_REPOSITORY must be a LOCAL registry repository (127.0.0.1:<port>/<name>)');
/**
 * H83 (owner decision 2026-12-26, option B): the published 0.6.0's OWN compose file and env templates (from 0afc7651, the
 * commit its image was built from; the workflow writes them with `git show`): <dir>/docker-compose.image.yml and
 * <dir>/env/{database.env,runtime.env,redis-users.acl}.example. 0.6.0 deploys with them, as an operator does.
 */
const V060_DIR = process.env.DOT_V060_FILES_DIR ? path.resolve(process.env.DOT_V060_FILES_DIR) : '';
for (const f of ['docker-compose.image.yml', 'env/database.env.example', 'env/runtime.env.example', 'env/redis-users.acl.example']) {
  if (!V060_DIR || !fs.existsSync(path.join(V060_DIR, f))) fail(`DOT_V060_FILES_DIR must hold 0.6.0's ${f}`);
}
/**
 * H83 queue H94 (owner answer pending): what U1 does after NEW. 'restore' (the lead's recommendation (b)): stop, restore
 * the cutover backup, then the published 0.6.0 serves the restored database. 'image': the pre-H83 image rollback (an image
 * older than 0.7.0 on a cut-over database would serve the frozen core copies: RELEASE-NOTES-0.7.0.md, undo = restore).
 * 'off': no rollback step. Nothing that uses H94's SQL runs before the owner answers.
 */
const U1_ROLLBACK = process.env.DOT_U1_ROLLBACK || 'restore';
if (!['restore', 'image', 'off'].includes(U1_ROLLBACK)) fail('DOT_U1_ROLLBACK must be restore, image or off');

// Review note 7: outputs (which hold per-run secrets) never go inside the repository.
const REPO_ROOT = path.resolve(__dirname, '..', '..', '..');
const inside = (child, parent) => {
  const rel = path.relative(parent.toLowerCase(), child.toLowerCase());
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
};
if (inside(OUT, REPO_ROOT)) fail('the output directory must be OUTSIDE the repository (it holds per-run secrets)');
// Review note 6: the project-name prefix, so two runs (or two agents) never share or tear down each other's projects.
const PREFIX = process.env.DOT_PROJECT_PREFIX || 'dou';
if (!/^[a-z][a-z0-9-]{0,15}$/.test(PREFIX)) fail('DOT_PROJECT_PREFIX must match ^[a-z][a-z0-9-]{0,15}$');

const REPO = process.env.DOT_REPOSITORY;
const IMG = {
  prev: process.env.DOT_PREV_DIGEST,
  next: process.env.DOT_NEW_DIGEST,
  v060: process.env.DOT_V060_DIGEST,
  probeFail: process.env.DOT_PROBE_FAIL_DIGEST,
  probePartial: process.env.DOT_PROBE_PARTIAL_DIGEST,
  control: process.env.DOT_CONTROL_DIGEST || null,
};
const REGISTRY_CONTAINER = process.env.DOT_REGISTRY_CONTAINER || 'deploy-order-registry';
// + the one-shot db-setup (PR #125 options A and 2), which runs again on every `up -d` while the old stack may still run.
const MAX_CONTAINERS = 6;
/**
 * NEW's migration chain, from the checkout NEW is built from (the workflow builds NEW from this same commit): every
 * core/migrations/<13-digit timestamp>-<Name>.ts is one migration named <Name><timestamp>, in TypeORM's run order (by
 * timestamp). The ledger of an upgraded database must hold exactly these names.
 */
const MIGRATIONS_DIR = path.resolve(__dirname, '..', '..', 'rab-server', 'src', 'database', 'typeorm', 'core', 'migrations');
const NEW_NAMES = fs
  .readdirSync(MIGRATIONS_DIR)
  .map((f) => /^(\d{13})-([A-Za-z0-9]+)\.ts$/.exec(f))
  .filter(Boolean)
  .sort((a, b) => Number(a[1]) - Number(b[1]))
  .map((m) => `${m[2]}${m[1]}`);
if (NEW_NAMES.length <= 254) fail(`expected more than 254 migrations in ${MIGRATIONS_DIR}, found ${NEW_NAMES.length}`);
const TOTAL = String(NEW_NAMES.length);
/** NEW's migrations still to apply, in run order: after R254 (freshSeeded), then after the 0.6.0 ledger (to060). */
let NEWER = [];
/**
 * H83: the published 0.6.0 image (main 0afc7651) ships 265 migrations: the rab/v0.6.0 tag's R264 set plus
 * MetadataVersionBumpOwnTransaction1786721570000, the first 265 of this chain in run order (release-floor.spec.ts proves it).
 */
const V060_COUNT = 265;
const V060_LAST = 'MetadataVersionBumpOwnTransaction1786721570000';
if (NEW_NAMES[V060_COUNT - 1] !== V060_LAST) fail(`expected ${V060_LAST} as migration ${V060_COUNT} of this chain, found ${NEW_NAMES[V060_COUNT - 1]}`);
/** 0.7.0's boundary (UNPUBLISHED_MINOR_RELEASE_MANIFESTS['0.7.0'] = R284): its newest migration. */
const R284_LAST = 'WorkspacePayrollRunTransitionGuard1786723510000';
/**
 * The core copies the HWS cutover moves into each workspace schema: HWS_CUTOVER_TABLE_LIST (read from the code), plus the two
 * level-28 tables NEW's AttendanceBreaksReceipts1786723520000 adds to core (23). Reported in U1 (#425: the old tables).
 */
const HWS_TABLES_TS = path.resolve(__dirname, '..', '..', 'rab-server', 'src', 'engine', 'core-modules', 'upgrade', 'upgrade-commands', '0-7', 'hws-cutover-tables.ts');
const CORE_COPIES = [
  ...[...((/HWS_CUTOVER_TABLE_LIST = \[([^\]]*)\]/.exec(fs.readFileSync(HWS_TABLES_TS, 'utf8')) || [])[1] || '').matchAll(/'([a-z_]+)'/g)].map((m) => m[1]),
  'attendance_break',
  'attendance_sync_receipt',
];
if (CORE_COPIES.length !== 23) fail(`expected 21 HWS cutover tables in ${HWS_TABLES_TS} (+2), found ${CORE_COPIES.length - 2}`);
/** The cases that start from an R254 database: N/A on PostgreSQL 17 (owner decision H31; R254 refuses 17 at boot). */
const R254_CASES = ['U1', 'U2', 'U3', 'U4', 'U5', 'U7', 'U8'];
// The code's own release version (root package.json): the version the previous-version check names in its refusal (U8).
const CODE_VERSION = JSON.parse(fs.readFileSync(path.join(path.resolve(__dirname, '..', '..', '..'), 'package.json'), 'utf8')).version;
const R254_NA_17 = 'not applicable on 17: R254 never ran on PostgreSQL 17 (it refuses 17 at boot: UnsupportedPostgresVersionError, fingerprints for 16 and 18 only)';
const { SEEDED_TABLES, facts, compareFacts, rlsCheck } = L; // shared with run-db-setup-tests.cjs (S7)

fs.mkdirSync(path.join(OUT, 'evidence'), { recursive: true });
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
 * Points the project at `digest`; PREV (R254) and the red control predate DB-SETUP: their own start-up (prev overlay) and
 * the crewflow_owner URL with the password that logs in now (the hand-made one). The NEW images keep the hand-made URL in
 * compose.env (unchanged operator file): db-setup checks it and rab-api / rab-worker read it (owner decision 2026-11-18).
 */
function use(p, digest) {
  const prev = digest === IMG.prev || digest === IMG.control;
  const v060 = digest === IMG.v060;
  // H83: the published 0.6.0 deploys with its OWN compose file and env templates (its rab-api / rab-worker never receive a
  // database URL: they read db-setup's target and password files). Its documented R254/R256 upgrade (0afc7651
  // OWNER-LOGIN-DEPLOYMENT.md §2 mode (c)): the bundled db stays on and the hand-made crewflow_owner URL goes in
  // PG_DATABASE_URL; db-setup checks it read-only and copies its password into the password file, never changing it.
  // So one crewflow_owner password holds from R254 through 0.6.0 to NEW, as on a real upgrade.
  const release = v060 ? V060_DIR : null;
  if (p.release !== release) {
    p.setRelease(release);
    L.writeSecrets(p.secretsDir, release ? { templatesDir: path.join(release, 'env'), caPath: null } : {});
  }
  p.setPrev(prev);
  // NEW (and later) read the cutover backup marker through CREWFLOW_HWS_CUTOVER_BACKUP_DIR (read-only mount into rab-api).
  const extra = !prev && !v060 && p.backupDir ? { CREWFLOW_HWS_CUTOVER_BACKUP_DIR: p.backupDir } : {};
  L.writeComposeEnv(p, { repository: REPO, digest, pgImage: process.env.DOT_PG_IMAGE, redisImage: process.env.DOT_REDIS_IMAGE, databaseUrl: prev || v060 ? L.ownerUrl(p.ownerPasswordNow()) : L.ownerUrl(), extra });
}

/** `p`: the case's project (failure logs, teardown). `down: false` keeps it running for the next case (U4 -> U5). */
async function step(id, title, fn, p, { down = true } = {}) {
  if (ONLY.length && !ONLY.includes(id)) return;
  if (MAJOR === '17' && R254_CASES.includes(id)) {
    results.push({ id, title: `${R254_NA_17}; ${title}`, status: 'N/A', checks: [], notes: [] });
    note(`=== ${id} N/A: ${R254_NA_17}`);
    writeResults();
    return;
  }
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
    if (p && r.status === 'FAIL') for (const svc of ['rab-api', 'rab-worker']) evidence(`${id}-failure-${svc}.log`, L.run('docker', ['logs', '--tail', '400', p.container(svc)]).out);
    if (p && down && !KEEP) {
      const d = p.down();
      note(`  cleanup ${p.name}: compose down exit ${d.code}`);
    }
  }
  note(`=== ${id} ${r.status}`);
  writeResults();
}

function writeResults() {
  fs.writeFileSync(path.join(OUT, 'RESULTS.json'), JSON.stringify({ major: MAJOR, images: IMG, peak, results }, null, 2));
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
  const r254 = new Set(p.psql('SELECT name FROM core.migrations').split('\n').filter(Boolean));
  check([...r254].every((x) => NEW_NAMES.includes(x)), "every R254 ledger name is one of NEW's migrations");
  NEWER = NEW_NAMES.filter((x) => !r254.has(x));
  check(NEWER.length === NEW_NAMES.length - 254 && NEWER[0] === 'OutboxClaimIndexes1786721440000' && NEWER[1] === 'RefreshTokenReplacedByIndex1786721450000', `NEW has ${NEWER.length} migration(s) after R254, the first two R256's (${NEWER.slice(0, 2).join(', ')})`);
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
  const lines = [...log.matchAll(/TWENTY_MIGRATE_RESULT (\{.*\})/g)].map((m) => {
    try {
      return JSON.parse(m[1]);
    } catch {
      return null;
    }
  });
  return lines.filter(Boolean);
}

// ------------------------------------------------------------------------------------------------- H83: via 0.6.0
const sameSet = (a, b) => a.length === b.length && [...a].sort().join(',') === [...b].sort().join(',');
/** The upgrade logbook, oldest first: `<workspace or ->|<name>|<status>|<attempt>|<executed_by_version>`. */
const logbook = (p) => p.psql(`SELECT coalesce(workspace_id::text, '-') || '|' || name || '|' || status || '|' || attempt || '|' || executed_by_version FROM core.upgrade_migration ORDER BY created_at, attempt`).split('\n').filter(Boolean);

/** The crewflow_owner password 0.6.0's db-setup keeps in its password file (redacted everywhere; mode (c): the URL's). */
function v060OwnerPassword(p) {
  const r = p.compose(['run', '--rm', '-T', '--no-deps', '--entrypoint', 'cat', 'db-setup', '/run/crewflow/db-target/owner-password'], { timeout: 180_000 });
  const pw = r.code === 0 ? r.stdout.trim() : '';
  return pw ? L.rememberSecret(pw) : undefined;
}

/**
 * H83 (owner decision 2026-12-26, option B): the seeded R254 database -> the PUBLISHED 0.6.0 (the adoption release), with
 * its own files and THE documented command. 0.6.0 applies its 11 migrations after R254 (ledger = the first 265 of this
 * chain), adopts the history (its logbook rows, all executed by 0.6.0), serves, and leaves the seeded data unchanged.
 * Then NEWER = this chain after those 265.
 */
async function to060(p, check, label) {
  const before = facts(p);
  use(p, IMG.v060);
  const d = p.deploy();
  evidence(`${label}-v060-deploy.log`, d.out);
  check(d.code === 0, `deploy of the published 0.6.0 (its own 0afc7651 compose files) on the R254 database: exit ${d.code} after ${Math.round(d.ms / 1000)} s`);
  await p.waitHealthy('rab-api', 600_000);
  await p.waitHealthy('rab-worker', 300_000);
  evidence(`${label}-v060-api.log`, p.logs('rab-api'));
  for (const s of ['rab-api', 'rab-worker']) check(p.inspect(s, '{{.Config.Image}}') === imageRef(IMG.v060), `${s} runs the published 0.6.0`);
  const ledger = p.psql('SELECT name FROM core.migrations').split('\n').filter(Boolean);
  check(sameSet(ledger, NEW_NAMES.slice(0, V060_COUNT)), `0.6.0 applied its ${V060_COUNT - 254} migrations after R254: ledger ${ledger.length} = the first ${V060_COUNT} of NEW's chain (R264 + ${V060_LAST})`);
  const book = logbook(p);
  evidence(`${label}-v060-logbook.txt`, book.join('\n'));
  const instance = book.filter((l) => l.startsWith('-|'));
  check(instance.some((l) => /^-\|0\.6\.0_TypeOrmMigrations\|completed\|\d+\|0\.6\.0$/.test(l)), '0.6.0 recorded 0.6.0_TypeOrmMigrations completed (the adoption release)');
  // Adoption (upgrade-runner.ts afterApply; upgrade-version-check: R254 → adopt, initialName 0.4.0_TypeOrmMigrations) writes
  // exactly ONE is_initial row for the release the database already had, recorded as executed by that release (0.4.0).
  // Every other row is 0.6.0's own. Exact: one initial row with exactly this text, nothing by any other version.
  const INITIAL_ROW = '-|0.4.0_TypeOrmMigrations|completed|1|0.4.0';
  const own = book.filter((l) => l !== INITIAL_ROW);
  check(book.filter((l) => l === INITIAL_ROW).length === 1, `the adoption recorded exactly one initial row (${INITIAL_ROW})`);
  check(own.length > 0 && own.every((l) => l.endsWith('|0.6.0')), `every other logbook row (${own.length}) was executed by 0.6.0`);
  compareFacts(check, before, facts(p), 'after 0.6.0');
  const filePassword = v060OwnerPassword(p);
  check(Boolean(filePassword) && filePassword === p.appPassword && p.ownerLoginWorks(filePassword), "0.6.0's db-setup (mode (c)) stored the hand-made crewflow_owner password unchanged in its password file, and it logs in");
  p.ownerPassword = filePassword || p.appPassword;
  NEWER = NEW_NAMES.slice(V060_COUNT);
  check(NEWER.includes(R284_LAST), `NEW applies ${NEWER.length} migration(s) after 0.6.0, through 0.7.0's boundary ${R284_LAST} and on`);
  return before;
}

/**
 * H83: the backup the real 0.7.0 HwsCutover requires before NEW (runbook §4.7: stop the API and the Worker, pg_dump, restore
 * check, marker.json); test SQL of owner review §118 / queue H94. CREWFLOW_HWS_CUTOVER_BACKUP_DIR then points at it for NEW.
 */
function cutoverBackup(p, check, label) {
  const stop = p.compose(['stop', 'rab-worker', 'rab-api'], { timeout: 300_000 });
  check(stop.code === 0, 'runbook §4.7: rab-api and rab-worker stopped for the backup');
  const b = L.takeCutoverBackup(p, path.join(OUT, `backup-${p.name}`), { ownerPassword: p.ownerPassword });
  evidence(`${label}-backup.txt`, [JSON.stringify({ ...b.marker, sha256: b.marker.sha256 }, null, 2), `pg_restore exit ${b.restoreCode}`, ...b.counts.map((c) => c.join('|'))].join('\n'));
  check(b.marker.restoreVerified, `backup: pg_dump custom (${b.marker.sizeBytes} bytes) restored into a scratch database (exit ${b.restoreCode}) with the same row counts in ${b.counts.length} seeded tables; scratch database dropped`);
  p.backupDir = b.dir;
  return b;
}

/** H83 (#425): the 23 core copies' row counts and the cutover state per workspace, reported (not asserted) after NEW. */
function reportCutover(p, check, n, label) {
  const counts = CORE_COPIES.map((t) => `${t}=${p.psql(`SELECT count(*) FROM core.${t}`)}`);
  const states = p.psql('SELECT workspace_id || \'|\' || state FROM core.hws_cutover_state ORDER BY 1').split('\n').filter(Boolean);
  const registry = p.psql("SELECT workspace_id || '|' || status || '|' || module_version FROM core.workspace_schema_registry ORDER BY 1").split('\n').filter(Boolean);
  evidence(`${label}-cutover-report.txt`, ['core copies:', ...counts, 'hws_cutover_state:', ...states, 'workspace_schema_registry:', ...registry].join('\n'));
  n(`the 23 core copies after NEW: ${counts.join(', ')}`);
  n(`cutover state per workspace: ${states.join(', ') || '(none)'}; registry: ${registry.join(', ') || '(none)'}`);
  return { counts, states, registry };
}

/** H83: NEW's API log and logbook show the phased start over the never-published 0.7.0. */
function checkPhased(p, check, al) {
  check(al.includes(`phased start over the never-published 0.7.0: migrations up to ${R284_LAST} (R284)`), `NEW decided a phased start: migrations up to ${R284_LAST} (R284), then 0.7.0's steps, then the rest`);
  const book = logbook(p).filter((l) => l.startsWith('-|'));
  const ok = (name) => book.some((l) => l.startsWith(`-|${name}|completed|`) && l.endsWith(`|${CODE_VERSION}`));
  check(ok('0.7.0_TypeOrmMigrations') && ok('0.7.0_HwsCutover_1786721540100'), `0.7.0's steps completed under their own names, executed by ${CODE_VERSION} (0.7.0_TypeOrmMigrations, 0.7.0_HwsCutover_1786721540100)`);
  check(ok(`${CODE_VERSION}_TypeOrmMigrations`), `${CODE_VERSION}_TypeOrmMigrations completed after them`);
  check(!book.some((l) => l.endsWith('|0.7.0')), 'no logbook row executed by 0.7.0 (it was never published)');
}

// ------------------------------------------------------------------------------------------------------------- main
async function main() {
  L.newSecrets();
  const stopSampler = startPeakSampler();
  note(`PostgreSQL ${process.env.DOT_PG_IMAGE}; PREV ${imageRef(IMG.prev)}; NEW ${imageRef(IMG.next)}; control ${IMG.control ? imageRef(IMG.control) : '(not set)'}`);

  // ---------------------------------------------------------------------------------------------------------------- U1
  const u1 = project('u1');
  await step('U1', `seed-then-upgrade R254 -> published 0.6.0 -> NEW (phased over 0.7.0, real HWS cutover from a verified backup): floor passes, data intact, RLS holds; [control refuses]; ${U1_ROLLBACK === 'restore' ? 'restoring the backup brings 0.6.0 back' : U1_ROLLBACK === 'image' ? 'rollback is AHEAD and serves' : 'no rollback step'}`, async (check, n) => {
    await freshSeeded(u1, check);
    const before = facts(u1);
    evidence('U1-facts-before.txt', before.lines.join('\n'));
    rlsCheck(u1, check, 'before');
    if (IMG.control) {
      u1.setShortHealth(true);
      use(u1, IMG.control);
      const since = L.watchEvents(u1.name); // live stream: the daemon's replay buffer overflows on a busy host
      const d = u1.deploy(900_000);
      evidence('U1-control-deploy.log', d.out);
      check(d.code !== 0, `RED CONTROL (N1 image ${IMG.control.slice(0, 19)}…): the deploy FAILS on the seeded R254 database (exit ${d.code})`);
      const al = u1.logs('rab-api');
      evidence('U1-control-api.log', al);
      check(/UnapprovedProductionMigrationError/.test(al) && /"exitCode":65/.test(al), 'RED CONTROL: N1 refused (UnapprovedProductionMigrationError, exit 65): the SU-01 outage this item removes');
      check(u1.neverStarted('rab-worker'), 'RED CONTROL: the Worker was never started');
      check(!u1.events(since, L.nowS() + 1).some((e) => e.service === 'rab-worker' && e.action === 'start'), 'RED CONTROL: no rab-worker start event');
      check(u1.psql('SELECT count(*) FROM core.migrations') === '254', 'RED CONTROL: nothing applied (254)');
      u1.setShortHealth(false);
    } else n('red control skipped (DOT_CONTROL_DIGEST not set)');
    await to060(u1, check, 'U1');
    const backup = cutoverBackup(u1, check, 'U1');
    use(u1, IMG.next);
    const since = L.watchEvents(u1.name); // live stream: the daemon's replay buffer overflows on a busy host
    const d = u1.deploy();
    evidence('U1-new-deploy.log', d.out);
    check(d.code === 0, `deploy of NEW on the seeded 0.6.0 database: exit ${d.code} after ${Math.round(d.ms / 1000)} s`);
    await u1.waitHealthy('rab-api', 300_000);
    await u1.waitHealthy('rab-worker', 300_000);
    const al = u1.logs('rab-api');
    evidence('U1-new-api.log', al);
    evidence('U1-new-worker.log', u1.logs('rab-worker'));
    check(al.includes(`upgrade floor: upgrade floor passed: the ledger contains R264; ${NEWER.length} migration(s) to apply`), `the API log shows the floor admitting the 0.6.0 ledger as R264 + 1 (${NEWER.length} to apply)`);
    checkPhased(u1, check, al);
    check(/fresh install not proven/.test(al), 'the database was NOT a fresh install (tenant rows exist)');
    const res = migrateResult(al).pop() || {};
    check(res.exitCode === 0 && res.state === 'CHAIN-PARTIAL' && JSON.stringify(res.applied) === JSON.stringify(NEWER), `migrate result: exit ${res.exitCode}, ${res.state}, applied ${JSON.stringify(res.applied)}`);
    check(al.includes(`entity-cache epoch bumped after ${NEWER.length} applied migration`), 'the allow-listed entity-cache epoch bump ran once after the applying run');
    check(u1.psql('SELECT count(*) FROM core.migrations') === TOTAL, `ledger ${V060_COUNT} -> ${TOTAL}`);
    check(u1.psql('SELECT name FROM core.migrations ORDER BY name').split('\n').filter(Boolean).join(',') === [...NEW_NAMES].sort().join(','), "the ledger holds exactly NEW's migrations");
    const evs = u1.events(since, L.nowS() + 1);
    evidence('U1-new-events.txt', L.fmtEvents(evs));
    const apiHealthy = evs.find((e) => e.action.startsWith('health_status: healthy') && e.service === 'rab-api');
    const workerStart = evs.filter((e) => e.action === 'start' && e.service === 'rab-worker').pop();
    check(Boolean(apiHealthy && workerStart && apiHealthy.t < workerStart.t), `the NEW API was healthy ${apiHealthy ? L.iso(apiHealthy.t) : '?'} BEFORE the NEW Worker started ${workerStart ? L.iso(workerStart.t) : '?'}`);
    for (const s of ['rab-api', 'rab-worker']) check(u1.inspect(s, '{{.Config.Image}}') === imageRef(IMG.next), `${s} runs NEW`);
    const after = facts(u1);
    evidence('U1-facts-after.txt', after.lines.join('\n'));
    compareFacts(check, before, after, 'after the upgrade');
    rlsCheck(u1, check, 'after the upgrade');
    const hz = u1.readyz();
    check(hz.code === 0 && /"upgradeFailed":\s*false/.test(hz.body), `/readyz upgradeFailed:false (${hz.body.slice(0, 120)})`);
    reportCutover(u1, check, n, 'U1');
    if (U1_ROLLBACK === 'off') {
      n('no rollback step (DOT_U1_ROLLBACK=off; queue H94)');
      comparatorSelfCheck(u1, check, before);
      return;
    }
    if (U1_ROLLBACK === 'restore') {
      // Queue H94 option (b): after the cutover an image older than 0.7.0 would serve the frozen core copies, so undoing
      // the release is restoring the backup (RELEASE-NOTES-0.7.0.md), then the previous release serves it.
      const stop = u1.compose(['stop', 'rab-worker', 'rab-api'], { timeout: 300_000 });
      check(stop.code === 0, 'undo: rab-api and rab-worker stopped');
      const r = L.restoreCutoverBackup(u1, backup.dir);
      evidence('U1-restore.log', r.out);
      check(r.code === 0, `undo: the backup restored (DROP DATABASE crewflow WITH (FORCE), pg_restore --create: exit ${r.code})`);
      check(sameSet(u1.psql('SELECT name FROM core.migrations').split('\n').filter(Boolean), NEW_NAMES.slice(0, V060_COUNT)), `undo: the ledger is 0.6.0's again (${V060_COUNT})`);
      check(!logbook(u1).some((l) => !l.endsWith('|0.6.0')), "undo: the logbook is 0.6.0's again (no row of NEW)");
      // Roles are cluster-wide (not in the dump): crewflow_owner keeps the one hand-made password, which 0.6.0's db-setup
      // (mode (c), the same compose.env as before NEW) checks again and copies into its password file.
      use(u1, IMG.v060);
      const dd = u1.deploy();
      evidence('U1-restore-v060-deploy.log', dd.out);
      check(dd.code === 0, `undo: the published 0.6.0 deploys on the restored database: exit ${dd.code}`);
      await u1.waitHealthy('rab-api', 600_000);
      await u1.waitHealthy('rab-worker', 300_000);
      const vl = u1.logs('rab-api');
      evidence('U1-restore-v060-api.log', vl);
      for (const s of ['rab-api', 'rab-worker']) check(u1.inspect(s, '{{.Config.Image}}') === imageRef(IMG.v060), `undo: ${s} runs the published 0.6.0`);
      compareFacts(check, before, facts(u1), 'after the restore');
      check(v060OwnerPassword(u1) === u1.appPassword && u1.ownerLoginWorks(u1.appPassword), 'undo: the same hand-made crewflow_owner password logs in');
      rlsCheck(u1, check, 'after the restore');
      comparatorSelfCheck(u1, check, before);
      return;
    }
    // DOT_U1_ROLLBACK=image (pre-H83): rollback to PREV with the same command: AHEAD, serves, data unchanged.
    use(u1, IMG.prev);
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
  await step('U2', 'older and holed histories are refused (65, restart loop, nothing applied, Worker never started); a repaired ledger then upgrades', async (check, n) => {
    await freshSeeded(u2, check);
    // H83: on the published 0.6.0's ledger (265), cut back to 250: older than every supported release (R254).
    await to060(u2, check, 'U2');
    cutoverBackup(u2, check, 'U2');
    const cut = V060_COUNT - 250;
    const removed = u2.psql(`DELETE FROM core.migrations WHERE id IN (SELECT id FROM core.migrations ORDER BY timestamp DESC, id DESC LIMIT ${cut}) RETURNING name || '|' || timestamp`).split('\n');
    n(`removed the last ${cut} ledger rows of 0.6.0's ledger (an older history than R254): ${removed.map((x) => x.split('|')[0]).join(', ')}`);
    const before = facts(u2);
    u2.setShortHealth(true); // the refusal is reported in about a minute (the fresh install above used the production window)
    use(u2, IMG.next);
    const d = u2.deploy(900_000);
    evidence('U2-older-deploy.log', d.out);
    check(d.code !== 0, `deploy of NEW on the older history FAILS (exit ${d.code}): compose reports the unhealthy API`);
    await L.waitFor('a second refusal (restart loop)', () => (u2.logs('rab-api').match(/UnsupportedUpgradeStartError/g) || []).length >= 4, 240_000, 5000);
    let al = u2.logs('rab-api');
    evidence('U2-older-api.log', al);
    check(/older than every supported release/.test(al) && migrateResult(al).length >= 1 && migrateResult(al).every((r) => r.exitCode === 65 && r.serve === false), `refused with UnsupportedUpgradeStartError, every attempt (${migrateResult(al).length}) exit 65, serve:false (fail closed under continue)`);
    check(Number(u2.health('rab-api').split('|')[3]) >= 1, `the API is in its restart loop (${u2.health('rab-api')})`);
    check(u2.neverStarted('rab-worker'), 'the Worker was never started');
    check(u2.psql('SELECT count(*) FROM core.migrations') === '250', 'nothing applied (250 ledger rows)');
    compareFacts(check, before, facts(u2), 'after the refusal');
    // The restart loop re-reads the ledger: a hole is refused too.
    // One transaction: the loop must never see plain R254 in between (it would upgrade).
    const values = removed.map((row) => {
      const [name, ts] = row.split('|');
      if (!/^[A-Za-z0-9]+$/.test(name) || !/^\d{13}$/.test(ts)) throw new Error('unexpected ledger row');
      return `(${ts}, '${name}')`;
    });
    // H83: the hole is R256's first migration, OutboxClaimIndexes1786721440000, missing while every later 0.6.0 row is back.
    const HOLE = 'OutboxClaimIndexes1786721440000';
    if (!removed.some((x) => x.startsWith(`${HOLE}|`))) throw new Error(`${HOLE} is not among the removed rows`);
    u2.psql(`INSERT INTO core.migrations (timestamp, name) VALUES ${values.filter((v) => !v.includes(`'${HOLE}'`)).join(', ')}`);
    await L.waitFor('the hole refusal', () => /not contiguously/.test(u2.logs('rab-api')), 300_000, 5000);
    check(u2.psql('SELECT count(*) FROM core.migrations') === String(V060_COUNT - 1), `hole (${HOLE} missing, every later 0.6.0 row recorded): refused, nothing applied (${V060_COUNT - 1} rows)`);
    check(u2.neverStarted('rab-worker'), 'the Worker is still not started');
    // Repair: the row of the migration 0.6.0 really applied (its indexes exist) goes back; the same restarting container
    // upgrades (the phased start); the Worker starts on the next documented command.
    check(u2.psql(`SELECT indisvalid FROM pg_index WHERE indexrelid = to_regclass('core.email_outbox_claim_idx')`) === 't', `${HOLE}'s index exists (0.6.0 applied it): the repair restores its ledger row`);
    u2.psql(`INSERT INTO core.migrations (timestamp, name) VALUES ${values.filter((v) => v.includes(`'${HOLE}'`)).join(', ')}`);
    await u2.waitHealthy('rab-api', 400_000);
    check(u2.psql('SELECT count(*) FROM core.migrations') === TOTAL, `after the ledger repair the restarting API applied NEW's migrations (${TOTAL}) and became healthy`);
    check(u2.neverStarted('rab-worker'), 'SU-02: the Worker stays not started until the next `up -d` (compose had already reported the failure)');
    const up = u2.compose(['up', '-d'], { timeout: 600_000 });
    evidence('U2-up-again.log', up.out);
    await u2.waitHealthy('rab-worker', 300_000);
    check(!u2.neverStarted('rab-worker'), `the next \`docker compose up -d\` (exit ${up.code}) started the Worker`);
    al = u2.logs('rab-api');
    evidence('U2-api-final.log', al);
  }, u2);

  // ---------------------------------------------------------------------------------------------------------------- U8
  // Owner decision H34 (c), 2026-12-24: R254 -> NEW directly is not an upgrade path. Only 0.6.0 adopts a history without
  // logbook rows (upgrade-version.ts ADOPTION_RELEASE_VERSION), and each later minor accepts only its listed previous
  // versions, so NEW refuses the seeded R254 database: exit 65, nothing applied, the ledger and the data unchanged.
  const u8 = project('u8');
  await step('U8', `R254 -> NEW (${CODE_VERSION}) directly is refused: UpgradeVersionTooOldError, exit 65, nothing applied, the ledger and the data unchanged, the Worker never started`, async (check) => {
    await freshSeeded(u8, check);
    const before = facts(u8);
    const ledgerBefore = u8.psql('SELECT name FROM core.migrations ORDER BY name');
    u8.setShortHealth(true); // the refusal is reported in about a minute (the fresh install above used the production window)
    use(u8, IMG.next);
    const since = L.watchEvents(u8.name); // live stream: the daemon's replay buffer overflows on a busy host
    const d = u8.deploy(900_000);
    evidence('U8-deploy.log', d.out);
    check(d.code !== 0, `deploy of NEW directly on the seeded R254 database FAILS (exit ${d.code}): compose reports the unhealthy API`);
    await L.waitFor('a second refusal (restart loop)', () => (u8.logs('rab-api').match(/UpgradeVersionTooOldError/g) || []).length >= 4, 240_000, 5000);
    const al = u8.logs('rab-api');
    evidence('U8-api.log', al);
    const esc = CODE_VERSION.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    check(
      new RegExp(`UpgradeVersionTooOldError: refusing to upgrade this database to ${esc}: only 0\\.6\\.0 adopts a database without logbook rows`).test(al),
      `refused by the previous-version check: "refusing to upgrade this database to ${CODE_VERSION}: only 0.6.0 adopts a database without logbook rows"`,
    );
    check(/Nothing was applied/.test(al), 'the refusal says nothing was applied');
    const attempts = migrateResult(al);
    check(
      attempts.length >= 1 && attempts.every((r) => r.exitCode === 65 && r.serve === false && Array.isArray(r.applied) && r.applied.length === 0),
      `every attempt (${attempts.length}) exit 65, serve:false, applied [] (${JSON.stringify(attempts.map((r) => [r.exitCode, r.serve, (r.applied || []).length]))})`,
    );
    check(/REFUSED - the schema is behind this code \(exit 65\)/.test(al), 'api-prestart: REFUSED - the schema is behind this code (exit 65)');
    check(Number(u8.health('rab-api').split('|')[3]) >= 1, `the API is in its restart loop (${u8.health('rab-api')})`);
    check(!u8.health('rab-api').startsWith('healthy|'), `the API never serves (${u8.health('rab-api')})`);
    check(u8.neverStarted('rab-worker'), 'the Worker was never started');
    check(!u8.events(since, L.nowS() + 1).some((e) => e.service === 'rab-worker' && e.action === 'start'), 'no rab-worker start event');
    check(u8.psql('SELECT count(*) FROM core.migrations') === '254', 'nothing applied (254 ledger rows)');
    check(u8.psql('SELECT name FROM core.migrations ORDER BY name') === ledgerBefore, 'the ledger is unchanged, name for name');
    compareFacts(check, before, facts(u8), 'after the refusal');
    rlsCheck(u8, check, 'after the refusal');
  }, u8);

  // ---------------------------------------------------------------------------------------------------------------- U3
  const u3 = project('u3');
  /**
   * H83: after the published 0.6.0 the first migration NEW applies OUTSIDE a transaction is LoadTestListIndexes1786724310000
   * (one CREATE INDEX CONCURRENTLY on core.email_outbox; none lies below 0.7.0's boundary), so the crash lands in the
   * phased start's third phase: the migrations up to the boundary and 0.7.0's steps (the real cutover) are done and
   * recorded, the rest is not. The lock holder is the #475 helper with core.email_outbox (owner review §118 / queue H94).
   */
  const CRASH_MIGRATION = 'LoadTestListIndexes1786724310000';
  const CRASH_INDEX = 'email_outbox_attachment_file_idx';
  await step('U3', `crash in the middle of the upgrade (API SIGKILLed inside the transaction=false ${CRASH_MIGRATION}, after the 0.7.0 steps of the phased start), then resume`, async (check, n) => {
    await freshSeeded(u3, check);
    const before = facts(u3);
    await to060(u3, check, 'U3');
    cutoverBackup(u3, check, 'U3');
    check(NEWER.includes(CRASH_MIGRATION) && NEWER.indexOf(CRASH_MIGRATION) > NEWER.indexOf(R284_LAST), `${CRASH_MIGRATION} is one of NEW's migrations after 0.6.0, after 0.7.0's boundary`);
    const holder = await u3.holdLock('LOCK TABLE core.email_outbox IN SHARE MODE');
    n(`lock holder pid ${holder.pid}: core.email_outbox SHARE (blocks the CREATE INDEX CONCURRENTLY of ${CRASH_MIGRATION} for up to its 60 s lock_timeout)`);
    use(u3, IMG.next);
    const dep = u3.deployAsync();
    try {
      await L.waitFor(`the API migrate child to block on ${CRASH_INDEX}`, () => u3.psql(`SELECT count(*) FROM pg_stat_activity WHERE wait_event_type = 'Lock' AND query ILIKE 'CREATE INDEX CONCURRENTLY%${CRASH_INDEX}%'`) === '1', 900_000, 1000); // db-setup, the migrations up to the boundary and the cutover run first
      check(true, `the migrate child is inside ${CRASH_MIGRATION}, waiting for its index`);
      check(u3.neverStarted('rab-worker'), 'Worker waiting: the new Worker is not started while the API migrates');
      check(u3.psql(`SELECT string_agg(name || '=' || status, ',' ORDER BY name) FROM core.upgrade_migration WHERE workspace_id IS NULL AND name LIKE '0.7.0\\_%'`).split(',').every((x) => x.endsWith('=completed')), "the phased start's 0.7.0 steps are already recorded completed (phase 2 done)");
      const k = L.run('docker', ['kill', '--signal', 'KILL', u3.container('rab-api')]);
      check(k.code === 0, 'SIGKILL of the rab-api container mid-migration');
      await holder.release();
      await L.waitFor('the killed session to end', () => u3.psql(`SELECT count(*) FROM pg_locks WHERE locktype = 'advisory' AND granted AND ((classid::bigint << 32) | objid::bigint) = ${L.MIGRATION_LOCK_KEY_SQL}`) === '0', 60_000, 1000);
      check(true, 'the killed migration session ended and released the migration lock');
      check(!u3.health('rab-api').startsWith('healthy') && u3.inspect('rab-api', '{{.State.Status}}') === 'exited', `the killed API stays down (${u3.health('rab-api')}): no restart behind the test's back`);
      const at = u3.psql(`SELECT (SELECT count(*) FROM core.migrations WHERE name = '${CRASH_MIGRATION}') || '|' || coalesce((SELECT indisvalid::text FROM pg_index WHERE indexrelid = to_regclass('core.${CRASH_INDEX}')), 'absent')`);
      check(/^0\|(absent|false)$/.test(at), `just after the kill: no ledger row for ${CRASH_MIGRATION}, its index absent or INVALID (${at})`);
      const ledger = u3.psql('SELECT name FROM core.migrations').split('\n').filter(Boolean);
      check(ledger.includes(R284_LAST) && !ledger.includes(CRASH_MIGRATION) && ledger.length < Number(TOTAL), `the ledger holds the migrations up to the boundary, not ${CRASH_MIGRATION} (${ledger.length} rows)`);
    } finally {
      await holder.release().catch(() => undefined);
    }
    const dr = await dep.done;
    evidence('U3-deploy.log', dr.out);
    n(`the interrupted deploy command ended with exit ${dr.code}`);
    const up = u3.deploy();
    evidence('U3-resume-deploy.log', up.out);
    check(up.code === 0, `the documented command again resumes: exit ${up.code}`);
    await u3.waitHealthy('rab-api', 300_000);
    await u3.waitHealthy('rab-worker', 300_000);
    check(u3.psql('SELECT count(*) FROM core.migrations') === TOTAL, `resumed: ledger ${TOTAL}`);
    check(u3.psql(`SELECT coalesce((SELECT indisvalid::text FROM pg_index WHERE indexrelid = to_regclass('core.${CRASH_INDEX}')), 'absent')`) === 'true', `${CRASH_INDEX} VALID (no INVALID leftover)`);
    check(u3.psql(`SELECT count(*) - count(DISTINCT name) FROM core.migrations`) === '0', 'no migration recorded twice');
    const al = u3.logs('rab-api');
    evidence('U3-api.log', al);
    // The same container restarted: its log holds the interrupted start too (one phased decision), never a second one.
    check((al.match(/phased start over the never-published 0\.7\.0/g) || []).length <= 1, 'the resumed start is an ordinary one: 0.7.0 was complete (at most one phased decision in the log: the interrupted start)');
    compareFacts(check, before, facts(u3), 'after the crash and resume');
  }, u3);

  // ---------------------------------------------------------------------------------------------------------- U4 + U5
  const u4 = project('u4');
  /**
   * OWNER-DB-ULTIMATE Part B3 (e0c07a666; owner decision H31, 2026-12-23, BUG-010): a failed upgrade migration refuses the
   * start (exit 66, serve:false) and the next start retries it; the C3 "continue, exit 70, serve degraded" rule is retired.
   * `probe` is the failing probe image; `name` its migration. Returns the API log of the refused attempts.
   */
  async function refusedProbeUpgrade(p, check, probe, name, label) {
    p.setShortHealth(true); // the refusal is reported in about a minute, not after the production 900 s window
    use(p, probe);
    const d = p.deploy(900_000);
    evidence(`${label}-deploy.log`, d.out);
    check(d.code !== 0, `deploy of NEW+${name.replace(/\d+$/, '')} FAILS (exit ${d.code}): compose reports the unhealthy API`);
    await L.waitFor(`the ${name} refusal`, () => migrateResult(p.logs('rab-api')).some((r) => r.failedMigration === name), 900_000, 5000); // H83: the first attempt runs the phased start (real cutover) first
    const al = p.logs('rab-api');
    evidence(`${label}-api.log`, al);
    const res = migrateResult(al);
    check(res.length >= 1 && res.every((r) => r.exitCode === 66 && r.serve === false && r.failedMigration === name && r.outcome === 'migrationFailed'), `every attempt (${res.length}) refused: exit 66, serve:false, failed ${name} (${res.map((r) => `${r.exitCode}/${r.serve}/${r.failedMigration}`).join(', ')})`);
    check(/REFUSED - a migration failed: the API does not start/.test(al), 'the API refused to start (B3): it never serves after a failed migration');
    check(!p.health('rab-api').startsWith('healthy|'), `the API is not healthy (${p.health('rab-api')})`);
    check(p.neverStarted('rab-worker'), 'the NEW Worker was never started');
    check(p.psql(`SELECT count(*) FROM core.migrations WHERE name LIKE 'DotProbe%'`) === '0', 'the failed probe is not recorded');
    return al;
  }
  /** NEW without the probe: the next start finds the database CURRENT, serves, and the Worker starts. */
  async function newAfterProbe(p, check, label) {
    p.setShortHealth(false);
    use(p, IMG.next);
    const r = p.deploy();
    evidence(`${label}-new-deploy.log`, r.out);
    check(r.code === 0, `NEW (the probe removed): exit ${r.code}`);
    await p.waitHealthy('rab-api', 300_000);
    await p.waitHealthy('rab-worker', 300_000);
    const last = migrateResult(p.logs('rab-api')).pop() || {};
    check(last.exitCode === 0 && last.state === 'CURRENT' && last.serve === true, `NEW: the database is CURRENT (${last.state}, exit ${last.exitCode}, serve ${last.serve})`);
    check(p.psql('SELECT count(*) FROM core.migrations') === TOTAL, `ledger ${TOTAL}, the probe not recorded`);
    check(/"upgradeFailed":\s*false/.test(p.readyz().body), 'NEW: /readyz upgradeFailed:false');
  }

  await step('U4', 'a failed TRANSACTIONAL upgrade migration (B3): exit 66, the API never serves, the Worker never starts, the probe not recorded, data intact; NEW then CURRENT', async (check) => {
    await freshSeeded(u4, check);
    await to060(u4, check, 'U4');
    cutoverBackup(u4, check, 'U4');
    const before = facts(u4);
    const al = await refusedProbeUpgrade(u4, check, IMG.probeFail, 'DotProbeFail1786799990001', 'U4');
    check(/upgrade floor passed: the ledger contains R264/.test(al), "the floor admitted 0.6.0's ledger (R264 + 1)");
    check(/phased start over the never-published 0\.7\.0/.test(al), 'the probe image (NEW + the failing probe) decided the phased start; the probe fails after 0.7.0\'s steps');
    // TypeORM applies the pending migrations in order, each in its own transaction, and stops at the first failure: NEW's
    // real migrations (all older than the probe) were applied and recorded before the probe failed.
    check(u4.psql(`SELECT count(*) FROM core.migrations WHERE name IN (${NEWER.map((x) => `'${x}'`).join(', ')})`) === String(NEWER.length), `NEW's ${NEWER.length} real migrations were applied (and recorded) before the probe failed`);
    compareFacts(check, before, facts(u4), 'after the failed upgrade');
    await newAfterProbe(u4, check, 'U4');
  }, u4, { down: Boolean(ONLY.length) && !ONLY.includes('U5') }); // U5 continues on this stack; tear it down here only when U5 will not run

  await step('U5', 'a failed NON-transactional migration (B3): exit 66, never serves; its committed first step stays, the probe is not recorded; NEW then CURRENT', async (check) => {
    if (!u4.inspect('rab-api', '{{.Id}}')) {
      await freshSeeded(u4, check);
      await to060(u4, check, 'U5');
      cutoverBackup(u4, check, 'U5');
    }
    const before = facts(u4);
    await refusedProbeUpgrade(u4, check, IMG.probePartial, 'DotProbePartial1786799990002', 'U5');
    check(u4.psql(`SELECT indisvalid FROM pg_index WHERE indexrelid = to_regclass('core.dot_probe_partial_idx')`) === 't', 'partial DDL: the probe\'s committed first step (dot_probe_partial_idx) exists without a ledger row');
    compareFacts(check, before, facts(u4), 'after the partial failure');
    await newAfterProbe(u4, check, 'U5');
  }, u4);

  // ---------------------------------------------------------------------------------------------------------------- U6
  const u6 = project('u6', { shortHealth: true });
  await step('U6', 'a FOREIGN database is refused (67), nothing created, the Worker never started', async (check) => {
    use(u6, IMG.next);
    const pg = u6.compose(['up', '-d', '--wait', L.DB_SERVICE], { timeout: 300_000 });
    check(pg.code === 0, `db up (exit ${pg.code})`);
    u6.psql(`CREATE TABLE public.not_crewflow (id int); INSERT INTO public.not_crewflow VALUES (1);`);
    const d = u6.deploy(900_000);
    evidence('U6-deploy.log', d.out);
    check(d.code !== 0, `deploy of NEW on a foreign database FAILS (exit ${d.code})`);
    const al = u6.logs('rab-api');
    evidence('U6-api.log', al);
    check(/state FOREIGN/.test(al) && /DatabaseStateError/.test(al) && migrateResult(al).length >= 1 && migrateResult(al).every((r) => r.exitCode === 67), `classified FOREIGN, refused with DatabaseStateError, every attempt (${migrateResult(al).length}) exit 67`);
    check(u6.psql(`SELECT count(*) FROM pg_namespace WHERE nspname = 'core'`) === '0', 'nothing created (no core schema)');
    check(u6.psql('SELECT count(*) FROM public.not_crewflow') === '1', 'the foreign table is untouched');
    check(u6.neverStarted('rab-worker'), 'the Worker was never started');
  }, u6);

  // ---------------------------------------------------------------------------------------------------------------- U7
  const u7 = project('u7');
  await step('U7', 'two migrate children race for the lock on a seeded 0.6.0 database (R254 -> published 0.6.0): one applies NEW\'s migrations after 0.6.0 (the phased start), the other waits and finds CURRENT', async (check, n) => {
    await freshSeeded(u7, check);
    await to060(u7, check, 'U7');
    cutoverBackup(u7, check, 'U7');
    const stop = u7.compose(['stop', 'rab-worker', 'rab-api'], { timeout: 300_000 });
    check(stop.code === 0, 'rab-api and rab-worker stopped (the race is between two one-off migrate children)');
    use(u7, IMG.next);
    const pull = u7.compose(['pull', 'rab-api', 'db-setup'], { timeout: 600_000 });
    check(pull.code === 0, 'NEW pulled');
    // Owner decision 2026-11-18: the one-off rab-api reads PG_DATABASE_URL from compose.env directly; NEW's db-setup runs
    // once first, as a deploy would (it finds crewflow_owner's password logs in and changes nothing but CREATEROLE's mark).
    const setup = u7.compose(['run', '--rm', '-T', '--no-deps', 'db-setup'], { timeout: 300_000 });
    evidence('U7-db-setup.log', setup.out);
    check(setup.code === 0, `NEW's db-setup (one-off): exit ${setup.code} (it sets crewflow_owner's password to compose.env's: 0.6.0's random one does not log in with it; no file written)`);
    const holder = await u7.holdLock(`SELECT pg_advisory_lock(${L.MIGRATION_LOCK_KEY_SQL})`);
    const child = () => u7.composeAsync(['run', '--rm', '-T', '--no-deps', 'rab-api', 'node', 'packages/rab-server/dist/database/typeorm/scripts/migrate/twenty/twenty-migrate.js']);
    const c1 = child();
    const c2 = child();
    try {
      await L.waitFor('both children to wait for the lock', () => (c1.output().match(/taking the migration lock/g) || []).length + (c2.output().match(/taking the migration lock/g) || []).length >= 2, 240_000, 2000);
      check(true, 'both children are waiting on the migration advisory lock');
    } finally {
      await holder.release();
    }
    const [r1, r2] = await Promise.all([c1.done, c2.done]);
    evidence('U7-child-1.log', r1.out);
    evidence('U7-child-2.log', r2.out);
    const a = migrateResult(r1.out).pop() || {};
    const b = migrateResult(r2.out).pop() || {};
    n(`child 1: exit ${r1.code} applied ${JSON.stringify(a.applied)} state ${a.state}; child 2: exit ${r2.code} applied ${JSON.stringify(b.applied)} state ${b.state}`);
    check(r1.code === 0 && r2.code === 0, 'both children exit 0');
    const applied = [a.applied || [], b.applied || []].sort((x, y) => y.length - x.length);
    check(JSON.stringify(applied[0]) === JSON.stringify(NEWER) && applied[1].length === 0, `exactly one applied NEW's ${NEWER.length} migrations after 0.6.0; the other applied nothing`);
    check([a.state, b.state].sort().join(',') === 'CHAIN-PARTIAL,CURRENT', `the second found the database CURRENT after waiting (${a.state}, ${b.state})`);
    check(u7.psql(`SELECT count(*) || '|' || count(DISTINCT name) FROM core.migrations`) === `${TOTAL}|${TOTAL}`, `ledger ${TOTAL}, no duplicate rows`);
  }, u7);

  stopSampler();
  note(`peak of this run's running containers: ${peak.count} at ${peak.at} (${peak.names.join(', ')})`);
  writeResults();
  const summary = [
    `# Upgrade-with-data tests, PostgreSQL ${MAJOR}`,
    '',
    `PREV \`${imageRef(IMG.prev)}\`, published 0.6.0 \`${imageRef(IMG.v060)}\`, NEW \`${imageRef(IMG.next)}\`; U1 rollback mode ${U1_ROLLBACK}; command \`docker compose pull && docker compose up -d\``,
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
  process.exitCode = results.length > 0 && results.some((r) => r.status === 'PASS') && results.every((r) => r.status === 'PASS' || r.status === 'N/A') && peak.count <= MAX_CONTAINERS ? 0 : 1;
}

main().catch((e) => {
  console.error(L.redact(e && e.stack ? e.stack : String(e)));
  for (const p of projects) if (!KEEP) p.down();
  process.exit(1);
});
