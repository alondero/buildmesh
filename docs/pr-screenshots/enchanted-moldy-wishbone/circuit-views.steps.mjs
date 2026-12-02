// Circuits view navigation: two primary tabs + two glyph destinations.
//
//   node scripts/ui-shot.mjs --out .tmp/circuit-views-after.png --mock --serve \
//     --mock-url http://127.0.0.1:3999 --steps <abs path to this file> \
//     --selector 'div:has(> [data-testid="circuits-status"])'
//
// Runs against the default mock fixtures (scripts/ui-mock/default-fixtures.ts):
// one failed run and two queued runs on mesh 1, so every view has content and
// the counts are non-zero. `CIRCUIT_VIEWS_LAYOUT=before` skips the new-layout
// assertions and only captures the comparable shots, so the same module can
// shoot the pre-change tree through scripts/review-checkout.mjs.
import { expect } from '@playwright/test';
import { mkdir } from 'node:fs/promises';

const EXPECT_NEW_LAYOUT = process.env.CIRCUIT_VIEWS_LAYOUT !== 'before';
const SHOT_DIR = process.env.CIRCUIT_VIEWS_SHOT_DIR ?? 'docs/pr-screenshots/enchanted-moldy-wishbone';
const SHOT_PREFIX = process.env.CIRCUIT_VIEWS_SHOT_PREFIX ?? 'circuit-views';

/** The header wrapper that owns the status line and the view navigation. */
const header = (page) => page.locator('div:has(> [data-testid="circuits-status"])');

async function box(locator) {
  const rect = await locator.boundingBox();
  if (!rect) throw new Error('element has no box');
  return rect;
}

async function assertNoSidewaysScroll(page, label) {
  const body = page.getByTestId('circuits-probe-body');
  const { scroll, client } = await body.evaluate(el => ({ scroll: el.scrollWidth, client: el.clientWidth }));
  expect(scroll, `${label}: the Circuits body scrolled sideways`).toBeLessThanOrEqual(client);
  const row = page.getByRole('tablist', { name: 'Circuit views' });
  const rowOverflow = await row.evaluate(el => el.scrollWidth - el.clientWidth);
  expect(rowOverflow, `${label}: the view row overflowed`).toBeLessThanOrEqual(0);
}

async function assertHitTargets(page, label) {
  const small = await page.getByRole('tablist', { name: 'Circuit views' }).evaluate(el =>
    [...el.querySelectorAll('button')]
      .map(control => ({ name: control.getAttribute('aria-label') ?? control.textContent.trim(), rect: control.getBoundingClientRect() }))
      .filter(({ rect }) => rect.width > 0 && (rect.height < 23.5 || rect.width < 23.5))
      .map(({ name, rect }) => `${name} ${rect.width.toFixed(0)}x${rect.height.toFixed(0)}`));
  expect(small, `${label}: view controls under 24px`).toEqual([]);
}

async function capture(page, label) {
  await mkdir(SHOT_DIR, { recursive: true });
  await header(page).screenshot({ path: `${SHOT_DIR}/${SHOT_PREFIX}-${label}.png`, animations: 'disabled' });
}

export default async function ({ page }) {
  // --- open the Circuits destination -----------------------------------
  // Circuits is Mesh-lens: with no selected Mesh the tab renders the
  // "No mesh selected" empty state and never mounts, so pick the fixture
  // mesh first.
  await page.locator('#mesh-item-name-1').click();
  await page.getByRole('button', { name: 'Search or open' }).click();
  await page.getByRole('combobox', { name: 'Search commands, nodes, meshes and more' }).fill('Open Circuits');
  await page.getByRole('option', { name: /^Open Circuits Inspect/ }).click();
  await page.getByTestId('circuits-probe-tab').waitFor({ state: 'visible' });

  const tablist = page.getByRole('tablist', { name: 'Circuit views' });
  await expect(tablist).toBeVisible();
  await expect(tablist.getByRole('tab')).toHaveCount(4);

  const activity = page.getByTestId('circuits-view-activity');
  const queue = page.getByTestId('circuits-view-queue');
  const history = page.getByTestId('circuits-view-history');
  const manage = page.getByTestId('circuits-view-manage');

  // Both primary views stay text buttons with their live counts.
  await expect(activity).toContainText(/^Activity \(\d+\)$/);
  await expect(queue).toContainText(/^Queue \(2\)$/);
  await expect(activity).toHaveAttribute('aria-selected', 'true');

  if (EXPECT_NEW_LAYOUT) {
    // History and Manage are glyph-only: no visible label, the accessible
    // name carries the count, and the tooltip says what the view is.
    for (const [name, locator] of [['History', history], ['Manage', manage]]) {
      expect((await locator.textContent()).trim(), `${name} still shows a visible label`).toBe('');
      await expect(locator.locator('svg')).toHaveCount(1);
      const rect = await box(locator);
      expect(rect.width, `${name} hit target width`).toBeGreaterThanOrEqual(24);
      expect(rect.height, `${name} hit target height`).toBeGreaterThanOrEqual(24);
    }
    await expect(history).toHaveAttribute('aria-label', /^History \(\d+\)$/);
    await expect(history).toHaveAttribute('title', /finished runs$/);
    await expect(manage).toHaveAttribute('aria-label', 'Manage');
    await expect(manage).toHaveAttribute('title', /circuits and run capacity$/);

    // One row: the glyph destinations sit on the same line as the primary
    // tabs, to their right, and are visibly narrower than they are.
    const [activityBox, queueBox, historyBox, manageBox] = await Promise.all(
      [activity, queue, history, manage].map(locator => box(locator)),
    );
    // Compare vertical centres: the glyph buttons are shorter than the
    // labelled ones and `items-center` centres them on the row.
    const centre = rect => rect.y + rect.height / 2;
    for (const [name, rect] of [['queue', queueBox], ['history', historyBox], ['manage', manageBox]]) {
      expect(Math.abs(centre(rect) - centre(activityBox)), `${name} is not on the Activity row`).toBeLessThanOrEqual(1);
    }
    expect(historyBox.x).toBeGreaterThan(queueBox.x + queueBox.width - 1);
    expect(manageBox.x).toBeGreaterThan(historyBox.x);
    expect(historyBox.width).toBeLessThan(activityBox.width / 2);

    // The glyphs must not be the app's settings gear or the Agent Archive box,
    // and must not be each other.
    const glyphs = await Promise.all([history, manage].map(locator => locator.locator('svg').innerHTML()));
    expect(glyphs[0]).not.toBe(glyphs[1]);
    expect(glyphs[0], 'History reuses the Agent Archive box').not.toContain('M4 8v11');
    expect(glyphs[1], 'Manage reuses the settings gear').not.toContain('M12.22 2h');
    expect(glyphs[1]).toContain('y1="4"');
  }

  if (EXPECT_NEW_LAYOUT) await assertHitTargets(page, 'default width');
  await capture(page, '1440');

  // --- the destinations still work --------------------------------------
  await history.click();
  await expect(history).toHaveAttribute('aria-selected', 'true');
  await expect(page.getByTestId('circuits-probe-body')).toHaveAttribute('aria-labelledby', 'circuits-tab-history');
  await expect(page.getByTestId('history-search-input')).toBeVisible();
  await expect(page.getByTestId('circuits-probe-body')).toContainText('Recent outcomes');

  await manage.click();
  await expect(manage).toHaveAttribute('aria-selected', 'true');
  await expect(page.getByTestId('circuits-probe-body').getByRole('heading', { name: 'Run capacity' })).toBeVisible();

  await activity.click();
  await expect(page.getByTestId('circuits-probe-body')).toHaveAttribute('aria-labelledby', 'circuits-tab-activity');
  await expect(page.getByTestId('circuit-activity-summary')).toBeVisible();

  // Keyboard traversal matches the rendered row order: Right from Activity
  // lands on Queue, then on the History glyph, with focus following along.
  if (EXPECT_NEW_LAYOUT) {
    await activity.focus();
    await page.keyboard.press('ArrowRight');
    await expect(queue).toHaveAttribute('aria-selected', 'true');
    await expect(queue).toBeFocused();
    await page.keyboard.press('ArrowRight');
    await expect(history).toHaveAttribute('aria-selected', 'true');
    await expect(history).toBeFocused();
    await page.keyboard.press('ArrowLeft');
    await expect(queue).toHaveAttribute('aria-selected', 'true');
    await page.keyboard.press('Home');
    await expect(activity).toHaveAttribute('aria-selected', 'true');
  }

  // --- Probe minimum width, both themes --------------------------------
  await page.getByRole('separator', { name: 'Resize probe panel' }).focus();
  await page.keyboard.press('End');
  await expect(page.getByRole('separator', { name: 'Resize probe panel' })).toHaveAttribute('aria-valuenow', '240');

  for (const theme of ['dark', 'light']) {
    await page.evaluate(name => {
      if (name === 'light') document.documentElement.setAttribute('data-theme', 'light');
      else document.documentElement.removeAttribute('data-theme');
    }, theme);
    await assertNoSidewaysScroll(page, `240px ${theme}`);
    if (EXPECT_NEW_LAYOUT) await assertHitTargets(page, `240px ${theme}`);
    await capture(page, `240-${theme}`);
  }
  await page.evaluate(() => document.documentElement.removeAttribute('data-theme'));

  console.log(EXPECT_NEW_LAYOUT
    ? 'PASS: Activity and Queue are the labelled views; History and Manage are distinct glyph destinations on the same row, '
      + 'all four views switch the panel, keyboard traversal works, and the row fits 240px in both themes with 24px targets.'
    : 'PASS (before): captured the pre-change view navigation.');
}
