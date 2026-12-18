#!/usr/bin/env node
// run.mjs: the k6 load harness, end to end, on a DISPOSABLE stack only (k6/README.md).
//
//   node packages/rab-e2e-testing/cost/k6/harness/run.mjs --profile smoke|pr|release [--scenarios a,b] [--runs N] [--vus N]
//        [--staff-accounts N] [--idle-seconds N] [--report-only] --out <dir>
//
// Required environment (every URL is checked by guard.mjs before anything connects; anything not local stops the run):
//   HARNESS_ADMIN_URL        superuser of the disposable cluster (postgres://<su>:<pw>@127.0.0.1:<port>/postgres)
//   HARNESS_PG_CONTAINER     that cluster's container (the provider SQL runs in it with psql; pg_stat_statements restart)
//   HARNESS_REDIS_URL        the disposable Redis (redis://127.0.0.1:<port>)
//   CREWFLOW_OWNER_BOOTSTRAP_PASSWORD, APP_SECRET   random per run (the disposable-postgres action / local-up.sh)
// Optional: HARNESS_CONTAINER_PREFIX (the k6 container is <prefix>-k6, default crewflow-k6), HARNESS_WORK (scratch, outside the repository; default <tmp>/crewflow-k6-<time>), K6_NETWORK (host | desktop),
//   K6_MEMORY (container limit, default 128m), HARNESS_TRUSTED_PROXY_CIDRS (extra peer CIDRs for CF-Connecting-IP when k6
//   reaches the API through Docker Desktop), HARNESS_APP_HEAP_MB (API / Worker heap, default 768).
//
// For every scenario and run: database counters before and after (harness/counters.mjs), the k6 summary, and for write /
// fault windows the database invariants (harness/verify-db.mjs). The report (<out>/report.md, report.json) gives SQL
// statements and database bytes per request in every row, the idle statements / bytes per hour, the spread over the
// runs, and the release gate: p95 < 500 ms, p99 < 1 s, errors < 1 %, zero wrong access / lost committed actions /
// duplicate business effects, in EVERY run.
// Exit: 0 gate passed (or --report-only), 1 gate failed, 2 harness error (nothing about the product was measured).
import { spawn, spawnSync } from 'node:child_process';
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  writeFileSync,
  appendFileSync,
} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import pg from 'pg';
import {
  checkEnvironment,
  assertLocalDbUrl,
  assertLocalRedisUrl,
  Refusal,
} from './guard.mjs';
import { startProxy } from './proxy.mjs';
import {
  REPO,
  Apps,
  buildDatabase,
  seedLive,
  seedApprover,
  seedVolume,
  shiftQr,
  supportsQueueUrl,
  withDb,
  cleanEnv,
} from './stack.mjs';
import { snapshot, delta, perRequest, perHour } from './counters.mjs';
import { verify, outboxPending } from './verify-db.mjs';
import { writeReport } from './report.mjs';

const K6_DIR = path.resolve(REPO, 'packages/rab-e2e-testing/cost/k6');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const log = (m) =>
  console.log(`[k6-harness ${new Date().toISOString().slice(11, 19)}] ${m}`);

// ------------------------------------------------------------------------------------------------ profiles
const PROFILES = {
  // Local smoke: everything once, at most 10 users at a time, inside a 200 MB Docker budget (README "Local run").
  smoke: {
    seed: { staff: 300, shifts: 3000 },
    staffAccounts: 8,
    offerStaff: 6,
    revokeStaff: 2,
    runs: 1,
    idleSeconds: 60,
    drainSeconds: 120,
    scenarios: [
      'hold-fresh',
      'hold-aged',
      'rush',
      'writes',
      'isolation',
      'fault-redis-cache',
      'fault-redis-queue',
      'fault-worker-restart',
    ],
    hold: { VUS: 10, RAMP_UP: '15s', DURATION: '2m', RAMP_DOWN: '10s' },
    ageRefreshes: 320,
    rush: { RUSH_FIRST: 6, RUSH_SECOND: 10, RUSH_GAP: 20, RUSH_STAY: 40 },
    writes: { VUS: 2, bookings: 6 },
    isolation: {
      DURATION: '1m',
      BG_VUS: 6,
      SWITCH_VUS: 1,
      CROSS_VUS: 1,
      REVOKE_VUS: 1,
    },
    fault: { VUS: 2, bookings: 8, at: 15, seconds: 15, pause: 5 },
  },
  // The optional PR check: one short read hold, numbers only (never fails a PR except on a harness error).
  pr: {
    seed: { staff: 300, shifts: 3000 },
    staffAccounts: 10,
    offerStaff: 2,
    revokeStaff: 1,
    runs: 1,
    idleSeconds: 60,
    drainSeconds: 0,
    scenarios: ['hold-fresh'],
    hold: { VUS: 20, RAMP_UP: '10s', DURATION: '60s', RAMP_DOWN: '5s' },
    reportOnly: true,
  },
  // The release gate (manual workflow): 900 users fresh and aged, the shift-start rush, writes, isolation, faults, x3.
  release: {
    seed: { staff: 1000, shifts: 10000 },
    staffAccounts: 60,
    offerStaff: 40,
    revokeStaff: 4,
    runs: 3,
    idleSeconds: 600,
    drainSeconds: 660,
    scenarios: [
      'hold-fresh',
      'hold-aged',
      'rush',
      'writes',
      'isolation',
      'fault-redis-cache',
      'fault-redis-queue',
      'fault-worker-restart',
    ],
    hold: { VUS: 900, RAMP_UP: '60s', DURATION: '5m', RAMP_DOWN: '30s' },
    ageRefreshes: 320,
    rush: { RUSH_FIRST: 400, RUSH_SECOND: 600, RUSH_GAP: 60, RUSH_STAY: 120 },
    writes: { VUS: 6, bookings: 30 },
    isolation: {
      DURATION: '3m',
      BG_VUS: 100,
      SWITCH_VUS: 2,
      CROSS_VUS: 2,
      REVOKE_VUS: 2,
    },
    fault: { VUS: 4, bookings: 24, at: 20, seconds: 45, pause: 10 },
  },
};
const GATED = new Set([
  'hold-fresh',
  'hold-aged',
  'rush',
  'writes',
  'isolation',
]);
const EMAIL_SWEEP_SECONDS = 300; // WORKER_EMAIL_DISPATCH_INTERVAL_SECONDS, production's value (stack.mjs SCAN_ENV)

// ------------------------------------------------------------------------------------------------ arguments / config
function args() {
  const a = process.argv.slice(2);
  const get = (k) => {
    const i = a.indexOf(`--${k}`);
    return i >= 0 ? a[i + 1] : undefined;
  };
  const profile = get('profile') || 'smoke';
  if (!PROFILES[profile]) throw new Refusal(`unknown --profile ${profile}`);
  const p = JSON.parse(JSON.stringify(PROFILES[profile]));
  if (get('scenarios')) p.scenarios = get('scenarios').split(',');
  for (const s of p.scenarios)
    if (
      !/^(hold-fresh|hold-aged|rush|writes|isolation|staircase|fault-redis-cache|fault-redis-queue|fault-worker-restart)$/.test(
        s,
      )
    )
      throw new Refusal(`unknown scenario ${s}`);
  if (get('runs')) p.runs = Number(get('runs'));
  if (get('vus')) p.hold.VUS = Number(get('vus'));
  if (get('staff-accounts')) p.staffAccounts = Number(get('staff-accounts'));
  if (get('idle-seconds')) p.idleSeconds = Number(get('idle-seconds'));
  if (a.includes('--report-only')) p.reportOnly = true;
  const out = get('out');
  if (!out) throw new Refusal('--out <dir> is required');
  return { profile, p, out: path.resolve(out) };
}

function config(out) {
  checkEnvironment();
  const need = (k) => {
    if (!process.env[k]) throw new Refusal(`refusing: ${k} is required`);
    return process.env[k];
  };
  const adminUrl = need('HARNESS_ADMIN_URL');
  const redisUrl = need('HARNESS_REDIS_URL');
  assertLocalDbUrl('HARNESS_ADMIN_URL', adminUrl);
  assertLocalRedisUrl('HARNESS_REDIS_URL', redisUrl);
  const ownerPassword = need('CREWFLOW_OWNER_BOOTSTRAP_PASSWORD');
  const appSecret = need('APP_SECRET');
  const work = path.resolve(
    process.env.HARNESS_WORK ||
      path.join(os.tmpdir(), `crewflow-k6-${Date.now()}`),
  );
  // The scratch directory holds the per-run password, session tokens and logs with e-mail bodies: never inside a checkout.
  const inside = (p, root) =>
    !path.relative(root, p).startsWith('..') &&
    !path.isAbsolute(path.relative(root, p));
  for (const root of [
    REPO,
    process.env.COST_MAIN_CHECKOUT || 'C:/Rab-recruit',
  ]) {
    if (inside(work, path.resolve(root)))
      throw new Refusal(
        'refusing: HARNESS_WORK must be outside every checkout',
      );
  }
  if (
    inside(
      out,
      path.resolve(process.env.COST_MAIN_CHECKOUT || 'C:/Rab-recruit'),
    )
  )
    throw new Refusal('refusing: --out must be outside the main checkout');
  const network =
    process.env.K6_NETWORK ||
    (process.platform === 'linux' ? 'host' : 'desktop');
  const apiHost = network === 'host' ? '127.0.0.1' : 'host.docker.internal';
  const trusted = [
    '127.0.0.1/32',
    ...(process.env.HARNESS_TRUSTED_PROXY_CIDRS || '')
      .split(',')
      .filter(Boolean),
  ];
  for (const c of trusted)
    if (
      !/^(127\.|10\.|172\.(1[6-9]|2\d|3[01])\.|192\.168\.)[\d.]+\/\d{1,2}$/.test(
        c,
      )
    )
      throw new Refusal(
        'refusing: HARNESS_TRUSTED_PROXY_CIDRS must be private ranges',
      );
  return {
    adminUrl,
    redisUrl,
    ownerPassword,
    appSecret,
    work,
    network,
    apiHost,
    pgContainer: need('HARNESS_PG_CONTAINER'),
    origin: 'http://127.0.0.1:5173',
    trustedProxyCidrs: trusted.join(','),
    appHeapMb: Number(process.env.HARNESS_APP_HEAP_MB || 768),
    k6Memory: process.env.K6_MEMORY || '128m',
    containerPrefix: /^[a-z0-9][a-z0-9-]*$/.test(
      process.env.HARNESS_CONTAINER_PREFIX || '',
    )
      ? process.env.HARNESS_CONTAINER_PREFIX
      : 'crewflow-k6',
    k6Image: k6Image(),
    queueUrlSupported: supportsQueueUrl(),
  };
}

/** The pinned k6 image from .github/ci-images/k6/image.yaml (a tag AND a digest; Dependabot renews it). */
function k6Image() {
  const f = path.join(REPO, '.github/ci-images/k6/image.yaml');
  const m =
    /^image:\s*(grafana\/k6:[A-Za-z0-9._-]+@sha256:[0-9a-f]{64})\s*$/m.exec(
      readFileSync(f, 'utf8'),
    );
  if (!m)
    throw new Refusal(
      'refusing: .github/ci-images/k6/image.yaml must pin grafana/k6:<tag>@sha256:<digest>',
    );
  return m[1];
}

// ------------------------------------------------------------------------------------------------ k6
const PORTS = {
  apiA: 3490,
  apiB: 3491,
  pgProxy: 25490,
  cacheProxy: 26490,
  queueProxy: 26491,
};

function k6(cfg, script, label, env, { onStart } = {}) {
  const base = (port) => `http://${cfg.apiHost}:${port}/rest/v1`;
  const allEnv = Object.assign(
    {
      BASE_URL: base(PORTS.apiA),
      BASE_URL_B: base(PORTS.apiB),
      ACCOUNTS_FILE: '/work/accounts.json',
      RESULTS_DIR: '/work/out',
      LABEL: label,
      K6_NO_USAGE_REPORT: 'true',
    },
    env,
  );
  const a = [
    'run',
    '--rm',
    '--name',
    `${cfg.containerPrefix}-k6`,
    '--memory',
    cfg.k6Memory,
    '-v',
    `${K6_DIR}:/scripts:ro`,
    '-v',
    `${cfg.work}:/work`,
    '-w',
    '/scripts',
  ];
  if (cfg.network === 'host') a.push('--network', 'host');
  if (typeof process.getuid === 'function')
    a.push('--user', `${process.getuid()}:${process.getgid()}`);
  // Values only: every one is a URL of the harness API, a path inside the container or a number. No secret goes here.
  for (const [k, v] of Object.entries(allEnv)) a.push('-e', `${k}=${v}`);
  a.push(
    cfg.k6Image,
    'run',
    '--no-usage-report',
    '--quiet',
    '--no-color',
    script,
  );
  return new Promise((resolve) => {
    const logFile = path.join(cfg.work, `logs/k6-${label}.log`);
    const p = spawn('docker', a, { stdio: ['ignore', 'pipe', 'pipe'] });
    let tail = '';
    const keep = (b) => {
      appendFileSync(logFile, b);
      tail = (tail + b.toString()).slice(-6000);
    };
    p.stdout.on('data', keep);
    p.stderr.on('data', keep);
    if (onStart) onStart();
    p.on('exit', (code) => {
      const f = path.join(cfg.work, 'out', `${label}.json`);
      const summary = existsSync(f)
        ? JSON.parse(readFileSync(f, 'utf8'))
        : null;
      // 0 = every threshold passed, 99 = a threshold failed (a measurement, not a harness error). Anything else is.
      resolve({
        code,
        summary,
        tail,
        harnessError: !summary || (code !== 0 && code !== 99),
      });
    });
  });
}

// ------------------------------------------------------------------------------------------------ main
async function main() {
  const { profile, p, out } = args();
  const cfg = config(out);
  mkdirSync(path.join(cfg.work, 'logs'), { recursive: true });
  mkdirSync(path.join(cfg.work, 'out'), { recursive: true });
  mkdirSync(out, { recursive: true });
  log(
    `profile ${profile}: ${p.scenarios.join(', ')} x ${p.runs}; work ${cfg.work}`,
  );

  const admin = new URL(cfg.adminUrl);
  const redis = new URL(cfg.redisUrl);
  const proxy = startProxy([
    {
      name: 'pg',
      listenPort: PORTS.pgProxy,
      host: admin.hostname,
      port: Number(admin.port || 5432),
    },
    {
      name: 'redisCache',
      listenPort: PORTS.cacheProxy,
      host: redis.hostname,
      port: Number(redis.port || 6379),
    },
    {
      name: 'redisQueue',
      listenPort: PORTS.queueProxy,
      host: redis.hostname,
      port: Number(redis.port || 6379),
    },
  ]);
  await proxy.ready();

  const results = {
    profile,
    started_at: new Date().toISOString(),
    commit: process.env.GITHUB_SHA || gitHead(),
    queue_url_supported: cfg.queueUrlSupported,
    runs: [],
    idle: null,
    notes: [],
  };
  let apps = null;
  let adminClient = null;
  let exitCode = 2;
  try {
    // ---- database + seed
    log('building the database (provider SQL + ci-db)');
    const dbs = await buildDatabase(cfg, log);
    log(`database ${dbs.db}; seeding the e2e fixture`);
    const ids = seedLive(cfg, dbs);
    log(
      'seeding the payroll approver (second Internal Manager of the console workspace)',
    );
    const approver = seedApprover(cfg, dbs, ids.admin);
    log(`seeding volume: ${p.seed.staff} staff, ${p.seed.shifts} shifts`);
    const vol = seedVolume(
      cfg,
      dbs,
      [
        '--staff',
        String(p.seed.staff),
        '--shifts',
        String(p.seed.shifts),
        '--live-bookings',
        '0',
        '--pending-offers',
        '0',
      ],
      'volume.json',
    );
    adminClient = new pg.Client({ connectionString: cfg.adminUrl });
    await adminClient.connect();
    const appDb = new pg.Client({ connectionString: dbs.adminDbUrl });
    await appDb.connect();

    // ---- accounts and ids (read-only lookups; README "Harness SQL")
    const S = vol.schema;
    if (!/^[a-z_][a-z0-9_]*$/.test(S))
      throw new Error('unexpected workspace schema');
    const staffN = p.seed.staff;
    const loginFrom = Math.floor(staffN * 0.8) + 1;
    const journeyStaff = Array.from(
      { length: Math.min(p.staffAccounts, staffN - loginFrom + 1) },
      (_, i) => `perf${loginFrom + i}@perf-lanef.test`,
    );
    const offerFrom = Math.floor(staffN * 0.6) + 1;
    const offerEmails = Array.from(
      { length: p.offerStaff },
      (_, i) => `perf${offerFrom + i}@perf-lanef.test`,
    );
    const revokeEmails = Array.from(
      { length: p.revokeStaff },
      (_, i) => `perf${offerFrom + p.offerStaff + i}@perf-lanef.test`,
    );
    const profiles = (
      await appDb.query(
        `select lower(u.email) as email, p.id from "${S}".staff_profile p join core."user" u on u.id = p.user_id where lower(u.email) = any($1::text[])`,
        [offerEmails],
      )
    ).rows;
    if (profiles.length !== offerEmails.length)
      throw new Error(
        `offer staff missing from the seed (${profiles.length}/${offerEmails.length})`,
      );
    const venueIds = (
      await appDb.query(
        `select id from "${S}".venue where workspace_id = $1 order by name`,
        [vol.workspace],
      )
    ).rows.map((r) => r.id);
    const jobRoleId = (
      await appDb.query(
        `select id from "${S}".job_role where workspace_id = $1 and name = 'Bartender'`,
        [vol.workspace],
      )
    ).rows[0]?.id;
    const a1Shifts = (
      await appDb.query(
        `select id from "${S}".shift where workspace_id = $1 and starts_at > now() + interval '2 days' order by starts_at limit 20`,
        [vol.workspace],
      )
    ).rows.map((r) => r.id);
    const a1Staff = (
      await appDb.query(
        `select id from "${S}".staff_profile where workspace_id = $1 order by created_at limit 20`,
        [vol.workspace],
      )
    ).rows.map((r) => r.id);
    const W = (file, obj) =>
      writeFileSync(path.join(cfg.work, file), JSON.stringify(obj), {
        mode: 0o600,
      });
    W('accounts.json', {
      password: ids.password,
      origin: cfg.origin,
      staff: journeyStaff,
      managers: [ids.admin, ids.managerA, ids.managerC, ids.uiOwner],
    });
    W('isolation.json', {
      a1: {
        managerEmail: ids.admin,
        venueIds,
        shiftIds: a1Shifts,
        staffProfileIds: a1Staff,
      },
      a2: { managerEmail: ids.uiOwner },
      revokeStaff: revokeEmails,
      revokeManagerEmail: ids.managerC,
    });

    // ---- apps
    apps = new Apps(cfg, dbs, PORTS, log);
    log(
      `starting API A, API B and the Worker (REDIS_QUEUE_URL ${cfg.queueUrlSupported ? 'supported: queue traffic on its own link' : 'not supported by this build: the API reaches BullMQ through its one REDIS_URL'})`,
    );
    await apps.startApi('api-a', PORTS.apiA);
    // Production runs ONE rab-api that registers the BullMQ schedulers; the second replica only serves requests.
    await apps.startApi('api-b', PORTS.apiB, {
      DISABLE_CRON_JOBS_REGISTRATION: 'true',
    });
    await apps.startWorker();

    // ---- idle window (nothing connected; API and Worker running): statements and bytes per hour
    if (p.idleSeconds > 0) {
      log(`idle window ${p.idleSeconds} s`);
      await sleep(15_000);
      const a = await snapshot(adminClient, dbs.db, proxy);
      await sleep(p.idleSeconds * 1000);
      const b = await snapshot(adminClient, dbs.db, proxy);
      const d = await delta(adminClient, a, b);
      results.idle = Object.assign({ raw: d }, perHour(d));
    }

    // ---- scenarios
    const writesFile = async (label, bookings) => {
      const live = seedVolume(
        cfg,
        dbs,
        [
          '--batch',
          'live',
          '--staff',
          String(staffN),
          '--live-bookings',
          String(bookings),
          '--pending-offers',
          '0',
          '--live-start',
          new Date(Date.now() + 5 * 60_000).toISOString(),
          '--live-minutes',
          '2',
        ],
        `live-${label}.json`,
      );
      W(`writes-${label}.json`, {
        managerEmail: ids.admin,
        payrollApprover: approver,
        venueIds,
        jobRoleId,
        offerStaff: profiles.map((x) => ({
          email: x.email,
          staffProfileId: x.id,
        })),
        bookings: live.liveBookings.map((b) => ({
          email: b.email,
          shiftId: b.shiftId,
          venueId: b.venueId,
          qrToken: shiftQr(cfg.appSecret, b.shiftId, b.venueId, b.qrVersion),
        })),
      });
      return `/work/writes-${label}.json`;
    };

    for (let run = 1; run <= p.runs; run++) {
      for (const sc of p.scenarios) {
        const label = `${sc}-run${run}`;
        log(`scenario ${label}`);
        const rec = { scenario: sc, run, label, gated: GATED.has(sc) };
        let script,
          env = {};
        let fault = null;
        if (sc === 'hold-fresh' || sc === 'hold-aged') {
          script = 'hold.js';
          env = Object.assign({}, p.hold);
          if (sc === 'hold-aged') {
            log(
              `ageing ${journeyStaff.length + 4} sessions by ${p.ageRefreshes} refreshes each`,
            );
            await ageSessions(cfg, p.ageRefreshes, `tokens-${label}.json`);
            env.TOKENS_FILE = `/work/tokens-${label}.json`;
          }
        } else if (sc === 'staircase') {
          script = 'staircase.js';
        } else if (sc === 'rush') {
          script = 'rush.js';
          env = Object.assign({}, p.rush);
        } else if (sc === 'writes') {
          script = 'writes.js';
          env = {
            VUS: p.writes.VUS,
            WRITES_FILE: await writesFile(label, p.writes.bookings),
          };
        } else if (sc === 'isolation') {
          script = 'isolation.js';
          env = Object.assign(
            { ISOLATION_FILE: '/work/isolation.json' },
            p.isolation,
          );
        } else {
          script = 'writes.js';
          env = {
            VUS: p.fault.VUS,
            ITER_PAUSE: p.fault.pause,
            WRITES_FILE: await writesFile(label, p.fault.bookings),
          };
          fault = sc.replace('fault-', '');
        }
        const since = (
          await appDb.query('select now() as t')
        ).rows[0].t.toISOString();
        const before = await snapshot(adminClient, dbs.db, proxy);
        let timers = [];
        const faultLog = [];
        const res = await k6(cfg, script, label, env, {
          onStart: () => {
            if (!fault) return;
            timers.push(
              setTimeout(() => inject(fault, true), p.fault.at * 1000),
            );
            timers.push(
              setTimeout(
                () => inject(fault, false),
                (p.fault.at + p.fault.seconds) * 1000,
              ),
            );
          },
        });
        async function inject(kind, on) {
          faultLog.push({ at: new Date().toISOString(), kind, on });
          log(`fault ${kind} ${on ? 'ON' : 'OFF'}`);
          if (kind === 'redis-cache')
            on ? proxy.cut('redisCache') : proxy.restore('redisCache');
          else if (kind === 'redis-queue')
            on ? proxy.cut('redisQueue') : proxy.restore('redisQueue');
          else if (kind === 'worker-restart') {
            if (on) await apps.stop('worker', 'SIGTERM');
            else await apps.startWorker();
          }
        }
        for (const t of timers) clearTimeout(t);
        if (fault) {
          // A run shorter than the fault window still ends with the fault removed.
          if (!faultLog.some((x) => !x.on)) await inject(fault, false);
        }
        const after = await snapshot(adminClient, dbs.db, proxy);
        const d = await delta(adminClient, before, after);
        rec.k6_exit = res.code;
        rec.k6 = res.summary ? res.summary.result : null;
        rec.meta = res.summary ? res.summary.meta : null;
        rec.db = Object.assign(
          { raw: d },
          perRequest(d, rec.k6 ? rec.k6.requests : 0),
        );
        rec.faults = faultLog;
        if (res.harnessError) {
          rec.harness_error = `k6 exited ${res.code}: ${res.tail
            .split('\n')
            .filter((l) => /error|refus|ERRO/i.test(l))
            .slice(-5)
            .join(' | ')
            .slice(0, 800)}`;
          log(`HARNESS ERROR in ${label}: ${rec.harness_error}`);
        }
        if (script === 'writes.js') {
          // Drain: e-mails the window created reach a terminal state (the Worker's sweep runs every 300 s).
          const until = Date.now() + p.drainSeconds * 1000;
          while (Date.now() < until && (await outboxPending(appDb, since)) > 0)
            await sleep(5000);
          rec.verify = await verify(appDb, S, since, [
            path.join(cfg.work, 'logs/worker.log'),
          ]);
          rec.verify.drain_seconds = p.drainSeconds;
          rec.verify.drain_conclusive =
            p.drainSeconds >= EMAIL_SWEEP_SECONDS + 60;
        }
        results.runs.push(rec);
        writeFileSync(
          path.join(out, 'results.json'),
          JSON.stringify(results, null, 2),
        );
        if (apps.procs.worker && apps.procs.worker.exitCode !== null && !fault)
          throw new Error(
            'the Worker exited during a scenario; see logs/worker.log',
          );
      }
    }
    exitCode = 0;
  } catch (e) {
    results.harness_error =
      e instanceof Refusal
        ? e.message
        : String(e.stack || e).replace(
            /(postgres(ql)?|redis):\/\/[^\s"']+/g,
            '<url>',
          );
    log(`HARNESS ERROR: ${results.harness_error}`);
  } finally {
    if (apps) await apps.stopAll();
    if (adminClient) await adminClient.end().catch(() => {});
    await proxy.close();
  }
  results.finished_at = new Date().toISOString();
  const verdict = writeReport(out, results, p);
  // The k6 summaries (numbers only) go with the report; logs, accounts, tokens and seed files stay in the work directory.
  mkdirSync(path.join(out, 'k6'), { recursive: true });
  for (const r of results.runs) {
    for (const ext of ['json', 'txt']) {
      const f = path.join(cfg.work, 'out', `${r.label}.${ext}`);
      if (existsSync(f))
        copyFileSync(f, path.join(out, 'k6', `${r.label}.${ext}`));
    }
  }
  if (process.env.GITHUB_STEP_SUMMARY)
    appendFileSync(
      process.env.GITHUB_STEP_SUMMARY,
      readFileSync(path.join(out, 'report.md'), 'utf8'),
    );
  if (exitCode === 2 || verdict.harnessError) process.exit(2);
  if (p.reportOnly) process.exit(0);
  process.exit(verdict.pass ? 0 : 1);
}

function ageSessions(cfg, n, file) {
  return new Promise((resolve, reject) => {
    const env = cleanEnv({
      BASE_URL: `http://127.0.0.1:${PORTS.apiA}/rest/v1`,
      ACCOUNTS_FILE: path.join(cfg.work, 'accounts.json'),
    });
    const p = spawn(
      process.execPath,
      [
        path.join(K6_DIR, 'age-sessions.mjs'),
        String(n),
        path.join(cfg.work, file),
      ],
      { env, stdio: ['ignore', 'pipe', 'pipe'] },
    );
    let o = '';
    p.stdout.on('data', (b) => (o += b));
    p.stderr.on('data', (b) => (o += b));
    p.on('exit', (code) =>
      code === 0
        ? (log(o.trim()), resolve())
        : reject(new Error(`age-sessions failed: ${o.trim().slice(-400)}`)),
    );
  });
}

function gitHead() {
  const r = spawnSync('git', ['rev-parse', 'HEAD'], {
    cwd: REPO,
    encoding: 'utf8',
  });
  return r.status === 0 ? r.stdout.trim() : null;
}

main().catch((e) => {
  console.error(e instanceof Refusal ? e.message : e);
  process.exit(2);
});
