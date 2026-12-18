// lib.js: shared helpers for every k6 script in this folder (hold, staircase, rush, writes, isolation).
// Adapted from the owner's 2026-12-15 load-test lib (pass/fail criteria, think times, per-endpoint summary), plus:
//   - a fail-closed target guard (only the harness API on a loopback / Docker-host address, never a remote host);
//   - the two real client credentials: the mobile apps' Bearer token (x-client-platform: mobile) and the web console's
//     session cookie with the trusted Origin and the X-Crewflow-Expected-Session-Id fencing header, as rab-front sends them;
//   - correctness counters (wrong access, lost committed action, duplicate business effect) that every gated run must
//     keep at zero.
// No secret is ever printed: errors name the endpoint and the status, never a token, a cookie or a password.
import http from 'k6/http';
import { sleep } from 'k6';
import exec from 'k6/execution';
import { Counter } from 'k6/metrics';

export function env(name, fallback) {
  const v = __ENV[name];
  return v === undefined || v === '' ? fallback : v;
}
export function envNum(name, fallback) {
  const v = env(name, undefined);
  if (v === undefined) return fallback;
  const n = Number(v);
  if (!Number.isFinite(n)) throw new Error(`${name} must be a number`);
  return n;
}
export function randBetween(min, max) {
  return min + Math.random() * (max - min);
}

/** Picks one entry of [{weight, ...}] with probability proportional to weight. */
export function pickWeighted(items) {
  const total = items.reduce((s, it) => s + it.weight, 0);
  let x = Math.random() * total;
  for (const it of items) if ((x -= it.weight) < 0) return it;
  return items[items.length - 1];
}

/** "90s", "5m", "1m30s", "1h" -> seconds */
export function seconds(d) {
  let s = 0;
  String(d).replace(/(\d+(?:\.\d+)?)(ms|h|m|s)/g, (_, n, u) => {
    s += Number(n) * { ms: 0.001, s: 1, m: 60, h: 3600 }[u];
  });
  return s;
}

// ------------------------------------------------------------------------------------------------ target guard
// The harness API only: loopback, or the Docker host as seen from the k6 container on Docker Desktop. Anything else
// (a staging or production host, an IP on another network) is refused before a single request is sent.
const ALLOWED_TARGET_HOSTS = ['127.0.0.1', 'localhost', 'host.docker.internal'];
export function targetUrl(name, fallback) {
  const v = env(name, fallback);
  const m = /^http:\/\/([^/:@]+)(?::(\d{2,5}))?\/rest\/v1$/.exec(v || '');
  if (!m || !ALLOWED_TARGET_HOSTS.includes(m[1])) {
    throw new Error(
      `refusing: ${name} must be http://<127.0.0.1|localhost|host.docker.internal>:<port>/rest/v1 (the disposable harness API)`,
    );
  }
  return v;
}

// ------------------------------------------------------------------------------------------------ staircase tagging
// The staircase judges each step by the requests made during it. It registers a function that returns the current
// step, and think() re-tags the VU after every pause, so one long iteration that crosses a step boundary is split
// correctly. Outside the staircase this does nothing.
let stepOf = null;
export function setStepper(fn) {
  stepOf = fn;
}
export function retag() {
  if (stepOf) exec.vu.metrics.tags.step = String(stepOf());
}

/** A human pause: sleeps a uniform random time in [min, max] seconds. */
export function think(min, max) {
  sleep(randBetween(min, max));
  retag();
}

// ------------------------------------------------------------------------------------------------ criteria
/** The release-gate criteria. Defaults: p95 < 500 ms, p99 < 1000 ms, errors < 1 %. Override with env vars. */
export const CRITERIA = {
  p95: envNum('P95_MS', 500),
  p99: envNum('P99_MS', 1000),
  err: envNum('MAX_ERROR_RATE', 0.01),
};

export function passes(p95, p99, errRate) {
  return p95 < CRITERIA.p95 && p99 < CRITERIA.p99 && errRate < CRITERIA.err;
}

// ------------------------------------------------------------------------------------------------ correctness
// Every gated scenario must end with all three at zero. Each is counted where the violation is observed (a response
// that shows another agency's rows, a 2xx write whose effect is missing on read-back, a duplicate tap that produced two
// effects) and named in the log with the endpoint only.
export const wrongAccess = new Counter('correctness_wrong_access');
export const lostAction = new Counter('correctness_lost_action');
export const duplicateEffect = new Counter('correctness_duplicate_effect');
/** Data the scenario needed but did not find (no booking left, no pending record): a harness problem, never a pass. */
export const harnessGap = new Counter('harness_gap');
const COUNTERS = {
  wrong_access: wrongAccess,
  lost_action: lostAction,
  duplicate_effect: duplicateEffect,
  harness_gap: harnessGap,
};
let logged = 0;
export function violation(kind, detail) {
  COUNTERS[kind].add(1);
  if (logged++ < 40) console.error(`CORRECTNESS ${kind}: ${detail}`);
}
/** Emits a zero sample so every counter exists in the summary (and its threshold is evaluated) even when it never fires. */
export function touchCorrectness() {
  for (const c of Object.values(COUNTERS)) c.add(0);
}
export const CORRECTNESS_THRESHOLDS = {
  correctness_wrong_access: ['count==0'],
  correctness_lost_action: ['count==0'],
  correctness_duplicate_effect: ['count==0'],
  harness_gap: ['count==0'],
};

/** Thresholds for a whole-run test, plus no-op thresholds that make k6 report every endpoint separately. */
export function holdThresholds(endpoints) {
  const t = {
    http_req_duration: [`p(95)<${CRITERIA.p95}`, `p(99)<${CRITERIA.p99}`],
    http_req_failed: [`rate<${CRITERIA.err}`],
    ...CORRECTNESS_THRESHOLDS,
  };
  for (const name of endpoints) {
    t[`http_req_duration{name:${name}}`] = ['max>=0'];
    t[`http_req_failed{name:${name}}`] = ['rate>=0'];
    t[`http_reqs{name:${name}}`] = ['count>=0'];
  }
  return t;
}

export const SUMMARY_TREND_STATS = [
  'avg',
  'min',
  'med',
  'p(90)',
  'p(95)',
  'p(99)',
  'max',
];
// No `url` tag: /shifts/<id> would create one time series per shift, all kept in k6's memory. `name` groups them.
export const SYSTEM_TAGS = [
  'status',
  'method',
  'name',
  'group',
  'check',
  'error',
  'error_code',
  'scenario',
  'expected_response',
];

// ------------------------------------------------------------------------------------------------ accounts
// accounts.json is written by harness/run.mjs into the run's work directory (outside the repository, mode 0600) and
// mounted read-only into the k6 container. It holds the throwaway per-run seed password and the seeded test e-mails;
// it is never passed on a command line or in the container environment.
export function loadAccounts(openFn) {
  const file = env('ACCOUNTS_FILE', '/work/accounts.json');
  const a = JSON.parse(openFn(file));
  if (
    !a.password ||
    !Array.isArray(a.staff) ||
    !Array.isArray(a.managers) ||
    !a.origin
  )
    throw new Error('accounts file is incomplete');
  return a;
}

// ------------------------------------------------------------------------------------------------ client identity
/** A distinct client address per virtual user (CF-Connecting-IP, honoured only from the harness's TRUSTED_PROXY_CIDRS). */
export function ipFor(n) {
  const k = Math.max(1, Math.floor(n));
  return `10.${(k >> 16) & 255}.${(k >> 8) & 255}.${k & 255}`;
}
let setupIp = 200000;
export function nextSetupIp() {
  return ipFor(setupIp++);
}
export function vuIp(offset = 0) {
  return ipFor(offset + (exec.vu.idInTest || 1));
}

/** Cookies a response set, by name ({} when none). */
export function cookiesFrom(res, prev) {
  const out = Object.assign({}, prev || {});
  for (const [name, list] of Object.entries(res.cookies || {})) {
    if (list && list.length) {
      const c = list[0];
      // An expired / empty value is the server clearing the cookie.
      if (c.value === '' || (c.max_age !== undefined && c.max_age <= 0))
        delete out[name];
      else out[name] = c.value;
    }
  }
  return out;
}
/** The Cookie header a browser sends for `path`: the refresh cookie (rab_rt, Path=/rest/v1/auth) only to /auth/... */
export function cookieHeader(cookies, path) {
  return Object.entries(cookies)
    .filter(([name]) => !/rab_rt$/.test(name) || path.startsWith('auth/'))
    .map(([k, v]) => `${k}=${v}`)
    .join('; ');
}

const JSON_HDR = { 'content-type': 'application/json' };

/** Staff app sign-in (Bearer). Returns { bearer, refresh, ip } or throws (setup only). */
export function mobileLogin(
  base,
  email,
  password,
  ip,
  applicationTarget = 'staff_app',
) {
  const r = http.post(
    `${base}/auth/login`,
    JSON.stringify({ email, password, applicationTarget }),
    {
      headers: Object.assign(
        { 'x-client-platform': 'mobile', 'cf-connecting-ip': ip },
        JSON_HDR,
      ),
      tags: { name: 'setup login (mobile)' },
      jar: new http.CookieJar(),
    },
  );
  if (r.status !== 200) throw new Error(`mobile login -> ${r.status}`);
  return { bearer: r.json('accessToken'), refresh: r.json('refreshToken'), ip };
}

/**
 * Web console sign-in (cookie). A fresh cookie jar per login: a web login revokes the session whose cookie it is shown
 * (supersede), so reusing a jar would sign out the previous account. Returns { cookies, sid, org, ip }.
 * `present` (optional cookies) makes the login present an existing browser session, as the same browser would.
 */
export function webLogin(
  base,
  email,
  password,
  origin,
  ip,
  present,
  tagName = 'setup login (web)',
) {
  const headers = Object.assign({ origin, 'cf-connecting-ip': ip }, JSON_HDR);
  if (present) headers.cookie = cookieHeader(present, 'auth/login');
  const r = http.post(
    `${base}/auth/login`,
    JSON.stringify({ email, password }),
    { headers, tags: { name: tagName }, jar: new http.CookieJar() },
  );
  if (r.status !== 200) return { status: r.status };
  const cookies = cookiesFrom(r);
  const me = http.get(`${base}/auth/me`, {
    headers: {
      origin,
      cookie: cookieHeader(cookies, 'auth/me'),
      'cf-connecting-ip': ip,
    },
    tags: { name: 'GET /auth/me (after login)' },
    jar: new http.CookieJar(),
  });
  if (me.status !== 200) return { status: me.status };
  return {
    status: 200,
    cookies,
    sid: me.json('sessionId'),
    org: me.json('organisationId'),
    ip,
  };
}

/** Params for a web-console request: cookie + Origin + the session fencing header, exactly what rab-front sends. */
export function webParams(origin, s, path, name, extra) {
  const headers = {
    origin,
    cookie: cookieHeader(s.cookies, path),
    'x-crewflow-expected-session-id': s.sid,
    'cf-connecting-ip': s.ip,
  };
  return Object.assign(
    {
      headers,
      tags: { name },
      jar: new http.CookieJar(),
      responseType: 'none',
    },
    extra || {},
  );
}
/** Params for a mobile-app request: Bearer + x-client-platform. */
export function mobParams(s, name, extra, ip) {
  const headers = {
    authorization: `Bearer ${s.bearer}`,
    'x-client-platform': 'mobile',
    'cf-connecting-ip': ip || s.ip,
  };
  return Object.assign(
    {
      headers,
      tags: { name },
      jar: new http.CookieJar(),
      responseType: 'none',
    },
    extra || {},
  );
}
export function withJson(params) {
  params.headers = Object.assign({}, params.headers, JSON_HDR);
  return params;
}

/** A response is a JSON list of rows whichever envelope the endpoint uses ({data: [...]}, {items: [...]} or [...]). */
export function rowsOf(res) {
  let b;
  try {
    b = res.json();
  } catch (e) {
    return [];
  }
  if (Array.isArray(b)) return b;
  if (b && Array.isArray(b.data)) return b.data;
  if (b && Array.isArray(b.items)) return b.items;
  return [];
}

// ------------------------------------------------------------------------------------------------ summary
const f = (x, d = 1) =>
  x === undefined || x === null || Number.isNaN(x) ? '-' : Number(x).toFixed(d);

/** Per-endpoint numbers from a k6 summary (needs holdThresholds' no-op thresholds). */
export function endpointStats(metrics, endpoints) {
  const out = {};
  for (const name of endpoints) {
    const d = metrics[`http_req_duration{name:${name}}`],
      r = metrics[`http_reqs{name:${name}}`],
      e = metrics[`http_req_failed{name:${name}}`];
    if (!r || !r.values.count) {
      out[name] = { count: 0 };
      continue;
    }
    out[name] = {
      count: r.values.count,
      p50_ms: d.values.med,
      p95_ms: d.values['p(95)'],
      p99_ms: d.values['p(99)'],
      max_ms: d.values.max,
      error_rate: e ? e.values.rate : 0,
    };
  }
  return out;
}

function counterValue(m, name) {
  return m[name] ? m[name].values.count : 0;
}

/**
 * handleSummary for every script: text to stdout, and <RESULTS_DIR>/<LABEL>.json/.txt for harness/run.mjs, which adds
 * the database counters (statements and bytes per request) and judges the release gate across runs.
 */
export function summary(data, meta, endpoints) {
  const m = data.metrics;
  const dur = m.http_req_duration ? m.http_req_duration.values : {};
  const err = m.http_req_failed ? m.http_req_failed.values.rate : 0;
  const reqs = m.http_reqs ? m.http_reqs.values : { count: 0, rate: 0 };
  const correctness = {
    wrong_access: counterValue(m, 'correctness_wrong_access'),
    lost_action: counterValue(m, 'correctness_lost_action'),
    duplicate_effect: counterValue(m, 'correctness_duplicate_effect'),
    harness_gap: counterValue(m, 'harness_gap'),
  };
  const info = {};
  for (const [k, v] of Object.entries(m))
    if (k.startsWith('info_') && v.values && v.values.count !== undefined)
      info[k.slice(5)] = v.values.count;
  const checks = m.checks
    ? { passes: m.checks.values.passes, fails: m.checks.values.fails }
    : null;
  const correctnessOk = Object.values(correctness).every((x) => x === 0);
  const ok = passes(dur['p(95)'], dur['p(99)'], err) && correctnessOk;
  const eps = endpointStats(m, endpoints);
  const lines = [
    '',
    `================ ${meta.label}: ${meta.vus} users ================`,
    `  shape         ${meta.shape}`,
    `  requests      ${reqs.count}  (${f(reqs.rate)} req/s)`,
    `  latency       p50 ${f(dur.med)} ms   p95 ${f(dur['p(95)'])} ms   p99 ${f(dur['p(99)'])} ms   max ${f(dur.max)} ms`,
    `  errors        ${f(err * 100, 2)} %`,
    `  correctness   wrong access ${correctness.wrong_access}, lost actions ${correctness.lost_action}, duplicate effects ${correctness.duplicate_effect}, harness gaps ${correctness.harness_gap}`,
    `  criteria      p95 < ${CRITERIA.p95} ms, p99 < ${CRITERIA.p99} ms, errors < ${f(CRITERIA.err * 100, 2)} %, zero correctness failures`,
    `  VERDICT       ${ok ? 'PASS' : 'FAIL'}`,
    '',
    `  ${'endpoint'.padEnd(40)} ${'n'.padStart(6)} ${'p50'.padStart(7)} ${'p95'.padStart(7)} ${'p99'.padStart(7)} ${'err%'.padStart(6)}`,
  ];
  for (const [name, s] of Object.entries(eps)) {
    if (!s.count) continue;
    lines.push(
      `  ${name.slice(0, 40).padEnd(40)} ${String(s.count).padStart(6)} ${f(s.p50_ms).padStart(7)} ${f(s.p95_ms).padStart(7)} ${f(s.p99_ms).padStart(7)} ${f((s.error_rate || 0) * 100, 2).padStart(6)}`,
    );
  }
  if (Object.keys(info).length)
    lines.push('', `  observed      ${JSON.stringify(info)}`);
  const text = lines.join('\n') + '\n';
  const base = `${env('RESULTS_DIR', '/work/out')}/${meta.label}`;
  const json = {
    meta: Object.assign({}, meta, {
      finished_at: new Date().toISOString(),
      criteria: CRITERIA,
    }),
    result: {
      pass: ok,
      requests: reqs.count,
      rps: reqs.rate,
      p50_ms: dur.med,
      p95_ms: dur['p(95)'],
      p99_ms: dur['p(99)'],
      max_ms: dur.max,
      error_rate: err,
      correctness,
      observed: info,
      checks,
      endpoints: eps,
    },
  };
  return {
    stdout: text,
    [`${base}.txt`]: text,
    [`${base}.json`]: JSON.stringify(json, null, 2),
  };
}
