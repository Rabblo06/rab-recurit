// Owner Q4 (27 Dec 22:40 UTC): the single-shift clock-in test. N staff booked on ONE shift clock in at the same moment;
// does the clock-in path queue on that shift? AttendanceService.clockIn takes FOR UPDATE on the parent shift row (the
// parent-first lock order shared with offer confirmation), so N clock-ins on one shift run one at a time inside
// PostgreSQL. This measures how much that costs at N = 50 and N = 200, against a control of the same N spread over
// many shifts (2 seats each, the normal seed), which pays the same pool and request cost but shares no shift row.
//
// Reads the work list of ONE seed-volume batch (--batch live --live-bookings N --live-seats-per-shift N for the single
// shift; the default 2 seats for the control). Then:
//   1. signs every booked staff member in to the staff app (concurrency 6, argon2 is the cost; not measured);
//   2. checks each one in (the booking needs Check In before the QR; concurrency 10; not measured);
//   3. fires all N clock-ins at the same instant and measures each from that instant (open model);
//   4. samples pg_stat_activity every 25 ms during the burst: backends waiting on a lock (wait_event_type = 'Lock', by
//      wait_event), the longest current lock wait (now() - query_start of a waiting statement), and waiter-seconds
//      (the sum over samples of waiters x interval, an estimate of the total time spent queued on locks);
//   5. checks the outcome in the database: exactly N attendance rows on the batch's shifts.
//
// The API's own pool (PG_POOL_MAX_CONNECTIONS) caps how many clock-ins are inside PostgreSQL at once, so the lock-waiter
// count can never exceed pool - 1; the rest queue in the pool and show only as latency. That is why the control matters:
// the same N, the same pool, no shared shift row.
//
//   PERF_API=http://127.0.0.1:3490 PERF_PASSWORD=<seed password> PERF_APP_SECRET=<disposable stack's APP_SECRET>
//   PERF_ADMIN_URL=postgres://<superuser>@127.0.0.1:<port>/<db> PERF_WORK=<seed-volume --out json>
//     node packages/rab-e2e-testing/system/perf/single-shift-clockin.mjs --label single-50 --out <result.json>
//
// Loopback only, disposable database only (the same refusals as seed-volume: loopback host, the catalog marker, superuser).
// The output holds counts and timings only: no email, password, token or connection string.
import { createHmac, hkdfSync } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import pg from 'pg';

import { loopbackPgConfig } from './perf-db-url.mjs';

const args = Object.fromEntries(
  process.argv
    .slice(2)
    .reduce((acc, a, i, all) => (a.startsWith('--') ? [...acc, [a.slice(2), all[i + 1]]] : acc), []),
);
const LABEL = String(args.label ?? 'run');
const OUT = args.out;
if (!OUT) throw new Error('usage: single-shift-clockin.mjs --label <name> --out <result.json>');
const SAMPLE_MS = Number(args['sample-ms'] ?? 25);

const API = new URL(process.env.PERF_API ?? 'http://127.0.0.1:3490');
if (!['127.0.0.1', 'localhost'].includes(API.hostname)) throw new Error('refusing: PERF_API is not a loopback address');
const PASSWORD = process.env.PERF_PASSWORD ?? '';
const APP_SECRET = process.env.PERF_APP_SECRET ?? '';
if (!PASSWORD || !APP_SECRET) throw new Error('PERF_PASSWORD and PERF_APP_SECRET are required');
const WORK = JSON.parse(readFileSync(process.env.PERF_WORK ?? '', 'utf8'));

// Loopback only, explicit fields: no query parameter but sslmode, so `?host=` cannot redirect the client (#590 review L1).
const pgConfig = loopbackPgConfig(process.env.PERF_ADMIN_URL, { ca: process.env.PERF_PG_CA ? readFileSync(process.env.PERF_PG_CA, 'utf8') : undefined });

// ------------------------------------------------------------------------------------------------ HTTP
const agent = new http.Agent({ keepAlive: true, maxSockets: 1024 });
let ipSeq = 1;
const nextIp = () => {
  const n = ipSeq++;
  return `10.${96 + ((n >> 16) & 15)}.${(n >> 8) & 255}.${n & 255}`;
};
function request(method, path, { bearer, body, ip } = {}) {
  const payload = body === undefined ? undefined : JSON.stringify(body);
  const headers = { Host: API.host, Accept: 'application/json', 'X-Client-Platform': 'mobile' };
  if (payload) headers['Content-Type'] = 'application/json';
  if (bearer) headers.Authorization = `Bearer ${bearer}`;
  if (ip) headers['CF-Connecting-IP'] = ip;
  return new Promise((resolve) => {
    const r = http.request({ host: API.hostname, port: API.port, method, path: `/rest/v1${path}`, headers, agent, timeout: 60_000 }, (res) => {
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
        resolve({ status: res.statusCode, json, text });
      });
    });
    r.on('timeout', () => r.destroy(new Error('timeout')));
    r.on('error', (e) => resolve({ status: -1, text: String(e) }));
    if (payload) r.write(payload);
    r.end();
  });
}
async function pool(items, concurrency, fn) {
  let i = 0;
  await Promise.all(Array.from({ length: Math.min(concurrency, items.length) }, async () => {
    for (;;) {
      const k = i++;
      if (k >= items.length) return;
      await fn(items[k], k);
    }
  }));
}

// ------------------------------------------------------------------------------------------------ shift QR (as load-mix.mjs)
const QR_KEY = Buffer.from(Buffer.from(hkdfSync('sha256', Buffer.from(APP_SECRET, 'utf8'), Buffer.alloc(0), 'rab-qr-token-v1', 32)).toString('hex'), 'utf8');
const b64u = (b) => Buffer.from(b).toString('base64url');
function shiftQr(shiftId, venueId, ver) {
  const head = b64u(JSON.stringify({ alg: 'HS256', typ: 'JWT' }));
  const body = b64u(JSON.stringify({ shiftId, venueId, ver, iat: Math.floor(Date.now() / 1000), iss: 'rab-attendance', aud: 'rab-qr' }));
  return `${head}.${body}.${createHmac('sha256', QR_KEY).update(`${head}.${body}`).digest('base64url')}`;
}

// ------------------------------------------------------------------------------------------------ helpers
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const pct = (sorted, p) => (sorted.length ? sorted[Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1)] : null);
const statusCounts = (rows) => rows.reduce((acc, r) => ((acc[r.status] = (acc[r.status] ?? 0) + 1), acc), {});
// #590 review I1: the HTTP status and the API's error `code` only, never body text (counts and timings only in the artifact).
const errorCodes = (rows) => {
  const out = {};
  for (const r of rows.filter((x) => x.status < 200 || x.status >= 300)) {
    const code = typeof r.json?.code === 'string' && /^[A-Z0-9_]{1,64}$/.test(r.json.code) ? r.json.code : '-';
    out[`${r.status} ${code}`] = (out[`${r.status} ${code}`] ?? 0) + 1;
  }
  return out;
};

// ------------------------------------------------------------------------------------------------ main
const bookings = WORK.liveBookings ?? [];
if (!bookings.length) throw new Error('refusing: the work list has no live bookings');
const shiftIds = [...new Set(bookings.map((b) => b.shiftId))];
const N = bookings.length;
const opensMs = Math.min(...bookings.map((b) => Date.parse(b.startsAt))) - 15 * 60_000; // CLOCK_IN_EARLY_MINUTES default
console.log(`[single-shift ${LABEL}] ${N} bookings on ${shiftIds.length} shift(s)`);

const db = new pg.Client(pgConfig);
await db.connect();
// The marker is read from the CATALOG (as seed-volume.mjs), never from current_setting(), which a connection option could fake.
const guard = (await db.query(
  `select exists (select 1 from pg_db_role_setting s, unnest(s.setconfig) c
                   where s.setdatabase = (select oid from pg_database where datname = current_database()) and s.setrole = 0
                     and c = 'crewflow.disposable_test_database=true') marker,
          (select rolsuper from pg_roles where rolname = current_user) su`,
)).rows[0];
if (guard.marker !== true) throw new Error('refusing: the database is not marked crewflow.disposable_test_database=true in its catalog');
if (!guard.su) throw new Error('refusing: PERF_ADMIN_URL is not the disposable cluster superuser');
const schema = String(WORK.schema ?? '');
const known = (await db.query(`select 1 from core.workspace_schema_registry where workspace_id = $1 and schema_name = $2`, [WORK.workspace, schema])).rowCount;
if (!known || schema === 'core') throw new Error("refusing: the work list's schema is not its workspace's registered schema");

// 1. sign in (not measured)
const sessions = new Map();
let loginFailed = 0;
await pool([...new Set(bookings.map((b) => b.email))], 6, async (email) => {
  const ip = nextIp();
  const res = await request('POST', '/auth/login', { ip, body: { email, password: PASSWORD, applicationTarget: 'staff_app' } });
  if (res.status === 200 && res.json?.accessToken) sessions.set(email, { ip, bearer: res.json.accessToken });
  else loginFailed++;
});
console.log(`[single-shift ${LABEL}] ${sessions.size} sessions, ${loginFailed} failed logins`);
if (loginFailed) throw new Error(`refusing to measure: ${loginFailed} staff logins failed`);

// The window opens CLOCK_IN_EARLY_MINUTES before the start; the seed starts the batch a few minutes ahead.
if (Date.now() < opensMs) {
  console.log(`[single-shift ${LABEL}] waiting ${Math.round((opensMs - Date.now()) / 1000)} s for the clock-in window`);
  await sleep(opensMs - Date.now() + 1000);
}

// 2. check in (not measured)
const checkIns = [];
await pool(bookings, 10, async (b) => {
  const s = sessions.get(b.email);
  const res = await request('POST', '/attendance/check-in', { ip: s.ip, bearer: s.bearer, body: { shiftId: b.shiftId, qrToken: shiftQr(b.shiftId, b.venueId, b.qrVersion) } });
  checkIns.push({ status: res.status, json: res.json });
});
const checkInOk = checkIns.filter((r) => r.status === 200 || r.status === 201).length;
console.log(`[single-shift ${LABEL}] check-in ${checkInOk}/${N} ok`, statusCounts(checkIns));
if (checkInOk !== N) {
  writeFileSync(OUT, JSON.stringify({ label: LABEL, n: N, shifts: shiftIds.length, aborted: 'check-in failed', checkIn: statusCounts(checkIns), checkInErrors: errorCodes(checkIns) }, null, 2));
  throw new Error('refusing to measure: not every booking checked in');
}
await sleep(2000);

// 3 + 4. the burst, sampled
const lockSamples = [];
let sampling = true;
const sampler = (async () => {
  const sdb = new pg.Client(pgConfig);
  await sdb.connect();
  let last = Date.now();
  while (sampling) {
    const t = Date.now();
    const r = (await sdb.query(
      `select count(*) filter (where state = 'active')::int active,
              count(*) filter (where wait_event_type = 'Lock')::int lock_waiters,
              coalesce(max(extract(epoch from clock_timestamp() - query_start) * 1000) filter (where wait_event_type = 'Lock'), 0)::int longest_lock_wait_ms,
              coalesce(jsonb_object_agg(wait_event, n) filter (where wait_event is not null), '{}') by_event
         from (select state, wait_event_type, query_start, case when wait_event_type = 'Lock' then wait_event end wait_event,
                      count(*) over (partition by case when wait_event_type = 'Lock' then wait_event end) n
                 from pg_stat_activity
                where datname = current_database() and backend_type = 'client backend' and pid <> pg_backend_pid()) a`,
    )).rows[0];
    lockSamples.push({ t, dtMs: t - last, ...r });
    last = t;
    await sleep(Math.max(0, SAMPLE_MS - (Date.now() - t)));
  }
  await sdb.end();
})();
await sleep(300); // a short idle baseline before the burst

const fireAt = Date.now() + 200;
await sleep(fireAt - Date.now());
const clockIns = await Promise.all(bookings.map(async (b) => {
  const s = sessions.get(b.email);
  const res = await request('POST', '/attendance/clock-in', { ip: s.ip, bearer: s.bearer, body: { shiftId: b.shiftId, qrToken: shiftQr(b.shiftId, b.venueId, b.qrVersion) } });
  return { status: res.status, ms: Date.now() - fireAt, json: res.json };
}));
const burstEnd = Date.now();
await sleep(500);
sampling = false;
await sampler;

// 5. outcome in the database
const attendanceRows = Number((await db.query(`select count(*)::int n from "${schema}".attendance where shift_id = any($1::uuid[])`, [shiftIds])).rows[0].n);
await db.end();

const ok = clockIns.filter((r) => r.status === 200 || r.status === 201);
const msAll = clockIns.map((r) => r.ms).sort((a, b) => a - b);
const msOk = ok.map((r) => r.ms).sort((a, b) => a - b);
const during = lockSamples.filter((s) => s.t >= fireAt && s.t <= burstEnd);
const waiterSeconds = during.reduce((a, s) => a + (s.lock_waiters * s.dtMs) / 1000, 0);
const byEventPeak = {};
for (const s of during) for (const [k, v] of Object.entries(s.by_event ?? {})) byEventPeak[k] = Math.max(byEventPeak[k] ?? 0, Number(v));
const result = {
  label: LABEL,
  n: N,
  shifts: shiftIds.length,
  seatsPerShift: Math.round(N / shiftIds.length),
  poolMax: process.env.PERF_POOL_MAX ?? 'API default',
  clockIn: {
    statuses: statusCounts(clockIns),
    ok: ok.length,
    p50: pct(msOk, 50),
    p95: pct(msOk, 95),
    p99: pct(msOk, 99),
    max: msOk.at(-1) ?? null,
    min: msOk[0] ?? null,
    allP95: pct(msAll, 95),
    burstMs: burstEnd - fireAt,
    // With one shift row, clock-ins inside PostgreSQL run one after another: (max - min) / (ok - 1) estimates the time
    // each one holds the shift lock (the serial cost), and the latencies rise in a straight line with arrival rank.
    serialMsPerClockIn: ok.length > 1 ? Math.round(((msOk.at(-1) - msOk[0]) / (ok.length - 1)) * 10) / 10 : null,
    errors: errorCodes(clockIns),
  },
  locks: {
    sampleMs: SAMPLE_MS,
    samples: during.length,
    peakLockWaiters: during.reduce((a, s) => Math.max(a, s.lock_waiters), 0),
    meanLockWaiters: during.length ? Math.round((during.reduce((a, s) => a + s.lock_waiters, 0) / during.length) * 10) / 10 : 0,
    longestLockWaitMs: during.reduce((a, s) => Math.max(a, s.longest_lock_wait_ms), 0),
    waiterSeconds: Math.round(waiterSeconds * 100) / 100,
    peakActive: during.reduce((a, s) => Math.max(a, s.active), 0),
    peakByWaitEvent: byEventPeak,
    // Per 100 ms: [ms after fire, lock waiters, longest lock wait ms], for the rising-or-flat question.
    timeline: during.filter((_, i) => i % Math.max(1, Math.round(100 / SAMPLE_MS)) === 0).map((s) => [s.t - fireAt, s.lock_waiters, s.longest_lock_wait_ms]),
  },
  outcome: { attendanceRows, expected: N, ok: attendanceRows === N },
};
writeFileSync(OUT, JSON.stringify(result, null, 2));
console.log(`[single-shift ${LABEL}] clock-in ok ${ok.length}/${N}: p50 ${result.clockIn.p50} ms, p95 ${result.clockIn.p95} ms, max ${result.clockIn.max} ms; ` +
  `lock waiters peak ${result.locks.peakLockWaiters}, longest wait ${result.locks.longestLockWaitMs} ms, ${result.locks.waiterSeconds} waiter-s; attendance rows ${attendanceRows}/${N}`);
if (attendanceRows !== N || ok.length !== N) process.exitCode = 1;
