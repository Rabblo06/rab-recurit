'use strict';
/**
 * UPGRADE LOGBOOK REAL-CONTAINER TESTS (OWNER-DB-ULTIMATE.md Part B, TEST-ONLY; agent "B2 tests").
 *
 * The production compose files unchanged, THE documented command `docker compose pull && docker compose up -d`, a SEEDED
 * database, one PostgreSQL major per run (16, 17 or 18). The machinery (projects, secrets, psql as the superuser and as
 * crewflow_owner, a lock holder) is agent A2's `../deploy-order-tests/upgrade-lib.cjs`, required read-only, and so are its
 * `seed-organisations.sql` and `data-facts.sql` (read through Project.psqlFile, which resolves them in that folder).
 *
 *   ULT_REPOSITORY=127.0.0.1:<port>/adolphus             a LOCAL registry (never Docker Hub)
 *   ULT_R254_DIGEST=sha256:…    R254 = 0.4.0 (adolphus:cd7c7e32), re-pushed locally
 *   ULT_R256_DIGEST=sha256:…    R256 = 0.5.0 (0e0a6edd), re-pushed locally
 *   ULT_NEW_DIGEST=sha256:…     the image under test (B1's deploy/upgrade-ledger, 0.6.0), built locally
 *   ULT_PROBE_FAIL_DIGEST=sha256:…  NEW + DotProbeFail1786799990001 (deploy-order-tests/probe/build-probe-images.cjs, unchanged)
 *   ULT_PG_IMAGE=postgres@sha256:…  ULT_REDIS_IMAGE=redis@sha256:…  [ULT_PG15_IMAGE=postgres@sha256:… for L10b]
 *     node packages/rab-docker/upgrade-ledger-tests/run-upgrade-ledger-tests.cjs <16|17|18> <out-dir> [--only=L1,L3] [--keep]
 *   [ULT_PROJECT_PREFIX=cf-b2tests]  project names <prefix>-pg<major>-<case>; <out-dir> OUTSIDE the repository (per-run secrets).
 *
 * H250 (owner 2027-01-02 05:55, the ONE db-setup job): NEW's migrations run in db-setup (the only service with the admin
 * URL; here the bundled superuser), so every migrate result line and every refusal of a NEW image is in db-setup's log and
 * is its exit code; db-setup is never restarted (restart "no"): a refusal is one failed `up -d`, not a restart loop, and
 * "each restart" below means each documented command. rab-api never migrates. C5 stop-then-start: the old API and Worker
 * stop before db-setup runs. R254 / R256 keep the previous start-up (upgrade-lib's PREV + legacy-app overlays, the legacy
 * compose.env shape: the crewflow_owner URL with the password that logs in now; NEW's db-setup resets the hand-made one to
 * the password derived from APP_SECRET, H42). The rab-api one-off is allow-listed since H250: `node
 * packages/rab-server/dist/command upgrade --force` is on the list; the old `twenty-migrate.js` one-off is not.
 *
 * Cases (each its own disposable project, one after another, `down` after each):
 *   L1  adopt R254: seeded R254 -> NEW: exactly one instance is_initial row `0.4.0_TypeOrmMigrations` (0.4.0); the 0.6.0
 *       steps completed attempt 1; data, money, foreign keys and tenant ownership identical; the API healthy before the
 *       Worker starts; RLS as crewflow_owner (no context = 0 rows, also on the logbook); `up -d --force-recreate rab-api`
 *       (a restart) adds NO row.
 *   L2  adopt R256 -> `0.5.0_TypeOrmMigrations` (0.5.0), the same.
 *   L3  an older history (R254 minus its last four migrations): db-setup refuses 65, nothing applied, no logbook table,
 *       the Worker never started.
 *   L4  crash in the migrations step: the ledger migration blocked by a lock holder, db-setup SIGKILLed (no API / Worker
 *       runs meanwhile): no logbook row, the lock free; `up -d` resumes: `0.6.0_TypeOrmMigrations` completed attempt 1.
 *   L5  a failed migration (probe image, same version): db-setup 66, never serves, the Worker not started; each documented
 *       command adds the next attempt (two runs: contiguous, all `failed`, error_message set); back to NEW: completed
 *       attempt n+1, serves.
 *   /readyz (owner decision 2026-11-14): the public upgrade entry is exactly { status: "up", upgradeFailed: <bool> } in
 *       every case (no version, step, state word or message); the state is on the admin health report only.
 *   L6  only an upgrade COMMAND fails: 70, serves, /readyz upgradeFailed = true, the Worker starts. NOT RUNNABLE on
 *       0.6.0 (UPGRADE_COMMANDS['0-6'] is empty and the command-failure seam needs NODE_ENV=test): reported, not faked.
 *   L7  rollback to R256 after NEW: R256 does NOT serve. Its own semantic-posture boot gate reads the 0.6.0 logbook's
 *       objects as drift and refuses (finding L7, PG16/PG18 2026-11-14). Owner decision 2026-11-14: going back from 0.6.0
 *       to R256 is only possible by restoring the pre-0.6.0 backup (runbook 3.3 / 3.6). The case asserts that refusal and
 *       that R256 wrote nothing to the logbook.
 *   L7b rollback within the ledger lineage: NEW on a database a newer release upgraded (a future migration + a 9.9.0
 *       completed row): serves with a WARNING, /readyz upgradeFailed false (boolean only), nothing written; NO FORCE then
 *       refuses.
 *   L8  a skipped release (the logbook says only 0.3.0): NEW refuses 65 and applies nothing; every candidate "force"
 *       variable in runtime.env changes nothing; the documented manual command
 *       `docker compose run --rm --no-deps rab-api node dist/command upgrade --force` applies, its rows have forced = true;
 *       then `up -d` serves.
 *   L9  two db-setup runs of NEW race for the lock on a seeded R256 database: no duplicate (name, attempt).
 *   L10 security stays fatal: crewflow_owner made BYPASSRLS -> refused (and refused under --force); [L10b with
 *       ULT_PG15_IMAGE: PostgreSQL 15 refused].
 *   L11 deleting a seeded workspace (superuser) removes its logbook rows (FK cascade) and nothing else.
 *
 * Not covered here, by design: a PATCH release start (the images are minor releases). Its one exit-0 state with /readyz
 * upgradeFailed = true (a .0 command deferred under --force: a forced marker row, OWNER-LOGIN-DEPLOYMENT.md 3.6 (e)) can
 * therefore never occur in these cases; a future patch case must expect it, not treat it as a regression.
 *
 * Limits: at most five running containers of this run; every data dir a tmpfs; cleanup = `down` of this run's own projects
 * only (never a prune, never another project). Results: <out>/RESULTS.json, SUMMARY.md, run.log, evidence/.
 */
const fs = require('node:fs');
const path = require('node:path');

const L = require('../deploy-order-tests/upgrade-lib.cjs');

const argv = process.argv.slice(2);
const MAJOR = argv[0];
const OUT = argv[1] ? path.resolve(argv[1]) : '';
const ONLY = (argv.find((a) => a.startsWith('--only=')) ?? '').slice(7).split(',').filter(Boolean);
const KEEP = argv.includes('--keep');
const fail = (m) => {
  console.error(m);
  process.exit(2);
};
if (!['16', '17', '18'].includes(MAJOR) || !OUT) fail('usage: run-upgrade-ledger-tests.cjs <16|17|18> <out-dir> [--only=L1,...] [--keep]');
const DIGEST = /^sha256:[0-9a-f]{64}$/;
const REF = /^[a-z0-9./_:-]+@sha256:[0-9a-f]{64}$/;
for (const k of ['ULT_R254_DIGEST', 'ULT_R256_DIGEST', 'ULT_NEW_DIGEST', 'ULT_PROBE_FAIL_DIGEST']) if (!DIGEST.test(process.env[k] ?? '')) fail(`${k} must be sha256:<64 hex>`);
for (const k of ['ULT_PG_IMAGE', 'ULT_REDIS_IMAGE']) if (!REF.test(process.env[k] ?? '')) fail(`${k} must be <repository>@sha256:<64 hex>`);
if (process.env.ULT_PG15_IMAGE && !REF.test(process.env.ULT_PG15_IMAGE)) fail('ULT_PG15_IMAGE must be <repository>@sha256:<64 hex>');
if (!/^127\.0\.0\.1:\d+\/[a-z0-9._/-]+$/.test(process.env.ULT_REPOSITORY ?? '')) fail('ULT_REPOSITORY must be a LOCAL registry repository (127.0.0.1:<port>/<name>)');
const REPO_ROOT = path.resolve(__dirname, '..', '..', '..');
const rel = path.relative(REPO_ROOT.toLowerCase(), OUT.toLowerCase());
if (rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel))) fail('the output directory must be OUTSIDE the repository (it holds per-run secrets)');
const PREFIX = process.env.ULT_PROJECT_PREFIX || 'cf-b2tests';
// Lead rule (2026-11-13): every compose project of this suite is cf-b2tests-*, named EXPLICITLY with -p (both production
// compose files default to `name: rab-production`; an env-only project name is one mistake away from that default).
if (!/^cf-b2tests[a-z0-9-]{0,6}$/.test(PREFIX)) fail('ULT_PROJECT_PREFIX must start with cf-b2tests (^cf-b2tests[a-z0-9-]{0,6}$)');

const REPO = process.env.ULT_REPOSITORY;
const IMG = { r254: process.env.ULT_R254_DIGEST, r256: process.env.ULT_R256_DIGEST, next: process.env.ULT_NEW_DIGEST, probeFail: process.env.ULT_PROBE_FAIL_DIGEST };
const NEW_VERSION = '0.6.0';
const LEDGER_MIGRATION = 'UpgradeMigrationLedger1786721470000';
/** B1's entry inside the image (WORKDIR /app): packages/rab-server/dist/command/index.js dispatches `upgrade`. */
const FORCE_ENTRY = 'packages/rab-server/dist/command';
const SEEDED_TABLES = [
  'attendance', 'job_offer', 'job_role', 'manager_profile', 'manager_workspace', 'payroll_calendar', 'payroll_calendar_period', 'payroll_record',
  'payroll_run', 'payroll_run_line', 'role', 'shift', 'shift_assignment', 'staff_profile', 'user', 'venue', 'workspace_membership',
];

fs.mkdirSync(path.join(OUT, 'evidence'), { recursive: true });
const results = [];
const logLines = [];
const note = (line) => {
  const l = L.redact(line);
  logLines.push(l);
  console.log(`[${PREFIX}-pg${MAJOR}] ${l}`);
};
const evidence = (name, text) => fs.writeFileSync(path.join(OUT, 'evidence', name), L.redact(text));
const writeResults = () => {
  fs.writeFileSync(path.join(OUT, 'RESULTS.json'), JSON.stringify({ major: MAJOR, images: IMG, results }, null, 2));
  fs.writeFileSync(path.join(OUT, 'run.log'), logLines.join('\n'));
  fs.writeFileSync(
    path.join(OUT, 'SUMMARY.md'),
    `# Upgrade logbook container tests, PostgreSQL ${MAJOR}\n\n| Case | Status | Title |\n|---|---|---|\n${results.map((r) => `| ${r.id} | ${r.status} | ${r.title} |`).join('\n')}\n`,
  );
};

/**
 * upgrade-lib's Project (A2's, read-only) names the project through COMPOSE_PROJECT_NAME. This subclass ALSO passes
 * `-p <name>` on every compose invocation and refuses any name outside cf-b2tests-*, so no command of this suite can ever
 * fall back to the files' `name: rab-production`.
 */
class NamedProject extends L.Project {
  constructor(name, out, opts) {
    if (!/^cf-b2tests[a-z0-9-]*$/.test(name)) throw new Error(`refusing compose project name ${name}: not cf-b2tests-*`);
    super(name, out, opts);
  }
  compose(args, opts = {}) {
    return super.compose(['-p', this.name, ...args], opts);
  }
  composeAsync(args) {
    return super.composeAsync(['-p', this.name, ...args]);
  }
  deploy(timeoutMs = 1_500_000) {
    const t0 = Date.now();
    const r = L.run('bash', ['-c', `docker compose -p ${this.name} pull && docker compose -p ${this.name} up -d`], { env: this.composeEnv(), timeout: timeoutMs });
    return { ...r, ms: Date.now() - t0 };
  }
  deployAsync() {
    return L.runAsync('bash', ['-c', `docker compose -p ${this.name} pull && docker compose -p ${this.name} up -d`], { env: this.composeEnv() });
  }
}

function project(kind, opts) {
  const p = new NamedProject(`${PREFIX}-pg${MAJOR}-${kind}`, OUT, opts);
  L.writeSecrets(p.secretsDir);
  return p;
}
/**
 * R254 and R256 predate DB-SETUP (upgrade-lib's PREV + legacy-app overlays: their own start-up) and read the crewflow_owner
 * URL (the legacy compose.env shape, with the password that logs in now). NEW: the H250 shape (APP_SECRET + the bundled
 * superuser as db-setup's admin URL).
 */
const isPrev = (digest) => digest === IMG.r254 || digest === IMG.r256;
function use(p, digest, pgImage = process.env.ULT_PG_IMAGE) {
  const prev = isPrev(digest);
  p.setPrev(prev);
  const common = { repository: REPO, digest, pgImage, redisImage: process.env.ULT_REDIS_IMAGE };
  L.writeComposeEnv(p, prev ? { ...common, legacy: true, databaseUrl: L.ownerUrl(p.ownerPasswordNow()) } : common);
}
/** Where a deploy's migrate result lines are: db-setup's log for a NEW image (H250), rab-api's for R254 / R256. */
const migrateLog = (p, digest) => (isPrev(digest) ? p.logs('rab-api') : p.logs('db-setup'));

async function step(id, title, fn, p) {
  if (ONLY.length && !ONLY.includes(id)) return;
  const r = { id, title, status: 'NOT RUN', checks: [], notes: [] };
  results.push(r);
  note(`=== ${id} ${title}`);
  const check = (ok, what) => {
    r.checks.push({ ok: Boolean(ok), what: L.redact(what) });
    note(`  ${ok ? 'ok  ' : 'FAIL'} ${what}`);
    return Boolean(ok);
  };
  const n = (t) => {
    r.notes.push(L.redact(t));
    note(`  note: ${t}`);
  };
  try {
    const verdict = await fn(check, n);
    r.status = verdict === 'NOT RUNNABLE' ? 'NOT RUNNABLE' : r.checks.length && r.checks.every((c) => c.ok) ? 'PASS' : 'FAIL';
  } catch (e) {
    r.status = 'FAIL';
    r.checks.push({ ok: false, what: `threw: ${L.redact(e && e.message ? e.message : String(e))}` });
    note(`  FAIL threw: ${e && e.message ? e.message : e}`);
  } finally {
    if (p && r.status === 'FAIL') for (const svc of ['db-setup', 'rab-api', 'rab-worker']) evidence(`${id}-failure-${svc}.log`, L.run('docker', ['logs', '--tail', '400', p.container(svc)]).out);
    if (p && !KEEP) note(`  cleanup ${p.name}: compose down exit ${p.down().code}`);
  }
  note(`=== ${id} ${r.status}`);
  writeResults();
}

// ------------------------------------------------------------------------------------------------------------ helpers
const LEDGER_SQL = `SELECT coalesce(string_agg(name || '|' || status || '|' || attempt || '|' || executed_by_version || '|' || is_initial || '|' || coalesce(workspace_id::text, '-') || '|' || forced || '|' || (error_message IS NOT NULL), E'\\n' ORDER BY created_at, name, attempt), '') FROM core.upgrade_migration`;
const hasLedger = (p) => p.psql("SELECT to_regclass('core.upgrade_migration') IS NOT NULL") === 't';
function ledger(p) {
  if (!hasLedger(p)) return [];
  return p
    .psql(LEDGER_SQL)
    .split('\n')
    .filter(Boolean)
    .map((l) => {
      const [name, status, attempt, version, initial, ws, forced, hasMessage] = l.split('|');
      return { name, status, attempt: Number(attempt), version, initial: initial === 'true', ws: ws === '-' ? null : ws, forced: forced === 'true', hasMessage: hasMessage === 'true' };
    });
}
const ledgerIds = (p) => (hasLedger(p) ? p.psql('SELECT coalesce(string_agg(id::text, \',\' ORDER BY id), \'\') FROM core.upgrade_migration') : '');
const instanceOf = (rows, name) => rows.filter((r) => r.name === name && r.ws === null && !r.initial).map((r) => `${r.status}:${r.attempt}`);
function attemptProblems(rows) {
  const groups = new Map();
  for (const r of rows.filter((x) => !x.initial)) {
    const k = `${r.name}@${r.ws ?? 'instance'}`;
    groups.set(k, [...(groups.get(k) ?? []), r.attempt]);
  }
  return [...groups].filter(([, a]) => [...a].sort((x, y) => x - y).some((v, i) => v !== i + 1)).map(([k, a]) => `${k}: ${a.join(',')}`);
}
function facts(p) {
  const lines = p.psqlFile('data-facts.sql').split('\n').filter(Boolean);
  return new Map(lines.map((l) => [l.slice(0, l.lastIndexOf('|')), l.slice(l.lastIndexOf('|') + 1)]).filter(([k]) => k !== 'ledger|count'));
}
function compareFacts(check, before, after, label, n = () => undefined) {
  // As deploy-order's upgrade-lib compareFacts (A2): the SEEDED tables' row sets, plus every content and money fact. Row
  // sets of other tables are not seed data: audit_log is insert-only and grows while the API / Worker run (reported, not
  // compared).
  const compared = (k) => (k.startsWith('rows|') && SEEDED_TABLES.includes(k.split('|')[1])) || k.startsWith('content|') || k.startsWith('money|');
  const changed = [...before.keys()].filter((k) => compared(k) && before.get(k) !== after.get(k));
  const seeded = [...before.keys()].filter((k) => k.startsWith('rows|') && SEEDED_TABLES.includes(k.split('|')[1]));
  check(seeded.length === SEEDED_TABLES.length * 2 && changed.length === 0, `${label}: seeded rows, content and money identical (${[...before.keys()].filter(compared).length} facts)${changed.length ? `; changed: ${changed.join(', ')}` : ''}`);
  const other = [...before.keys()].filter((k) => !compared(k) && !k.startsWith('fk|') && !k.startsWith('own|') && before.get(k) !== after.get(k));
  if (other.length) n(`${label}: not seed data, changed while the app ran: ${other.map((k) => `${k} ${before.get(k).split(':')[0]}->${(after.get(k) || '?').split(':')[0]}`).join(', ')}`);
  const bad = [...after].filter(([k, v]) => (k.startsWith('fk|') || k.startsWith('own|')) && v !== '0');
  check(bad.length === 0, `${label}: every core foreign key and every tenant-ownership reference holds${bad.length ? `; ${bad.map(([k, v]) => `${k}=${v}`).join(', ')}` : ''}`);
}
function migrateResults(log) {
  return [...log.matchAll(/TWENTY_MIGRATE_RESULT (\{.*\})/g)].map((m) => {
    try {
      return JSON.parse(m[1]);
    } catch {
      return {};
    }
  });
}
async function freshSeeded(p, check, digest, expectCount) {
  use(p, digest);
  const d = p.deploy();
  evidence(`${p.name}-base-deploy.log`, d.out);
  check(d.code === 0, `fresh deploy of the base release: exit ${d.code}`);
  await p.waitHealthy('rab-api', 300_000);
  await p.waitHealthy('rab-worker', 300_000);
  check(p.psql('SELECT count(*) FROM core.migrations') === String(expectCount), `base release installed exactly ${expectCount} migrations`);
  check(p.psql('SHOW server_version_num').startsWith(MAJOR), `PostgreSQL major ${MAJOR}`);
  check(!hasLedger(p), 'the base release has no logbook table');
  p.psqlFile('seed-organisations.sql');
  check(p.psql(`SELECT count(*) FROM core.organisation WHERE slug::text LIKE 'dot-seed-%'`) === '2', 'seeded 2 synthetic organisations');
}
async function deployNew(p, check, label, digest = IMG.next) {
  use(p, digest);
  const since = L.watchEvents(p.name); // live stream: the daemon's replay buffer overflows on a busy host
  const was = L.runningApps(p);
  const d = p.deploy();
  evidence(`${p.name}-${label}-deploy.log`, d.out);
  check(d.code === 0, `${label}: deploy exit ${d.code} after ${Math.round(d.ms / 1000)} s`);
  await p.waitHealthy('rab-api', 300_000);
  await p.waitHealthy('rab-worker', 300_000);
  const ev = p.events(since, L.nowS() + 1);
  const apiHealthy = ev.find((e) => e.service === 'rab-api' && e.action.startsWith('health_status: healthy'));
  const workerStart = ev.find((e) => e.service === 'rab-worker' && e.action === 'start');
  check(apiHealthy && workerStart && apiHealthy.t < workerStart.t, `${label}: the API was healthy before the Worker started`);
  // H250 C5: the old API / Worker stopped before db-setup ran; db-setup exited 0 before the new API started.
  for (const [ok, what] of L.stopThenStart(ev, { wasRunning: was })) check(ok, `${label}: ${what}`);
}
function rlsNoContext(p, check, label) {
  // The logbook is read only where it exists (R254 / R256 have none; the base release is checked on its tenant tables).
  const withLedger = hasLedger(p);
  // §84 C5: core.payroll_record and core.shift are dropped in the current release; two seeded tenant tables every release keeps.
  const r = p.psqlOwner(`SELECT ${withLedger ? "(SELECT count(*) FROM core.upgrade_migration) || ',' || " : ''}(SELECT count(*) FROM core.manager_profile) || ',' || (SELECT count(*) FROM core.workspace_membership);`);
  const want = withLedger ? '0,0,0' : '0,0';
  check(r === want, `${label}: crewflow_owner with no tenant context and no upgrade scope reads 0 rows (${withLedger ? 'logbook, ' : ''}manager_profile, workspace_membership): ${r}`);
}
/**
 * A deploy that must FAIL (short health window). A NEW image: db-setup refuses (its exit code; never restarted) and no
 * rab-api / rab-worker starts; R254 / R256: their API refuses. Returns the migrate results of the refusing process (db-setup's
 * log for NEW: cumulative over the runs of the same container) and the combined db-setup + rab-api log.
 */
function deployRefused(p, check, digest, label, pgImage) {
  p.setShortHealth(true);
  use(p, digest, pgImage);
  const since = L.watchEvents(p.name);
  const d = p.deploy(900_000);
  evidence(`${p.name}-${label}-deploy.log`, d.out);
  check(d.code !== 0, `${label}: the deploy fails (exit ${d.code})`);
  const sl = p.logs('db-setup');
  const al = p.logs('rab-api');
  evidence(`${p.name}-${label}-db-setup.log`, sl);
  evidence(`${p.name}-${label}-api.log`, al);
  const ev = p.events(since, L.nowS() + 1);
  check(p.neverStarted('rab-worker') || !ev.some((e) => e.service === 'rab-worker' && e.action === 'start'), `${label}: the Worker was not started`);
  if (!isPrev(digest)) {
    const x = p.dbSetupExit();
    check(x.code !== null && x.code !== 0 && x.restarts === 0, `${label}: db-setup refused (exit ${x.code}), not restarted (${x.restarts})`);
    check(!ev.some((e) => e.service === 'rab-api' && e.action === 'start'), `${label}: no rab-api started after the refused db-setup`);
  }
  p.setShortHealth(false);
  return { results: migrateResults(isPrev(digest) ? al : sl), log: `${sl}\n${al}` };
}

/**
 * Public /readyz (owner decision 2026-11-14): the upgrade entry is exactly { status: 'up', upgradeFailed: <bool> }. No
 * version, step name, state word or message in the body; the state is on the platform-admin health report only.
 */
// ("ok" is not listed: Terminus's own top-level status is "ok"; the exact-keys check covers the upgrade entry.)
const READYZ_FORBIDDEN = /TypeOrmMigrations|"(failed|behind|ahead|none|unknown)"|\d+\.\d+\.\d+|error_message|executedByVersion|appVersion/;
function checkReadyzUpgrade(check, hz, expectedFailed) {
  let body = {};
  try {
    body = JSON.parse(hz.body);
  } catch {
    /* checked below */
  }
  const up = (body.info || body.details || {}).upgrade;
  check(
    !!up && JSON.stringify(Object.keys(up).sort()) === '["status","upgradeFailed"]' && up.status === 'up' && up.upgradeFailed === expectedFailed,
    `/readyz upgrade is exactly { status: up, upgradeFailed: ${expectedFailed} }: ${JSON.stringify(up)}`,
  );
  check(!READYZ_FORBIDDEN.test(String(hz.body)), '/readyz carries no version, step, state word or message');
}

// --------------------------------------------------------------------------------------------------------------- main
async function main() {
  L.newSecrets();
  note(`PostgreSQL ${process.env.ULT_PG_IMAGE}; R254 ${IMG.r254.slice(0, 19)}…; R256 ${IMG.r256.slice(0, 19)}…; NEW ${IMG.next.slice(0, 19)}…`);

  for (const [id, release, digest, count, version] of [
    ['L1', 'R254', IMG.r254, 254, '0.4.0'],
    ['L2', 'R256', IMG.r256, 256, '0.5.0'],
  ]) {
    const p = project(id.toLowerCase());
    await step(id, `adopt ${release}: one is_initial row at ${version}, upgraded in the same start, data identical, a restart adds nothing`, async (check, n) => {
      await freshSeeded(p, check, digest, count);
      const before = facts(p);
      rlsNoContext(p, check, 'before');
      await deployNew(p, check, 'NEW');
      const rows = ledger(p);
      evidence(`${id}-ledger.txt`, rows.map((r) => JSON.stringify(r)).join('\n'));
      const initial = rows.filter((r) => r.initial && r.ws === null);
      check(initial.length === 1 && initial[0].name === `${version}_TypeOrmMigrations` && initial[0].version === version && initial[0].status === 'completed' && initial[0].attempt === 1 && !initial[0].forced, `exactly one instance is_initial row ${version}_TypeOrmMigrations at ${version} (${initial.map((r) => `${r.name}@${r.version}`).join(', ')})`);
      check(instanceOf(rows, `${NEW_VERSION}_TypeOrmMigrations`).join(',') === 'completed:1', `${NEW_VERSION}_TypeOrmMigrations completed, attempt 1`);
      check(rows.every((r) => r.status === 'completed' && !r.forced && !r.hasMessage), 'every row completed, none forced, no message');
      check(attemptProblems(rows).length === 0, 'attempts contiguous, no duplicate');
      const res = migrateResults(migrateLog(p, IMG.next)).pop() || {};
      check(res.upgrade && res.upgrade.adoptedFrom === version && res.upgrade.codeVersion === NEW_VERSION, `result line: adoptedFrom ${res.upgrade && res.upgrade.adoptedFrom}, codeVersion ${res.upgrade && res.upgrade.codeVersion}`);
      compareFacts(check, before, facts(p), 'after the upgrade', n);
      rlsNoContext(p, check, 'after');
      const ids = ledgerIds(p);
      const r = p.compose(['up', '-d', '--force-recreate', 'rab-api'], { timeout: 900_000 });
      check(r.code === 0, `restart (up -d --force-recreate rab-api): exit ${r.code}`);
      await p.waitHealthy('rab-api', 300_000);
      check(ledgerIds(p) === ids, 'the restart added no logbook row (no second is_initial, no step re-recorded)');
      checkReadyzUpgrade(check, p.readyz(), false);
    }, p);
  }

  const l3 = project('l3');
  await step('L3', 'an older history (R254 minus its last four): db-setup refuses 65, nothing applied, no logbook, Worker never started', async (check) => {
    await freshSeeded(l3, check, IMG.r254, 254);
    l3.psql("DELETE FROM core.migrations WHERE id IN (SELECT id FROM core.migrations ORDER BY timestamp DESC, id DESC LIMIT 4)");
    const before = l3.psql('SELECT count(*) FROM core.migrations');
    const { results: rs } = deployRefused(l3, check, IMG.next, 'NEW');
    check(rs.length > 0 && rs.every((x) => x.exitCode === 65 && x.serve === false), `db-setup refused with 65 (${rs.map((x) => x.exitCode).join(',')}; ${rs.length} run(s), no restart loop)`);
    check(l3.psql('SELECT count(*) FROM core.migrations') === before, `nothing applied (${before} migrations)`);
    check(!hasLedger(l3), 'no logbook table was created');
  }, l3);

  const l4 = project('l4');
  await step('L4', 'crash inside the migrations step (db-setup SIGKILLed while the ledger migration waits on a lock): no row; up -d resumes, attempt 1', async (check, n) => {
    await freshSeeded(l4, check, IMG.r256, 256);
    const before = facts(l4);
    // SHARE: reads of core.manager_workspace (the start path's classification) pass; the logbook's CREATE TABLE ... REFERENCES
    // core.manager_workspace needs SHARE ROW EXCLUSIVE on it and waits. (ACCESS EXCLUSIVE blocked the classification read
    // instead, before the migrations step: PG16 run 2026-11-14.)
    const holder = await l4.holdLock('LOCK TABLE core.manager_workspace IN SHARE MODE');
    n(`lock holder pid ${holder.pid}: core.manager_workspace SHARE (the logbook's FK needs SHARE ROW EXCLUSIVE)`);
    use(l4, IMG.next);
    const dep = l4.deployAsync();
    try {
      await L.waitFor('the migrate child to block in the ledger migration', () => Number(l4.psql("SELECT count(*) FROM pg_stat_activity WHERE wait_event_type = 'Lock' AND query ILIKE '%upgrade_migration%'")) >= 1, 120_000, 1000);
      check(l4.notRunning('rab-api') && l4.notRunning('rab-worker'), 'C5: neither the API nor the Worker runs while db-setup migrates');
      check(L.run('docker', ['kill', '--signal', 'KILL', l4.container('db-setup')]).code === 0, 'SIGKILL of db-setup inside the migrations step');
      await holder.release();
      await L.waitFor('the killed session to release the migration lock', () => l4.psql(`SELECT count(*) FROM pg_locks WHERE locktype = 'advisory' AND granted AND ((classid::bigint << 32) | objid::bigint) = ${L.MIGRATION_LOCK_KEY_SQL}`) === '0', 60_000, 1000);
      check(!hasLedger(l4) || ledger(l4).length === 0, 'no logbook row for the crashed step (a crash leaves no row)');
      check(l4.psql('SELECT count(*) FROM core.migrations') === '256' && l4.psql(`SELECT count(*) FROM core.migrations WHERE name = '${LEDGER_MIGRATION}'`) === '0', 'nothing recorded in core.migrations either');
    } finally {
      await holder.release().catch(() => undefined);
    }
    const dr = await dep.done;
    check(dr.code !== 0, `the interrupted deploy command failed (exit ${dr.code}): nothing served the interrupted schema`);
    check(l4.dbSetupExit().restarts === 0, 'the killed db-setup was not restarted (restart "no")');
    await deployNew(l4, check, 'resume');
    const rows = ledger(l4);
    check(instanceOf(rows, `${NEW_VERSION}_TypeOrmMigrations`).join(',') === 'completed:1', `resumed: ${NEW_VERSION}_TypeOrmMigrations completed, attempt 1 (${instanceOf(rows, `${NEW_VERSION}_TypeOrmMigrations`)})`);
    compareFacts(check, before, facts(l4), 'after the crash and resume', n);
  }, l4);

  const l5 = project('l5');
  await step('L5', 'a failed migration: db-setup 66, never serves; each documented command = the next attempt; back to NEW: completed n+1', async (check, n) => {
    await freshSeeded(l5, check, IMG.r256, 256);
    await deployNew(l5, check, 'NEW');
    const before = facts(l5);
    const base = instanceOf(ledger(l5), `${NEW_VERSION}_TypeOrmMigrations`);
    deployRefused(l5, check, IMG.probeFail, 'probe-fail');
    // H250: no restart loop; the next attempt is the next documented command (the same db-setup container runs again).
    const { results: rs } = deployRefused(l5, check, IMG.probeFail, 'probe-fail-again');
    check(rs.length === 2 && rs.every((x) => x.exitCode === 66 && x.serve === false), `both runs refused with 66 (${rs.map((x) => x.exitCode).join(',')})`);
    const rows = ledger(l5);
    const after = instanceOf(rows, `${NEW_VERSION}_TypeOrmMigrations`);
    const added = after.slice(base.length);
    check(added.length === rs.length && added.every((a, i) => a === `failed:${base.length + i + 1}`), `one failed row per start, attempts ${base.length + 1}..${base.length + rs.length} (${added.join(', ')})`);
    check(rows.filter((r) => r.status === 'failed').every((r) => r.hasMessage), 'every failed row carries its error message');
    check(attemptProblems(rows).length === 0, 'attempts contiguous, no duplicate');
    await deployNew(l5, check, 'NEW again');
    const final = instanceOf(ledger(l5), `${NEW_VERSION}_TypeOrmMigrations`);
    check(final[final.length - 1] === `completed:${final.length}`, `NEW again: completed attempt ${final.length}`);
    compareFacts(check, before, facts(l5), 'after the failed migration', n);
  }, l5);

  await step('L6', 'only an upgrade command fails: 70, serves, readyz upgradeFailed true, Worker starts', async (check, n) => {
    n('NOT RUNNABLE on 0.6.0: UPGRADE_COMMANDS[0-6] is empty (UPGRADE-LEDGER-INTERFACE.md §2) and the probe seams CREWFLOW_TEST_UPGRADE_COMMANDS / CREWFLOW_TEST_UPGRADE_FAIL_COMMAND (§4) are refused (64) unless NODE_ENV=test on a disposable test database, which a production image never runs. Proven at server level with those seams (ledger-upgrade LU-4/LU-10, ledger-http LH-2).');
    return 'NOT RUNNABLE';
  });

  const l7 = project('l7');
  // Owner decision 2026-11-14: 0.6.0 -> R256 is a restore, not an image swap. R256's semantic-posture boot gate refuses the
  // 0.6.0 logbook objects (finding L7), so the case asserts the refusal and that R256 wrote nothing to the logbook.
  await step('L7', 'rollback to R256 after NEW: R256 refuses (semantic-posture) and writes nothing; the way back is a restore', async (check) => {
    await freshSeeded(l7, check, IMG.r256, 256);
    await deployNew(l7, check, 'NEW');
    const ids = ledgerIds(l7);
    const { log } = deployRefused(l7, check, IMG.r256, 'rollback-r256');
    evidence('L7-rollback-api.log', log);
    // deployRefused already asserts the deploy fails and the Worker never starts. R256's migrate child may still print
    // serve:true (it classifies the ledger AHEAD) before its own API boot gate refuses, so the gate line is the evidence.
    check(/boot gate "semantic-posture" refused/.test(log), 'R256 refuses the 0.6.0 database at its semantic-posture boot gate (does not serve)');
    check(ledgerIds(l7) === ids, 'R256 wrote nothing to the logbook');
  }, l7);

  const l7b = project('l7b');
  await step('L7b', 'rollback within the ledger lineage: NEW on a database a newer release upgraded serves with a WARNING and writes nothing; NO FORCE then refuses', async (check) => {
    await freshSeeded(l7b, check, IMG.r256, 256);
    await deployNew(l7b, check, 'NEW');
    // What a later release leaves behind (superuser fixture): one more applied migration and its completed logbook row.
    l7b.psql("INSERT INTO core.migrations (timestamp, name) VALUES (1799999999999, 'FutureRelease1799999999999'); INSERT INTO core.upgrade_migration (name, status, attempt, executed_by_version, is_initial, workspace_id, forced) VALUES ('9.9.0_TypeOrmMigrations', 'completed', 1, '9.9.0', false, NULL, false)");
    const ids = ledgerIds(l7b);
    const r = l7b.compose(['up', '-d', '--force-recreate', 'rab-api'], { timeout: 900_000 });
    check(r.code === 0, `restart NEW on the newer database: exit ${r.code}`);
    await l7b.waitHealthy('rab-api', 300_000);
    const al = `${l7b.logs('db-setup')}\n${l7b.logs('rab-api')}`;
    evidence('L7b-db-setup-and-api.log', al);
    check(/WARN/i.test(al) && /AHEAD|rollback|newer/i.test(al), 'NEW logs a rollback (AHEAD) warning and serves');
    check(ledgerIds(l7b) === ids, 'NEW wrote nothing to the logbook');
    checkReadyzUpgrade(check, l7b.readyz(), false);
    l7b.psql('ALTER TABLE core.payroll_adjustment NO FORCE ROW LEVEL SECURITY');
    const { log } = deployRefused(l7b, check, IMG.next, 'ahead-loosened');
    check(/boot gate "(force-rls|semantic-posture)" refused|FAIL\s+force-rls/.test(log), 'with FORCE RLS removed from a known table NEW refuses (its boot gate / db-setup\'s db:doctor force-rls check)');
    l7b.psql('ALTER TABLE core.payroll_adjustment FORCE ROW LEVEL SECURITY');
  }, l7b);

  const l8 = project('l8');
  await step('L8', 'skipped release: 65 and nothing applied; env "force" does nothing; the manual upgrade --force applies with forced = true', async (check, n) => {
    await freshSeeded(l8, check, IMG.r256, 256);
    await deployNew(l8, check, 'NEW');
    l8.psql("DELETE FROM core.upgrade_migration WHERE workspace_id IS NULL; INSERT INTO core.upgrade_migration (name, status, attempt, executed_by_version, is_initial, workspace_id, forced) VALUES ('0.3.0_TypeOrmMigrations', 'completed', 1, '0.3.0', false, NULL, false)");
    const ids = ledgerIds(l8);
    const { results: rs } = deployRefused(l8, check, IMG.next, 'skipped');
    check(rs.length > 0 && rs.every((x) => x.exitCode === 65), `refused with 65 (${rs.map((x) => x.exitCode).join(',')})`);
    check(ledgerIds(l8) === ids, 'nothing written to the logbook');
    // Every candidate variable in the runtime env file: still refused (or refused by env validation), never forced.
    // H250: db-setup (which migrates now) reads database.env, rab-api runtime.env too: the candidates go into both.
    const runtimeEnv = path.join(l8.secretsDir, 'runtime.env');
    const databaseEnv = path.join(l8.secretsDir, 'database.env');
    const original = fs.readFileSync(runtimeEnv, 'utf8');
    const originalDb = fs.readFileSync(databaseEnv, 'utf8');
    const forceLines = ['CREWFLOW_UPGRADE_FORCE=true', 'CREWFLOW_FORCE_UPGRADE=true', 'UPGRADE_FORCE=true', 'FORCE_UPGRADE=true', 'FORCE=true'].join('\n') + '\n';
    fs.appendFileSync(runtimeEnv, forceLines);
    fs.appendFileSync(databaseEnv, forceLines);
    const envTry = deployRefused(l8, check, IMG.next, 'env-force');
    check(envTry.results.every((x) => x.exitCode === 65 || x.exitCode === 64), `with *FORCE* variables set: still refused (${envTry.results.map((x) => x.exitCode).join(',') || 'env validation refused before the child'})`);
    check(ledgerIds(l8) === ids, 'the env variables forced nothing');
    fs.writeFileSync(runtimeEnv, original);
    fs.writeFileSync(databaseEnv, originalDb);
    l8.compose(['stop', 'rab-api', 'rab-worker'], { timeout: 300_000 });
    // Owner decision (2026-11-13, "force a"): the ONLY documented command is `node packages/rab-server/dist/command upgrade
    // --force` (no shim). The short `dist/command` form from the first prompt must therefore FAIL (nothing applied).
    const literal = l8.compose(['run', '--rm', '--no-deps', 'rab-api', 'node', 'dist/command', 'upgrade', '--force'], { timeout: 900_000 });
    evidence('L8-force-literal.log', literal.out);
    check(literal.code !== 0 && ledgerIds(l8) === ids, `the undocumented short form \`node dist/command upgrade --force\` fails (exit ${literal.code}; H250: refused by the one-off allow-list) and applies nothing`);
    const f = l8.compose(['run', '--rm', '--no-deps', 'rab-api', 'node', FORCE_ENTRY, 'upgrade', '--force'], { timeout: 900_000 });
    evidence('L8-force.log', f.out);
    check(f.code === 0, `the documented \`docker compose run --rm --no-deps rab-api node ${FORCE_ENTRY} upgrade --force\`: exit ${f.code}`);
    const forcedRows = ledger(l8).filter((r) => r.forced);
    check(forcedRows.length > 0 && forcedRows.every((r) => r.version === NEW_VERSION), `the forced run wrote ${forcedRows.length} row(s), every one forced = true`);
    n(`${ledger(l8).length} logbook row(s) after the forced run`);
    await deployNew(l8, check, 'after --force');
  }, l8);

  const l9 = project('l9');
  await step('L9', 'two db-setup runs race for the lock on a seeded R256 database: no duplicate (name, attempt)', async (check) => {
    await freshSeeded(l9, check, IMG.r256, 256);
    l9.compose(['stop', 'rab-api', 'rab-worker'], { timeout: 300_000 });
    use(l9, IMG.next);
    l9.compose(['pull', 'rab-api', 'db-setup'], { timeout: 600_000 });
    // H250 (as deploy-order U7): the migrations run in db-setup, and the old `rab-api node .../twenty-migrate.js` one-off is
    // refused by the one-off allow-list, so the racing children are two whole db-setup runs at once.
    const runChild = () => l9.composeAsync(['run', '--rm', '-T', '--no-deps', 'db-setup']);
    const [a, b] = [runChild(), runChild()];
    const [ra, rb] = await Promise.all([a.done, b.done]);
    evidence('L9-a.log', ra.out);
    evidence('L9-b.log', rb.out);
    check(ra.code === 0 && rb.code === 0 && /db-setup: done/.test(ra.out) && /db-setup: done/.test(rb.out), `both db-setup runs exit 0 (${ra.code}, ${rb.code})`);
    const rows = ledger(l9);
    check(attemptProblems(rows).length === 0 && rows.every((r) => r.attempt === 1), `no duplicate attempt (${rows.map((r) => `${r.name}:${r.attempt}`).join(', ')})`);
    check(rows.filter((r) => r.initial && r.ws === null).length === 1, 'exactly one instance is_initial row');
  }, l9);

  const l10 = project('l10');
  await step('L10', 'security stays fatal: a BYPASSRLS runtime login is refused, also under --force', async (check) => {
    await freshSeeded(l10, check, IMG.r256, 256);
    l10.psql('ALTER ROLE crewflow_owner BYPASSRLS');
    try {
      const { results: rs } = deployRefused(l10, check, IMG.next, 'bypassrls');
      check(rs.every((x) => x.serve !== true), 'never served');
      check(!hasLedger(l10), 'nothing applied (no logbook table)');
      l10.compose(['stop', 'rab-api', 'rab-worker'], { timeout: 300_000 });
      const f = l10.compose(['run', '--rm', '--no-deps', 'rab-api', 'node', FORCE_ENTRY, 'upgrade', '--force'], { timeout: 900_000 });
      evidence('L10-force.log', f.out);
      check(f.code !== 0 && !hasLedger(l10), `upgrade --force refused too (exit ${f.code}), nothing applied`);
      // H250: on this install db-setup never completed, so the one-off has no hand-over and refuses (64) before its own
      // security gate; either way nothing runs with a BYPASSRLS login.
      check(!/"serve":true/.test(f.out), 'the --force one-off never reported serve:true');
    } finally {
      l10.psql('ALTER ROLE crewflow_owner NOBYPASSRLS');
    }
  }, l10);

  if (process.env.ULT_PG15_IMAGE) {
    const l10b = project('l10b');
    await step('L10b', 'PostgreSQL 15: refused (fatal)', async (check) => {
      const { results: rs, log } = deployRefused(l10b, check, IMG.next, 'pg15', process.env.ULT_PG15_IMAGE);
      check(rs.every((x) => x.serve !== true) && !/"serve":true/.test(log), 'never served on PostgreSQL 15');
    }, l10b);
  }

  const l11 = project('l11');
  await step('L11', 'deleting a seeded workspace removes its logbook rows (FK cascade) and nothing else', async (check) => {
    await freshSeeded(l11, check, IMG.r256, 256);
    await deployNew(l11, check, 'NEW');
    // A seeded workspace cannot be deleted directly (staff_profile, manager_profile, ... reference it ON DELETE RESTRICT by
    // design), so the cascade is exercised on a second workspace of the seeded organisation dot-seed-a (owned by another of
    // its users: one workspace per owner, manager_workspace_owner_user_id_key).
    const ws = l11.psql("INSERT INTO core.manager_workspace (organisation_id, owner_user_id, name, subdomain, status) SELECT o.id, u.id, 'B2 cascade workspace', 'dot-seed-a-cascade', 'active' FROM core.organisation o JOIN core.\"user\" u ON u.organisation_id = o.id WHERE o.slug = 'dot-seed-a' AND NOT EXISTS (SELECT 1 FROM core.manager_workspace w WHERE w.owner_user_id = u.id) ORDER BY u.id LIMIT 1 RETURNING id");
    const other = l11.psql("SELECT w.id FROM core.manager_workspace w JOIN core.organisation o ON o.id = w.organisation_id WHERE o.slug = 'dot-seed-b'");
    l11.psql(`INSERT INTO core.upgrade_migration (name, status, attempt, executed_by_version, is_initial, workspace_id, forced) VALUES ('${NEW_VERSION}_TypeOrmMigrations', 'completed', 1, '${NEW_VERSION}', true, '${ws}', false), ('${NEW_VERSION}_TypeOrmMigrations', 'completed', 1, '${NEW_VERSION}', true, '${other}', false)`);
    const instance = l11.psql("SELECT count(*) FROM core.upgrade_migration WHERE workspace_id IS NULL");
    l11.psql(`DELETE FROM core.manager_workspace WHERE id = '${ws}'`);
    check(l11.psql(`SELECT count(*) FROM core.upgrade_migration WHERE workspace_id = '${ws}'`) === '0', 'the deleted workspace\'s row is gone (cascade)');
    check(l11.psql(`SELECT count(*) FROM core.upgrade_migration WHERE workspace_id = '${other}'`) === '1', 'the other workspace keeps its row');
    check(l11.psql("SELECT count(*) FROM core.upgrade_migration WHERE workspace_id IS NULL") === instance, 'instance rows untouched');
    // Owner-required test: a direct DELETE as crewflow_owner, and after SET ROLE rab_secure_owner (the table owner, bound by
    // FORCE RLS, no DELETE policy), removes 0 rows. Checked with and without the upgrade scope. psql without -q prints tags.
    // As the runtime login over TLS (upgrade-lib psqlOwner); a data-modifying CTE reports how many rows each DELETE removed.
    const ownerDelete = (prelude) => {
      try {
        const out = l11.psqlOwner(
          `BEGIN;
${prelude}
WITH d AS (DELETE FROM core.upgrade_migration RETURNING 1) SELECT 'all=' || count(*) FROM d;
` +
            `WITH d AS (DELETE FROM core.upgrade_migration WHERE workspace_id = '${other}' RETURNING 1) SELECT 'one=' || count(*) FROM d;
COMMIT;`,
        );
        return { refused: false, out };
      } catch (e) {
        return { refused: /permission denied/i.test(String(e && e.message)), out: L.redact(String(e && e.message)).slice(0, 300) };
      }
    };
    const total = () => l11.psql('SELECT count(*) FROM core.upgrade_migration');
    for (const [label, prelude] of [
      ['crewflow_owner, no scope', ''],
      ['crewflow_owner, upgrade scope', "SELECT set_config('rab.upgrade_scope', 'upgrade', true);"],
      ['SET ROLE rab_secure_owner', 'SET LOCAL ROLE rab_secure_owner;'],
      ['SET ROLE rab_secure_owner, upgrade scope', "SET LOCAL ROLE rab_secure_owner; SELECT set_config('rab.upgrade_scope', 'upgrade', true);"],
    ]) {
      const before = total();
      const r = ownerDelete(prelude);
      evidence(`L11-delete-${label.replace(/\W+/g, '-')}.log`, r.out);
      const counts = (r.out.match(/^(all|one)=\d+$/gm) || []).join(',');
      check((r.refused || counts === 'all=0,one=0') && total() === before, `${label}: a direct DELETE removes 0 rows (${r.refused ? 'refused' : counts || r.out.trim().slice(0, 120)}; ${before} rows before and after)`);
    }
  }, l11);

  writeResults();
  const failed = results.filter((r) => r.status === 'FAIL').length;
  note(`done: ${results.map((r) => `${r.id}=${r.status}`).join(' ')}`);
  process.exit(failed ? 1 : 0);
}

main().catch((e) => {
  note(`FATAL ${e && e.message ? e.message : e}`);
  writeResults();
  process.exit(1);
});
