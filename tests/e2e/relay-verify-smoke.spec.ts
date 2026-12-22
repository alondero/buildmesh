import { test } from '@playwright/test';
import { buildInitScript, defaultFixtures } from '../../scripts/ui-mock/tauri-mock.mjs';
import relaySteps from '../integration/ui-shot-relay.steps.mjs';

for (const shot of ['dark', 'light', 'narrow', 'full'] as const) {
  test(`Relay runs a 50-Mesh fleet (${shot})`, async ({ page }) => {
    process.env.RELAY_SHOT = shot;
    await page.addInitScript(buildInitScript(defaultFixtures));
    await page.goto('/');
    await relaySteps({ page });
  });
}
