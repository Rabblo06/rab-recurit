// stack.mjs: builds, seeds and runs the disposable stack the k6 harness measures. The same code runs in the manual GitHub
// Actions workflow (service containers on 127.0.0.1) and locally (crewtest-h-* containers from local-up.sh).
//
//   database  the CI test database, built the owner-login way: the committed provider SQL (01-crewflow-owner.sql, psql in
//             the cluster's container as its superuser), then `twenty-mode-check.ts ci-db` (an empty database marked
//             crewflow.disposable_test_database, the migrate child as crewflow_owner, every head-state assertion);
//   seed      live/seed-live-e2e.ts (the e2e fixture: agencies, managers, staff, one random password per run), then
//             system/perf/seed-volume.mjs (the console agency at volume, plus live bookings per write run);
//   apps      two API replicas (A, B) and one consume-only Worker, built dist/, each started with a CLEAN environment (no
//             variable of the caller leaks in) and connected through harness/proxy.mjs (byte counts, fault injection).
// No product code or product SQL changes here. The only SQL the harness itself runs is listed in k6/README.md.
import { spawn, spawnSync } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  writeFileSync,
  unlinkSync,
} from 'node:fs';
import { createHmac, hkdfSync } from 'node:crypto';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import {
  assertDisposableCluster,
  assertDisposableDatabase,
  assertLocalDbUrl,
  assertLocalRedisUrl,
  Refusal,
} from './guard.mjs';

export const REPO = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '../../../../..',
);
const SERVER_DIST = path.join(REPO, 'packages/rab-server/dist/main.js');
const WORKER_DIST = path.join(REPO, 'packages/rab-worker/dist/main.js');
const OWNER_SQL = path.join(
  REPO,
  'packages/rab-docker/postgres-init/owner-login/01-crewflow-owner.sql',
);
const SEED_LIVE = path.join(
  REPO,
  'packages/rab-e2e-testing/live/seed-live-e2e.ts',
);
const SEED_APPROVER = path.join(
  REPO,
  'packages/rab-e2e-testing/cost/k6/harness/seed-approver.ts',
);
const SEED_VOLUME = path.join(
  REPO,
  'packages/rab-e2e-testing/system/perf/seed-volume.mjs',
);
const TS_NODE = path.join(REPO, 'node_modules/ts-node/dist/bin.js');
const MODE_CHECK = path.join(
  REPO,
  'packages/rab-server/src/database/typeorm/scripts/twenty-mode-check.ts',
);

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const redact = (s) =>
  String(s).replace(/(postgres(ql)?|redis):\/\/[^\s"']+/g, '<url>');

/** A minimal environment for a child process: the platform basics, nothing of the caller's (no stray database URL). */
export function cleanEnv(extra) {
  const keep = [
    'PATH',
    'Path',
    'HOME',
    'USERPROFILE',
    'SystemRoot',
    'SYSTEMROOT',
    'windir',
    'TEMP',
    'TMP',
    'TMPDIR',
    'APPDATA',
    'LOCALAPPDATA',
    'ComSpec',
    'PATHEXT',
  ];
  const env = {};
  for (const k of keep)
    if (process.env[k] !== undefined) env[k] = process.env[k];
  return Object.assign(env, extra);
}

function run(label, cmd, args, env, logFile, { timeoutMs = 30 * 60_000 } = {}) {
  const r = spawnSync(cmd, args, {
    cwd: REPO,
    env,
    encoding: 'utf8',
    maxBuffer: 1 << 28,
    timeout: timeoutMs,
  });
  if (logFile)
    writeFileSync(logFile, redact(`${r.stdout || ''}${r.stderr || ''}`));
  if (r.status !== 0) {
    const tail = redact(`${r.stdout || ''}${r.stderr || ''}`)
      .trim()
      .split('\n')
      .slice(-25)
      .join('\n');
    throw new Error(
      `${label} failed (exit ${r.status}${r.error ? `, ${r.error.code}` : ''}):\n${tail}`,
    );
  }
  return r.stdout;
}

export function withDb(url, db) {
  const u = new URL(url);
  u.pathname = `/${db}`;
  return u.toString();
}
export async function withClient(url, fn) {
  const c = new pg.Client({ connectionString: url });
  await c.connect();
  try {
    return await fn(c);
  } finally {
    await c.end();
  }
}

// ------------------------------------------------------------------------------------------------ database
export async function buildDatabase(cfg, log) {
  assertLocalDbUrl('HARNESS_ADMIN_URL', cfg.adminUrl);
  if (!/^[A-Za-z0-9_.-]+$/.test(cfg.pgContainer))
    throw new Refusal('refusing: HARNESS_PG_CONTAINER is not a container name');
  await withClient(cfg.adminUrl, assertDisposableCluster);

  // pg_stat_statements: every report's "SQL statements per request" comes from it (top-level calls: what the API and the
  // Worker sent). A cluster started without it gets it through ALTER SYSTEM and one restart of its own container.
  const spl = await withClient(
    cfg.adminUrl,
    async (c) =>
      (await c.query('show shared_preload_libraries')).rows[0]
        .shared_preload_libraries,
  );
  if (!/pg_stat_statements/.test(spl)) {
    log(
      'pg_stat_statements is not preloaded: ALTER SYSTEM + restart of the disposable cluster container',
    );
    await withClient(cfg.adminUrl, (c) =>
      c.query(
        `ALTER SYSTEM SET shared_preload_libraries = 'pg_stat_statements'`,
      ),
    );
    run('docker restart', 'docker', ['restart', cfg.pgContainer], process.env);
    for (let i = 0; i < 90; i++) {
      try {
        await withClient(cfg.adminUrl, (c) => c.query('select 1'));
        break;
      } catch {
        await sleep(1000);
      }
    }
    await withClient(cfg.adminUrl, assertDisposableCluster);
  }
  await withClient(cfg.adminUrl, async (c) => {
    await c.query('CREATE EXTENSION IF NOT EXISTS pg_stat_statements');
    // track = all, as the cost harness (docker-compose.cost.yml): top-level and nested statements, counted apart.
    if (
      (await c.query('show pg_stat_statements.track')).rows[0][
        'pg_stat_statements.track'
      ] !== 'all'
    ) {
      await c.query(`ALTER SYSTEM SET pg_stat_statements.track = 'all'`);
      await c.query('select pg_reload_conf()');
    }
  });

  // The committed provider-admin SQL, run the way a provider runs it (psql as the cluster superuser, the crewflow_owner
  // password only in a file inside the container, removed afterwards).
  const ownerExists = await withClient(
    cfg.adminUrl,
    async (c) =>
      (await c.query(`select 1 from pg_roles where rolname = 'crewflow_owner'`))
        .rows.length === 1,
  );
  if (!ownerExists) {
    const pw = path.join(cfg.work, 'owner-pw');
    writeFileSync(pw, cfg.ownerPassword, { mode: 0o600 });
    try {
      const env = Object.assign({}, process.env, { MSYS_NO_PATHCONV: '1' });
      run(
        'docker cp',
        'docker',
        ['cp', pw, `${cfg.pgContainer}:/tmp/harness-owner-pw`],
        env,
      );
      run(
        'docker cp',
        'docker',
        ['cp', OWNER_SQL, `${cfg.pgContainer}:/tmp/harness-provider.sql`],
        env,
      );
      const user = decodeURIComponent(new URL(cfg.adminUrl).username);
      if (!/^[A-Za-z0-9_]+$/.test(user))
        throw new Refusal('refusing: unexpected admin login name');
      run(
        'provider SQL (01-crewflow-owner.sql)',
        'docker',
        [
          'exec',
          cfg.pgContainer,
          'sh',
          '-c',
          `chmod 600 /tmp/harness-owner-pw && psql -X -q -U "${user}" -d postgres -v owner_password_file=/tmp/harness-owner-pw -f /tmp/harness-provider.sql; s=$?; rm -f /tmp/harness-owner-pw /tmp/harness-provider.sql; exit $s`,
        ],
        env,
      );
    } finally {
      unlinkSync(pw);
    }
  }

  const dbFile = path.join(cfg.work, 'ci-db.env');
  run(
    'ci-db (owner-login database build)',
    process.execPath,
    [
      TS_NODE,
      '--transpile-only',
      '-P',
      'packages/rab-server/tsconfig.app.json',
      MODE_CHECK,
      'ci-db',
    ],
    cleanEnv({
      NODE_ENV: 'test',
      MIGRATION_SECURITY_ADMIN_URL: cfg.adminUrl,
      CREWFLOW_OWNER_BOOTSTRAP_PASSWORD: cfg.ownerPassword,
      TWENTY_CI_DB_FILE: dbFile,
      NODE_OPTIONS: '--max-old-space-size=1024',
    }),
    path.join(cfg.work, 'logs/ci-db.log'),
  );
  const db = /OWNER_DB=([a-z0-9_]+)/.exec(readFileSync(dbFile, 'utf8'))?.[1];
  if (!db) throw new Error('ci-db wrote no OWNER_DB');
  const adminDb = withDb(cfg.adminUrl, db);
  await withClient(adminDb, (c) => assertDisposableDatabase(c, db));
  const owner = new URL(adminDb);
  owner.username = 'crewflow_owner';
  owner.password = encodeURIComponent(cfg.ownerPassword);
  return { db, adminDbUrl: adminDb, ownerUrl: owner.toString() };
}

// ------------------------------------------------------------------------------------------------ seed
export function seedLive(cfg, dbs) {
  const out = path.join(cfg.work, 'seed');
  mkdirSync(out, { recursive: true });
  run(
    'seed-live-e2e',
    process.execPath,
    [
      TS_NODE,
      '--transpile-only',
      '-P',
      'packages/rab-server/tsconfig.spec.json',
      SEED_LIVE,
    ],
    cleanEnv({
      NODE_ENV: 'test',
      REDIS_URL: redisDb(cfg.redisUrl, 3),
      E2E_LIVE_OUT: out,
      APP_SECRET: cfg.appSecret,
      TEST_DATABASE_URL: dbs.ownerUrl,
      TEST_DATABASE_TWENTY_OWNER_URL: dbs.ownerUrl,
      TEST_DATABASE_ADMIN_URL: dbs.adminDbUrl,
      TEST_DATABASE_URL_UNPOOLED: dbs.adminDbUrl,
      TWENTY_MODE_TESTS: 'true',
      TWENTY_DB_SOURCE: 'bootstrap',
      NODE_OPTIONS: '--max-old-space-size=1024',
    }),
    path.join(cfg.work, 'logs/seed-live.log'),
  );
  const env = {};
  for (const m of readFileSync(path.join(out, 'live.env'), 'utf8').matchAll(
    /^export ([A-Z0-9_]+)='((?:[^']|'\\'')*)'$/gm,
  ))
    env[m[1]] = m[2].replace(/'\\''/g, "'");
  const qaUi = JSON.parse(readFileSync(path.join(out, 'qa-ui.json'), 'utf8'));
  return {
    password: env.E2E_SEED_PASSWORD,
    admin: env.E2E_SEED_EMAIL,
    managerA: env.E2E_MANAGER_A_EMAIL,
    managerC: env.E2E_MANAGER_C_EMAIL,
    uiOwner: qaUi.manager.email,
  };
}

/** The payroll approver (owner decision 5, maker-checker) in the console workspace: harness/seed-approver.ts. */
export function seedApprover(cfg, dbs, ceoEmail) {
  const out = path.join(cfg.work, 'seed', 'approver.json');
  run(
    'seed-approver',
    process.execPath,
    [
      TS_NODE,
      '--transpile-only',
      '-P',
      'packages/rab-server/tsconfig.spec.json',
      SEED_APPROVER,
    ],
    cleanEnv({
      NODE_ENV: 'test',
      REDIS_URL: redisDb(cfg.redisUrl, 3),
      K6_APPROVER_OUT: out,
      E2E_SEED_EMAIL: ceoEmail,
      APP_SECRET: cfg.appSecret,
      TEST_DATABASE_URL: dbs.ownerUrl,
      TEST_DATABASE_TWENTY_OWNER_URL: dbs.ownerUrl,
      TEST_DATABASE_ADMIN_URL: dbs.adminDbUrl,
      TEST_DATABASE_URL_UNPOOLED: dbs.adminDbUrl,
      TWENTY_MODE_TESTS: 'true',
      TWENTY_DB_SOURCE: 'bootstrap',
      NODE_OPTIONS: '--max-old-space-size=1024',
    }),
    path.join(cfg.work, 'logs/seed-approver.log'),
  );
  return JSON.parse(readFileSync(out, 'utf8'));
}

export function seedVolume(cfg, dbs, args, outName) {
  const out = path.join(cfg.work, outName);
  run(
    `seed-volume ${args.join(' ')}`,
    process.execPath,
    [SEED_VOLUME, ...args, '--out', out],
    cleanEnv({ PERF_ADMIN_URL: dbs.adminDbUrl }),
    path.join(cfg.work, `logs/${outName}.log`),
  );
  return JSON.parse(readFileSync(out, 'utf8'));
}

/** The venue's printed QR, signed exactly as AttendanceQrService signs it (HS256, HKDF-derived key). Only the harness signs. */
export function shiftQr(appSecret, shiftId, venueId, ver) {
  const key = Buffer.from(
    Buffer.from(
      hkdfSync(
        'sha256',
        Buffer.from(appSecret, 'utf8'),
        Buffer.alloc(0),
        'rab-qr-token-v1',
        32,
      ),
    ).toString('hex'),
    'utf8',
  );
  const b64u = (b) => Buffer.from(b).toString('base64url');
  const head = b64u(JSON.stringify({ alg: 'HS256', typ: 'JWT' }));
  const body = b64u(
    JSON.stringify({
      shiftId,
      venueId,
      ver,
      iat: Math.floor(Date.now() / 1000),
      iss: 'rab-attendance',
      aud: 'rab-qr',
    }),
  );
  return `${head}.${body}.${createHmac('sha256', key).update(`${head}.${body}`).digest('base64url')}`;
}

// ------------------------------------------------------------------------------------------------ apps
export function redisDb(url, n) {
  const u = new URL(url);
  u.pathname = `/${n}`;
  return u.toString();
}
function viaProxy(url, port) {
  const u = new URL(url);
  u.hostname = '127.0.0.1';
  u.port = String(port);
  return u.toString();
}

// Production's scan / dispatch settings (packages/rab-docker/docker-compose.image.yml, rab-api and rab-worker).
const SCAN_ENV = {
  WORKER_SCHEDULER: 'bullmq',
  WORKER_FAST_PUBLISH_NOTIFY: 'true',
  WORKER_EMAIL_DISPATCH_INTERVAL_SECONDS: '300',
  WORKER_TIMER_TRIGGERS: 'on',
  WORKER_TIMER_TRIGGER_KINDS:
    'offer-expiry,manager-confirmation,no-show,late-clock-in',
  WORKER_OFFER_EXPIRY_INTERVAL_SECONDS: '300',
  WORKER_MANAGER_CONFIRMATION_TIMEOUT_INTERVAL_SECONDS: '120',
  WORKER_LATE_CLOCK_IN_INTERVAL_SECONDS: '300',
  WORKER_SHIFT_STATEMENT_DISPATCH_INTERVAL_SECONDS: '300',
};

export function supportsQueueUrl() {
  const f = path.join(
    REPO,
    'packages/rab-server/dist/engine/core-modules/environment/env.validation.js',
  );
  return existsSync(f) && readFileSync(f, 'utf8').includes('REDIS_QUEUE_URL');
}

export function appEnv(cfg, dbs, ports, extra) {
  assertLocalDbUrl('owner URL', dbs.ownerUrl);
  assertLocalRedisUrl('HARNESS_REDIS_URL', cfg.redisUrl);
  const env = cleanEnv(
    Object.assign(
      {
        NODE_ENV: 'development',
        RAB_RUNTIME_ENV: 'development',
        TZ: 'UTC',
        PG_DATABASE_URL: viaProxy(dbs.ownerUrl, ports.pgProxy),
        REDIS_URL: redisDb(viaProxy(cfg.redisUrl, ports.cacheProxy), 1),
        APP_SECRET: cfg.appSecret,
        APP_URL: cfg.origin,
        ACCOUNTS_URL: cfg.origin,
        CORS_ORIGINS: cfg.origin,
        // Each virtual user presents its own CF-Connecting-IP; the API honours it only from these peers. Rate limits stay on.
        TRUSTED_PROXY_CIDRS: cfg.trustedProxyCidrs,
        // As the cost harness (docker-compose.cost.yml x-app-env): no push, no realtime, no AI; LOGGER e-mail.
        PUSH_PROVIDER: 'FAKE',
        PUSH_ENABLED: 'false',
        REALTIME_ENABLED: 'false',
        AI_ENABLED: 'false',
        APP_VERSION: 'k6-harness',
        EMAIL_DRIVER: 'LOGGER',
        STORAGE_DRIVER: 'LOCAL',
        STORAGE_LOCAL_ROOT: path.join(cfg.work, 'storage'),
        SENTRY_DSN: '',
        NODE_OPTIONS: `--max-old-space-size=${cfg.appHeapMb}`,
      },
      SCAN_ENV,
      extra || {},
    ),
  );
  if (cfg.queueUrlSupported)
    env.REDIS_QUEUE_URL = redisDb(viaProxy(cfg.redisUrl, ports.queueProxy), 1);
  return env;
}

export class Apps {
  constructor(cfg, dbs, ports, log) {
    Object.assign(this, { cfg, dbs, ports, log, procs: {} });
    mkdirSync(path.join(cfg.work, 'logs'), { recursive: true });
    mkdirSync(path.join(cfg.work, 'health'), { recursive: true });
  }
  spawn(name, script, env) {
    const out = openSync(path.join(this.cfg.work, `logs/${name}.log`), 'a');
    // cwd = the work directory, never the repository: no .env file of the checkout is read.
    const p = spawn(process.execPath, [script], {
      cwd: this.cfg.work,
      env,
      stdio: ['ignore', out, out],
    });
    this.procs[name] = p;
    p.on('exit', (code, sig) => this.log(`${name} exited (${code ?? sig})`));
    return p;
  }
  async startApi(name, port, extra) {
    this.spawn(
      name,
      SERVER_DIST,
      appEnv(
        this.cfg,
        this.dbs,
        this.ports,
        Object.assign({ PORT: String(port) }, extra || {}),
      ),
    );
    for (let i = 0; i < 240; i++) {
      if (this.procs[name].exitCode !== null)
        throw new Error(`${name} exited during start; see logs/${name}.log`);
      try {
        const r = await fetch(`http://127.0.0.1:${port}/healthz`, {
          signal: AbortSignal.timeout(2000),
        });
        if (r.ok) return;
      } catch {
        /* not up yet */
      }
      await sleep(1000);
    }
    throw new Error(`${name} did not become healthy`);
  }
  async startWorker() {
    const env = appEnv(this.cfg, this.dbs, this.ports, {
      REDIS_URL: redisDb(viaProxy(this.cfg.redisUrl, this.ports.queueProxy), 1),
      PG_POOL_MAX_CONNECTIONS: '12',
      DISABLE_DB_MIGRATIONS: 'true',
      DISABLE_CRON_JOBS_REGISTRATION: 'true',
      CREWFLOW_WORKER_SCHEMA_WAIT_SECONDS: '0',
      CREWFLOW_INSTANCE_HEALTH_FILE: path.join(
        this.cfg.work,
        'health/heartbeat.json',
      ),
    });
    const log = path.join(this.cfg.work, 'logs/worker.log');
    const before = existsSync(log) ? readFileSync(log, 'utf8').length : 0;
    this.spawn('worker', WORKER_DIST, env);
    for (let i = 0; i < 180; i++) {
      if (this.procs.worker.exitCode !== null)
        throw new Error('worker exited during start; see logs/worker.log');
      if (
        existsSync(log) &&
        readFileSync(log, 'utf8').slice(before).includes('rab-worker ready')
      )
        return;
      await sleep(1000);
    }
    throw new Error('worker did not report ready');
  }
  async stop(name, signal = 'SIGTERM', waitMs = 60_000) {
    const p = this.procs[name];
    if (!p || p.exitCode !== null) return;
    const done = new Promise((r) => p.once('exit', r));
    p.kill(signal);
    await Promise.race([done, sleep(waitMs)]);
    if (p.exitCode === null) {
      p.kill('SIGKILL');
      await done;
    }
  }
  async stopAll() {
    for (const n of Object.keys(this.procs)) await this.stop(n);
  }
}
