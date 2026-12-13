import { test, expect } from '@playwright/test';

test.use({ viewport: { width: 390, height: 760 }, hasTouch: true, isMobile: true });

test('browser terminal pans into scrollback by touch and Latest returns to the tail', async ({ page }) => {
  await page.route('**/api/ws-ticket', route => route.fulfill({ json: { ticket: 'fixture' } }));
  await page.goto('/tests/e2e/fixtures/mobile-terminal-scrollback.html');
  const tailRow = page.locator('.xterm-rows > div').filter({ hasText: 'history 599' });
  const latest = page.getByTestId('jump-to-bottom');

  await expect(tailRow).toBeVisible();
  await expect(latest).toBeHidden();

  const box = await page.locator('.xterm').boundingBox();
  if (!box) throw new Error('Terminal surface did not render');
  const x = box.x + box.width / 2;
  const startY = box.y + 80;
  const endY = Math.min(box.y + box.height - 24, startY + 400);
  const cdp = await page.context().newCDPSession(page);
  await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x, y: startY }] });
  for (let step = 1; step <= 8; step++) {
    await cdp.send('Input.dispatchTouchEvent', {
      type: 'touchMove',
      touchPoints: [{ x, y: startY + ((endY - startY) * step) / 8 }],
    });
  }
  await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });

  await expect(tailRow).toBeHidden();
  await expect(latest).toBeVisible();
  await latest.click();
  await expect(tailRow).toBeVisible();
  await expect(latest).toBeHidden();
});
