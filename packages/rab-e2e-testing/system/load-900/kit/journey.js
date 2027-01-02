/**
 * journey.js: what ONE real Crewflow user does with the app open (closed model: 1 VU = 1 person).
 *
 * Profile (loadtest/PROFILE.md), built from the apps' own polling code because there are no production logs:
 *  - 80 % staff on the phone app (rab-mobile app_shell.dart, notifications_provider.dart):
 *      open app → auth/me + offers/mine?scope=all + attendance/me/active + notifications/unread-count;
 *      while on screen: every 30 s ±20 % offers/mine?scope=current + attendance/me/active (reconcile),
 *      every 60 s notifications/unread-count; sometimes opens history or the notification list.
 *  - 20 % managers on the web console (rab-front UpNext.tsx, NotificationBell.tsx, Offers.tsx):
 *      open dashboard → auth/me + auth/capabilities + shifts + venues + offers + shifts/requests + payroll/period +
 *      unread-count; while the tab is visible: offers every 30 s, shifts / requests / payroll / bell every 60 s;
 *      every 20–60 s clicks to another screen (staff, members, search, profile, shifts, offers).
 *  Reads only: no offer accept / clock-in in this run (the seeded data has no open offers), see PROFILE.md.
 */
import http from 'k6/http';
import { check, sleep } from 'k6';
import { env, randBetween, pickWeighted, retag } from './lib.js';

const BASE = env('BASE_URL', 'http://127.0.0.1:3000/rest/v1');
const PASSWORD = env('SEED_PASSWORD', '');
const STAFF = JSON.parse(env('STAFF_EMAILS', '[]'));
const MANAGERS = JSON.parse(env('MANAGER_EMAILS', '[]'));

export const ENDPOINTS = [
  'GET /auth/me', 'GET /offers/mine', 'GET /attendance/me/active', 'GET /notifications/unread-count',
  'GET /notifications', 'GET /attendance/me/history',
  'GET /auth/capabilities', 'GET /shifts', 'GET /venues', 'GET /offers', 'GET /shifts/requests', 'GET /payroll/period',
  'GET /staff', 'GET /members', 'GET /search', 'GET /profile',
];

const STAFF_HDR = { 'x-client-platform': 'mobile' };
const month = new Date().toISOString().slice(0, 7);

function login(email, headers) {
  const r = http.post(`${BASE}/auth/login`, JSON.stringify({ email, password: PASSWORD }),
    // A fresh cookie jar per login: a web login revokes the session whose refresh cookie it is shown (supersede), so
    // reusing setup()'s jar would sign out the previous test account.
    { headers: Object.assign({ 'content-type': 'application/json' }, headers), tags: { name: 'setup login' }, jar: new http.CookieJar() });
  if (r.status !== 200) throw new Error(`login ${email} -> ${r.status}`);
  return r.json('accessToken');
}

// One login per test account, shared by the VUs that use it (logging in hundreds of times would measure the password
// hash, not the app). Tokens live 15 minutes, so every k6 run here stays under 14 minutes.
const PRE_TOKENS = env('TOKENS_FILE', '') ? open(env('TOKENS_FILE', '')) : '';

export function setup() {
  // Tokens from age-sessions.js: the same accounts, but sessions that have already been refreshed N times.
  if (PRE_TOKENS) return JSON.parse(PRE_TOKENS);
  return {
    staff: STAFF.map((e) => login(e, STAFF_HDR)),
    managers: MANAGERS.map((e) => login(e, {})),
  };
}

function get(path, name, token, extra) {
  const r = http.get(`${BASE}/${path}`, {
    headers: Object.assign({ authorization: `Bearer ${token}` }, extra || {}),
    tags: { name }, responseType: 'none',
  });
  check(r, { [`${name} 200`]: (x) => x.status === 200 });
  return r;
}

/** Stay on screen for `secs`, firing each poll on its own timer (±20 % jitter, like PollScheduler). */
function onScreen(secs, polls) {
  const end = Date.now() + secs * 1000;
  const next = polls.map((p) => Date.now() + p.every * 1000 * randBetween(0.8, 1.2));
  for (;;) {
    const i = next.indexOf(Math.min(...next));
    const wait = Math.min(next[i], end) - Date.now();
    if (wait > 0) { sleep(wait / 1000); retag(); }
    if (Date.now() >= end) return;
    polls[i].run();
    next[i] = Date.now() + polls[i].every * 1000 * randBetween(0.8, 1.2);
  }
}

function staffSession(data) {
  const t = data.staff[(__VU - 1) % data.staff.length];
  const h = STAFF_HDR;
  // Opening the app: these four go out together.
  http.batch([
    ['GET', `${BASE}/auth/me`, null, { headers: { authorization: `Bearer ${t}`, ...h }, tags: { name: 'GET /auth/me' }, responseType: 'none' }],
    ['GET', `${BASE}/offers/mine?scope=all`, null, { headers: { authorization: `Bearer ${t}`, ...h }, tags: { name: 'GET /offers/mine' }, responseType: 'none' }],
    ['GET', `${BASE}/attendance/me/active`, null, { headers: { authorization: `Bearer ${t}`, ...h }, tags: { name: 'GET /attendance/me/active' }, responseType: 'none' }],
    ['GET', `${BASE}/notifications/unread-count`, null, { headers: { authorization: `Bearer ${t}`, ...h }, tags: { name: 'GET /notifications/unread-count' }, responseType: 'none' }],
  ]).forEach((r) => check(r, { 'staff open 200': (x) => x.status === 200 }));
  const polls = [
    { every: 30, run() { get('offers/mine?scope=current', 'GET /offers/mine', t, h); get('attendance/me/active', 'GET /attendance/me/active', t, h); } },
    { every: 60, run() { get('notifications/unread-count', 'GET /notifications/unread-count', t, h); } },
  ];
  onScreen(randBetween(20, 60), polls);
  if (Math.random() < 0.3) get('attendance/me/history', 'GET /attendance/me/history', t, h);
  if (Math.random() < 0.3) get('notifications?limit=20', 'GET /notifications', t, h);
  onScreen(randBetween(60, 180), polls);
}

function managerSession(data) {
  const t = data.managers[(__VU - 1) % data.managers.length];
  const req = (p, n) => ['GET', `${BASE}/${p}`, null, { headers: { authorization: `Bearer ${t}` }, tags: { name: n }, responseType: 'none' }];
  // Opening the dashboard (UpNext): the page fires these together.
  http.batch([
    req('auth/me', 'GET /auth/me'), req('auth/capabilities', 'GET /auth/capabilities'),
    req('shifts?page=1&limit=20', 'GET /shifts'), req('venues?page=1&limit=50', 'GET /venues'),
    req('offers?page=1&limit=20', 'GET /offers'), req('shifts/requests?page=1&limit=20', 'GET /shifts/requests'),
    req(`payroll/period?month=${month}`, 'GET /payroll/period'), req('notifications/unread-count', 'GET /notifications/unread-count'),
  ]).forEach((r) => check(r, { 'dashboard 200': (x) => x.status === 200 }));
  const polls = [
    { every: 30, run() { get('offers?page=1&limit=20', 'GET /offers', t); } },
    { every: 60, run() { get('shifts?page=1&limit=20', 'GET /shifts', t); get('shifts/requests?page=1&limit=20', 'GET /shifts/requests', t); get(`payroll/period?month=${month}`, 'GET /payroll/period', t); } },
    { every: 60, run() { get('notifications/unread-count', 'GET /notifications/unread-count', t); } },
  ];
  const clicks = [
    { weight: 3, run() { get('staff?page=1&limit=20', 'GET /staff', t); } },
    { weight: 3, run() { get('shifts?page=1&limit=20', 'GET /shifts', t); } },
    { weight: 2, run() { get('offers?page=1&limit=20', 'GET /offers', t); } },
    { weight: 1, run() { get('members', 'GET /members', t); } },
    { weight: 1, run() { get('search?q=a', 'GET /search', t); } },
    { weight: 1, run() { get('profile', 'GET /profile', t); } },
    { weight: 1, run() { get('notifications?limit=20', 'GET /notifications', t); } },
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
  if (__ITER === 0) { sleep(randBetween(0, 5)); retag(); }
  const j = pickWeighted(JOURNEYS);
  j.run(data);
}
