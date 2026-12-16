import { expect } from '@playwright/test';

export default async function ({ page }) {
  await page.locator('#mesh-item-name-1').click();
  await page.getByRole('button', { name: 'Search or open' }).click();
  await page.getByRole('combobox', { name: 'Search commands, nodes, meshes and more' }).fill('Open Circuits');
  // The bare "Open Circuits" label now also matches the new mesh-scoped
  // entries ("Open Circuits in <Mesh>"). Anchor on the canonical command's
  // distinctive label+subtitle prefix "Open Circuits Inspect…" so only the
  // app-wide command is selected (the per-mesh entries start with
  // "Open Circuits in ").
  await page.getByRole('option', { name: /^Open Circuits Inspect/ }).click();
  await page.getByRole('separator', { name: 'Resize probe panel' }).focus();
  await page.keyboard.press('End');
  await page.locator('[data-testid="circuits-probe-tab"]').waitFor({ state: 'visible' });
  // The fixture has no active runs, two queued runs and one finished run that
  // needs attention. The Activity summary must name the work that needs a
  // person instead of presenting the empty slot count as readiness (#2740).
  await expect(page.getByTestId('circuit-activity-summary-label')).toHaveText('1 finished run needs attention');
  await expect(page.getByTestId('circuit-activity-summary-detail')).toHaveText('No active runs · 2 queued');
  await expect(page.getByText('Ready for work')).toHaveCount(0);
  await expect(page.getByTestId('circuit-activity-attention-action')).toBeVisible();
  await expect(page.getByTestId('circuits-view-activity')).toHaveAttribute('aria-selected', 'true');
  await expect(page.getByTestId('circuit-name-input')).toHaveCount(0);
  await expect(page.getByTestId('queue-run-1002')).toHaveCount(0);
  await page.getByTestId('circuits-view-history').click();
  await expect(page.getByTestId('run-toggle-1001')).toHaveAttribute('aria-expanded', 'false');
  await page.getByTestId('run-toggle-1001').click();
  await expect(page.getByTestId('run-toggle-1001')).toHaveAttribute('aria-expanded', 'true');
  // A failed run says what happened in plain words right away; the raw error is
  // one disclosure away rather than the first thing on the card.
  await expect(page.getByTestId('run-next-happened-1001')).toBeVisible();
  await page.getByText('Technical detail').first().click();
  await expect(page.getByTestId('run-error-1001')).toBeVisible();
  await expect(page.getByTestId('run-step-1001-reviewer').locator('pre')).toBeVisible();
  // Wait / capacity / configuration / recovery history renders readably at the
  // 240px minimum width (issue #1909): the reason, identity and provenance must
  // stay visible and wrap rather than escape sideways.
  await page.getByText('Circuit Run History').click();
  await expect(page.getByTestId('history-entry-9002')).toBeVisible();
  await expect(page.getByText(/all 2 circuit-run slot/)).toBeVisible();
  await expect(page.getByText(/this run follows run #88/)).toBeVisible();
  await expect(page.getByText('Source: circuit_worker.admission · waiting')).toBeVisible();
  const historyOverflow = await page.getByTestId('circuits-probe-body').evaluate((body) => ({
    scroll: body.scrollWidth,
    client: body.clientWidth,
  }));
  expect(historyOverflow.scroll).toBeLessThanOrEqual(historyOverflow.client);
  for (const view of ['activity', 'history', 'manage', 'queue']) {
    await page.getByTestId(`circuits-view-${view}`).click();
    if (view === 'manage') {
      await page.getByText('Create a circuit', { exact: true }).first().click();
      await expect(page.getByTestId('circuit-trigger-select')).toHaveCount(0);
      await expect(page.getByTestId('circuit-trigger-label-input')).toHaveCount(0);
      await expect(page.getByTestId('circuit-interval-input')).toHaveCount(0);
      await page.getByTestId('circuit-blueprint-select').selectOption('issue_driven_autopilot_review');
      await expect(page.getByTestId('circuit-trigger-label-input')).toBeVisible();
      await expect(page.getByTestId('circuit-trigger-select')).toHaveCount(0);
    }
    const clipped = await page.getByTestId('circuits-probe-tab').evaluate((root) => {
      const bounds = root.getBoundingClientRect();
      if (bounds.width > 240) throw new Error('Probe is not at its minimum width');
      return [...root.querySelectorAll('button, select, input')].some((control) => {
        const rect = control.getBoundingClientRect();
        return rect.width > 0 && (rect.left < bounds.left || rect.right > bounds.right);
      });
    });
    expect(clipped).toBe(false);
  }
  await page.getByTestId('circuits-view-queue').click();
  await page.locator('[data-testid="queue-run-1002"]').waitFor({ state: 'visible' });
  await page.evaluate(() => {
    const row = document.querySelector('[data-testid="queue-run-1002"]');
    if (!row) throw new Error('queue fixture row did not render at minimum width');
    const rowRect = row.getBoundingClientRect();
    for (const button of row.querySelectorAll('button')) {
      const rect = button.getBoundingClientRect();
      if (rect.left < rowRect.left || rect.right > rowRect.right) {
        throw new Error('queue action button is clipped at the 240px probe width');
      }
    }
  });
}
