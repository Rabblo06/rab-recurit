import { test, expect, type Page } from '@playwright/test';
import { fixtures } from './support/crewflow-fixtures';

/**
 * Owner prompt 2026-12-26 §2, in real Chromium with the mocked API: hovering (or highlighting) a link downloads the
 * page it opens, exactly once however often it is hovered, and the click then downloads nothing more for that page.
 * The pages used here are not in the shell's idle preload list (shell/consolePages.ts IDLE_PRELOAD_PATHS), so the only
 * thing that can fetch them before the click is the hover.
 */

test.use({ viewport: { width: 1440, height: 900 } });

/** Counts the browser's requests for one page module (Vite dev serves each source file; a build serves its chunk). */
function countModule(page: Page, modulePath: RegExp) {
  let count = 0;
  page.on('request', (request) => {
    if (modulePath.test(new URL(request.url()).pathname)) count += 1;
  });
  return () => count;
}

async function settle(page: Page) {
  await page.waitForLoadState('networkidle');
  await page.waitForTimeout(300);
}

test('sidebar: hovering Help Center twice downloads it once; the click downloads nothing more', async ({ page }) => {
  const helpCenter = countModule(page, /features\/help\/HelpCenter(\.tsx)?$|HelpCenter-[\w-]+\.js$/);
  await fixtures(page);
  await page.goto('/');
  const link = page.getByRole('navigation').or(page.getByRole('complementary', { name: 'Main navigation' })).getByRole('link', { name: 'Help Center' }).first();
  await expect(link).toBeVisible();
  await settle(page);
  expect(helpCenter()).toBe(0);

  await link.hover();
  await expect.poll(helpCenter).toBe(1);
  await page.mouse.move(900, 500);
  await link.hover();
  await link.focus();
  await settle(page);
  expect(helpCenter()).toBe(1);

  await link.click();
  await expect(page).toHaveURL(/\/help$/);
  await expect(page.getByText('Help Center').first()).toBeVisible();
  await settle(page);
  expect(helpCenter()).toBe(1);
});

test('settings: hovering and focusing Experience downloads it once; the click downloads nothing more', async ({ page }) => {
  const experience = countModule(page, /features\/settings\/experience\/ExperiencePage(\.tsx)?$|ExperiencePage-[\w-]+\.js$/);
  await fixtures(page);
  await page.goto('/settings/profile');
  const link = page.getByRole('complementary', { name: 'Settings navigation' }).getByRole('link', { name: 'Experience' });
  await expect(link).toBeVisible();
  await settle(page);
  expect(experience()).toBe(0);

  await link.focus(); // keyboard intent counts too
  await expect.poll(experience).toBe(1);
  await link.hover();
  await page.mouse.move(900, 500);
  await link.hover();
  await settle(page);
  expect(experience()).toBe(1);

  await link.click();
  await expect(page).toHaveURL(/\/settings\/experience$/);
  await settle(page);
  expect(experience()).toBe(1);
});

test('command palette: highlighting Go to Audit Log downloads it once; Enter downloads nothing more', async ({ page }) => {
  const audit = countModule(page, /features\/audit\/AuditLog(\.tsx)?$|AuditLog-[\w-]+\.js$/);
  await fixtures(page);
  await page.goto('/');
  await page.getByRole('button', { name: 'More' }).click();
  const command = page.getByRole('button', { name: 'View Audit Log' });
  await expect(command).toBeVisible();
  await settle(page);
  expect(audit()).toBe(0);

  await command.hover();
  await expect.poll(audit).toBe(1);
  await page.getByRole('button', { name: 'Go to Audit Log' }).hover(); // the same page from another command
  await command.hover();
  await settle(page);
  expect(audit()).toBe(1);

  await command.click();
  await expect(page).toHaveURL(/\/audit$/);
  await settle(page);
  expect(audit()).toBe(1);
});
