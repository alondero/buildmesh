import { expect } from '@playwright/test';

const USER_GUIDE_URL = 'https://github.com/alondero/buildmesh/blob/main/docs/user-guide.md';
const TROUBLESHOOTING_URL = 'https://github.com/alondero/buildmesh/blob/main/docs/troubleshooting.md';
const SECURITY_ADVISORY_URL = 'https://github.com/alondero/buildmesh/security/advisories/new';
const BUG_REPORT_PREFIX = 'https://github.com/alondero/buildmesh/issues/new?template=bug.md';

async function waitForWorkspace(page) {
  await page.getByTestId('titlebar-command-search').waitFor({ state: 'visible', timeout: 30000 });
  await page.getByTestId('terminal-workspace').waitFor({ state: 'visible', timeout: 30000 });
}

async function waitForOpened(page, count) {
  await expect.poll(
    () => page.evaluate(() => window.__helpOpenedUrls?.length ?? 0),
    { timeout: 10000 },
  ).toBe(count);
  return page.evaluate(() => window.__helpOpenedUrls.slice());
}

async function openCommandPalette(page) {
  await page.keyboard.press('Control+Shift+P');
  const input = page.getByRole('combobox');
  await expect(input).toBeVisible();
  return input;
}

export default async function ({ page }) {
  const isMock = await page.evaluate(() => Boolean(window.__BUILDMESH_MOCK__));
  if (isMock) {
    await page.setViewportSize({ width: 900, height: 700 });
    await page.evaluate(() => localStorage.setItem('buildmesh.text-scale', '150'));
    await page.reload({ waitUntil: 'domcontentloaded' });
  }
  await waitForWorkspace(page);

  await page.evaluate(() => {
    window.__helpOpenedUrls = [];
    if (window.__BUILDMESH_MOCK__) {
      window.__BUILDMESH_MOCK__.on('plugin:opener|open_url', (args) => {
        window.__helpOpenedUrls.push(args.url);
        return null;
      });
    }
    window.__helpClipboard = null;
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: {
        writeText: async (text) => { window.__helpClipboard = text; },
      },
    });
    localStorage.setItem('buildmesh.help-secret-fixture', 'SEEDED_SECRET_SHOULD_NOT_APPEAR');
  });

  const requests = [];
  page.on('request', (request) => {
    requests.push({ url: request.url(), method: request.method() });
  });

  await openCommandPalette(page);
  await page.keyboard.type('user guide');
  await expect(page.getByRole('option').first()).toContainText('Open User Guide');
  if (isMock) {
    await page.keyboard.press('Enter');
    await expect(page.getByRole('combobox')).toHaveCount(0);
    let opened = await waitForOpened(page, 1);
    expect(opened[0]).toBe(USER_GUIDE_URL);

    await openCommandPalette(page);
    await page.keyboard.type('troubleshooting');
    await expect(page.getByRole('option').first()).toContainText('Open Troubleshooting');
    await page.keyboard.press('Enter');
    await expect(page.getByRole('combobox')).toHaveCount(0);
    opened = await waitForOpened(page, 2);
    expect(opened[1]).toBe(TROUBLESHOOTING_URL);
  } else {
    await page.keyboard.press('Escape');
    await expect(page.getByRole('combobox')).toHaveCount(0);
    await openCommandPalette(page);
    await page.keyboard.type('troubleshooting');
    await expect(page.getByRole('option').first()).toContainText('Open Troubleshooting');
    await page.keyboard.press('Escape');
    await expect(page.getByRole('combobox')).toHaveCount(0);
  }

  await openCommandPalette(page);
  await page.keyboard.type('report bug');
  await expect(page.getByRole('option').first()).toContainText('Report a Problem');
  await page.keyboard.press('Enter');
  const dialog = page.getByRole('dialog', { name: 'Help & Support' });
  await expect(dialog).toBeVisible({ timeout: 10000 });
  await expect(page.getByRole('combobox')).toHaveCount(0);
  await expect(page.getByTestId('help-support-report')).toBeFocused();
  await expect(page.getByTestId('help-support-summary')).toBeVisible();

  const summary = (await page.getByTestId('help-support-summary').textContent()) ?? '';
  expect(summary).toContain('Buildmesh diagnostic summary');
  if (isMock) expect(summary).toContain('App version: 1.7.0');
  else expect(summary).toMatch(/App version: \d/);
  expect(summary).toContain('OS / runtime: ');
  if (isMock) expect(summary).toContain('Main log: /home/user/.buildmesh/logs/buildmesh.log');
  else expect(summary).toContain('Main log: ');
  expect(summary).not.toContain('SEEDED_SECRET_SHOULD_NOT_APPEAR');
  expect(summary.length).toBeLessThanOrEqual(1200);

  await page.getByRole('button', { name: 'Copy diagnostic summary' }).click();
  await expect(page.getByTestId('help-support-copy-status')).toContainText('Copied diagnostic summary.');
  const copied = await page.evaluate(() => window.__helpClipboard);
  expect(copied).toBe(summary);

  await dialog.evaluate((element) => Promise.all(element.getAnimations({ subtree: true }).map((animation) => animation.finished)));
  const layout = await page.evaluate(() => {
    const dialog = document.querySelector('[aria-labelledby="help-support-title"]');
    if (!dialog) return null;
    const rect = dialog.getBoundingClientRect();
    const targets = [...dialog.querySelectorAll('a, button')].map((el) => {
      const box = el.getBoundingClientRect();
      return { label: el.textContent?.trim().slice(0, 40) ?? el.getAttribute('aria-label'), width: box.width, height: box.height };
    });
    return {
      left: rect.left, top: rect.top, right: rect.right, bottom: rect.bottom,
      viewportWidth: window.innerWidth, viewportHeight: window.innerHeight,
      documentWidth: document.documentElement.scrollWidth,
      targets,
    };
  });
  expect(layout).not.toBeNull();
  expect(layout.left).toBeGreaterThanOrEqual(-1);
  expect(layout.top).toBeGreaterThanOrEqual(-1);
  expect(layout.right).toBeLessThanOrEqual(layout.viewportWidth + 1);
  expect(layout.bottom).toBeLessThanOrEqual(layout.viewportHeight + 1);
  expect(layout.documentWidth).toBeLessThanOrEqual(layout.viewportWidth + 1);
  const undersized = layout.targets.filter((target) => target.width < 24 || target.height < 24);
  if (undersized.length > 0) console.log('[help-support] undersized targets:', JSON.stringify(undersized));
  expect(undersized).toEqual([]);

  const reportLink = page.getByRole('link', { name: /Open bug report in browser/i });
  const reportUrl = await reportLink.getAttribute('href');
  expect(reportUrl ?? '').toContain(BUG_REPORT_PREFIX);
  const parsedReport = new URL(reportUrl);
  expect(parsedReport.searchParams.get('template')).toBe('bug.md');
  expect(parsedReport.searchParams.get('body')).toContain(summary);
  const securityLink = page.getByRole('link', { name: /Report a security vulnerability privately/i });
  expect(await securityLink.getAttribute('href')).toBe(SECURITY_ADVISORY_URL);
  expect(await securityLink.getAttribute('href')).not.toContain('template=bug.md');

  await reportLink.click();
  if (isMock) {
    let opened = await waitForOpened(page, 3);
    expect(opened[2]).toBe(reportUrl);
    await securityLink.click();
    opened = await waitForOpened(page, 4);
    expect(opened[3]).toBe(SECURITY_ADVISORY_URL);
    expect(opened[3]).not.toBe(reportUrl);
  } else {
    await page.getByRole('link', { name: /User guide/i }).click();
    await page.waitForTimeout(750);
    expect(page.url()).not.toContain('github.com');
  }

  expect(requests.filter((request) => /github\.com/i.test(request.url))).toEqual([]);
  expect(page.url()).not.toContain('github.com');

  await page.keyboard.press('Escape');
  await expect(dialog).toHaveCount(0);
  await expect(page.getByTestId('titlebar-command-search')).toBeFocused();

  if (await page.getByTestId('titlebar-overflow').isVisible()) {
    await page.getByTestId('titlebar-overflow').focus();
    await page.keyboard.press('Enter');
    const helpRow = page.getByTestId('titlebar-overflow-help-support');
    await expect(helpRow).toBeVisible();
    await helpRow.click();
    await expect(dialog).toBeVisible({ timeout: 10000 });
    await page.keyboard.press('Escape');
    await expect(dialog).toHaveCount(0);
    await expect(page.getByTestId('titlebar-overflow')).toBeFocused();

    await page.keyboard.press('Enter');
    await page.getByTestId('titlebar-overflow-settings').click();
    const settings = page.getByRole('dialog', { name: 'Settings' });
    await expect(settings).toBeVisible({ timeout: 15000 });
    const settingsHelp = page.getByTestId('settings-open-help-support');
    await settingsHelp.click();
    await expect(dialog).toBeVisible({ timeout: 10000 });
    await page.keyboard.press('Escape');
    await expect(dialog).toHaveCount(0);
    await expect(settingsHelp).toBeFocused();
    await page.keyboard.press('Escape');
    await expect(settings).toHaveCount(0);
  }

  await openCommandPalette(page);
  await page.keyboard.type('help');
  await expect(page.getByRole('option').first()).toContainText('Help & Support');
  await page.keyboard.press('Enter');
  await expect(dialog).toBeVisible({ timeout: 10000 });
  await expect(page.getByTestId('help-support-summary')).toBeVisible();

  console.log('PASS: Help & Support discovery, reviewed summary copy, distinct bug/security links, no GitHub writes, and focus return verified.');
}
