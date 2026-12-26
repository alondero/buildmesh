import { test, expect, type Locator, type Page } from '@playwright/test';
import { buildInitScript, defaultFixtures } from '../../scripts/ui-mock/tauri-mock.mjs';

test.use({ reducedMotion: 'reduce', viewport: { width: 1280, height: 800 } });

const BRANCH = 'unmistakable-plumed-vine';
const CHANGED_WORKTREE = '/repos/demo/.worktrees/unmistakable-changed-worktree';
const FILE = 'src/components/navigation/WorkspaceSwitcher.tsx';

const fixtures = {
  ...defaultFixtures,
  get_mesh_health: null,
  list_agent_nodes: defaultFixtures.list_agent_nodes.map((node) => ({ ...node, worktree_name: BRANCH })),
  get_git_prune_info: [{
    path: '/repos/demo',
    local_branches: [{
      name: BRANCH, is_head: true, is_merged_into_main: true, is_orphan: true, is_active: true,
      checked_out_in_worktree: `/repos/demo/.worktrees/${BRANCH}`, has_uncommitted: false,
      last_commit_date: '2026-01-01T00:00:00Z', ahead: 12, behind: 34,
    }],
    worktrees: [{ path: CHANGED_WORKTREE, branch: null, is_active: false, is_stale: false, is_pool: false }],
    remote_tracking_branches: [],
  }],
  get_worktree_delete_checks: [{ state: 'inspected', has_uncommitted: true, has_unpushed: false, is_detached: true }],
  diff_node_file_against_base: { files: [] },
};

async function open(page: Page, probeWidth: number) {
  await page.addInitScript((width) => {
    window.localStorage.setItem('buildmesh.probe-panel-width', String(width));
  }, probeWidth);
  await page.addInitScript(buildInitScript(fixtures));
  await page.goto('/');
  await expect(page.getByTestId('titlebar-inspector')).toBeVisible();
  await expect.poll(() => page.evaluate(async () => {
    const { useMeshStore } = await import('../../src/stores/meshStore.ts');
    const { meshes, selectMesh } = useMeshStore.getState();
    if (meshes[0]) selectMesh(meshes[0].id);
    return meshes.length;
  })).toBeGreaterThan(0);
}

async function openRepository(page: Page, probeWidth: number) {
  await open(page, probeWidth);
  await page.evaluate(async () => {
    const { useUIStore } = await import('../../src/stores/uiStore.ts');
    useUIStore.getState().openProbeTab('worktrees');
  });
}

async function box(locator: Locator) {
  const rect = await locator.boundingBox();
  if (!rect) throw new Error('element has no box');
  return rect;
}

for (const width of [240, 360]) {
  test(`shows whole branch names inside a ${width}px panel`, async ({ page }) => {
    await openRepository(page, width);
    const name = page.getByText(BRANCH, { exact: true });
    await expect(name).toBeVisible();
    const row = page.getByTitle('Active — cannot delete').filter({ has: page.getByRole('checkbox') });

    expect(await name.evaluate((el) => el.scrollWidth <= el.clientWidth && el.clientWidth > 100)).toBe(true);
    expect(await row.evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(true);
    const panel = await box(page.getByRole('region', { name: 'Probe panel' }));
    const rowBox = await box(row);
    expect(rowBox.x + rowBox.width).toBeLessThanOrEqual(panel.x + panel.width);
  });

  test(`keeps the uncommitted changes label inside its row in a ${width}px panel`, async ({ page }) => {
    await openRepository(page, width);
    const row = page.getByTitle(CHANGED_WORKTREE, { exact: true });
    const label = row.getByText('uncommitted changes', { exact: true });
    await expect(label).toBeVisible();

    expect(await row.evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(true);
    const rowBox = await box(row);
    const labelBox = await box(label);
    const panel = await box(page.getByRole('region', { name: 'Probe panel' }));
    expect(labelBox.x).toBeGreaterThanOrEqual(rowBox.x);
    expect(labelBox.x + labelBox.width).toBeLessThanOrEqual(rowBox.x + rowBox.width);
    expect(labelBox.y).toBeGreaterThanOrEqual(rowBox.y);
    expect(labelBox.y + labelBox.height).toBeLessThanOrEqual(rowBox.y + rowBox.height);
    expect(rowBox.x + rowBox.width).toBeLessThanOrEqual(panel.x + panel.width);
  });
}

test('keeps the diff breadcrumb clear of the toolbar controls', async ({ page }) => {
  await open(page, 420);
  await page.evaluate(async (file) => {
    const { useUIStore } = await import('../../src/stores/uiStore.ts');
    const { useAgentNodeStore } = await import('../../src/stores/agentNodeStore.ts');
    const { useMeshStore } = await import('../../src/stores/meshStore.ts');
    const meshId = useMeshStore.getState().selectedMeshId;
    const agents = useAgentNodeStore.getState();
    const node = agents.nodeIds.map((id) => agents.nodesById[id]!)
      .find((candidate) => candidate.mesh_id === meshId && candidate.use_worktree)!;
    agents.setActiveNode(node.id);
    useUIStore.getState().openProbeTab('review');
    useUIStore.getState().openDiff({
      view: 'file', source: 'base', filePath: file, rootPath: node.path, nodeId: node.id, meshId: node.mesh_id,
    });
  }, FILE);

  const path = page.getByTitle(FILE, { exact: true }).first();
  await expect(path).toBeVisible();
  const toggle = await box(page.getByTestId('diff-view-toggle'));
  const branch = await box(page.getByTestId('diff-overlay-node-identity'));
  const pathBox = await box(path);
  expect(pathBox.width).toBeGreaterThan(150);

  const overlaps = branch.x < toggle.x + toggle.width && toggle.x < branch.x + branch.width
    && branch.y < toggle.y + toggle.height && toggle.y < branch.y + branch.height;
  expect(overlaps).toBe(false);
});
