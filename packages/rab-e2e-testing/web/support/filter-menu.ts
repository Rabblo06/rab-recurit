import type { Page } from '@playwright/test';

/**
 * Adds one filter through the toolbar's Filter popover (shared/table-toolbar/FilterPopover.tsx). The new UI uses Arc's
 * FilterToolbar: an "Add filter" button that grows into a two-step menu, a field (menuitem) and then a value
 * (menuitemradio). Rows carry the API key in data-row, so callers pass the same keys the old <select>s used
 * (field `status`, value `active`), never display labels. The Filter popover must already be open.
 */
export async function addFilter(page: Page, field: string, value: string) {
  const toolbar = page.locator('.web-filter-toolbar');
  await toolbar.getByRole('button', { name: 'Add filter', exact: true }).click();
  await toolbar.locator(`[data-current] [role="menuitem"][data-row="${field}"]`).click();
  await toolbar.locator(`[data-current] [role="menuitemradio"][data-row="${value}"]`).click();
}
