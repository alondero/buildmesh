import { expect } from '@playwright/test';
import { mkdir } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';

const MIN_TARGET = 24;
const ONE_LINE_WIDTHS = [256, 480];
const WIDTHS = [192, ...ONE_LINE_WIDTHS];
const SHOT_DIR = process.env.MESH_HEADER_SHOT_DIR ?? null;

export default async function ({ page }) {
  const card = page.locator('[data-mesh-card="1"]');
  const header = card.locator('> div').first();
  const pill = card.getByRole('button', { name: /^Change mesh colour for buildmesh/ });
  const title = page.locator('#mesh-item-name-1');
  const toggle = card.getByRole('button', { name: /^(Show|Hide) agents for buildmesh$/ });
  const badge = card.getByRole('button', { name: 'Mesh health issue for buildmesh' });
  const channel = card.getByRole('button', { name: /^Open the Channel for buildmesh/ });
  const spawn = card.getByTestId('spawn-default');
  const picker = card.getByTestId('spawn-dropdown-toggle');
  const statusLine = card.locator('[data-mesh-status-line]');
  const swatch = pill.locator('[data-mesh-colour-pill]');
  const grip = pill.locator('svg');

  const box = async (locator, what) => {
    const bounds = await locator.boundingBox();
    if (!bounds) throw new Error(`${what} has no rendered box`);
    return bounds;
  };
  const centreY = (bounds) => bounds.y + bounds.height / 2;
  const shot = async (name) => {
    if (!SHOT_DIR) return;
    const file = resolve(SHOT_DIR, `${name}.png`);
    await mkdir(dirname(file), { recursive: true });
    await card.screenshot({ path: file });
  };
  const rest = async () => {
    await page.mouse.move(1000, 700);
    await page.waitForTimeout(250);
  };

  for (const width of WIDTHS) {
    await page.evaluate((value) => localStorage.setItem('buildmesh.sidebar-width', String(value)), width);
    await page.reload({ waitUntil: 'domcontentloaded' });
    await expect(badge).toBeVisible();
    await page.locator('#mesh-item-name-1').click();
    await expect(toggle).toHaveAccessibleName('Hide agents for buildmesh');
    await rest();

    const controls = { pill, title, toggle, badge, channel, spawn, picker };
    const bounds = {};
    for (const [name, locator] of Object.entries(controls)) {
      bounds[name] = await box(locator, `${name} at ${width}px`);
      expect(bounds[name].width, `${name} width at ${width}px`).toBeGreaterThanOrEqual(MIN_TARGET);
      expect(bounds[name].height, `${name} height at ${width}px`).toBeGreaterThanOrEqual(MIN_TARGET);
    }
    const cardBox = await box(card, `card at ${width}px`);
    for (const [name, value] of Object.entries(bounds)) {
      expect(value.x, `${name} starts inside the card at ${width}px`).toBeGreaterThanOrEqual(cardBox.x);
      expect(value.x + value.width, `${name} ends inside the card at ${width}px`).toBeLessThanOrEqual(cardBox.x + cardBox.width + 0.5);
    }

    await expect(statusLine).toHaveCount(0);
    await expect(header.getByRole('img')).toHaveCount(0);

    const headerBox = await box(header, `header at ${width}px`);
    console.log(`[mesh-header] ${width}px expanded header ${headerBox.width.toFixed(1)}x${headerBox.height.toFixed(1)}px`);
    await shot(`expanded-${width}`);

    if (ONE_LINE_WIDTHS.includes(width)) {
      expect(headerBox.height, `expanded header height at ${width}px`).toBeLessThanOrEqual(36);
      expect(await title.locator('span').evaluate((element) => element.scrollWidth <= element.clientWidth), `mesh name is clipped at ${width}px`).toBe(true);
      const line = centreY(bounds.title);
      for (const name of ['toggle', 'badge', 'channel', 'spawn', 'picker']) {
        expect(Math.abs(centreY(bounds[name]) - line), `${name} shares the name line at ${width}px`).toBeLessThanOrEqual(1);
      }

      await spawn.hover();
      await page.waitForTimeout(300);
      const hoveredBadge = await box(badge, `badge while the spawn control is hovered at ${width}px`);
      expect(Math.abs(hoveredBadge.x - bounds.badge.x), `health badge moved on spawn hover at ${width}px`).toBeLessThan(0.5);
      expect((await box(header, 'hovered header')).height, `header height changed on spawn hover at ${width}px`).toBe(headerBox.height);
      await shot(`expanded-${width}-spawn-hover`);
      await rest();
    } else {
      expect(headerBox.height, `expanded header height at ${width}px`).toBeLessThanOrEqual(60);
      expect(await title.locator('span').evaluate((element) => element.scrollWidth <= element.clientWidth), `mesh name is clipped at ${width}px`).toBe(true);
    }

    const restingPill = await box(swatch, 'colour pill at rest');
    expect(await grip.evaluate((element) => getComputedStyle(element).opacity)).toBe('0');
    await pill.hover();
    await page.waitForTimeout(300);
    const hoveredPill = await box(swatch, 'hovered colour pill');
    expect(hoveredPill.width, `pill widens on hover at ${width}px`).toBeGreaterThan(restingPill.width + 4);
    expect(await grip.evaluate((element) => getComputedStyle(element).opacity)).toBe('1');
    expect(await pill.evaluate((element) => getComputedStyle(element).cursor)).toBe('grab');
    expect((await box(title, 'title while the pill is hovered')).x, `name moved on pill hover at ${width}px`).toBe(bounds.title.x);
    await shot(`expanded-${width}-pill-hover`);
    await rest();

    await toggle.click();
    await expect(toggle).toHaveAccessibleName('Show agents for buildmesh');
    await expect(statusLine).toBeVisible();
    await expect(statusLine.getByRole('img', { name: /^2 agents: / })).toBeVisible();
    await rest();
    const collapsedBox = await box(header, `collapsed header at ${width}px`);
    expect(collapsedBox.height, `collapsed header height at ${width}px`).toBeLessThanOrEqual(60);
    expect(
      Math.abs(centreY(await box(statusLine, 'status dots')) - centreY(await box(spawn, 'spawn control while collapsed'))),
      `status dots share a row with the spawn control at ${width}px`,
    ).toBeLessThanOrEqual(1);
    console.log(`[mesh-header] ${width}px collapsed header ${collapsedBox.width.toFixed(1)}x${collapsedBox.height.toFixed(1)}px`);
    await shot(`collapsed-${width}`);
    await toggle.click();
    await expect(statusLine).toHaveCount(0);
  }

  await pill.focus();
  await page.keyboard.press('Enter');
  await expect(page.getByText('Colour for buildmesh')).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(page.getByText('Colour for buildmesh')).toHaveCount(0);

  await page.evaluate(() => {
    const original = window.__TAURI_INTERNALS__.invoke;
    window.__meshHeaderPositionUpdates = [];
    window.__TAURI_INTERNALS__.invoke = (cmd, args) => {
      if (cmd !== 'update_mesh_positions') return original(cmd, args);
      window.__meshHeaderPositionUpdates.push(args);
      return Promise.resolve(null);
    };
  });
  const positionUpdates = () => page.evaluate(() => window.__meshHeaderPositionUpdates);
  const from = await box(pill, 'pill before the drag');
  const target = await box(page.locator('[data-mesh-card="2"]'), 'second mesh card');
  await page.mouse.move(from.x + from.width / 2, from.y + from.height / 2);
  await page.mouse.down();
  await page.mouse.move(from.x + from.width / 2, from.y + from.height / 2 + 12, { steps: 4 });
  await page.mouse.move(target.x + target.width / 2, target.y + target.height - 2, { steps: 12 });
  await page.mouse.up();
  await expect.poll(positionUpdates).toHaveLength(1);
  console.log(`[mesh-header] drag on the colour pill sent ${JSON.stringify((await positionUpdates())[0])}`);
  await expect(page.getByText('Colour for buildmesh')).toHaveCount(0);
}
