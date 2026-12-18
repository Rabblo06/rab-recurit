/**
 * isolation.js: two agencies on one stack, under background load, with three race scenarios. Every check here is a
 * correctness check (lib.js wrong_access); latency is reported but the gate for this script is correctness only plus
 * the usual error rate.
 *
 *  switch    An agency switch while a request is still running. The console signs in to agency 1, fires a list request,
 *            and WHILE it runs the same browser signs in to agency 2 (presenting agency 1's cookie, which supersedes it).
 *              - the in-flight response is agency 1's rows or a 401, never a row of agency 2;
 *              - agency 2's session sees none of agency 1's rows;
 *              - a request carrying agency 2's cookie but the fencing header of agency 1's session (a stale tab) is 401;
 *              - agency 1's superseded cookie is refused (401) on its next use.
 *  cross     Agency 2's manager probes agency 1's ids: GET / cancel a shift, GET a staff profile. Each must be 404 (a 403 or
 *            a 2xx is wrong access), the cancel must have no effect (agency 1 still sees the shift unchanged), and agency
 *            2's lists contain no agency 1 id.
 *  revoke    Revocation seen by ANOTHER API replica: sign in on replica A, use the session on replica B, sign out on A,
 *            and the very next request on B must be 401 (staff app Bearer and console cookie).
 *  background  The read journey (journey.js) at BG_VUS users, so the races above happen on a busy server.
 *
 * Env: BASE_URL (replica A), BASE_URL_B (replica B), ACCOUNTS_FILE, ISOLATION_FILE, DURATION (2m), SWITCH_VUS (2),
 *      CROSS_VUS (2), REVOKE_VUS (2), BG_VUS (20), PACE (seconds between iterations, 5), LABEL (isolation), RESULTS_DIR.
 */
import http from 'k6/http';
import { check, sleep } from 'k6';
import exec from 'k6/execution';
import { Counter } from 'k6/metrics';
import * as journey from './journey.js';
import {
  env,
  envNum,
  targetUrl,
  loadAccounts,
  webLogin,
  mobileLogin,
  nextSetupIp,
  vuIp,
  webParams,
  mobParams,
  withJson,
  rowsOf,
  cookiesFrom,
  cookieHeader,
  violation,
  touchCorrectness,
  CORRECTNESS_THRESHOLDS,
  SUMMARY_TREND_STATS,
  SYSTEM_TAGS,
  summary,
  randBetween,
} from './lib.js';

const A = targetUrl('BASE_URL', 'http://127.0.0.1:3490/rest/v1');
const B = targetUrl('BASE_URL_B', 'http://127.0.0.1:3491/rest/v1');
const ACC = loadAccounts(open);
const ISO = JSON.parse(open(env('ISOLATION_FILE', '/work/isolation.json')));
const DURATION = env('DURATION', '2m');
const PACE = envNum('PACE', 5);

export const ENDPOINTS = journey.ENDPOINTS.concat([
  'switch: in-flight GET /shifts',
  'switch: login agency 2',
  'switch: GET /shifts (agency 2)',
  'switch: stale fencing header',
  'switch: superseded cookie',
  'cross: GET /shifts/:id',
  'cross: POST /shifts/:id/cancel',
  'cross: GET /staff/:id',
  'cross: lists',
  'revoke: login on A',
  'revoke: use on B',
  'revoke: logout on A',
  'revoke: next request on B',
]);

const throttled = new Counter('info_login_throttled');
const switchRaces = new Counter('info_switch_inflight_answered_200');

const thresholds = Object.assign({}, CORRECTNESS_THRESHOLDS);
for (const n of ENDPOINTS) {
  thresholds[`http_req_duration{name:${n}}`] = ['max>=0'];
  thresholds[`http_req_failed{name:${n}}`] = ['rate>=0'];
  thresholds[`http_reqs{name:${n}}`] = ['count>=0'];
}
const scn = (exec_, vus) => ({
  executor: 'constant-vus',
  exec: exec_,
  vus,
  duration: DURATION,
  gracefulStop: '30s',
});
export const options = {
  scenarios: {
    switch: scn('agencySwitch', envNum('SWITCH_VUS', 2)),
    cross: scn('crossTenant', envNum('CROSS_VUS', 2)),
    revoke: scn('revokeAcrossReplicas', envNum('REVOKE_VUS', 2)),
    background: scn('background', envNum('BG_VUS', 20)),
  },
  thresholds,
  summaryTrendStats: SUMMARY_TREND_STATS,
  systemTags: SYSTEM_TAGS,
  userAgent: env('USER_AGENT', 'crewflow-k6-load-harness'),
};

const EXPECT = (...codes) => http.expectedStatuses(...codes);
const a1Venues = new Set(ISO.a1.venueIds);
const a1Staff = new Set(ISO.a1.staffProfileIds);
const a1Shifts = new Set(ISO.a1.shiftIds);

/**
 * The per-IP login throttle (5 / min per client address) stays on. A race VU signs in every few seconds, so it rotates over
 * eight addresses of its own (a successful sign-in clears that address's login buckets and marks it known); the throttle
 * is still counted (info_login_throttled) if it fires.
 */
function loginIp(base) {
  return vuIp(base * 10 + 2000 * (exec.vu.iterationInScenario % 8));
}

export function setup() {
  touchCorrectness();
  if (
    !ISO.a1.shiftIds.length ||
    !ISO.a1.venueIds.length ||
    !ISO.a1.staffProfileIds.length
  )
    throw new Error('ISOLATION_FILE lacks agency 1 ids');
  const a2 = webLogin(
    A,
    ISO.a2.managerEmail,
    ACC.password,
    ACC.origin,
    nextSetupIp(),
  );
  const a1 = webLogin(
    A,
    ISO.a1.managerEmail,
    ACC.password,
    ACC.origin,
    nextSetupIp(),
  );
  if (a2.status !== 200 || a1.status !== 200)
    throw new Error('agency manager login failed');
  if (a1.org === a2.org)
    throw new Error('the two agency managers belong to the same organisation');
  return Object.assign(journey.setup(), {
    a1: { cookies: a1.cookies, sid: a1.sid, org: a1.org },
    a2: { cookies: a2.cookies, sid: a2.sid, org: a2.org },
  });
}

export function background(data) {
  journey.default(data);
}

function venueOf(row) {
  return row.venueId || (row.venue && row.venue.id) || null;
}

// ---------------------------------------------------------------------------------------------------- switch
export function agencySwitch(data) {
  const ip = loginIp(1000);
  const one = webLogin(
    A,
    ISO.a1.managerEmail,
    ACC.password,
    ACC.origin,
    ip,
    null,
    'switch: login agency 1',
  );
  if (one.status === 429) {
    throttled.add(1);
    sleep(PACE * 2);
    return;
  }
  if (one.status !== 200) {
    check(one, { 'switch: agency 1 login 200': () => false });
    sleep(PACE);
    return;
  }
  const s1 = { cookies: one.cookies, sid: one.sid, ip };
  const inflight = [
    'GET',
    `${A}/shifts?limit=200`,
    null,
    webParams(ACC.origin, s1, 'shifts', 'switch: in-flight GET /shifts', {
      responseType: 'text',
      responseCallback: EXPECT(200, 401),
    }),
  ];
  const login2 = [
    'POST',
    `${A}/auth/login`,
    JSON.stringify({ email: ISO.a2.managerEmail, password: ACC.password }),
    {
      headers: {
        origin: ACC.origin,
        'content-type': 'application/json',
        cookie: cookieHeader(s1.cookies, 'auth/login'),
        'cf-connecting-ip': ip,
      },
      tags: { name: 'switch: login agency 2' },
      jar: new http.CookieJar(),
      responseCallback: EXPECT(200, 429),
    },
  ];
  const [r0, r1] = http.batch([inflight, login2]);
  if (r0.status === 200) {
    switchRaces.add(1);
    const foreign = rowsOf(r0).filter(
      (x) => venueOf(x) && !a1Venues.has(venueOf(x)),
    );
    if (foreign.length)
      violation(
        'wrong_access',
        `switch: the in-flight agency 1 request returned ${foreign.length} rows of another agency`,
      );
  }
  if (r1.status === 429) {
    throttled.add(1);
    sleep(PACE * 2);
    return;
  }
  if (r1.status !== 200) return;
  const c2 = cookiesFrom(r1);
  const me2 = http.get(`${A}/auth/me`, {
    headers: {
      origin: ACC.origin,
      cookie: cookieHeader(c2, 'auth/me'),
      'cf-connecting-ip': ip,
    },
    tags: { name: 'GET /auth/me (after login)' },
    jar: new http.CookieJar(),
  });
  if (me2.status !== 200) return;
  if (me2.json('organisationId') === one.org)
    violation(
      'wrong_access',
      'switch: the agency 2 sign-in resolved to agency 1',
    );
  const s2 = { cookies: c2, sid: me2.json('sessionId'), ip };
  const l2 = http.get(
    `${A}/shifts?limit=200`,
    webParams(ACC.origin, s2, 'shifts', 'switch: GET /shifts (agency 2)', {
      responseType: 'text',
    }),
  );
  const leaked = rowsOf(l2).filter(
    (x) => a1Venues.has(venueOf(x)) || a1Shifts.has(x.id),
  );
  if (leaked.length)
    violation(
      'wrong_access',
      `switch: agency 2 sees ${leaked.length} rows of agency 1`,
    );
  // A stale tab: agency 2's cookie, but the fencing header still names agency 1's session.
  const stale = http.get(
    `${A}/shifts?limit=20`,
    webParams(
      ACC.origin,
      { cookies: c2, sid: s1.sid, ip },
      'shifts',
      'switch: stale fencing header',
      { responseCallback: EXPECT(401) },
    ),
  );
  if (stale.status !== 401)
    violation(
      'wrong_access',
      `switch: a request fenced to the previous session answered ${stale.status}`,
    );
  // Agency 1's cookie was presented to the agency 2 sign-in, which supersedes it (owner decision 2026-10-15).
  const old = http.get(
    `${B}/auth/me`,
    webParams(ACC.origin, s1, 'auth/me', 'switch: superseded cookie', {
      responseCallback: EXPECT(401),
    }),
  );
  if (old.status !== 401)
    violation(
      'wrong_access',
      `switch: the superseded agency 1 session still answered ${old.status} (on replica B)`,
    );
  http.post(
    `${A}/auth/logout`,
    '{}',
    withJson(
      webParams(ACC.origin, s2, 'auth/logout', 'logout', {
        responseCallback: EXPECT(204, 200),
      }),
    ),
  );
  sleep(randBetween(PACE * 0.8, PACE * 1.2));
}

// ---------------------------------------------------------------------------------------------------- cross
export function crossTenant(data) {
  const s2 = { cookies: data.a2.cookies, sid: data.a2.sid, ip: vuIp(2000) };
  const s1 = { cookies: data.a1.cookies, sid: data.a1.sid, ip: vuIp(3000) };
  const shift =
    ISO.a1.shiftIds[Math.floor(Math.random() * ISO.a1.shiftIds.length)];
  const staffId =
    ISO.a1.staffProfileIds[
      Math.floor(Math.random() * ISO.a1.staffProfileIds.length)
    ];
  const expect404 = (r, what) => {
    if (r.status !== 404)
      violation(
        'wrong_access',
        `cross: ${what} on another agency's id answered ${r.status} (must be 404)`,
      );
  };
  expect404(
    http.get(
      `${A}/shifts/${shift}`,
      webParams(ACC.origin, s2, 'shifts', 'cross: GET /shifts/:id', {
        responseCallback: EXPECT(404),
      }),
    ),
    'GET /shifts/:id',
  );
  expect404(
    http.get(
      `${B}/staff/${staffId}`,
      webParams(ACC.origin, s2, 'staff', 'cross: GET /staff/:id', {
        responseCallback: EXPECT(404),
      }),
    ),
    'GET /staff/:id',
  );
  const before = http.get(
    `${A}/shifts/${shift}`,
    webParams(ACC.origin, s1, 'shifts', 'GET /shifts', {
      responseType: 'text',
    }),
  );
  const c = http.post(
    `${B}/shifts/${shift}/cancel`,
    JSON.stringify({ reason: 'cross-agency probe' }),
    withJson(
      webParams(ACC.origin, s2, 'shifts', 'cross: POST /shifts/:id/cancel', {
        responseCallback: EXPECT(404),
      }),
    ),
  );
  expect404(c, 'POST /shifts/:id/cancel');
  const after = http.get(
    `${A}/shifts/${shift}`,
    webParams(ACC.origin, s1, 'shifts', 'GET /shifts', {
      responseType: 'text',
    }),
  );
  if (
    before.status === 200 &&
    after.status === 200 &&
    before.json('status') !== after.json('status') &&
    after.json('status') === 'cancelled'
  ) {
    violation(
      'wrong_access',
      'cross: another agency cancelled an agency 1 shift',
    );
  }
  const lists = http.batch([
    [
      'GET',
      `${A}/shifts?limit=200`,
      null,
      webParams(ACC.origin, s2, 'shifts', 'cross: lists', {
        responseType: 'text',
      }),
    ],
    [
      'GET',
      `${B}/staff?limit=50`,
      null,
      webParams(ACC.origin, s2, 'staff', 'cross: lists', {
        responseType: 'text',
      }),
    ],
    [
      'GET',
      `${A}/offers?limit=50`,
      null,
      webParams(ACC.origin, s2, 'offers', 'cross: lists', {
        responseType: 'text',
      }),
    ],
  ]);
  for (const r of lists) {
    const bad = rowsOf(r).filter(
      (x) =>
        a1Shifts.has(x.id) ||
        a1Staff.has(x.id) ||
        a1Venues.has(venueOf(x)) ||
        a1Shifts.has(x.shiftId),
    );
    if (bad.length)
      violation(
        'wrong_access',
        `cross: an agency 2 list holds ${bad.length} agency 1 rows`,
      );
  }
  sleep(randBetween(PACE * 0.4, PACE * 0.8));
}

// ---------------------------------------------------------------------------------------------------- revoke
export function revokeAcrossReplicas() {
  const ip = loginIp(4000);
  // Staff app (Bearer). A dedicated account per VU, so the per-account sign-in limit is not what is measured.
  const email =
    ISO.revokeStaff[(exec.vu.idInTest - 1) % ISO.revokeStaff.length];
  let mob;
  try {
    mob = mobileLogin(A, email, ACC.password, ip);
  } catch (e) {
    throttled.add(1);
    sleep(PACE * 2);
    return;
  }
  const useB = http.get(`${B}/auth/me`, mobParams(mob, 'revoke: use on B'));
  check(useB, {
    'revoke: session usable on B before logout': (r) => r.status === 200,
  });
  const out = http.post(
    `${A}/auth/logout`,
    JSON.stringify({ refreshToken: mob.refresh }),
    withJson(
      mobParams(mob, 'revoke: logout on A', {
        responseCallback: EXPECT(204, 200),
      }),
    ),
  );
  if (out.status === 204 || out.status === 200) {
    const next = http.get(
      `${B}/auth/me`,
      mobParams(mob, 'revoke: next request on B', {
        responseCallback: EXPECT(401),
      }),
    );
    if (next.status !== 401)
      violation(
        'wrong_access',
        `revoke: replica B accepted a Bearer session signed out on replica A (${next.status})`,
      );
  }
  // Web console (cookie).
  const web = webLogin(
    A,
    ISO.revokeManagerEmail,
    ACC.password,
    ACC.origin,
    ip,
    null,
    'revoke: login on A',
  );
  if (web.status === 429) {
    throttled.add(1);
    sleep(PACE * 2);
    return;
  }
  if (web.status === 200) {
    const s = { cookies: web.cookies, sid: web.sid, ip };
    check(
      http.get(
        `${B}/auth/me`,
        webParams(ACC.origin, s, 'auth/me', 'revoke: use on B'),
      ),
      { 'revoke: cookie usable on B before logout': (r) => r.status === 200 },
    );
    const lo = http.post(
      `${A}/auth/logout`,
      '{}',
      withJson(
        webParams(ACC.origin, s, 'auth/logout', 'revoke: logout on A', {
          responseCallback: EXPECT(204, 200),
        }),
      ),
    );
    if (lo.status === 204 || lo.status === 200) {
      const next = http.get(
        `${B}/auth/me`,
        webParams(ACC.origin, s, 'auth/me', 'revoke: next request on B', {
          responseCallback: EXPECT(401),
        }),
      );
      if (next.status !== 401)
        violation(
          'wrong_access',
          `revoke: replica B accepted a cookie session signed out on replica A (${next.status})`,
        );
    }
  }
  sleep(randBetween(PACE * 0.8, PACE * 1.2));
}

export function handleSummary(data) {
  return summary(
    data,
    {
      label: env('LABEL', 'isolation'),
      script: 'isolation.js',
      vus: envNum('BG_VUS', 20),
      shape: `${DURATION}: switch / cross / revoke races under ${envNum('BG_VUS', 20)} background users, two API replicas`,
    },
    ENDPOINTS,
  );
}
