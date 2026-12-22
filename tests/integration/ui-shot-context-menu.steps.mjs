import assert from 'node:assert/strict';

const settled = (page) => page.waitForFunction(() => document.getAnimations().every((animation) => animation.playState !== 'running'
    || animation.effect?.getTiming().iterations === Infinity));

export default async function ({ page }) {
  const rows = page.locator('[id^="node-item-name-"]');
  await rows.first().waitFor();
  let target;
  for (let height = 320; !target && height >= 160; height -= 10) {
    await page.setViewportSize({ width: 1280, height });
    const visible = await rows.evaluateAll((names) => names.map((name) => {
      const { left, top, width, height: rowHeight } = name.getBoundingClientRect();
      const x = left + Math.min(10, width / 2);
      const y = top + rowHeight / 2;
      return { x, y, visible: name.contains(document.elementFromPoint(x, y)) };
    }).filter((row) => row.visible));
    target = visible.find((row) => height - row.y < 50 && height - row.y > 15);
  }
  assert.ok(target, 'no node row sits near the bottom of the window');
  await page.mouse.click(target.x, target.y, { button: 'right' });

  const menu = page.locator('[role="menu"][data-dropdown-for^="node"]');
  await menu.waitFor();
  await settled(page);
  const placed = await menu.boundingBox();
  const { height } = page.viewportSize();
  console.log(JSON.stringify({ viewportHeight: height, clickedAt: target.y, menuTop: placed.y, menuBottom: placed.y + placed.height }));
  assert.ok(placed.y + placed.height <= height - 3.5, 'the node menu is closer than its 4px margin to the bottom edge');

  const focused = () => page.evaluate(() => document.activeElement?.textContent?.trim());
  const first = await focused();
  await page.keyboard.press('ArrowDown');
  assert.notEqual(await focused(), first);
  await page.keyboard.press('Home');
  assert.equal(await focused(), first);
  await page.keyboard.press('Escape');
  await menu.waitFor({ state: 'detached' });
  await page.mouse.click(target.x, target.y, { button: 'right' });
  await menu.waitFor();
  await settled(page);
}
