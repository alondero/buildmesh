import { expect, test, type Locator, type Page } from '@playwright/test';
import { buildInitScript, defaultFixtures } from '../../scripts/ui-mock/tauri-mock.mjs';
import { expandMeshCards } from './utils/state-waits';

const provider = defaultFixtures.list_providers[0];
const providers = Array.from({ length: 12 }, (_, index) => ({
  ...provider, id: `harness-${index}`, label: `Harness ${index}`, harness_id: `harness-${index}`, group_key: `harness-${index}`,
}));

async function boot(page: Page, meshCount: number, size = { width: 1280, height: 640 }, fixtures = {}) {
  await page.setViewportSize(size);
  await page.addInitScript({ content: buildInitScript({
    ...defaultFixtures,
    acknowledge_pty_output: null,
    list_providers: providers,
    list_meshes: [
      ...defaultFixtures.list_meshes,
      ...Array.from({ length: Math.max(0, meshCount - defaultFixtures.list_meshes.length) }, (_, index) => ({
        ...defaultFixtures.list_meshes[0], id: 100 + index, name: `mesh-${index}`,
      })),
    ],
    list_agent_nodes: defaultFixtures.list_agent_nodes.map(node => ({ ...node, status: 'running' })),
    ...fixtures,
  }) });
  await page.goto('/');
  await expect(page.locator('[data-mesh-card]')).toHaveCount(Math.max(meshCount, 2));
}

async function expectInsideWindow(page: Page, menu: Locator) {
  await expect(menu).toBeVisible();
  const { width, height } = page.viewportSize()!;
  await expect.poll(async () => {
    const box = await menu.boundingBox();
    return box !== null && box.x >= 0 && box.y >= 0 && box.x + box.width <= width && box.y + box.height <= height;
  }, { timeout: 3000 }).toBe(true);
}

function scrollArea(card: Locator) {
  return card.evaluate(element => {
    let node = element.parentElement;
    while (node && getComputedStyle(node).overflowY !== 'auto') node = node.parentElement;
    return { top: node!.scrollTop, height: node!.scrollHeight };
  });
}

test('the spawn menu near the bottom of the sidebar leaves the list where it was', async ({ page }) => {
  await boot(page, 14);
  const card = page.locator('[data-mesh-card]').last();
  await card.scrollIntoViewIfNeeded();
  const before = await scrollArea(card);
  const toggle = card.getByTestId('spawn-dropdown-toggle');
  await toggle.click();
  const menu = page.locator('[aria-label="Select a provider"][data-dropdown-for]');
  await expectInsideWindow(page, menu);
  expect(await scrollArea(card)).toEqual(before);

  await page.keyboard.press('End');
  await expect(page.locator('[data-spawn-id="harness-11"]')).toBeInViewport();
  const scrolled = await menu.evaluate(element => element.scrollTop);
  await page.waitForTimeout(100);
  expect(await menu.evaluate(element => element.scrollTop)).toBe(scrolled);
  expect(await scrollArea(card)).toEqual(before);
  await page.keyboard.press('Escape');
  await expect(menu).toHaveCount(0);
  await expect(toggle).toBeFocused();
});

test('the terminal menu stays on screen in the bottom-right corner and takes the keyboard', async ({ page }) => {
  await boot(page, 2);
  await expandMeshCards(page);
  await page.locator('[data-session-id="1"]').click();
  const pane = page.locator('[data-node-id="1"]:has(.xterm)');
  await expect(pane).toBeVisible();
  const box = (await pane.boundingBox())!;
  const corner = { x: box.x + box.width - 12, y: box.y + box.height - 12 };
  await page.mouse.click(corner.x, corner.y, { button: 'right' });
  const menu = page.getByRole('menu', { name: 'Terminal actions' });
  await expectInsideWindow(page, menu);
  await expect(menu.getByRole('menuitem', { name: /^Paste/ })).toBeFocused();
  await page.keyboard.press('ArrowDown');
  await expect(menu.getByRole('menuitem', { name: /^Select All/ })).toBeFocused();
  await page.keyboard.press('Escape');
  await expect(menu).toHaveCount(0);
  await expect(pane.locator('textarea')).toBeFocused();

  await page.mouse.click(corner.x, corner.y, { button: 'right' });
  await menu.getByRole('menuitem', { name: /^Find/ }).click();
  await expect(page.getByPlaceholder('Find...')).toBeFocused();
  await page.mouse.click(corner.x, corner.y, { button: 'right' });
  await menu.getByRole('menuitem', { name: /^Find/ }).click();
  await expect(menu).toHaveCount(0);
  await page.waitForTimeout(100);
  await expect(page.getByPlaceholder('Find...')).toBeFocused();
});

test('submenus of a low node row stay on screen', async ({ page }) => {
  await boot(page, 2);
  await expandMeshCards(page);
  const row = page.locator('[data-session-id]').last();
  const rowBox = (await row.boundingBox())!;
  await page.setViewportSize({ width: 1280, height: Math.ceil(rowBox.y + rowBox.height + 60) });
  await row.click({ button: 'right' });
  await page.getByTestId('regenerate-trigger').hover();
  const picker = page.getByTestId('regenerate-submenu');
  await expectInsideWindow(page, picker);
  await expect.poll(() => picker.evaluate(element => element.contains(document.activeElement))).toBe(true);
  await page.mouse.wheel(0, 100);
  await expect(picker).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(picker).toHaveCount(0);

  await page.locator('[data-mesh-card]').last().locator('[id^="mesh-item-name-"]').click({ button: 'right' });
  await page.getByRole('menuitem', { name: 'Tools' }).click();
  await expectInsideWindow(page, page.getByRole('menu', { name: 'Tools' }));
});

test('the node header picker stays on screen', async ({ page }) => {
  await boot(page, 2, { width: 900, height: 420 });
  await expandMeshCards(page);
  await page.locator('[data-session-id="1"]').click();
  await page.locator('button[aria-label="Agent node actions"]:visible').first().click();
  await expectInsideWindow(page, page.locator('[data-dropdown-for^="grid-node-kebab-menu"]:has([role="menu"])'));
  await page.getByTestId('grid-regenerate-trigger').hover();
  await expectInsideWindow(page, page.getByTestId('grid-regenerate-submenu'));
});

test('an open node header picker hides with its menu and returns with it', async ({ page }) => {
  await boot(page, 2, { width: 900, height: 420 });
  await expandMeshCards(page);
  await page.locator('[data-session-id="1"]').click();
  const toggle = page.locator('button[aria-label="Agent node actions"]:visible').first();
  await toggle.click();
  const trigger = page.getByTestId('grid-regenerate-trigger');
  await expect(trigger).toBeEnabled();
  await trigger.focus();
  await page.keyboard.press('ArrowRight');
  const picker = page.getByTestId('grid-regenerate-submenu');
  await expectInsideWindow(page, picker);
  const focusInPicker = () => picker.evaluate(element => element.contains(document.activeElement));
  await expect.poll(focusInPicker).toBe(true);

  const shift = (top: string) => toggle.evaluate((element, offset) => {
    element.style.position = 'relative';
    element.style.top = offset;
    document.dispatchEvent(new Event('scroll'));
  }, top);
  await shift('-2000px');
  await expect(picker).toHaveCSS('clip-path', 'inset(100%)');
  expect(await focusInPicker()).toBe(true);
  await shift('0px');
  await expect(picker).toHaveCSS('clip-path', 'none');
  await expectInsideWindow(page, picker);
});

for (const probeWidth of [240, 420]) {
  test(`the merge strategy menu leaves a ${probeWidth}px Probe where it was`, async ({ page }) => {
    const items = Array.from({ length: 12 }, (_, index) => ({
      number: 200 + index, title: `Change ${index}`, body: '', url: `https://github.com/acme/demo/pull/${200 + index}`,
      state: 'open', draft: false, head_ref: `change-${index}`, head_repo_owner: 'acme',
      head_repo_clone_url: 'https://github.com/acme/demo.git', head_sha: 'a'.repeat(40), author: 'bob',
      mergeable: true, mergeable_state: 'clean',
    }));
    await page.addInitScript(width => localStorage.setItem('buildmesh.probe-panel-width', String(width)), probeWidth);
    await boot(page, 2, { width: 1280, height: 600 }, { get_repo_pulls: {
      items, next_cursor: null, remote_state: 'github',
      completeness: { returned: 12, pages_fetched: 1, complete: true, incomplete_reason: null, reported_total: null },
    } });
    await page.locator('#mesh-item-name-1').click();
    await page.getByTestId('titlebar-command-search').click();
    await page.getByTestId('command-omnibar-tool-groups').getByRole('button', { name: /pull requests/i }).click();
    const trigger = page.getByRole('button', { name: /^Choose merge strategy/ }).last();
    await trigger.scrollIntoViewIfNeeded();
    const spawnHeight = (await page.locator('#probe-tab-panel').getByTestId('spawn-dropdown-toggle').last().boundingBox())!.height;
    for (const half of [page.getByRole('button', { name: /^Merge pull request/ }).last(), trigger]) {
      const box = (await half.boundingBox())!;
      expect(box.height).toBe(spawnHeight);
      expect(Math.min(box.width, box.height)).toBeGreaterThanOrEqual(24);
    }
    const row = page.locator('[data-pr-row]').last();
    const number = (await row.getByText('#211', { exact: true }).boundingBox())!;
    const mergeBox = (await row.getByRole('button', { name: /^Merge pull request/ }).boundingBox())!;
    expect(number.x + number.width).toBeLessThanOrEqual(mergeBox.x);
    const before = await scrollArea(trigger);
    await trigger.click();
    const menu = page.locator('[data-dropdown-for^="pr-method"][role="menu"]');
    await expectInsideWindow(page, menu);
    expect(await scrollArea(trigger)).toEqual(before);
    await page.keyboard.press('Escape');
    await expect(menu).toHaveCount(0);
    await expect(trigger).toBeFocused();
    await expect(trigger).toHaveCSS('outline-style', 'solid');
    await expect(trigger).toHaveCSS('outline-offset', '-2px');
    await page.keyboard.press('Shift+Tab');
    const merge = row.getByRole('button', { name: /^Merge pull request/ });
    await expect(merge).toBeFocused();
    await expect(merge).toHaveCSS('outline-offset', '-2px');
  });
}

for (const probeWidth of [240, 420]) {
  test(`pull request actions stay clear of the number in a ${probeWidth}px Probe`, async ({ page }) => {
    await page.addInitScript(width => localStorage.setItem('buildmesh.probe-panel-width', String(width)), probeWidth);
    await boot(page, 2, { width: 1280, height: 600 }, { get_repo_pulls: {
      items: [{
        number: 3518, title: 'Cancel only the move on Escape and keep the view', body: 'Why it changed', url: 'https://github.com/acme/demo/pull/3518',
        state: 'open', draft: false, head_ref: 'change', head_repo_owner: 'acme',
        head_repo_clone_url: 'https://github.com/acme/demo.git', head_sha: 'a'.repeat(40), author: 'bob',
        mergeable: true, mergeable_state: 'clean',
      }],
      next_cursor: null, remote_state: 'github',
      completeness: { returned: 1, pages_fetched: 1, complete: true, incomplete_reason: null, reported_total: null },
    } });
    await page.locator('#mesh-item-name-1').click();
    await page.getByTestId('titlebar-command-search').click();
    await page.getByTestId('command-omnibar-tool-groups').getByRole('button', { name: /pull requests/i }).click();
    const row = page.locator('[data-pr-row="3518"]');
    const expectClear = async (names: RegExp[]) => {
      const rowBox = (await row.boundingBox())!;
      const number = (await row.getByText('#3518', { exact: true }).boundingBox())!;
      for (const name of names) {
        const box = (await row.getByRole('button', { name }).boundingBox())!;
        const clear = box.x >= number.x + number.width || box.y >= number.y + number.height;
        expect.soft(clear, `${name} clears the number`).toBe(true);
        expect.soft(box.x >= rowBox.x && box.x + box.width <= rowBox.x + rowBox.width, `${name} stays in the row`).toBe(true);
        expect.soft(Math.min(box.width, box.height), `${name} target`).toBeGreaterThanOrEqual(24);
      }
    };
    await row.getByRole('button', { name: /^Merge pull request/ }).waitFor();
    await expectClear([/^Merge pull request/, /^Choose merge strategy/, /^View changes/]);
    for (const [option, label] of [['Squash and merge', 'Squash'], ['Create a merge commit', 'Merge commit'], ['Rebase and merge', 'Rebase']]) {
      await row.getByRole('button', { name: /^Choose merge strategy/ }).click();
      await page.getByRole('menuitem', { name: option }).click();
      await expect(row.getByRole('button', { name: /^Confirm/ })).toHaveText(label);
      await expectClear([/^Confirm/, /^Cancel merge/, /^View changes/]);
      await row.getByRole('button', { name: /^Cancel merge/ }).click();
    }
  });
}
