import { expect } from '@playwright/test';

const FILE_COUNT = 20_000;
const WINDOW_SIZE = 1_000;
const MESH_PATH = '/home/user/buildmesh';

const FILES = Array.from({ length: FILE_COUNT }, (_unused, index) => ({
  path: `src/generated/module-${index}/file-${index}.ts`,
  status: index % 3 === 0 ? 'modified' : index % 3 === 1 ? 'added' : 'deleted',
  additions: index % 9,
  deletions: index % 4,
}));

const CHANGED_FILE_LIST = {
  files: FILES.slice(0, WINDOW_SIZE),
  total: FILE_COUNT,
  summary: {
    total: FILE_COUNT,
    added: FILES.filter((file) => file.status === 'added').length,
    modified: FILES.filter((file) => file.status === 'modified').length,
    deleted: FILES.filter((file) => file.status === 'deleted').length,
  },
};

function measure() {
  return {
    dom: document.querySelectorAll('*').length,
    rows: document.querySelectorAll('[data-changed-file-index]').length,
    status: document.querySelector('[data-testid="changed-file-list-window-status"]')?.textContent ?? '',
  };
}

export default async function ({ page, mock }) {
  await mock.on('node_changed_files', CHANGED_FILE_LIST);
  await mock.on('get_git_status', CHANGED_FILE_LIST);

  await page.locator('#mesh-item-name-1').click();
  await page.getByRole('button', { name: 'Open Notifications' }).click();
  const panel = page.getByRole('region', { name: 'Probe panel' });
  const open = (tab) => page.evaluate(async (name) => {
    const { useUIStore } = await import('../../src/stores/uiStore.ts');
    useUIStore.getState().openProbeTab(name);
  }, tab);

  await page.evaluate(async () => {
    const { useAgentNodeStore } = await import('../../src/stores/agentNodeStore.ts');
    useAgentNodeStore.getState().setActiveNode(1);
  });

  const baseline = await page.evaluate(measure);

  await open('review');
  await expect(
    panel.getByText(`Showing ${WINDOW_SIZE} of ${FILE_COUNT} files changed`),
  ).toBeVisible({ timeout: 30_000 });
  const agentChanges = await page.evaluate(measure);

  expect(agentChanges.rows).toBeGreaterThan(0);
  expect(agentChanges.rows).toBeLessThan(100);
  expect(agentChanges.status).toMatch(new RegExp(`of ${WINDOW_SIZE} files`));
  expect(agentChanges.dom - baseline.dom).toBeLessThan(1_000);
  await panel.screenshot({ path: '.tmp/changed-file-window-agent-changes.png' });

  await page.evaluate(() => {
    const scroller = document.querySelector('[data-testid="changed-file-list-scroller"]');
    if (scroller) scroller.scrollTop = scroller.scrollHeight;
  });
  await expect
    .poll(async () => (await page.evaluate(measure)).rows)
    .toBeLessThan(100);
  const scrolled = await page.evaluate(measure);
  expect(scrolled.rows).toBeGreaterThan(0);

  await open('files');
  await expect(panel.getByText('Changed Files', { exact: true })).toBeVisible({ timeout: 30_000 });
  await mock.emit('git-changed', { path: MESH_PATH });
  await expect
    .poll(async () => (await page.evaluate(measure)).rows, { timeout: 30_000 })
    .toBeGreaterThan(0);
  const projectFiles = await page.evaluate(measure);
  expect(projectFiles.rows).toBeLessThan(100);
  expect(projectFiles.dom).toBeLessThan(10_000);
  await panel.screenshot({ path: '.tmp/changed-file-window-project-files.png' });

  console.log(
    `PASS: baseline dom=${baseline.dom}; agent changes rows=${agentChanges.rows} ${agentChanges.status}; ` +
    `project files rows=${projectFiles.rows} dom=${projectFiles.dom}.`,
  );
}
