import { test, expect, type Page, type Request } from '@playwright/test';
import path from 'node:path';

import { fixtures } from '../support/crewflow-fixtures';

/**
 * Settings → Apps and the New function flow, against the real front end with a MOCKED API (job web-mocked). Fictional
 * fixtures only. What is proven here is the browser side: what the person sees and exactly what leaves the browser. The
 * server's own checks (ownership, RLS, flags rechecked per run) are proven by the server's integration tests.
 * Set APPS_SHOT_DIR to also write screenshots (the audit's "after", mocked API).
 */
const SHOTS = process.env.APPS_SHOT_DIR;
const FN_ID = '0b8f2f8e-8a4e-4c51-9d55-0d1d2b0c7a11';
const VIEW = {
  id: FN_ID, name: 'shift-gross', description: '', timeoutSeconds: 300, version: 1, mode: 'code', source: 'export const main = async (params: { a: string }) => ({ a: params.a });',
  guided: null, isTool: true, createdAt: '2026-12-25T00:00:00Z', updatedAt: '2026-12-25T00:00:00Z',
  toolInputSchema: { type: 'object', properties: { a: { type: 'string', description: 'Input for a.' } }, required: ['a'], additionalProperties: false },
};
const LOOKUPS = { lookups: [{ name: 'list_unfilled_shifts', label: 'Unfilled shifts', fields: ['date', 'venue', 'openPlaces'], nameFilter: true, limit: true }] };
const FEATURES = { skills: false, tools: true, usage: false, promptPreview: false, approvals: false, agents: false, agentExecution: false, assistant: false, instructions: false, levels: false, capabilities: false };
const AI_TOOLS = { tools: [{ name: 'list_unfilled_shifts', label: 'Unfilled shifts', summary: 'Shifts that still need staff.', kind: 'read', permission: 'schedule.view', permissionLabel: 'View shifts and schedules', held: true, maxRows: 25, maxBytes: null, requiresApproval: false }] };

interface Api { writes: Array<{ method: string; path: string; body: unknown }>; requests: string[] }

/** The fixture manager, as the organisation's CEO (Settings → AI is CEO-only). Fictional. */
const CEO = {
  id: '11111111-1111-4111-8111-111111111111', sessionId: '22222222-2222-4222-8222-222222222222', organisationId: '33333333-3333-4333-8333-333333333333',
  firstName: 'Test', lastName: 'Manager', email: 'manager@example.test', roles: ['ceo'], isPlatformAdmin: false, mustResetPassword: false,
  applicationTarget: 'manager_web', sessionExpiresAt: '2099-01-01T00:00:00Z',
};

async function appsApi(page: Page, opts: { functions?: unknown[]; testResult?: unknown; ceo?: boolean; noProvider?: boolean } = {}): Promise<Api> {
  await fixtures(page);
  if (opts.ceo) await page.route('**/rest/v1/auth/me', (route) => route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(CEO) }));
  const api: Api = { writes: [], requests: [] };
  const fns = opts.functions ?? [];
  page.on('request', (r: Request) => { if (r.url().includes('/rest/v1/')) api.requests.push(r.url()); });
  await page.route(/\/rest\/v1\/(apps|logic-functions|logic-function-lookups|ai)(\/|\?|$)/, async (route) => {
    const req = route.request();
    const p = new URL(req.url()).pathname.replace('/rest/v1', '');
    const send = (data: unknown, status = 200) => route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(data) });
    if (req.method() !== 'GET') api.writes.push({ method: req.method(), path: p, body: req.postDataJSON() });
    if (p === '/apps/custom') return send({ logicFunctions: { available: true, count: fns.length, items: fns }, roles: { available: false, count: 0, items: [] }, defaultRoles: { available: false, count: 0 } });
    if (p === '/logic-functions' && req.method() === 'GET') return send({ total: fns.length, items: fns });
    if (p === '/logic-functions' && req.method() === 'POST') return send(VIEW, 201);
    if (p === `/logic-functions/${FN_ID}`) return send(VIEW);
    if (p === '/logic-functions/test') return send(opts.testResult ?? { ok: true, value: { a: 'Alex' }, text: '{"a":"Alex"}', outputBytes: 12, durationMs: 3 });
    if (p === '/logic-function-lookups') return send(LOOKUPS);
    if (p === '/ai/capabilities') return send({ tools: [] });
    if (p === '/ai/availability' && opts.noProvider) return send({ available: false, reason: 'not_configured', setup: {}, message: 'not configured', limits: { maxInputChars: 4000, userRatePerMinute: 10, orgDailyTokenBudget: 200000 }, usage: null });
    if (p === '/ai/availability') return send({ available: true, reason: null, limits: { maxInputChars: 4000, userRatePerMinute: 10, orgDailyTokenBudget: 200000 }, usage: { day: '2026-12-25', tokensUsedOrReserved: 0 } });
    if (p === '/ai/settings') return send({ features: FEATURES, limits: { maxInputChars: 4000, userRatePerMinute: 10, orgRatePerMinute: 60, userTurnsPerDay: 100, orgDailyTokenBudget: 200000, orgDailyCostCeilingMicros: 5_000_000, userDailyCostCeilingMicros: 1_000_000 } });
    if (p === '/ai/settings/tools') return send(AI_TOOLS);
    return send({ code: 'NOT_FOUND' }, 404);
  });
  return api;
}

const shot = async (page: Page, name: string) => {
  if (!SHOTS) return;
  await page.waitForTimeout(400); // let the 0.25 s content reveal finish
  await page.screenshot({ path: path.join(SHOTS, `${name}.png`) });
};

test.use({ viewport: { width: 1440, height: 850 } });

test('the Apps link sits right above AI in the settings sidebar and opens Installed', async ({ page }) => {
  await appsApi(page, { ceo: true });
  await page.goto('/settings/profile');
  const nav = page.getByRole('complementary', { name: 'Settings navigation' });
  if (process.env.APPS_DEBUG) page.on('response', (r) => { if (r.url().includes('/ai/')) console.log(r.status(), r.url()); });
  const order = () => nav.locator('a').evaluateAll((as) => as.map((a) => a.getAttribute('aria-label') ?? '').join(','));
  await expect.poll(order).toContain('Members,Apps,AI');
  await nav.getByRole('link', { name: 'Apps' }).click();
  await expect(page).toHaveURL(/\/settings\/apps$/);
  await expect(page.getByRole('link', { name: /Standard/ })).toBeVisible();
  await expect(page.getByRole('link', { name: /Custom/ })).toBeVisible();
  await shot(page, 'apps-installed');
});

test('New function is never underlined (rest, hover, focus, pressed) and loading the editor creates nothing', async ({ page }) => {
  const api = await appsApi(page);
  await page.goto('/settings/apps/custom/functions');
  for (const crumb of await page.getByRole('navigation', { name: 'Breadcrumb' }).getByRole('link').all()) {
    expect(await crumb.evaluate((el) => getComputedStyle(el).textDecorationLine)).toBe('none');
  }
  const create = page.getByRole('link', { name: 'New function' });
  const deco = () => create.evaluate((el) => getComputedStyle(el).textDecorationLine);
  expect(await deco()).toBe('none');
  await create.hover();
  expect(await deco()).toBe('none');
  await create.focus();
  expect(await deco()).toBe('none');
  await page.mouse.down();
  expect(await deco()).toBe('none');
  await page.mouse.move(0, 0); // release away from the link, so the press does not navigate
  await page.mouse.up();
  await shot(page, 'functions-list');
  await create.click();
  await expect(page).toHaveURL(/\/settings\/apps\/custom\/functions\/new$/);
  await expect(page.getByRole('button', { name: 'Save' })).toBeVisible();
  await shot(page, 'fn-new-editor');
  expect(api.writes).toEqual([]);
});

test('Save sends only the declared fields, never organisationId, and opens the saved function', async ({ page }) => {
  const api = await appsApi(page);
  await page.goto('/settings/apps/custom/functions/new?tab=settings');
  await page.getByLabel('Function name').fill('shift-gross');
  await page.getByRole('button', { name: 'Save' }).click();
  await expect(page).toHaveURL(new RegExp(`/settings/apps/custom/functions/${FN_ID}`));
  expect(api.writes).toHaveLength(1);
  const { method, path: p, body } = api.writes[0]!;
  expect([method, p]).toEqual(['POST', '/logic-functions']);
  expect(Object.keys(body as object).sort()).toEqual(['description', 'guided', 'isTool', 'mode', 'name', 'source', 'timeoutSeconds']);
  expect(JSON.stringify(body)).not.toMatch(/organisationId|ownerId|status/);
});

test('Triggers: only the AI tool is live; HTTP, Cron, Database event and Workflow action are Coming soon and never saved', async ({ page }) => {
  const api = await appsApi(page);
  await page.goto('/settings/apps/custom/functions/new?tab=triggers');
  await expect(page.getByRole('switch', { name: 'AI tool' })).toBeEnabled();
  for (const label of ['HTTP', 'Cron', 'Database event', 'Workflow action']) {
    const toggle = page.getByRole('switch', { name: `${label} (coming soon)` });
    await expect(toggle).toBeDisabled();
    await toggle.click({ force: true });
    await expect(toggle).toHaveAttribute('aria-checked', 'false');
    await expect(page.locator('section.lf-soon', { has: toggle })).toContainText('Coming soon');
  }
  await page.getByRole('navigation', { name: 'Function sections' }).getByRole('button', { name: 'Test' }).click();
  await expect(page.getByRole('button', { name: 'Fill sample input' })).toBeVisible();
  await expect(page.getByRole('button', { name: /HTTP sample input|Cron sample input|Database event sample input|Workflow action sample input/ })).toHaveCount(0);
  await page.goto('/settings/apps/custom/functions/new?tab=settings');
  await page.getByLabel('Function name').fill('shift-gross');
  await page.getByRole('button', { name: 'Save' }).click();
  await expect(page).toHaveURL(new RegExp(`/settings/apps/custom/functions/${FN_ID}`));
  // No trigger setting is ever sent (the server answers 400 TRIGGER_COMING_SOON to one): only isTool.
  expect(api.writes[0]!.body).not.toHaveProperty('triggers');
  expect((api.writes[0]!.body as { isTool: boolean }).isTool).toBe(true);
});

test('a saved function lists the AI tool parameters the server derived (toolInputSchema)', async ({ page }) => {
  await appsApi(page, { functions: [{ id: FN_ID, name: 'shift-gross', description: '', timeoutSeconds: 300, version: 1, isTool: true, updatedAt: '2026-12-25T00:00:00Z' }] });
  await page.goto(`/settings/apps/custom/functions/${FN_ID}?tab=triggers`);
  const row = page.locator('.lf-schema .cfa-row');
  await expect(row).toHaveCount(1);
  await expect(row).toHaveText(/a\s*string\s*Yes/);
});

test('with no AI provider set up, the editor says chat cannot use the function yet', async ({ page }) => {
  await appsApi(page, { noProvider: true });
  await page.goto('/settings/apps/custom/functions/new?tab=triggers');
  await expect(page.getByRole('status').filter({ hasText: "AI isn't set up yet" })).toContainText('You can still save it and run it on the Test tab.');
});

test('Cancel on an edited new function asks, then leaves without creating anything', async ({ page }) => {
  const api = await appsApi(page);
  await page.goto('/settings/apps/custom/functions/new?tab=settings');
  await page.getByLabel('Function name').fill('changed-name');
  page.once('dialog', (d) => d.accept());
  await page.getByRole('link', { name: 'Cancel' }).click();
  await expect(page).toHaveURL(/\/settings\/apps\/custom\/functions$/);
  expect(api.writes).toEqual([]);
});

test('an out-of-range timeout is refused before any request', async ({ page }) => {
  const api = await appsApi(page);
  await page.goto('/settings/apps/custom/functions/new?tab=settings');
  await page.getByLabel('Timeout in seconds').fill('901');
  await page.getByRole('button', { name: 'Save' }).click();
  await expect(page.getByRole('alert')).toContainText('between 1 and 900 seconds');
  await shot(page, 'fn-new-settings-timeout-invalid');
  expect(api.writes).toEqual([]);
});

test('Run Function shows a runner failure with its line, as plain text', async ({ page }) => {
  const api = await appsApi(page, { testResult: { ok: false, error: { code: 'PARSE_ERROR', message: '<b>Unexpected token</b>', line: 2, column: 5 }, durationMs: 1 } });
  await page.goto('/settings/apps/custom/functions/new?tab=test');
  await page.getByRole('button', { name: /Run Function/ }).click();
  const alert = page.getByRole('alert');
  await expect(alert).toHaveText('Line 2 · <b>Unexpected token</b>');
  expect(await alert.locator('b').count()).toBe(0);
  expect(api.writes.map((w) => w.path)).toEqual(['/logic-functions/test']);
  // The be-exec draft body: the program and the editor's JSON text only, never the name, triggers or any id.
  expect(Object.keys(api.writes[0]!.body as object).sort()).toEqual(['input', 'mode', 'source', 'timeoutSeconds']);
  expect(typeof (api.writes[0]!.body as { input: unknown }).input).toBe('string');
  await shot(page, 'fn-new-test-failure');
});

test('demo-only query parameters never reach the API', async ({ page }) => {
  const api = await appsApi(page, { functions: [{ id: FN_ID, name: 'shift-gross', description: '', timeoutSeconds: 300, version: 1, isTool: true, updatedAt: '2026-12-25T00:00:00Z' }] });
  await page.goto('/settings/apps/custom/functions?role=platformAdmin&viewAs=ceo');
  await expect(page.getByRole('link', { name: /shift-gross/ })).toBeVisible();
  expect(api.requests.filter((u) => /role=|viewAs/.test(u))).toEqual([]);
});

test('Workspace AI → Tools: New tool opens the editor in Guided mode', async ({ page }) => {
  const api = await appsApi(page, { ceo: true });
  await page.goto('/settings/ai?tab=tools');
  const link = page.getByRole('link', { name: 'New tool', exact: true });
  await expect(link).toHaveAttribute('href', '/settings/apps/custom/functions/new?from=ai');
  await shot(page, 'ai-tools-new-tool');
  await link.click();
  await expect(page.getByRole('button', { name: 'Guided', pressed: true })).toBeVisible();
  expect(api.writes).toEqual([]);
});

// Audit screenshots only (APPS_SHOT_DIR set): every Apps page, light and dark, desktop and mobile. Skipped in CI.
const AUDIT: Array<[string, string]> = [
  ['apps', '/settings/apps'],
  ['apps-standard', '/settings/apps/standard'],
  ['apps-custom', '/settings/apps/custom'],
  ['apps-custom-functions', '/settings/apps/custom/functions'],
  ['fn-new-editor', '/settings/apps/custom/functions/new'],
  ['fn-new-settings', '/settings/apps/custom/functions/new?tab=settings'],
  ['fn-new-test', '/settings/apps/custom/functions/new?tab=test'],
  ['fn-new-triggers', '/settings/apps/custom/functions/new?tab=triggers'],
  ['fn-new-from-ai', '/settings/apps/custom/functions/new?from=ai'],
  ['fn-unavailable', '/settings/apps/custom/functions/00000000-0000-4000-8000-000000000000'],
];
for (const theme of ['light', 'dark'] as const) {
  for (const [vp, size] of [['desktop', { width: 1440, height: 850 }], ['mobile', { width: 390, height: 810 }]] as const) {
    test(`audit screenshots, ${theme} ${vp}`, async ({ page }) => {
      test.skip(!SHOTS, 'audit screenshots only');
      await page.setViewportSize(size);
      await appsApi(page, { functions: [{ id: FN_ID, name: 'shift-gross', description: 'Gross pay for a shift', timeoutSeconds: 300, version: 1, isTool: true, updatedAt: '2026-12-25T00:00:00Z' }] });
      await page.route('**/rest/v1/profile/preferences', (route) => route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ theme }) }));
      for (const [id, route] of AUDIT) {
        await page.goto(route);
        await page.waitForTimeout(700);
        await page.screenshot({ path: path.join(SHOTS!, 'ceo-fixture', theme, vp, id, 'top', 'after-mocked.png') });
        await page.screenshot({ path: path.join(SHOTS!, 'ceo-fixture', theme, vp, id, 'full', 'after-mocked.png'), fullPage: true });
      }
    });
  }
}
