import { expect, test, type BrowserContext, type Page } from '@playwright/test';

import { secretFromOtpauth, totp, waitNextStep } from '../system/lib/totp';
import { observeAuthCalls, paceAuth, paceSignedOutPageLoad, paceSignIn } from './support/live-pacing';

/**
 * BUG-001 (P1): signed in, then straight back out, when the web app and the API are on different sites.
 *
 * The journeys a real user makes on the single app address: sign in, reload, sign out; close the browser and come back;
 * two tabs; sign out and sign in as someone else; sign in with a second factor. It runs on the live `single` stack
 * (live/run-live.sh): the console on http://issac.localhost:<port>, a REAL API, PostgreSQL and Redis. run-live.sh runs
 * this file once per browser project of playwright.live.config.ts: Chromium, Firefox, WebKit, and Firefox with
 * third-party cookies blocked (network.cookie.cookieBehavior = 1).
 *
 * E2E_SINGLE_TOPOLOGY says how the page reaches the API:
 *   edge        (default) a production build (VITE_API_URL=/rest/v1) served by the edge Worker code, which forwards
 *               /rest/v1 to the API with the edge secret (the production shape after BUG-001)
 *   cross-site  VITE_API_URL=http://localhost:<api port>/rest/v1: a different site from issac.localhost (main's shape,
 *               used once to reproduce the bug; the session cookie never comes back and the reload signs the user out)
 *
 * Not here, and why (a skipped test would only pretend): idle / absolute expiry, including the platform admin's 30-minute
 * idle policy, need the session deadlines moved, and this browser process has no database access and the timeouts are
 * not configurable — they are proven through the edge headers in rab-server's bug-001-one-address.integration.spec.ts.
 * Password reset needs the reset e-mail, and the live stack runs no worker to send it.
 */
const SEED_EMAIL = process.env.E2E_SEED_EMAIL ?? 'admin@acme.test';
const SEED_PASSWORD = process.env.E2E_SEED_PASSWORD ?? 'ChangeMe123!';
const MANAGER_A_EMAIL = process.env.E2E_MANAGER_A_EMAIL ?? 'manager.a.e2e@example.test';
const MANAGER_PASSWORD = process.env.E2E_MANAGER_PASSWORD ?? 'ChangeMe123!';
const TOPOLOGY = process.env.E2E_SINGLE_TOPOLOGY ?? 'edge';

const settingsMode = (page: Page) => page.getByRole('group', { name: 'Navigation modes' }).getByRole('button', { name: 'Settings', exact: true });
const SESSION_COOKIE = /^(__Host-)?crewflow_session$/;

test.setTimeout(300_000);
test.beforeEach(({ context }) => observeAuthCalls(context));

async function passwordStep(page: Page, email: string, password: string): Promise<void> {
  await paceSignedOutPageLoad();
  await page.goto('/login');
  await page.getByRole('button', { name: 'Continue with email' }).click();
  await page.getByLabel('Email').fill(email);
  await page.getByRole('button', { name: 'Continue', exact: true }).click();
  await page.getByLabel('Password', { exact: true }).fill(password);
  await paceSignIn();
  await page.getByRole('button', { name: 'Sign in', exact: true }).click();
}

async function expectSignedIn(page: Page): Promise<void> {
  await expect(page).toHaveURL('/');
  await expect(settingsMode(page)).toBeVisible();
}

async function signIn(page: Page, email = SEED_EMAIL, password = SEED_PASSWORD): Promise<void> {
  await passwordStep(page, email, password);
  await expectSignedIn(page);
}

/** Settings → Log out → confirm. */
async function signOut(page: Page): Promise<void> {
  await settingsMode(page).click();
  await page.getByRole('complementary', { name: 'Settings navigation' }).getByRole('button', { name: 'Log out' }).click();
  await page.getByRole('alertdialog', { name: 'Log out?' }).getByRole('button', { name: 'Log out', exact: true }).click();
  await expect(page).toHaveURL('/login');
}

// A navigation the browser itself abandoned because another one started (the app's own post-sign-in or cross-tab
// sign-out navigation): Firefox reports NS_BINDING_ABORTED, Chromium a page that is no longer attached, both
// "interrupted by another navigation" (Firefox NS_ERROR_FAILURE when it was asked to stop at 'commit'). Seen in CI on
// 0704301e4, c01c26bdd and 2e91e9f30. WebKit says "Frame load interrupted": the cross-tab sign-out sets
// location.href = '/login' (api.ts clearSessionAndRedirect) while the tab is still on '/', WebKit sends that document
// request only later, so 'load' and 'networkidle' above still report the OLD document, and the reload then supersedes
// the app's own /login load; Playwright pins that abort on page.reload (CI run 50961256798, af9cece00).
const ABANDONED_NAVIGATION = /NS_BINDING_ABORTED|NS_ERROR_FAILURE|Not attached to an active page|interrupted by another navigation|net::ERR_ABORTED|Execution context was destroyed|Frame load interrupted/;
// Firefox only, BUG-013 (owner, 2026-12-22): a bare "page.reload: <unknown error>" (CI run 51035838087 attempt 1,
// 856fc664b, single-firefox). The trace shows the reload's own GET / got its 200 headers and was then dropped before the
// body (receive -1, 9 ms, on a new connection), with no app navigation in between; 25 ms later Firefox issued the same
// browser-initiated GET / (Sec-Fetch-Site: none, reused connection), which loaded. Playwright passes Juggler's error
// code through as is, so a code Juggler has no name for arrives as "<unknown error>". Other browsers never match it.
const FIREFOX_ABANDONED_NAVIGATION = /page\.reload: <unknown error>$/m;

function isAbandonedNavigation(page: Page, error: unknown): boolean {
  const message = String(error);
  if (ABANDONED_NAVIGATION.test(message)) return true;
  return (
    page.context().browser()?.browserType().name() === 'firefox' &&
    FIREFOX_ABANDONED_NAVIGATION.test(message)
  );
}

/** How long a retry waits for the navigation that superseded the abandoned one to finish loading. */
const SUPERSEDING_LOAD_MS = 10_000;
const FRESH_MARKER = '__e2eBeforeFullLoad';

/**
 * A FULL page load of `page` (it bootstraps through /auth/refresh, up to 2 calls). The page is marked first; the caller's
 * `expectFreshDocument` then proves a new document really loaded (the marker is gone), so retrying an abandoned reload
 * never weakens what is asserted: a reload that did not happen cannot pass.
 */
async function fullLoad(page: Page): Promise<void> {
  for (let attempt = 1; ; attempt++) {
    await page.waitForLoadState('load');
    await page.waitForLoadState('networkidle').catch(() => undefined);
    await paceAuth('refresh', 2);
    try {
      await page.evaluate((marker) => {
        (window as unknown as Record<string, unknown>)[marker] = true;
      }, FRESH_MARKER);
      await page.reload();
      return;
    } catch (error) {
      if (attempt >= 3 || !isAbandonedNavigation(page, error)) throw error;
      // The navigation that won is usually still loading (in WebKit, often our own reload): let it land before the next
      // attempt, or that attempt would abandon it in turn. Bounded: when it already loaded there is no event to wait for.
      await page.waitForEvent('load', { timeout: SUPERSEDING_LOAD_MS }).catch(() => undefined);
    }
  }
}

async function expectFreshDocument(page: Page): Promise<void> {
  expect(await page.evaluate((marker) => (window as unknown as Record<string, unknown>)[marker], FRESH_MARKER)).toBeUndefined();
}

/** A signed-in full page load: still signed in afterwards. */
async function reloadSignedIn(page: Page): Promise<void> {
  await fullLoad(page);
  await expectSignedIn(page);
  await expectFreshDocument(page);
}

/** A full page load after the session ended: the sign-in screen. */
async function reloadSignedOut(page: Page): Promise<void> {
  await fullLoad(page);
  await expect(page).toHaveURL('/login');
  await expect(page.getByRole('button', { name: 'Continue with email' })).toBeVisible();
  await expectFreshDocument(page);
}

/** Every session cookie the browser holds for the web host (a Path=/rest/v1 cookie is not listed for the URL "/"). */
const sessionCookies = async (context: BrowserContext, webHost: string) =>
  (await context.cookies()).filter((c) => c.domain === webHost && SESSION_COOKIE.test(c.name));

test(`sign in, reload, still signed in, sign out (${TOPOLOGY})`, async ({ page, context, baseURL }) => {
  const webOrigin = new URL(baseURL!).origin;
  const webHost = new URL(baseURL!).hostname;
  const apiOrigins = new Set<string>();
  page.on('request', (request) => {
    const url = new URL(request.url());
    if (url.pathname.startsWith('/rest/')) apiOrigins.add(url.origin);
  });

  await signIn(page);

  // A reload is a fresh page: it is signed in only if the browser sends the session cookie back to the API.
  await reloadSignedIn(page);
  expect((await sessionCookies(context, webHost)).map((c) => ({ httpOnly: c.httpOnly, sameSite: c.sameSite }))).toEqual([{ httpOnly: true, sameSite: 'Lax' }]);

  // Sign out, then a reload stays signed out: the server revoked the session.
  await signOut(page);
  await reloadSignedOut(page);
  expect(await sessionCookies(context, webHost)).toEqual([]);

  // One address: every API call went to the page's own origin.
  expect([...apiOrigins]).toEqual([webOrigin]);
});

// ---- TEMPORARY BUG-018 DIAGNOSTIC (removed before the PR is ready). Firefox only, run as the SECOND test of the file
// (the real failures were always the first sign-in of a later test, in the same browser profile). Each iteration is a
// new context and a fresh /login load, exactly like a test's first signIn: Continue with email -> fill -> Continue.
function installDiag(): void {
  const w = window as unknown as Record<string, any>;
  const now = () => Math.round(performance.now());
  const d = (el: any): string => {
    if (!el || el.nodeType !== 1) return String(el && el.nodeName);
    const cls = typeof el.className === 'string' && el.className ? '.' + el.className.split(' ')[0] : '';
    return `${el.tagName.toLowerCase()}${el.id ? '#' + el.id : ''}${cls}:${(el.textContent || '').trim().slice(0, 18)}`;
  };
  w.__diag = { log: [] as unknown[] };
  for (const type of ['pointerdown', 'mousedown', 'pointerup', 'mouseup', 'click', 'submit', 'invalid', 'compositionstart', 'compositionend', 'input', 'focusin', 'blur']) {
    window.addEventListener(type, (e) => w.__diag.log.push({ t: now(), ev: type, ph: 'cap', target: d(e.target), trusted: e.isTrusted }), true);
    window.addEventListener(type, (e) => w.__diag.log.push({ t: now(), ev: type, ph: 'bub', prevented: e.defaultPrevented }), false);
  }
  const card = document.querySelector('.auth-form-card');
  if (card) {
    new MutationObserver((records) => {
      for (const r of records) {
        if (r.type === 'childList' && r.target === card) w.__diag.log.push({ t: now(), ev: 'dom', h1: [...card.querySelectorAll('h1')].map((h) => h.textContent) });
        if (r.type === 'attributes' && (r.target as Element).parentElement === card) w.__diag.log.push({ t: now(), ev: 'style', v: (r.target as Element).getAttribute('style') });
      }
    }).observe(card, { childList: true, subtree: true, attributes: true, attributeFilter: ['style'] });
  }
  w.__diagState = () => {
    const step = document.querySelector('.auth-form-card > div[style]') as HTMLElement | null;
    const form = document.querySelector('.auth-form-card form') as HTMLFormElement | null;
    return {
      t: now(),
      h1: [...document.querySelectorAll('.auth-form-card h1')].map((h) => h.textContent),
      stepStyle: step?.getAttribute('style'),
      stepOpacity: step ? getComputedStyle(step).opacity : null,
      animations: step ? step.getAnimations().map((a) => ({ state: a.playState, time: a.currentTime })) : null,
      active: d(document.activeElement),
      valid: form ? form.checkValidity() : null,
      value: (document.querySelector('#email') as HTMLInputElement | null)?.value,
      log: w.__diag.log.slice(-60),
    };
  };
}

test('TEMPORARY BUG-018 diagnostic: a fresh context\'s first Continue, 10 times, half of them 600 ms after the fill (Firefox)', async ({ browser, browserName }, testInfo) => {
  test.skip(browserName !== 'firefox', 'TEMPORARY BUG-018 diagnostic: Firefox only');
  test.setTimeout(480_000);
  const started = Date.now();
  const state = (p: Page) => p.evaluate(() => (window as unknown as Record<string, any>).__diagState?.() ?? null).catch((e) => String(e));
  let lost = 0;
  let ran = 0;
  for (let i = 0; i < 10 && Date.now() - started < 360_000; i++) {
    const ctx = await browser.newContext({ baseURL: testInfo.project.use.baseURL, storageState: testInfo.project.use.storageState as Parameters<typeof browser.newContext>[0] extends infer O ? O extends { storageState?: infer S } ? S : never : never });
    observeAuthCalls(ctx);
    try {
      const page = await ctx.newPage();
      await paceSignedOutPageLoad();
      await page.goto('/login');
      await page.getByRole('button', { name: 'Continue with email' }).waitFor();
      await page.evaluate(installDiag);
      await page.getByRole('button', { name: 'Continue with email' }).click();
      await page.getByLabel('Email').fill(SEED_EMAIL);
      // EXPERIMENT (temporary): odd iterations click at once, as signIn does; even ones only 600 ms after the fill, when
      // the fade-in is long over but a Firefox form-history dropdown under the field (if any) has had time to open.
      const delayed = i % 2 === 0;
      if (delayed) await page.waitForTimeout(600);
      await page.getByRole('button', { name: 'Continue', exact: true }).click();
      ran++;
      const ok = await page.getByLabel('Password', { exact: true }).waitFor({ state: 'visible', timeout: 5000 }).then(() => true, () => false);
      if (ok) { console.log(`[BUG-018 diag] ${testInfo.project.name} iteration ${i} (${delayed ? 'delayed' : 'immediate'}): ok ${JSON.stringify((await state(page) as any)?.log?.filter((x: any) => ['click', 'submit', 'input', 'mousedown'].includes(x.ev)))}`); continue; }
      lost++;
      const first = await state(page);
      await page.evaluate(() => { const w = window as unknown as Record<string, any>; if (w.__diag) w.__diag.log = []; }).catch(() => undefined);
      await page.getByRole('button', { name: 'Continue', exact: true }).click({ timeout: 5000 }).catch(() => undefined);
      const secondWorked = await page.getByLabel('Password', { exact: true }).waitFor({ state: 'visible', timeout: 5000 }).then(() => true, () => false);
      const second = await state(page);
      console.log(`[BUG-018 diag] ${testInfo.project.name} LOST at iteration ${i} (${delayed ? 'delayed' : 'immediate'}): ${JSON.stringify({ first, secondWorked, second })}`);
    } finally {
      await ctx.close();
    }
  }
  console.log(`[BUG-018 diag] ${testInfo.project.name} summary: ${lost} lost of ${ran}`);
  expect(lost).toBe(0);
});

test(`close the browser and open it again: still signed in (${TOPOLOGY})`, async ({ browser, page, context, baseURL }) => {
  const webHost = new URL(baseURL!).hostname;
  await signIn(page);
  // The session cookie is persistent (Max-Age), so it outlives the browser: not a cookie that dies with the window.
  const [cookie] = await sessionCookies(context, webHost);
  expect(cookie?.expires ?? -1).toBeGreaterThan(Date.now() / 1000 + 24 * 3600);
  const saved = await context.storageState();
  await context.close();

  // A new browser profile holding exactly what the closed one kept on disk.
  const reopened = await browser.newContext({ storageState: saved });
  observeAuthCalls(reopened);
  try {
    const again = await reopened.newPage();
    await paceAuth('refresh', 2);
    await again.goto('/');
    await expectSignedIn(again);
    await signOut(again);
  } finally {
    await reopened.close();
  }
});

test(`two tabs share the session; signing out in one signs the other out (${TOPOLOGY})`, async ({ page, context }) => {
  await signIn(page);
  const second = await context.newPage();
  await paceAuth('refresh', 2);
  await second.goto('/');
  await expectSignedIn(second);

  await signOut(page);
  // The second tab's next full load finds no session (the app may already have moved it to /login by itself; the full
  // load is still made and proven).
  await reloadSignedOut(second);
});

test(`sign out, then sign in as someone else: the new session is the new user's (${TOPOLOGY})`, async ({ page, context, baseURL }) => {
  const webHost = new URL(baseURL!).hostname;
  await signIn(page);
  await signOut(page);
  await signIn(page, MANAGER_A_EMAIL, MANAGER_PASSWORD);
  await reloadSignedIn(page);

  const me = await page.request.get('/rest/v1/auth/me');
  expect(me.status()).toBe(200);
  const body = await me.json();
  expect(String(body.email ?? body.user?.email).toLowerCase()).toBe(MANAGER_A_EMAIL.toLowerCase());
  expect(await sessionCookies(context, webHost)).toHaveLength(1);
  await signOut(page);
});

test(`sign in with a second factor (TOTP) through the single address (${TOPOLOGY})`, async ({ page, baseURL }, testInfo) => {
  const webOrigin = new URL(baseURL!).origin;
  // One seeded manager per browser project (live/seed-live-e2e.ts): an enrolment is permanent.
  const email = `mfa.${testInfo.project.name}.e2e@example.test`;
  await signIn(page, email, SEED_PASSWORD);

  // Enrol an authenticator through the same address, with the browser's own cookies (the page's Origin, as the app sends).
  const headers = { Origin: webOrigin };
  const start = await page.request.post('/rest/v1/auth/mfa/enrolment', { headers, data: { currentPassword: SEED_PASSWORD } });
  expect(start.status()).toBe(200);
  const secret = secretFromOtpauth((await start.json()).otpauthUri);
  const confirm = await page.request.post('/rest/v1/auth/mfa/enrolment/confirm', { headers, data: { code: totp(secret) } });
  expect(confirm.status()).toBe(200);
  await signOut(page);

  // Password, then the challenge screen; a fresh code (replay protection refuses the one used to enrol).
  await waitNextStep();
  const verifyOrigins: string[] = [];
  page.on('request', (request) => {
    const url = new URL(request.url());
    if (url.pathname === '/rest/v1/auth/mfa/challenge/verify') verifyOrigins.push(url.origin);
  });
  await passwordStep(page, email, SEED_PASSWORD);
  const codeField = page.getByLabel('6-digit authentication code');
  await codeField.waitFor({ state: 'visible', timeout: 30_000 });
  const verified = page.waitForResponse((r) => new URL(r.url()).pathname === '/rest/v1/auth/mfa/challenge/verify', { timeout: 60_000 });
  // A complete 6-digit code submits itself (OtpInput onComplete).
  await codeField.fill(totp(secret));
  expect((await verified).status()).toBe(200);
  await expectSignedIn(page);
  // The second-factor session sticks on this address too.
  await reloadSignedIn(page);
  expect(verifyOrigins).toEqual([webOrigin]);
  await signOut(page);
});
