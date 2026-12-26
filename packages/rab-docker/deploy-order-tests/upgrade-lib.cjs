'use strict';
/**
 * Deploy-order real-container tests (TEST-ONLY): the shared machinery of run-upgrade-with-data-tests.cjs and
 * run-db-setup-tests.cjs. One disposable Compose project per case, the production file docker-compose.image.yml UNCHANGED
 * (with its bundled `db` service, DB-SETUP) plus the test-only overlay(s) of this folder, deployed with THE documented
 * command `docker compose pull && docker compose up -d`. Secrets are generated per run under <out>/secrets-<project>
 * (outside the repository), reach the containers only through env files, and every captured output is redacted before it
 * is written or printed.
 *
 * DB-SETUP (docker-compose.local-db.yml retired, D3): the database is the production file's own `db` service. Owner decision
 * 2026-11-18 (Twenty's way): rab-api, rab-worker and db-setup all receive PG_DATABASE_URL, the crewflow_owner URL; for the
 * bundled db compose builds it from PG_DATABASE_APP_PASSWORD (writeComposeEnv writes it: by default the run's hand-made
 * crewflow_owner password, secrets.owner). db-setup creates crewflow_owner with that password as the bundled superuser
 * (mode a), or with PG_ADMIN_URL (mode b), sets it when it does not log in, and removes CREATEROLE once the schema is
 * complete. There is no setup volume, no target file and no password file any more: the password that logs in is always
 * the one the test put in compose.env (Project.ownerPasswordNow()). The pass-through scenarios (an existing crewflow_owner,
 * as every R254/R256 deployment has) add OWNER_OVERLAY, which runs the shipped hand-made fallback 01-crewflow-owner.sql at
 * the db's first start with secrets.owner, the same password compose.env then carries. An image older than DB-SETUP has no
 * worker-start.sh: its deploys add PREV_OVERLAY, the previous release's own start-up (it reads the same PG_DATABASE_URL).
 *
 * (run-deploy-order-tests.cjs, the PR #90 T1-T4 driver, keeps its own copy of the same helpers.)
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
    .map((e) => ({ t: BigInt(e.timeNano), action: e.Action, service: e.Actor?.Attributes?.['com.docker.compose.service'], id: String(e.Actor?.ID ?? e.id ?? '').slice(0, 12), image: e.Actor?.Attributes?.image }))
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
    this.secretsDir = path.join(out, `secrets-${name}`);
    this.ownerInit = ownerInit;
    this.extra = extra;
    this.prev = false;
    /**
     * H83: the directory of a PUBLISHED release's own compose file (docker-compose.image.yml) and env templates (env/), or
     * null for this checkout's files. A release deploys with its own files, as an operator does (the published 0.6.0's
     * api-prestart.sh refuses any PG_DATABASE_URL and reads db-setup's target and password files, which this release's
     * files no longer mount). Only the test overlay (redis tmpfs, no published port) and the T4 health window are added.
     */
    this.release = null;
    this.shortHealth = shortHealth;
    /** The crewflow_owner password the test logs in with (psqlOwner), when a case set one explicitly. */
    this.ownerPassword = undefined;
    /** The crewflow_owner password compose.env carries (PG_DATABASE_APP_PASSWORD or the one in PG_DATABASE_URL). */
    this.appPassword = undefined;
    this.refreshFiles();
  }
  refreshFiles() {
    if (this.release) {
      // Absolute paths: the project directory is the release directory (the first file's), not packages/rab-docker.
      this.files = [path.join(this.release, BASE), path.join(RD, OVERLAY), ...(this.shortHealth ? [path.join(RD, SHORT_HEALTH_OVERLAY)] : [])];
      return;
    }
    this.files = [BASE, OVERLAY, ...(this.ownerInit ? [OWNER_OVERLAY] : []), ...this.extra, ...(this.prev ? [PREV_OVERLAY] : []), ...(this.shortHealth ? [SHORT_HEALTH_OVERLAY] : [])];
  }
  /** The T4 overlay: an API health window of about a minute (refusal cases), instead of the production 900 s start period. */
  setShortHealth(on) {
    this.shortHealth = on;
    this.refreshFiles();
  }
  /** H83: deploy with a published release's own compose file (see `release`); null = this checkout's files. */
  setRelease(dir) {
    this.release = dir || null;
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
    return run('docker', ['compose', ...args], { ...opts, env: { ...this.composeEnv(), ...(opts.env ?? {}) } });
  }
  composeAsync(args, env = {}) {
    return runAsync('docker', ['compose', ...args], { env: { ...this.composeEnv(), ...env } });
  }
  /** THE documented deploy, exactly. */
  deploy(timeoutMs = 1_500_000) {
    const t0 = Date.now();
    const r = run('bash', ['-c', 'docker compose pull && docker compose up -d'], { env: this.composeEnv(), timeout: timeoutMs });
    return { ...r, ms: Date.now() - t0 };
  }
  deployAsync() {
    return runAsync('bash', ['-c', 'docker compose pull && docker compose up -d'], { env: this.composeEnv() });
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
   * The crewflow_owner password that logs in NOW (owner decision 2026-11-18: always an environment value, never a file).
   * Tried in order: the one a case set, the one compose.env carries, the hand-made one (01-crewflow-owner.sql). With the db
   * not running: the first of those that is set.
   */
  ownerPasswordNow() {
    const candidates = [...new Set([this.ownerPassword, this.appPassword, secrets.owner].filter(Boolean))];
    if (this.inspect(DB_SERVICE, '{{.State.Running}}') !== 'true') return candidates[0];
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
      .map((e) => ({ t: BigInt(e.timeNano), action: e.Action, service: e.Actor?.Attributes?.['com.docker.compose.service'], id: String(e.Actor?.ID ?? e.id ?? '').slice(0, 12), image: e.Actor?.Attributes?.image }))
      .sort((a, b) => (a.t < b.t ? -1 : a.t > b.t ? 1 : 0));
  }
  down() {
    // This run's own disposable project only: its containers, its networks and its OWN named volumes (the bundled db's
    // data and CA volumes, `<project>_crewflow-db-*`). Never a prune, never another project.
    return this.compose(['down', '--timeout', '60', '--remove-orphans', '--volumes'], { timeout: 300_000 });
  }
}

/** Secrets and the two env files from the SHIPPED templates (env/*.env.example), as run-deploy-order-tests.cjs does. */
function writeSecrets(dir, { expectedDatabase, appSecret = secrets.appSecret, caPath = '/run/crewflow/db-ca/ca.crt', templatesDir = path.join(RD, 'env') } = {}) {
  fs.mkdirSync(dir, { recursive: true });
  // The hand-made crewflow_owner password (01-crewflow-owner.sql reads it at the db's first start; OWNER_OVERLAY only).
  fs.writeFileSync(path.join(dir, 'crewflow-owner-password'), secrets.owner);
  const acl = fs
    .readFileSync(path.join(templatesDir, 'redis-users.acl.example'), 'utf8')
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
    for (const raw of fs.readFileSync(path.join(templatesDir, `${name}.example`), 'utf8').split(/\r?\n/)) {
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
 * compose.env (owner decision 2026-11-18, Twenty's way). The bundled db keeps running in these suites (CREWFLOW_BUNDLED_DB
 * unset), so PG_DATABASE_PASSWORD (its superuser) is always set.
 *   appPassword  PG_DATABASE_APP_PASSWORD (default secrets.owner): compose builds the bundled crewflow_owner URL from it for
 *                db-setup, rab-api and rab-worker (mode a). `null` leaves it out (a case that must fail on its absence).
 *   databaseUrl  a database URL of the case, routed by its login: a crewflow_owner URL is written as PG_DATABASE_URL (it then
 *                wins over the bundled one), any other login as PG_ADMIN_URL (db-setup only: mode b). `null` = neither.
 *   adminUrl     PG_ADMIN_URL explicitly (mode b), beside databaseUrl / appPassword.
 *   extra        more compose.env lines (e.g. CREWFLOW_BUNDLED_DB) for a case.
 */
function writeComposeEnv(project, { repository, digest, pgImage, redisImage, databaseUrl = null, adminUrl = null, appPassword = secrets.owner, extra = {} }) {
  const S = project.secretsDir.replace(/\\/g, '/');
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
  if (appPassword) rememberSecret(appPassword);
  project.appPassword = urlPassword ?? appPassword ?? undefined;
  const lines = {
    CREWFLOW_IMAGE_REPOSITORY: repository,
    CREWFLOW_IMAGE_TAG: digest,
    CREWFLOW_REDIS_IMAGE: redisImage,
    CREWFLOW_POSTGRES_IMAGE: pgImage,
    CREWFLOW_SECRETS_DIR: S,
    PG_DATABASE_PASSWORD: secrets.dbPassword,
    ...(appPassword ? { PG_DATABASE_APP_PASSWORD: appPassword } : {}),
    ...(ownerLogin ? { PG_DATABASE_URL: databaseUrl } : {}),
    ...(admin ? { PG_ADMIN_URL: admin } : {}),
    // BUG-001 (0704301e4): a production rab-api refuses to start without the edge Worker's shared secret, a compose.env value
    // (env/compose.env.example). A fresh random value per run, redacted like every secret; an image older than BUG-001 never
    // reads it. BUG-010: without it no NEW rab-api ever became healthy.
    CREWFLOW_EDGE_PROXY_SECRET: secrets.edgeProxy,
    ...extra,
    CREWFLOW_API_MEM_LIMIT: '1024m',
    CREWFLOW_API_CPUS: '2',
    CREWFLOW_WORKER_MEM_LIMIT: '1536m',
    CREWFLOW_WORKER_CPUS: '2',
    CREWFLOW_REDIS_MAXMEMORY: '128mb',
    CREWFLOW_POSTGRES_MEM_LIMIT: '768m',
    CREWFLOW_POSTGRES_CPUS: '2',
  };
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

// ------------------------------------------------------------------------------------- H83: the HWS cutover backup
/**
 * H83 (owner SQL review §118 / queue H94; TEST-ONLY statements, the disposable db container only): the backup the real
 * 0.7.0 HwsCutover requires (hws-cutover-backup.ts; RELEASE-NOTES-0.7.0.md, runbook MIGRATION-AND-ROLLBACK-PLAN.md §4.7),
 * taken the way the runbook says, with the API and the Worker already stopped by the caller: takenAt by the database
 * clock; `pg_dump --format=custom` as the superuser over the db container's socket; the dump restored into a scratch
 * database and the seeded core tables' counts compared with the source; the scratch database dropped; marker.json written
 * next to the dump (0644, the directory 0755: rab-api reads them as uid 1000 through the read-only
 * CREWFLOW_HWS_CUTOVER_BACKUP_DIR mount). systemIdentifier is what crewflow_owner reads with the cutover's own statement
 * (hws-cutover.ts), null when it may not. Returns { dir, marker, restoreCode, counts: [table, source, restored][] }.
 */
const BACKUP_CHECK_DB = 'crewflow_backup_check';
const BACKUP_DUMP_FILE = 'crewflow.dump';
const qualified = (t) => (t === 'user' ? 'core."user"' : `core.${t}`);
function dockerBinary(p, args, { input } = {}) {
  return spawnSync('docker', ['exec', '-i', '-e', 'PGPASSWORD', '-e', `PGAPPNAME=${TEST_APP_NAME}`, p.container(DB_SERVICE), ...args], {
    cwd: RD,
    env: { ...process.env, MSYS_NO_PATHCONV: '1', PGPASSWORD: secrets.dbPassword },
    input,
    maxBuffer: 1024 * 1024 * 1024,
    timeout: 900_000,
  });
}
function takeCutoverBackup(p, dir, { ownerPassword } = {}) {
  fs.mkdirSync(dir, { recursive: true });
  fs.chmodSync(dir, 0o755);
  const takenAt = p.psql(`SELECT to_char(clock_timestamp() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"')`);
  const dump = dockerBinary(p, ['pg_dump', '-U', 'postgres', '-d', 'crewflow', '--format=custom']);
  const bytes = dump.stdout;
  if (dump.status !== 0 || !bytes || bytes.length < 5 || bytes.subarray(0, 5).toString('latin1') !== 'PGDMP') {
    throw new Error(`pg_dump failed (exit ${dump.status}): ${redact(String(dump.stderr ?? '')).slice(0, 400)}`);
  }
  let restoreCode = -1;
  const counts = [];
  p.psql(`CREATE DATABASE ${BACKUP_CHECK_DB}`, { db: 'postgres' });
  try {
    const r = dockerBinary(p, ['pg_restore', '-U', 'postgres', '-d', BACKUP_CHECK_DB], { input: bytes });
    restoreCode = r.status ?? -1;
    for (const t of SEEDED_TABLES) {
      counts.push([t, p.psql(`SELECT count(*) FROM ${qualified(t)}`), p.psql(`SELECT count(*) FROM ${qualified(t)}`, { db: BACKUP_CHECK_DB })]);
    }
  } finally {
    p.psql(`DROP DATABASE ${BACKUP_CHECK_DB}`, { db: 'postgres' });
  }
  const restoreVerified = restoreCode === 0 && counts.length === SEEDED_TABLES.length && counts.every(([, a, b]) => a === b && /^\d+$/.test(a));
  let systemIdentifier = null;
  try {
    systemIdentifier = p.psqlOwner('SELECT system_identifier::text AS sid FROM pg_catalog.pg_control_system()', ownerPassword ?? p.ownerPasswordNow()) || null;
  } catch {
    systemIdentifier = null;
  }
  fs.writeFileSync(path.join(dir, BACKUP_DUMP_FILE), bytes, { mode: 0o644 });
  fs.chmodSync(path.join(dir, BACKUP_DUMP_FILE), 0o644);
  const marker = {
    kind: 'crewflow-hws-cutover-backup',
    version: 1,
    format: 'pg_dump-custom',
    database: 'crewflow',
    systemIdentifier,
    takenAt,
    dumpFile: BACKUP_DUMP_FILE,
    sha256: crypto.createHash('sha256').update(bytes).digest('hex'),
    sizeBytes: bytes.length,
    restoreVerified,
  };
  fs.writeFileSync(path.join(dir, 'marker.json'), `${JSON.stringify(marker, null, 2)}\n`, { mode: 0o644 });
  fs.chmodSync(path.join(dir, 'marker.json'), 0o644);
  return { dir, marker, restoreCode, counts };
}
/**
 * H83 option (b) of queue H94 (OFF until the owner answers; the caller decides): puts the database back exactly as the
 * backup holds it. `DROP DATABASE crewflow WITH (FORCE)`, then `pg_restore --create` from the postgres database (the
 * database is re-created by the dump itself, with its own properties). The API and the Worker are stopped by the caller.
 */
function restoreCutoverBackup(p, dir) {
  const bytes = fs.readFileSync(path.join(dir, BACKUP_DUMP_FILE));
  p.psql('DROP DATABASE crewflow WITH (FORCE)', { db: 'postgres' });
  const r = dockerBinary(p, ['pg_restore', '-U', 'postgres', '-d', 'postgres', '--create'], { input: bytes });
  return { code: r.status ?? -1, out: redact(String(r.stderr ?? '')).slice(0, 2000) };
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
  restoreCutoverBackup,
  rlsCheck,
  run,
  runAsync,
  secrets,
  sleep,
  takeCutoverBackup,
  waitFor,
  watchEvents,
  writeComposeEnv,
  writeSecrets,
};
