import { expect } from '@playwright/test';
import { mkdir } from 'node:fs/promises';
import { SEMANTIC_DESCRIPTION, REPLACEMENT_DESCRIPTION } from './ui-shot-semantic-turn-banner.fixtures.mjs';

const LARGE_TEXT_SCALE = '1.5';

async function setTheme(page, theme) {
  await page.evaluate((name) => {
    if (name === 'light') document.documentElement.setAttribute('data-theme', 'light');
    else document.documentElement.removeAttribute('data-theme');
  }, theme);
}

async function setTextScale(page, scale) {
  await page.evaluate((value) => {
    document.documentElement.style.setProperty('--ui-text-scale', value);
  }, scale);
}

async function assertInsideCard(banner, label) {
  const geometry = await banner.evaluate((root) => {
    const cardEl = root.closest('[data-node-card-id]');
    const cardBox = cardEl.getBoundingClientRect();
    const controls = [...root.querySelectorAll('button')].map((button) => {
      const box = button.getBoundingClientRect();
      return { name: button.getAttribute('aria-label') || button.textContent?.trim(), box };
    });
    const escaped = controls
      .filter(({ box }) => box.left < cardBox.left - 0.5 || box.right > cardBox.right + 0.5)
      .map(({ name }) => name);
    const detail = root.querySelector('p');
    return {
      escaped,
      cardScroll: cardEl.scrollWidth,
      cardClient: cardEl.clientWidth,
      detailScroll: detail ? detail.scrollWidth : 0,
      detailClient: detail ? detail.clientWidth : 0,
    };
  });
  expect(geometry.escaped, `${label}: a banner control escaped the card`).toEqual([]);
  expect(geometry.cardScroll, `${label}: the card scrolled sideways`).toBeLessThanOrEqual(geometry.cardClient + 1);
  expect(geometry.detailScroll, `${label}: the expanded text scrolled sideways`).toBeLessThanOrEqual(geometry.detailClient + 1);
}

export default async function ({ page, mock }) {
  await mkdir('.tmp', { recursive: true });
  await mock.on('write_to_agent', null);
  await page.locator('#mesh-item-name-1').click();
  const card = page.locator('[data-node-card-id="2"]');
  const banner = card.locator('[data-semantic-turn-banner]');
  await expect(banner).toBeVisible();
  await expect(banner).toContainText('Sample permission');

  const showToggle = () => banner.getByRole('button', { name: 'Show full details' });
  const hideToggle = () => banner.getByRole('button', { name: 'Hide full details' });
  await expect(showToggle()).toBeVisible();
  const toggleBox = await showToggle().boundingBox();
  expect(toggleBox.width, 'disclosure hit area width').toBeGreaterThanOrEqual(24);
  expect(toggleBox.height, 'disclosure hit area height').toBeGreaterThanOrEqual(24);

  await showToggle().focus();
  await page.keyboard.press('Enter');
  await expect(hideToggle()).toHaveAttribute('aria-expanded', 'true');
  await expect(banner).toContainText('very/long/unbroken/repository/path/buildmesh-release-script.sh');
  await expect(banner).toContainText('Check the terminal for additional context');
  await page.keyboard.press('Escape');
  await expect(showToggle()).toHaveAttribute('aria-expanded', 'false');
  await expect(showToggle()).toBeFocused();

  const cdp = await page.context().newCDPSession(page);
  for (const width of [240, 380, 500]) {
    await card.evaluate((el, w) => { el.style.width = `${w}px`; el.style.flex = 'none'; }, width);
    const box = await card.boundingBox();
    expect(Math.round(box.width), `${width}px card`).toBe(width);

    if (width === 240) {
      const touchBox = await showToggle().boundingBox();
      const point = { x: touchBox.x + touchBox.width / 2, y: touchBox.y + touchBox.height / 2 };
      await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [point] });
      await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
    } else {
      await showToggle().click();
    }
    await expect(hideToggle()).toHaveAttribute('aria-expanded', 'true');
    await expect(banner).toContainText(SEMANTIC_DESCRIPTION.split('\n')[0]);
    await assertInsideCard(banner, `${width}px expanded`);
    await banner.screenshot({ path: `.tmp/semantic-turn-banner-${width}.png` });

    await hideToggle().click();
    await expect(showToggle()).toHaveAttribute('aria-expanded', 'false');
    await assertInsideCard(banner, `${width}px collapsed`);
  }
  await cdp.detach();

  for (const theme of ['dark', 'light']) {
    await setTheme(page, theme);
    await setTextScale(page, LARGE_TEXT_SCALE);
    await showToggle().focus();
    await page.keyboard.press('Enter');
    await expect(hideToggle()).toHaveAttribute('aria-expanded', 'true');
    await expect(banner).toContainText('buildmesh-release-script.sh');
    await assertInsideCard(banner, `${theme} / ${LARGE_TEXT_SCALE}x / 240px`);
    await banner.screenshot({ path: `.tmp/semantic-turn-banner-${theme}-1.5x-240.png` });
    await page.keyboard.press('Escape');
    await expect(showToggle()).toBeFocused();
  }
  await setTextScale(page, '1');
  await setTheme(page, 'dark');
  await card.evaluate((el) => { el.style.width = ''; el.style.flex = ''; });

  await showToggle().click();
  await expect(hideToggle()).toHaveAttribute('aria-expanded', 'true');
  await mock.emit('agent-lifecycle', {
    session_id: 2,
    provider: 'anthropic',
    kind: 'permission_requested',
    status: 'awaiting_input',
    message: REPLACEMENT_DESCRIPTION,
    provider_event: null,
    provider_session_id: null,
    completion_reason: null,
    transcript_path: null,
    timestamp: '2026-12-13T00:00:00Z',
    signal_health: 'ok',
    semantic_turn: { node_id: 2, kind: 'command_confirmation', description: REPLACEMENT_DESCRIPTION },
  });
  await expect(showToggle()).toHaveAttribute('aria-expanded', 'false');
  await expect(banner).toContainText('Replacement request: run npm test');
  await expect(banner).not.toContainText('buildmesh-release-script.sh');

  console.log(
    'PASS: the full permission request expands by keyboard, pointer and touch at 240px, 380px and 500px, ' +
      'in both themes at 1.5x text, with no sideways scroll, and a replacement request starts collapsed.',
  );
}
