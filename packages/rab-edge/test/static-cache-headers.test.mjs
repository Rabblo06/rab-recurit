// Owner decision H24 (23 Dec 2026) for the web app's own files, served by Cloudflare static assets with
// packages/rab-front/public/_headers (the edge Worker code never runs for them, wrangler.jsonc run_worker_first is /rest
// only). Run: node --test packages/rab-edge/
//   - hashed build output (/assets/*): public, max-age=31536000, immutable;
//   - index.html, the SPA fallback for every page route and the unhashed files of public/: no-cache;
//   - the sign-in / MFA / password-reset pages, account, security and admin settings, payroll, timesheets, attendance,
//     invoices and staff personal details: no-store.
// Plus a static check: every route in rab-front/src/App.tsx must be classified here, so a new page cannot escape.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { applyHeaderRules, CLOUDFLARE_DEFAULT_CACHE_CONTROL, matchingRules, parseHeadersFile } from '../dev/static-headers.mjs';

const REPO = join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const FRONT = join(REPO, 'packages', 'rab-front');
const HEADERS_TEXT = readFileSync(join(FRONT, 'public', '_headers'), 'utf8');
const RULES = parseHeadersFile(HEADERS_TEXT);

const IMMUTABLE = 'public, max-age=31536000, immutable';
const NO_CACHE = 'no-cache';
const NO_STORE = 'no-store';

/** What Cloudflare sends for `path` (a browser navigation: no Authorization header, so its default applies first). */
function headersFor(path) {
  const pathname = new URL(path, 'https://app.example.test').pathname;
  return applyHeaderRules(RULES, pathname, new Headers({ 'cache-control': CLOUDFLARE_DEFAULT_CACHE_CONTROL }));
}
const cacheControlOf = (path) => headersFor(path).get('cache-control');

// H24's no-store page routes (each covers the path itself and everything below it). /timesheets, /attendance, /invoices
// and /staff have no page yet; they are covered in advance.
const NO_STORE_PREFIXES = [
  '/login', // sign-in (and its MFA step)
  '/oauth', // sign-in with a provider (callback)
  '/auth', // sign-in handoff between addresses
  '/forgot-password', // password reset
  '/reset-password', // password reset
  '/set-password', // first password
  '/activate-account', // first password from an activation link
  '/accept-invitation', // first password from an invitation
  '/first-run', // the first account on an empty install (its password)
  '/confirm-email-change', // account settings: email change
  '/settings', // account, security (MFA), admin and every other settings page
  '/payroll', // payroll
  '/reports', // attendance, timesheet and payroll exports
  '/timesheets',
  '/attendance',
  '/invoices',
  '/users', // staff personal details (the people list and profiles)
  '/staff',
];

// Page routes that are deliberately no-cache (the same static shell as index.html; their data comes from the API, which
// is no-store). A new route must be added here or fall under a no-store prefix, or the static check below fails.
const NO_CACHE_ROUTES = [
  '/',
  '/up-next',
  '/chat',
  '/shifts',
  '/shifts/open',
  '/shifts/draft',
  '/shifts/completed',
  '/offers',
  '/offers/pending',
  '/offers/awaiting-confirmation',
  '/offers/confirmed',
  '/venue-offers',
  '/venue-offers/:shiftId',
  '/calendar',
  '/venues',
  '/venues/archived',
  '/audit',
  '/help',
  '/support',
  '/onboarding/workspace',
  '/onboarding/profile',
  '/onboarding/preparing',
  '/onboarding/welcome',
  '/terms', // public legal pages (owner item 15): static text, no personal data, no API call
  '/privacy',
];

const underNoStorePrefix = (route) => NO_STORE_PREFIXES.some((prefix) => route === prefix || route.startsWith(`${prefix}/`));

test('hashed build output under /assets/ is cached long-term (JS, CSS, fonts, images)', () => {
  for (const path of ['/assets/index-B7xQ2kLm.js', '/assets/Payroll-Dk3j9aQe.js', '/assets/index-C1a2b3c4.css', '/assets/inter-latin-400-Ab12Cd34.woff2', '/assets/logo-9f8e7d6c.png', '/assets/icon-1a2b3c4d.svg']) {
    assert.equal(cacheControlOf(path), IMMUTABLE, path);
  }
});

test('index.html, the SPA fallback for page routes and the unhashed public files are no-cache', () => {
  for (const path of ['/', '/index.html', '/shifts', '/venue-offers/123', '/no-such-page', '/manifest.webmanifest', '/favicon.ico', '/images/icons/ios/16.png', '/robots.txt', '/assets']) {
    assert.equal(cacheControlOf(path), NO_CACHE, path);
  }
});

test('H24 page routes are no-store, with or without a sub-path, a trailing slash or a query string', () => {
  const paths = [
    '/login',
    '/login?next=%2Fpayroll',
    '/oauth/callback-complete',
    '/auth/handoff',
    '/forgot-password',
    '/reset-password?token=abc',
    '/set-password',
    '/activate-account?token=abc',
    '/accept-invitation?token=abc',
    '/confirm-email-change?token=abc',
    '/settings',
    '/settings/',
    '/settings/profile',
    '/settings/account',
    '/settings/account/emails',
    '/settings/security',
    '/settings/workspace/security',
    '/settings/admin',
    '/payroll',
    '/payroll/',
    '/reports',
    '/timesheets',
    '/attendance',
    '/invoices',
    '/users',
    '/users/123',
    '/staff/123',
  ];
  for (const path of paths) assert.equal(cacheControlOf(path), NO_STORE, path);
});

test('a prefix never catches a longer sibling name (only the path itself and below it)', () => {
  for (const path of ['/payrollx', '/users-guide', '/settingsx', '/loginx', '/staffing']) assert.equal(cacheControlOf(path), NO_CACHE, path);
});

test('every response carries exactly one Cache-Control value (no comma-joined mix of rules)', () => {
  const known = new Set([IMMUTABLE, NO_CACHE, NO_STORE]);
  const samples = ['/', '/assets/a-1.js', ...NO_STORE_PREFIXES, ...NO_STORE_PREFIXES.map((p) => `${p}/x`), ...NO_CACHE_ROUTES.map((r) => r.replace(/:\w+/g, 'x'))];
  for (const path of samples) assert.ok(known.has(cacheControlOf(path)), `${path}: ${cacheControlOf(path)}`);
});

test('the security headers still apply to every static response', () => {
  for (const path of ['/', '/assets/a-1.js', '/login', '/payroll', '/shifts']) {
    const headers = headersFor(path);
    assert.match(headers.get('content-security-policy') ?? '', /default-src 'self'/, path);
    assert.equal(headers.get('x-content-type-options'), 'nosniff', path);
    assert.equal(headers.get('x-frame-options'), 'DENY', path);
    assert.equal(headers.get('referrer-policy'), 'strict-origin-when-cross-origin', path);
    assert.match(headers.get('strict-transport-security') ?? '', /max-age=31536000/, path);
  }
});

test('the _headers file stays inside Cloudflare limits (100 rules, 2,000 characters a line) and lists each path once', () => {
  assert.ok(RULES.length <= 100, `${RULES.length} rules`);
  for (const line of HEADERS_TEXT.split(/\r?\n/)) assert.ok(line.length <= 2000, line.slice(0, 80));
  const paths = RULES.map((r) => r.path);
  assert.deepEqual(paths, [...new Set(paths)]);
  for (const prefix of NO_STORE_PREFIXES) {
    assert.ok(paths.includes(prefix) && paths.includes(`${prefix}/*`), prefix);
    assert.equal(matchingRules(RULES, prefix).length, 2, `${prefix}: only /* and its own rule`);
  }
});

test('only content-hashed files can be under /assets/: Vite keeps its default output names and public/ has no assets folder', () => {
  const vite = readFileSync(join(FRONT, 'vite.config.ts'), 'utf8');
  for (const option of ['assetsDir', 'assetFileNames', 'entryFileNames', 'chunkFileNames']) assert.ok(!vite.includes(option), `vite.config.ts sets ${option}`);
  assert.ok(!existsSync(join(FRONT, 'public', 'assets')), 'packages/rab-front/public/assets would be served as immutable without a hash');
});

/** Every `<Route>` path in App.tsx, joined with its parents (`index` routes take their parent's path). */
function appRoutes(source) {
  const routes = [];
  const stack = [];
  const tags = /<Route\b|<\/Route>/g;
  let match;
  while ((match = tags.exec(source))) {
    if (match[0] === '</Route>') {
      stack.pop();
      continue;
    }
    let end = match.index + match[0].length;
    let depth = 0;
    let quote = null;
    for (; end < source.length; end++) {
      const c = source[end];
      if (quote) {
        if (c === quote) quote = null;
      } else if (c === '"' || c === '`') quote = c;
      else if (c === '{') depth++;
      else if (c === '}') depth--;
      else if (c === '>' && depth === 0) break;
    }
    const tag = source.slice(match.index, end + 1);
    const selfClosing = source[end - 1] === '/';
    const parent = stack.at(-1) ?? '';
    const own = /^<Route\s+path="([^"]+)"/.exec(tag)?.[1];
    const full = own === undefined ? parent || '/' : own.startsWith('/') ? own : `${parent.replace(/\/$/, '')}/${own}`;
    if (own !== '*') routes.push(full);
    if (!selfClosing) stack.push(full);
    tags.lastIndex = end + 1;
  }
  return [...new Set(routes)];
}

test('static check: every page route in rab-front/src/App.tsx is classified, and gets its class from _headers', () => {
  const routes = appRoutes(readFileSync(join(FRONT, 'src', 'App.tsx'), 'utf8'));
  assert.ok(routes.length > 30, `only ${routes.length} routes found: the App.tsx parser needs attention`);
  const unclassified = routes.filter((route) => !underNoStorePrefix(route) && !NO_CACHE_ROUTES.includes(route));
  assert.deepEqual(unclassified, [], 'a new page route: add it to NO_CACHE_ROUTES, or (H24 data) a no-store prefix here AND in _headers');
  for (const route of routes) {
    const concrete = route.replace(/:\w+/g, 'x');
    assert.equal(cacheControlOf(concrete), underNoStorePrefix(route) ? NO_STORE : NO_CACHE, route);
  }
  // Nothing listed as no-cache is also caught by a no-store prefix (each route has one class).
  assert.deepEqual(NO_CACHE_ROUTES.filter(underNoStorePrefix), []);
  // The App.tsx routes H24 names are really there (the parser found the tree, not just the top level).
  for (const route of ['/login', '/forgot-password', '/reset-password', '/payroll', '/users', '/settings/security', '/settings/account', '/settings/admin']) assert.ok(routes.includes(route), route);
});
