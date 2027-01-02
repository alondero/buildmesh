import { expect, test, type Locator, type Page } from '@playwright/test';
import { buildInitScript, defaultFixtures } from '../../scripts/ui-mock/tauri-mock.mjs';

const LONG_NAME = 'Rewrite the quarterly billing reconciliation importer';
const BASE_NODE = defaultFixtures.list_agent_nodes[0];
const STATES = [
  { id: 1, status: 'awaiting_input', outcome: 'Needs input' },
  { id: 2, status: 'error', outcome: 'Agent failed' },
  { id: 3, status: 'suspended', cli_session_id: 'session-3', outcome: 'Resume' },
  { id: 4, status: 'running', outcome: null },
  { id: 5, status: 'ready', outcome: null },
];
const MOVED = ['Build', 'Run', 'Terminal', 'Browser', 'Start review or circuit'];

const fixtures = {
  ...defaultFixtures,
  get_mesh_health: null,
  node_changed_files: { files: [], total: 0, summary: { total: 0, added: 0, modified: 0, deleted: 0 } },
  get_open_pr_for_node: {
    pr: { number: 1234, url: 'https://github.com/example/app/pull/1234', title: 'Importer', draft: false },
    remote_state: 'github',
  },
  list_agent_nodes: STATES.map(({ outcome: _, ...state }, position) => ({
    ...BASE_NODE, ...state, position, use_worktree: false, name: LONG_NAME, mesh_id: BASE_NODE.mesh_id,
  })),
};

async function openNodes(page: Page, theme = 'dark', width = 1440) {
  await page.setViewportSize({ width, height: 900 });
  await page.addInitScript(buildInitScript(fixtures));
  await page.addInitScript(value => {
    localStorage.setItem('buildmesh.view-mode', 'all');
    localStorage.setItem('buildmesh.theme', value);
  }, theme);
  await page.goto('/');
  await expect(card(page, 5)).toBeVisible();
}

async function openFullCard(page: Page) {
  const member = { ...fixtures.list_agent_nodes[0], signal_health: 'degraded' };
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.addInitScript(buildInitScript({
    ...fixtures,
    list_agent_nodes: [
      { ...member, id: 1, status: 'suspended', cli_session_id: 'session-1' },
      { ...member, id: 2, status: 'awaiting_input', position: 1 },
    ],
  }));
  await page.addInitScript(() => {
    localStorage.setItem('buildmesh.view-mode', 'all');
    localStorage.setItem('buildmesh.node-groups', '[[1,2]]');
  });
  await page.goto('/');
  await expect(header(page, 1).getByTestId('grid-resume-button')).toBeVisible();
}

const showWindows = (page: Page, titles: string[]) => page.evaluate(names => {
  const mock = (window as unknown as { __BUILDMESH_MOCK__: { emit: (event: string, payload: unknown) => void } }).__BUILDMESH_MOCK__;
  mock.emit('agent-windows-updated', {
    node_id: 1, windows: names.map((title, id) => ({ id, title })), pages: [], instructed: true, took_focus: false, revision: names.length,
  });
}, titles);

const card = (page: Page, id: number) => page.locator(`[data-node-card-id="${id}"]`);
const header = (page: Page, id: number) => card(page, id).getByTestId('grid-node-header');

async function resizeCard(page: Page, id: number, width: number) {
  await header(page, id).evaluate((element, size) => {
    const box = element.parentElement!;
    box.style.cssText += `;width:${size}px;min-width:${size}px;max-width:${size}px;flex:none`;
  }, width);
  await expect.poll(() => header(page, id).evaluate(element => element.parentElement!.getBoundingClientRect().width)).toBe(width);
}

async function expectInside(inner: Locator, outer: { left: number; right: number; top: number; bottom: number }) {
  const box = (await inner.boundingBox())!;
  expect(box.x).toBeGreaterThanOrEqual(outer.left - 0.5);
  expect(box.x + box.width).toBeLessThanOrEqual(outer.right + 0.5);
  expect(box.y).toBeGreaterThanOrEqual(outer.top - 0.5);
  expect(box.y + box.height).toBeLessThanOrEqual(outer.bottom + 0.5);
}

async function expectReadable(page: Page, id: number, outcome: string | null) {
  const bar = header(page, id);
  await expect.poll(() => bar.evaluate(element => element.querySelector('.truncate')!.getBoundingClientRect().width)).toBeGreaterThanOrEqual(60);
  await expect(bar.getByTestId('pr-pill-trigger')).toBeVisible();
  const seen = await bar.evaluate(element => {
    const { left, right, top, bottom } = element.getBoundingClientRect();
    return { left, right, top, bottom };
  });
  for (const button of await bar.locator('button[aria-label], button[data-testid]').all()) await expectInside(button, seen);
  if (!outcome) return;
  const words = bar.getByText(outcome, { exact: true });
  await expect(words).toBeVisible();
  expect(await words.evaluate(element => element.scrollWidth <= element.clientWidth)).toBe(true);
}

for (const width of [180, 240, 380, 500]) {
  test(`a ${width}px card keeps its name, its outcome and its controls in view`, async ({ page }, testInfo) => {
    await openNodes(page);
    for (const { id, outcome } of STATES) {
      await resizeCard(page, id, width);
      await expectReadable(page, id, outcome);
      await testInfo.attach(`${width}px-${STATES[id - 1].status}`, { body: await header(page, id).screenshot(), contentType: 'image/png' });
    }
  });
}

for (const width of [180, 240, 380, 500, 600, 700]) {
  test(`a ${width}px card that needs input, can resume and has a warning, a pull request and windows keeps all of them whole`, async ({ page }, testInfo) => {
    await openFullCard(page);
    const bar = header(page, 1);
    const check = async (name: string) => {
      await expectReadable(page, 1, 'Needs input');
      await expectReadable(page, 1, 'Resume');
      const { x, y, width: wide, height } = (await bar.boundingBox())!;
      await expectInside(bar.getByRole('img', { name: 'Status unreliable' }), { left: x, right: x + wide, top: y, bottom: y + height });
      await testInfo.attach(`${width}px-${name}`, { body: await bar.screenshot(), contentType: 'image/png' });
    };
    await resizeCard(page, 1, width);
    await check('all-but-windows');
    await showWindows(page, ['Space game', 'Level editor']);
    await expect(bar.getByRole('button', { name: '2 windows open in the background. Show' })).toBeVisible();
    await check('all');
  });
}

for (const theme of ['dark', 'light']) {
  test(`five cards in a 900px window keep their names and outcomes in the ${theme} theme`, async ({ page }, testInfo) => {
    await openNodes(page, theme, 900);
    for (const { id, outcome } of STATES) await expectReadable(page, id, outcome);
    await testInfo.attach(`900px-window-${theme}`, { body: await page.screenshot(), contentType: 'image/png' });
  });
}

test('every action that leaves a 180px title bar is reached by keyboard in a menu that stays in the window', async ({ page }) => {
  await openNodes(page);
  await resizeCard(page, 1, 180);
  const trigger = header(page, 1).getByRole('button', { name: 'Agent node actions', exact: true });
  await trigger.press('Enter');
  const menu = page.getByRole('menu', { name: 'Agent node actions' });
  await expectInside(menu, { left: 0, top: 0, right: 1440, bottom: 900 });
  for (const name of [...MOVED, 'Maximize agent node']) {
    await expect(menu.getByRole('menuitem', { name, exact: true })).toBeFocused();
    await page.keyboard.press('ArrowDown');
  }
  for (let step = 0; step < 2; step += 1) await page.keyboard.press('ArrowUp');
  await page.keyboard.press('Enter');
  const dialog = page.getByRole('dialog', { name: 'Start review or circuit' });
  await expect(dialog).toBeVisible();
  await expect(menu).toHaveCount(0);
  await page.keyboard.press('Escape');
  await expect(dialog).toHaveCount(0);
  await expect(trigger).toBeFocused();
});

test('a Terminal started from the menu takes the keyboard', async ({ page }) => {
  await openNodes(page);
  await resizeCard(page, 1, 300);
  await header(page, 1).getByRole('button', { name: 'Agent node actions', exact: true }).press('Enter');
  for (let step = 0; step < 2; step += 1) await page.keyboard.press('ArrowDown');
  await page.keyboard.press('Enter');
  await expect(card(page, 1).getByRole('tab', { name: /^Terminal/ })).toHaveAttribute('aria-selected', 'true');
  await expect(card(page, 1).getByRole('tabpanel').locator('.xterm-helper-textarea')).toBeFocused();
});
