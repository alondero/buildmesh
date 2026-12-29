import { expect, test, type Page } from '@playwright/test';
import { buildInitScript, defaultFixtures } from '../../scripts/ui-mock/tauri-mock.mjs';

const WORKTREE = '/home/dev/projects/a-long-folder-name/api/.buildmesh/worktrees/fix-terminal-blank';

interface MockWindow extends Window {
  __BUILDMESH_MOCK__: { on(command: string, handler: unknown): void };
  moves: unknown[];
}

const fixtures = {
  ...defaultFixtures,
  get_mesh_health: null,
  node_changed_files: { files: [], total: 0, summary: { total: 0, added: 0, modified: 0, deleted: 0 } },
  list_agent_nodes: defaultFixtures.list_agent_nodes.map(node => (node.id === 1
    ? { ...node, name: 'Fix the blank terminal', path: WORKTREE, worktree_path: WORKTREE } : node)),
};

async function openAllNodes(page: Page) {
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.addInitScript(buildInitScript(fixtures));
  await page.addInitScript(() => {
    localStorage.setItem('buildmesh.view-mode', 'all');
    localStorage.setItem('buildmesh.probe-panel-width', '240');
  });
  await page.goto('/');
  await expect(page.locator('[data-node-card-id="2"]')).toBeVisible();
}

const header = (page: Page, id: number) => page.locator(`[data-node-card-id="${id}"]`).getByTestId('grid-node-header');

test('the node header is a group named after the node, and its controls are buttons of their own', async ({ page }) => {
  await openAllNodes(page);
  const bar = header(page, 1);
  await expect(bar).toHaveRole('group');
  await expect(bar).toHaveAccessibleName('Fix the blank terminal');
  await expect(bar.getByRole('button', { name: 'Close agent node', exact: true })).toBeVisible();
  await expect(bar.locator('xpath=ancestor-or-self::*[@role="button" or self::button]')).toHaveCount(0);
  await expect(bar.locator(':is(button, [role="button"]) :is(button, [role="button"])')).toHaveCount(0);
});

test('a node card is still moved by its header', async ({ page }) => {
  await openAllNodes(page);
  await page.evaluate(() => {
    const host = window as unknown as MockWindow;
    host.moves = [];
    host.__BUILDMESH_MOCK__.on('update_agent_node_positions', (args: unknown) => { host.moves.push(args); });
  });
  const from = (await header(page, 1).boundingBox())!;
  const to = (await page.locator('[data-node-card-id="2"]').boundingBox())!;
  await page.mouse.move(from.x + from.width / 2, from.y + from.height / 2);
  await page.mouse.down();
  await page.mouse.move(to.x + to.width - 8, to.y + to.height / 2, { steps: 12 });
  await page.mouse.up();
  await expect.poll(() => page.evaluate(() => (window as unknown as MockWindow).moves.length)).toBe(1);
});

test('the path in the inspector keeps its end when it is cut', async ({ page }) => {
  await openAllNodes(page);
  await page.locator('[data-session-id="1"]').click();
  await page.evaluate(async () => {
    const { useUIStore } = await import('../../src/stores/uiStore.ts');
    useUIStore.getState().openProbeTab('review');
  });
  const path = page.getByTitle(WORKTREE, { exact: true });
  await expect(path).toHaveText(WORKTREE);
  const seen = await path.evaluate(element => {
    const text = element.querySelector('bdi')?.firstChild ?? element.firstChild!;
    const box = element.getBoundingClientRect();
    const shown = (at: number) => {
      const range = document.createRange();
      range.setStart(text, at);
      range.setEnd(text, at + 1);
      const { left, right } = range.getBoundingClientRect();
      return left >= box.left - 0.5 && right <= box.right + 0.5;
    };
    return { cut: element.scrollWidth > element.clientWidth, first: shown(0), last: shown(text.textContent!.length - 1) };
  });
  expect(seen).toEqual({ cut: true, first: false, last: true });
});
