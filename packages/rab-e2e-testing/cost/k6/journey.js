/**
 * journey.js: what ONE real Crewflow user does with the app open (closed model: 1 VU = 1 person). Adapted from the owner's
 * 2026-12-15 journey (loadtest/PROFILE.md: built from the apps' own polling code, no production logs exist).
 *
 *  - 80 % staff on the phone app (rab-mobile app_shell.dart, notifications_provider.dart), MOBILE BEARER journey:
 *      open app -> auth/me + offers/mine?scope=all + attendance/me/active + notifications/unread-count (together);
 *      while on screen: every 30 s +-20 % offers/mine?scope=current + attendance/me/active (reconcile),
 *      every 60 s notifications/unread-count; sometimes opens history or the notification list.
 *  - 20 % managers on the web console (rab-front UpNext.tsx, NotificationBell.tsx, Offers.tsx), WEB COOKIE journey:
 *      the real session cookie from POST /auth/login, the trusted Origin on every request (the server refuses an unsafe
 *      cookie request without it) and the X-Crewflow-Expected-Session-Id fencing header rab-front's api.ts attaches;
 *      open dashboard -> auth/me + auth/capabilities + shifts + venues + offers + shifts/requests + payroll/period +
 *      unread-count; while the tab is visible: offers every 30 s, shifts / requests / payroll / bell every 60 s;
 *      every 20-60 s a click to another screen (staff, members, search, profile, shifts, offers).
 *  Reads only. Writes are writes.js.
 *
 * Sessions: one sign-in per test account in setup(), shared by the VUs that use it (signing in hundreds of times would
 * measure the password hash, not the app). TOKENS_FILE (age-sessions.mjs) replaces them with aged sessions: the same
 * accounts, but sessions that have already been refreshed N times through the real API.
 */
import http from 'k6/http';
import { check, sleep } from 'k6';
import {
  randBetween,
  pickWeighted,
  retag,
  targetUrl,
  loadAccounts,
  mobileLogin,
  webLogin,
  nextSetupIp,
  vuIp,
  webParams,
  mobParams,
  env,
  touchCorrectness,
  violation,
} from './lib.js';

const BASE = targetUrl('BASE_URL', 'http://127.0.0.1:3490/rest/v1');
const ACC = loadAccounts(open);
const PRE_TOKENS = env('TOKENS_FILE', '') ? open(env('TOKENS_FILE', '')) : '';

export const ENDPOINTS = [
  'GET /auth/me',
  'GET /offers/mine',
  'GET /attendance/me/active',
  'GET /notifications/unread-count',
  'GET /notifications',
  'GET /attendance/me/history',
  'GET /auth/capabilities',
  'GET /shifts',
  'GET /venues',
  'GET /offers',
  'GET /shifts/requests',
  'GET /payroll/period',
  'GET /staff',
  'GET /members',
  'GET /search',
  'GET /profile',
];

const month = new Date().toISOString().slice(0, 7);

/** Signs in every staff account (mobile) and every manager account (web cookie) once. */
export function setup() {
  touchCorrectness();
  if (PRE_TOKENS) {
    const t = JSON.parse(PRE_TOKENS);
    if (!t.staff.length || !t.managers.length)
      throw new Error('TOKENS_FILE holds no sessions');
    return t;
  }
  const staff = ACC.staff.map((e) =>
    mobileLogin(BASE, e, ACC.password, nextSetupIp()),
  );
  const managers = [];
  for (const e of ACC.managers) {
    const s = webLogin(BASE, e, ACC.password, ACC.origin, nextSetupIp());
    if (s.status !== 200)
      throw new Error(`web login for a manager account -> ${s.status}`);
    managers.push({ cookies: s.cookies, sid: s.sid, org: s.org });
  }
  return { staff, managers };
}

function get(path, name, params) {
  const r = http.get(`${BASE}/${path}`, params);
  check(r, { [`${name} 200`]: (x) => x.status === 200 });
  return r;
}

/** Stay on screen for `secs`, firing each poll on its own timer (+-20 % jitter, like PollScheduler). */
export function onScreen(secs, polls) {
  const end = Date.now() + secs * 1000;
  const next = polls.map(
    (p) => Date.now() + p.every * 1000 * randBetween(0.8, 1.2),
  );
  for (;;) {
    const i = next.indexOf(Math.min(...next));
    const wait = Math.min(next[i], end) - Date.now();
    if (wait > 0) {
      sleep(wait / 1000);
      retag();
    }
    if (Date.now() >= end) return;
    polls[i].run();
    next[i] = Date.now() + polls[i].every * 1000 * randBetween(0.8, 1.2);
  }
}

/** The staff app's opening burst; returns the responses. */
export function staffOpenApp(base, s, ip, tags) {
  const p = (path, name) => [
    'GET',
    `${base}/${path}`,
    null,
    mobParams(s, name, { tags: Object.assign({ name }, tags || {}) }, ip),
  ];
  const rs = http.batch([
    p('auth/me', 'GET /auth/me'),
    p('offers/mine?scope=all', 'GET /offers/mine'),
    p('attendance/me/active', 'GET /attendance/me/active'),
    p('notifications/unread-count', 'GET /notifications/unread-count'),
  ]);
  rs.forEach((r) => check(r, { 'staff open 200': (x) => x.status === 200 }));
  return rs;
}

export function staffPolls(base, s, ip) {
  const g = (path, name) => get(path, name, mobParams(s, name, null, ip));
  return [
    {
      every: 30,
      run() {
        g('offers/mine?scope=current', 'GET /offers/mine');
        g('attendance/me/active', 'GET /attendance/me/active');
      },
    },
    {
      every: 60,
      run() {
        g('notifications/unread-count', 'GET /notifications/unread-count');
      },
    },
  ];
}

function staffSession(data) {
  const s = data.staff[(__VU - 1) % data.staff.length];
  const ip = vuIp();
  staffOpenApp(BASE, s, ip);
  const polls = staffPolls(BASE, s, ip);
  onScreen(randBetween(20, 60), polls);
  if (Math.random() < 0.3)
    get(
      'attendance/me/history',
      'GET /attendance/me/history',
      mobParams(s, 'GET /attendance/me/history', null, ip),
    );
  if (Math.random() < 0.3)
    get(
      'notifications?limit=20',
      'GET /notifications',
      mobParams(s, 'GET /notifications', null, ip),
    );
  onScreen(randBetween(60, 180), polls);
}

function managerSession(data) {
  const m = data.managers[(__VU - 1) % data.managers.length];
  const s = { cookies: m.cookies, sid: m.sid, ip: vuIp() };
  const prm = (path, name) => webParams(ACC.origin, s, path, name);
  const req = (path, name) => ['GET', `${BASE}/${path}`, null, prm(path, name)];
  // Opening the dashboard (UpNext): the page fires these together.
  const rs = http.batch([
    req('auth/me', 'GET /auth/me'),
    req('auth/capabilities', 'GET /auth/capabilities'),
    req('shifts?page=1&limit=20', 'GET /shifts'),
    req('venues?page=1&limit=50', 'GET /venues'),
    req('offers?page=1&limit=20', 'GET /offers'),
    req('shifts/requests?page=1&limit=20', 'GET /shifts/requests'),
    req(`payroll/period?month=${month}`, 'GET /payroll/period'),
    req('notifications/unread-count', 'GET /notifications/unread-count'),
  ]);
  rs.forEach((r) => check(r, { 'dashboard 200': (x) => x.status === 200 }));
  // A session the fencing header names must be the session the cookie resolves to: a 401 here would mean the cookie
  // was taken over by another identity, which the shared, never-reused setup sessions must not show.
  if (rs[0].status === 401)
    violation(
      'wrong_access',
      'web dashboard: the setup session was refused (fencing or revocation)',
    );
  const g = (path, name) => get(path, name, prm(path, name));
  const polls = [
    {
      every: 30,
      run() {
        g('offers?page=1&limit=20', 'GET /offers');
      },
    },
    {
      every: 60,
      run() {
        g('shifts?page=1&limit=20', 'GET /shifts');
        g('shifts/requests?page=1&limit=20', 'GET /shifts/requests');
        g(`payroll/period?month=${month}`, 'GET /payroll/period');
      },
    },
    {
      every: 60,
      run() {
        g('notifications/unread-count', 'GET /notifications/unread-count');
      },
    },
  ];
  const clicks = [
    {
      weight: 3,
      run() {
        g('staff?page=1&limit=20', 'GET /staff');
      },
    },
    {
      weight: 3,
      run() {
        g('shifts?page=1&limit=20', 'GET /shifts');
      },
    },
    {
      weight: 2,
      run() {
        g('offers?page=1&limit=20', 'GET /offers');
      },
    },
    {
      weight: 1,
      run() {
        g('members', 'GET /members');
      },
    },
    {
      weight: 1,
      run() {
        g('search?q=a', 'GET /search');
      },
    },
    {
      weight: 1,
      run() {
        g('profile', 'GET /profile');
      },
    },
    {
      weight: 1,
      run() {
        g('notifications?limit=20', 'GET /notifications');
      },
    },
  ];
  for (let i = 0, n = 2 + Math.floor(Math.random() * 4); i < n; i++) {
    onScreen(randBetween(20, 60), polls);
    pickWeighted(clicks).run();
  }
  onScreen(randBetween(20, 60), polls);
}

const JOURNEYS = [
  { name: 'staff', weight: 80, run: staffSession },
  { name: 'manager', weight: 20, run: managerSession },
];

export default function (data) {
  if (__ITER === 0) {
    sleep(randBetween(0, 5));
    retag();
  }
  pickWeighted(JOURNEYS).run(data);
}
