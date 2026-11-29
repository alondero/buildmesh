import { expect } from '@playwright/test';

/** Picks a reviewer Launch Configuration from the review dialog with the
 *  keyboard and leaves the dialog open so the shot can crop to it. */
export default async function ({ page }) {
  await page.evaluate(() => document.documentElement.style.setProperty('--ui-text-scale', '1.5'));
  await page.locator('#mesh-item-name-1').click();
  const card = page.locator('[data-node-card-id="1"]');
  await expect(card.locator('.xterm')).toBeVisible();
  const review = card.locator('[aria-label="Start review or circuit"]');
  await review.press('Enter');
  const dialog = page.getByRole('dialog', { name: 'Start review or circuit' });
  await expect(dialog.getByText('Reviewer launch configuration')).toBeVisible();

  const workflow = dialog.getByLabel('Workflow');
  const rounds = dialog.getByLabel('Maximum review rounds');
  const workflowBox = await workflow.boundingBox();
  const roundsBox = await rounds.boundingBox();
  expect(workflowBox.y).toBeLessThan(roundsBox.y + roundsBox.height);
  expect(roundsBox.y).toBeLessThan(workflowBox.y + workflowBox.height);
  await expect(dialog.getByTestId('reviewer-provider-default')).toHaveText('Use default reviewer');

  const harness = dialog.getByRole('menuitem', { name: 'Claude', exact: true });
  await harness.focus();
  await page.keyboard.press('ArrowRight');
  const panel = page.getByTestId('spawn-configurations');
  await expect(panel.getByRole('menuitem', { name: 'Parser review configuration', exact: true })).toBeVisible();
  await page.keyboard.press('ArrowDown');
  await page.keyboard.press('Enter');

  await expect(page.getByRole('menu', { name: 'Claude configurations', exact: true })).toHaveCount(0);
  await expect(dialog.getByTestId('reviewer-provider-selection')).toHaveText('Parser review configuration');
  await expect(dialog.getByRole('menuitem', { name: 'Claude', exact: true })).toBeFocused();

  const viewport = page.viewportSize();
  await page.setViewportSize({ width: 360, height: 320 });
  const title = dialog.getByRole('heading', { name: 'Start review or circuit' });
  const start = dialog.getByRole('button', { name: 'Start review', exact: true });
  const help = dialog.getByText('How the reviewer is launched', { exact: true });
  await expect(title).toBeInViewport({ ratio: 1 });
  await expect(start).toBeInViewport({ ratio: 1 });
  expect((await workflow.boundingBox()).y).toBeLessThan((await rounds.boundingBox()).y);
  await help.click();
  const explanation = dialog.getByText(/Model and effort come from/);
  await explanation.scrollIntoViewIfNeeded();
  await expect(explanation).toBeInViewport();
  await expect(title).toBeInViewport({ ratio: 1 });
  await expect(start).toBeInViewport({ ratio: 1 });
  expect(await dialog.evaluate(element => element.scrollWidth <= element.clientWidth)).toBe(true);

  await dialog.getByRole('button', { name: 'Claude configurations' }).click();
  const defaults = panel.getByRole('menuitem', { name: 'Spawn with defaults' });
  await expect(defaults).toBeFocused();
  await panel.getByRole('menuitem', { name: 'Parser review configuration', exact: true }).click();

  await dialog.getByRole('button', { name: 'Cancel', exact: true }).click();
  await expect(dialog).toHaveCount(0);
  await expect(review).toBeFocused();
  await page.setViewportSize(viewport);
  await review.click();
}
