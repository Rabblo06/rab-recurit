import { test, expect } from '@playwright/test';
import { fixtures } from './support/crewflow-fixtures';

/**
 * W4 (owner task 2026-12-22, "only draw visible rows on long tables"): a payroll month is loaded in full from
 * GET /payroll/period, so a busy month can hold thousands of records. In a real browser (real layout, real scrolling)
 * the Records table draws only the rows in view plus an overscan, exposes the true count, follows the page's scroll to
 * the last record, keeps the focused row, and select-all still covers every record. Mocked API (crewflow fixtures).
 */
const N = 2000;
const name = (i: number) => `Staff Test ${String(i + 1).padStart(4, '0')}`;
const rows = Array.from({ length: N }, (_, i) => {
  // Newest first is the default sort, so record i is drawn at row i.
  const startsAt = new Date(Date.UTC(2026, 9, 18, 12) - i * 600_000);
  return {
    attendanceId: `att-${i}`, payrollRecordId: `rec-${i}`, payrollStatus: 'pending_approval', stage: 'ready', attendanceStatus: 'approved',
    staffProfileId: `p-${i}`, staffName: name(i), staffRef: null, staffEmail: `staff${i}@example.test`, staffStatus: 'active', defaultRatePence: 1450,
    roleName: 'Test Role', venueName: `Venue Test ${(i % 3) + 1}`, startsAt: startsAt.toISOString(), endsAt: new Date(startsAt.getTime() + 8 * 3_600_000).toISOString(),
    workedMinutes: 480, payRatePence: 1450, amountPence: 11600, ownHours: false, statement: null,
    allocation: { status: 'allocated', payrollPeriod: { id: 'pp-1', start: '2026-10-12', end: '2026-10-25' }, payday: '2026-11-04', originalPeriod: null, runId: null, runStatus: null },
  };
});

test.use({ viewport: { width: 1440, height: 900 } });

test('Payroll records: 2,000 records draw only the rows in view, with the true count; scroll, focus and select-all work', async ({ page }) => {
  await fixtures(page);
  await page.route('**/rest/v1/payroll/period**', (route) => route.fulfill({ json: { month: '2026-10', timezone: 'Europe/London', rows } }));
  await page.goto('/payroll');
  await page.getByRole('tab', { name: 'Records', exact: true }).click();

  const region = page.getByRole('region', { name: 'Payroll records' });
  const table = region.getByRole('table');
  const drawn = region.locator('tbody tr:not(.virtual-row-spacer)');
  await expect(drawn.first()).toContainText(name(0));
  await expect(table).toHaveAttribute('aria-rowcount', String(N + 1));
  await expect(region.getByText(`${N} records · ${N} staff`)).toBeVisible();
  expect(await drawn.count()).toBeLessThan(100);
  await expect(region.getByText(name(N - 1))).toHaveCount(0);

  // Keyboard focus on a row survives scrolling far away from it.
  const firstBox = region.getByRole('checkbox', { name: new RegExp(`^Select ${name(2)} `) });
  await firstBox.focus();
  const scroller = page.locator('.page-scroll');
  await scroller.evaluate((el) => { el.scrollTop = el.scrollHeight / 2; });
  await expect(region.getByText(name(0), { exact: true })).toHaveCount(0);
  // The rows now drawn (other than the kept, focused one) are from the middle of the month.
  await expect.poll(async () => Number(await drawn.nth(1).getAttribute('aria-rowindex'))).toBeGreaterThan(N / 4);
  await expect(firstBox).toBeFocused();

  // The last record is reachable by scrolling, sits at its true row index, and the DOM stays small.
  await scroller.evaluate((el) => { el.scrollTop = el.scrollHeight; });
  const last = region.getByRole('row', { name: new RegExp(name(N - 1)) });
  await expect(last).toBeVisible();
  await expect(last).toHaveAttribute('aria-rowindex', String(N + 1));
  expect(await drawn.count()).toBeLessThan(100);

  // Select-all covers every record, drawn or not.
  await region.getByLabel('Select all visible records').check();
  await expect(page.getByRole('toolbar', { name: 'Bulk actions for selected records' })).toContainText(/Selected:\s*2,?000/);
  await scroller.evaluate((el) => { el.scrollTop = 0; });
  await expect(region.getByRole('checkbox', { name: new RegExp(`^Select ${name(0)} `) })).toBeChecked();
  await expect(region.getByRole('checkbox', { name: new RegExp(`^Select ${name(1)} `) })).toBeChecked();
});
