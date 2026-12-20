import { expect } from '@playwright/test';

const review = {
  mesh_id: 1,
  summary: 'A Python desktop app with a submodule.',
  proposed_at: '2026-12-19T22:50:05Z',
  node_id: 1,
  items: [
    { setting: 'worktree_environment', label: 'Worktree setup', current: { setup_command: null, variables: [] },
      proposed: { setup_command: 'git submodule update --init --recursive', variables: [] },
      reason: 'Each fresh worktree starts with an empty submodule.', unchanged: false, problem: null },
    { setting: 'custom_commands', label: 'Custom commands', current: [],
      proposed: [{ name: 'Test', command: 'python -m unittest' }], reason: 'From README.md.', unchanged: false, problem: null },
  ],
};

export default async function ({ page, mock }) {
  await page.locator('#mesh-item-name-1').click();
  const card = page.locator('[data-node-card-id="1"]');
  const other = page.locator('[data-node-card-id="2"]');
  await expect(card.locator('.xterm')).toBeVisible();
  const banner = card.locator('[data-mesh-setup-proposal-banner]');
  await expect(banner).toHaveCount(0);

  mock.on('get_mesh_setup_review', review);
  await mock.emit('mesh-setup-proposal-changed', 1);
  await expect(banner).toBeVisible();
  await expect(banner).toContainText('2 proposed settings changes are waiting for your review');
  await expect(other.locator('[data-mesh-setup-proposal-banner]')).toHaveCount(0);
  const height = await banner.evaluate(el => el.getBoundingClientRect().height);
  expect(height).toBeGreaterThanOrEqual(28);
  expect(height).toBeLessThanOrEqual(31);
  const button = banner.getByRole('button', { name: 'Review changes' });
  const fits = await button.evaluate(el => {
    const b = el.getBoundingClientRect();
    const host = el.closest('[data-mesh-setup-proposal-banner]').getBoundingClientRect();
    return b.right <= host.right && b.left >= host.left && el.scrollWidth <= el.clientWidth;
  });
  expect(fits).toBe(true);

  await button.click();
  const section = page.getByTestId('project-settings-mesh-setup');
  await expect(section).toBeVisible();
  await expect(section.getByTestId('mesh-setup-proposal')).toBeVisible();
  await expect(banner).toBeVisible();

  mock.on('get_mesh_setup_review', null);
  await mock.emit('mesh-setup-proposal-changed', 1);
  await expect(banner).toHaveCount(0);

  mock.on('get_mesh_setup_review', review);
  await mock.emit('mesh-setup-proposal-changed', 1);
  await expect(banner).toBeVisible();
}
