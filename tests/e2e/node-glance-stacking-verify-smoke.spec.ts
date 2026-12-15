import { test, expect } from '@playwright/test';
import { buildInitScript, defaultFixtures } from '../../scripts/ui-mock/tauri-mock.mjs';

test('a Node Glance that opens while Settings is open stays beneath the dialog', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 900 });
  await page.addInitScript({ content: buildInitScript(defaultFixtures) });
  await page.goto('/');
  await page.getByRole('button', { name: 'More', exact: true }).dispatchEvent('click');
  await page.getByTestId('titlebar-overflow-settings').dispatchEvent('click');
  await expect(page.getByRole('dialog', { name: 'Settings', exact: true })).toBeVisible();

  await page.locator('[data-session-item]').first().dispatchEvent('pointerover', { pointerType: 'mouse' });
  const glance = page.getByRole('tooltip');
  await expect(glance).toBeAttached();

  const box = await glance.boundingBox();
  expect(box).not.toBeNull();
  const glanceIsOnTop = await page.evaluate(({ x, y }) => !!document.elementFromPoint(x, y)?.closest('[role="tooltip"]'),
    { x: box!.x + box!.width / 2, y: box!.y + box!.height / 2 });
  expect(glanceIsOnTop).toBe(false);
});
