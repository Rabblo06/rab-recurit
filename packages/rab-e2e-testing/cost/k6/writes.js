/**
 * writes.js: the write path, each action with a correctness check. One iteration is one business cycle, driven through the
 * real clients' credentials (manager = web console cookie + Origin + fencing header; staff = staff app Bearer):
 *
 *   create + send   manager POST /shifts/with-offers (2 seats, offer to staff S1)
 *   accept          S1      POST /offers/:id/accept                 DUPLICATE TAP (two identical requests at once)
 *   approve         manager POST /offers/:id/confirm                DUPLICATE TAP
 *   send            manager POST /shifts/:id/offers  (to S2)        DUPLICATE TAP
 *   check-in        B       POST /attendance/check-in   (live booking, the venue's printed QR)   DUPLICATE TAP
 *   clock-in        B       POST /attendance/clock-in                DUPLICATE TAP
 *   clock-out       B       POST /attendance/clock-out               DUPLICATE TAP
 *   correction      manager POST /attendance/:id/correct (break minutes)
 *   payroll approve approver POST /payroll/records/:id/approve       DUPLICATE TAP (the second Internal Manager)
 *   cancel          manager POST /shifts/:id/cancel                  DUPLICATE TAP
 *
 * Correctness, counted in lib.js (every gated run must end at zero):
 *   lost committed action   a 2xx write whose effect is missing when the actor reads it back;
 *   duplicate effect        a duplicate tap that produced two effects (two offers to one person for one shift, two
 *                           attendance rows for one booking, ...); harness/verify-db.mjs re-checks the same invariants
 *                           in the database after the run;
 *   wrong access            a read-back that shows a row of another person or agency.
 * A duplicate tap is allowed to answer 2xx + 409 (the state machine refused the second) or 2xx + 2xx (an idempotent
 * repeat) as long as the read-back shows exactly one effect. An action that no tap could perform is counted in
 * write_action_failed (reported as an error by harness/run.mjs), never silently skipped.
 *
 * Data (WRITES_FILE, written by harness/run.mjs from the seed): the console agency's venue and job role ids, the staff
 * who receive offers (with their staff profile ids) and the live bookings whose clock-in window is open during the run,
 * each with the venue's QR token (signed by the harness exactly as the printed QR is; k6 never sees APP_SECRET).
 *
 * Env: BASE_URL, ACCOUNTS_FILE, WRITES_FILE, VUS (default 4), ITERATIONS (default: one per live booking), ITER_PAUSE,
 *      LABEL (writes), RESULTS_DIR, CORRECTION_REASON.
 */
import http from 'k6/http';
import { check, sleep } from 'k6';
import exec from 'k6/execution';
import { Counter } from 'k6/metrics';
import {
  env,
  envNum,
  targetUrl,
  loadAccounts,
  mobileLogin,
  webLogin,
  nextSetupIp,
  vuIp,
  webParams,
  mobParams,
  withJson,
  rowsOf,
  violation,
  touchCorrectness,
  CORRECTNESS_THRESHOLDS,
  SUMMARY_TREND_STATS,
  SYSTEM_TAGS,
  summary,
} from './lib.js';

const BASE = targetUrl('BASE_URL', 'http://127.0.0.1:3490/rest/v1');
const ACC = loadAccounts(open);
const W = JSON.parse(open(env('WRITES_FILE', '/work/writes.json')));
const VUS = envNum('VUS', 4);
const ITERATIONS = envNum('ITERATIONS', Math.max(1, W.bookings.length));
// Seconds between business cycles of one VU (the fault scenarios stretch the run over the fault window).
const ITER_PAUSE = envNum('ITER_PAUSE', 0);

export const ENDPOINTS = [
  'POST /shifts/with-offers',
  'POST /offers/:id/accept',
  'POST /offers/:id/confirm',
  'POST /shifts/:id/offers',
  'POST /attendance/check-in',
  'POST /attendance/clock-in',
  'POST /attendance/clock-out',
  'POST /attendance/:id/correct',
  'POST /payroll/records/:id/approve',
  'POST /shifts/:id/cancel',
  'GET /offers/mine',
  'GET /attendance/me/active',
  'GET /attendance/me/history',
  'GET /shifts/:id',
  'GET /payroll/records',
];

const actionFailed = new Counter('write_action_failed');
const actions = new Counter('write_actions');
const dupBothOk = new Counter('info_duplicate_tap_both_2xx');
// Per action, which duplicate taps were answered 2xx twice (an idempotent repeat; the read-backs decide if it was harmless).
const dupBothOkBy = {};
for (const n of ENDPOINTS.filter((e) => e.startsWith('POST ')))
  dupBothOkBy[n] = new Counter(
    `info_both_2xx_${n.slice(6).replace(/[^A-Za-z0-9]+/g, '_')}`,
  );
const correctionsDouble = new Counter('info_duplicate_correction_both_2xx');
const payrollSkipped = new Counter('info_payroll_no_pending_record');

const thresholds = Object.assign(
  { write_action_failed: ['count>=0'] },
  CORRECTNESS_THRESHOLDS,
);
for (const n of ENDPOINTS) {
  thresholds[`http_req_duration{name:${n}}`] = ['max>=0'];
  thresholds[`http_req_failed{name:${n}}`] = ['rate>=0'];
  thresholds[`http_reqs{name:${n}}`] = ['count>=0'];
}

export const options = {
  scenarios: {
    writes: {
      executor: 'shared-iterations',
      vus: VUS,
      iterations: ITERATIONS,
      maxDuration: env('MAX_DURATION', '20m'),
    },
  },
  thresholds,
  summaryTrendStats: SUMMARY_TREND_STATS,
  systemTags: SYSTEM_TAGS,
  userAgent: env('USER_AGENT', 'crewflow-k6-load-harness'),
};

// A duplicate tap's second answer may be a state-machine refusal; it is not an error of the run.
const DUP_EXPECTED = http.expectedStatuses({ min: 200, max: 299 }, 409, 422);
const ok2xx = (r) => r.status >= 200 && r.status < 300;

export function setup() {
  touchCorrectness();
  if (!W.venueIds.length || !W.jobRoleId || W.offerStaff.length < 2)
    throw new Error('WRITES_FILE lacks venues, a job role or two offer staff');
  const m = webLogin(
    BASE,
    W.managerEmail,
    ACC.password,
    ACC.origin,
    nextSetupIp(),
  );
  if (m.status !== 200) throw new Error(`manager web login -> ${m.status}`);
  const manager = { cookies: m.cookies, sid: m.sid, org: m.org };
  const staff = {};
  for (const s of W.offerStaff)
    staff[s.email] = Object.assign(
      mobileLogin(BASE, s.email, ACC.password, nextSetupIp()),
      { profile: s.staffProfileId },
    );
  for (const b of W.bookings)
    if (!staff[b.email])
      staff[b.email] = mobileLogin(BASE, b.email, ACC.password, nextSetupIp());
  // Payroll approval is the second Internal Manager's (owner decision 5, maker-checker: the CEO who prepares payroll does
  // not approve it); harness/seed-approver.ts creates that person. Records waiting for approval (the seed leaves the last
  // 14 days pending), one per iteration.
  const ap = W.payrollApprover
    ? webLogin(
        BASE,
        W.payrollApprover.email,
        W.payrollApprover.password,
        ACC.origin,
        nextSetupIp(),
      )
    : null;
  if (ap && ap.status !== 200)
    throw new Error(`payroll approver web login -> ${ap.status}`);
  const approver = ap
    ? { cookies: ap.cookies, sid: ap.sid, org: ap.org }
    : manager;
  const pending = [];
  for (let page = 1; page <= 10 && pending.length < ITERATIONS; page++) {
    const r = http.get(
      `${BASE}/payroll/records?status=pending_approval&limit=50&page=${page}`,
      webParams(
        ACC.origin,
        Object.assign({ ip: nextSetupIp() }, approver),
        'payroll/records',
        'setup payroll records',
        { responseType: 'text' },
      ),
    );
    const rows = rowsOf(r);
    pending.push(...rows.map((x) => x.id));
    if (rows.length < 50) break;
  }
  return { manager, approver, staff, pending };
}

function mgr(data) {
  return { cookies: data.manager.cookies, sid: data.manager.sid, ip: vuIp() };
}
const wp = (s, path, name, extra) =>
  withJson(
    webParams(
      ACC.origin,
      s,
      path,
      name,
      Object.assign({ responseType: 'text' }, extra || {}),
    ),
  );
const mp = (s, name, extra) =>
  withJson(
    mobParams(s, name, Object.assign({ responseType: 'text' }, extra || {})),
  );

/** Two identical requests at the same instant (a double tap). Returns [responses, number of 2xx]. */
function dupTap(method, url, body, params) {
  const p = Object.assign({}, params, { responseCallback: DUP_EXPECTED });
  const rs = http.batch([
    [method, url, body, p],
    [method, url, body, p],
  ]);
  const n = rs.filter(ok2xx).length;
  if (n === 2) {
    dupBothOk.add(1);
    if (dupBothOkBy[params.tags.name]) dupBothOkBy[params.tags.name].add(1);
  }
  return [rs, n];
}
function act(name, n) {
  actions.add(1, { action: name });
  if (n === 0) {
    actionFailed.add(1, { action: name });
    return false;
  }
  return true;
}
function myOffer(s, offerId) {
  const r = http.get(
    `${BASE}/offers/mine?scope=all`,
    mp(s, 'GET /offers/mine'),
  );
  const rows = rowsOf(r).filter((o) => o.id === offerId);
  return { status: r.status, rows };
}
function iso(ms) {
  return new Date(Math.floor(ms / 900_000) * 900_000).toISOString();
}

export default function (data) {
  const i = exec.scenario.iterationInTest;
  const m = mgr(data);
  const s1 = data.staff[W.offerStaff[(2 * i) % W.offerStaff.length].email];
  const s2 = data.staff[W.offerStaff[(2 * i + 1) % W.offerStaff.length].email];
  const start = Date.now() + (10 + (i % 20)) * 86400_000 + (i % 24) * 3600_000;

  // ---- create + send --------------------------------------------------------------------------------------------
  const create = http.post(
    `${BASE}/shifts/with-offers`,
    JSON.stringify({
      venueId: W.venueIds[i % W.venueIds.length],
      jobRoleId: W.jobRoleId,
      startsAt: iso(start),
      endsAt: iso(start + 6 * 3600_000),
      requiredCount: 2,
      notes: 'k6 load harness',
      staffProfileIds: [s1.profile],
      expiresInHours: 48,
    }),
    wp(m, 'shifts/with-offers', 'POST /shifts/with-offers'),
  );
  check(create, { 'create+send 2xx': ok2xx });
  if (!act('create+send', ok2xx(create) ? 1 : 0)) return;
  const shiftId = create.json('shiftId');
  const offerId = (create.json('results') || [])
    .filter((x) => x.ok && x.staffProfileId === s1.profile)
    .map((x) => x.offerId)[0];
  if (!shiftId || !offerId) {
    violation(
      'lost_action',
      'create+send answered 2xx without the shift or the offer',
    );
    return;
  }
  let seen = myOffer(s1, offerId);
  if (seen.rows.length !== 1)
    violation(
      seen.rows.length ? 'duplicate_effect' : 'lost_action',
      `offer read-back after create+send: ${seen.rows.length} rows`,
    );

  // ---- accept (S1, duplicate tap) ---------------------------------------------------------------------------------
  let [, n] = dupTap(
    'POST',
    `${BASE}/offers/${offerId}/accept`,
    '{}',
    mp(s1, 'POST /offers/:id/accept'),
  );
  if (act('accept', n)) {
    seen = myOffer(s1, offerId);
    if (seen.rows.length > 1)
      violation('duplicate_effect', 'accept: the offer is listed twice');
    else if (
      !seen.rows.length ||
      !/accept|confirm/i.test(String(seen.rows[0].status))
    )
      violation(
        'lost_action',
        `accept answered 2xx, read-back status ${seen.rows[0] && seen.rows[0].status}`,
      );
  }

  // ---- approve (manager confirm, duplicate tap) -------------------------------------------------------------------
  [, n] = dupTap(
    'POST',
    `${BASE}/offers/${offerId}/confirm`,
    '{}',
    wp(m, `offers/${offerId}/confirm`, 'POST /offers/:id/confirm'),
  );
  if (act('approve', n)) {
    seen = myOffer(s1, offerId);
    if (!seen.rows.length || !/confirm/i.test(String(seen.rows[0].status)))
      violation(
        'lost_action',
        `confirm answered 2xx, read-back status ${seen.rows[0] && seen.rows[0].status}`,
      );
  }

  // ---- send (to S2, duplicate tap): at most one live offer for S2 on this shift ----------------------------------
  let rs;
  [rs, n] = dupTap(
    'POST',
    `${BASE}/shifts/${shiftId}/offers`,
    JSON.stringify({ staffProfileId: s2.profile, expiresInHours: 48 }),
    wp(m, `shifts/${shiftId}/offers`, 'POST /shifts/:id/offers'),
  );
  if (act('send', n)) {
    const ids = rs
      .filter(ok2xx)
      .map((r) => {
        try {
          return r.json('id') || r.json('offerId');
        } catch (e) {
          return null;
        }
      })
      .filter(Boolean);
    if (new Set(ids).size > 1)
      violation(
        'duplicate_effect',
        'send: two different offers for one person and shift',
      );
    const r = http.get(
      `${BASE}/offers/mine?scope=current`,
      mp(s2, 'GET /offers/mine'),
    );
    const forShift = rowsOf(r).filter(
      (o) => (o.shiftId || (o.shift && o.shift.id)) === shiftId,
    );
    if (forShift.length > 1)
      violation(
        'duplicate_effect',
        `send: ${forShift.length} live offers for one person and shift`,
      );
    if (!forShift.length)
      violation(
        'lost_action',
        'send answered 2xx, the offer is missing from the staff app',
      );
  }

  // ---- check-in / clock-in / clock-out (live booking B) ------------------------------------------------------------
  const b = W.bookings[i];
  let attendanceId = null;
  if (!b) {
    violation('harness_gap', 'no live booking left for this iteration');
  } else {
    const sb = data.staff[b.email];
    const body = JSON.stringify({ shiftId: b.shiftId, qrToken: b.qrToken });
    [, n] = dupTap(
      'POST',
      `${BASE}/attendance/check-in`,
      body,
      mp(sb, 'POST /attendance/check-in'),
    );
    act('check-in', n);
    [, n] = dupTap(
      'POST',
      `${BASE}/attendance/clock-in`,
      body,
      mp(sb, 'POST /attendance/clock-in'),
    );
    if (act('clock-in', n)) {
      const a = http.get(
        `${BASE}/attendance/me/active`,
        mp(sb, 'GET /attendance/me/active'),
      );
      let active = null;
      try {
        active = a.json('attendance') || a.json();
      } catch (e) {
        active = null;
      }
      if (!active || !active.id)
        violation(
          'lost_action',
          'clock-in answered 2xx, no active attendance on read-back',
        );
      else attendanceId = active.id;
    }
    sleep(1);
    [, n] = dupTap(
      'POST',
      `${BASE}/attendance/clock-out`,
      JSON.stringify({ qrToken: b.qrToken }),
      mp(sb, 'POST /attendance/clock-out'),
    );
    if (act('clock-out', n)) {
      const a = http.get(
        `${BASE}/attendance/me/active`,
        mp(sb, 'GET /attendance/me/active'),
      );
      let active = null;
      try {
        active = a.json('attendance');
      } catch (e) {
        active = null;
      }
      if (active && active.id === attendanceId)
        violation(
          'lost_action',
          'clock-out answered 2xx, the attendance is still active',
        );
      const h = http.get(
        `${BASE}/attendance/me/history?limit=50`,
        mp(sb, 'GET /attendance/me/history'),
      );
      const rows = rowsOf(h).filter(
        (x) => (x.shiftId || (x.shift && x.shift.id)) === b.shiftId,
      );
      if (rows.length > 1)
        violation(
          'duplicate_effect',
          `clock-in/out: ${rows.length} attendance rows for one booking`,
        );
      if (!rows.length)
        violation(
          'lost_action',
          'clock-out answered 2xx, the booking has no attendance in history',
        );
      if (!attendanceId && rows.length)
        attendanceId = rows[0].attendanceId || rows[0].id;
    }
  }

  // ---- correction (manager) ---------------------------------------------------------------------------------------
  if (attendanceId) {
    const body = JSON.stringify({
      field: 'breakMinutes',
      newValue: '15',
      reason: env(
        'CORRECTION_REASON',
        'Load harness correction: break taken but not recorded',
      ),
    });
    [, n] = dupTap(
      'POST',
      `${BASE}/attendance/${attendanceId}/correct`,
      body,
      wp(
        m,
        `attendance/${attendanceId}/correct`,
        'POST /attendance/:id/correct',
      ),
    );
    if (n === 2) correctionsDouble.add(1);
    act('correction', n);
  }

  // ---- payroll approval (duplicate tap) ---------------------------------------------------------------------------
  const rec = data.pending[i];
  if (!rec) payrollSkipped.add(1);
  else {
    const pa = {
      cookies: data.approver.cookies,
      sid: data.approver.sid,
      ip: vuIp(500),
    };
    [rs, n] = dupTap(
      'POST',
      `${BASE}/payroll/records/${rec}/approve`,
      '{}',
      wp(
        pa,
        `payroll/records/${rec}/approve`,
        'POST /payroll/records/:id/approve',
      ),
    );
    if (act('payroll-approve', n)) {
      const st = rs.filter(ok2xx).map((r) => {
        try {
          return r.json('status');
        } catch (e) {
          return null;
        }
      });
      if (st.some((x) => x && x !== 'approved'))
        violation(
          'lost_action',
          `payroll approve answered 2xx with status ${st.join(',')}`,
        );
    }
  }

  // ---- cancel (duplicate tap) -------------------------------------------------------------------------------------
  [, n] = dupTap(
    'POST',
    `${BASE}/shifts/${shiftId}/cancel`,
    JSON.stringify({
      reason: 'Load harness: cancelled after the write checks',
    }),
    wp(m, `shifts/${shiftId}/cancel`, 'POST /shifts/:id/cancel'),
  );
  if (act('cancel', n)) {
    const g = http.get(
      `${BASE}/shifts/${shiftId}`,
      wp(m, `shifts/${shiftId}`, 'GET /shifts/:id'),
    );
    let status = null;
    try {
      status = g.json('status');
    } catch (e) {
      status = null;
    }
    if (status !== 'cancelled')
      violation(
        'lost_action',
        `cancel answered 2xx, read-back status ${status}`,
      );
  }
  if (ITER_PAUSE > 0) sleep(ITER_PAUSE);
}

export function handleSummary(data) {
  const m = data.metrics;
  const out = summary(
    data,
    {
      label: env('LABEL', 'writes'),
      script: 'writes.js',
      vus: VUS,
      shape: `${ITERATIONS} business cycles over ${VUS} VUs`,
      iterations: ITERATIONS,
    },
    ENDPOINTS,
  );
  // write_action_failed / write_actions travel in the JSON for run.mjs.
  const key = Object.keys(out).find((k) => k.endsWith('.json'));
  const j = JSON.parse(out[key]);
  j.result.write_actions = m.write_actions ? m.write_actions.values.count : 0;
  j.result.write_action_failed = m.write_action_failed
    ? m.write_action_failed.values.count
    : 0;
  out[key] = JSON.stringify(j, null, 2);
  return out;
}
