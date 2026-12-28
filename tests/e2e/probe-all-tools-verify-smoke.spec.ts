import { test, expect } from '@playwright/test';
import { buildInitScript, defaultFixtures } from '../../scripts/ui-mock/tauri-mock.mjs';

test.use({ reducedMotion: 'reduce' });

for (const { width, height, scale, scrolls } of [
  { width: 240, height: 900, scale: 100, scrolls: false },
  { width: 600, height: 900, scale: 100, scrolls: false },
  { width: 600, height: 900, scale: 150, scrolls: false },
  { width: 240, height: 500, scale: 100, scrolls: true },
]) {
  test(`All tools menu fits a ${width}px panel, ${height}px window at ${scale}%`, async ({ page }) => {
    await page.setViewportSize({ width: 1440, height });
    await page.addInitScript(buildInitScript(defaultFixtures));
    await page.addInitScript(({ width, scale }) => {
      localStorage.setItem('buildmesh.probe-panel-width', String(width));
      localStorage.setItem('buildmesh.text-scale', String(scale));
    }, { width, scale });
    await page.goto('/');
    await page.getByTestId('titlebar-inspector').click();
    const trigger = page.getByTestId('probe-rail-all-tools');
    await trigger.click();
    const menu = page.getByTestId('probe-tool-menu');
    const rows = menu.getByRole('menuitemradio');
    await expect(rows).toHaveCount(16);
    await menu.evaluate(element => Promise.all(element.getAnimations().map(animation => animation.finished)));

    const panel = (await page.getByRole('region', { name: 'Probe panel' }).boundingBox())!;
    expect(Math.abs(panel.width - width)).toBeLessThanOrEqual(1);
    const box = (await menu.boundingBox())!;
    const button = (await trigger.boundingBox())!;
    expect(box.x).toBeGreaterThanOrEqual(panel.x);
    expect(box.x + box.width).toBeLessThanOrEqual(panel.x + panel.width);
    expect(box.y).toBeGreaterThanOrEqual(button.y + button.height);
    expect(box.y + box.height).toBeLessThanOrEqual(panel.y + panel.height);
    expect(await menu.evaluate(element => element.scrollHeight > element.clientHeight)).toBe(scrolls);

    const geometry = await rows.evaluateAll(elements => elements.map(element => {
      const label = element.querySelector('span')!;
      return { x: element.getBoundingClientRect().x, fits: label.scrollWidth <= label.clientWidth };
    }));
    expect(new Set(geometry.map(row => row.x)).size).toBe(1);
    expect(geometry.every(row => row.fits)).toBe(true);

    await page.keyboard.press('End');
    await expect(rows.last()).toBeFocused();
    await expect(rows.last()).toBeInViewport({ ratio: 1 });
  });
}
