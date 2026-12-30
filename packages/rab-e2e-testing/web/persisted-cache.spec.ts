import { test, expect, type Page } from '@playwright/test';
import { fixtures } from './support/crewflow-fixtures';

/**
 * Owner prompt 2026-12-26 §1 / §5, in real Chromium with the mocked API: what the console keeps in IndexedDB across a
 * reload, that nothing outside the allow-list is ever written, and that sign-out, a 401 and an organisation switch
 * empty it; the app still works with IndexedDB blocked. (rab-front shared/lib/query/persist.)
 */

const DB = 'crewflow-query-cache';
const USER = '11111111-1111-4111-8111-111111111111';
const ORG = '33333333-3333-4333-8333-333333333333';
const OTHER_ORG = '44444444-4444-4444-8444-444444444444';
const ALLOWED = new Set(['me', 'auth/capabilities', 'profile/preferences', 'workspace-host', 'manager-workspace']);

async function readStore(page: Page): Promise<Record<string, string>> {
  return page.evaluate(
    (name) =>
      new Promise<Record<string, string>>((resolve, reject) => {
        const open = indexedDB.open(name);
        open.onerror = () => reject(open.error);
        open.onsuccess = () => {
          const db = open.result;
          if (!db.objectStoreNames.contains('entries')) {
            db.close();
            resolve({});
            return;
          }
          const store = db.transaction('entries', 'readonly').objectStore('entries');
          const keys = store.getAllKeys();
          const values = store.getAll();
          values.onsuccess = () => {
            const out: Record<string, string> = {};
            keys.result.forEach((key, i) => (out[String(key)] = values.result[i] as string));
            db.close();
            resolve(out);
          };
          values.onerror = () => reject(values.error);
        };
      }),
    DB,
  );
}

/** Waits until the throttled write has landed (or the store is empty, when `empty`). */
async function storeSettled(page: Page, empty = false): Promise<Record<string, string>> {
  let entries: Record<string, string> = {};
  await expect
    .poll(async () => {
      try {
        entries = await readStore(page);
      } catch {
        return false; // the page was navigating (sign-out, redirect): read again
      }
      return empty ? Object.keys(entries).length === 0 : Object.keys(entries).length === 2;
    }, { timeout: 10_000 })
    .toBe(true);
  return entries;
}

function recordOf(entries: Record<string, string>) {
  const key = entries.current;
  expect(key).toBeTruthy();
  return { key, json: entries[key!]!, record: JSON.parse(entries[key!]!) };
}

async function openDashboard(page: Page) {
  await page.goto('/');
  await expect(page.locator('.nav-item.active')).toHaveText(/Dashboard/);
}

test('only allow-listed layout data is written, keyed by user, organisation and app version', async ({ page }) => {
  await fixtures(page);
  await openDashboard(page);
  // Visit screens that load people, money, offers, shifts and the audit log: none of it may reach the store.
  for (const path of ['/users', '/venues', '/scheduling', '/payroll', '/audit', '/settings/profile']) {
    await page.goto(path);
    await page.waitForTimeout(300);
  }
  const entries = await storeSettled(page);
  const { key, json, record } = recordOf(entries);
  expect(Object.keys(entries).sort()).toEqual(['current', key].sort());
  expect(key).toBe(`cache:${USER}:${ORG}:dev`);
  const keys = record.client.clientState.queries.map((q: { queryKey: unknown[] }) => q.queryKey.filter((s) => typeof s === 'string').join('/'));
  for (const k of keys) expect(ALLOWED.has(k), `saved key ${k}`).toBe(true);
  expect(record.client.clientState.mutations).toEqual([]);
  // No session id anywhere: not in a store key, not in a query key, not in a value.
  const SESSION_ID = '22222222-2222-4222-8222-222222222222';
  for (const k of Object.keys(entries)) expect(k).not.toContain(SESSION_ID);
  for (const q of record.client.clientState.queries) expect(JSON.stringify(q.queryKey)).not.toContain(SESSION_ID);
  // Personal details, session data and every list row stay out.
  for (const secret of ['manager@example.test', '22222222-2222-4222-8222-222222222222', 'Staff Test', 'Venue Test', 'estimatedPayPence', 'earnedPence', 'Manager Test', 'sessionExpiresAt']) {
    expect(json, secret).not.toContain(secret);
  }
});

test('a reload shows the saved layout at once and still asks the server', async ({ page }) => {
  await fixtures(page);
  await openDashboard(page);
  await storeSettled(page);
  const asked: string[] = [];
  page.on('request', (r) => {
    const p = new URL(r.url()).pathname;
    if (p.endsWith('/profile/preferences') || p.endsWith('/manager-workspaces/me') || p.endsWith('/auth/capabilities')) asked.push(p);
  });
  await page.reload();
  await expect(page.locator('.nav-item').first()).toBeVisible();
  await expect.poll(() => asked.some((p) => p.endsWith('/auth/capabilities'))).toBe(true); // the permission list is always re-read
});

test('signing out empties the store before the next page asks anything', async ({ page }) => {
  await fixtures(page);
  await page.route('**/rest/v1/auth/logout', (route) => route.fulfill({ status: 204, body: '' }));
  await openDashboard(page);
  await storeSettled(page);
  await page.goto('/settings/profile');
  const logOut = page.getByRole('complementary', { name: 'Settings navigation' }).getByRole('button', { name: 'Log out' });
  await expect(logOut).toBeVisible();
  // After the revoke, the next page's /auth/me is held: what is read below is what sign-out itself left.
  let release: () => void = () => undefined;
  const held = new Promise<void>((resolve) => (release = resolve));
  await page.route('**/rest/v1/auth/me', async (route) => {
    await held;
    await route.fulfill({ status: 401, contentType: 'application/json', body: JSON.stringify({ statusCode: 401, message: 'Invalid session.' }) }).catch(() => undefined);
  });
  await logOut.click();
  await page.getByRole('alertdialog', { name: 'Log out?' }).getByRole('button', { name: 'Log out', exact: true }).click();
  await expect(page).toHaveURL(/\/login$/);
  await storeSettled(page, true);
  release();
});

test('a session the server no longer accepts (401) empties the store', async ({ page }) => {
  await fixtures(page);
  await openDashboard(page);
  await storeSettled(page);
  await page.route('**/rest/v1/auth/me', (route) => route.fulfill({ status: 401, contentType: 'application/json', body: JSON.stringify({ statusCode: 401, message: 'Invalid session.' }) }));
  await page.route('**/rest/v1/auth/refresh', (route) => route.fulfill({ status: 401, contentType: 'application/json', body: JSON.stringify({ statusCode: 401, message: 'Invalid session.' }) }));
  await page.reload();
  await expect(page).toHaveURL(/\/login$/);
  await storeSettled(page, true);
});

test('an organisation switch deletes the previous user:organisation record', async ({ page }) => {
  await fixtures(page);
  await openDashboard(page);
  const before = recordOf(await storeSettled(page)).key;
  expect(before).toBe(`cache:${USER}:${ORG}:dev`);
  // Same person, now confirmed by the server in another organisation.
  await page.route('**/rest/v1/auth/me', (route) =>
    route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({
      id: USER, sessionId: '22222222-2222-4222-8222-222222222222', organisationId: OTHER_ORG, firstName: 'Test', lastName: 'Manager',
      email: 'manager@example.test', roles: ['manager'], isPlatformAdmin: false, mustResetPassword: false, applicationTarget: 'manager_web',
      sessionExpiresAt: '2099-01-01T00:00:00Z',
    }) }),
  );
  await page.reload();
  await expect(page.locator('.nav-item').first()).toBeVisible();
  await expect.poll(async () => Object.keys(await readStore(page)).includes(before), { timeout: 10_000 }).toBe(false);
  const after = await storeSettled(page);
  expect(recordOf(after).key).toBe(`cache:${USER}:${OTHER_ORG}:dev`);
  expect(Object.keys(after)).not.toContain(before);
  expect(recordOf(after).json).not.toContain(ORG);
});

test('with IndexedDB blocked the console works from memory', async ({ page }) => {
  await page.addInitScript(() => {
    Object.defineProperty(window, 'indexedDB', { configurable: true, get: () => { throw new DOMException('blocked', 'SecurityError'); } });
  });
  const errors: string[] = [];
  page.on('pageerror', (e) => errors.push(e.message));
  await fixtures(page);
  await openDashboard(page);
  await page.goto('/venues');
  await expect(page.getByText('Venue Test 1').first()).toBeVisible();
  expect(errors).toEqual([]);
});
