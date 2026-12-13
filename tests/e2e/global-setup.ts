import { chromium } from '@playwright/test';
import type { FullConfig } from '@playwright/test';
import { buildInitScript, defaultFixtures } from '../../scripts/ui-mock/tauri-mock.mjs';
import { installBootDiagnostics } from './utils/boot-diagnostics';

const WARMUP_TIMEOUT_MS = 120_000;

export default async function globalSetup(config: FullConfig): Promise<void> {
  const baseURL = [...config.filteredProjects, ...config.projects]
    .find((project) => project.name === 'verify-smoke')?.use?.baseURL
    ?? config.filteredProjects[0]?.use?.baseURL
    ?? config.projects[0]?.use?.baseURL
    ?? config.webServer?.url
    ?? 'http://localhost:1420';
  const browser = await chromium.launch();
  try {
    const context = await browser.newContext({ viewport: { width: 900, height: 600 } });
    const page = await context.newPage();
    const boot = installBootDiagnostics(page);
    await page.addInitScript({ content: buildInitScript(defaultFixtures) });
    boot.mark('goto-start');
    await page.goto(baseURL, { waitUntil: 'commit' });
    boot.mark('goto-committed');
    try {
      await page.getByRole('button', { name: /^Change mesh colour for / }).first()
        .waitFor({ state: 'visible', timeout: WARMUP_TIMEOUT_MS });
    } catch (error) {
      const report = await boot.report();
      throw new Error(
        `[verify-smoke warmup] app did not boot within ${WARMUP_TIMEOUT_MS}ms (${report.classification}): ${JSON.stringify(report)}`,
        { cause: error },
      );
    }
    boot.mark('button-visible');
    const report = await boot.report();
    console.log(`[verify-smoke warmup] booted in ${report.phasesMs['button-visible']}ms ${JSON.stringify(report.phasesMs)}`);
    await context.close();
  } finally {
    await browser.close();
  }
}
