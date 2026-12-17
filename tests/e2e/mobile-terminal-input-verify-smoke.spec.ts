import { test, expect } from '@playwright/test';

test.use({ viewport: { width: 390, height: 760 }, hasTouch: true, isMobile: true });

test.beforeEach(async ({ page }) => {
  await page.route('**/api/ws-ticket', route => route.fulfill({ json: { ticket: 'fixture' } }));
  await page.goto('/tests/e2e/fixtures/mobile-terminal-input.html');
  await expect(page.locator('.xterm')).toBeVisible();
  await page.waitForFunction(() => Boolean((window as unknown as { socket?: { onmessage?: unknown } }).socket?.onmessage));
});

test('replayed terminal queries produce no input frame from the phone', async ({ page }) => {
  await page.evaluate(() => window.fixtureOutput('\x1b[c\x1b[6nquery-ready'));
  await expect(page.locator('.xterm-rows')).toContainText('query-ready');
  await page.waitForTimeout(100);
  expect(await page.evaluate(() => window.inputFrames())).toEqual([]);
});

test('typing reaches the agent one key at a time', async ({ page }) => {
  const box = await page.locator('.xterm').boundingBox();
  if (!box) throw new Error('Terminal surface did not render');
  const x = box.x + box.width / 2;
  const y = box.y + box.height / 2;
  const cdp = await page.context().newCDPSession(page);
  await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x, y }] });
  await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
  await expect(page.getByTestId('terminal-key-input')).toBeFocused();
  await expect(page.locator('.xterm-helper-textarea')).toHaveAttribute('inputmode', 'none');

  await page.keyboard.type('/s');
  await expect.poll(() => page.evaluate(() => window.inputFrames())).toEqual(['/', 's']);

  await page.keyboard.press('Enter');
  await expect.poll(() => page.evaluate(() => window.inputFrames())).toEqual(['/', 's', '\r']);
});

test('IME composition streams replacement differences', async ({ page }) => {
  await page.getByTestId('terminal-type').click();
  await expect(page.getByTestId('terminal-key-input')).toBeFocused();
  const cdp = await page.context().newCDPSession(page);
  await cdp.send('Input.imeSetComposition', { text: '/', selectionStart: 1, selectionEnd: 1 });
  await cdp.send('Input.imeSetComposition', { text: '/s', selectionStart: 2, selectionEnd: 2 });
  await cdp.send('Input.imeSetComposition', { text: '/sk', selectionStart: 3, selectionEnd: 3 });
  await cdp.send('Input.imeSetComposition', { text: '/ship', selectionStart: 5, selectionEnd: 5 });
  await cdp.send('Input.insertText', { text: '/ship' });
  await expect.poll(() => page.evaluate(() => window.inputFrames())).toEqual(['/', 's', 'k', '\x7fhip']);
  await expect(page.getByTestId('terminal-key-input')).toHaveValue('');
});

test('quick arrow keys follow the terminal cursor-key mode', async ({ page }) => {
  await page.evaluate(() => window.fixtureOutput('\x1b[?1hcursor-mode-ready'));
  await expect(page.locator('.xterm-rows')).toContainText('cursor-mode-ready');
  await page.getByTestId('qk-up').click();
  await expect.poll(() => page.evaluate(() => window.inputFrames())).toEqual(['\x1bOA']);
});

test('compose sheet inserts bracketed paste when the terminal mode is active', async ({ page }) => {
  await page.evaluate(() => window.fixtureOutput('\x1b[?2004hpaste-mode-ready'));
  await expect(page.locator('.xterm-rows')).toContainText('paste-mode-ready');
  await page.getByTestId('terminal-compose').click();
  await page.getByTestId('terminal-compose-text').fill('line one\nline two');
  await page.getByTestId('terminal-compose-insert').click();
  await expect.poll(() => page.evaluate(() => window.inputFrames())).toEqual(['\x1b[200~line one\rline two\x1b[201~']);
});
