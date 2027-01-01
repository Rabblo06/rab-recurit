// H241 900-user load check: signs the test accounts in once, BEFORE the measured run, and writes the access tokens in the
// shape the owner's kit reads with TOKENS_FILE (kit/journey.js setup(): `{ staff: [...], managers: [...] }`).
//
// Why: the kit shares one login per account between its virtual users, so the run measures the app, not the password
// hash. With one staff account per virtual user (900 sign-ins) the logins are done here, on an API started only for
// this with rate limits off, and the measured API is then restarted with the settings under test. The sign-in request is
// the kit's own login() exactly: POST /auth/login {email, password}; staff add `x-client-platform: mobile`, managers are
// web logins (the body still carries the access token); a fresh cookie-less request per login.
//
//   LOAD_API=http://127.0.0.1:3491/rest/v1 LOAD_PASSWORD=<seed password> \
//     node packages/rab-e2e-testing/system/load-900/mint-tokens.mjs --staff-file <emails.json> --managers-file <emails.json> \
//       --out <tokens.json> [--concurrency 8]
//
// The password comes from the environment only (never argv: the process list shows argv). The output file is written
// 0600 and holds bearer tokens: it must never be uploaded or printed. Nothing secret is logged; a failed login reports
// the account's list position, the HTTP status and the response's `code` field only. Exit 1 if any login fails.
import { readFileSync, writeFileSync } from 'node:fs';

const args = Object.fromEntries(
  process.argv.slice(2).reduce((acc, a, i, all) => (a.startsWith('--') ? [...acc, [a.slice(2), all[i + 1]]] : acc), []),
);
const API = (process.env.LOAD_API ?? '').replace(/\/+$/, '');
const PASSWORD = process.env.LOAD_PASSWORD ?? '';
const CONCURRENCY = Math.max(1, Number(args.concurrency ?? 8));
if (!API) throw new Error('set LOAD_API, e.g. http://127.0.0.1:3491/rest/v1');
if (!PASSWORD) throw new Error('set LOAD_PASSWORD (the seed password, from the environment only)');
if (!args['staff-file'] || !args['managers-file'] || !args.out) throw new Error('need --staff-file, --managers-file and --out');
const host = new URL(API).hostname;
if (!['127.0.0.1', 'localhost', '::1', '[::1]'].includes(host)) throw new Error('refusing: LOAD_API is not a loopback host');

const readList = (file) => {
  const list = JSON.parse(readFileSync(file, 'utf8'));
  if (!Array.isArray(list) || !list.length || !list.every((e) => typeof e === 'string' && e.includes('@'))) {
    throw new Error(`${file}: expected a non-empty JSON array of e-mail addresses`);
  }
  return list;
};
const staff = readList(args['staff-file']);
const managers = readList(args['managers-file']);

async function login(email, mobile) {
  const headers = { 'content-type': 'application/json' };
  if (mobile) headers['x-client-platform'] = 'mobile';
  let res;
  try {
    res = await fetch(`${API}/auth/login`, { method: 'POST', headers, body: JSON.stringify({ email, password: PASSWORD }), signal: AbortSignal.timeout(30_000) });
  } catch (e) {
    return { ok: false, status: -1, code: e?.name ?? 'network' };
  }
  let body;
  try {
    body = await res.json();
  } catch {
    body = undefined;
  }
  if (res.status === 200 && typeof body?.accessToken === 'string' && body.accessToken) return { ok: true, token: body.accessToken };
  return { ok: false, status: res.status, code: typeof body?.code === 'string' ? body.code.slice(0, 60) : '' };
}

/** Logs every address in `list` in, CONCURRENCY at a time; the result keeps the list's order. */
async function mintAll(kind, list, mobile) {
  const out = new Array(list.length);
  const failures = [];
  let next = 0;
  const t0 = Date.now();
  await Promise.all(
    Array.from({ length: Math.min(CONCURRENCY, list.length) }, async () => {
      for (let i = next++; i < list.length; i = next++) {
        const r = await login(list[i], mobile);
        if (r.ok) out[i] = r.token;
        else failures.push({ index: i, status: r.status, code: r.code });
      }
    }),
  );
  console.log(`${kind}: ${list.length - failures.length}/${list.length} signed in in ${((Date.now() - t0) / 1000).toFixed(1)} s`);
  for (const f of failures.slice(0, 10)) console.log(`  ${kind}[${f.index}] -> ${f.status}${f.code ? ` ${f.code}` : ''}`);
  if (failures.length > 10) console.log(`  ... and ${failures.length - 10} more`);
  return { tokens: out, failed: failures.length };
}

const s = await mintAll('staff', staff, true);
const m = await mintAll('managers', managers, false);
if (s.failed || m.failed) {
  console.error('refusing to write a partial token file: every account must sign in');
  process.exit(1);
}
writeFileSync(args.out, JSON.stringify({ staff: s.tokens, managers: m.tokens }), { mode: 0o600 });
console.log(`wrote ${s.tokens.length} staff and ${m.tokens.length} manager tokens (minted_at ${new Date().toISOString()})`);
