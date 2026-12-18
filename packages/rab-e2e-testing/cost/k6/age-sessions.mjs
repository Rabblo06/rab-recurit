#!/usr/bin/env node
// age-sessions.mjs: gives each test account a session that has been refreshed N times through the real API (the owner's
// age-sessions.js, on this harness), so a k6 run uses "day-N" sessions. A refresh every 15 minutes while the app is open
// is ~32 a day for 10 hours on screen, so 320 refreshes ~ a 10-day-old session: 320 revoked rows in the refresh-token
// family that the per-request session check reads.
//
//   node age-sessions.mjs <refreshes> <out.json>
//
// Env: BASE_URL (the harness API, loopback only), ACCOUNTS_FILE (accounts.json from harness/run.mjs).
// Staff accounts age as the staff app does (Bearer, refresh token in the body); manager accounts age as the web console
// does (the rab_rt cookie, a trusted Origin, an empty body). Every refresh presents its own client address
// (CF-Connecting-IP, honoured only from the harness's TRUSTED_PROXY_CIDRS): 320 refreshes of a 10-day session come
// minutes apart in real life, so the per-IP sign-in limit (5 a minute) stays on and is simply not what is measured.
// Writes the final credentials (access tokens, session cookies) to <out.json> with mode 0600; prints counts only.
import { readFileSync, writeFileSync } from 'node:fs';
import { assertLoopbackHttp } from './harness/guard.mjs';

const BASE = process.env.BASE_URL || 'http://127.0.0.1:3490/rest/v1';
assertLoopbackHttp('BASE_URL', BASE);
const acc = JSON.parse(readFileSync(process.env.ACCOUNTS_FILE || '', 'utf8'));
const N = Number(process.argv[2]);
const OUT = process.argv[3];
if (!Number.isInteger(N) || N < 0 || !OUT)
  throw new Error('usage: age-sessions.mjs <refreshes> <out.json>');

let ipSeq = 1;
const nextIp = () => {
  const n = 300000 + ipSeq++;
  return `10.${(n >> 16) & 255}.${(n >> 8) & 255}.${n & 255}`;
};
function cookiesFrom(res, prev = {}) {
  const out = { ...prev };
  for (const c of res.headers.getSetCookie ? res.headers.getSetCookie() : []) {
    const kv = c.split(';')[0];
    const name = kv.slice(0, kv.indexOf('='));
    const value = kv.slice(kv.indexOf('=') + 1);
    if (!value || /max-age=0|expires=thu, 01 jan 1970/i.test(c))
      delete out[name];
    else out[name] = value;
  }
  return out;
}
const cookieHeader = (cookies, path) =>
  Object.entries(cookies)
    .filter(([name]) => !/rab_rt$/.test(name) || path.startsWith('auth/'))
    .map(([k, v]) => `${k}=${v}`)
    .join('; ');

async function ageMobile(email) {
  const h = {
    'content-type': 'application/json',
    'x-client-platform': 'mobile',
  };
  let r = await fetch(`${BASE}/auth/login`, {
    method: 'POST',
    headers: { ...h, 'cf-connecting-ip': nextIp() },
    body: JSON.stringify({
      email,
      password: acc.password,
      applicationTarget: 'staff_app',
    }),
  });
  let j = await r.json();
  if (r.status !== 200) throw new Error(`mobile login -> ${r.status}`);
  for (let i = 0; i < N; i++) {
    r = await fetch(`${BASE}/auth/refresh`, {
      method: 'POST',
      headers: { ...h, 'cf-connecting-ip': nextIp() },
      body: JSON.stringify({ refreshToken: j.refreshToken }),
    });
    j = await r.json();
    if (r.status !== 200)
      throw new Error(`mobile refresh #${i} -> ${r.status}`);
  }
  return { bearer: j.accessToken, refresh: j.refreshToken, ip: nextIp() };
}

async function ageWeb(email) {
  const ip = nextIp();
  let r = await fetch(`${BASE}/auth/login`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      origin: acc.origin,
      'cf-connecting-ip': ip,
    },
    body: JSON.stringify({ email, password: acc.password }),
  });
  if (r.status !== 200) throw new Error(`web login -> ${r.status}`);
  let cookies = cookiesFrom(r);
  for (let i = 0; i < N; i++) {
    r = await fetch(`${BASE}/auth/refresh`, {
      method: 'POST',
      headers: {
        cookie: cookieHeader(cookies, 'auth/refresh'),
        origin: acc.origin,
        'cf-connecting-ip': nextIp(),
      },
    });
    await r.arrayBuffer();
    if (r.status !== 200) throw new Error(`web refresh #${i} -> ${r.status}`);
    cookies = cookiesFrom(r, cookies);
  }
  r = await fetch(`${BASE}/auth/me`, {
    headers: {
      cookie: cookieHeader(cookies, 'auth/me'),
      origin: acc.origin,
      'cf-connecting-ip': ip,
    },
  });
  const me = await r.json();
  if (r.status !== 200) throw new Error(`web me after ageing -> ${r.status}`);
  return { cookies, sid: me.sessionId, org: me.organisationId };
}

async function pool(items, size, fn) {
  const out = new Array(items.length);
  let k = 0;
  await Promise.all(
    Array.from({ length: Math.min(size, items.length) }, async () => {
      for (;;) {
        const i = k++;
        if (i >= items.length) return;
        out[i] = await fn(items[i]);
      }
    }),
  );
  return out;
}

const t0 = Date.now();
const out = {
  refreshes: N,
  staff: await pool(acc.staff, 8, ageMobile),
  managers: await pool(acc.managers, 4, ageWeb),
};
writeFileSync(OUT, JSON.stringify(out), { mode: 0o600 });
console.log(
  `aged ${out.staff.length} staff + ${out.managers.length} manager sessions by ${N} refreshes each in ${Math.round((Date.now() - t0) / 1000)} s`,
);
