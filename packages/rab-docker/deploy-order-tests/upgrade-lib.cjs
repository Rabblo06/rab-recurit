'use strict';
/**
 * Deploy-order real-container tests (TEST-ONLY): the shared machinery of run-upgrade-with-data-tests.cjs and
 * run-db-setup-tests.cjs. One disposable Compose project per case, the production file docker-compose.image.yml UNCHANGED
 * (with its bundled `db` service, DB-SETUP) plus the test-only overlay(s) of this folder, deployed with THE documented
 * command `docker compose pull && docker compose up -d`. Secrets are generated per run under <out>/secrets-<project>
 * (outside the repository), reach the containers only through env files, and every captured output is redacted before it
 * is written or printed.
 *
 * H250 (owner 2027-01-02 05:55, the Twenty Helm way): the database is the production file's own `db` service, and ONE
 * start-up job, db-setup, is the only service with the admin URL. compose.env carries APP_SECRET and, for the bundled db,
 * PG_DATABASE_PASSWORD (compose builds db-setup's admin URL, the bundled superuser, from it); an external admin URL would be
 * PG_DATABASE_URL. There is NO PG_DATABASE_APP_PASSWORD any more: db-setup creates or repairs crewflow_owner with the
 * password DERIVED from APP_SECRET (derivedOwnerPassword below, the same HKDF as one-url.ts), resets it to the derived one
 * when it does not log in (H42: so the hand-made crewflow_owner of a pre-H250 deployment is reset on the first NEW
 * deploy, with one AUDIT line), migrates AS crewflow_owner, removes CREATEROLE, runs db:doctor, writes the credential-free
 * hand-over (crewflow-db-target volume) and exits 0. rab-api and rab-worker start only after it (depends_on
 * service_completed_successfully, restart: true: C5 stop-then-start), with PG_DATABASE_URL / PG_ADMIN_URL pinned "", and
 * build their own crewflow_owner URL from the hand-over and APP_SECRET. writeComposeEnv writes that shape by default.
 *
 * Images older than H250 keep their own shape (writeComposeEnv `legacy: true`): the crewflow_owner URL as PG_DATABASE_URL and
 * PG_DATABASE_APP_PASSWORD. Two kinds:
 *   - older than DB-SETUP (R254 cd7c7e32, R256 0e0a6edd: no worker-start.sh) run under THIS release's files with
 *     PREV_OVERLAY (the previous release's own start-up, read-only here) plus legacyAppOverlay() (generated at run time into
 *     the output directory: this release's rab-api pins DISABLE_DB_MIGRATIONS "true", which R254 refuses, and its Worker
 *     health check lost the provisioner-off prefix those images need);
 *   - DB-SETUP-era but older than H250 (the pre-H250 main, the H203 deploy image): they need the PREVIOUS RELEASE'S compose
 *     files (db-setup + db-harden, PG_DATABASE_APP_PASSWORD); materialiseReleaseFiles() takes them from git and
 *     Project.setBase() deploys with them (the rollback across H250, run-upgrade-with-data-tests.cjs U8).
 * The pass-through scenarios (an existing crewflow_owner, as every R254/R256 deployment has) add OWNER_OVERLAY, which runs
 * the shipped hand-made fallback 01-crewflow-owner.sql at the db's first start with secrets.owner.
 * Project.ownerPasswordNow() tries the case's password, the derived one, compose.env's and the hand-made one, in that order.
 *
 * (run-deploy-order-tests.cjs, the PR #90 T1-T4 driver, keeps its own copy of some helpers.)
 */
const { spawn, spawnSync } = require('node:child_process');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

const RD = path.resolve(__dirname, '..'); // packages/rab-docker
const BASE = 'docker-compose.image.yml';
const OVERLAY = 'deploy-order-tests/docker-compose.deploy-order.yml';
const OWNER_OVERLAY = 'deploy-order-tests/docker-compose.deploy-order-owner.yml';
const PREV_OVERLAY = 'deploy-order-tests/docker-compose.deploy-order-prev.yml';
const SHORT_HEALTH_OVERLAY = 'deploy-order-tests/docker-compose.deploy-order-t4.yml';
const DB_SERVICE = 'db';
const MIGRATION_LOCK_KEY_SQL = "x'637265776d696772'::bigint";
/** application_name of the test's own psql sessions, so the admin-connection audit can tell them apart. */
const TEST_APP_NAME = 'dot-test';
const secrets = {};
const hex = (n) => crypto.randomBytes(n).toString('hex');
const b64 = (n) => crypto.randomBytes(n).toString('base64').replace(/[^A-Za-z0-9]/g, '').slice(0, Math.ceil((n * 4) / 3) - 2);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const nowS = () => Math.floor(Date.now() / 1000);

function newSecrets() {
  Object.assign(secrets, { dbPassword: hex(32), owner: hex(32), redis: hex(24), appSecret: b64(48), smtp: hex(16), s3key: hex(8), s3secret: hex(24), edgeProxy: hex(32) });
  return secrets;
}

/** Secrets the containers made (crewflow_owner passwords read from the password file): redacted like every secret. */
const runtimeSecrets = new Set();
function rememberSecret(v) {
  if (v && v.length >= 8) runtimeSecrets.add(v);
  return v;
}

/**
 * The crewflow_owner password db-setup derives from APP_SECRET (H250; the same as rab-server one-url.ts deriveOwnerPassword:
 * HKDF-SHA256 over the exact bytes of APP_SECRET, empty salt, info ONE_URL_PASSWORD_INFO[:counter], 32 bytes, base64url,
 * the first counter whose value passes isStrongOwnerPassword). Re-implemented here (the harness runs without the build);
 * selfTestDerivedOwnerPassword() pins it to one-url.spec.ts's golden value. Remembered as a secret (redacted everywhere).
 */
const OWNER_PASSWORD_INFO = 'crewflow:database:crewflow_owner-password:v1';
function strongOwnerPassword(pw) {
  if (pw.length < 32 || new Set(pw).size < 10) return false;
  for (let period = 1; period <= pw.length / 2; period += 1) if (pw.length % period === 0 && pw.slice(0, period).repeat(pw.length / period) === pw) return false;
  return true;
}
function derivedOwnerPassword(appSecret = secrets.appSecret, { remember = true } = {}) {
  if (typeof appSecret !== 'string' || appSecret.length < 32 || appSecret !== appSecret.trim()) throw new Error('derivedOwnerPassword: APP_SECRET must be 32+ characters without surrounding whitespace');
  for (let counter = 0; counter < 8; counter += 1) {
    const info = `${OWNER_PASSWORD_INFO}${counter === 0 ? '' : `:${counter}`}`;
    const pw = Buffer.from(crypto.hkdfSync('sha256', Buffer.from(appSecret, 'utf8'), Buffer.alloc(0), info, 32)).toString('base64url');
    if (strongOwnerPassword(pw)) return remember ? rememberSecret(pw) : pw;
  }
  throw new Error('derivedOwnerPassword: no strong value in 8 counters');
}
/** Static self-test: one-url.spec.ts's golden vector (a test constant of that spec, not a secret). */
function selfTestDerivedOwnerPassword() {
  const got = derivedOwnerPassword(`${'s'.repeat(32)}-one-url-golden`, { remember: false });
  return { ok: got === 'nq4DQiMU4gnrIVG6srhs27NIcrkd5MjdI3sYDL5y5TY', got };
}

/**
 * The start-up of an image OLDER than DB-SETUP under THIS release's files, beside PREV_OVERLAY (which is the previous
 * release's start-up and stays as it is). Generated into the run's output directory, never into the repository:
 *   - rab-api: this release pins DISABLE_DB_MIGRATIONS "true" (H250: db-setup migrates). R254's api-prestart refuses ANY
 *     non-empty value ("Twenty CRM's switch") and R256 then skips its migrate-on-start; an EMPTY value is accepted by both
 *     (`!reset` cannot drop one environment key: measured with `docker compose config`, the merged value stays). These
 *     images migrate on start themselves, as the pre-H250 files said: CREWFLOW_MIGRATE_ON_START "true" and the approval
 *     mode (default none).
 *   - rab-worker: the health check of the pre-H250 files (the provisioner role off FOR THE CHECK ONLY): the bundle health
 *     script of those images needs it.
 *   - both: WORKER_EMAIL_DISPATCH_INTERVAL_SECONDS "60". The current files set 300 (idle-quiet B1, after R254); an R254 image
 *     refuses anything above 60, so its own release's value is given back here.
 */
const LEGACY_APP_OVERLAY_TEXT = [
  '# GENERATED by deploy-order-tests/upgrade-lib.cjs (legacyAppOverlay) - TEST-ONLY, never committed: the start-up an image',
  '# older than DB-SETUP needs under the H250 files, beside docker-compose.deploy-order-prev.yml.',
  'services:',
  '  rab-api:',
  '    environment:',
  '      DISABLE_DB_MIGRATIONS: ""',
  '      CREWFLOW_MIGRATE_ON_START: "true"',
  '      CREWFLOW_MIGRATION_APPROVAL_MODE: ${CREWFLOW_MIGRATION_APPROVAL_MODE:-none}',
  '      WORKER_EMAIL_DISPATCH_INTERVAL_SECONDS: "60"',
  '  rab-worker:',
  '    environment:',
  '      WORKER_EMAIL_DISPATCH_INTERVAL_SECONDS: "60"',
  '    healthcheck:',
  '      test: ["CMD", "env", "CREWFLOW_PROVISIONER_ENABLED=false", "node", "/opt/crewflow-bundle/worker-bundle-health.cjs"]',
  '',
].join('\n');
function legacyAppOverlay(out) {
  const file = path.join(out, 'legacy-app-start.generated.yml');
  if (!fs.existsSync(file) || fs.readFileSync(file, 'utf8') !== LEGACY_APP_OVERLAY_TEXT) fs.writeFileSync(file, LEGACY_APP_OVERLAY_TEXT);
  return file;
}

/**
 * The PREVIOUS RELEASE'S deployment files at git `ref` (a pre-H250 commit: db-setup + db-harden, PG_DATABASE_APP_PASSWORD,
 * APP_SECRET in runtime.env), copied into <out>/release-files-<ref>/ (outside the repository): docker-compose.image.yml and
 * env/{database,runtime}.env.example + env/redis-users.acl.example. A ref missing from a shallow checkout is fetched once
 * (`git fetch --no-tags --depth 1 origin <ref>`; read-only, no credentials are added here). Returns { dir, compose, envDir }.
 */
function materialiseReleaseFiles(ref, out) {
  if (!/^[0-9a-f]{7,40}$|^[A-Za-z0-9][A-Za-z0-9._/-]{0,99}$/.test(String(ref)) || String(ref).includes('..')) throw new Error('release-files ref: a commit id or a plain ref name');
  const repo = path.resolve(RD, '..', '..');
  const has = () => run('git', ['cat-file', '-e', `${ref}^{commit}`], { cwd: repo, timeout: 60_000 }).code === 0;
  if (!has()) {
    const f = run('git', ['fetch', '--no-tags', '--depth', '1', 'origin', ref], { cwd: repo, timeout: 300_000 });
    if (f.code !== 0 && !has()) throw new Error(`release-files: git ref ${ref} is not in this checkout and could not be fetched (${redact(f.out).slice(0, 300)})`);
  }
  const commit = run('git', ['rev-parse', '--verify', `${ref}^{commit}`], { cwd: repo, timeout: 60_000 }).stdout.trim();
  const sha = run('git', ['rev-parse', '--verify', 'FETCH_HEAD^{commit}'], { cwd: repo, timeout: 60_000 }).stdout.trim();
  const at = /^[0-9a-f]{40}$/.test(commit) ? commit : sha;
  if (!/^[0-9a-f]{40}$/.test(at)) throw new Error(`release-files: cannot resolve ${ref}`);
  const dir = path.join(out, `release-files-${at.slice(0, 12)}`);
  fs.mkdirSync(path.join(dir, 'env'), { recursive: true });
  for (const rel of ['docker-compose.image.yml', 'env/database.env.example', 'env/runtime.env.example', 'env/redis-users.acl.example']) {
    const r = run('git', ['show', `${at}:packages/rab-docker/${rel}`], { cwd: repo, timeout: 60_000 });
    if (r.code !== 0) throw new Error(`release-files: ${rel} is not in ${at.slice(0, 12)}`);
    fs.writeFileSync(path.join(dir, rel), r.stdout);
  }
  return { dir, commit: at, compose: path.join(dir, 'docker-compose.image.yml'), envDir: path.join(dir, 'env') };
}

function redact(text) {
  let s = String(text ?? '');
  for (const v of [...Object.values(secrets), ...runtimeSecrets]) if (v && v.length >= 8) s = s.split(v).join('<redacted>');
  return s.replace(/postgres(ql)?:\/\/[^\s'"]+/g, 'postgres://<redacted>').replace(/rediss?:\/\/[^\s'"]+/g, 'redis://<redacted>');
}

function run(cmd, args, opts = {}) {
  const r = spawnSync(cmd, args, {
    cwd: opts.cwd ?? RD,
    env: { ...process.env, MSYS_NO_PATHCONV: '1', ...(opts.env ?? {}) },
    encoding: 'utf8',
    timeout: opts.timeout ?? 600_000,
    maxBuffer: 256 * 1024 * 1024,
    input: opts.input,
  });
  return { code: r.status ?? (r.error ? -1 : 0), out: `${r.stdout ?? ''}${r.stderr ?? ''}`, stdout: r.stdout ?? '', error: r.error };
}

/** The same, without blocking the event loop (a deploy that must be interrupted, two racing children). */
function runAsync(cmd, args, opts = {}) {
  const child = spawn(cmd, args, { cwd: opts.cwd ?? RD, env: { ...process.env, MSYS_NO_PATHCONV: '1', ...(opts.env ?? {}) }, stdio: ['pipe', 'pipe', 'pipe'] });
  let out = '';
  child.stdout.on('data', (b) => (out += b.toString('utf8')));
  child.stderr.on('data', (b) => (out += b.toString('utf8')));
  const done = new Promise((resolve) => child.on('close', (code) => resolve({ code: code ?? -1, out })));
  return { child, done, output: () => out };
}

/** Container events of a project, parsed and sorted (oldest first). */
function parseEvents(text) {
  return String(text)
    .split('\n')
    .filter((l) => l.trim().startsWith('{'))
    .map((l) => JSON.parse(l))
    .map((e) => ({ t: BigInt(e.timeNano), action: e.Action, service: e.Actor?.Attributes?.['com.docker.compose.service'], id: String(e.Actor?.ID ?? e.id ?? '').slice(0, 12), image: e.Actor?.Attributes?.image, exitCode: e.Actor?.Attributes?.exitCode }))
    .sort((a, b) => (a.t < b.t ? -1 : a.t > b.t ? 1 : 0));
}
/**
 * A LIVE stream of a project's container events, started before a deploy. `docker events --since` only replays the daemon's
 * small in-memory buffer, which other projects' health-check exec events overflow on a busy host; a stream sees every event.
 * Pass it to Project.events(watcher) to stop it and get the events.
 */
const liveWatchers = new Set();
process.on('exit', () => {
  for (const c of liveWatchers) {
    try {
      c.kill();
    } catch {
      /* already gone */
    }
  }
});
function watchEvents(projectName) {
  const child = spawn('docker', ['events', '--filter', `label=com.docker.compose.project=${projectName}`, '--filter', 'type=container', '--format', '{{json .}}'], { env: { ...process.env, MSYS_NO_PATHCONV: '1' }, stdio: ['ignore', 'pipe', 'ignore'] });
  let buf = '';
  child.stdout.on('data', (b) => (buf += b.toString('utf8')));
  // Never keeps the run alive or outlives it: unref'd, and killed at exit if a failed case never stopped it.
  child.unref();
  child.stdout.unref();
  liveWatchers.add(child);
  child.on('exit', () => liveWatchers.delete(child));
  return {
    watcher: true,
    stop() {
      try {
        child.kill();
      } catch {
        /* already gone */
      }
      return parseEvents(buf);
    },
  };
}

async function waitFor(label, fn, timeoutMs, everyMs = 3000) {
  const t0 = Date.now();
  for (;;) {
    let v;
    try {
      v = await fn();
    } catch {
      v = false;
    }
    if (v) return Date.now() - t0;
    if (Date.now() - t0 > timeoutMs) throw new Error(`timed out waiting for ${label} (${Math.round(timeoutMs / 1000)} s)`);
    await sleep(everyMs);
  }
}

class Project {
  /**
   * `ownerInit`: the db's first start runs 01-crewflow-owner.sql (an existing crewflow_owner: pass-through scenarios).
   * `extra`: further test-only overlays (relative to packages/rab-docker).
   */
  constructor(name, out, { shortHealth = false, ownerInit = true, extra = [] } = {}) {
    this.name = name;
    this.out = out;
    this.secretsDir = path.join(out, `secrets-${name}`);
    this.ownerInit = ownerInit;
    this.extra = extra;
    this.prev = false;
    this.shortHealth = shortHealth;
    /** An older release's docker-compose.image.yml (absolute path, materialiseReleaseFiles), or null: this release's. */
    this.base = null;
    /** The crewflow_owner password the test logs in with (psqlOwner), when a case set one explicitly. */
    this.ownerPassword = undefined;
    /** The crewflow_owner password compose.env gives (legacy: PG_DATABASE_APP_PASSWORD / PG_DATABASE_URL; H250: derived). */
    this.appPassword = undefined;
    /** compose.env's APP_SECRET (H250: the crewflow_owner password is derived from it). */
    this.appSecret = undefined;
    this.refreshFiles();
  }
  refreshFiles() {
    const files = [
      this.base ?? BASE,
      OVERLAY,
      ...(this.ownerInit ? [OWNER_OVERLAY] : []),
      ...this.extra,
      // An image older than DB-SETUP: the previous release's start-up (read-only here) + what the H250 files changed for it.
      ...(this.prev ? [PREV_OVERLAY, legacyAppOverlay(this.out)] : []),
      ...(this.shortHealth ? [SHORT_HEALTH_OVERLAY] : []),
    ];
    // With an older release's base file (outside packages/rab-docker) every path is absolute and the project directory is
    // pinned to packages/rab-docker, so the overlays' relative paths (./postgres-init/...) resolve as they always do.
    this.files = this.base ? files.map((f) => path.resolve(RD, f)) : files;
  }
  /** Deploy with an older release's compose file (`file`, absolute) instead of this release's; null = this release's. */
  setBase(file) {
    this.base = file ? path.resolve(file) : null;
    this.refreshFiles();
  }
  projectDirArgs() {
    return this.base ? ['--project-directory', RD] : [];
  }
  /** The T4 overlay: an API health window of about a minute (refusal cases), instead of the production 900 s start period. */
  setShortHealth(on) {
    this.shortHealth = on;
    this.refreshFiles();
  }
  /** An image older than DB-SETUP (no worker-start.sh): its deploys use the previous release's rab-worker command. */
  setPrev(on) {
    this.prev = on;
    this.refreshFiles();
  }
  get envFile() {
    return path.join(this.secretsDir, 'compose.env');
  }
  composeEnv(extra = {}) {
    return { COMPOSE_PROJECT_NAME: this.name, COMPOSE_FILE: this.files.join(';'), COMPOSE_PATH_SEPARATOR: ';', COMPOSE_ENV_FILES: this.envFile, ...extra };
  }
  compose(args, opts = {}) {
    return run('docker', ['compose', ...this.projectDirArgs(), ...args], { ...opts, env: { ...this.composeEnv(), ...(opts.env ?? {}) } });
  }
  composeAsync(args, env = {}) {
    return runAsync('docker', ['compose', ...this.projectDirArgs(), ...args], { env: { ...this.composeEnv(), ...env } });
  }
  /** THE documented command, exactly (with an older release's files: the same, from packages/rab-docker as project dir). */
  deployCommand() {
    const pd = this.base ? ' --project-directory "$DOT_PROJECT_DIRECTORY"' : '';
    return `docker compose${pd} pull && docker compose${pd} up -d`;
  }
  deploy(timeoutMs = 1_500_000) {
    const t0 = Date.now();
    const r = run('bash', ['-c', this.deployCommand()], { env: this.composeEnv({ DOT_PROJECT_DIRECTORY: RD }), timeout: timeoutMs });
    return { ...r, ms: Date.now() - t0 };
  }
  deployAsync() {
    return runAsync('bash', ['-c', this.deployCommand()], { env: this.composeEnv({ DOT_PROJECT_DIRECTORY: RD }) });
  }
  container(service) {
    return `${this.name}-${service}-1`;
  }
  inspect(service, fmt) {
    const r = run('docker', ['inspect', '-f', fmt, this.container(service)]);
    return r.code === 0 ? r.stdout.trim() : '';
  }
  health(service) {
    return this.inspect(service, '{{if .State.Health}}{{.State.Health.Status}}{{else}}none{{end}}|{{.State.Status}}|{{.State.ExitCode}}|{{.RestartCount}}');
  }
  async waitHealthy(service, timeoutMs) {
    return waitFor(`${service} healthy`, () => this.health(service).startsWith('healthy|'), timeoutMs);
  }
  /** Never started: no container, or StartedAt is the zero time. */
  neverStarted(service) {
    const s = this.inspect(service, '{{.State.StartedAt}}');
    return !s || s.startsWith('0001-01-01');
  }
  /** Not running now (no container, or it is created / exited). */
  notRunning(service) {
    return this.inspect(service, '{{.State.Running}}') !== 'true';
  }
  /** db-setup's last exit code ('' while it never ran) and its restart count (restart "no": always 0). */
  dbSetupExit() {
    const [code, restarts, status] = this.inspect('db-setup', '{{.State.ExitCode}}|{{.RestartCount}}|{{.State.Status}}').split('|');
    return { code: code === undefined || code === '' ? null : Number(code), restarts: Number(restarts || 0), status: status || '' };
  }
  /** The hand-over volume (H250: <project>_crewflow-db-target) exists. */
  hasDbTargetVolume() {
    return run('docker', ['volume', 'inspect', `${this.name}_crewflow-db-target`], { timeout: 60_000 }).code === 0;
  }
  /** crewflow_owner's attributes, 'super|bypassrls|createdb|createrole|login' (the owner-login shape is f|f|f|f|t). */
  ownerShape() {
    return this.psql(`SELECT rolsuper || '|' || rolbypassrls || '|' || rolcreatedb || '|' || rolcreaterole || '|' || rolcanlogin FROM pg_roles WHERE rolname = 'crewflow_owner'`).replace(/true/g, 't').replace(/false/g, 'f');
  }
  /**
   * psql as the PostgreSQL superuser over the db container's local socket, database crewflow. The bundled db is SCRAM on
   * the socket too (no peer, no trust), so the superuser password (PG_DATABASE_PASSWORD) travels as PGPASSWORD in the
   * exec environment (never argv). The session first turns statement logging off (a superuser may), so no test statement (a
   * test role's password, for instance) ever reaches the server log the log-scan cases read.
   */
  psql(sql, { db = 'crewflow' } = {}) {
    const r = run('docker', ['exec', '-i', '-e', 'PGPASSWORD', '-e', `PGAPPNAME=${TEST_APP_NAME}`, this.container(DB_SERVICE), 'psql', '-X', '-q', '-At', '-v', 'ON_ERROR_STOP=1', '-U', 'postgres', '-d', db], {
      env: { PGPASSWORD: secrets.dbPassword },
      input: `SET log_statement = 'none';\nSET log_min_error_statement = 'panic';\n${sql}`,
      timeout: 300_000,
    });
    if (r.code !== 0) throw new Error(`psql failed (${r.code}): ${redact(r.out).slice(0, 800)}`);
    return r.stdout.trim();
  }
  psqlFile(file) {
    return this.psql(fs.readFileSync(path.join(__dirname, file), 'utf8'));
  }
  /**
   * psql as crewflow_owner over TLS (verify-full against the db's own CA), from inside the db container but to its NETWORK
   * address (the service name `db`), the path the app containers take.
   */
  psqlOwner(sql, password = this.ownerPasswordNow()) {
    const r = run(
      'docker',
      ['exec', '-i', '-e', 'PGPASSWORD', '-e', `PGAPPNAME=${TEST_APP_NAME}`, this.container(DB_SERVICE), 'psql', '-X', '-q', '-At', '-v', 'ON_ERROR_STOP=1', 'host=db sslmode=verify-full sslrootcert=/var/tmp/ca.crt dbname=crewflow user=crewflow_owner'],
      { input: sql, env: { PGPASSWORD: password }, timeout: 240_000 },
    );
    if (r.code !== 0) throw new Error(`psql (owner) failed (${r.code}): ${redact(r.out).slice(0, 800)}`);
    return r.stdout.trim();
  }
  /** Whether `password` logs in as crewflow_owner over TLS (never printed). */
  ownerLoginWorks(password) {
    try {
      this.lastOwnerLoginError = '';
      return this.psqlOwner('SELECT session_user', password) === 'crewflow_owner';
    } catch (e) {
      this.lastOwnerLoginError = redact(e && e.message ? e.message : String(e)).slice(0, 300);
      return false;
    }
  }
  /**
   * The crewflow_owner password that logs in NOW (always an environment value, never a file). Tried in order: the one a
   * case set, the one compose.env gives (legacy: PG_DATABASE_APP_PASSWORD; H250: derived from its APP_SECRET), the one
   * derived from the run's APP_SECRET (a NEW db-setup ran before: H42), the hand-made one (01-crewflow-owner.sql). With the
   * db not running: the case's, compose.env's, then the hand-made one (the derived one only without the owner init).
   */
  ownerPasswordNow() {
    let derived;
    try {
      derived = derivedOwnerPassword(this.appSecret ?? secrets.appSecret);
    } catch {
      derived = undefined;
    }
    const candidates = [...new Set([this.ownerPassword, this.appPassword, derived, secrets.owner].filter(Boolean))];
    // The db not running (a fresh project, before its first deploy): nothing has reset the password yet, so the one that
    // will log in is the case's, compose.env's, or the hand-made one the db's first start sets (01-crewflow-owner.sql),
    // never the derived one (only a NEW db-setup sets that, and it is then compose.env's appPassword).
    if (this.inspect(DB_SERVICE, '{{.State.Running}}') !== 'true') {
      return [this.ownerPassword, this.appPassword, this.ownerInit ? secrets.owner : undefined, derived, secrets.owner].find(Boolean);
    }
    for (const c of candidates) if (this.ownerLoginWorks(c)) return c;
    return candidates[0];
  }
  /** An idle superuser transaction holding `lockSql` until release() (stdin kept open; no statement keeps a snapshot). */
  async holdLock(lockSql) {
    const h = runAsync('docker', ['exec', '-i', '-e', 'PGPASSWORD', '-e', `PGAPPNAME=${TEST_APP_NAME}`, this.container(DB_SERVICE), 'psql', '-X', '-q', '-At', '-v', 'ON_ERROR_STOP=1', '-U', 'postgres', '-d', 'crewflow'], { env: { PGPASSWORD: secrets.dbPassword } });
    h.child.stdin.write(`SELECT 'holder-pid|' || pg_backend_pid();\nBEGIN;\n${lockSql};\nSELECT 'holder-ready';\n`);
    await waitFor('the lock holder', () => /holder-ready/.test(h.output()), 60_000, 500);
    const pid = (h.output().match(/holder-pid\|(\d+)/) || [])[1];
    let released = false;
    return {
      pid,
      release: async () => {
        if (released) return;
        released = true;
        h.child.stdin.end('ROLLBACK;\n\\q\n');
        await Promise.race([h.done, sleep(15_000)]);
        if (pid) this.psql(`SELECT pg_terminate_backend(${Number(pid)}) FROM pg_stat_activity WHERE pid = ${Number(pid)}`);
      },
    };
  }
  redis(args) {
    return run('docker', ['exec', '-e', 'REDISCLI_AUTH', this.container('rab-redis'), 'redis-cli', '--no-auth-warning', '--user', 'crewflow', ...args], {
      env: { REDISCLI_AUTH: secrets.redis },
      timeout: 60_000,
    });
  }
  /** GET /readyz (idle-quiet: the upgradeFailed boolean and every dependency check moved off /healthz, now process-alive plus the posture flag). */
  readyz() {
    const r = run('docker', ['exec', this.container('rab-api'), 'wget', '-qO-', 'http://localhost:3000/readyz'], { timeout: 120_000 });
    return { code: r.code, body: r.stdout.trim() };
  }
  logs(service) {
    return run('docker', ['logs', this.container(service)], { timeout: 120_000 }).out;
  }
  events(since, until) {
    if (since && since.watcher) return since.stop();
    const r = run('docker', ['events', '--since', String(since), '--until', String(until), '--filter', `label=com.docker.compose.project=${this.name}`, '--filter', 'type=container', '--format', '{{json .}}']);
    return r.stdout
      .split('\n')
      .filter((l) => l.trim().startsWith('{'))
      .map((l) => JSON.parse(l))
      .map((e) => ({ t: BigInt(e.timeNano), action: e.Action, service: e.Actor?.Attributes?.['com.docker.compose.service'], id: String(e.Actor?.ID ?? e.id ?? '').slice(0, 12), image: e.Actor?.Attributes?.image, exitCode: e.Actor?.Attributes?.exitCode }))
      .sort((a, b) => (a.t < b.t ? -1 : a.t > b.t ? 1 : 0));
  }
  down() {
    // This run's own disposable project only: its containers, its networks and its OWN named volumes (the bundled db's
    // data and CA volumes, `<project>_crewflow-db-*`). Never a prune, never another project.
    return this.compose(['down', '--timeout', '60', '--remove-orphans', '--volumes'], { timeout: 300_000 });
  }
}

/**
 * C5 STOP-THEN-START (H250), from one deploy's container events (oldest first). Returns [ok, description] pairs:
 *   - db-setup started (this deploy's run) and exited 0;
 *   - every OLD rab-api / rab-worker that ran when the deploy began (`wasRunning`, read before it) died BEFORE db-setup
 *     started;
 *   - no rab-api / rab-worker started while db-setup ran;
 *   - the new API started after db-setup exited, and was healthy before the new Worker started.
 * `expectServe: false` (a refused db-setup): db-setup exited nonzero and NO rab-api / rab-worker started at all.
 */
function stopThenStart(evs, { wasRunning = ['rab-worker', 'rab-api'], expectServe = true } = {}) {
  const out = [];
  const ds = evs.filter((e) => e.service === 'db-setup');
  const dsStart = ds.find((e) => e.action === 'start');
  const dsDie = dsStart && ds.find((e) => e.action === 'die' && e.t > dsStart.t);
  const app = (s) => evs.filter((e) => e.service === s);
  out.push([Boolean(dsStart && dsDie), `db-setup ran in this deploy (start ${dsStart ? iso(dsStart.t) : '?'}, exit ${dsDie ? dsDie.exitCode : '?'} at ${dsDie ? iso(dsDie.t) : '?'})`]);
  for (const s of wasRunning) {
    const die = app(s).find((e) => e.action === 'die');
    out.push([Boolean(die && dsStart && die.t < dsStart.t), `C5: the OLD ${s} stopped (${die ? iso(die.t) : 'no die event'}) BEFORE db-setup started`]);
  }
  const during = dsStart ? evs.filter((e) => (e.service === 'rab-api' || e.service === 'rab-worker') && e.action === 'start' && e.t > dsStart.t && (!dsDie || e.t < dsDie.t)) : [];
  out.push([during.length === 0, `C5: no rab-api / rab-worker started while db-setup ran${during.length ? ` (${during.map((e) => e.service).join(', ')})` : ''}`]);
  if (expectServe) {
    out.push([Boolean(dsDie && dsDie.exitCode === '0'), `db-setup exited 0 (${dsDie ? dsDie.exitCode : '?'})`]);
    const apiStart = dsDie && app('rab-api').find((e) => e.action === 'start' && e.t > dsDie.t);
    const apiHealthy = apiStart && app('rab-api').find((e) => e.action.startsWith('health_status: healthy') && e.t > apiStart.t);
    const workerStart = app('rab-worker').filter((e) => e.action === 'start').pop();
    out.push([Boolean(apiStart), `the new API started AFTER db-setup exited (${apiStart ? iso(apiStart.t) : 'no start'})`]);
    out.push([Boolean(apiHealthy && workerStart && apiHealthy.t < workerStart.t), `the new API was healthy ${apiHealthy ? iso(apiHealthy.t) : '?'} BEFORE the new Worker started ${workerStart ? iso(workerStart.t) : '?'}`]);
  } else {
    out.push([Boolean(dsDie && dsDie.exitCode !== '0'), `db-setup exited NONZERO (${dsDie ? dsDie.exitCode : '?'})`]);
    const started = evs.filter((e) => (e.service === 'rab-api' || e.service === 'rab-worker') && e.action === 'start');
    out.push([started.length === 0, `no rab-api / rab-worker started in this deploy${started.length ? ` (${started.map((e) => e.service).join(', ')})` : ''}`]);
  }
  return out;
}
function checkAll(check, pairs) {
  for (const [ok, what] of pairs) check(ok, what);
}

/** The app services running now: read BEFORE a deploy, for stopThenStart's C5 check. */
const runningApps = (p) => ['rab-worker', 'rab-api'].filter((s) => !p.notRunning(s));

/**
 * H250 ISOLATION, read from the running containers (docker inspect Config.Env; values compared in memory, never printed):
 * rab-api and rab-worker received PG_DATABASE_URL and PG_ADMIN_URL EMPTY (pinned ""), and neither the admin password
 * (PG_DATABASE_PASSWORD, the bundled superuser's) nor an admin URL appears anywhere in their environment. db-setup's does.
 */
function adminUrlIsolation(p, { adminPassword = secrets.dbPassword } = {}) {
  const out = [];
  for (const s of ['rab-api', 'rab-worker']) {
    let env = [];
    try {
      env = JSON.parse(p.inspect(s, '{{json .Config.Env}}') || '[]');
    } catch {
      env = [];
    }
    const val = (k) => (env.find((e) => e.startsWith(`${k}=`)) ?? '').slice(k.length + 1);
    const has = (k) => env.some((e) => e.startsWith(`${k}=`));
    out.push([env.length > 0 && has('PG_DATABASE_URL') && val('PG_DATABASE_URL') === '' && has('PG_ADMIN_URL') && val('PG_ADMIN_URL') === '', `isolation: ${s} received PG_DATABASE_URL and PG_ADMIN_URL pinned EMPTY`]);
    out.push([env.length > 0 && !env.some((e) => adminPassword && e.includes(adminPassword)) && !env.some((e) => /^[A-Z_]+=postgres(ql)?:\/\/(postgres|doadmin)[:@]/.test(e)), `isolation: no admin password and no admin URL anywhere in ${s}'s environment`]);
  }
  return out;
}

/**
 * Secrets and the two env files from the SHIPPED templates (env/*.env.example), as run-deploy-order-tests.cjs does.
 * `templateDir`: an older release's env/ (materialiseReleaseFiles().envDir) for a deploy with that release's files: its
 * runtime.env.example still has APP_SECRET=<app-secret> (pre-H250), this release's has none (APP_SECRET is compose.env's).
 */
function writeSecrets(dir, { expectedDatabase, appSecret = secrets.appSecret, caPath = '/run/crewflow/db-ca/ca.crt', templateDir = path.join(RD, 'env') } = {}) {
  fs.mkdirSync(dir, { recursive: true });
  // The hand-made crewflow_owner password (01-crewflow-owner.sql reads it at the db's first start; OWNER_OVERLAY only).
  fs.writeFileSync(path.join(dir, 'crewflow-owner-password'), secrets.owner);
  const acl = fs
    .readFileSync(path.join(templateDir, 'redis-users.acl.example'), 'utf8')
    .split('\n')
    .filter((l) => l.trim() && !l.startsWith('#'))
    .map((l) => l.replace('<sha256-hex-of-the-redis-app-password>', crypto.createHash('sha256').update(secrets.redis).digest('hex')))
    .join('\n');
  fs.writeFileSync(path.join(dir, 'redis-users.acl'), `${acl}\n`);
  const host = 'deploy-order.example.com';
  const values = {
    '<db-name>': 'crewflow',
    '<redis-app-password>': secrets.redis,
    '<app-secret>': appSecret,
    '<app-host>': host,
    '<edge-proxy-cidr>': '10.255.255.1/32',
    '<smtp-host>': 'smtp.deploy-order.invalid',
    '<smtp-user>': 'dot',
    '<smtp-password>': secrets.smtp,
    '<sender-address>': `Crewflow deploy-order <no-reply@${host}>`,
    '<bucket>': 'dot',
    '<region-or-auto>': 'eu-west-2',
    'https://<s3-compatible-endpoint>': 'http://s3.deploy-order.invalid:9000',
    '<bucket-scoped-key-id>': `dot${secrets.s3key}`,
    '<bucket-scoped-secret>': secrets.s3secret,
  };
  const lineOverrides = { EMAIL_SMTP_PORT: '2525', ...(expectedDatabase ? { PG_EXPECTED_DATABASE_NAME: expectedDatabase } : {}) };
  // A pre-DB-SETUP image has no bundled-db CA rule: it needs PG_SSL_CA_CERT_PATH spelled out (the db's own CA, mounted
  // read-only from the crewflow-db-ca volume). `caPath: null` leaves it out (the bundled default needs nothing).
  const appended = { 'database.env': caPath ? [`PG_SSL_CA_CERT_PATH=${caPath}`] : [], 'runtime.env': [] };
  for (const name of ['database.env', 'runtime.env']) {
    const out = [];
    for (const raw of fs.readFileSync(path.join(templateDir, `${name}.example`), 'utf8').split(/\r?\n/)) {
      if (!raw.trim() || raw.trim().startsWith('#')) continue;
      let line = raw;
      for (const [k, v] of Object.entries(values)) line = line.split(k).join(v);
      const key = line.split('=')[0];
      if (lineOverrides[key] !== undefined) line = `${key}=${lineOverrides[key]}`;
      if (/<[a-z0-9_-]+>/i.test(line)) throw new Error(`template ${name}: unfilled placeholder in ${key}`);
      out.push(line);
    }
    out.push(...appended[name]);
    fs.writeFileSync(path.join(dir, name), `${out.join('\n')}\n`);
  }
}

/** A URL of the bundled db for `user` (verify-full). Built here only, so no caller spells a credential into a URL literal. */
function dbUrl(user, password, database = 'crewflow') {
  return `postgresql://${user}:${encodeURIComponent(password)}@db:5432/${database}?sslmode=verify-full`;
}

/** The pass-through URL: the hand-made crewflow_owner at the bundled db, verify-full (as every R254/R256 deployment has). */
function ownerUrl(password = secrets.owner) {
  return dbUrl('crewflow_owner', password);
}

/** The login of a database URL ('' when it is not a URL). */
function urlLogin(url) {
  try {
    return decodeURIComponent(new URL(String(url)).username);
  } catch {
    return '';
  }
}

/**
 * compose.env. The bundled db keeps running in these suites (CREWFLOW_BUNDLED_DB unset), so PG_DATABASE_PASSWORD (its
 * superuser) is always set. APP_SECRET is always written (the H250 files interpolate it, ${APP_SECRET:?...}, on db-setup,
 * rab-api and rab-worker, the PREV overlay's deploys included; an older release's files do not read it from compose.env).
 *
 * H250 shape (default, `legacy` false): the operator's inputs only, the admin URL + APP_SECRET (the bundled db: its admin
 * URL is compose's own, built from PG_DATABASE_PASSWORD). No PG_DATABASE_APP_PASSWORD, no PG_ADMIN_URL.
 *   databaseUrl  PG_DATABASE_URL = db-setup's ADMIN URL (any login: a crewflow_owner URL there is a refusal case).
 *   adminUrl     PG_ADMIN_URL, only for a case that proves the retired setting is refused.
 *   appPassword  PG_DATABASE_APP_PASSWORD, only when a case passes one (retired: compose no longer reads it).
 *   appSecret    APP_SECRET (default the run's; `null` leaves it out: a case that must fail on its absence).
 * Legacy shape (`legacy: true`: an image older than H250, under the PREV overlay or its own release's files), as before:
 *   appPassword  PG_DATABASE_APP_PASSWORD (default secrets.owner): the bundled crewflow_owner URL is built from it.
 *   databaseUrl  routed by its login: a crewflow_owner URL as PG_DATABASE_URL, any other login as PG_ADMIN_URL (mode b).
 *   adminUrl     PG_ADMIN_URL explicitly (mode b).
 * extra: more compose.env lines (e.g. CREWFLOW_ROTATE_APP_PASSWORD=1 for the one rollback deploy that needs it).
 * project.appPassword becomes the crewflow_owner password this compose.env gives: legacy, the one in the URL or
 * PG_DATABASE_APP_PASSWORD; H250, the one derived from APP_SECRET.
 */
function writeComposeEnv(project, { repository, digest, pgImage, redisImage, legacy = false, databaseUrl = null, adminUrl = null, appPassword, appSecret = secrets.appSecret, extra = {} }) {
  const S = project.secretsDir.replace(/\\/g, '/');
  const lines = {
    CREWFLOW_IMAGE_REPOSITORY: repository,
    CREWFLOW_IMAGE_TAG: digest,
    CREWFLOW_REDIS_IMAGE: redisImage,
    CREWFLOW_POSTGRES_IMAGE: pgImage,
    CREWFLOW_SECRETS_DIR: S,
    PG_DATABASE_PASSWORD: secrets.dbPassword,
    ...(appSecret ? { APP_SECRET: appSecret } : {}),
  };
  project.appSecret = appSecret || undefined;
  if (legacy) {
    const pw = appPassword === undefined ? secrets.owner : appPassword;
    const ownerLogin = databaseUrl && urlLogin(databaseUrl) === 'crewflow_owner';
    const admin = adminUrl ?? (databaseUrl && !ownerLogin ? databaseUrl : null);
    let urlPassword = null;
    if (ownerLogin) {
      try {
        urlPassword = rememberSecret(decodeURIComponent(new URL(databaseUrl).password));
      } catch {
        urlPassword = null;
      }
    }
    if (pw) rememberSecret(pw);
    project.appPassword = urlPassword ?? pw ?? undefined;
    Object.assign(lines, pw ? { PG_DATABASE_APP_PASSWORD: pw } : {}, ownerLogin ? { PG_DATABASE_URL: databaseUrl } : {}, admin ? { PG_ADMIN_URL: admin } : {});
  } else {
    if (appPassword) rememberSecret(appPassword);
    let derived;
    try {
      derived = appSecret ? derivedOwnerPassword(appSecret) : undefined;
    } catch {
      derived = undefined; // a case with a refused APP_SECRET: nothing logs in with it
    }
    project.appPassword = derived;
    Object.assign(lines, databaseUrl ? { PG_DATABASE_URL: databaseUrl } : {}, adminUrl ? { PG_ADMIN_URL: adminUrl } : {}, appPassword ? { PG_DATABASE_APP_PASSWORD: appPassword } : {});
  }
  // BUG-001: a production rab-api refuses to start without the edge Worker's shared secret (compose interpolates it).
  lines.CREWFLOW_EDGE_PROXY_SECRET = secrets.edgeProxy;
  Object.assign(lines, extra, {
    CREWFLOW_API_MEM_LIMIT: '1024m',
    CREWFLOW_API_CPUS: '2',
    CREWFLOW_WORKER_MEM_LIMIT: '1536m',
    CREWFLOW_WORKER_CPUS: '2',
    CREWFLOW_REDIS_MAXMEMORY: '128mb',
    CREWFLOW_POSTGRES_MEM_LIMIT: '768m',
    CREWFLOW_POSTGRES_CPUS: '2',
  });
  fs.writeFileSync(project.envFile, `${Object.entries(lines).map(([k, v]) => `${k}=${v}`).join('\n')}\n`);
}

// --------------------------------------------------------------------------------------------- seeded-data comparators
/** The tables the seed writes: their row sets (count + md5 of ids) per organisation must not change across an upgrade. */
const SEEDED_TABLES = [
  'attendance', 'job_offer', 'job_role', 'manager_profile', 'manager_workspace', 'payroll_calendar', 'payroll_calendar_period', 'payroll_record',
  'payroll_run', 'payroll_run_line', 'role', 'shift', 'shift_assignment', 'staff_profile', 'user', 'venue', 'workspace_membership',
];

function facts(p) {
  const lines = p.psqlFile('data-facts.sql').split('\n').filter(Boolean);
  const map = new Map(lines.map((l) => [l.slice(0, l.lastIndexOf('|')), l.slice(l.lastIndexOf('|') + 1)]));
  return { lines, map };
}

/** Seeded row sets, row CONTENT and money equal; every FK holds; every cross-table organisation_id agrees. */
function compareFacts(check, before, after, label) {
  const seeded = [...before.map.keys()].filter((k) => k.startsWith('rows|') && SEEDED_TABLES.includes(k.split('|')[1]));
  const changed = seeded.filter((k) => before.map.get(k) !== after.map.get(k));
  check(seeded.length === SEEDED_TABLES.length * 2 && changed.length === 0, `${label}: the seeded row sets of ${SEEDED_TABLES.length} tables x 2 organisations are identical (count + md5 of ids)${changed.length ? `; changed: ${changed.join(', ')}` : ''}`);
  const content = [...before.map.keys()].filter((k) => k.startsWith('content|'));
  const contentChanged = content.filter((k) => before.map.get(k) !== after.map.get(k));
  check(content.length === SEEDED_TABLES.length * 2 && contentChanged.length === 0, `${label}: the seeded rows' CONTENT is identical (status, money, minutes, tenant keys, references, key timestamps; ${content.length} hashes)${contentChanged.length ? `; changed: ${contentChanged.join(', ')}` : ''}`);
  const nonZero = (k) => [...before.map.keys()].filter((key) => key.startsWith('rows|') && key.split('|')[1] === k && !before.map.get(key).startsWith('0:'));
  check(nonZero('payroll_record').length === 2 && nonZero('attendance').length === 2, `${label}: the seed is really there (payroll and attendance rows in both organisations)`);
  const money = [...before.map.keys()].filter((k) => k.startsWith('money|'));
  const moneyChanged = money.filter((k) => before.map.get(k) !== after.map.get(k));
  check(money.length === 6 && moneyChanged.length === 0, `${label}: payroll pence and worked minutes unchanged (${money.map((k) => `${k.slice(6)}=${after.map.get(k)}`).join(', ')})`);
  const fkBad = [...after.map.entries()].filter(([k, v]) => k.startsWith('fk|') && v !== '0');
  const fkCount = [...after.map.keys()].filter((k) => k.startsWith('fk|')).length;
  check(fkCount > 100 && fkBad.length === 0, `${label}: all ${fkCount} core foreign keys hold row by row${fkBad.length ? `; orphans: ${fkBad.map(([k, v]) => `${k}=${v}`).join(', ')}` : ''}`);
  const ownBad = [...after.map.entries()].filter(([k, v]) => k.startsWith('own|') && v !== '0');
  const ownCount = [...after.map.keys()].filter((k) => k.startsWith('own|')).length;
  check(ownCount > 20 && ownBad.length === 0, `${label}: tenant ownership holds on ${ownCount} cross-table references (child organisation_id = parent's)${ownBad.length ? `; violations: ${ownBad.map(([k, v]) => `${k}=${v}`).join(', ')}` : ''}`);
}

/** RLS regression as the runtime login: no context -> zero rows; organisation A's context -> exactly A's rows, none of B's. */
function rlsCheck(p, check, label, { tamperExpected = false } = {}) {
  const ids = p
    .psql(`SELECT o.slug || ' ' || o.id || ' ' || w.id || ' ' || w.owner_user_id FROM core.organisation o JOIN core.manager_workspace w ON w.organisation_id = o.id WHERE o.slug::text LIKE 'dot-seed-%' ORDER BY o.slug`)
    .split('\n')
    .map((l) => l.split(' '));
  const [a, b] = ids;
  const uuid = /^[0-9a-f-]{36}$/;
  if (!a || !b || ![...a.slice(1), ...b.slice(1)].every((v) => uuid.test(v))) throw new Error('cannot read the seeded organisation ids');
  const tables = ['shift', 'shift_assignment', 'job_offer', 'attendance', 'payroll_record', 'payroll_run_line', 'staff_profile', 'venue'];
  const counts = (where = '') => tables.map((t) => `(SELECT count(*) FROM core.${t}${where})`).join(" || ',' || ");
  const none = p.psqlOwner(`SELECT ${counts()};`);
  check(/^0(,0)*$/.test(none) && none.split(',').length === tables.length, `${label}: crewflow_owner with NO tenant context reads 0 rows from ${tables.length} tenant tables (${none})`);
  const ctx = (org, ws, user) => `BEGIN; SELECT set_config('rab.organisation_id', '${org}', true), set_config('rab.workspace_id', '${ws}', true), set_config('rab.user_id', '${user}', true);`;
  const own = p.psqlOwner(`${ctx(a[1], a[2], a[3])}\nSELECT 'A|' || ${counts()} || '|B|' || ${counts(` WHERE organisation_id = '${b[1]}'`)};\nCOMMIT;`).split('\n').pop();
  const real = p.psql(`SELECT ${counts(` WHERE organisation_id = '${a[1]}'`)}`);
  // Self-check only (review note 2): a deliberately wrong expectation must make this check FAIL.
  const expected = tamperExpected ? real.replace(/^\d+/, (x) => String(Number(x) + 1)) : real;
  check(own === `A|${expected}|B|${tables.map(() => '0').join(',')}`, `${label}: in organisation A's context it reads exactly A's rows (${expected}) and none of B's`);
  const mixed = p.psqlOwner(`${ctx(a[1], b[2], a[3])}\nSELECT ${counts()};\nCOMMIT;`).split('\n').pop();
  check(/^0(,0)*$/.test(mixed), `${label}: organisation A with organisation B's workspace reads 0 rows (${mixed})`);
}

// ------------------------------------------------------------------------------- the one-schema-per-workspace layout (§84 C5)
/** A release version and a step name of it (upgrade-version.ts / upgrade-sequence.ts STEP_NAME_PATTERN). */
const VERSION_RE = /^(0|[1-9][0-9]{0,3})\.(0|[1-9][0-9]{0,3})\.(0|[1-9][0-9]{0,3})$/;
const STEP_RE = /^(0|[1-9][0-9]{0,3})\.(0|[1-9][0-9]{0,3})\.(0|[1-9][0-9]{0,3})_[A-Za-z][A-Za-z0-9]{0,150}(_[0-9]{13})?$/;
/**
 * The node program a one-off of THIS image runs to print its release version and lastStepOfVersion(version): the step a NEW
 * workspace's is_initial logbook row names (markNewWorkspaceInitial). Read from the image's own code, never hard-coded here.
 */
const INITIAL_STEP_PROGRAM =
  "const v=require('./packages/rab-server/dist/engine/core-modules/upgrade/upgrade-version.js').readAppVersion();" +
  "const s=require('./packages/rab-server/dist/engine/core-modules/upgrade/upgrade-sequence.js').lastStepOfVersion(v);" +
  "console.log('DOT_INITIAL_STEP '+v+' '+s)";
/** Pure: { version, step } from that program's output, or null unless it is exactly a version and a step of that version. */
function parseInitialStep(out) {
  const m = [...String(out).matchAll(/^DOT_INITIAL_STEP (\S+) (\S+)\s*$/gm)];
  if (m.length !== 1) return null;
  const [, version, step] = m[0];
  return VERSION_RE.test(version) && STEP_RE.test(step) && step.split('_')[0] === version ? { version, step } : null;
}

/**
 * The HWS seed (seed-organisations-hws.sql) as the superuser, after a fresh install of THIS release: the same two synthetic
 * organisations as seed-organisations.sql, their business rows in their workspaces' own schemas. `initial` is parseInitialStep's
 * result; both values are validated again before they reach SQL (as session settings the seed reads and re-checks).
 */
function seedHws(p, initial) {
  if (!initial || !VERSION_RE.test(initial.version) || !STEP_RE.test(initial.step)) throw new Error('seedHws: no valid release version / initial step');
  p.psql(`SELECT set_config('dot.app_version', '${initial.version}', false), set_config('dot.initial_step', '${initial.step}', false);\n${fs.readFileSync(path.join(__dirname, 'seed-organisations-hws.sql'), 'utf8')}`);
}

/** The workspace business tables rlsCheckHws reads: the eight rlsCheck read in core before §84 C5 dropped the core copies. */
const HWS_RLS_TABLES = ['shift', 'shift_assignment', 'job_offer', 'attendance', 'payroll_record', 'payroll_run_line', 'staff_profile', 'venue'];
const RUNTIME_LOGIN = 'crewflow_owner';

/**
 * RLS regression on the one-schema-per-workspace layout, every read as the runtime login (crewflow_owner: the one login the
 * API and the Worker use), never the table owner or the superuser (the superuser only reads the catalogue and the truth):
 *   - the seeded organisations each have a READY workspace schema with the derived name workspace_<32 hex>;
 *   - every table read (8 x 2 schemas) is ENABLE + FORCE ROW LEVEL SECURITY with a policy, not owned by the runtime login, and
 *     the runtime login is NOSUPERUSER NOBYPASSRLS (it may inherit the owner role: FORCE is what binds it then);
 *   - non-vacuous: every table holds seeded rows, and each schema only its own organisation's;
 *   - current_user = session_user = crewflow_owner for every read;
 *   - NO tenant context: 0 rows from all 16;
 *   - organisation A's context: exactly A's rows in A's schema (the superuser's count) and 0 in B's (cross-tenant); B likewise;
 *   - A's organisation with B's workspace, and B's with A's: 0 rows in both schemas.
 * tamperExpected (self-check only): a deliberately wrong expectation must make the exact-rows check FAIL.
 */
function rlsCheckHws(p, check, label, { tamperExpected = false } = {}) {
  const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
  const rows = p
    .psql(
      `SELECT o.slug::text || ' ' || o.id || ' ' || w.id || ' ' || w.owner_user_id || ' ' || r.schema_name FROM core.organisation o JOIN core.manager_workspace w ON w.organisation_id = o.id JOIN core.workspace_schema_registry r ON r.workspace_id = w.id AND r.status = 'READY' WHERE o.slug::text LIKE 'dot-seed-%' ORDER BY o.slug`,
    )
    .split('\n')
    .filter(Boolean)
    .map((l) => l.split(' '));
  const seeded = rows.map(([slug, org, ws, user, schema]) => ({ slug, org, ws, user, schema }));
  const valid = (x) => [x.org, x.ws, x.user].every((v) => uuid.test(v)) && /^workspace_[0-9a-f]{32}$/.test(x.schema) && x.schema === `workspace_${x.ws.replace(/-/g, '')}`;
  if (seeded.length !== 2 || !seeded.every(valid)) throw new Error('cannot read the two seeded organisations and their READY workspace schemas');
  const [a, b] = seeded;
  const rels = (x) => HWS_RLS_TABLES.map((t) => `"${x.schema}"."${t}"`);
  const all = [...rels(a), ...rels(b)];
  const counts = (x, where = '') => rels(x).map((r) => `(SELECT count(*) FROM ${r}${where})`).join(" || ',' || ");
  const zeros = HWS_RLS_TABLES.map(() => '0').join(',');

  const cat = p
    .psql(
      `SELECT c.oid::regclass::text || '|' || c.relrowsecurity || '|' || c.relforcerowsecurity || '|' || (SELECT count(*) FROM pg_catalog.pg_policy y WHERE y.polrelid = c.oid) || '|' || c.relowner::regrole::text || '|' || pg_catalog.pg_has_role('${RUNTIME_LOGIN}', c.relowner, 'USAGE') FROM pg_catalog.pg_class c WHERE c.oid IN (${all.map((r) => `'${r}'::regclass`).join(', ')}) ORDER BY 1`,
    )
    .split('\n')
    .filter(Boolean)
    .map((l) => l.split('|'));
  const notForced = cat.filter(([, en, force, pol, owner]) => !(en === 'true' && force === 'true' && Number(pol) > 0 && owner !== RUNTIME_LOGIN));
  const inherits = [...new Set(cat.filter((x) => x[5] === 'true').map((x) => x[4]))];
  check(cat.length === all.length && notForced.length === 0, `${label}: all ${all.length} workspace tables read (${HWS_RLS_TABLES.length} x 2 schemas) are ENABLE + FORCE ROW LEVEL SECURITY with a policy and not owned by ${RUNTIME_LOGIN}${notForced.length ? `; not: ${notForced.map((x) => x.slice(0, 5).join(' ')).join(', ')}` : ''}${inherits.length ? ` (${RUNTIME_LOGIN} inherits the owner ${inherits.join(', ')}: FORCE is what binds it)` : ''}`);
  const shape = p.psql(`SELECT rolsuper || '|' || rolbypassrls FROM pg_catalog.pg_roles WHERE rolname = '${RUNTIME_LOGIN}'`);
  check(shape === 'false|false', `${label}: the runtime login ${RUNTIME_LOGIN} is NOSUPERUSER NOBYPASSRLS (${shape || 'absent'})`);

  const truth = p.psql(`SELECT ${counts(a)} || '|' || ${counts(a, ` WHERE organisation_id = '${a.org}'`)} || '|' || ${counts(b)} || '|' || ${counts(b, ` WHERE organisation_id = '${b.org}'`)}`).split('|');
  const positive = (v) => v && v.split(',').length === HWS_RLS_TABLES.length && v.split(',').every((x) => Number(x) > 0);
  check(positive(truth[0]) && positive(truth[2]) && truth[0] === truth[1] && truth[2] === truth[3], `${label}: not vacuous: every table read holds seeded rows, each schema only its own organisation's (A ${truth[0]}, B ${truth[2]})`);

  const ctx = (org, ws, user) => `BEGIN;\nSELECT set_config('rab.organisation_id', '${org}', true), set_config('rab.workspace_id', '${ws}', true), set_config('rab.user_id', '${user}', true);`;
  const out = p
    .psqlOwner(
      [
        `SELECT 'ID|' || current_user || '|' || session_user;`,
        `SELECT 'NONE|' || current_user || '|' || ${counts(a)} || '|' || ${counts(b)};`,
        `${ctx(a.org, a.ws, a.user)}\nSELECT 'A|' || current_user || '|' || ${counts(a)} || '|' || ${counts(b)};\nCOMMIT;`,
        `${ctx(b.org, b.ws, b.user)}\nSELECT 'B|' || current_user || '|' || ${counts(b)} || '|' || ${counts(a)};\nCOMMIT;`,
        `${ctx(a.org, b.ws, a.user)}\nSELECT 'AB|' || current_user || '|' || ${counts(a)} || '|' || ${counts(b)};\nCOMMIT;`,
        `${ctx(b.org, a.ws, b.user)}\nSELECT 'BA|' || current_user || '|' || ${counts(a)} || '|' || ${counts(b)};\nCOMMIT;`,
      ].join('\n'),
    )
    .split('\n');
  const line = (tag) => (out.find((l) => l.startsWith(`${tag}|`)) ?? '').split('|').slice(1);
  const [idUser, idSession] = line('ID');
  const reads = ['NONE', 'A', 'B', 'AB', 'BA'].map(line);
  check(idUser === RUNTIME_LOGIN && idSession === RUNTIME_LOGIN && reads.every((r) => r[0] === RUNTIME_LOGIN), `${label}: every read below runs as the runtime login (current_user = session_user = ${RUNTIME_LOGIN}; not the owner, not the superuser)`);
  const [, noneA, noneB] = line('NONE');
  check(noneA === zeros && noneB === zeros, `${label}: ${RUNTIME_LOGIN} with NO tenant context reads 0 rows from all ${all.length} workspace tables (A ${noneA}, B ${noneB})`);
  // Self-check only (review note 2): a deliberately wrong expectation must make this check FAIL.
  const expectedA = tamperExpected ? truth[0].replace(/^\d+/, (x) => String(Number(x) + 1)) : truth[0];
  const [, ownA, crossA] = line('A');
  check(ownA === expectedA && crossA === zeros, `${label}: in organisation A's context it reads exactly A's rows in A's schema (${expectedA}) and none of B's schema (${crossA})`);
  const [, ownB, crossB] = line('B');
  check(ownB === truth[2] && crossB === zeros, `${label}: in organisation B's context it reads exactly B's rows in B's schema (${truth[2]}) and none of A's schema (${crossB})`);
  const mixed = ['AB', 'BA'].map(line);
  check(mixed.every(([, x, y]) => x === zeros && y === zeros), `${label}: an organisation with the OTHER organisation's workspace bound reads 0 rows in both schemas (A+B's workspace ${mixed[0].slice(1).join(' / ')}; B+A's ${mixed[1].slice(1).join(' / ')})`);
}

const iso = (ns) => new Date(Number(ns / 1_000_000n)).toISOString().replace('Z', `${String(ns % 1_000_000n).padStart(6, '0')}Z`);
const fmtEvents = (evs) => evs.map((e) => `${iso(e.t)} ${e.action.padEnd(24)} ${String(e.service).padEnd(12)} ${e.id} ${e.image ?? ''}`).join('\n');

module.exports = {
  DB_SERVICE,
  MIGRATION_LOCK_KEY_SQL,
  Project,
  SEEDED_TABLES,
  TEST_APP_NAME,
  b64,
  compareFacts,
  dbUrl,
  adminUrlIsolation,
  checkAll,
  derivedOwnerPassword,
  runningApps,
  stopThenStart,
  legacyAppOverlay,
  materialiseReleaseFiles,
  selfTestDerivedOwnerPassword,
  LEGACY_APP_OVERLAY_TEXT,
  rememberSecret,
  urlLogin,
  facts,
  fmtEvents,
  hex,
  iso,
  newSecrets,
  nowS,
  ownerUrl,
  parseEvents,
  redact,
  rlsCheck,
  rlsCheckHws,
  HWS_RLS_TABLES,
  INITIAL_STEP_PROGRAM,
  parseInitialStep,
  seedHws,
  run,
  runAsync,
  secrets,
  sleep,
  waitFor,
  watchEvents,
  writeComposeEnv,
  writeSecrets,
};
