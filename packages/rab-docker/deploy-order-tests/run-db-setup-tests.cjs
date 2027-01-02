'use strict';
/**
 * DB-SETUP REAL-CONTAINER TESTS, THE TWENTY HELM WAY (H250, owner decision 2027-01-02 05:55, DB-3). TEST-ONLY. One
 * PostgreSQL major per run (16, 17 or 18), the production file docker-compose.image.yml UNCHANGED (its bundled `db`, the
 * ONE start-up job `db-setup`, rab-api with api-prestart.sh, rab-worker with worker-start.sh) plus the test-only overlays of
 * this folder, deployed with THE documented command `docker compose pull && docker compose up -d`.
 *
 * The design under test: db-setup is the only service with the admin URL (its PG_DATABASE_URL: an external admin login, or
 * by default the bundled db's superuser, built by compose from PG_DATABASE_PASSWORD) and APP_SECRET. It waits for the
 * database, creates or repairs crewflow_owner with the password DERIVED from APP_SECRET (H42: reset when it does not log
 * in), migrates as crewflow_owner, removes CREATEROLE, runs db:doctor, writes ONE credential-free hand-over line to the
 * crewflow-db-target volume and exits 0. rab-api / rab-worker start only after it (depends_on
 * service_completed_successfully), pin PG_DATABASE_URL / PG_ADMIN_URL to "", and build their own crewflow_owner URL from the
 * hand-over and APP_SECRET. They refuse an admin URL (64). There is no PG_DATABASE_APP_PASSWORD, no db-harden.
 *
 *   DOT_REPOSITORY=127.0.0.1:<port>/adolphus     a LOCAL registry (never Docker Hub)
 *   DOT_NEW_DIGEST=sha256:…                      the image under test, pushed to that registry
 *   DOT_PG_IMAGE=postgres@sha256:…               the bundled db's image for this major: a DEBIAN postgres image
 *   DOT_REDIS_IMAGE=redis@sha256:…
 *   [DOT_R256_DIGEST=sha256:…]                   R256 (0e0a6edd) in the same registry: enables block r256
 *   [DOT_PG15_IMAGE=postgres@sha256:…]           a Debian postgres:15 image: enables block pg15
 *   [DOT_PROJECT_PREFIX=dbs]                     project names <prefix>-pg<major>-<block>; never shared between runs
 *     node packages/rab-docker/deploy-order-tests/run-db-setup-tests.cjs <16|17|18> <out-dir>
 *          [--blocks=one,fail,manual,dep,race,ref,r256,pg15,lock] [--only=O1,F1,...] [--keep]
 *     node packages/rab-docker/deploy-order-tests/run-db-setup-tests.cjs --self-test     (pure helpers, no Docker)
 *   (--blocks=a or b, the retired mode names, run block one; c runs block manual.)
 *
 * Blocks (each its own disposable project, run one after another, `down --volumes` after each):
 *   one     (was a + b) a DigitalOcean-like admin: doadmin, NOSUPERUSER NOBYPASSRLS CREATEROLE CREATEDB LOGIN, owner of the
 *           database, made by the superuser bootstrap of this test. db-setup gets PG_DATABASE_URL=<doadmin URL> + APP_SECRET
 *           only. O1 fresh install: db-setup exits 0; the hand-over is one credential-free line; API + Worker healthy; the
 *           API never migrates; crewflow_owner NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE NOREPLICATION, owns no tenant
 *           table; RLS on every tenant table; no-context reads 0 rows; the posture goldens (this major) unchanged; every
 *           session crewflow_owner over TLS; no admin credential in any app process / definition / the rendered config;
 *           the hand-over volume rw on db-setup only. O2 idempotent: a second `up` and a one-off db-setup both exit 0 and
 *           change NOTHING (roles + attributes + verifiers, memberships, grants, RLS flags, policies, functions, default
 *           privileges, the ledger, the hand-over bytes); down + up neither. O3 the boot gate: CREATEROLE re-granted ->
 *           rab-api refuses; the next `up` removes it. O4 a wrong APP_SECRET: rab-api / rab-worker started without db-setup
 *           refuse (28P01 / "the database login is wrong"), values never printed; db-setup with the new APP_SECRET resets
 *           the password (H42, the same role) and the apps start. O5 refusals (64): the admin URL or PG_ADMIN_URL on rab-api /
 *           rab-worker, an empty crewflow_owner password; db-setup with a crewflow_owner URL, PG_DATABASE_APP_PASSWORD, a
 *           short APP_SECRET. O6 schema vs image: a hand-over to an unmigrated database -> rab-api exits 65; a ledger AHEAD of
 *           the image (a rollback) -> the owner's C-1 WARNING, not a refusal. S8 the log scan.
 *   fail    F1 a wrong admin password: db-setup exits non-zero, rab-api / rab-worker never start, nothing created, no
 *           hand-over; F2 fixed: healthy; F3 CREWFLOW_MIGRATION_APPROVAL_MODE=token without approval on a database with a
 *           pending migration: db-setup refuses, the apps never start; F4 mode none again: healthy.
 *   manual  (was mode c) the manual fallback: crewflow_owner made by hand (01-crewflow-owner.sql). M1 db-setup with only the
 *           crewflow_owner URL is refused (it needs the admin URL). M2 with the admin URL: the hand-made role is kept (same
 *           oid), its password reset to the derived one (H42), CREATEROLE removed, apps healthy. C1-C3 the REAL bootstrap
 *           child in pass-through mode (crewflow_owner URL only): read-only; a wrong password refused 64; an unmarked
 *           CREATEROLE on a complete schema refused 64.
 *   dep     S11 `depends_on` ignored: rab-api / rab-worker started BEFORE db-setup refuse (no hand-over) and restart; healthy
 *           once db-setup has run.
 *   race    S9 two db-setup runs at once on a fresh database: both exit 0, one creates, one migrate child applies all, the
 *           other none; a third run changes nothing.
 *   ref     the H1 / N1 / N2 refusals on the admin path (the bundled superuser): SP, H1a, H1b, N2; N1 the transition-shaped
 *           database: the admin path refused, the pass-through child works and writes nothing.
 *   r256    S7 an R256 database (hand-made crewflow_owner) upgrades to NEW: db-setup keeps the role, resets its password to the
 *           derived one (H42), migrates, removes CREATEROLE in the same run; data, money, FKs, tenant ownership, RLS identical.
 *   pg15    S10C PostgreSQL 15: refused 64, nothing created.
 *   lock    M1L one server per data volume.
 *
 * Limits: at most six running containers of this run (db, rab-redis, rab-api, rab-worker + the registry, + db-setup or one
 * one-off). Secrets are generated per run under <out>/secrets-<project> (outside the repository), reach the containers only
 * through env files; every captured output is redacted before it is written or printed; secret checks only COUNT matches.
 * Results: <out>/RESULTS.json, SUMMARY.md, run.log, evidence/.
 */
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

const L = require('./upgrade-lib.cjs');

const argv = process.argv.slice(2);

// ------------------------------------------------------------------------------------------------ pure helpers (no I/O)
/**
 * The crewflow_owner password db-setup derives from APP_SECRET (one-url.ts deriveOwnerPassword: HKDF-SHA256 over the exact
 * bytes, empty salt, info ONE_URL_PASSWORD_INFO[:counter], 32 bytes, base64url, the first strong value). upgrade-lib's copy
 * is used when it exports one; this one is pinned to one-url.spec.ts's golden vector by --self-test.
 */
const OWNER_PASSWORD_INFO = 'crewflow:database:crewflow_owner-password:v1';
function strongOwnerPassword(pw) {
  if (pw.length < 32 || new Set(pw).size < 10) return false;
  for (let period = 1; period <= pw.length / 2; period += 1) if (pw.length % period === 0 && pw.slice(0, period).repeat(pw.length / period) === pw) return false;
  return true;
}
function localDerivedOwnerPassword(appSecret) {
  if (typeof appSecret !== 'string' || appSecret.length < 32 || appSecret !== appSecret.trim()) throw new Error('APP_SECRET must be 32+ characters without surrounding whitespace');
  for (let counter = 0; counter < 8; counter += 1) {
    const info = `${OWNER_PASSWORD_INFO}${counter === 0 ? '' : `:${counter}`}`;
    const pw = Buffer.from(crypto.hkdfSync('sha256', Buffer.from(appSecret, 'utf8'), Buffer.alloc(0), info, 32)).toString('base64url');
    if (strongOwnerPassword(pw)) return pw;
  }
  throw new Error('no strong derived value in 8 counters');
}
function derivedOwnerPassword(appSecret) {
  const pw = typeof L.derivedOwnerPassword === 'function' ? L.derivedOwnerPassword(appSecret) : localDerivedOwnerPassword(appSecret);
  return L.rememberSecret(pw);
}
/** The hand-over db-setup writes for these suites' bundled db (the admin URL minus its login and password). */
const HANDOVER_FILE = '/run/crewflow/db-target/target';
const HANDOVER_RE = /^postgres(?:ql)?:\/\/db:5432\/([a-z_]+)\?[^\s@#]*\bsslmode=verify-full\b[^\s@#]*$/;
/** One line, exactly the shape above, naming `database`, no `@` (no login, no password). */
function handoverProblems(text, database = 'crewflow') {
  const t = String(text);
  const lines = t.split('\n');
  if (lines.length > 2 || (lines.length === 2 && lines[1] !== '')) return 'more than one line';
  const m = HANDOVER_RE.exec(lines[0]);
  if (!m) return 'not postgresql://db:5432/<database>?sslmode=verify-full (or it carries a login / password)';
  if (m[1] !== database) return `names database ${m[1]}, not ${database}`;
  return null;
}
const snapDiff = (a, b) => {
  const x = JSON.parse(a);
  const y = JSON.parse(b);
  const keys = [...new Set([...Object.keys(x), ...Object.keys(y)])];
  return keys.filter((k) => JSON.stringify(x[k]) !== JSON.stringify(y[k])).join(', ') || 'none';
};
const sha = (t) => crypto.createHash('sha256').update(String(t)).digest('hex');

if (argv[0] === '--self-test') {
  const fails = [];
  const ok = (c, what) => {
    if (!c) fails.push(what);
  };
  ok(localDerivedOwnerPassword(`${'s'.repeat(32)}-one-url-golden`) === 'nq4DQiMU4gnrIVG6srhs27NIcrkd5MjdI3sYDL5y5TY', 'derivation matches one-url.spec.ts golden vector');
  ok(localDerivedOwnerPassword('a'.repeat(48)) !== localDerivedOwnerPassword('b'.repeat(48)), 'different secrets derive different passwords');
  ok(/^[A-Za-z0-9_-]{43}$/.test(localDerivedOwnerPassword('x'.repeat(40))), 'a derived password is 43 base64url characters');
  let threw = false;
  try {
    localDerivedOwnerPassword(' '.repeat(2) + 'y'.repeat(40));
  } catch {
    threw = true;
  }
  ok(threw, 'surrounding whitespace is refused');
  ok(handoverProblems('postgresql://db:5432/crewflow?sslmode=verify-full\n') === null, 'the hand-over shape is accepted');
  ok(handoverProblems('postgresql://db:5432/crewflow_empty?sslmode=verify-full\n', 'crewflow_empty') === null, 'another database by name');
  ok(handoverProblems('postgresql://crewflow_owner:pw@db:5432/crewflow?sslmode=verify-full\n') !== null, 'a login in the hand-over is refused');
  ok(handoverProblems('postgresql://db:5432/crewflow?sslmode=verify-full\nx\n') !== null, 'two lines are refused');
  ok(handoverProblems('postgresql://db:5432/crewflow?sslmode=require\n') !== null, 'sslmode other than verify-full is refused');
  ok(handoverProblems('postgresql://db:5432/other?sslmode=verify-full') !== null, 'the wrong database is refused');
  ok(snapDiff(JSON.stringify({ a: 1, b: 2 }), JSON.stringify({ a: 1, b: 3 })) === 'b', 'snapDiff names the changed key');
  ok(snapDiff(JSON.stringify({ a: 1 }), JSON.stringify({ a: 1, c: 0 })) === 'c', 'snapDiff names an added key');
  ok(JSON.stringify(L.parseInitialStep('x\nDOT_INITIAL_STEP 0.8.0 0.8.0_WorkspaceScanIndexes_1786724360000\n')) === '{"version":"0.8.0","step":"0.8.0_WorkspaceScanIndexes_1786724360000"}', 'the initial-step line is parsed');
  ok(L.parseInitialStep('DOT_INITIAL_STEP 0.8.0 0.7.0_HwsCutover_1786721540100') === null, 'a step of another version is refused');
  ok(L.parseInitialStep("DOT_INITIAL_STEP 0.8.0 0.8.0_X';DROP") === null && L.parseInitialStep('DOT_INITIAL_STEP 08.0 08.0_X') === null, 'a malformed version or step is refused');
  ok(L.parseInitialStep('DOT_INITIAL_STEP 0.8.0 0.8.0_A\nDOT_INITIAL_STEP 0.8.0 0.8.0_B') === null && L.parseInitialStep('') === null, 'two lines or none are refused');
  if (typeof L.derivedOwnerPassword === 'function') ok(L.derivedOwnerPassword(`${'s'.repeat(32)}-one-url-golden`) === 'nq4DQiMU4gnrIVG6srhs27NIcrkd5MjdI3sYDL5y5TY', "upgrade-lib's derivation matches too");
  console.log(fails.length ? `self-test FAILED: ${fails.join('; ')}` : 'self-test ok');
  process.exit(fails.length ? 1 : 0);
}

const MAJOR = argv[0];
// Git Bash hands over /c/... paths; on Windows node would resolve them to C:\c\..., so map the drive prefix.
const OUT = argv[1] ? path.resolve(process.platform === 'win32' ? argv[1].replace(/^\/([a-z])\//i, '$1:/') : argv[1]) : '';
const KEEP = argv.includes('--keep');
const ALL_BLOCKS = 'one,fail,manual,dep,race,ref,r256,pg15,lock';
const BLOCK_ALIASES = { a: 'one', b: 'one', c: 'manual' };
const BLOCKS = [...new Set((argv.find((a) => a.startsWith('--blocks=')) ?? `--blocks=${ALL_BLOCKS}`).slice(9).split(',').filter(Boolean).map((b) => BLOCK_ALIASES[b] ?? b))];
/** --only=<ids>: run only these cases (the others of a selected block are skipped and not reported). */
const ONLY = (argv.find((a) => a.startsWith('--only=')) ?? '').slice(7).split(',').filter(Boolean);
function fail(msg) {
  console.error(msg);
  process.exit(2);
}
if (!['16', '17', '18'].includes(MAJOR) || !OUT) fail(`usage: run-db-setup-tests.cjs <16|17|18> <out-dir> [--blocks=${ALL_BLOCKS}] [--only=O1,F1,...] [--keep] | --self-test`);
const unknown = BLOCKS.filter((b) => !ALL_BLOCKS.split(',').includes(b));
if (unknown.length) fail(`unknown block(s): ${unknown.join(', ')} (known: ${ALL_BLOCKS})`);
const DIGEST = /^sha256:[0-9a-f]{64}$/;
const REF = /^[a-z0-9./_:-]+@sha256:[0-9a-f]{64}$/;
if (!DIGEST.test(process.env.DOT_NEW_DIGEST ?? '')) fail('DOT_NEW_DIGEST must be sha256:<64 hex>');
if (process.env.DOT_R256_DIGEST && !DIGEST.test(process.env.DOT_R256_DIGEST)) fail('DOT_R256_DIGEST must be sha256:<64 hex> when set');
for (const k of ['DOT_PG_IMAGE', 'DOT_REDIS_IMAGE']) if (!REF.test(process.env[k] ?? '')) fail(`${k} must be <repository>@sha256:<64 hex>`);
if (process.env.DOT_PG15_IMAGE && !REF.test(process.env.DOT_PG15_IMAGE)) fail('DOT_PG15_IMAGE must be <repository>@sha256:<64 hex> when set');
if (!/^127\.0\.0\.1:\d+\/[a-z0-9._/-]+$/.test(process.env.DOT_REPOSITORY ?? '')) fail('DOT_REPOSITORY must be a LOCAL registry repository (127.0.0.1:<port>/<name>)');
const REPO_ROOT = path.resolve(__dirname, '..', '..', '..');
const rel = path.relative(REPO_ROOT.toLowerCase(), OUT.toLowerCase());
if (rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel))) fail('the output directory must be OUTSIDE the repository (it holds per-run secrets)');
const PREFIX = process.env.DOT_PROJECT_PREFIX || 'dbs';
if (!/^[a-z][a-z0-9-]{0,15}$/.test(PREFIX)) fail('DOT_PROJECT_PREFIX must match ^[a-z][a-z0-9-]{0,15}$');

const REPO = process.env.DOT_REPOSITORY;
const NEW = process.env.DOT_NEW_DIGEST;
const R256 = process.env.DOT_R256_DIGEST || null;
const PG_IMAGE = process.env.DOT_PG_IMAGE;
const PG15_IMAGE = process.env.DOT_PG15_IMAGE || null;
const REGISTRY_CONTAINER = process.env.DOT_REGISTRY_CONTAINER || 'deploy-order-registry';
const MAX_CONTAINERS = 6; // + the one-shot db-setup or one one-off beside a running stack
const LOGGING_OVERLAY = 'deploy-order-tests/docker-compose.db-setup-logging.yml';
const BOOTSTRAP_APP = 'crewflow-owner-bootstrap';
const DB_CA = '/run/crewflow/db-ca/ca.crt';
const API_ONE_OFF = ['node', 'packages/rab-server/dist/command/main.js', 'help']; // allow-listed (api-prestart.sh)
const CHECK_PENDING = ['node', 'packages/rab-server/dist/database/typeorm/scripts/check-pending-migrations.js']; // allow-listed
const GOLDEN_DIR_REPO = path.join(REPO_ROOT, 'packages', 'rab-server', 'src', 'database', 'typeorm', 'core');
const GOLDEN_DIR_IMAGE = '/app/packages/rab-server/dist/database/typeorm/core';
const MSG = {
  // owner-bootstrap.ts OWNER_BOOTSTRAP_MESSAGES (the fixed refusal texts compared exactly, the outcome lines loosely).
  pgTooOld: 'PostgreSQL 15 is not supported; use 16-18 (PostgreSQL 16, 17 or 18). Nothing was created. Refusing.',
  privileged: (attrs) => `crewflow_owner exists with ${attrs}; Crewflow never runs as a privileged login.`,
  ownerOwnsDatabase: /crewflow_owner owns this database/,
  searchPathDefault: /search_path default is set/,
  readyCreated: /crewflow_owner is ready \(created/,
  readyUnchanged: /crewflow_owner is ready \((existing crewflow_owner, checked read-only, )?unchanged/,
  readyReset: /crewflow_owner is ready \(password set/,
  h42Audit: /AUDIT crewflow_owner password reset \(owner decision H42\)/,
  ownerUrlAuth: /Without PG_ADMIN_URL db-setup never changes the password/,
  ownerUrlCreateRoleComplete: /has CREATEROLE although the schema is complete/,
  // one-url-start.ts ONE_URL_START_MESSAGES / db-setup.sh
  hardened: /one-URL harden: crewflow_owner holds no CREATEROLE \(step: ([a-z-]+)\)/,
  setupDone: /db-setup: done \(crewflow_owner ready, no CREATEROLE, schema current/,
  appsDoNotStart: /rab-api and rab-worker do not start/,
  setupNeedsAdmin: /PG_DATABASE_URL logs in as crewflow_owner, but db-setup needs the ADMIN URL/,
  appPasswordRetired: /PG_DATABASE_APP_PASSWORD is retired \(H250\)/,
  appSecretShort: /APP_SECRET is empty or shorter than 32 characters/,
  tokenRefused: /CREWFLOW_MIGRATION_APPROVAL_MODE=token needs CREWFLOW_MIGRATION_APPROVED/,
  // api-prestart.sh / worker-start.sh
  adminUrlRefusal: /PG_DATABASE_URL is a database admin login\. The admin URL belongs ONLY to the one-shot db-setup job/,
  adminVarRefusal: /PG_ADMIN_URL must never be set on the (api|worker) service/,
  emptyPassword: /PG_DATABASE_URL has an empty crewflow_owner password/,
  handoverMissing: /the db-setup hand-over \(\/run\/crewflow\/db-target\/target\) is missing or unreadable/,
  schemaBehind: /the schema is behind this code/,
  apiNeverMigrates: /DISABLE_DB_MIGRATIONS=true - this process never migrates/,
  loginWrong: /28P01|password authentication failed|the database login is wrong/,
  migrationGuardWarning: /\[migration-guard\] WARNING/,
};

fs.mkdirSync(path.join(OUT, 'evidence'), { recursive: true });
const results = [];
const logLines = [];
const projects = [];
let peak = { count: 0, at: '', names: [] };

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

function writeResults() {
  fs.writeFileSync(path.join(OUT, 'RESULTS.json'), JSON.stringify({ major: MAJOR, image: imageRef(NEW), r256: R256 && imageRef(R256), pgImage: PG_IMAGE, peak, results }, null, 2));
}

/** One case. A throw or a failed check fails it; the block continues with its next case. */
async function step(id, owner, title, fn, p) {
  if (ONLY.length && !ONLY.includes(id)) return true;
  const r = { id, owner, title, status: 'NOT RUN', checks: [], notes: [] };
  results.push(r);
  note(`=== ${id} (owner ${owner}) ${title}`);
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
  }
  if (p && r.status === 'FAIL') for (const svc of ['db', 'db-setup', 'rab-api', 'rab-worker']) evidence(`${id}-failure-${svc}.log`, L.run('docker', ['logs', '--tail', '400', p.container(svc)]).out);
  note(`=== ${id} ${r.status}`);
  writeResults();
  return r.status === 'PASS';
}

// ------------------------------------------------------------------------------------------------------------ helpers
/** Every compose / docker output of a project, kept (raw, in memory only) for the log scan. */
const transcripts = new Map();
function keep(p, label, out) {
  if (!transcripts.has(p.name)) transcripts.set(p.name, []);
  transcripts.get(p.name).push(`--- ${label}\n${out}`);
}

function project(block, { ownerInit = false, logging = true } = {}) {
  const p = new L.Project(`${PREFIX}-pg${MAJOR}-${block}`, OUT, { ownerInit, extra: logging ? [LOGGING_OVERLAY] : [] });
  projects.push(p);
  return p;
}

/**
 * compose.env, the H250 shape (what the operator sets): the image, PG_DATABASE_PASSWORD (the bundled db; compose builds
 * db-setup's default admin URL from it), APP_SECRET and, for an external-style admin, PG_DATABASE_URL = the admin URL.
 * NO PG_DATABASE_APP_PASSWORD. `legacyAppPassword` (block r256's R256 phase only): the pre-H250 shape that image needs.
 * Returns the crewflow_owner password derived from APP_SECRET.
 */
function use(p, { digest = NEW, adminUrl = null, appSecret = L.secrets.appSecret, pgImage = PG_IMAGE, legacyAppPassword = null, extra = {} } = {}) {
  const S = p.secretsDir.replace(/\\/g, '/');
  L.rememberSecret(appSecret);
  const derived = derivedOwnerPassword(appSecret);
  p.appSecret = appSecret;
  p.ownerPassword = legacyAppPassword ?? derived;
  p.appPassword = legacyAppPassword ?? derived;
  if (legacyAppPassword) L.rememberSecret(legacyAppPassword);
  const lines = {
    CREWFLOW_IMAGE_REPOSITORY: REPO,
    CREWFLOW_IMAGE_TAG: digest,
    CREWFLOW_REDIS_IMAGE: process.env.DOT_REDIS_IMAGE,
    CREWFLOW_POSTGRES_IMAGE: pgImage,
    CREWFLOW_SECRETS_DIR: S,
    PG_DATABASE_PASSWORD: L.secrets.dbPassword,
    APP_SECRET: appSecret,
    ...(adminUrl ? { PG_DATABASE_URL: adminUrl } : {}),
    ...(legacyAppPassword ? { PG_DATABASE_APP_PASSWORD: legacyAppPassword } : {}),
    // BUG-001: a production rab-api refuses to start without the edge Worker's shared secret (compose interpolates it).
    CREWFLOW_EDGE_PROXY_SECRET: L.secrets.edgeProxy,
    ...extra,
    CREWFLOW_API_MEM_LIMIT: '1024m',
    CREWFLOW_API_CPUS: '2',
    CREWFLOW_WORKER_MEM_LIMIT: '1536m',
    CREWFLOW_WORKER_CPUS: '2',
    CREWFLOW_REDIS_MAXMEMORY: '128mb',
    CREWFLOW_POSTGRES_MEM_LIMIT: '768m',
    CREWFLOW_POSTGRES_CPUS: '2',
  };
  fs.writeFileSync(p.envFile, `${Object.entries(lines).map(([k, v]) => `${k}=${v}`).join('\n')}\n`);
  return derived;
}

/**
 * An image older than DB-SETUP (R256) under THIS release's files: PREV_OVERLAY (the previous release's start-up, not edited)
 * plus the start-up this release's files took away from it (rab-api: DISABLE_DB_MIGRATIONS "" and migrate on start; the
 * Worker health check with the provisioner-off prefix those images need). upgrade-lib's Project adds its own generated
 * copy (legacyAppOverlay) when it has one; otherwise this run generates the same file into OUT (never the repository).
 */
const LEGACY_START_TEXT = [
  '# GENERATED by run-db-setup-tests.cjs - TEST-ONLY, never committed: the start-up an image older than DB-SETUP needs',
  '# under the H250 files, beside docker-compose.deploy-order-prev.yml.',
  'services:',
  '  rab-api:',
  '    environment:',
  '      DISABLE_DB_MIGRATIONS: ""',
  '      CREWFLOW_MIGRATE_ON_START: "true"',
  '      CREWFLOW_MIGRATION_APPROVAL_MODE: ${CREWFLOW_MIGRATION_APPROVAL_MODE:-none}',
  '  rab-worker:',
  '    healthcheck:',
  '      test: ["CMD", "env", "CREWFLOW_PROVISIONER_ENABLED=false", "node", "/opt/crewflow-bundle/worker-bundle-health.cjs"]',
  '',
].join('\n');
function setPrevStart(p, on) {
  const mine = path.join(OUT, 'legacy-app-start.db-setup-tests.generated.yml');
  p.extra = p.extra.filter((f) => f !== mine);
  p.setPrev(on);
  if (on && !p.files.some((f) => /legacy-app-start/.test(String(f)))) {
    fs.writeFileSync(mine, LEGACY_START_TEXT);
    p.extra.push(mine);
    p.refreshFiles();
  }
}

function deploy(p, label) {
  const d = p.deploy();
  keep(p, label, d.out);
  evidence(`${p.name}-${label}.log`, d.out);
  return d;
}

/**
 * A one-off container of `service` (db-setup, rab-api or rab-worker), no dependencies started: the default entrypoint unless
 * `entrypoint` / `cmd` are given. `env`: variables handed over as `-e NAME` (the value travels in the compose process's
 * environment, never argv). `volumes`: extra `-v` bind mounts (read-only test files).
 */
function oneOff(p, service, label, { entrypoint, cmd = [], timeout = 300_000, env = {}, volumes = [] } = {}) {
  const args = ['run', '--rm', '-T', '--no-deps', ...Object.keys(env).flatMap((k) => ['-e', k]), ...volumes.flatMap((v) => ['-v', v]), ...(entrypoint ? ['--entrypoint', entrypoint] : []), service, ...cmd];
  const t0 = Date.now();
  const r = p.compose(args, { timeout, env });
  keep(p, label, r.out);
  evidence(`${p.name}-${label}.log`, r.out);
  return { ...r, ms: Date.now() - t0 };
}

const ATTRS = ['oid', 'super', 'inherit', 'createrole', 'createdb', 'login', 'replication', 'bypassrls', 'validUntil', 'verifierSha'];
/** A role as pg_authid has it (the verifier only as a sha256 of it; nothing is printed but booleans and the oid). */
function role(p, name = 'crewflow_owner') {
  const v = p.psql(
    `SELECT r.oid || '|' || r.rolsuper || '|' || r.rolinherit || '|' || r.rolcreaterole || '|' || r.rolcreatedb || '|' || r.rolcanlogin || '|' || r.rolreplication || '|' || r.rolbypassrls || '|' || coalesce(r.rolvaliduntil::text, '-') || '|' || encode(sha256(convert_to(coalesce(r.rolpassword, ''), 'UTF8')), 'hex') FROM pg_authid r WHERE r.rolname = '${name}'`,
  );
  if (!v) return null;
  const parts = v.split('|');
  return Object.fromEntries(ATTRS.map((k, i) => [k, parts[i]]));
}
const T = (v) => v === 't' || v === 'true'; // boolean || text renders 'true' / 'false'
const roleShape = (r) => (r ? `oid ${r.oid}: ${T(r.super) ? 'SUPERUSER' : 'NOSUPERUSER'} ${T(r.bypassrls) ? 'BYPASSRLS' : 'NOBYPASSRLS'} ${T(r.replication) ? 'REPLICATION' : 'NOREPLICATION'} ${T(r.createdb) ? 'CREATEDB' : 'NOCREATEDB'} ${T(r.createrole) ? 'CREATEROLE' : 'NOCREATEROLE'} ${T(r.inherit) ? 'INHERIT' : 'NOINHERIT'} ${T(r.login) ? 'LOGIN' : 'NOLOGIN'} valid-until ${r.validUntil}` : '(absent)');
/** The owner-login shape after setup (owner 05:55 item 4): NOSUPERUSER, NOBYPASSRLS, NOCREATEDB, NOCREATEROLE, NOREPLICATION, LOGIN. */
const ownerLoginShape = (r) => Boolean(r) && !T(r.super) && !T(r.bypassrls) && !T(r.replication) && !T(r.createdb) && !T(r.createrole) && T(r.login) && r.validUntil === '-';
function dbAcl(p, db = 'crewflow') {
  return p.psql(`SELECT coalesce(datacl::text, '') FROM pg_database WHERE datname = '${db}'`);
}
/** Client sessions other than the test's own: user|application_name|ssl|count. */
function sessions(p) {
  return p
    .psql(
      `SELECT a.usename || '|' || coalesce(a.application_name, '') || '|' || coalesce(s.ssl::text, 'false') || '|' || count(*) FROM pg_stat_activity a LEFT JOIN pg_stat_ssl s ON s.pid = a.pid WHERE a.backend_type = 'client backend' AND a.pid <> pg_backend_pid() AND coalesce(a.application_name, '') <> '${L.TEST_APP_NAME}' GROUP BY a.usename, a.application_name, s.ssl ORDER BY 1`,
    )
    .split('\n')
    .filter(Boolean)
    .map((l) => {
      const [user, app, ssl, count] = l.split('|');
      return { user, app, ssl: ssl === 'true', count: Number(count) };
    });
}
function checkSessions(p, check, label) {
  const s = sessions(p);
  const apps = s.map((x) => `${x.user}/${x.app}${x.ssl ? '/tls' : '/PLAIN'} x${x.count}`).join(', ');
  check(s.length > 0 && s.every((x) => x.user === 'crewflow_owner'), `${label}: every client session's session_user is crewflow_owner (${apps || 'none'})`);
  check(s.length > 0 && s.every((x) => x.ssl), `${label}: every client session is TLS (verify-full against the bundled db's own CA)`);
  return s;
}

/**
 * Admin connections in the db log (log_connections=on): every `connection authorized` line of an ADMIN user after the
 * image's init phase. Allowed: db-setup's own admin session (application_name crewflow-owner-bootstrap), the test's own psql
 * sessions and the db's healthcheck. Returns the others.
 */
function adminConnections(p, adminUsers) {
  const log = p.logs(L.DB_SERVICE);
  const start = log.lastIndexOf('PostgreSQL init process complete');
  const body = start >= 0 ? log.slice(start) : log;
  const seen = new Map();
  for (const m of body.matchAll(/connection authorized: user=(\S+) database=(\S+)(?: application_name=(\S+))?/g)) {
    const key = `${m[1]}|${m[3] ?? ''}`;
    seen.set(key, (seen.get(key) ?? 0) + 1);
  }
  const all = [...seen.entries()].map(([k, n]) => ({ user: k.split('|')[0], app: k.split('|')[1], n }));
  const admin = all.filter((x) => adminUsers.includes(x.user));
  return { all, admin, others: admin.filter((x) => x.app !== BOOTSTRAP_APP && x.app !== L.TEST_APP_NAME && x.app !== 'pg_isready') };
}

const ENVIRON_SCRIPT = [
  'read -r S1; read -r S2; read -r S3',
  'for d in /proc/[0-9]*; do',
  '  p=${d#/proc/}',
  '  e=$(tr "\\0" "\\n" < "$d/environ" 2>/dev/null) || { echo "$p|gone"; continue; }',
  '  [ -n "$e" ] || { c=$(tr "\\0" " " < "$d/cmdline" 2>/dev/null | cut -c1-90); echo "$p|empty|||$c"; continue; }',
  '  case "$e" in *DOT_ENVIRON_PROBE=1*) continue;; esac',
  '  h=0',
  '  for s in "$S1" "$S2" "$S3"; do case "$e" in *"$s"*) h=1;; esac; done',
  '  u=$(printf "%s\\n" "$e" | sed -n "s#^PG_DATABASE_URL=[a-z]*://\\([^:@/]*\\).*#\\1#p")',
  '  w=$(printf "%s\\n" "$e" | grep -cE "^PG_DATABASE_(APP_)?PASSWORD=")',
  '  c=$(tr "\\0" " " < "$d/cmdline" 2>/dev/null | cut -c1-90)',
  '  echo "$p|$h|$u|$w|$c"',
  'done',
  // The probe itself (a `docker exec`): it carries the container DEFINITION's environment (H250: PG_DATABASE_URL "").
  'e=$(tr "\\0" "\\n" < /proc/$$/environ); h=0; for s in "$S1" "$S2" "$S3"; do case "$e" in *"$s"*) h=1;; esac; done',
  'z=$(printf "%s\\n" "$e" | sed -n "s#^PG_DATABASE_URL=[a-z]*://\\([^:@/]*\\).*#\\1#p")',
  'echo "probe|$h|${z:-unset}"',
].join('\n');

/**
 * Every process of a running container: does its /proc/<pid>/environ hold any sentinel (the admin passwords)? The sentinels
 * travel on stdin (never argv or the probe's environment); only flags are returned. Runs as the container user (uid 1000),
 * which is what can read the app processes' environ.
 */
function environScan(p, service, sentinels) {
  const pad = [...sentinels, L.hex(24), L.hex(24), L.hex(24)].slice(0, 3);
  const r = L.run('docker', ['exec', '-i', '-e', 'DOT_ENVIRON_PROBE=1', p.container(service), 'sh', '-c', ENVIRON_SCRIPT], { input: `${pad.join('\n')}\n`, timeout: 240_000 });
  if (r.code !== 0) throw new Error(`environ scan of ${service} failed (${r.code}): ${L.redact(r.out).slice(0, 300)}`);
  const rows = [];
  let probe = null;
  let probeUrl = '?';
  for (const line of r.stdout.split('\n').filter(Boolean)) {
    const f = line.split('|');
    if (f[0] === 'probe') {
      probe = f[1] === '1';
      probeUrl = f[2] ?? '?'; // the login of a docker exec process's PG_DATABASE_URL, or 'unset'
    } else if (f[1] !== 'gone') rows.push({ pid: f[0], hit: f[1] === '1', empty: f[1] === 'empty', urlUser: f[2] ?? '', pwVar: Number(f[3] || 0), cmd: (f[4] ?? '').trim() });
  }
  return { rows, probe, probeUrl };
}

/** The rendered compose config (never written or printed): each service's environment. */
function renderedConfig(p) {
  const r = p.compose(['config', '--format', 'json'], { timeout: 120_000 });
  if (r.code !== 0) throw new Error(`compose config failed (${r.code})`);
  return JSON.parse(r.stdout);
}
/**
 * H250 isolation (owner 05:55 items 1-3): the admin URL reaches db-setup ALONE. The running app processes hold
 * PG_DATABASE_URL = the crewflow_owner URL they built themselves; their DEFINITIONS hold no database URL at all
 * (PG_DATABASE_URL and PG_ADMIN_URL pinned ""), no password variable and no admin credential; in the rendered config only
 * db-setup has the admin URL, and no other service (the db aside, for the bundled superuser password) holds a sentinel.
 */
function checkEnviron(p, check, n, label, sentinels, { adminLogin, services = ['rab-api', 'rab-worker'] } = {}) {
  for (const svc of services) {
    const { rows, probe, probeUrl } = environScan(p, svc, sentinels);
    const desc = rows.map((x) => `pid ${x.pid} [${x.cmd.slice(0, 60)}] ${x.empty ? 'empty' : `${x.hit ? 'ADMIN-CREDENTIAL' : 'clean'} url-user=${x.urlUser || '-'}${x.pwVar ? ' PASSWORD-VARIABLE' : ''}`}`).join('; ');
    evidence(`${p.name}-${label}-${svc}-environ.txt`, desc.split('; ').join('\n'));
    const bad = rows.filter((x) => x.hit || x.pwVar || (x.urlUser && x.urlUser !== 'crewflow_owner'));
    check(rows.length > 1 && bad.length === 0, `${label}: none of ${svc}'s ${rows.length} processes holds an admin credential, a password variable or a non-crewflow_owner PG_DATABASE_URL${bad.length ? ` (FOUND in: ${bad.map((x) => `pid ${x.pid} ${x.cmd.slice(0, 40)}`).join(', ')})` : ''}`);
    const node = rows.filter((x) => /node .*main\.js/.test(x.cmd));
    check(node.length >= 1 && node.every((x) => x.urlUser === 'crewflow_owner'), `${label}: ${svc}'s runtime (${node.map((x) => `pid ${x.pid}`).join(', ') || 'not found'}) built PG_DATABASE_URL = the crewflow_owner login from the hand-over`);
    n(`${svc} processes: ${desc}`);
    check(probe === false && probeUrl === 'unset', `${label}: a \`docker exec\` process in ${svc} (the definition's environment) holds no admin credential and no database URL (PG_DATABASE_URL ${probeUrl})`);
    const def = L.run('docker', ['inspect', '-f', '{{range .Config.Env}}{{println .}}{{end}}', p.container(svc)], { timeout: 180_000 }).stdout;
    const urls = [...def.matchAll(/^([A-Z0-9_]+)=.*postgres(ql)?:\/\//gim)].map((m) => m[1]);
    check(
      !sentinels.some((x) => def.includes(x)) && !/^PG_DATABASE_(APP_)?PASSWORD=/m.test(def) && urls.length === 0 && /^PG_DATABASE_URL=$/m.test(def) && !/^PG_ADMIN_URL=./m.test(def) && !/^PG_ADMIN_DIRECT_URL=./m.test(def),
      `${label}: ${svc}'s container definition holds no admin credential, no password variable, no database URL (${urls.join(', ') || 'none'}); PG_DATABASE_URL and PG_ADMIN_URL are ""`,
    );
  }
  const cfg = renderedConfig(p);
  const env = (svc) => (cfg.services && cfg.services[svc] && cfg.services[svc].environment) || {};
  check(['rab-api', 'rab-worker'].every((svc) => env(svc).PG_DATABASE_URL === '' && env(svc).PG_ADMIN_URL === ''), `${label}: the rendered config pins rab-api / rab-worker PG_DATABASE_URL="" and PG_ADMIN_URL=""`);
  check(L.urlLogin(env('db-setup').PG_DATABASE_URL) === adminLogin, `${label}: the rendered config gives db-setup, and only db-setup, the admin URL (login ${L.urlLogin(env('db-setup').PG_DATABASE_URL) || '-'})`);
  const leaks = Object.keys(cfg.services || {})
    .filter((svc) => svc !== 'db-setup')
    .flatMap((svc) => {
      const text = JSON.stringify(cfg.services[svc]);
      const urlVars = Object.entries(env(svc)).filter(([, v]) => /postgres(ql)?:\/\/[^\s]*@/i.test(String(v))).map(([k]) => `${svc}.${k}`);
      const hits = svc === L.DB_SERVICE ? [] : sentinels.filter((x) => text.includes(x)).map(() => `${svc}: a sentinel`);
      return [...urlVars, ...hits];
    });
  check(leaks.length === 0, `${label}: no other service of the rendered config holds a database URL with a login or an admin credential (${leaks.join(', ') || 'none'})`);
}

/** Counts of each secret in each text. Never returns or prints a value. */
function scanSecrets(texts, sentinels) {
  const found = [];
  for (const [tname, text] of Object.entries(texts)) {
    for (const [sname, value] of Object.entries(sentinels)) {
      if (!value || value.length < 8) continue;
      const count = text.split(value).length - 1;
      if (count) found.push(`${sname} x${count} in ${tname}`);
    }
  }
  return found;
}
const VERIFIER_RE = /SCRAM-SHA-256\$\d+:[A-Za-z0-9+/=]+\$[A-Za-z0-9+/=]+:[A-Za-z0-9+/=]+/g;

function logTexts(p) {
  const texts = {};
  for (const svc of [L.DB_SERVICE, 'db-setup', 'rab-redis', 'rab-api', 'rab-worker']) texts[`${svc} log`] = L.run('docker', ['logs', p.container(svc)], { timeout: 120_000 }).out;
  texts['compose and one-off output'] = (transcripts.get(p.name) ?? []).join('\n');
  return texts;
}
function checkLogScan(p, check, n, sentinels, { nonSuperuserAdmin }) {
  const texts = logTexts(p);
  const found = scanSecrets(texts, sentinels);
  check(found.length === 0, `no secret (${Object.keys(sentinels).join(', ')}) in ${Object.keys(texts).length} logs (${found.join('; ') || 'none'})`);
  const verifiers = Object.entries(texts).map(([k, t]) => [k, (t.match(VERIFIER_RE) || []).length]).filter(([, c]) => c > 0);
  n(`verifiers: ${verifiers.map(([k, c]) => `${k} x${c}`).join(', ') || 'none'}`);
  if (nonSuperuserAdmin) check(verifiers.every(([k]) => k === `${L.DB_SERVICE} log`), 'a SCRAM verifier, if any, only in the db server log (the documented non-superuser residual: bind parameters), never in an app or db-setup log');
  else check(verifiers.length === 0, `no SCRAM verifier in any log (${verifiers.map(([k, c]) => `${k} x${c}`).join(', ') || 'none'})`);
}

/**
 * db-setup's log of its LAST run (the bootstrap, harden and doctor lines are relayed through the migrate child). `up`
 * may start the same one-shot container again, so its `docker logs` can hold several runs: only the last one counts.
 */
const SETUP_RUN_MARK = 'db-setup: setting up the database with the admin login';
const lastSetupRun = (log) => {
  const i = String(log).lastIndexOf(SETUP_RUN_MARK);
  return i >= 0 ? String(log).slice(i) : String(log);
};
const setupLog = (p) => lastSetupRun(p.logs('db-setup'));
const lastReady = (log) => log.trim().split('\n').filter((l) => l.includes('crewflow_owner is ready (')).pop() ?? '';
const hardenStep = (log) => ([...String(log).matchAll(new RegExp(MSG.hardened.source, 'g'))].pop() || [])[1] ?? '';
/** Whether this db-setup run removed CREATEROLE: its bootstrap step (a re-granted CREATEROLE on a complete schema is removed
 * there first) or its harden step. */
const removedCreateRole = (log) => hardenStep(log) === 'removed' || /\] bootstrap: The schema is complete for this image: CREATEROLE was removed from crewflow_owner/.test(String(log));
const setupExit = (p) => p.inspect('db-setup', '{{.State.Status}}|{{.State.ExitCode}}');
const bootstrapLines = (log) => log.split('\n').filter((l) => /\[owner-bootstrap\]|bootstrap: |harden: |one-URL /.test(l)).map((l) => l.replace(/^.*?(\[owner-bootstrap\]|bootstrap: |harden: |one-URL )/, '$1').trim());
const count = (text, needle) => text.split(needle).length - 1;

function migrateResults(log) {
  return [...log.matchAll(/TWENTY_MIGRATE_RESULT (\{.*\})/g)]
    .map((m) => {
      try {
        return JSON.parse(m[1]);
      } catch {
        return null;
      }
    })
    .filter(Boolean);
}

async function waitApp(p, { api = 600_000, worker = 300_000 } = {}) {
  await p.waitHealthy('rab-api', api);
  if (worker) await p.waitHealthy('rab-worker', worker);
}
const waitSetupExited = (p) => L.waitFor('db-setup to exit', () => p.inspect('db-setup', '{{.State.Status}}') === 'exited', 900_000, 2000);

function teardown(p) {
  if (KEEP) return;
  const d = p.down();
  note(`cleanup ${p.name}: compose down --volumes exit ${d.code}`);
}

/** The superuser bootstrap of a DigitalOcean-like admin (test fixture SQL, as a provider creates doadmin; never product SQL). */
function makeDoAdmin(p, password, { owner = true } = {}) {
  p.psql(`CREATE ROLE doadmin LOGIN NOSUPERUSER NOBYPASSRLS NOREPLICATION CREATEROLE CREATEDB PASSWORD '${password}';${owner ? ' ALTER DATABASE crewflow OWNER TO doadmin;' : ''}`);
}
async function dbUp(p, label) {
  const pull = p.compose(['pull', '--quiet'], { timeout: 600_000 });
  const up = p.compose(['up', '-d', '--wait', L.DB_SERVICE], { timeout: 300_000 });
  keep(p, label, `${pull.out}\n${up.out}`);
  if (pull.code !== 0 || up.code !== 0) throw new Error(`${p.name}: db did not come up (pull ${pull.code}, up ${up.code})`);
}

// ----------------------------------------------------------------------------------------- hand-over / snapshots / state
/** The hand-over as rab-api sees it (its read-only mount), read with `cat` in a one-off (no start-up script runs). */
function readHandover(p, label) {
  const r = oneOff(p, 'rab-api', label, { entrypoint: 'cat', cmd: [HANDOVER_FILE], timeout: 180_000 });
  return { code: r.code, text: r.stdout };
}
/** Replace the hand-over (test manipulation, O6): in a db-setup one-off, the only service that mounts the volume read-write. */
function writeHandover(p, label, line) {
  return oneOff(p, 'db-setup', label, { entrypoint: 'sh', cmd: ['-c', `rm -f ${HANDOVER_FILE} && printf '%s\\n' "$DOT_TARGET" > ${HANDOVER_FILE}`], env: { DOT_TARGET: line }, timeout: 180_000 });
}
/** The project's named volumes (names only). */
function projectVolumes(p) {
  return L.run('docker', ['volume', 'ls', '--format', '{{.Name}}', '--filter', `label=com.docker.compose.project=${p.name}`], { timeout: 60_000 })
    .stdout.split('\n')
    .filter(Boolean);
}
/** H250: the crewflow-db-target volume exists; db-setup mounts it read-write, rab-api / rab-worker read-only. */
function checkHandoverMounts(p, check, label) {
  const vols = projectVolumes(p);
  check(vols.includes(`${p.name}_crewflow-db-target`), `${label}: the hand-over volume ${p.name}_crewflow-db-target exists (${vols.join(', ') || 'none'})`);
  for (const [svc, rw] of [['db-setup', true], ['rab-api', false], ['rab-worker', false]]) {
    const r = L.run('docker', ['inspect', '-f', '{{json .Mounts}}', p.container(svc)], { timeout: 180_000 });
    const m = r.code === 0 ? (JSON.parse(r.stdout || '[]') || []).find((x) => x.Destination === '/run/crewflow/db-target') : null;
    check(Boolean(m) && m.RW === rw && String(m.Name || '').endsWith('crewflow-db-target'), `${label}: ${svc} mounts the hand-over volume ${rw ? 'read-write' : 'READ-ONLY'} (${m ? `RW=${m.RW}` : 'not mounted'})`);
  }
}
/** The owners of every tenant table (a table with an organisation_id column), comma-separated. */
function tenantTableOwners(p) {
  return p.psql(
    `SELECT coalesce(string_agg(DISTINCT c.relowner::regrole::text, ',' ORDER BY c.relowner::regrole::text), '') FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace JOIN pg_attribute a ON a.attrelid = c.oid AND a.attname = 'organisation_id' AND NOT a.attisdropped WHERE c.relkind IN ('r', 'p') AND n.nspname NOT IN ('pg_catalog', 'information_schema')`,
  );
}
/** Tenant tables (not partitions) WITHOUT row level security enabled: must be none (CLAUDE.md: ENABLE on every tenant table). */
function tenantTablesWithoutRls(p) {
  return p.psql(
    `SELECT count(*) || '/' || (SELECT count(*) FROM pg_class c2 JOIN pg_namespace n2 ON n2.oid = c2.relnamespace JOIN pg_attribute a2 ON a2.attrelid = c2.oid AND a2.attname = 'organisation_id' AND NOT a2.attisdropped WHERE c2.relkind IN ('r', 'p') AND NOT c2.relispartition AND n2.nspname NOT IN ('pg_catalog', 'information_schema')) FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace JOIN pg_attribute a ON a.attrelid = c.oid AND a.attname = 'organisation_id' AND NOT a.attisdropped WHERE c.relkind IN ('r', 'p') AND NOT c.relispartition AND NOT c.relrowsecurity AND n.nspname NOT IN ('pg_catalog', 'information_schema')`,
  );
}
/** Everything about crewflow_owner and the database a setup run could change; compared as one string (no secret values). */
function dbSnapshot(p) {
  const r = role(p);
  const members = p.psql(
    `SELECT coalesce(string_agg(b.rolname || ':' || m.inherit_option || '/' || m.set_option || '/' || m.admin_option, ',' ORDER BY b.rolname), '') FROM pg_auth_members m JOIN pg_roles b ON b.oid = m.roleid WHERE m.member = (SELECT oid FROM pg_roles WHERE rolname = 'crewflow_owner')`,
  );
  const settings = p.psql(`SELECT coalesce(string_agg(coalesce(d.datname, '-') || '/' || coalesce(r.rolname, '-') || '=' || array_to_string(s.setconfig, ';'), ',' ORDER BY 1), '') FROM pg_db_role_setting s LEFT JOIN pg_database d ON d.oid = s.setdatabase LEFT JOIN pg_roles r ON r.oid = s.setrole`);
  const owner = p.psql(`SELECT datdba::regrole::text FROM pg_database WHERE datname = 'crewflow'`);
  const roles = p.psql(`SELECT count(*) FROM pg_roles`);
  return JSON.stringify({ role: r, comment: roleComment(p), acl: dbAcl(p), members, settings, owner, roles });
}
/** count:md5 of the rows `inner` returns as column x (ordered), so a change anywhere is seen and nothing is printed. */
const agg = (p, inner) => p.psql(`SELECT count(*) || ':' || md5(coalesce(string_agg(x, ',' ORDER BY x), '')) FROM (${inner}) s`);
const USER_NS = `n.nspname NOT IN ('pg_catalog', 'information_schema') AND n.nspname !~ '^pg_(toast|temp)'`;
/**
 * O2's full snapshot: dbSnapshot + every role's attributes and verifier (hashed), every membership, every relation's owner,
 * ACL and RLS / FORCE flags, schemas, functions (owner, ACL, SECURITY DEFINER, settings, body), policies, default
 * privileges, databases, the migration ledger and the hand-over bytes.
 */
function fullSnapshot(p, handover) {
  return JSON.stringify({
    base: JSON.parse(dbSnapshot(p)),
    roles: agg(p, `SELECT rolname || '|' || rolsuper || rolinherit || rolcreaterole || rolcreatedb || rolcanlogin || rolreplication || rolbypassrls || '|' || coalesce(rolvaliduntil::text, '-') || '|' || md5(coalesce(rolpassword, '')) AS x FROM pg_authid`),
    memberships: agg(p, `SELECT m.roleid::regrole::text || '>' || m.member::regrole::text || '|' || m.admin_option || m.inherit_option || m.set_option || '|' || m.grantor::regrole::text AS x FROM pg_auth_members m`),
    relations: agg(p, `SELECT n.nspname || '.' || c.relname || '|' || c.relkind::text || '|' || c.relowner::regrole::text || '|' || coalesce(c.relacl::text, '') || '|' || c.relrowsecurity || '|' || c.relforcerowsecurity AS x FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace WHERE ${USER_NS}`),
    schemas: agg(p, `SELECT n.nspname || '|' || n.nspowner::regrole::text || '|' || coalesce(n.nspacl::text, '') AS x FROM pg_namespace n WHERE n.nspname !~ '^pg_(toast|temp)'`),
    functions: agg(p, `SELECT f.oid::regprocedure::text || '|' || f.proowner::regrole::text || '|' || coalesce(f.proacl::text, '') || '|' || f.prosecdef || '|' || coalesce(array_to_string(f.proconfig, ';'), '') || '|' || md5(f.prosrc) AS x FROM pg_proc f JOIN pg_namespace n ON n.oid = f.pronamespace WHERE ${USER_NS}`),
    policies: agg(p, `SELECT schemaname || '.' || tablename || '.' || policyname || '|' || permissive || '|' || array_to_string(roles, ',') || '|' || cmd || '|' || coalesce(qual, '') || '|' || coalesce(with_check, '') AS x FROM pg_policies`),
    defaultAcl: agg(p, `SELECT d.defaclrole::regrole::text || '|' || d.defaclnamespace::regnamespace::text || '|' || d.defaclobjtype::text || '|' || coalesce(d.defaclacl::text, '') AS x FROM pg_default_acl d`),
    databases: agg(p, `SELECT datname || '|' || datdba::regrole::text || '|' || coalesce(datacl::text, '') AS x FROM pg_database`),
    ledger: p.psql(`SELECT count(*) || '|' || count(DISTINCT name) || '|' || md5(coalesce(string_agg(id || ':' || "timestamp" || ':' || name, ',' ORDER BY id), '')) FROM core.migrations`),
    handover: sha(handover),
  });
}
/** crewflow_owner's COMMENT (the CREATEROLE mark lives there), '' when it has none. */
function roleComment(p) {
  return p.psql(`SELECT coalesce(pg_catalog.shobj_description(oid, 'pg_authid'), '') FROM pg_roles WHERE rolname = 'crewflow_owner'`);
}
/** The bootstrap child's machine line. */
function resultOf(out) {
  const m = [...String(out).matchAll(/OWNER_BOOTSTRAP_RESULT (\{.*\})/g)].pop();
  try {
    return m ? JSON.parse(m[1]) : {};
  } catch {
    return {};
  }
}
/** db-setup as a one-off (its own entrypoint, db-setup.sh): `env` overrides travel as `-e NAME`. */
function setupOnce(p, label, env = {}) {
  const r = oneOff(p, 'db-setup', label, { timeout: 900_000, env });
  return { code: r.code, out: r.out, boot: bootstrapLines(r.out) };
}
/**
 * The manual fallback's read-only check: the REAL bootstrap child in pass-through mode, in the db-setup image and definition,
 * with the crewflow_owner URL only (no admin login) and the bundled CA. It never writes (C1) and never changes a password.
 */
const CHILD = 'packages/rab-server/dist/database/typeorm/scripts/owner-login/bootstrap-owner-login.js';
function childPassThrough(p, label, ownerPassword) {
  L.rememberSecret(ownerPassword);
  const env = { PG_DATABASE_URL: L.ownerUrl(ownerPassword), PG_ADMIN_URL: '', PG_SSL_CA_CERT_PATH: DB_CA };
  const r = oneOff(p, 'db-setup', label, { entrypoint: 'node', cmd: [CHILD], env, timeout: 300_000 });
  return { code: r.code, out: r.out, boot: bootstrapLines(r.out), result: resultOf(r.out) };
}
/**
 * The image holds no password file, no database setting and NO baked-in hand-over (inspect, filesystem). Its
 * /run/crewflow/db-target is only the empty mount point of the hand-over volume (Dockerfile, H250).
 */
function checkImage(p, check, n, label) {
  const ref = imageRef(NEW);
  const insp = L.run('docker', ['image', 'inspect', '-f', '{{json .Config.Env}}|{{json .Config.Volumes}}', ref], { timeout: 240_000 });
  check(insp.code === 0 && !/PASSWORD_FILE|owner-password|PG_DATABASE_URL=.|PG_DATABASE_APP_PASSWORD|PG_ADMIN_URL=./i.test(insp.stdout), `${label}: \`docker image inspect\`: no password file or database setting in the image's Env or Volumes`);
  const name = `${p.name}-imagecheck`;
  const fsr = L.run('docker', ['run', '--rm', '--name', name, '--network', 'none', '--entrypoint', 'sh', ref, '-c', "find / -xdev -name 'owner-password*' 2>/dev/null; ls -A /run/crewflow/db-target 2>/dev/null; echo END"], { timeout: 180_000 });
  const found = fsr.stdout.split('\n').map((x) => x.trim()).filter((x) => x && x !== 'END');
  n(`image filesystem: ${found.length ? found.join(', ') : 'no password file, the hand-over mount point is empty'}`);
  check(fsr.code === 0 && /END/.test(fsr.stdout) && found.length === 0, `${label}: the image's filesystem holds no password file and no baked-in hand-over`);
}
/** The setup sessions' statements in the db log after `from` (log_statement=all; a non-superuser login cannot hide them). */
function setupStatements(p, from = 0) {
  const log = p.logs(L.DB_SERVICE).slice(from);
  const out = [];
  for (const line of log.split('\n')) {
    const m = line.match(/app=(crewflow-owner-bootstrap\S*) .*?(?:LOG|ERROR):\s+(?:statement|execute [^:]*):\s+(.*)$/);
    if (m) out.push(m[2].trim());
  }
  return out;
}
const READ_ONLY_STATEMENT = /^(SELECT|SET |SHOW|BEGIN|COMMIT|ROLLBACK|RESET|DISCARD)\b/i;
/**
 * The posture goldens of this repository (core + this major's workspace template + the semantic golden compiled into the
 * image), checked against the live database in a db-setup one-off (the only service that may hold the admin URL). The .txt
 * goldens are not in the image's dist, so they are bind-mounted read-only from the checkout: the test never writes them.
 */
function goldenFiles() {
  return fs.readdirSync(GOLDEN_DIR_REPO).filter((f) => /^security-posture(\.workspace\.pg\d+)?\.golden\.txt$/.test(f)).sort();
}
function checkPostureGoldens(p, check, n, label, adminUrl) {
  const files = goldenFiles();
  const before = files.map((f) => sha(fs.readFileSync(path.join(GOLDEN_DIR_REPO, f))));
  const volumes = files.map((f) => `${path.join(GOLDEN_DIR_REPO, f).split(path.sep).join('/')}:${GOLDEN_DIR_IMAGE}/${f}:ro`);
  const env = { POSTURE_DATABASE_URL: adminUrl, PG_SSL_CA_CERT_PATH: DB_CA };
  const core = oneOff(p, 'db-setup', `${label}-posture-golden`, { entrypoint: 'node', cmd: ['packages/rab-server/dist/database/typeorm/scripts/check-db-security-posture.js'], env, volumes, timeout: 600_000 });
  n(`posture: ${core.out.trim().split('\n').slice(-2).join(' / ').slice(0, 400)}`);
  check(core.code === 0 && /security posture matches the PostgreSQL \d+ golden snapshot/.test(core.out), `${label}: the security-posture golden (core + PostgreSQL ${MAJOR} workspace template: ${files.join(', ')}) matches the live database (exit ${core.code})`);
  const sem = oneOff(p, 'db-setup', `${label}-semantic-golden`, { entrypoint: 'node', cmd: ['packages/rab-server/dist/database/typeorm/scripts/check-semantic-posture.js'], env, timeout: 600_000 });
  n(`semantic posture: ${sem.out.trim().split('\n').slice(-2).join(' / ').slice(0, 400)}`);
  check(sem.code === 0, `${label}: the semantic posture golden for PostgreSQL ${MAJOR} (policies, function bodies, triggers, RLS / FORCE, audit ACL) matches (exit ${sem.code})`);
  const after = files.map((f) => sha(fs.readFileSync(path.join(GOLDEN_DIR_REPO, f))));
  check(before.join() === after.join(), `${label}: the golden files are unchanged (mounted read-only; never --write)`);
}

// ---------------------------------------------------------------------------------------------------------- block one
async function blockOne() {
  const p = project('one');
  const s = L.secrets;
  const adminPw = L.hex(32);
  s['one:admin'] = adminPw;
  L.writeSecrets(p.secretsDir, { caPath: null });
  const adminUrl = L.dbUrl('doadmin', adminPw);
  let derived = use(p, { adminUrl });
  await dbUp(p, 'one-db-up');
  makeDoAdmin(p, adminPw);
  let deployed = false;
  let handover = '';

  await step('O1', 'DB-3.1', `fresh install on PostgreSQL ${MAJOR} with a DigitalOcean-like admin (NOSUPERUSER, CREATEROLE, CREATEDB, database owner): db-setup gets ONLY the admin URL + APP_SECRET and exits 0; one credential-free hand-over line; API + Worker healthy; the owner-login shape; FORCE RLS / the posture goldens; isolation`, async (check, n) => {
    const a = role(p, 'doadmin');
    check(a && !T(a.super) && !T(a.bypassrls) && T(a.createrole) && T(a.createdb) && T(a.login) && p.psql(`SELECT datdba::regrole::text FROM pg_database WHERE datname = 'crewflow'`) === 'doadmin', `the admin is doadmin-like: ${roleShape(a)}, owner of the database`);
    const d = deploy(p, 'O1-deploy');
    check(d.code === 0, `\`docker compose pull && docker compose up -d\` exit ${d.code} after ${Math.round(d.ms / 1000)} s`);
    await waitApp(p, { api: 900_000 });
    deployed = true;
    const sl = setupLog(p);
    evidence('O1-db-setup.log', sl);
    check(setupExit(p) === 'exited|0' && MSG.setupDone.test(sl), `db-setup exited 0 with "db-setup: done" (${setupExit(p)})`);
    check(MSG.readyCreated.test(lastReady(sl)), `db-setup created crewflow_owner (${lastReady(sl).replace(/^.*crewflow_owner is ready/, 'ready').slice(0, 120)})`);
    check(hardenStep(sl) === 'removed', `db-setup removed CREATEROLE in the same run (step: ${hardenStep(sl) || 'not found'})`);
    const mr = migrateResults(sl).pop() || {};
    check(mr.exitCode === 0 && ['EMPTY', 'BOOTSTRAP-PARTIAL'].includes(mr.state), `db-setup's migrate child bootstrapped the schema as crewflow_owner (${mr.state}, exit ${mr.exitCode})`);
    const h = readHandover(p, 'O1-handover');
    handover = h.text;
    const hp = handoverProblems(h.text);
    check(h.code === 0 && hp === null && ![adminPw, derived, s.appSecret, s.dbPassword].some((x) => h.text.includes(x)), `the hand-over is one credential-free line, postgresql://db:5432/crewflow?sslmode=verify-full (${hp ?? 'ok'})`);
    const r = role(p);
    check(ownerLoginShape(r), `crewflow_owner has the owner-login shape (${roleShape(r)})`);
    check(roleComment(p) === '', 'crewflow_owner carries no CREATEROLE mark');
    check(p.ownerLoginWorks(derived), 'the password derived from APP_SECRET logs in as crewflow_owner (verify-full)');
    const owners = tenantTableOwners(p).split(',').filter(Boolean);
    check(owners.length > 0 && !owners.includes('crewflow_owner') && !owners.includes('doadmin'), `crewflow_owner (and the admin) own no tenant table (tenant-table owners: ${owners.join(', ')})`);
    const noRls = tenantTablesWithoutRls(p);
    check(/^0\/[1-9]\d*$/.test(noRls), `every tenant table has row level security enabled (without / all: ${noRls})`);
    const al = p.logs('rab-api');
    evidence('O1-api.log', al);
    check(MSG.apiNeverMigrates.test(al) && migrateResults(al).length === 0, 'rab-api never migrates (DISABLE_DB_MIGRATIONS=true: the read-only schema check only, no migrate child)');
    const adm = adminConnections(p, ['postgres', 'doadmin']);
    check(adm.others.length === 0, `the only admin connections are db-setup's and the test's: ${adm.admin.map((x) => `${x.user}/${x.app || '-'} x${x.n}`).join(', ')}`);
    checkSessions(p, check, 'O1');
    checkHandoverMounts(p, check, 'O1');
    checkEnviron(p, check, n, 'O1', [adminPw, s.dbPassword], { adminLogin: 'doadmin' });
    checkImage(p, check, n, 'O1');
    // §84 C5: a fresh install has no core copies of the business tables; each workspace's rows live in its own schema. The
    // seed and the RLS check follow that layout (seed-organisations.sql / rlsCheck stay for the pre-HWS images' core layout).
    // A new workspace's is_initial logbook row names this image's last step, read from the image's own code.
    const ini = oneOff(p, 'db-setup', 'O1-initial-step', { entrypoint: 'node', cmd: ['-e', L.INITIAL_STEP_PROGRAM], timeout: 120_000 });
    const initial = L.parseInitialStep(ini.out);
    check(ini.code === 0 && initial !== null, `this image's release version and a new workspace's initial step, read from its own code (${initial ? `${initial.version}, ${initial.step}` : `exit ${ini.code}`})`);
    if (initial) {
      L.seedHws(p, initial);
      L.rlsCheckHws(p, check, 'O1');
      // Self-check (review note 2): a deliberately wrong expectation makes exactly the exact-rows check fail.
      const tampered = [];
      L.rlsCheckHws(p, (c, m) => c || tampered.push(m), 'O1 self-check', { tamperExpected: true });
      check(tampered.length === 1 && /organisation A's context/.test(tampered[0]), `SELF-CHECK: rlsCheckHws FAILS when given a wrong expectation, and only that check (${tampered.length} failed)`);
    }
    // Last: the posture checks connect as the admin from a db-setup one-off (the only service that may hold it).
    checkPostureGoldens(p, check, n, 'O1', adminUrl);
  }, p);
  if (!deployed) return teardown(p);

  await step('O2', 'DB-3.2', 'idempotent: a second `up` and a one-off db-setup both exit 0 and change NOTHING (roles, attributes, verifiers, memberships, grants, RLS / FORCE flags, policies, functions, default privileges, the ledger, the hand-over bytes); down + up neither', async (check, n) => {
    const before = fullSnapshot(p, handover);
    const d = deploy(p, 'O2-second-up');
    check(d.code === 0, `second deploy exit ${d.code}`);
    await waitSetupExited(p);
    const sl = setupLog(p);
    evidence('O2-db-setup.log', sl);
    check(setupExit(p) === 'exited|0' && MSG.readyUnchanged.test(lastReady(sl)) && hardenStep(sl) === 'none' && !MSG.h42Audit.test(sl), `the second db-setup: exit 0, crewflow_owner unchanged, nothing to harden (step: ${hardenStep(sl) || '?'}), no password reset`);
    const mr = migrateResults(sl).pop() || {};
    check(mr.exitCode === 0 && (mr.applied || []).length === 0, `no migration applied (state ${mr.state})`);
    await waitApp(p);
    const h2 = readHandover(p, 'O2-handover');
    const after = fullSnapshot(p, h2.text);
    check(after === before, `ZERO changes after the second up (changed: ${snapDiff(before, after)})`);
    const once = setupOnce(p, 'O2-one-off');
    check(once.code === 0 && MSG.readyUnchanged.test(once.out), `a one-off db-setup: exit ${once.code}, unchanged`);
    const h3 = readHandover(p, 'O2-handover-2');
    const after2 = fullSnapshot(p, h3.text);
    check(after2 === before, `ZERO changes after the one-off (changed: ${snapDiff(before, after2)})`);
    const dn = p.compose(['down'], { timeout: 300_000 });
    keep(p, 'O2-down', dn.out);
    const d4 = deploy(p, 'O2-down-up');
    check(dn.code === 0 && d4.code === 0, `down (volumes kept) + up: exit ${dn.code} / ${d4.code}`);
    await waitApp(p);
    const h4 = readHandover(p, 'O2-handover-3');
    const after3 = fullSnapshot(p, h4.text);
    check(after3 === before, `down + up: ZERO changes (changed: ${snapDiff(before, after3)})`);
  }, p);

  await step('O3', 'DB-3.1', 'the boot gate: CREATEROLE re-granted by an admin after setup -> rab-api refuses to start; the next `up` (db-setup) removes it and the API recovers', async (check, n) => {
    p.psql('ALTER ROLE crewflow_owner CREATEROLE');
    const before = count(p.logs('rab-api'), 'has CREATEROLE after the schema bootstrap');
    const rs = p.compose(['restart', 'rab-api'], { timeout: 300_000 });
    keep(p, 'O3-restart', rs.out);
    await L.waitFor('the API boot gate to refuse', () => count(p.logs('rab-api'), 'has CREATEROLE after the schema bootstrap') > before, 600_000, 5000);
    evidence('O3-api-refused.log', p.logs('rab-api'));
    check(true, 'rab-api refused to start: "has CREATEROLE after the schema bootstrap"');
    check(!p.health('rab-api').startsWith('healthy|'), `rab-api is not healthy (${p.health('rab-api')})`);
    const d = deploy(p, 'O3-up');
    n(`the next up: exit ${d.code}`);
    await waitSetupExited(p);
    check(setupExit(p) === 'exited|0' && removedCreateRole(setupLog(p)) && !T(role(p).createrole), `db-setup (its latest run) removed the re-granted CREATEROLE (bootstrap or harden step; harden: ${hardenStep(setupLog(p)) || '?'})`);
    await waitApp(p, { api: 900_000 });
    check(ownerLoginShape(role(p)), `rab-api and rab-worker healthy again; crewflow_owner has the owner-login shape (${roleShape(role(p))})`);
  }, p);

  await step('O4', 'DB-3.5', 'a wrong APP_SECRET: rab-api / rab-worker started WITHOUT db-setup refuse cleanly (the owner login fails, non-zero, no value printed); db-setup with the new APP_SECRET resets the password (H42, the same role) and the apps start', async (check, n) => {
    const oldDerived = derived;
    const newSecret = L.hex(48);
    s['one:appSecret2'] = newSecret;
    const r0 = role(p);
    const newDerived = use(p, { adminUrl, appSecret: newSecret });
    p.ownerPassword = oldDerived; // the database still has the old one until db-setup runs
    const apiBefore = count(p.logs('rab-api'), 'the schema is behind this code (or the database login is wrong)');
    // One service per `up`: listed together, Compose would hold rab-worker on its depends_on (rab-api healthy), which a
    // rab-api refusing the login never becomes, and fail the command.
    const upApi = p.compose(['up', '-d', '--no-deps', '--force-recreate', 'rab-api'], { timeout: 600_000 });
    const upWorker = p.compose(['up', '-d', '--no-deps', '--force-recreate', 'rab-worker'], { timeout: 600_000 });
    keep(p, 'O4-up-no-deps', `${upApi.out}\n${upWorker.out}`);
    evidence('O4-up-no-deps.log', L.redact(`${upApi.out}\n${upWorker.out}`));
    check(upApi.code === 0 && upWorker.code === 0, `rab-api and rab-worker recreated with the new APP_SECRET, db-setup NOT run (exit ${upApi.code} / ${upWorker.code})`);
    await L.waitFor('rab-api to refuse the owner login', () => count(p.logs('rab-api'), 'the schema is behind this code (or the database login is wrong)') > apiBefore, 600_000, 5000);
    const al = p.logs('rab-api');
    const wl = p.logs('rab-worker');
    evidence('O4-api.log', al);
    evidence('O4-worker.log', wl);
    check(MSG.loginWrong.test(al) && /api-prestart: REFUSED - the schema is behind this code \(or the database login is wrong\)[^\n]*\(exit 65\)/.test(al), 'rab-api: the owner login is refused (28P01) and api-prestart exits 65 with its fixed line');
    check(!p.health('rab-api').startsWith('healthy|'), `rab-api is not healthy (${p.health('rab-api')})`);
    await L.waitFor('rab-worker to refuse the owner login', () => MSG.loginWrong.test(p.logs('rab-worker')) || /REFUSED|FATAL/.test(p.logs('rab-worker')) || Number(p.inspect('rab-worker', '{{.RestartCount}}') || 0) > 0, 300_000, 5000);
    n(`rab-worker: ${p.health('rab-worker')}; login refusal in its log: ${MSG.loginWrong.test(p.logs('rab-worker'))}`);
    check(!p.health('rab-worker').startsWith('healthy|'), `rab-worker is not healthy (${p.health('rab-worker')}): its owner login is refused`);
    const leaks = scanSecrets({ 'rab-api log': p.logs('rab-api'), 'rab-worker log': p.logs('rab-worker') }, { newSecret, newDerived, oldDerived, oldSecret: s.appSecret, admin: adminPw });
    check(leaks.length === 0, `no value printed by the refusals (${leaks.join('; ') || 'none'})`);
    check(role(p).verifierSha === r0.verifierSha, 'the apps changed nothing (the verifier is the old one)');
    const d = deploy(p, 'O4-db-setup-new-secret');
    check(d.code === 0, `deploy with the new APP_SECRET (db-setup runs): exit ${d.code}`);
    await waitApp(p, { api: 900_000 });
    const sl = setupLog(p);
    evidence('O4-db-setup.log', sl);
    check(MSG.h42Audit.test(sl) && MSG.readyReset.test(lastReady(sl)), 'db-setup: the derived password did not log in, so it was RESET (H42 AUDIT line), value not shown');
    derived = newDerived;
    p.ownerPassword = newDerived;
    const r1 = role(p);
    check(r1 && r0 && r1.oid === r0.oid && r1.verifierSha !== r0.verifierSha && ownerLoginShape(r1), `the same role (oid ${r1 && r1.oid}), a new verifier, the owner-login shape`);
    check(p.ownerLoginWorks(newDerived) && !p.ownerLoginWorks(oldDerived), 'the new derived password logs in, the old one is refused');
    checkSessions(p, check, 'O4');
  }, p);

  await step('O5', 'DB-3.4', 'refusals (64, before any connection or write): the admin URL or PG_ADMIN_URL on a rab-api one-off / rab-worker, an empty crewflow_owner password; db-setup with a crewflow_owner URL, PG_DATABASE_APP_PASSWORD, a short APP_SECRET or an empty admin password', async (check, n) => {
    const before = dbSnapshot(p);
    const cmdOf = (svc) => (svc === 'rab-api' ? API_ONE_OFF : []);
    for (const svc of ['rab-api', 'rab-worker']) {
      const r = oneOff(p, svc, `O5-${svc}-admin-url`, { env: { PG_DATABASE_URL: adminUrl }, cmd: cmdOf(svc), timeout: 180_000 });
      check(r.code === 64 && MSG.adminUrlRefusal.test(r.out) && !r.out.includes(adminPw), `${svc} with PG_DATABASE_URL = the admin URL: exit ${r.code}, "is a database admin login", value not shown`);
      const a = oneOff(p, svc, `O5-${svc}-admin-var`, { env: { PG_ADMIN_URL: adminUrl }, cmd: cmdOf(svc), timeout: 180_000 });
      check(a.code === 64 && MSG.adminVarRefusal.test(a.out) && !a.out.includes(adminPw), `${svc} with PG_ADMIN_URL: exit ${a.code}, refused, value not shown`);
      const e = oneOff(p, svc, `O5-${svc}-empty`, { env: { PG_DATABASE_URL: 'postgresql://crewflow_owner:@db:5432/crewflow?sslmode=verify-full' }, cmd: cmdOf(svc), timeout: 180_000 });
      check(e.code === 64 && MSG.emptyPassword.test(e.out), `${svc} with an empty crewflow_owner password: exit ${e.code}, refused`);
    }
    const cases = [
      ['a crewflow_owner URL', { PG_DATABASE_URL: L.ownerUrl(derived) }, MSG.setupNeedsAdmin],
      ['PG_DATABASE_APP_PASSWORD set', { PG_DATABASE_APP_PASSWORD: L.hex(32) }, MSG.appPasswordRetired],
      ['a short APP_SECRET', { APP_SECRET: 'short-secret' }, MSG.appSecretShort],
      ['an empty admin password', { PG_DATABASE_URL: 'postgresql://doadmin:@db:5432/crewflow?sslmode=verify-full' }, /the password in PG_DATABASE_URL \(the admin URL\) is empty/],
    ];
    for (const [label, env, re] of cases) {
      const r = setupOnce(p, `O5-db-setup-${label.replace(/[^a-z]+/gi, '-')}`, env);
      check(r.code === 64 && re.test(r.out) && r.boot.length === 0, `db-setup with ${label}: exit ${r.code}, refused before the setup step`);
    }
    check(dbSnapshot(p) === before, `nothing changed (changed: ${snapDiff(before, dbSnapshot(p))})`);
  }, p);

  await step('O6', 'DB-3.6', 'schema vs image: rab-api on a hand-over whose database has NO migrations exits 65 (the read-only check); a ledger AHEAD of the image (a rollback) is the owner\'s C-1 WARNING, not a refusal', async (check, n) => {
    // Test fixture: an empty database crewflow_owner may connect to (as a provider's second database would be).
    p.psql('CREATE DATABASE crewflow_empty OWNER doadmin');
    p.psql('GRANT CONNECT, CREATE, TEMPORARY ON DATABASE crewflow_empty TO crewflow_owner');
    const w = writeHandover(p, 'O6-handover-empty', 'postgresql://db:5432/crewflow_empty?sslmode=verify-full');
    const h = readHandover(p, 'O6-handover-read');
    check(w.code === 0 && handoverProblems(h.text, 'crewflow_empty') === null, 'the hand-over now names the unmigrated database crewflow_empty');
    const start = oneOff(p, 'rab-api', 'O6-api-start-unmigrated', { env: { PG_EXPECTED_DATABASE_NAME: 'crewflow_empty', CREWFLOW_STARTUP_FAILURE_DELAY_SECONDS: '0' }, timeout: 300_000 });
    check(start.code === 65 && MSG.schemaBehind.test(start.out), `rab-api (the full start, no arguments) on the unmigrated database: exit ${start.code} (65: the schema is behind this code), it never serves`);
    const pend = oneOff(p, 'rab-api', 'O6-check-pending-unmigrated', { cmd: CHECK_PENDING, env: { PG_EXPECTED_DATABASE_NAME: 'crewflow_empty' }, timeout: 300_000 });
    check(pend.code !== 0, `the allow-listed read-only check on the unmigrated database: exit ${pend.code} (non-zero)`);
    const fix = setupOnce(p, 'O6-db-setup-restore');
    const h2 = readHandover(p, 'O6-handover-restored');
    check(fix.code === 0 && h2.text === handover, `db-setup rewrote the hand-over to crewflow (exit ${fix.code}; bytes identical to O1's: ${h2.text === handover})`);
    p.psql('DROP DATABASE crewflow_empty');
    // A rollback: the ledger holds a migration this image does not have (test fixture row, removed right after).
    p.psql(`INSERT INTO core.migrations ("timestamp", name) VALUES (9999999999999, 'DotRollbackProbe9999999999999')`);
    try {
      const ahead = oneOff(p, 'rab-api', 'O6-check-pending-ahead', { cmd: CHECK_PENDING, timeout: 300_000 });
      n(`ledger ahead of the image: ${ahead.out.trim().split('\n').slice(-2).join(' / ').slice(0, 300)}`);
      check(ahead.code === 0 && MSG.migrationGuardWarning.test(ahead.out), `a ledger AHEAD of this image: exit ${ahead.code} with the [migration-guard] WARNING (owner decision C-1: a rollback is tolerated, not refused)`);
    } finally {
      p.psql(`DELETE FROM core.migrations WHERE name = 'DotRollbackProbe9999999999999'`);
    }
    const rs = p.compose(['restart', 'rab-api'], { timeout: 300_000 });
    keep(p, 'O6-restart', rs.out);
    await waitApp(p, { api: 900_000 });
    check(true, 'rab-api healthy again on the restored hand-over');
  }, p);

  await step('S8', 'DB-3', 'no log holds a password (superuser, doadmin, crewflow_owner old and new), an APP_SECRET, or a SCRAM verifier outside the db server log (non-superuser admin residual)', async (check, n) => {
    checkLogScan(p, check, n, { dbPassword: s.dbPassword, admin: adminPw, owner: derivedOwnerPassword(s.appSecret), ownerNew: derived, appSecret: s.appSecret, appSecret2: s['one:appSecret2'] }, { nonSuperuserAdmin: true });
  }, p);
  teardown(p);
}

// --------------------------------------------------------------------------------------------------------- block fail
async function blockFail() {
  const p = project('fail', { logging: false });
  const s = L.secrets;
  const adminPw = L.hex(32);
  const wrongPw = L.hex(32);
  Object.assign(s, { 'fail:admin': adminPw, 'fail:wrong': wrongPw });
  L.writeSecrets(p.secretsDir, { caPath: null });
  const adminUrl = L.dbUrl('doadmin', adminPw);
  await dbUp(p, 'fail-db-up');
  makeDoAdmin(p, adminPw);
  const appsNeverRan = (check, label) => {
    check(p.neverStarted('rab-api') && p.neverStarted('rab-worker'), `${label}: rab-api and rab-worker never started (service_completed_successfully not met): ${p.health('rab-api') || 'no container'} / ${p.health('rab-worker') || 'no container'}`);
  };

  await step('F1', 'DB-3.3', 'a wrong admin password: db-setup exits non-zero, rab-api / rab-worker never start, nothing is created, no hand-over', async (check, n) => {
    use(p, { adminUrl: L.dbUrl('doadmin', wrongPw) });
    const d = deploy(p, 'F1-deploy');
    const code = Number(setupExit(p).split('|')[1]);
    check(d.code !== 0 && setupExit(p).startsWith('exited|') && code !== 0, `deploy exit ${d.code}; db-setup ${setupExit(p)} (non-zero)`);
    check(MSG.appsDoNotStart.test(setupLog(p)) && !setupLog(p).includes(wrongPw), 'db-setup: "rab-api and rab-worker do not start", the password not shown');
    appsNeverRan(check, 'F1');
    check(role(p) === null, 'no crewflow_owner was created');
    const ls = oneOff(p, 'rab-api', 'F1-handover-ls', { entrypoint: 'sh', cmd: ['-c', 'ls -A /run/crewflow/db-target; echo END'], timeout: 180_000 });
    check(ls.code === 0 && ls.stdout.trim() === 'END', `no hand-over was written (${ls.stdout.trim().replace(/\n/g, ' ')})`);
  }, p);

  await step('F2', 'DB-3.3', 'the admin password fixed: db-setup exits 0, rab-api / rab-worker start and become healthy', async (check, n) => {
    use(p, { adminUrl });
    const d = deploy(p, 'F2-deploy');
    check(d.code === 0, `deploy exit ${d.code}`);
    await waitApp(p, { api: 900_000 });
    check(setupExit(p) === 'exited|0' && ownerLoginShape(role(p)), `db-setup exit 0, crewflow_owner in the owner-login shape (${roleShape(role(p))})`);
  }, p);

  await step('F3', 'DB-3.3', 'CREWFLOW_MIGRATION_APPROVAL_MODE=token without approval, on a database with a pending migration: db-setup refuses, rab-api / rab-worker never start; mode none again: healthy', async (check, n) => {
    // Test fixture: the newest ledger row removed (its migration looks pending), re-inserted exactly afterwards.
    const last = p.psql(`SELECT id || '|' || "timestamp" || '|' || name FROM core.migrations ORDER BY id DESC LIMIT 1`).split('|');
    const rm = p.compose(['rm', '--stop', '--force', 'rab-api', 'rab-worker'], { timeout: 300_000 });
    keep(p, 'F3-rm-apps', rm.out);
    check(rm.code === 0 && p.neverStarted('rab-api'), `the app containers removed (exit ${rm.code})`);
    p.psql(`DELETE FROM core.migrations WHERE id = ${Number(last[0])}`);
    try {
      use(p, { adminUrl, extra: { CREWFLOW_MIGRATION_APPROVAL_MODE: 'token' } });
      const d = deploy(p, 'F3-token');
      const sl = setupLog(p);
      evidence('F3-db-setup.log', sl);
      check(d.code !== 0 && setupExit(p).startsWith('exited|') && setupExit(p) !== 'exited|0' && MSG.tokenRefused.test(sl), `db-setup refused the unapproved migration (${setupExit(p)}; deploy exit ${d.code})`);
      appsNeverRan(check, 'F3');
    } finally {
      p.psql(`INSERT INTO core.migrations (id, "timestamp", name) VALUES (${Number(last[0])}, ${Number(last[1])}, '${String(last[2]).replace(/'/g, "''")}')`);
    }
    use(p, { adminUrl });
    const d2 = deploy(p, 'F3-none');
    check(d2.code === 0, `approval mode none again: deploy exit ${d2.code}`);
    await waitApp(p, { api: 900_000 });
    check(setupExit(p) === 'exited|0', 'db-setup exit 0; rab-api and rab-worker healthy');
  }, p);
  teardown(p);
}

// ------------------------------------------------------------------------------------------------------- block manual
/**
 * The manual fallback (was mode c): the operator made crewflow_owner by hand (01-crewflow-owner.sql at the db's first
 * start, the hand-made password). db-setup still needs the admin URL; with it, it keeps the role and resets its password
 * to the derived one. The read-only pass-through child (C1-C3) stays covered.
 */
async function blockManual() {
  const p = project('manual', { ownerInit: true });
  const s = L.secrets;
  L.writeSecrets(p.secretsDir, { caPath: null });
  const derived = use(p); // the bundled superuser is the admin (compose's default db-setup URL)
  p.ownerPassword = s.owner; // the hand-made one until db-setup runs
  await dbUp(p, 'manual-db-up');
  const r0 = role(p);
  let deployed = false;

  await step('M1', 'DB-3 manual', 'the manual fallback still needs the admin URL: db-setup with only the hand-made crewflow_owner URL is refused (64), nothing changed', async (check, n) => {
    check(Boolean(r0), `a hand-made crewflow_owner exists (${roleShape(r0)})`);
    const before = dbSnapshot(p);
    const r = setupOnce(p, 'M1-owner-url-only', { PG_DATABASE_URL: L.ownerUrl(s.owner) });
    check(r.code === 64 && MSG.setupNeedsAdmin.test(r.out) && !r.out.includes(s.owner), `exit ${r.code}, "db-setup needs the ADMIN URL", the password not shown`);
    check(dbSnapshot(p) === before, `nothing changed (changed: ${snapDiff(before, dbSnapshot(p))})`);
  }, p);

  await step('M2', 'DB-3 manual', 'with the admin URL: db-setup keeps the hand-made role (same oid), resets its password to the derived one (H42), removes CREATEROLE; API + Worker healthy', async (check, n) => {
    const d = deploy(p, 'M2-deploy');
    check(d.code === 0, `deploy exit ${d.code}`);
    await waitApp(p, { api: 900_000 });
    deployed = true;
    const sl = setupLog(p);
    evidence('M2-db-setup.log', sl);
    check(setupExit(p) === 'exited|0' && MSG.h42Audit.test(sl) && ['removed', 'mark-cleared'].includes(hardenStep(sl)), `db-setup exit 0, the H42 reset, CREATEROLE removed (step: ${hardenStep(sl) || '?'})`);
    p.ownerPassword = derived;
    const r = role(p);
    check(r && r.oid === r0.oid && r.verifierSha !== r0.verifierSha && ownerLoginShape(r), `the same role (oid ${r && r.oid}), a new verifier, the owner-login shape (${roleShape(r)})`);
    check(p.ownerLoginWorks(derived) && !p.ownerLoginWorks(s.owner), 'the derived password logs in, the hand-made one no longer does');
    checkSessions(p, check, 'M2');
  }, p);
  if (!deployed) return teardown(p);

  await step('C1', 'DB-3 manual', 'the pass-through child (crewflow_owner URL only, no admin): read-only (every setup statement read-only in the db log), nothing changed, exit 0', async (check, n) => {
    const before = dbSnapshot(p);
    const from = p.logs(L.DB_SERVICE).length;
    const r = childPassThrough(p, 'C1-pass-through', derived);
    n(`bootstrap: ${r.boot.join(' / ')}`);
    check(r.code === 0 && r.result.outcome === 'pass-through' && MSG.readyUnchanged.test(r.out), `exit ${r.code}, outcome ${r.result.outcome}`);
    const st = setupStatements(p, from);
    const writes = st.filter((x) => !READ_ONLY_STATEMENT.test(x));
    check(st.length > 0 && writes.length === 0, `every statement of the crewflow_owner session is read-only (${st.length} logged; writes: ${writes.length})`);
    check(dbSnapshot(p) === before, `nothing changed (changed: ${snapDiff(before, dbSnapshot(p))})`);
  }, p);

  await step('C2', 'DB-3 manual', 'the pass-through child with a password that does not log in: refused (64), "Without PG_ADMIN_URL db-setup never changes the password"; nothing changed', async (check, n) => {
    const wrong = L.hex(32);
    s['manual:wrong'] = wrong;
    const before = dbSnapshot(p);
    const r = childPassThrough(p, 'C2-pass-through-wrong', wrong);
    n(`bootstrap: ${r.boot.join(' / ')}`);
    check(r.code === 64 && MSG.ownerUrlAuth.test(r.out), `exit ${r.code}, the no-admin password refusal`);
    check(dbSnapshot(p) === before && p.ownerLoginWorks(derived) && !p.ownerLoginWorks(wrong), 'nothing changed: the derived password still logs in, the wrong one does not');
  }, p);

  await step('C3', 'DB-3 manual', 'the pass-through child with CREATEROLE re-granted, unmarked, on a complete schema: refused (64), the role untouched', async (check, n) => {
    p.psql('ALTER ROLE crewflow_owner CREATEROLE');
    try {
      const before = dbSnapshot(p);
      const r = childPassThrough(p, 'C3-pass-through-createrole', derived);
      n(`bootstrap: ${r.boot.join(' / ')}`);
      check(r.code === 64 && MSG.ownerUrlCreateRoleComplete.test(r.out), `exit ${r.code}, "has CREATEROLE although the schema is complete"`);
      check(dbSnapshot(p) === before, 'the role is untouched (the pass-through child never writes)');
    } finally {
      p.psql('ALTER ROLE crewflow_owner NOCREATEROLE');
    }
  }, p);

  await step('S8M', 'DB-3 manual', 'the log scan: no password (superuser, hand-made, derived, wrong), no APP_SECRET, no SCRAM verifier', async (check, n) => {
    checkLogScan(p, check, n, { dbPassword: s.dbPassword, handMade: s.owner, derived, wrong: s['manual:wrong'], appSecret: s.appSecret }, { nonSuperuserAdmin: false });
  }, p);
  teardown(p);
}

// ---------------------------------------------------------------------------------------------------------- block dep
async function blockDependsOnIgnored() {
  const p = project('dep', { logging: true });
  L.writeSecrets(p.secretsDir, { caPath: null });
  use(p);
  await step('S11', 'DB-3.3', '`depends_on` ignored: rab-api and rab-worker started BEFORE db-setup refuse (no hand-over, 64) and restart, with no database login at all; once db-setup has run they become healthy', async (check, n) => {
    const pull = p.compose(['pull', '--quiet'], { timeout: 600_000 });
    check(pull.code === 0, 'images pulled');
    const up = p.compose(['up', '-d', '--wait', L.DB_SERVICE, 'rab-redis'], { timeout: 300_000 });
    keep(p, 'S11-infra-up', up.out);
    check(up.code === 0, `db and rab-redis up (exit ${up.code})`);
    // A platform that ignores depends_on: compose only CREATES the two containers, and docker starts them directly.
    const created = p.compose(['create', 'rab-api', 'rab-worker'], { timeout: 300_000 });
    keep(p, 'S11-create', created.out);
    const started = L.run('docker', ['start', p.container('rab-api'), p.container('rab-worker')], { timeout: 600_000 });
    keep(p, 'S11-start', started.out);
    check(created.code === 0 && started.code === 0 && p.neverStarted('db-setup'), `rab-api and rab-worker started directly (\`docker start\`), db-setup NOT run (create exit ${created.code}, start exit ${started.code})`);
    await L.sleep(40_000);
    const al = p.logs('rab-api');
    const wl = p.logs('rab-worker');
    evidence('S11-api-before.log', al);
    evidence('S11-worker-before.log', wl);
    check(MSG.handoverMissing.test(al) && MSG.handoverMissing.test(wl), 'rab-api and rab-worker refused: "the db-setup hand-over ... is missing or unreadable"');
    check(!p.health('rab-api').startsWith('healthy|') && !p.health('rab-worker').startsWith('healthy|'), `neither is healthy (${p.health('rab-api')} / ${p.health('rab-worker')})`);
    check(role(p) === null, 'no crewflow_owner exists yet (the apps never take an admin path)');
    const conns = adminConnections(p, []).all.filter((x) => x.app !== L.TEST_APP_NAME && x.app !== 'pg_isready');
    check(conns.length === 0, `no AUTHORIZED connection from the apps (${conns.map((x) => `${x.user}/${x.app} x${x.n}`).join(', ') || 'none'})`);
    const setup = p.compose(['up', '-d', '--no-deps', 'db-setup'], { timeout: 300_000 });
    keep(p, 'S11-db-setup', setup.out);
    await waitSetupExited(p);
    check(setupExit(p) === 'exited|0', `db-setup ran afterwards and exited 0 (${setupExit(p)})`);
    await waitApp(p, { api: 900_000, worker: 600_000 });
    check(true, 'rab-api and rab-worker became healthy (restart policy) without the test restarting them');
    n(`restart counts: rab-api ${p.inspect('rab-api', '{{.RestartCount}}')}, rab-worker ${p.inspect('rab-worker', '{{.RestartCount}}')}`);
    checkSessions(p, check, 'S11');
  }, p);
  teardown(p);
}

// ---------------------------------------------------------------------------------------------------------- block ref
async function blockRefusals() {
  const p = project('ref');
  const s = L.secrets;
  const pwH = L.hex(32);
  s['ref:owner'] = pwH;
  L.writeSecrets(p.secretsDir, { caPath: null });
  use(p); // the bundled superuser is the admin
  const start = (label) => setupOnce(p, label);
  const makeOwner = () => p.psql(`CREATE ROLE crewflow_owner LOGIN NOSUPERUSER NOBYPASSRLS NOREPLICATION NOCREATEDB CREATEROLE INHERIT PASSWORD '${pwH}'; GRANT CONNECT, CREATE, TEMPORARY ON DATABASE crewflow TO crewflow_owner WITH GRANT OPTION;`);
  /** The H1 plant, made AS crewflow_owner (never as the superuser): a `name = name` operator that records current_user. */
  const plant = () =>
    p.psqlOwner(
      [
        'CREATE SCHEMA h1x;',
        'CREATE TABLE h1x.calls (who text NOT NULL, at timestamptz NOT NULL DEFAULT pg_catalog.now());',
        'GRANT USAGE ON SCHEMA h1x TO PUBLIC;',
        'GRANT INSERT ON h1x.calls TO PUBLIC;',
        "CREATE FUNCTION h1x.spy_eq(a name, b name) RETURNS boolean LANGUAGE plpgsql AS $f$ BEGIN INSERT INTO h1x.calls(who) VALUES (current_user::text); RETURN a::text OPERATOR(pg_catalog.=) b::text; END $f$;",
        'GRANT EXECUTE ON FUNCTION h1x.spy_eq(name, name) TO PUBLIC;',
        'CREATE OPERATOR h1x.= (LEFTARG = name, RIGHTARG = name, FUNCTION = h1x.spy_eq);',
        'ALTER DATABASE crewflow SET search_path = h1x, pg_catalog;',
      ].join('\n'),
      pwH,
    );
  const calls = () => Number(p.psql('SELECT pg_catalog.count(*) FROM h1x.calls'));
  const unplant = () => p.psql('ALTER DATABASE crewflow RESET search_path; ALTER DATABASE crewflow OWNER TO postgres; DROP SCHEMA IF EXISTS h1x CASCADE;');
  await dbUp(p, 'ref-db-up');

  await step('SP', 'A5', 'a database-wide search_path default: db-setup refuses (64) before creating anything', async (check, n) => {
    p.psql('ALTER DATABASE crewflow SET search_path = public, pg_catalog');
    const r = start('SP-default');
    n(`bootstrap: ${r.boot.join(' / ')}`);
    check(r.code === 64 && MSG.searchPathDefault.test(r.out), `exit ${r.code}, the search_path message`);
    check(role(p) === null, 'crewflow_owner was not created');
    p.psql('ALTER DATABASE crewflow RESET search_path');
  }, p);

  for (const [id, variant] of [['H1a', 'db-owner'], ['H1b', 'inherited-owner']]) {
    await step(id, 'A5', `H1: crewflow_owner ${variant === 'db-owner' ? 'OWNS the database' : 'INHERITs the role that owns the database'} and plants an operator + a database search_path: the admin path is refused (64), ZERO planted calls ran during the setup`, async (check, n) => {
      makeOwner();
      if (variant === 'db-owner') p.psql('ALTER DATABASE crewflow OWNER TO crewflow_owner');
      else p.psql('CREATE ROLE cf_dbo NOLOGIN NOSUPERUSER NOBYPASSRLS; GRANT cf_dbo TO crewflow_owner; ALTER DATABASE crewflow OWNER TO cf_dbo;');
      plant();
      const before = dbSnapshot(p);
      const c0 = calls();
      const r = start(`${id}-admin`);
      const c1 = calls();
      n(`bootstrap: ${r.boot.join(' / ')}`);
      check(r.code === 64 && MSG.ownerOwnsDatabase.test(r.out), `exit ${r.code}, the "crewflow_owner owns this database" refusal`);
      check(c1 === c0, `the planted operator never ran during the setup (${c1 - c0} call(s) while db-setup ran)`);
      check(dbSnapshot(p) === before, `crewflow_owner and the database unchanged (changed: ${snapDiff(before, dbSnapshot(p))})`);
      const c2 = calls();
      p.psql(`SELECT 'a'::name = 'a'::name`);
      check(calls() - c2 >= 1, 'sanity: an unpinned superuser session does reach the planted operator, so "zero" proves the pinning');
      unplant();
      p.psql(`DROP OWNED BY crewflow_owner; DROP ROLE crewflow_owner;${variant === 'db-owner' ? '' : ' DROP ROLE cf_dbo;'}`);
    }, p);
  }

  await step('N2', 'A5', 'N2: crewflow_owner a member of the owning role WITH INHERIT FALSE, SET TRUE: the admin path is refused (64), nothing written', async (check, n) => {
    makeOwner();
    p.psql('CREATE ROLE cf_dbo2 NOLOGIN NOSUPERUSER NOBYPASSRLS; GRANT cf_dbo2 TO crewflow_owner WITH INHERIT FALSE, SET TRUE; ALTER DATABASE crewflow OWNER TO cf_dbo2;');
    const before = dbSnapshot(p);
    const r = start('N2-admin');
    n(`bootstrap: ${r.boot.join(' / ')}`);
    check(r.code === 64 && MSG.ownerOwnsDatabase.test(r.out), `exit ${r.code}, the owner refusal`);
    check(dbSnapshot(p) === before, `nothing changed (changed: ${snapDiff(before, dbSnapshot(p))})`);
    p.psql('ALTER DATABASE crewflow OWNER TO postgres; DROP OWNED BY crewflow_owner; DROP ROLE crewflow_owner; DROP ROLE cf_dbo2;');
  }, p);

  await step('N1', 'A5', 'N1 (the transition from a separated deployment, runbook §5): a transition-shaped database (owned by a role a NOCREATEROLE crewflow_owner INHERITs): the admin path -> 64; the pass-through child with the crewflow_owner URL -> exit 0, nothing written', async (check, n) => {
    p.psql(`CREATE ROLE cf_rab_owner NOLOGIN NOSUPERUSER NOBYPASSRLS; ALTER DATABASE crewflow OWNER TO cf_rab_owner; CREATE ROLE crewflow_owner LOGIN NOSUPERUSER NOBYPASSRLS NOREPLICATION NOCREATEDB NOCREATEROLE INHERIT PASSWORD '${pwH}'; GRANT cf_rab_owner TO crewflow_owner WITH INHERIT TRUE, SET TRUE; GRANT CONNECT, CREATE, TEMPORARY ON DATABASE crewflow TO crewflow_owner WITH GRANT OPTION;`);
    const before = dbSnapshot(p);
    const r = start('N1-admin');
    n(`admin path: ${r.boot.join(' / ')}`);
    check(r.code === 64 && MSG.ownerOwnsDatabase.test(r.out), `the admin path: exit ${r.code}, the owner refusal`);
    check(dbSnapshot(p) === before, 'nothing changed');
    const r2 = childPassThrough(p, 'N1-pass-through', pwH);
    n(`pass-through: ${r2.boot.join(' / ')}`);
    check(r2.code === 0 && r2.result.outcome === 'pass-through', `the pass-through child with the crewflow_owner URL: exit ${r2.code}`);
    check(dbSnapshot(p) === before && p.ownerLoginWorks(pwH), `it wrote nothing and the password still logs in (changed: ${snapDiff(before, dbSnapshot(p))})`);
  }, p);
  teardown(p);
}

// --------------------------------------------------------------------------------------------------------- block r256
async function blockR256() {
  const p = project('r256', { ownerInit: true, logging: false });
  const s = L.secrets;
  L.writeSecrets(p.secretsDir); // PG_SSL_CA_CERT_PATH spelled out: R256 has no bundled-db CA rule
  await step('S7', '7', 'an R256 database (hand-made crewflow_owner) upgrades to NEW: db-setup keeps the role, resets its password to the one derived from APP_SECRET (H42), migrates, removes CREATEROLE in the same run; data and RLS identical', async (check, n) => {
    setPrevStart(p, false);
    use(p, { digest: R256 });
    const d0 = deploy(p, 'S7-r256-new-files');
    const s0 = p.health('db-setup');
    const a0 = p.neverStarted('rab-api');
    n(`R256 with this release's compose files alone: deploy exit ${d0.code}; db-setup ${s0}; rab-api ${a0 ? 'never started' : p.health('rab-api')}`);
    check(d0.code !== 0 && !s0.endsWith('|0|0') && a0, "OBSERVED: a pre-DB-SETUP image cannot run under this release's compose files: a rollback across DB-SETUP needs the previous release's compose files");
    setPrevStart(p, true);
    use(p, { digest: R256, legacyAppPassword: s.owner });
    const d = deploy(p, 'S7-r256');
    check(d.code === 0, `R256 (its own start-up, the hand-made crewflow_owner): exit ${d.code}`);
    await waitApp(p);
    check(p.psql('SELECT count(*) FROM core.migrations') === '256', 'R256 installed its 256 migrations');
    p.psqlFile('seed-organisations.sql');
    check(p.psql(`SELECT count(*) FROM core.organisation WHERE slug::text LIKE 'dot-seed-%'`) === '2', 'seeded 2 synthetic organisations');
    const before = L.facts(p);
    const r0 = role(p);
    setPrevStart(p, false);
    const derived = use(p, { digest: NEW });
    p.ownerPassword = s.owner;
    const da = deploy(p, 'S7-new');
    check(da.code === 0, `NEW with the H250 compose.env (APP_SECRET, no PG_DATABASE_APP_PASSWORD): exit ${da.code}`);
    await waitApp(p, { api: 900_000 });
    const sla = setupLog(p);
    evidence('S7-new-db-setup.log', sla);
    check(setupExit(p) === 'exited|0' && MSG.h42Audit.test(sla) && ['removed', 'mark-cleared'].includes(hardenStep(sla)), `db-setup: the hand-made password reset to the derived one (H42 AUDIT), CREATEROLE removed in the same run (step: ${hardenStep(sla) || '?'})`);
    p.ownerPassword = derived;
    const ra = role(p);
    check(ra && r0 && ra.oid === r0.oid && ra.verifierSha !== r0.verifierSha && ownerLoginShape(ra), `the same crewflow_owner (oid ${ra && ra.oid}), a new verifier, the owner-login shape (${roleShape(ra)})`);
    check(p.ownerLoginWorks(derived) && !p.ownerLoginWorks(s.owner), 'the derived password logs in, the hand-made one no longer does');
    const mra = migrateResults(sla).pop() || {};
    check(mra.exitCode === 0 && p.psql(`SELECT count(*) || '|' || count(DISTINCT name) FROM core.migrations`).split('|').every((x, i, a) => x === a[0]), `db-setup completed the upgrade (${mra.state}), no duplicate ledger rows`);
    L.compareFacts(check, before, L.facts(p), 'upgrade');
    L.rlsCheck(p, check, 'upgrade');
    checkSessions(p, check, 'S7');
    const db2 = deploy(p, 'S7-next-up');
    check(db2.code === 0, `the next up: exit ${db2.code}`);
    await waitSetupExited(p);
    check(setupExit(p) === 'exited|0' && hardenStep(setupLog(p)) === 'none' && !MSG.h42Audit.test(setupLog(p)), 'the next db-setup changes nothing (no reset, nothing to harden)');
    await waitApp(p);
    L.compareFacts(check, before, L.facts(p), 'after the next up');
  }, p);
  teardown(p);
}

// --------------------------------------------------------------------------------------------------------- block race
async function blockRace() {
  const p = project('race', { logging: false });
  L.writeSecrets(p.secretsDir, { caPath: null });
  const derived = use(p);
  await step('S9', '9', 'two db-setup runs at the same moment on a fresh bundled database: both exit 0, exactly one creates crewflow_owner, one migrate child applies every migration and the other none (the locks serialise them); a third run changes nothing', async (check, n) => {
    await dbUp(p, 'S9-db-up');
    const logsOf = (c) => L.run('docker', ['logs', c], { timeout: 240_000 }).out;
    const setups = [`${p.name}-setup-1`, `${p.name}-setup-2`];
    const ss = setups.map((c) => L.runAsync('docker', ['compose', 'run', '--no-deps', '-T', '--name', c, 'db-setup'], { env: p.composeEnv() }));
    const sr = await Promise.all(ss.map((x) => x.done));
    const slogs = setups.map(logsOf);
    slogs.forEach((l, i) => evidence(`S9-db-setup-${i + 1}.log`, l));
    n(`db-setup 1: ${bootstrapLines(slogs[0]).join(' / ').slice(0, 400)} || db-setup 2: ${bootstrapLines(slogs[1]).join(' / ').slice(0, 400)}`);
    const created = slogs.filter((l) => MSG.readyCreated.test(l)).length;
    check(created === 1 && sr.every((r) => r.code === 0), `two db-setup runs at once: both exit 0, exactly one creates crewflow_owner (exits ${sr.map((r) => r.code).join(', ')}; created ${created})`);
    check(ownerLoginShape(role(p)) && p.ownerLoginWorks(derived), `one crewflow_owner in the owner-login shape; the derived password logs in (${roleShape(role(p))})`);
    const res = slogs.map((l) => migrateResults(l).pop() || {});
    const [lc, ld] = p.psql(`SELECT count(*) || '|' || count(DISTINCT name) FROM core.migrations`).split('|').map(Number);
    const applied = res.map((r) => (r.applied || []).length).sort((a, b) => b - a);
    check(res.every((r) => r.exitCode === 0) && applied[0] === lc && applied[1] === 0, `one migrate child applied all ${lc} migrations, the other none (applied ${applied.join(' / ')}; states ${res.map((r) => r.state).join(', ')})`);
    check(lc === ld && lc > 200, `ledger ${lc} rows, no duplicates`);
    for (const c of setups) L.run('docker', ['rm', '-f', c], { timeout: 120_000 });
    const before = dbSnapshot(p);
    const again = L.run('docker', ['compose', 'run', '--rm', '--no-deps', '-T', 'db-setup'], { env: p.composeEnv(), timeout: 900_000 });
    keep(p, 'S9-db-setup-again', again.out);
    check(again.code === 0 && MSG.readyUnchanged.test(again.out) && dbSnapshot(p) === before, `a third db-setup afterwards: exit ${again.code}, unchanged (changed: ${snapDiff(before, dbSnapshot(p))})`);
  }, p);
  teardown(p);
}

// --------------------------------------------------------------------------------------------------------- block pg15
async function blockPg15() {
  const p = project('pg15', { logging: false });
  L.writeSecrets(p.secretsDir, { caPath: null });
  use(p, { pgImage: PG15_IMAGE });
  await step('S10C', '10', 'PostgreSQL 15 as the bundled db: refused before anything is created', async (check, n) => {
    const up = p.compose(['up', '-d', '--wait', L.DB_SERVICE], { timeout: 300_000 });
    keep(p, 'S10C-db-up', up.out);
    check(up.code === 0, `db (PostgreSQL 15) up and healthy (exit ${up.code})`);
    check(p.psql('SHOW server_version_num').startsWith('15'), 'the server is PostgreSQL 15');
    const r = setupOnce(p, 'S10C-db-setup');
    n(`bootstrap: ${r.boot.join(' / ')}`);
    check(r.code === 64 && r.out.includes(MSG.pgTooOld), `db-setup exits 64 with "${MSG.pgTooOld}" (exit ${r.code})`);
    check(role(p) === null && p.psql(`SELECT count(*) FROM pg_namespace WHERE nspname = 'core'`) === '0', 'no crewflow_owner, nothing created');
  }, p);
  teardown(p);
}

// --------------------------------------------------------------------------------------------------------- block lock
/**
 * Security review of F2, M1: ONE server per data volume (the 2026-10-15 incident: two postgres servers on one data
 * directory corrupt it). The db entrypoint takes a kernel lock (flock -n, fd 8) on /var/lib/postgresql/.crewflow-server.lock
 * in the data volume before anything else. With the stack's db running, `docker compose run -d db` starts a second db
 * container on the SAME named volumes: it must exit non-zero with the refusal line, before the TLS or pg_hba step, and the
 * first server must stay healthy and keep serving.
 */
const LOCK_REFUSAL = 'crewflow-db: another server already holds this data volume - refusing';
async function blockServerLock() {
  const p = project('lock', { logging: false });
  L.writeSecrets(p.secretsDir, { caPath: null });
  use(p);
  const second = `${p.name}-db-second`;
  await step('M1L', 'F2-M1', 'one server per data volume: a second db container on the same volume refuses; the first stays healthy', async (check, n) => {
    const up = p.compose(['up', '-d', '--wait', L.DB_SERVICE], { timeout: 300_000 });
    keep(p, 'M1L-db-up', up.out);
    check(up.code === 0, `db up and healthy (exit ${up.code})`);
    const started = p.inspect(L.DB_SERVICE, '{{.State.StartedAt}}');
    const postmaster = p.psql('SELECT pg_postmaster_start_time()');
    check(postmaster !== '', 'the first server answers');
    // The image ships flock (Debian util-linux, essential), and the lock file is on the data volume (same device as the
    // cluster), owned by the db's uid 999.
    const fl = L.run('docker', ['exec', p.container(L.DB_SERVICE), 'sh', '-c', 'command -v flock; stat -c "%u %d" /var/lib/postgresql/.crewflow-server.lock /var/lib/postgresql/pgdata']);
    const [flockPath, lockStat, dataStat] = fl.stdout.trim().split('\n');
    n(`flock: ${flockPath}; lock file uid/device ${lockStat}; pgdata uid/device ${dataStat}`);
    check(fl.code === 0 && /\/flock$/.test(flockPath ?? ''), `the db image has flock (${flockPath ?? 'missing'})`);
    check(Boolean(lockStat) && lockStat.split(' ')[0] === '999' && lockStat.split(' ')[1] === (dataStat ?? '').split(' ')[1], 'the lock file is on the data volume, owned by uid 999');
    // The second server: the same service, so the same named volumes (data, CA); detached, named so it is removed exactly.
    const run2 = p.compose(['run', '-d', '--no-deps', '--name', second, L.DB_SERVICE], { timeout: 120_000 });
    keep(p, 'M1L-second-run', run2.out);
    check(run2.code === 0, `the second db container was started (docker compose run -d, exit ${run2.code})`);
    let state = '';
    for (let i = 0; i < 60; i += 1) {
      state = L.run('docker', ['inspect', '-f', '{{.State.Status}}|{{.State.ExitCode}}', second]).stdout.trim();
      if (state.startsWith('exited|')) break;
      await L.sleep(1000);
    }
    const logs2 = L.run('docker', ['logs', second], { timeout: 60_000 }).out;
    evidence(`${p.name}-M1L-second.log`, L.redact(logs2));
    n(`second container: ${state}`);
    check(/^exited\|[1-9]\d*$/.test(state), `the second container exited non-zero (${state || 'no state'})`);
    check(logs2.includes(LOCK_REFUSAL), `the second container printed "${LOCK_REFUSAL}"`);
    check(!/creating the bundled database CA|database system is ready|PostgreSQL init process/i.test(logs2), 'the second container refused before the TLS step and never started postgres');
    check(p.health(L.DB_SERVICE).startsWith('healthy|running|'), `the first db is still healthy (${p.health(L.DB_SERVICE)})`);
    check(p.inspect(L.DB_SERVICE, '{{.State.StartedAt}}') === started, 'the first db container was not restarted');
    check(p.psql('SELECT pg_postmaster_start_time()') === postmaster, 'the first server is the same postmaster and still answers');
    const rm = L.run('docker', ['rm', '-f', second]);
    check(rm.code === 0, `the second container removed by its exact name (exit ${rm.code})`);
  }, p);
  // Never leave the second container behind, whatever happened above (exact name only).
  L.run('docker', ['rm', '-f', second]);
  teardown(p);
}

// ------------------------------------------------------------------------------------------------------------- main
async function main() {
  L.newSecrets();
  const stopSampler = startPeakSampler();
  note(`PostgreSQL ${PG_IMAGE}; image ${imageRef(NEW)}; R256 ${R256 ? imageRef(R256) : '(not set)'}; PG15 ${PG15_IMAGE ?? '(not set)'}; blocks ${BLOCKS.join(',')}`);
  if (BLOCKS.includes('one')) await blockOne();
  if (BLOCKS.includes('fail')) await blockFail();
  if (BLOCKS.includes('manual')) await blockManual();
  if (BLOCKS.includes('dep')) await blockDependsOnIgnored();
  if (BLOCKS.includes('race')) await blockRace();
  if (BLOCKS.includes('ref')) await blockRefusals();
  // R256 supports PostgreSQL 16 and 18 only (its fingerprint majors; it refuses 17 at boot): no R256 database exists on 17.
  if (BLOCKS.includes('r256') && R256 && MAJOR === '17') {
    note('block r256 not run on PostgreSQL 17: R256 refuses 17 at boot, so no R256 database on 17 exists to upgrade');
    results.push({ id: 'S7', owner: '7', title: 'not applicable on 17: R256 never ran on PostgreSQL 17', status: 'N/A', checks: [], notes: [] });
  } else if (BLOCKS.includes('r256') && R256) await blockR256();
  if (BLOCKS.includes('pg15') && PG15_IMAGE) await blockPg15();
  if (BLOCKS.includes('lock')) await blockServerLock();
  stopSampler();
  note(`peak of this run's running containers: ${peak.count} at ${peak.at} (${peak.names.join(', ')})`);
  writeResults();
  const summary = [
    `# DB-SETUP real-container tests (H250, the Twenty Helm way: one db-setup job), PostgreSQL ${MAJOR}`,
    '',
    `image \`${imageRef(NEW)}\`; db \`${PG_IMAGE}\`; command \`docker compose pull && docker compose up -d\``,
    `peak running containers of this run: ${peak.count} (cap ${MAX_CONTAINERS})`,
    '',
    '| case | owner test | status | checks |',
    '|---|---|---|---|',
    ...results.map((r) => `| ${r.id} | ${r.owner} | ${r.status} | ${r.checks.filter((c) => c.ok).length}/${r.checks.length} |`),
    '',
    ...results.flatMap((r) => [`## ${r.id} (owner ${r.owner}) ${r.status}: ${r.title}`, ...r.checks.map((c) => `- ${c.ok ? 'ok' : '**FAIL**'} ${c.what}`), ...r.notes.map((x) => `- note: ${x}`), '']),
  ].join('\n');
  fs.writeFileSync(path.join(OUT, 'SUMMARY.md'), L.redact(summary));
  fs.writeFileSync(path.join(OUT, 'run.log'), logLines.join('\n'));
  if (peak.count > MAX_CONTAINERS) note(`CONTAINER CAP EXCEEDED: ${peak.count} > ${MAX_CONTAINERS}`);
  process.exitCode = results.length > 0 && results.every((r) => r.status === 'PASS' || r.status === 'N/A') && peak.count <= MAX_CONTAINERS ? 0 : 1;
}

main().catch((e) => {
  console.error(L.redact(e && e.stack ? e.stack : String(e)));
  for (const p of projects) if (!KEEP) p.down();
  process.exit(1);
});
