import { expect } from '@playwright/test';
import { ELEMENT_VISIBLE_TIMEOUT_MS, LAZY_SURFACE_TIMEOUT_MS, MOUNT_TIMEOUT_MS } from '../../scripts/ui-shot-budgets.mjs';

const LONG_CONFIG_ID = 'launch/careful-reviewer-for-the-long-running-payment-migration-2026';
const LONG_CONFIG_LABEL = 'Careful reviewer for the long-running payment migration';

export default async function ({ page }) {
  await page.setViewportSize({ width: 900, height: 700 });

  const bar = page.getByTestId('active-grid-filters');
  const panel = page.locator('#grid-filter-panel');

  const persistAndReload = async (controls) => {
    await page.addInitScript((payload) => {
      localStorage.setItem('buildmesh.scoped-search-migrated', '1');
      localStorage.setItem('buildmesh.view-mode', 'all');
      localStorage.setItem('buildmesh.grid-controls', JSON.stringify(payload));
    }, controls);
    await page.reload({ waitUntil: 'domcontentloaded' });
    await page.locator('#root > *').first().waitFor({ state: 'attached', timeout: MOUNT_TIMEOUT_MS });
    await expect(bar).toBeVisible({ timeout: LAZY_SURFACE_TIMEOUT_MS });
  };

  const focusedLabel = () =>
    page.evaluate(() => document.activeElement?.getAttribute('data-testid') ?? document.activeElement?.getAttribute('aria-label') ?? '');

  await persistAndReload({ searchQuery: '', provider: LONG_CONFIG_ID, status: null, sortBy: 'custom', sortDirection: 'asc' });

  await expect(bar).toBeVisible();
  await expect(panel).toHaveCount(0);
  const providerChip = page.getByRole('button', { name: `Remove provider filter: ${LONG_CONFIG_LABEL}` });
  await expect(providerChip).toBeVisible({ timeout: ELEMENT_VISIBLE_TIMEOUT_MS });
  await expect(providerChip).toContainText(LONG_CONFIG_LABEL);
  await expect(bar).toContainText('0 of 3 nodes');
  expect(await providerChip.getAttribute('title')).toContain(LONG_CONFIG_ID);

  const barBox = await bar.boundingBox();
  const chipBox = await providerChip.boundingBox();
  expect(barBox, 'active-filters bar has no box').not.toBeNull();
  expect(chipBox, 'provider chip has no box').not.toBeNull();
  expect(barBox.x, 'bar starts off-screen').toBeGreaterThanOrEqual(0);
  expect(barBox.x + barBox.width, 'bar overflows the 900px viewport').toBeLessThanOrEqual(900.5);
  expect(chipBox.x + chipBox.width, 'long provider chip overflows the bar').toBeLessThanOrEqual(barBox.x + barBox.width + 0.5);
  const chipStyle = await providerChip.locator('span').first().evaluate((el) => {
    const style = getComputedStyle(el);
    return { overflow: style.overflow, textOverflow: style.textOverflow };
  });
  expect(chipStyle.overflow, 'long chip label does not clip').toBe('hidden');
  expect(chipStyle.textOverflow, 'long chip label does not ellipsize').toBe('ellipsis');

  await providerChip.focus();
  await page.keyboard.press('Enter');
  await expect(bar).toHaveCount(0);
  expect(await focusedLabel()).toBe('grid-filter-trigger');

  await persistAndReload({ searchQuery: 'fix', provider: 'anthropic', status: 'running', sortBy: 'name', sortDirection: 'desc' });
  await expect(bar).toBeVisible();
  await expect(bar).toContainText('1 of 3 nodes');
  await expect(page.getByRole('button', { name: 'Remove search filter: fix' })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Remove status filter: Running' })).toBeVisible();
  await expect(page.getByRole('button', { name: /Remove sorting: Name/ })).toBeVisible();

  const partialProviderChip = page.getByRole('button', { name: 'Remove provider filter: Claude' });
  await partialProviderChip.focus();
  await page.keyboard.press('Enter');
  await expect(partialProviderChip).toHaveCount(0);
  expect(await focusedLabel()).toBe('Remove status filter: Running');
  await expect(page.getByRole('button', { name: 'Remove search filter: fix' })).toBeVisible();
  await expect(page.getByRole('button', { name: /Remove sorting: Name/ })).toBeVisible();

  await page.getByRole('button', { name: 'Reset all filters and sorting' }).click();
  await expect(bar).toHaveCount(0);
  await expect(panel).toHaveCount(0);

  await persistAndReload({ searchQuery: 'no-such-node-anywhere', provider: null, status: null, sortBy: 'custom', sortDirection: 'asc' });
  await expect(bar).toBeVisible();
  await expect(bar).toContainText('0 of 3 nodes');
  await expect(page.getByText('No nodes match')).toBeVisible();
  const searchChip = page.getByRole('button', { name: 'Remove search filter: no-such-node-anywhere' });
  await searchChip.focus();
  await page.keyboard.press('Enter');
  await expect(bar).toHaveCount(0);
  await expect(page.getByText('No nodes match')).toHaveCount(0);

  await persistAndReload({ searchQuery: '', provider: LONG_CONFIG_ID, status: null, sortBy: 'custom', sortDirection: 'asc' });
  await expect(page.getByRole('button', { name: `Remove provider filter: ${LONG_CONFIG_LABEL}` })).toBeVisible({ timeout: ELEMENT_VISIBLE_TIMEOUT_MS });
  await expect(bar).toContainText('0 of 3 nodes');

  console.log('PASS: persisted active grid filters are identifiable and removable without the popover at 900px');
}
