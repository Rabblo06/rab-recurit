import { expect, test, type Page } from '@playwright/test';

import { observeAuthCalls, paceAuth, paceSignedOutPageLoad, paceSignIn } from './support/live-pacing';

/**
 * BUG-001 (P1): signed in, then straight back out, when the web app and the API are on different sites.
 *
 * The journey a real user makes: sign in, reload the page, still signed in, sign out, reload, still signed out. It runs
 * on the live `single` stack (live/run-live.sh): the console on http://issac.localhost:<port>, a REAL API, PostgreSQL and
 * Redis. run-live.sh runs this file once per browser project of playwright.live.config.ts: Chromium, Firefox, WebKit, and
 * Firefox with third-party cookies blocked (network.cookie.cookieBehavior = 1).
 *
 * E2E_SINGLE_TOPOLOGY says how the page reaches the API:
 *   one-address  VITE_API_URL=/rest/v1 through the web host's own /rest proxy (the production shape after BUG-001)
 *   cross-site   VITE_API_URL=http://localhost:<api port>/rest/v1: a different site from issac.localhost (main's shape,
 *                used once to reproduce the bug; the session cookie never comes back and the reload signs the user out)
 */
const SEED_EMAIL = process.env.E2E_SEED_EMAIL ?? 'admin@acme.test';
const SEED_PASSWORD = process.env.E2E_SEED_PASSWORD ?? 'ChangeMe123!';
const TOPOLOGY = process.env.E2E_SINGLE_TOPOLOGY ?? 'one-address';

const settingsMode = (page: Page) => page.getByRole('group', { name: 'Navigation modes' }).getByRole('button', { name: 'Settings', exact: true });
const SESSION_COOKIE = /^(__Host-)?crewflow_session$/;

test.setTimeout(240_000);
test.beforeEach(({ context }) => observeAuthCalls(context));

async function signIn(page: Page): Promise<void> {
  await paceSignedOutPageLoad();
  await page.goto('/login');
  await page.getByRole('button', { name: 'Continue with email' }).click();
  await page.getByLabel('Email').fill(SEED_EMAIL);
  await page.getByRole('button', { name: 'Continue', exact: true }).click();
  await page.getByLabel('Password', { exact: true }).fill(SEED_PASSWORD);
  await paceSignIn();
  await page.getByRole('button', { name: 'Sign in', exact: true }).click();
  await expect(page).toHaveURL('/');
  await expect(settingsMode(page)).toBeVisible();
}

test(`sign in, reload, still signed in, sign out (${TOPOLOGY})`, async ({ page, context, baseURL }) => {
  const webOrigin = new URL(baseURL!).origin;
  const webHost = new URL(baseURL!).hostname;
  // Every cookie the browser holds for the web host (a Path=/rest/v1 cookie is not listed for the URL "/").
  const sessionCookies = async () => (await context.cookies()).filter((c) => c.domain === webHost && SESSION_COOKIE.test(c.name));
  const apiOrigins = new Set<string>();
  page.on('request', (request) => {
    const url = new URL(request.url());
    if (url.pathname.startsWith('/rest/')) apiOrigins.add(url.origin);
  });

  await signIn(page);

  // A reload is a fresh page: it is signed in only if the browser sends the session cookie back to the API.
  await paceAuth('refresh', 2);
  await page.reload();
  await expect(page).toHaveURL('/');
  await expect(settingsMode(page)).toBeVisible();
  expect((await sessionCookies()).map((c) => ({ httpOnly: c.httpOnly, sameSite: c.sameSite }))).toEqual([{ httpOnly: true, sameSite: 'Lax' }]);

  // Sign out (Settings → Log out → confirm), then a reload stays signed out: the server revoked the session.
  await settingsMode(page).click();
  await page.getByRole('complementary', { name: 'Settings navigation' }).getByRole('button', { name: 'Log out' }).click();
  await page.getByRole('alertdialog', { name: 'Log out?' }).getByRole('button', { name: 'Log out', exact: true }).click();
  await expect(page).toHaveURL('/login');
  await paceSignedOutPageLoad();
  await page.reload();
  await expect(page).toHaveURL('/login');
  expect(await sessionCookies()).toEqual([]);

  // One address: every API call went to the page's own origin.
  expect([...apiOrigins]).toEqual([webOrigin]);
});
