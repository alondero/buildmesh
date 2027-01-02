import { test, expect, type Page } from '@playwright/test';
import { buildInitScript, defaultFixtures } from '../../scripts/ui-mock/tauri-mock.mjs';

const now = Date.now();
const fixtures = {
  ...defaultFixtures,
  get_node_uplink: {
    node_id: 1,
    structured_chat: 'projected',
    status: 'ready',
    observed_at_ms: now,
    status_since_ms: null,
    updated_at_ms: null,
    revision: 'r1',
    unchanged: false,
    since: null,
    entries: [{ type: 'reply', key: 'a', text: 'Done.' }],
    has_earlier: false,
    unavailable: null,
    sync: 'following',
    read_only: null,
  },
  find_uplink_files: [],
};

async function openRestoredSingleUplink(page: Page) {
  await page.addInitScript({ content: buildInitScript(fixtures) });
  await page.addInitScript(() => {
    localStorage.setItem('buildmesh.node-views', JSON.stringify({ preferred: 'uplink', views: {} }));
    localStorage.setItem('buildmesh.view-mode', 'single');
    localStorage.setItem('buildmesh.navigation-snapshot', JSON.stringify({
      version: 1,
      shellMode: 'workspace',
      viewMode: 'single',
      gridMode: 'mesh',
      selectedMeshId: 1,
      selectedMeshName: 'buildmesh',
      activeNodeId: 1,
      activeNodeName: 'fix-terminal-blank',
    }));
  });

  await page.goto('/');
  await expect(page.getByRole('textbox', { name: 'Message fix-terminal-blank' })).toBeVisible();
  await page.locator('[data-session-id="2"]').click();
  const message = page.getByRole('textbox', { name: 'Message diff-panel-refactor' });
  await expect(message).toBeVisible();
  return message;
}

test('an Uplink message box recovers its height when a node hidden in Single mode is selected', async ({ page }) => {
  const message = await openRestoredSingleUplink(page);
  await expect.poll(async () => (await message.boundingBox())?.height ?? 0).toBeGreaterThanOrEqual(40);
});

test('an Uplink message box refits when its width changes', async ({ page }) => {
  const message = await openRestoredSingleUplink(page);
  await page.setViewportSize({ width: 1280, height: 720 });
  await message.fill('one line '.repeat(40));
  const wide = (await message.boundingBox())!.height;
  await page.setViewportSize({ width: 560, height: 720 });
  await expect.poll(async () => (await message.boundingBox())?.height ?? 0).toBeGreaterThan(wide);
  await page.setViewportSize({ width: 1280, height: 720 });
  await expect.poll(async () => (await message.boundingBox())?.height ?? 0).toBeLessThanOrEqual(wide);
});
