import { createServer } from 'node:net';
import { mkdir } from 'node:fs/promises';
import { resolve } from 'node:path';
import { chromium } from 'playwright';
import { expect as browserExpect } from '@playwright/test';
import { expect, it } from 'vitest';
import { buildInitScript } from '../../scripts/ui-mock/tauri-mock.mjs';
import { collectPageErrors } from '../../scripts/ui-shot-errors.mjs';
import { startDevServer, stopDevServer } from '../../scripts/ui-shot-server.mjs';
import { closeBrowser } from '../../scripts/ui-shot-close.mjs';
import { LAZY_SURFACE_TIMEOUT_MS, NAVIGATION_TIMEOUT_MS } from '../../scripts/ui-shot-budgets.mjs';

it('renders Settings and prompt defaults in Chromium with the default mock IPC', async () => {
  const reservation = createServer();
  await new Promise<void>(done => reservation.listen(0, '127.0.0.1', done));
  const address = reservation.address();
  if (!address || typeof address === 'string') throw new Error('No port reserved');
  const url = `http://127.0.0.1:${address.port}`;
  await new Promise<void>((done, reject) => reservation.close(error => error ? reject(error) : done()));
  const server = await startDevServer(url);
  let browser;
  try {
    browser = await chromium.launch();
    const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
    page.setDefaultTimeout(15000);
    await page.addInitScript(buildInitScript());
    const diagnostics = collectPageErrors(page);
    // A cold Vite server transforms the whole app on this first request, and
    // under the full suite's browser/Vite load that can exceed the page's 15s
    // action budget (#2543). Use the same priced navigation budget as the
    // ui-shot mock renders rather than a local timeout.
    await page.goto(url, { waitUntil: 'domcontentloaded', timeout: NAVIGATION_TIMEOUT_MS });
    // At 1440px Settings is folded into the More panel (#2421); open it there.
    await page.getByRole('button', { name: 'More', exact: true }).click();
    await page.getByTestId('titlebar-overflow-settings').click();
    const dialog = page.getByRole('dialog', { name: 'Settings', exact: true });
    // The first Settings render waits for the lazy Settings chunk, which is
    // transformed on this click. Under the full suite's Vite load that takes
    // more than Playwright's 5 s assertion default (#2876), so this wait is
    // priced in scripts/ui-shot-budgets.mjs rather than left at the default.
    await browserExpect(dialog.getByRole('checkbox', { name: 'Confirm before quitting' }))
      .toBeChecked({ timeout: LAZY_SURFACE_TIMEOUT_MS });
    await dialog.getByRole('tab', { name: 'Launch Configurations', exact: true }).click();
    await dialog.getByRole('textbox', { name: 'Claude default model', exact: true })
      .waitFor({ state: 'visible', timeout: LAZY_SURFACE_TIMEOUT_MS });
    await dialog.getByRole('tab', { name: 'Prompts', exact: true }).click();
    const issue = dialog.getByTestId('probe-prompt-input-issue');
    await browserExpect(issue).toBeEnabled();
    await browserExpect(issue).toHaveValue(/\{\{url\}\}/);
    const pr = dialog.getByTestId('probe-prompt-input-pr');
    await browserExpect(pr).toBeEnabled();
    await browserExpect(pr).toHaveValue(/\{\{policy\}\}/);
    await diagnostics.assertHealthy();
    const artifacts = resolve(import.meta.dirname, '../../.tmp/ui-shot-errors');
    await mkdir(artifacts, { recursive: true });
    await page.screenshot({ path: resolve(artifacts, 'default-settings.png') });
    // Prove the same collector was armed during the successful render.
    await page.evaluate(() => console.error('settings-collector-control'));
    await expect(diagnostics.assertHealthy()).rejects.toThrow('settings-collector-control');
  } finally {
    if (browser) await closeBrowser(browser, { timeoutMs: 15000, graceMs: 15000 });
    if (server) await stopDevServer(server);
  }
  // Navigation is the only phase that can legitimately need minutes on a cold
  // Vite server; twice its budget leaves room for setup, interactions and
  // bounded teardown.
}, NAVIGATION_TIMEOUT_MS * 2);
