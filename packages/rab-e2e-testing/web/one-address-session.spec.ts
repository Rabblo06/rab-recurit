import { expect, test, type BrowserContext, type Locator, type Page } from '@playwright/test';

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

/**
 * BUG-018: each sign-in step (welcome, email, password) fades in (Login.tsx `stepVariants`, 200 ms, AnimatePresence
 * mode="wait"). In Firefox, a click that landed while the email step was still fading in was lost now and then: four CI
 * runs (51115810022, 51114173040, 51392453261 attempts 1 and 2) show Playwright reporting the Continue click done at about
 * 25-40 % opacity, after which the page never reacted (no DOM change, no exit, the Password field never came). A Firefox
 * diagnostic (40 fresh-context sign-ins, PR #477) saw every click that lands on a settled or later step reach the page as
 * mousedown -> click -> submit, handled by the app; clicking 600 ms after the fill (no form-history dropdown in the way)
 * never lost one. So act on a step the way a person does: once it is fully shown. `control` is the field or button the
 * test is about to use; its step is the card's child that holds it. Shown = no animation left on the step and opacity 1.
 * Waits on the real condition, never a fixed time; the assertions that follow are unchanged.
 */
async function stepShown(control: Locator): Promise<void> {
  const step = control.locator('xpath=ancestor::div[parent::div[contains(concat(" ", normalize-space(@class), " "), " auth-form-card ")]]');
  await expect
    .poll(() => step.evaluate((el) => el.getAnimations().length === 0 && getComputedStyle(el).opacity === '1'), { timeout: 15_000 })
    .toBe(true);
}

async function passwordStep(page: Page, email: string, password: string, opts: { onLoginPage?: boolean } = {}): Promise<void> {
  // `onLoginPage`: the app's own full load of /login has already landed (signOutToLoginPage); a second goto would race it.
  if (!opts.onLoginPage) await loadSignInPage(page);
  const start = page.getByRole('button', { name: 'Continue with email' });
  await stepShown(start);
  await start.click();
  const emailField = page.getByLabel('Email');
  await stepShown(emailField);
  await emailField.fill(email);
  await page.getByRole('button', { name: 'Continue', exact: true }).click();
  const passwordField = page.getByLabel('Password', { exact: true });
  await stepShown(passwordField);
  await passwordField.fill(password);
  await paceSignIn();
  await page.getByRole('button', { name: 'Sign in', exact: true }).click();
}

async function expectSignedIn(page: Page): Promise<void> {
  await expect(page).toHaveURL('/');
  await expect(settingsMode(page)).toBeVisible();
}

async function signIn(page: Page, email = SEED_EMAIL, password = SEED_PASSWORD, opts: { onLoginPage?: boolean } = {}): Promise<void> {
  await passwordStep(page, email, password, opts);
  await expectSignedIn(page);
}

/** Settings → Log out → confirm. */
async function signOut(page: Page): Promise<void> {
  await settingsMode(page).click();
  await page.getByRole('complementary', { name: 'Settings navigation' }).getByRole('button', { name: 'Log out' }).click();
  await page.getByRole('alertdialog', { name: 'Log out?' }).getByRole('button', { name: 'Log out', exact: true }).click();
  await expect(page).toHaveURL('/login');
}

const SIGNED_OUT_MARKER = '__e2eBeforeSignOut';

/**
 * BUG-038: Settings → Log out → confirm, then wait for the APP's own full page load of /login to land. Sign-out ends in
 * `window.location.assign('/login')` (shared/lib/sign-out.ts), but the URL can read /login before that document request
 * is made, so `toHaveURL('/login')` passes early and a following `page.goto('/login')` races the app's navigation:
 * "page.goto: Navigation to …/login is interrupted by another navigation to …/login". Here the old document is marked
 * before the click; the wait ends only when a NEW document (no marker) has loaded at /login and shows the sign-in screen.
 */
async function signOutToLoginPage(page: Page): Promise<void> {
  await settingsMode(page).click();
  await page.getByRole('complementary', { name: 'Settings navigation' }).getByRole('button', { name: 'Log out' }).click();
  await page.evaluate((marker) => {
    (window as unknown as Record<string, unknown>)[marker] = true;
  }, SIGNED_OUT_MARKER);
  // The app's /login load bootstraps through /auth/refresh (up to 2 calls), like any signed-out page load.
  await paceSignedOutPageLoad();
  await page.getByRole('alertdialog', { name: 'Log out?' }).getByRole('button', { name: 'Log out', exact: true }).click();
  await expect
    .poll(
      () =>
        page
          .evaluate((marker) => (window as unknown as Record<string, unknown>)[marker] ?? null, SIGNED_OUT_MARKER)
          .catch(() => 'navigating'),
      { timeout: 30_000 },
    )
    .toBeNull();
  await page.waitForURL('/login', { waitUntil: 'load' });
  await expect(page.getByRole('button', { name: 'Continue with email' })).toBeVisible();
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

/**
 * BUG-041: the sign-in screen as a NEW document. Right after a sign-out the app's own redirect to /login
 * (api.ts clearSessionAndRedirect) can still be in flight, and it then abandons this goto ("interrupted by another
 * navigation to /login": CI run 52099151890 attempt 1, 62b8cdea6, single-webkit). Same retry as `fullLoad`: the page is
 * marked first, an abandoned attempt waits (bounded) for the navigation that won, and the next attempt loads /login again.
 * Afterwards the marker must be gone, so a goto that never loaded a new document still fails.
 */
async function loadSignInPage(page: Page): Promise<void> {
  for (let attempt = 1; ; attempt++) {
    await paceSignedOutPageLoad();
    try {
      await page.evaluate((marker) => {
        (window as unknown as Record<string, unknown>)[marker] = true;
      }, FRESH_MARKER);
      await page.goto('/login');
      break;
    } catch (error) {
      if (attempt >= 3 || !isAbandonedNavigation(page, error)) throw error;
      await page.waitForEvent('load', { timeout: SUPERSEDING_LOAD_MS }).catch(() => undefined);
    }
  }
  await expect(page).toHaveURL('/login');
  await expectFreshDocument(page);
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
  const [firstSession] = await sessionCookies(context, webHost);
  expect(firstSession?.value).toBeTruthy();
  // BUG-038: wait for the app's own /login load instead of racing it with a second goto.
  await signOutToLoginPage(page);
  expect(await sessionCookies(context, webHost)).toEqual([]);
  await signIn(page, MANAGER_A_EMAIL, MANAGER_PASSWORD, { onLoginPage: true });
  await reloadSignedIn(page);

  const me = await page.request.get('/rest/v1/auth/me');
  expect(me.status()).toBe(200);
  const body = await me.json();
  expect(String(body.email ?? body.user?.email).toLowerCase()).toBe(MANAGER_A_EMAIL.toLowerCase());
  const cookies = await sessionCookies(context, webHost);
  expect(cookies).toHaveLength(1);
  // A new session, not the first user's cookie carried over.
  expect(cookies[0]!.value).not.toBe(firstSession!.value);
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
