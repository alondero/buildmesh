import { test, expect } from '@playwright/test';
import { buildInitScript, defaultFixtures } from '../../scripts/ui-mock/tauri-mock.mjs';

const baseProvider = defaultFixtures.list_providers[0];
const refreshedProviders = Array.from({ length: 24 }, (_, index) => {
  const id = `clamp-harness-${index}`;
  return {
    ...baseProvider,
    id,
    label: `Clamp Harness ${index}`,
    harness_id: id,
    group_key: id,
  };
});

test('provider dropdown visibly reclamps when refreshed content outgrows the viewport', async ({ page }) => {
  await page.setViewportSize({ width: 700, height: 420 });
  await page.addInitScript({ content: buildInitScript({
    ...defaultFixtures,
    list_meshes: [defaultFixtures.list_meshes[0]],
    list_agent_nodes: [],
  }) });
  await page.goto('/');

  const card = page.locator('[data-mesh-card="1"]');
  await card.getByTestId('spawn-dropdown-toggle').click();
  const menu = page.locator('[data-dropdown-for="mesh-1"][aria-label="Select a provider"]');
  await expect(menu).toBeVisible();

  const initialBox = await menu.boundingBox();
  if (!initialBox) throw new Error('Missing initial provider menu bounds');
  expect(initialBox.y + initialBox.height).toBeLessThanOrEqual(416);

  await menu.evaluate(async (element) => {
    await Promise.all(element.getAnimations().map((animation) => animation.finished));
  });
  await page.evaluate((providers) => {
    const mock = window.__BUILDMESH_MOCK__;
    mock.on('list_providers', providers);
    mock.emit('provider-list-changed', null);
  }, refreshedProviders);

  await expect(page.getByRole('menuitem', { name: 'Clamp Harness 23' })).toBeAttached();
  await expect.poll(async () => {
    const box = await menu.boundingBox();
    return box ? box.y + box.height : Number.POSITIVE_INFINITY;
  }, { timeout: 3000 }).toBeLessThanOrEqual(416);

  const clampedBox = await menu.boundingBox();
  if (!clampedBox) throw new Error('Missing clamped provider menu bounds');
  expect(clampedBox.y).toBeGreaterThanOrEqual(4);
});
