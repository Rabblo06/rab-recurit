// Phase D-2 (owner order 2027-01-01 03:05; Q34 manual CI job, Q36 2 s publish interval): the realtime experiment on a
// DISPOSABLE stack (loopback only). It starts the built API twice (two instances) behind rt-proxy.mjs (the edge
// stand-in), the built Worker, and N simulated stream clients that follow the web, Android (Flutter) and iPhone
// reconnect policies exactly as their source states them (client-policies.mjs reads the numbers from that source). Then,
// for each WORKER_REALTIME_OUTBOX_PUBLISH_INTERVAL_SECONDS value in RT_INTERVALS:
//   baseline  no stream open: database transactions/s and Redis commands/s of the stack at rest (the sweep's own cost);
//   connect   every client opens its stream at once (the cold-start burst);
//   idle      streams open, nothing published: the heartbeat/keepalive cost per stream;
//   wake      real writes through the API (PUT /navigation-layout: an outbox row + the after-commit wake, the production
//             path) at RT_EVENT_RATE/s for staff and RT_ADMIN_EVENT_RATE/s for the console user: delivery delay;
//   sweep     outbox rows written straight into core.realtime_event (no wake: what a lost wake leaves to the sweep), at
//             the same rate: delivery delay when only the interval delivers.
// Then, once, with the first interval, the reconnect storms in RT_STORMS:
//   full-outage  SIGTERM to both instances together, restart both (production on DigitalOcean runs ONE API instance,
//                so a deploy there is this case); rolling  one instance after the other; redis-blip  restart Redis.
//
// Fidelity (the D-2 report repeats it): these are Node clients with the real clients' TIMING policies, on one CI runner
// together with the stack. Not simulated: devices, radios, OS suspension (iOS background, Android Doze), network
// handover, TLS, Cloudflare, production-sized hardware, hidden-tab release and app backgrounding.
//
// Refusals: a non-loopback database, API or proxy address; a database without crewflow.disposable_test_database=true.
//
//   node realtime-experiment.mjs <out.json>     (environment: see ENV below; the workflow sets them)
import { execFileSync, spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { closeSync, openSync, readFileSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import { createRequire } from 'node:module';
import net from 'node:net';
import path from 'node:path';
import { monitorEventLoopDelay } from 'node:perf_hooks';
import pg from 'pg';

import { loadPolicies, ReconnectState } from './client-policies.mjs';

// ------------------------------------------------------------------------------------------------ ENV
const [outFile] = process.argv.slice(2);
if (!outFile) throw new Error('usage: realtime-experiment.mjs <out.json>');
const env = process.env;
const num = (k, d) => (env[k] === undefined || env[k] === '' ? d : Number(env[k]));
const WORK = env.RT_WORK ?? '';
const ROOT = env.RT_ROOT ?? process.cwd();
const INTERVALS = (env.RT_INTERVALS ?? '2').split(',').map((s) => Number(s.trim())).filter((n) => Number.isInteger(n) && n >= 1 && n <= 3600);
const CLIENTS = { web: num('RT_CLIENTS_WEB', 18), android: num('RT_CLIENTS_ANDROID', 200), iphone: num('RT_CLIENTS_IPHONE', 200) };
const WEB_SESSIONS = num('RT_WEB_SESSIONS', 4);
const EVENT_RATE = num('RT_EVENT_RATE', 4);
const ADMIN_EVENT_RATE = num('RT_ADMIN_EVENT_RATE', 0.15);
const BASELINE_S = num('RT_BASELINE_SECONDS', 30);
const IDLE_S = num('RT_IDLE_SECONDS', 60);
const WAKE_S = num('RT_WAKE_SECONDS', 120);
const SWEEP_S = num('RT_SWEEP_SECONDS', 60);
const SETTLE_S = num('RT_SETTLE_SECONDS', 70);
const STORM_WINDOW_S = num('RT_STORM_WINDOW_SECONDS', 150);
const TOKEN_EXPIRY_MAX_S = num('RT_TOKEN_EXPIRY_MAX_SECONDS', 1200);
const STORMS = (env.RT_STORMS ?? 'full-outage,rolling,redis-blip').split(',').map((s) => s.trim()).filter((s) => s && s !== 'none');
const PASSWORD = env.RT_PASSWORD ?? '';
const ADMIN_EMAIL = env.RT_ADMIN_EMAIL ?? 'admin@acme.test';
const STAFF_EMAIL = (n) => `perf${n}@perf-lanef.test`;
const ORIGIN = env.RT_ORIGIN ?? 'http://127.0.0.1:5173';
const ADMIN_DB_URL = env.RT_ADMIN_DB_URL ?? '';
const APP_DB_URL = env.RT_APP_DB_URL ?? '';
const VOLUME = JSON.parse(readFileSync(env.RT_VOLUME ?? '', 'utf8'));
const PROXY_PORT = num('RT_PROXY_PORT', 3490);
const API_PORTS = [num('RT_API_A_PORT', 3491), num('RT_API_B_PORT', 3492)];
const REDIS_PORT = num('RT_REDIS_PORT', 6379);
const API_MAIN = path.join(ROOT, 'packages/rab-server/dist/main.js');
const WORKER_MAIN = path.join(ROOT, 'packages/rab-worker/dist/main.js');
const PROXY_MAIN = path.join(ROOT, 'packages/rab-e2e-testing/system/perf/realtime/rt-proxy.mjs');
const NODE_HEAP = num('RT_NODE_HEAP_MB', 1024);
if (!WORK || !PASSWORD || !ADMIN_DB_URL || !APP_DB_URL || !env.RT_APP_SECRET) throw new Error('RT_WORK, RT_PASSWORD, RT_ADMIN_DB_URL, RT_APP_DB_URL and RT_APP_SECRET are required');
if (INTERVALS.length === 0) throw new Error('RT_INTERVALS holds no interval between 1 and 3600 s');
if (CLIENTS.web > 18) throw new Error('RT_CLIENTS_WEB: at most 18 (the web streams are tabs of one console user; the per-user cap is at most 20)');
for (const u of [ADMIN_DB_URL, APP_DB_URL]) {
  const x = new URL(u);
  // pg honours ?host= / ?hostaddr= over the URL's host, so those are refused too.
  if (!['127.0.0.1', 'localhost'].includes(x.hostname) || x.searchParams.has('host') || x.searchParams.has('hostaddr')) {
    throw new Error('refusing: a database URL is not a loopback address');
  }
}
{
  // The API and Worker must run on the database whose catalog marker is checked below (the admin one).
  const a = new URL(ADMIN_DB_URL);
  const b = new URL(APP_DB_URL);
  if (a.hostname !== b.hostname || (a.port || '5432') !== (b.port || '5432') || a.pathname !== b.pathname) {
    throw new Error('refusing: RT_APP_DB_URL is not the same database as RT_ADMIN_DB_URL');
  }
}
for (const s of STORMS) if (!['full-outage', 'rolling', 'redis-blip'].includes(s)) throw new Error(`unknown storm ${s}`);

const POLICIES = loadPolicies(ROOT);
const PLATFORMS = ['web', 'android', 'iphone'];
const TOTAL_CLIENTS = PLATFORMS.reduce((a, p) => a + CLIENTS[p], 0);

// ------------------------------------------------------------------------------------------------ helpers
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const T_ORIGIN = Date.now();
const rel = (t = Date.now()) => (t - T_ORIGIN) / 1000;
const log = (...a) => console.log(`[rt ${rel().toFixed(1)}s]`, ...a);
function quantiles(values) {
  if (values.length === 0) return { n: 0 };
  const v = [...values].sort((a, b) => a - b);
  const q = (p) => v[Math.min(v.length - 1, Math.max(0, Math.ceil((p / 100) * v.length) - 1))];
  return { n: v.length, p50: Math.round(q(50)), p95: Math.round(q(95)), p99: Math.round(q(99)), max: Math.round(v[v.length - 1]), mean: Math.round(v.reduce((a, b) => a + b, 0) / v.length) };
}
let ipSeq = 1;
const nextIp = () => {
  const n = ipSeq++;
  return `10.${90 + ((n >> 16) & 15)}.${(n >> 8) & 255}.${n & 255}`;
};
const apiAgent = new http.Agent({ keepAlive: true, maxSockets: 256 });
function request(method, p, { headers = {}, body, port = PROXY_PORT, timeout = 30_000 } = {}) {
  const payload = body === undefined ? undefined : JSON.stringify(body);
  const h = { Accept: 'application/json', ...headers };
  if (payload) h['Content-Type'] = 'application/json';
  return new Promise((resolve) => {
    const r = http.request({ host: '127.0.0.1', port, method, path: p, headers: h, agent: apiAgent, timeout }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        let json;
        try {
          json = text ? JSON.parse(text) : undefined;
        } catch {
          json = undefined;
        }
        resolve({ status: res.statusCode, headers: res.headers, json, text });
      });
    });
    r.on('timeout', () => r.destroy(new Error('timeout')));
    r.on('error', (e) => resolve({ status: -1, text: String(e) }));
    if (payload) r.write(payload);
    r.end();
  });
}
const cookieJar = (res, prev = '') => {
  const jar = Object.fromEntries(prev.split('; ').filter(Boolean).map((c) => [c.slice(0, c.indexOf('=')), c.slice(c.indexOf('=') + 1)]));
  for (const c of [].concat(res.headers?.['set-cookie'] ?? [])) {
    const kv = c.split(';')[0];
    jar[kv.slice(0, kv.indexOf('='))] = kv.slice(kv.indexOf('=') + 1);
  }
  return Object.entries(jar).map(([k, v]) => `${k}=${v}`).join('; ');
};
function jwtExpMs(token) {
  try {
    const payload = JSON.parse(Buffer.from(String(token).split('.')[1], 'base64url').toString('utf8'));
    return typeof payload.exp === 'number' ? payload.exp * 1000 : NaN;
  } catch {
    return NaN;
  }
}

// ------------------------------------------------------------------------------------------------ processes
const procs = {};
function childEnv(extra) {
  const e = { ...env };
  for (const k of Object.keys(e)) if (k.startsWith('RT_')) delete e[k];
  for (const k of ['DATABASE_URL', 'DATABASE_DIRECT_URL', 'DATABASE_URL_UNPOOLED', 'TEST_DATABASE_ADMIN_URL', 'TEST_DATABASE_URL_UNPOOLED', 'TEST_DATABASE_URL', 'MIGRATION_SECURITY_ADMIN_URL', 'DB_TARGET', 'TEST_DATABASE_TWENTY_OWNER_URL', 'TEST_DATABASE_SEPARATED_APP_URL', 'OWNER_DB', 'E2E_SEED_PASSWORD', 'E2E_MANAGER_PASSWORD']) delete e[k];
  return { ...e, ...extra };
}
function stackEnv(intervalS) {
  return {
    NODE_ENV: 'development',
    RAB_RUNTIME_ENV: 'development',
    PG_DATABASE_URL: APP_DB_URL,
    REDIS_URL: `redis://127.0.0.1:${REDIS_PORT}/1`,
    APP_SECRET: env.RT_APP_SECRET,
    APP_URL: ORIGIN,
    ACCOUNTS_URL: ORIGIN,
    CORS_ORIGINS: ORIGIN,
    TRUSTED_PROXY_CIDRS: '127.0.0.1/32',
    EMAIL_DRIVER: 'LOGGER',
    STORAGE_DRIVER: 'LOCAL',
    STORAGE_LOCAL_ROOT: path.join(WORK, 'storage'),
    SENTRY_DSN: '',
    REALTIME_ENABLED: 'true',
    WORKER_SCHEDULER: 'bullmq',
    WORKER_REALTIME_OUTBOX_PUBLISH_INTERVAL_SECONDS: String(intervalS),
    // Experiment caps (documented in the report): one organisation holds every stream, and the console streams are many
    // tabs of a few console sessions of ONE user, so the per-organisation and per-user caps are raised above the load.
    REALTIME_MAX_CONNECTIONS_PER_INSTANCE: String(Math.max(1000, TOTAL_CLIENTS + 100)),
    REALTIME_MAX_CONNECTIONS_PER_ORGANISATION: String(Math.max(1000, TOTAL_CLIENTS + 100)),
    // env.validation allows at most 20 streams per user: the web streams (tabs of the one console user) stay below it.
    REALTIME_MAX_CONNECTIONS_PER_USER: String(Math.min(20, Math.max(3, CLIENTS.web + 2))),
  };
}
let currentInterval = INTERVALS[0];
function spawnProc(name, args, extraEnv) {
  const fd = openSync(path.join(WORK, `${name}.log`), 'a');
  const child = spawn(process.execPath, [`--max-old-space-size=${NODE_HEAP}`, ...args], { cwd: WORK, env: childEnv(extraEnv), stdio: ['ignore', fd, fd] });
  closeSync(fd);
  child.exited = new Promise((resolve) => child.on('exit', (code, signal) => resolve({ code, signal, at: Date.now() })));
  procs[name] = child;
  return child;
}
async function waitHealthy(port, limitMs = 180_000, child = null) {
  const until = Date.now() + limitMs;
  while (Date.now() < until) {
    if (child && (child.exitCode !== null || child.signalCode !== null)) throw new Error(`API on ${port} exited before it became healthy`);
    const r = await request('GET', '/healthz', { port, timeout: 2_000 });
    if (r.status === 200) return Date.now();
    await sleep(250);
  }
  throw new Error(`API on ${port} never became healthy`);
}
async function startApi(i) {
  const name = `api-${'ab'[i]}`;
  const startedAt = Date.now();
  const child = spawnProc(name, [API_MAIN], { ...stackEnv(currentInterval), PORT: String(API_PORTS[i]) });
  const readyAt = await waitHealthy(API_PORTS[i], 180_000, child);
  return { startedAt, readyAt, bootMs: readyAt - startedAt };
}
async function stopProc(name, limitMs = 45_000) {
  const child = procs[name];
  if (!child || child.exitCode !== null || child.signalCode !== null) return null;
  const signalledAt = Date.now();
  child.kill('SIGTERM');
  const timer = setTimeout(() => child.kill('SIGKILL'), limitMs);
  const exit = await child.exited;
  clearTimeout(timer);
  return { signalledAt, exitedAt: exit.at, stopMs: exit.at - signalledAt, code: exit.code, signal: exit.signal };
}
async function startWorker(intervalS) {
  currentInterval = intervalS;
  await stopProc('worker');
  spawnProc('worker', [WORKER_MAIN], stackEnv(intervalS));
}

// Process CPU/RSS from /proc (Linux runners); null elsewhere.
function procSample(name) {
  const pid = procs[name]?.pid;
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, 'utf8').split(') ')[1].split(' ');
    const status = readFileSync(`/proc/${pid}/status`, 'utf8');
    return { cpuTicks: Number(stat[11]) + Number(stat[12]), rssKb: Number(/VmRSS:\s+(\d+)/.exec(status)?.[1] ?? 0) };
  } catch {
    return null;
  }
}

// ------------------------------------------------------------------------------------------------ database + Redis
const admin = new pg.Pool({ connectionString: ADMIN_DB_URL, max: 4 });
async function dbStats() {
  const { rows } = await admin.query(
    'SELECT xact_commit::bigint AS xact, tup_returned::bigint AS returned, tup_fetched::bigint AS fetched, (tup_inserted + tup_updated + tup_deleted)::bigint AS written FROM pg_stat_database WHERE datname = current_database()',
  );
  return { at: Date.now(), xact: Number(rows[0].xact), returned: Number(rows[0].returned), fetched: Number(rows[0].fetched), written: Number(rows[0].written) };
}
function redisInfo() {
  return new Promise((resolve) => {
    const s = net.connect(REDIS_PORT, '127.0.0.1');
    let buf = '';
    s.setTimeout(3000, () => s.destroy());
    s.on('connect', () => s.write('INFO\r\n'));
    s.on('data', (d) => {
      buf += d.toString('utf8');
      const m = /^\$(\d+)\r\n/.exec(buf);
      if (m && Buffer.byteLength(buf) >= m[0].length + Number(m[1])) s.end();
    });
    s.on('close', () => {
      const get = (k) => Number(new RegExp(`\\r\\n${k}:(\\d+)`).exec(buf)?.[1] ?? NaN);
      resolve({ at: Date.now(), commands: get('total_commands_processed'), pubsubChannels: get('pubsub_channels'), clients: get('connected_clients') });
    });
    s.on('error', () => resolve({ at: Date.now(), commands: NaN }));
  });
}
/** The Worker's own stamp of its last realtime publish run (rab:worker:stats, Redis db 1), or null. */
function lastPublishRun() {
  return new Promise((resolve) => {
    const s = net.connect(REDIS_PORT, '127.0.0.1');
    let buf = '';
    s.setTimeout(2000, () => s.destroy());
    s.on('connect', () => s.write('SELECT 1\r\nHGET rab:worker:stats lastRealtimeOutboxPublishAt\r\n'));
    s.on('data', (d) => {
      buf += d.toString('utf8');
      if (/^\+OK\r\n(\$-1\r\n|\$\d+\r\n[^\r]*\r\n)/.test(buf)) s.end();
    });
    s.on('close', () => resolve(/\$\d+\r\n([^\r]*)\r\n/.exec(buf)?.[1] ?? null));
    s.on('error', () => resolve(null));
  });
}
/** Samples the publish-run stamp every 250 ms until stopped; returns the observed gaps between runs (ms). */
function watchPublishRuns() {
  const seen = [];
  let last = null;
  let stopped = false;
  (async () => {
    while (!stopped) {
      const v = await lastPublishRun();
      if (v && v !== last) {
        last = v;
        seen.push(Date.now());
      }
      await sleep(250);
    }
  })();
  return () => {
    stopped = true;
    const gaps = seen.slice(1).map((t, i) => t - seen[i]);
    return { runsSeen: seen.length, gapMs: quantiles(gaps) };
  };
}
async function snapshot() {
  const [db, redis] = await Promise.all([dbStats().catch(() => null), redisInfo()]);
  return { at: Date.now(), db, redis, proc: { 'api-a': procSample('api-a'), 'api-b': procSample('api-b'), worker: procSample('worker') } };
}
function rates(a, b) {
  const s = (b.at - a.at) / 1000;
  const out = { seconds: Math.round(s) };
  if (a.db && b.db) {
    out.dbXactPerS = +((b.db.xact - a.db.xact) / s).toFixed(1);
    out.dbRowsReadPerS = +((b.db.returned + b.db.fetched - a.db.returned - a.db.fetched) / s).toFixed(0);
    out.dbRowsWrittenPerS = +((b.db.written - a.db.written) / s).toFixed(1);
  }
  if (Number.isFinite(a.redis?.commands) && Number.isFinite(b.redis?.commands) && b.redis.commands >= a.redis.commands) out.redisCmdPerS = +((b.redis.commands - a.redis.commands) / s).toFixed(1);
  out.redisPubsubChannels = b.redis?.pubsubChannels;
  out.proc = {};
  for (const name of ['api-a', 'api-b', 'worker']) {
    const x = a.proc[name];
    const y = b.proc[name];
    if (x && y && y.cpuTicks >= x.cpuTicks) out.proc[name] = { cpuPct: +(((y.cpuTicks - x.cpuTicks) / 100 / s) * 100).toFixed(1), rssMb: Math.round(y.rssKb / 1024) };
  }
  return out;
}

// ------------------------------------------------------------------------------------------------ recording
let phase = 'prep';
const timeline = []; // [t, kind, platform, clientId, detail]
const rec = (kind, c, detail) => timeline.push([Date.now(), kind, c.platform, c.id, detail ?? null]);
const deliveries = []; // [tRecv, platform, clientId, userId, occurredAtMs, eventId, phase]
const publications = []; // { kind, phase, userId, tSend, tResp, status, occurredAtMs?, expected: [clientId...] }
const statusSamples = {};
const counters = { handovers: 0, handoverRefreshFailed: 0, handoverRefused: 0, reconciles: 0, reconcileErrors: 0, tokenRefreshes: 0, tokenRefreshFailed: 0, unauthorizedStops: 0 };
const loopDelay = monitorEventLoopDelay({ resolution: 10 });
loopDelay.enable();

// ------------------------------------------------------------------------------------------------ simulated client
let clientSeq = 0;
let streamSeq = 0;
const clients = [];
const byUser = new Map(); // userId -> [client]

class SimClient {
  constructor({ platform, auth, userId }) {
    this.id = ++clientSeq;
    this.platform = platform;
    this.policy = POLICIES[platform];
    this.rs = new ReconnectState(this.policy);
    this.auth = auth; // { kind: 'cookie', session } | { kind: 'bearer', session }
    this.userId = userId;
    this.ip = nextIp();
    this.state = 'idle';
    this.cur = null;
    this.incoming = null;
    this.needsReconcile = false;
    this.stopped = false;
    this.timers = {};
    this.intervals = []; // [connectedAt, droppedAt|null]
    this.seen = new Set();
    this.seenOrder = [];
    this.authRetried = false;
  }
  clear(name) {
    if (this.timers[name]) clearTimeout(this.timers[name]);
    this.timers[name] = null;
  }
  later(name, ms, fn) {
    this.clear(name);
    this.timers[name] = setTimeout(() => {
      this.timers[name] = null;
      fn();
    }, ms);
  }
  headers() {
    const h = { Accept: 'text/event-stream', 'CF-Connecting-IP': this.ip };
    if (this.auth.kind === 'cookie') {
      h.Cookie = this.auth.session.cookie;
      h.Origin = ORIGIN;
      h['X-Crewflow-Background'] = '1';
    } else {
      h.Authorization = `Bearer ${this.auth.session.bearer}`;
      h['X-Client-Platform'] = 'mobile';
    }
    return h;
  }
  start() {
    this.stopped = false;
    this.connect();
  }
  stop() {
    this.stopped = true;
    for (const k of Object.keys(this.timers)) this.clear(k);
    for (const s of [this.cur, this.incoming]) if (s) {
      s.abandoned = true;
      s.req.destroy();
    }
    this.cur = null;
    this.incoming = null;
    this.closeInterval();
    this.state = 'stopped';
  }
  closeInterval() {
    const last = this.intervals[this.intervals.length - 1];
    if (last && last[1] === null) last[1] = Date.now();
  }
  async connect() {
    if (this.stopped) return;
    if (this.auth.kind === 'bearer') await ensureFresh(this.auth.session, 5_000);
    if (this.stopped) return;
    this.state = 'connecting';
    this.cur = this.open(false);
  }
  open(isHandover) {
    const s = { id: ++streamSeq, connectedAt: 0, plannedClose: false, abandoned: false, watchdogAborted: false, ended: false, firstByte: false, buf: '' };
    rec('attempt', this, isHandover ? 'handover' : null);
    const req = http.request({ host: '127.0.0.1', port: PROXY_PORT, method: 'GET', path: '/rest/v1/realtime/stream', headers: this.headers(), agent: false });
    s.req = req;
    req.on('response', (res) => this.onResponse(s, res));
    req.on('error', () => this.finish(s, s.connectedAt ? this.abortCause(s) : 'network'));
    req.end();
    return s;
  }
  abortCause(s) {
    return s.plannedClose ? 'planned' : s.watchdogAborted || s.abandoned ? 'network' : 'reset';
  }
  onResponse(s, res) {
    const status = res.statusCode;
    rec('status', this, status);
    if (status === 200 && String(res.headers['content-type'] ?? '').includes('text/event-stream')) {
      s.connectedAt = Date.now();
      s.res = res;
      res.setEncoding('utf8');
      res.on('data', (chunk) => this.onData(s, chunk));
      res.on('end', () => this.finish(s, s.plannedClose ? 'planned' : 'server'));
      res.on('close', () => this.finish(s, this.abortCause(s)));
      this.armWatchdog(s);
      if (this.cur === s) this.onConnected(s);
      return;
    }
    const body = [];
    res.on('data', (c) => body.length < 4 && body.push(c));
    res.on('end', () => {
      const k = `${this.platform}:${status}`;
      statusSamples[k] ??= [];
      if (statusSamples[k].length < 2) statusSamples[k].push({ phase, retryAfter: res.headers['retry-after'] ?? null, body: Buffer.concat(body.map((b) => Buffer.from(b))).toString('utf8').slice(0, 240) });
      this.refused(s, status, res.headers['retry-after']);
    });
    res.on('error', () => this.refused(s, status, res.headers['retry-after']));
  }
  armWatchdog(s) {
    if (s.watchdog) clearTimeout(s.watchdog);
    s.watchdog = setTimeout(() => {
      s.watchdogAborted = true;
      rec('watchdog', this);
      s.req.destroy();
    }, this.policy.watchdogMs);
  }
  onConnected(s) {
    this.state = 'connected';
    this.authRetried = false;
    this.intervals.push([s.connectedAt, null]);
    rec('connected', this);
    if (this.policy.stableMode === 'timer') this.later('stable', this.policy.stableMs, () => this.rs.noteStable());
    if (this.needsReconcile) {
      this.needsReconcile = false;
      this.later('reconcile', this.rs.reconcileDelay(), () => this.reconcile());
    }
    this.scheduleHandover(s);
  }
  scheduleHandover(s) {
    if (this.auth.kind !== 'bearer') return;
    const delay = this.rs.handoverDelay(jwtExpMs(this.auth.session.bearer), s.connectedAt);
    if (delay !== null) this.later('handover', delay, () => this.handover());
  }
  async handover() {
    if (this.stopped || this.state !== 'connected' || this.incoming) return;
    const ok = await refresh(this.auth.session);
    if (!ok) {
      counters.handoverRefreshFailed++;
      return;
    }
    if (this.stopped || this.state !== 'connected') return;
    this.incoming = this.open(true);
  }
  onData(s, chunk) {
    if (s.ended) return;
    this.armWatchdog(s);
    if (!s.firstByte) {
      s.firstByte = true;
      if (this.incoming === s) this.promote(s);
    }
    s.buf += chunk;
    let idx;
    while ((idx = s.buf.indexOf('\n\n')) !== -1) {
      const raw = s.buf.slice(0, idx);
      s.buf = s.buf.slice(idx + 2);
      const lines = raw.split('\n');
      const data = lines.find((l) => l.startsWith('data:'));
      if (!data) {
        if (lines.some((l) => l.startsWith(':') && l.slice(1).trim() === 'reconnect') && Date.now() - s.connectedAt >= this.policy.plannedCloseMinMs) s.plannedClose = true;
        continue;
      }
      let envelope;
      try {
        envelope = JSON.parse(data.slice(5).trim());
      } catch {
        continue;
      }
      if (this.seen.has(envelope.eventId)) continue;
      this.seen.add(envelope.eventId);
      this.seenOrder.push(envelope.eventId);
      if (this.seenOrder.length > 200) this.seen.delete(this.seenOrder.shift());
      deliveries.push([Date.now(), this.platform, this.id, envelope.targetUserId, Date.parse(envelope.occurredAt), envelope.eventId, phase]);
    }
  }
  promote(s) {
    const old = this.cur;
    this.incoming = null;
    this.cur = s;
    counters.handovers++;
    rec('handover', this);
    if (old) {
      old.abandoned = true;
      // The handover chain counts as one sustained connection (iPhone and Flutter alike).
      this.rs.noteDropAfter(Date.now() - (old.connectedAt || Date.now()));
      old.req.destroy();
    }
    this.scheduleHandover(s);
  }
  finish(s, cause) {
    if (s.ended) return;
    s.ended = true;
    if (s.watchdog) clearTimeout(s.watchdog);
    if (this.incoming === s) {
      this.incoming = null;
      if (!s.firstByte) counters.handoverRefused++;
      return;
    }
    if (s.abandoned || this.cur !== s) return;
    this.cur = null;
    if (s.connectedAt) {
      rec('drop', this, cause);
      this.closeInterval();
      this.rs.noteDropAfter(Date.now() - s.connectedAt);
      this.clear('stable');
      this.clear('reconcile');
      this.clear('handover');
    }
    if (this.stopped) return;
    this.needsReconcile = true;
    this.wait(this.rs.afterDrop(cause));
  }
  refused(s, status, retryAfter) {
    if (s.ended) return;
    s.ended = true;
    if (this.incoming === s) {
      this.incoming = null;
      counters.handoverRefused++;
      return;
    }
    if (this.cur !== s) return;
    this.cur = null;
    if (this.stopped) return;
    this.needsReconcile = true;
    if (this.policy.disabledStatuses.includes(status)) {
      this.state = 'disabled';
      rec('disabled', this, status);
      return;
    }
    if (status === 401 || status === 403) {
      // Flutter: one refresh through the shared path, then retry; a second refusal stops. iPhone and web stop.
      if (this.platform === 'android' && !this.authRetried) {
        this.authRetried = true;
        refresh(this.auth.session).then(() => this.wait(0));
        return;
      }
      counters.unauthorizedStops++;
      this.state = 'unauthorized';
      rec('unauthorized', this, status);
      return;
    }
    if (status === 429) return this.wait(this.rs.after429(retryAfter));
    if (status === 503) return this.wait(this.rs.after503(retryAfter));
    this.wait(this.rs.afterDrop(status >= 500 ? 'server' : 'network'));
  }
  wait(ms) {
    this.state = 'waiting';
    rec('wait', this, Math.round(ms));
    this.later('retry', ms, () => this.connect());
  }
  async reconcile() {
    if (this.stopped || this.state !== 'connected') return;
    counters.reconciles++;
    rec('reconcile', this);
    const h = { 'CF-Connecting-IP': this.ip, 'X-Crewflow-Background': '1' };
    if (this.auth.kind === 'cookie') Object.assign(h, { Cookie: this.auth.session.cookie, Origin: ORIGIN });
    else Object.assign(h, { Authorization: `Bearer ${this.auth.session.bearer}`, 'X-Client-Platform': 'mobile' });
    const r = await request('GET', '/rest/v1/auth/me', { headers: h });
    if (r.status !== 200) counters.reconcileErrors++;
  }
  connectedAtTime(t, holdMs) {
    return this.intervals.some(([a, b]) => a <= t && (b === null ? Date.now() : b) >= t + holdMs);
  }
}

// ------------------------------------------------------------------------------------------------ sessions
async function loginStaff(n) {
  const ip = nextIp();
  const r = await request('POST', '/rest/v1/auth/login', { headers: { 'X-Client-Platform': 'mobile', 'CF-Connecting-IP': ip }, body: { email: STAFF_EMAIL(n), password: PASSWORD, applicationTarget: 'staff_app' } });
  if (r.status !== 200 || !r.json?.accessToken) return null;
  return { email: STAFF_EMAIL(n), ip, kind: 'bearer', bearer: r.json.accessToken, refreshToken: r.json.refreshToken, refreshing: null };
}
async function loginAdmin() {
  const ip = nextIp();
  const r = await request('POST', '/rest/v1/auth/login', { headers: { Origin: ORIGIN, 'CF-Connecting-IP': ip }, body: { email: ADMIN_EMAIL, password: PASSWORD } });
  if (r.status !== 200) throw new Error(`console login: ${r.status} ${(r.text ?? '').slice(0, 200)}`);
  return { email: ADMIN_EMAIL, ip, kind: 'cookie', cookie: cookieJar(r) };
}
async function refresh(session) {
  if (session.kind !== 'bearer') return true;
  if (!session.refreshing) {
    session.refreshing = (async () => {
      counters.tokenRefreshes++;
      const r = await request('POST', '/rest/v1/auth/refresh', { headers: { 'X-Client-Platform': 'mobile', 'CF-Connecting-IP': session.ip }, body: { refreshToken: session.refreshToken } });
      session.refreshing = null;
      if (r.status === 200 && r.json?.accessToken) {
        session.bearer = r.json.accessToken;
        session.refreshToken = r.json.refreshToken ?? session.refreshToken;
        return true;
      }
      counters.tokenRefreshFailed++;
      return false;
    })();
  }
  return session.refreshing;
}
async function ensureFresh(session, marginMs) {
  if (session.kind !== 'bearer') return true;
  const exp = jwtExpMs(session.bearer);
  if (Number.isFinite(exp) && exp - Date.now() > marginMs) return true;
  return refresh(session);
}
async function pool(items, width, fn) {
  let i = 0;
  const out = new Array(items.length);
  await Promise.all(Array.from({ length: width }, async () => {
    for (;;) {
      const k = i++;
      if (k >= items.length) return;
      out[k] = await fn(items[k]);
    }
  }));
  return out;
}

// ------------------------------------------------------------------------------------------------ publishers
const inFlight = new Set();
const revision = new Map();
let publishTimers = [];
function connectedClientsOf(userId) {
  return (byUser.get(userId) ?? []).filter((c) => c.state === 'connected');
}
async function wakePublish(session, userId, headers) {
  if (inFlight.has(userId)) return;
  inFlight.add(userId);
  const pub = { kind: 'wake', phase, userId, tSend: Date.now(), tResp: 0, status: 0, expected: connectedClientsOf(userId).map((c) => c.id) };
  publications.push(pub);
  for (let tries = 0; tries < 2; tries++) {
    const r = await request('PUT', '/rest/v1/navigation-layout', { headers, body: { baseRevision: revision.get(userId) ?? 0, requestId: randomUUID(), items: [] } });
    pub.status = r.status;
    if (r.status === 200 && Number.isInteger(r.json?.revision)) {
      revision.set(userId, r.json.revision);
      break;
    }
    if (r.status === 409 && Number.isInteger(r.json?.currentRevision)) {
      revision.set(userId, r.json.currentRevision);
      continue;
    }
    if (r.status === 409) {
      const g = await request('GET', '/rest/v1/navigation-layout', { headers });
      if (Number.isInteger(g.json?.revision)) revision.set(userId, g.json.revision);
      continue;
    }
    break;
  }
  pub.tResp = Date.now();
  inFlight.delete(userId);
}
let adminUserId = null;
let adminSessions = [];
// The after-commit wake, built by the API's own compiled code (outboxDispatchWakeJob('realtime'): the same queue, job
// name, 500 ms coalesce delay and deduplication key RealtimeEventService.record() adds after its commit), so a staff
// event on the wake path takes exactly the production route. Staff cannot save a console navigation layout (403), which
// is why their outbox row is written here and the wake added the way the API adds it.
const serverRequire = createRequire(path.join(ROOT, 'packages/rab-server/package.json'));
let waker = null;
function realtimeWake() {
  if (!waker) {
    const dist = (rel) => serverRequire(path.join(ROOT, 'packages/rab-server/dist', rel));
    const { Queue } = serverRequire('bullmq');
    const IORedis = serverRequire('ioredis');
    const job = dist('engine/worker-shared/dispatch-wake/outbox-dispatch-wake.js').outboxDispatchWakeJob('realtime');
    const url = dist('engine/worker-shared/redis-connection-profiles.js').queueRedisUrl({ REDIS_URL: `redis://127.0.0.1:${REDIS_PORT}/1` });
    const prefix = dist('engine/worker-shared/queue-registry.js').resolveScanPrefix('development', undefined);
    const connection = new (IORedis.default ?? IORedis)(url, { maxRetriesPerRequest: null });
    connection.on('error', () => undefined);
    const queue = new Queue(job.queue, { connection, prefix });
    queue.on('error', () => undefined);
    waker = { job, queue, connection };
  }
  return waker.queue.add(waker.job.name, waker.job.data, waker.job.opts);
}
async function insertOutboxRow(kind, userId) {
  const pub = { kind, phase, userId, tSend: Date.now(), tResp: 0, status: 0, expected: connectedClientsOf(userId).map((c) => c.id) };
  publications.push(pub);
  try {
    // Test-only, on the disposable database: an outbox row exactly as RealtimeEventService.record() writes it for a
    // navigation-layout save. `sweep`: no wake, so only the publish sweep can deliver it. `wake`: the production wake
    // follows the (auto-committed) insert.
    const { rows } = await admin.query(
      `INSERT INTO core.realtime_event (organisation_id, workspace_id, target_user_id, event_key, event_type, entity_type, entity_id, payload)
       VALUES ($1, $2, $3, $4, 'navigation_layout.saved', 'navigation_layout', $3, '{}'::jsonb) RETURNING created_at`,
      [VOLUME.org, VOLUME.workspace, userId, `d2-${kind}:${randomUUID()}`],
    );
    pub.occurredAtMs = rows[0].created_at.getTime();
    pub.status = 201;
    if (kind === 'wake') {
      try {
        await realtimeWake();
      } catch (e) {
        pub.status = -2;
        pub.error = `wake: ${String(e).slice(0, 160)}`;
      }
    }
  } catch (e) {
    pub.status = -1;
    pub.error = String(e).slice(0, 200);
  }
  pub.tResp = Date.now();
}
function startPublishers(kind) {
  const mobile = clients.filter((c) => c.auth.kind === 'bearer');
  if (EVENT_RATE > 0) {
    publishTimers.push(setInterval(() => {
      const live = mobile.filter((c) => c.state === 'connected');
      if (live.length) void insertOutboxRow(kind, live[Math.floor(Math.random() * live.length)].userId);
    }, 1000 / EVENT_RATE));
  }
  if (ADMIN_EVENT_RATE > 0 && adminUserId) {
    publishTimers.push(setInterval(() => {
      if (kind === 'sweep') return void insertOutboxRow('sweep', adminUserId);
      // Console events on the wake path are REAL API writes (PUT /navigation-layout), kept under its per-user limit.
      const s = adminSessions[0];
      void wakePublish(s, adminUserId, { Cookie: s.cookie, Origin: ORIGIN, 'CF-Connecting-IP': s.ip });
    }, 1000 / ADMIN_EVENT_RATE));
  }
}
const startWakePublishers = () => startPublishers('wake');
const startSweepPublishers = () => startPublishers('sweep');
function stopPublishers() {
  for (const t of publishTimers) clearInterval(t);
  publishTimers = [];
}

// ------------------------------------------------------------------------------------------------ analysis
const clientById = new Map();
function matchDelivery(d, pubs) {
  const [, , , userId, occurredAtMs] = d;
  const list = pubs.get(userId);
  if (!list) return null;
  for (const p of list) {
    if (Number.isFinite(p.occurredAtMs) ? Math.abs(p.occurredAtMs - occurredAtMs) <= 1 : occurredAtMs >= p.tSend - 100 && occurredAtMs <= p.tResp + 100) return p;
  }
  return null;
}
function deliveryReport(phaseName) {
  const pubs = publications.filter((p) => p.phase === phaseName);
  const byUserPubs = new Map();
  for (const p of pubs) {
    if (!byUserPubs.has(p.userId)) byUserPubs.set(p.userId, []);
    byUserPubs.get(p.userId).push(p);
  }
  const delays = { web: [], android: [], iphone: [] };
  const sendToReceive = { web: [], android: [], iphone: [] };
  const got = new Map(); // pub -> Set(clientId)
  let unmatched = 0;
  for (const d of deliveries) {
    if (d[6] !== phaseName) continue;
    const p = matchDelivery(d, byUserPubs);
    if (!p) {
      unmatched++;
      continue;
    }
    delays[d[1]].push(d[0] - d[4]);
    if (p.kind === 'wake' && !Number.isFinite(p.occurredAtMs)) sendToReceive[d[1]].push(d[0] - p.tSend);
    if (!got.has(p)) got.set(p, new Set());
    got.get(p).add(d[2]);
  }
  let expected = 0;
  let delivered = 0;
  for (const p of pubs) {
    if (!(p.status === 200 || p.status === 201)) continue;
    for (const id of p.expected) {
      const c = clientById.get(id);
      if (!c || !c.connectedAtTime(p.tSend, 15_000)) continue;
      expected++;
      if (got.get(p)?.has(id)) delivered++;
    }
  }
  const statuses = {};
  for (const p of pubs) statuses[p.status] = (statuses[p.status] ?? 0) + 1;
  return {
    published: pubs.length,
    publishStatuses: statuses,
    publishMs: quantiles(pubs.filter((p) => p.tResp).map((p) => p.tResp - p.tSend)),
    deliveryDelayMs: Object.fromEntries(PLATFORMS.map((p) => [p, quantiles(delays[p])])),
    deliveryDelayAllMs: quantiles([...delays.web, ...delays.android, ...delays.iphone]),
    saveToReceiveMs: pubs.some((p) => p.kind === 'wake') ? Object.fromEntries(PLATFORMS.map((p) => [p, quantiles(sendToReceive[p])])) : undefined,
    expectedDeliveries: expected,
    delivered,
    deliveredPct: expected ? +((100 * delivered) / expected).toFixed(2) : null,
    unmatchedDeliveries: unmatched,
  };
}
function loopStats() {
  const s = { p50: Math.round(loopDelay.percentile(50) / 1e6), p99: Math.round(loopDelay.percentile(99) / 1e6), max: Math.round(loopDelay.max / 1e6) };
  loopDelay.reset();
  return s;
}
function stormReport(name, t0, tEnd, marks) {
  const ev = timeline.filter((e) => e[0] >= t0 && e[0] <= tEnd);
  const per = {};
  for (const p of PLATFORMS) {
    const mine = ev.filter((e) => e[2] === p);
    const attempts = mine.filter((e) => e[1] === 'attempt');
    const buckets = new Map();
    for (const e of attempts) {
      const b = Math.floor((e[0] - t0) / 1000);
      buckets.set(b, (buckets.get(b) ?? 0) + 1);
    }
    const statuses = {};
    for (const e of mine.filter((x) => x[1] === 'status')) statuses[e[4]] = (statuses[e[4]] ?? 0) + 1;
    const drops = {};
    for (const e of mine.filter((x) => x[1] === 'drop')) drops[e[4]] = (drops[e[4]] ?? 0) + 1;
    const dropped = new Map();
    for (const e of mine) if (e[1] === 'drop' && !dropped.has(e[3])) dropped.set(e[3], e[0]);
    const back = [];
    const backFromReady = [];
    let notBack = 0;
    for (const [id, tDrop] of dropped) {
      const again = mine.find((e) => e[1] === 'connected' && e[3] === id && e[0] > tDrop);
      if (!again) {
        notBack++;
        continue;
      }
      back.push(again[0] - t0);
      if (marks.readyAt) backFromReady.push(again[0] - marks.readyAt);
    }
    const reconcileBuckets = new Map();
    for (const e of mine.filter((x) => x[1] === 'reconcile')) {
      const b = Math.floor((e[0] - t0) / 1000);
      reconcileBuckets.set(b, (reconcileBuckets.get(b) ?? 0) + 1);
    }
    per[p] = {
      clients: CLIENTS[p],
      dropped: dropped.size,
      dropCauses: drops,
      attempts: attempts.length,
      attemptsPerClient: dropped.size ? +(attempts.length / dropped.size).toFixed(2) : 0,
      peakAttemptsPerS: Math.max(0, ...buckets.values()),
      statuses,
      reconnectedMsFromT0: quantiles(back),
      reconnectedMsFromReady: marks.readyAt ? quantiles(backFromReady.filter((x) => x >= 0)) : undefined,
      notReconnected: notBack,
      reconciles: mine.filter((x) => x[1] === 'reconcile').length,
      peakReconcilesPerS: Math.max(0, ...reconcileBuckets.values()),
      watchdogDrops: mine.filter((x) => x[1] === 'watchdog').length,
    };
  }
  const allAttempts = ev.filter((e) => e[1] === 'attempt');
  const all = new Map();
  for (const e of allAttempts) {
    const b = Math.floor((e[0] - t0) / 1000);
    all.set(b, (all.get(b) ?? 0) + 1);
  }
  const series = [];
  for (let b = 0; b <= Math.ceil((tEnd - t0) / 1000); b++) series.push(all.get(b) ?? 0);
  return { storm: name, marks: Object.fromEntries(Object.entries(marks).map(([k, v]) => [k, typeof v === 'number' && v > 1e12 ? +((v - t0) / 1000).toFixed(2) : v])), perPlatform: per, peakAttemptsPerS: Math.max(0, ...series), attemptsPerSecond: series };
}
async function waitAllConnected(limitMs) {
  const until = Date.now() + limitMs;
  while (Date.now() < until) {
    const live = clients.filter((c) => !c.stopped);
    const pending = live.filter((c) => c.state !== 'connected' && c.state !== 'disabled' && c.state !== 'unauthorized').length;
    if (pending === 0) return Date.now();
    await sleep(250);
  }
  return null;
}
function stateCounts() {
  const out = {};
  for (const c of clients) out[`${c.platform}:${c.state}`] = (out[`${c.platform}:${c.state}`] ?? 0) + 1;
  return out;
}

// ------------------------------------------------------------------------------------------------ main
const result = { meta: {}, intervals: [], storms: [], counters, statusSamples, notes: [] };
async function main() {
  result.meta = {
    startedAt: new Date(T_ORIGIN).toISOString(),
    commit: env.GITHUB_SHA ?? null,
    intervals: INTERVALS,
    clients: CLIENTS,
    webSessions: WEB_SESSIONS,
    eventRatePerS: EVENT_RATE,
    adminEventRatePerS: ADMIN_EVENT_RATE,
    phasesSeconds: { baseline: BASELINE_S, idle: IDLE_S, wake: WAKE_S, sweep: SWEEP_S, settle: SETTLE_S, stormWindow: STORM_WINDOW_S },
    storms: STORMS,
    policies: POLICIES,
    caps: stackEnv(INTERVALS[0]),
    runner: { cpus: (await import('node:os')).cpus().length, memGb: Math.round((await import('node:os')).totalmem() / 2 ** 30) },
  };
  delete result.meta.caps.PG_DATABASE_URL;
  delete result.meta.caps.APP_SECRET;
  // The marker is read from the catalog (as seed-volume.mjs does), never from current_setting(), which a connection option
  // could fake.
  const { rows: guard } = await admin.query(
    `SELECT EXISTS (SELECT 1 FROM pg_db_role_setting s, unnest(s.setconfig) c
                     WHERE s.setdatabase = (SELECT oid FROM pg_database WHERE datname = current_database()) AND s.setrole = 0
                       AND c = 'crewflow.disposable_test_database=true') AS marker`,
  );
  if (guard[0]?.marker !== true) throw new Error('refusing: the database is not marked crewflow.disposable_test_database=true in its catalog');

  spawnProc('proxy', [PROXY_MAIN, '--port', String(PROXY_PORT), ...API_PORTS.flatMap((p) => ['--upstream', `127.0.0.1:${p}`])], {});
  await startWorker(INTERVALS[0]);
  const boots = await Promise.all([startApi(0), startApi(1)]);
  result.meta.apiBootMs = boots.map((b) => b.bootMs);
  log('stack up', result.meta.apiBootMs);

  // Sessions: console (cookie) for the web policy, staff app (Bearer) for Android and iPhone.
  adminSessions = [];
  for (let i = 0; i < Math.max(1, WEB_SESSIONS); i++) adminSessions.push(await loginAdmin());
  const mobileCount = CLIENTS.android + CLIENTS.iphone;
  const staffNs = Array.from({ length: mobileCount }, (_, i) => i + 1);
  const staffSessions = await pool(staffNs, 6, (n) => loginStaff(n));
  const failed = staffSessions.filter((s) => !s).length;
  if (failed > mobileCount * 0.05) throw new Error(`${failed} of ${mobileCount} staff logins failed`);
  const emails = [ADMIN_EMAIL, ...staffSessions.filter(Boolean).map((s) => s.email)].map((e) => e.toLowerCase());
  const { rows: ids } = await admin.query('SELECT u.id, lower(u.email) AS email FROM core."user" u WHERE lower(u.email) = ANY($1::text[])', [emails]);
  const idOf = new Map(ids.map((r) => [r.email, r.id]));
  adminUserId = idOf.get(ADMIN_EMAIL.toLowerCase());
  log(`sessions: ${adminSessions.length} console, ${mobileCount - failed} staff (${failed} failed)`);

  const makeClients = () => {
    clients.length = 0;
    byUser.clear();
    clientById.clear();
    const add = (c) => {
      clients.push(c);
      clientById.set(c.id, c);
      if (!byUser.has(c.userId)) byUser.set(c.userId, []);
      byUser.get(c.userId).push(c);
    };
    for (let i = 0; i < CLIENTS.web; i++) add(new SimClient({ platform: 'web', auth: { kind: 'cookie', session: adminSessions[i % adminSessions.length] }, userId: adminUserId }));
    const live = staffSessions.filter(Boolean);
    live.forEach((s, i) => add(new SimClient({ platform: i < CLIENTS.android ? 'android' : 'iphone', auth: { kind: 'bearer', session: s }, userId: idOf.get(s.email.toLowerCase()) })));
  };

  for (const intervalS of INTERVALS) {
    const r = { interval: intervalS };
    phase = `i${intervalS}:prep`;
    if (intervalS !== currentInterval) await startWorker(intervalS);
    await sleep(15_000); // the Worker upserts its scheduler with the new interval and settles
    phase = `i${intervalS}:baseline`;
    let a = await snapshot();
    await sleep(BASELINE_S * 1000);
    r.baselineNoStreams = rates(a, await snapshot());

    phase = `i${intervalS}:connect`;
    makeClients();
    const t0 = Date.now();
    a = await snapshot();
    for (const c of clients) c.start();
    const allAt = await waitAllConnected(120_000);
    r.connectBurst = { allConnectedMs: allAt ? allAt - t0 : null, states: stateCounts(), ...rates(a, await snapshot()) };
    r.connectBurst.statuses = timeline.filter((e) => e[0] >= t0 && e[1] === 'status').reduce((m, e) => ((m[e[4]] = (m[e[4]] ?? 0) + 1), m), {});
    log(`interval ${intervalS}s: ${clients.length} clients connected in ${r.connectBurst.allConnectedMs} ms`);

    phase = `i${intervalS}:idle`;
    loopStats();
    a = await snapshot();
    await sleep(IDLE_S * 1000);
    r.idleWithStreams = { ...rates(a, await snapshot()), harnessLoopDelayMs: loopStats(), states: stateCounts() };

    phase = `i${intervalS}:wake`;
    a = await snapshot();
    startWakePublishers();
    await sleep(WAKE_S * 1000);
    stopPublishers();
    await sleep(Math.max(5_000, intervalS * 2_000));
    r.wake = { ...deliveryReport(phase), load: rates(a, await snapshot()), harnessLoopDelayMs: loopStats(), states: stateCounts() };
    log(`interval ${intervalS}s wake: p95 ${r.wake.deliveryDelayAllMs.p95} ms, delivered ${r.wake.deliveredPct} %`);

    phase = `i${intervalS}:sweep`;
    a = await snapshot();
    const stopWatch = watchPublishRuns();
    startSweepPublishers();
    await sleep(SWEEP_S * 1000);
    stopPublishers();
    await sleep(Math.max(10_000, intervalS * 3_000));
    r.sweep = { ...deliveryReport(phase), publishRuns: stopWatch(), load: rates(a, await snapshot()), harnessLoopDelayMs: loopStats(), states: stateCounts() };
    log(`interval ${intervalS}s sweep: p95 ${r.sweep.deliveryDelayAllMs.p95} ms, delivered ${r.sweep.deliveredPct} %`);
    const { rows: outbox } = await admin.query('SELECT status, count(*)::int AS n FROM core.realtime_event GROUP BY status');
    r.outboxByStatus = Object.fromEntries(outbox.map((x) => [x.status, x.n]));
    for (const c of clients) c.stop();
    result.intervals.push(r);
    writeFileSync(outFile, JSON.stringify(result, null, 1));
    await sleep(3_000);
  }

  // ---------------------------------------------------------------------------- storms (first interval)
  if (STORMS.length) {
    if (currentInterval !== INTERVALS[0]) await startWorker(INTERVALS[0]);
    phase = 'storms:connect';
    makeClients();
    for (const c of clients) c.start();
    await waitAllConnected(120_000);
  }
  for (const storm of STORMS) {
    phase = `storm:${storm}:settle`;
    await sleep(SETTLE_S * 1000); // held longer than the planned-close minimum (25 s) and mobile's sustained 60 s
    phase = `storm:${storm}`;
    startWakePublishers();
    const a = await snapshot();
    const t0 = Date.now();
    const marks = { t0 };
    if (storm === 'full-outage') {
      const stops = await Promise.all([stopProc('api-a'), stopProc('api-b')]);
      marks.exitedAt = Math.max(...stops.map((s) => s.exitedAt));
      marks.stopMs = stops.map((s) => s.stopMs);
      const ups = await Promise.all([startApi(0), startApi(1)]);
      marks.readyAt = Math.max(...ups.map((u) => u.readyAt));
      marks.bootMs = ups.map((u) => u.bootMs);
    } else if (storm === 'rolling') {
      const sa = await stopProc('api-a');
      marks.aExitedAt = sa.exitedAt;
      const ua = await startApi(0);
      marks.aReadyAt = ua.readyAt;
      const sb = await stopProc('api-b');
      marks.bExitedAt = sb.exitedAt;
      const ub = await startApi(1);
      marks.readyAt = ub.readyAt;
    } else if (storm === 'redis-blip') {
      if (env.GITHUB_ACTIONS !== 'true' && env.RT_ALLOW_REDIS_RESTART !== 'true') {
        result.notes.push('redis-blip skipped: restarts a Redis container only on a CI runner (or with RT_ALLOW_REDIS_RESTART=true)');
        stopPublishers();
        continue;
      }
      const id = execFileSync('docker', ['ps', '-q', '--filter', `publish=${REDIS_PORT}`], { encoding: 'utf8' }).trim().split('\n')[0];
      if (!id) {
        result.notes.push('redis-blip skipped: no container publishes the Redis port');
        stopPublishers();
        continue;
      }
      execFileSync('docker', ['restart', '-t', '1', id]);
      marks.readyAt = Date.now();
      while (!Number.isFinite((await redisInfo()).commands)) await sleep(250);
      marks.redisBackAt = Date.now();
    }
    const allAt = await waitAllConnected(STORM_WINDOW_S * 1000);
    marks.allReconnectedAt = allAt;
    await sleep(5_000);
    stopPublishers();
    await sleep(5_000);
    const tEnd = Date.now();
    const rep = stormReport(storm, t0, tEnd, marks);
    rep.delivery = deliveryReport(phase);
    rep.load = rates(a, await snapshot());
    rep.harnessLoopDelayMs = loopStats();
    rep.statesAtEnd = stateCounts();
    result.storms.push(rep);
    writeFileSync(outFile, JSON.stringify(result, null, 1));
    log(`storm ${storm}: peak ${rep.peakAttemptsPerS} attempts/s, all back at ${rep.marks.allReconnectedAt ?? 'never'} s`);
  }
  // ---------------------------------------------------------------------------- R2: the access tokens reach exp
  // The staff-app streams hand over (make-before-break, 60-120 s before exp) while events keep flowing; the web streams
  // are cookie streams and are not closed at any token exp. Waits until every staff token issued at login has expired.
  if (TOKEN_EXPIRY_MAX_S > 0 && clients.some((c) => c.auth.kind === 'bearer')) {
    if (!STORMS.length) {
      makeClients();
      for (const c of clients) c.start();
      await waitAllConnected(120_000);
    }
    phase = 'token-expiry';
    const lastExp = Math.max(...clients.filter((c) => c.auth.kind === 'bearer').map((c) => jwtExpMs(c.auth.session.bearer)).filter(Number.isFinite));
    const until = Math.min(lastExp + 60_000, Date.now() + TOKEN_EXPIRY_MAX_S * 1000);
    const before = { ...counters };
    const a = await snapshot();
    const t0 = Date.now();
    startWakePublishers();
    log(`token-expiry window: ${Math.round((until - t0) / 1000)} s`);
    while (Date.now() < until) await sleep(1_000);
    stopPublishers();
    await sleep(5_000);
    const rep = stormReport('token-expiry', t0, Date.now(), { lastExp });
    rep.counters = Object.fromEntries(Object.keys(counters).map((k) => [k, counters[k] - (before[k] ?? 0)]));
    rep.delivery = deliveryReport(phase);
    rep.load = rates(a, await snapshot());
    rep.statesAtEnd = stateCounts();
    result.tokenExpiry = rep;
    writeFileSync(outFile, JSON.stringify(result, null, 1));
    log(`token-expiry: ${rep.counters.handovers} handovers, ${rep.counters.tokenRefreshes} refreshes`);
  }
  for (const c of clients) c.stop();
  const ps = await request('GET', '/__proxy/stats', { timeout: 3_000 });
  result.proxy = ps.json ?? null;
  result.meta.finishedAt = new Date().toISOString();
  writeFileSync(outFile, JSON.stringify(result, null, 1));
}

async function shutdown(code) {
  stopPublishers();
  for (const c of clients) c.stop();
  await Promise.all(['api-a', 'api-b', 'worker', 'proxy'].map((n) => stopProc(n, 20_000).catch(() => null)));
  await admin.end().catch(() => null);
  process.exit(code);
}
main().then(
  () => shutdown(0),
  (e) => {
    console.error('[rt] FAILED', e?.stack ?? e);
    result.error = String(e?.message ?? e);
    try {
      writeFileSync(outFile, JSON.stringify(result, null, 1));
    } catch {
      /* nothing to add */
    }
    shutdown(1);
  },
);
