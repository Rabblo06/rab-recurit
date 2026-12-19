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

/**
 * A signed-in full page load (bootstraps through /auth/refresh). Waits for the page to go quiet first: Firefox aborts a
 * reload issued while the app's own post-sign-in navigation is still in flight (NS_BINDING_ABORTED, seen in CI on
 * 0704301e4). An aborted reload proved nothing, so it is issued again (never skipped) and the assertion is unchanged.
 */
async function reloadSignedIn(page: Page): Promise<void> {
  await page.waitForLoadState('networkidle');
  for (let attempt = 1; ; attempt++) {
    await paceAuth('refresh', 2);
    try {
      await page.reload();
      break;
    } catch (error) {
      if (attempt >= 2 || !/NS_BINDING_ABORTED/.test(String(error))) throw error;
      await page.waitForLoadState('networkidle');
    }
  }
  await expectSignedIn(page);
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
  await paceSignedOutPageLoad();
  await page.reload();
  await expect(page).toHaveURL('/login');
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
  // The second tab's next full load finds no session.
  await paceSignedOutPageLoad();
  await second.reload();
  await expect(second).toHaveURL('/login');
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
