import { test, expect } from '@playwright/test';
import { buildInitScript, defaultFixtures } from '../../scripts/ui-mock/tauri-mock.mjs';

test.use({ reducedMotion: 'reduce' });

const fixtures = {
  ...defaultFixtures,
  'plugin:app|version': '1.7.0',
  get_mesh_health: {
    base_ref: 'origin/main', local_base_branch: 'main', current_branch: 'main', current_short_sha: '1234567',
    is_detached: false, is_dirty: false, unpushed_ahead: 0, has_upstream: true,
    is_drifted: false, base_branch_holder: null, pool_fill_failure: null,
  },
};

for (const width of [900, 1900]) {
  test(`opens the closed inspector with one visible title-bar click at ${width}px`, async ({ page }) => {
    await page.setViewportSize({ width, height: 760 });
    await page.addInitScript(buildInitScript(fixtures));
    await page.goto('/');

    const toggle = page.getByTestId('titlebar-inspector');
    const panel = page.getByRole('region', { name: 'Probe panel' });
    await expect(toggle).toBeVisible();
    await expect(toggle).toHaveText(/Inspect/);
    await expect(toggle).toHaveAttribute('aria-expanded', 'false');
    await expect(panel).toHaveCount(0);

    await toggle.click();
    await expect(panel).toBeVisible();
    await expect(page.getByTestId('probe-context-title')).toHaveText('Project Files');
    await expect(toggle).toHaveAttribute('aria-expanded', 'true');

    await toggle.click();
    await expect(panel).toHaveCount(0);
    await expect(toggle).toHaveAttribute('aria-expanded', 'false');
  });
}
