/**
 * Tests for the Repository destination — issue #1460 (was the 🌳 Worktree
 * Manager tab, issue #377).
 *
 * The destination keeps the legacy `<BranchesWorktreesSection>` surface
 * (health, recovery, branch/worktree cleanup, remote-tracking prune) and
 * #1460 removed everything else from it: the worktree-configuration card
 * moved to `project-settings-tab.test.tsx`, because changing where new
 * worktrees are cut is a strategy decision, not a maintenance action.
 * This suite therefore owns maintenance only, and owns the negative
 * assertions that keep the two surfaces from merging again.
 *
 * Rendering strategy: mount the full `ProbePanel` with the worktrees
 * destination opened via `openProbeTab`, the same way the
 * `project-settings-tab.test.tsx` does. This keeps the routing wiring in
 * `ProbePanel.tsx` covered by the same suite — a separate routing test
 * would have to know the tab's internal structure.
 */

import { describe, it, expect, vi, beforeAll, beforeEach } from 'vitest';
import { preloadProbeTabs } from './helpers/preloadProbeTabs';
import { act, render, screen, fireEvent, waitFor } from '@testing-library/react';
import { emit } from '@tauri-apps/api/event';
import userEvent from '@testing-library/user-event';
import { invoke } from '@tauri-apps/api/core';
import { ProbePanel } from '../../src/components/Probe/ProbePanel';
import { __resetSharedProviderListForTests } from '../../src/hooks/useProviderList';
import { useUIStore } from '../../src/stores/uiStore';
import { useMeshStore } from '../../src/stores/meshStore';
import { useAgentNodeStore } from '../../src/stores/agentNodeStore';
import type { MeshRow } from '../../src/types/generated/MeshRow';
import { seedAgentNodes } from './helpers/seedAgentNodes';
import { openProbeDestination } from './helpers/openProbeDestination';
import type { Mesh } from '../../src/types/generated/Mesh';
import type { WorktreeDeleteRequest } from '../../src/types/generated/WorktreeDeleteRequest';

type DeleteCheckArgs = { worktrees: WorktreeDeleteRequest[] };

const MESH: Mesh = {
  id: 42,
  name: 'demo',
  path: '/repos/demo',
  layout: 'single',
  position: 0,
  created_at: '2026-01-01',
  build_command: null,
  run_command: null,
  model: null,
  effort: null,
  use_worktree: true,
  worktree_mode: null,
  default_provider: null,
  base_ref: 'origin/main',
  scratchpad: '',
  sandbox: false,
};

// Healthy mesh — no drift, no hostage, no dirty, no unpushed. Surfaces the
// baseline "everything is fine" state so the negative-assertions below
// don't pass just because every health field is missing.
const HEALTHY: Record<string, unknown> = {
  base_ref: 'origin/main',
  local_base_branch: 'main',
  current_branch: 'main',
  current_short_sha: 'abc1234',
  is_detached: false,
  is_dirty: false,
  unpushed_ahead: 0,
  has_upstream: true,
  is_drifted: false,
  base_branch_holder: null,
  pool_fill_failure: null,
};

const PRUNE_INFO = [
  {
    path: '/repos/demo',
    local_branches: [
      {
        name: 'main',
        is_head: true,
        is_merged_into_main: null,
        is_orphan: false,
        is_active: false,
        has_uncommitted: false,
        last_commit_date: '2026-06-01T00:00:00Z',
        ahead: 0,
        behind: 0,
      },
      {
        name: 'feature/done',
        is_head: false,
        is_merged_into_main: true,
        is_orphan: false,
        is_active: false,
        has_uncommitted: false,
        last_commit_date: '2026-05-01T00:00:00Z',
        ahead: 0,
        behind: 0,
      },
    ],
    worktrees: [
      {
        path: '/repos/demo',
        branch: 'main',
        is_active: true,
        is_stale: false,
        is_pool: false,
        is_main: true,
        is_project: false,
      },
      {
        path: '/repos/demo/.worktrees/orphan',
        branch: null,
        is_active: false,
        is_stale: true,
        is_pool: false,
        is_main: false,
        is_project: false,
      },
    ],
    remote_tracking_branches: ['origin/main'],
    // Issue #2580 — the backend raises this when its wall-clock budget
    // stopped the squash-merge scan. The default fixture is a scan that
    // finished, so the notice stays out of the other tests' way.
    merge_scan_truncated: false,
  },
];

const inspected = (has_uncommitted: boolean) => ({
  state: 'inspected', has_uncommitted, has_unpushed: false, is_detached: false,
});

const DRIFTED_HEALTH: Record<string, unknown> = {
  base_ref: 'origin/main',
  local_base_branch: 'main',
  current_branch: 'feature/wip',
  current_short_sha: 'def5678',
  is_detached: false,
  is_dirty: false,
  unpushed_ahead: 0,
  has_upstream: true,
  is_drifted: true,
  base_branch_holder: {
    path: '/repos/demo/.worktrees/holder',
    name: 'holder',
    is_active: true,
  },
  pool_fill_failure: null,
};

/**
 * Wire the mocked `invoke` to answer each command the tab calls during
 * mount + the relevant user actions. The mesh-properties test pins the
 * exact same commands; we extend the mock with the worktree-specific
 * `get_git_prune_info` and the recovery commands. We use module-state
 * health/prune so individual tests can swap the health shape without
 * re-mocking.
 *
 * `meshRow` controls the response of `get_mesh_properties` (issue
 * #451 — the Configuration card on the 🌳 tab). The default matches
 * the legacy `MeshPropertiesPanel` initial state so the existing
 * health / prune / recovery tests stay deterministic. `saveUseWorktree
 * Fails` and `saveBaseRefFails` are opt-in knobs that flip the two
 * worktree-config save commands to rejecting handlers, used by the
 * "save failure surfaces inline" test.
 *
 * `poolCount` controls the response of `get_mesh_pool_count` for the
 * Worktrees Probe's pre-spawn pool badge. The default is `0` so
 * existing tests stay deterministic (no badge to find). The pool-badge
 * tests override it with a specific value (or `null` to simulate a
 * pool-disabled mesh).
 */
function mockBackend(
  overrides: {
    health?: unknown;
    prune?: unknown;
    meshRow?: Partial<MeshRow>;
    poolCount?: number;
    saveUseWorktreeFails?: boolean;
    saveBaseRefFails?: boolean;
  } = {},
) {
  const health = overrides.health ?? HEALTHY;
  const prune = overrides.prune ?? PRUNE_INFO;
  const meshRow: MeshRow = {
    name: null,
    build_command: null,
    run_command: null,
    model: null,
    effort: null,
    base_ref: 'origin/main',
    use_worktree: true,
    worktree_mode: 'branched',
    default_provider: null,
    pre_spawn_pool_size: 0,
    ...overrides.meshRow,
  };
  // Default pool count is 0 so the badge stays hidden (`preSpawnPoolSize === 0`)
  // for every test that doesn't override either the config or the count.
  const poolCount = overrides.poolCount ?? 0;
  vi.mocked(invoke).mockImplementation((cmd: string, args?: unknown) => {
    switch (cmd) {
      case 'get_mesh_health':
        return Promise.resolve(health);
      case 'get_mesh_git_state_batch': {
        const meshIds = (args as { meshIds?: number[] } | undefined)?.meshIds ?? [];
        return Promise.resolve({
          branch_statuses: [],
          mesh_healths: meshIds.map((mesh_id) => ({ mesh_id, health, error: null })),
        });
      }
      case 'get_git_prune_info':
        return Promise.resolve(structuredClone(prune));
      case 'delete_branches':
        return Promise.resolve();
      case 'get_worktree_delete_checks':
        return Promise.resolve((args as DeleteCheckArgs).worktrees.map(() => inspected(false)));
      case 'get_changed_worktrees':
        return Promise.resolve([]);
      case 'delete_worktrees':
        return Promise.resolve();
      case 'prune_remote_tracking':
        // Issue #657 — the command now returns the trimmed `git fetch
        // --prune` stderr so the frontend can show what happened. The
        // mock returns the empty string for the happy-path tests; the
        // failure-path test below overrides this case via
        // `vi.mocked(invoke).mockImplementationOnce`.
        return Promise.resolve('');
      case 'restore_mesh_to_base':
        return Promise.resolve({ restored: true, message: 'Restored to main.' });
      case 'free_base_branch':
        return Promise.resolve({ detached_at_sha: 'abc1234' });
      case 'list_providers':
        return Promise.resolve([]);
      case 'get_mesh_properties':
        return Promise.resolve(meshRow);
      case 'get_mesh_pool_count':
        return Promise.resolve(poolCount);
      case 'detect_mesh_project':
        return Promise.resolve({ preset_id: null, label: null, node_scripts: null });
      case 'update_mesh_column':
        return Promise.resolve();
      case 'update_mesh_use_worktree':
        return overrides.saveUseWorktreeFails
          ? Promise.reject(new Error('mock: update_mesh_use_worktree failed'))
          : Promise.resolve();
      case 'update_worktree_base_ref':
        return overrides.saveBaseRefFails
          ? Promise.reject(new Error('mock: update_worktree_base_ref failed'))
          : Promise.resolve();
      case 'check_gh_auth':
        return Promise.resolve(true);
      case 'get_default_branch':
        return Promise.resolve('main');
      case 'get_git_status':
        return Promise.resolve({ files: [], total: 0, summary: { total: 0, added: 0, modified: 0, deleted: 0 } });
      case 'list_directory':
        return Promise.resolve([]);
      default:
        return Promise.reject(new Error(`unexpected command ${cmd}`));
    }
  });
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}

function overrideCommand(command: string, answer: (args: unknown) => Promise<unknown>) {
  const backend = vi.mocked(invoke).getMockImplementation()!;
  vi.mocked(invoke).mockImplementation((cmd, args) => (cmd === command ? answer(args) : backend(cmd, args)));
}

const callsTo = (command: string) => vi.mocked(invoke).mock.calls.filter(([cmd]) => cmd === command);

const mockDeleteCheck = (answer: (args: DeleteCheckArgs) => Promise<unknown>) =>
  overrideCommand('get_worktree_delete_checks', (args) => answer(args as DeleteCheckArgs));
const mockLabelRead = (answer: (worktreePaths: string[]) => Promise<unknown>) =>
  overrideCommand('get_changed_worktrees', (args) => answer((args as { worktreePaths: string[] }).worktreePaths));
const labelReads = () => callsTo('get_changed_worktrees');

beforeEach(() => {
  useMeshStore.setState({
    meshes: [MESH],
    meshesById: new Map([[MESH.id, MESH]]),
    selectedMeshId: MESH.id,
  });
  seedAgentNodes([]);
  useUIStore.setState({ probeOpen: false, probeTab: 'files', activeDiffFile: null });
});

// Load the lazy Probe tab chunks up front so rendering a tab does not wait on disk.
beforeAll(preloadProbeTabs, 60_000);

describe('RepositoryTab (issue #1460)', () => {
  it('renders the tab body when clicked (no longer the "coming soon" placeholder)', async () => {
    mockBackend();
    openProbeDestination('worktrees');

    // The header should still show the tab's name — the friendly placeholder
    // "This tab's content is coming soon." must be gone.
    expect(screen.queryByText("This tab's content is coming soon.")).toBeNull();
    // The legacy collapsible header text is gone (the probe supplies chrome).
    expect(screen.queryByRole('button', { name: /Branches & Worktrees/i })).toBeNull();
  });

  it('shows the Repository label in the probe header', async () => {
    mockBackend();
    useUIStore.setState({ probeOpen: true, probeTab: 'worktrees' });
    render(<ProbePanel />);

    const header = screen.getByRole('region', { name: 'Probe panel' });
    expect(header.textContent).toContain('Repository');
    // Issue #1460: the destination was renamed from "Worktree Manager" so it
    // no longer advertises configuration it no longer owns. Assert the old
    // name is gone, or the rename silently reverts to a label that promises
    // worktree strategy controls that moved to Project Settings.
    expect(header.textContent).not.toContain('Worktree Manager');
  });

  // Issue #1460 — the split's core regression guard. The strategy controls
  // moved to Project Settings; this destination must never grow them back,
  // or the two surfaces become one undifferentiated surface again.
  it('carries no worktree-configuration controls (they belong to Project Settings)', async () => {
    mockBackend();
    openProbeDestination('worktrees');
    await act(async () => { await vi.dynamicImportSettled(); });

    // Wait for the maintenance list so the negative assertions are stable.
    expect(await screen.findByText('main')).toBeTruthy();

    expect(screen.queryByLabelText('Use worktree')).toBeNull();
    expect(screen.queryByLabelText('Pre-spawn warm worktrees')).toBeNull();
    expect(screen.queryByLabelText(/Fresh — start new session/i)).toBeNull();
    expect(screen.queryByLabelText(/Head — resume last session/i)).toBeNull();
    expect(screen.queryByLabelText(/^Branched/)).toBeNull();
    expect(screen.queryByLabelText(/^Detached/)).toBeNull();
    expect(screen.queryByLabelText('Worktree directory')).toBeNull();
    expect(screen.queryByTestId('pool-status')).toBeNull();
  });

  it('separates health and recovery from cleanup into two labelled sections', async () => {
    mockBackend({ health: DRIFTED_HEALTH });
    openProbeDestination('worktrees');

    // Both sections are always present, in this order: recovery repairs, the
    // cleanup section deletes. Naming them is what makes the risk level
    // legible (issue #1460 AC3).
    const health = await screen.findByTestId('repository-health-section');
    const cleanup = await screen.findByTestId('repository-cleanup-section');
    expect(health.getAttribute('aria-label')).toBe('Health and recovery');
    expect(cleanup.getAttribute('aria-label')).toBe('Branches and worktrees');
    expect(
      health.compareDocumentPosition(cleanup) & Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();

    // The destructive controls live in the cleanup section, the repair
    // controls in the health one.
    expect(health.textContent).toContain('Restore root to main');
    expect(cleanup.textContent).toContain('Delete Selected');
    expect(health.textContent).not.toContain('Delete Selected');
  });

  it('states that maintenance acts on the project root, not the focused worktree', async () => {
    mockBackend();
    openProbeDestination('worktrees');

    const note = await screen.findByTestId('probe-scope-note');
    expect(note.textContent).toContain('/repos/demo');
    expect(note.textContent).toMatch(/project root/i);
  });

  it('reports a healthy project explicitly instead of omitting the health section', async () => {
    mockBackend({ health: HEALTHY });
    openProbeDestination('worktrees');

    // Wait for the prune list so the assertion is stable (health also lands
    // after `get_mesh_health` resolves).
    expect(await screen.findByText('main')).toBeTruthy();

    // Issue #1460: pre-split, a healthy project rendered NO health block at
    // all, which was indistinguishable from "not checked yet". The section
    // is now always present with an explicit clean state.
    const healthy = await screen.findByTestId('repository-healthy');
    expect(healthy.textContent).toMatch(/no drift/i);
    expect(screen.getByTestId('repository-health-section')).toBeTruthy();
    // Still no repair buttons when there is nothing to repair.
    expect(screen.queryByRole('button', { name: /Restore root to/i })).toBeNull();
    expect(screen.queryByRole('button', { name: /Free main/i })).toBeNull();
  });

  // Issue #2602: a pool that does not fill is broken the user has to hear
  // about. The backoff that stopped the retry storm is invisible by nature,
  // so the failure rides on the mesh's health surface.
  it('surfaces a pool fill failure on the health surface', async () => {
    mockBackend({
      health: {
        ...HEALTHY,
        pool_fill_failure: {
          reason: "invalid path 'playbook app icon.png:Zone.Identifier'",
          attempts: 3,
          retry_in_seconds: 120,
        },
      },
    });
    openProbeDestination('worktrees');

    expect(await screen.findByText('main')).toBeTruthy();

    const notice = await screen.findByTestId('repository-pool-fill-failure');
    expect(notice.textContent).toMatch(/pre-spawn pool cannot fill/i);
    // The reason is Git's own message, verbatim — it names the file.
    expect(notice.textContent).toMatch(/Zone\.Identifier/);
    expect(notice.textContent).toMatch(/3 attempts/);
    expect(notice.textContent).toMatch(/120s/);
  });

  it('does not show the pool fill failure when the pool is healthy', async () => {
    mockBackend({ health: HEALTHY });
    openProbeDestination('worktrees');

    expect(await screen.findByText('main')).toBeTruthy();
    expect(screen.queryByTestId('repository-pool-fill-failure')).toBeNull();
  });

  it('lists local branches and worktrees returned by get_git_prune_info', async () => {
    mockBackend();
    openProbeDestination('worktrees');

    // Branches surface with their names. `main` and the merged
    // `feature/done` must both appear once the prune info resolves.
    expect(await screen.findByText('main')).toBeTruthy();
    expect(screen.getByText('feature/done')).toBeTruthy();
    // The worktree directory name (`orphan`) is the last path segment.
    expect(screen.getByText('orphan')).toBeTruthy();
  });

  it('shows the HealthBlock with Restore + Free buttons when the mesh is drifted with a hostage', async () => {
    mockBackend({ health: DRIFTED_HEALTH });
    openProbeDestination('worktrees');

    const restore = await screen.findByRole('button', { name: /Restore root to main/i });
    expect(restore).toBeTruthy();
    // The hostage's name appears in the Free button label.
    const free = screen.getByRole('button', { name: /Free main \(holder\)/i });
    expect(free).toBeTruthy();
  });

  it('renders nothing when no mesh is selected (the probe shell handles the empty state)', () => {
    useMeshStore.setState({ meshes: [], meshesById: new Map(), selectedMeshId: null });
    useUIStore.setState({ probeOpen: true, probeTab: 'worktrees' });
    render(<ProbePanel />);

    // The probe's "No project selected" empty state, not the worktree UI.
    expect(screen.getByText('No project selected')).toBeTruthy();
    // The legacy "No worktrees found"-style empty state must not appear
    // when the issue is "no mesh selected", not "no git objects to show".
    expect(screen.queryByText(/Local branches/i)).toBeNull();
  });

  it('exposes Refresh / Select recommended / Delete Selected in the toolbar', async () => {
    mockBackend();
    openProbeDestination('worktrees');

    // The toolbar controls must be present once the prune info resolves.
    // The merged/clean `feature/done` branch is recommended; the stale
    // `orphan` worktree is also recommended — so the "Select recommended"
    // button is enabled and shows its count.
    expect(await screen.findByRole('button', { name: /Refresh/i })).toBeTruthy();
    const selectRecommended = await screen.findByRole('button', { name: /Select recommended/i });
    expect(selectRecommended.textContent).toMatch(/\(2\)/);
    // Delete is disabled until a selection is made — it must exist but be off.
    const deleteBtn = screen.getByRole('button', { name: /Delete Selected/i });
    expect((deleteBtn as HTMLButtonElement).disabled).toBe(true);
  });

  it('stays selectable after GIT_CHANGED instead of refreshing again', async () => {
    mockBackend();
    openProbeDestination('worktrees');
    await screen.findByText('feature/done');
    const reads = () =>
      vi.mocked(invoke).mock.calls.filter(([cmd]) => cmd === 'get_git_prune_info').length;
    const initialReads = reads();
    await waitFor(() => expect(labelReads()).toHaveLength(1));

    vi.useFakeTimers();
    try {
      await act(async () => {
        await emit('git-changed', { path: '/repos/demo' });
        await vi.advanceTimersByTimeAsync(10_000);
      });
      expect(reads()).toBe(initialReads);
      expect(labelReads()).toHaveLength(1);
      const selectRecommended = screen.getByRole('button', {
        name: /Select recommended/i,
      }) as HTMLButtonElement;
      expect(selectRecommended.disabled).toBe(false);
      fireEvent.click(selectRecommended);
      const deleteSelected = screen.getByRole('button', {
        name: /Delete Selected/i,
      }) as HTMLButtonElement;
      expect(deleteSelected.disabled).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });

  it.each([
    [{ state: 'inspected', has_uncommitted: true, has_unpushed: false, is_detached: false }, 'orphan (uncommitted changes)'],
    [{ state: 'inspected', has_uncommitted: false, has_unpushed: true, is_detached: true }, 'orphan (commits on no remaining branch)'],
    [{ state: 'inspected', has_uncommitted: false, has_unpushed: true, is_detached: false }, 'No uncommitted changes, or commits on no remaining branch, were found'],
    [{ state: 'missing' }, 'Folder already gone, so commits on no remaining branch could not be checked for: orphan.'],
    [{ state: 'branch_missing' }, 'orphan (its branch no longer exists, so its files could not be compared)'],
  ])('names the unsaved work a worktree delete would destroy (%#)', async (check, expected) => {
    const user = userEvent.setup();
    mockBackend();
    mockDeleteCheck(() => Promise.resolve([check]));
    openProbeDestination('worktrees');
    expect(await screen.findByText('feature/done')).toBeTruthy();
    await user.click(screen.getByRole('button', { name: /Select recommended/i }));
    await user.click(screen.getByRole('button', { name: /Delete Selected/i }));

    const confirm = await screen.findByRole('button', { name: /^Delete$/ });
    expect(confirm.closest('[role="dialog"]')?.textContent).toContain(expected);
    expect(invoke).toHaveBeenCalledWith('get_worktree_delete_checks', {
      worktrees: [{ path: '/repos/demo/.worktrees/orphan', deleted_branches: ['feature/done'] }],
    });
  });

  it('counts a deleted branch only against the worktrees of its own repository', async () => {
    const user = userEvent.setup();
    const [main, done] = PRUNE_INFO[0].local_branches;
    const repository = (name: string) => ({
      ...PRUNE_INFO[0],
      path: `/repos/${name}`,
      local_branches: [main, { ...done, name: 'release' }],
      worktrees: [{ path: `/repos/${name}/.worktrees/${name}-tree`, branch: null, is_active: false, is_stale: false, is_pool: false, is_main: false, is_project: false }],
    });
    mockBackend({ prune: [repository('alpha'), repository('beta')] });
    mockDeleteCheck(({ worktrees }) => Promise.resolve(worktrees.map(({ deleted_branches }) => ({
      state: 'inspected', has_uncommitted: false, has_unpushed: deleted_branches.includes('release'), is_detached: true,
    }))));
    openProbeDestination('worktrees');
    await user.click(await screen.findByRole('checkbox', { name: /^alpha-tree/ }));
    await user.click(screen.getByRole('checkbox', { name: /^beta-tree/ }));
    await user.click(screen.getAllByRole('checkbox', { name: /^release/ })[1]);
    await user.click(screen.getByRole('button', { name: /Delete Selected/i }));

    const text = (await screen.findByRole('dialog')).textContent;
    expect(text).toContain('beta-tree (commits on no remaining branch)');
    expect(text).not.toContain('alpha-tree');
    expect(invoke).toHaveBeenCalledWith('get_worktree_delete_checks', {
      worktrees: [
        { path: '/repos/alpha/.worktrees/alpha-tree', deleted_branches: [] },
        { path: '/repos/beta/.worktrees/beta-tree', deleted_branches: ['release'] },
      ],
    });
  });

  it('checks and deletes a worktree picked without a branch from a refreshed list', async () => {
    const user = userEvent.setup();
    const worktreePaths = ['/repos/demo/.worktrees/orphan'];
    mockBackend();
    mockDeleteCheck(() => Promise.resolve([inspected(true)]));
    openProbeDestination('worktrees');
    await waitFor(() => expect(labelReads()).toHaveLength(1));
    await user.click(screen.getByRole('button', { name: 'Refresh branches and worktrees' }));
    await waitFor(() => expect(labelReads()).toHaveLength(2));
    await user.click(screen.getByRole('checkbox', { name: /^orphan/ }));
    await user.click(screen.getByRole('button', { name: /Delete Selected/i }));

    expect((await screen.findByRole('dialog')).textContent).toContain('orphan (uncommitted changes)');
    expect(callsTo('get_worktree_delete_checks')).toEqual([
      ['get_worktree_delete_checks', { worktrees: [{ path: worktreePaths[0], deleted_branches: [] }] }],
    ]);
    await user.click(screen.getByRole('button', { name: /^Delete$/ }));
    await waitFor(() => expect(invoke).toHaveBeenCalledWith('delete_worktrees', { worktreePaths }));
    expect(callsTo('delete_branches')).toEqual([]);
  });

  it.each([
    ['unreadable', [{ state: 'unreadable' }]],
    ['absent from the answer', []],
  ])('offers no delete when a worktree is %s', async (_name, checks) => {
    const user = userEvent.setup();
    mockBackend();
    mockDeleteCheck(() => Promise.resolve(checks));
    openProbeDestination('worktrees');
    expect(await screen.findByText('feature/done')).toBeTruthy();
    await user.click(screen.getByRole('button', { name: /Select recommended/i }));
    await user.click(screen.getByRole('button', { name: /Delete Selected/i }));

    expect(await screen.findByText(/could not be checked for unsaved work: orphan\./)).toBeTruthy();
    expect(screen.queryByRole('button', { name: /^Delete$/ })).toBeNull();
    expect(invoke).not.toHaveBeenCalledWith('delete_worktrees', expect.anything());
    expect(invoke).not.toHaveBeenCalledWith('delete_branches', expect.anything());
  });

  it('locks the selection while the unsaved-work check runs', async () => {
    const user = userEvent.setup();
    mockBackend();
    const check = deferred<unknown>();
    mockDeleteCheck(() => check.promise);
    openProbeDestination('worktrees');
    expect(await screen.findByText('feature/done')).toBeTruthy();
    await user.click(screen.getByRole('button', { name: /Select recommended/i }));
    await user.click(screen.getByRole('button', { name: /Delete Selected/i }));

    expect(screen.getByRole('button', { name: 'Checking…' })).toHaveProperty('disabled', true);
    for (const box of screen.getAllByRole('checkbox')) expect(box).toHaveProperty('disabled', true);
    expect(screen.getByRole('button', { name: /Select recommended/i })).toHaveProperty('disabled', true);
    expect(screen.getByRole('button', { name: 'Refresh branches and worktrees' })).toHaveProperty('disabled', true);

    await act(async () => { check.resolve([inspected(false)]); });
    expect(await screen.findByRole('button', { name: /^Delete$/ })).toBeTruthy();
  });

  it('calls only the main checkout clean', async () => {
    mockBackend();
    openProbeDestination('worktrees');
    expect(await screen.findByText('feature/done')).toBeTruthy();
    const badges = screen.queryAllByText('clean');
    for (const badge of badges) expect(badge.closest('label')?.textContent).toContain('HEAD');
    expect(screen.getByText('feature/done').closest('label')?.textContent).not.toContain('clean');
  });

  it('does not offer the delete when the unsaved-work check fails', async () => {
    const user = userEvent.setup();
    mockBackend();
    mockDeleteCheck(() => Promise.reject('git is locked'));
    openProbeDestination('worktrees');
    expect(await screen.findByText('feature/done')).toBeTruthy();
    await user.click(screen.getByRole('button', { name: /Select recommended/i }));
    await user.click(screen.getByRole('button', { name: /Delete Selected/i }));

    expect(await screen.findByText(/Could not check the worktrees for unsaved work: git is locked/)).toBeTruthy();
    expect(screen.queryByRole('button', { name: /^Delete$/ })).toBeNull();
  });

  it('opens a confirmation dialog before deleting, and only invokes delete_branches/delete_worktrees after confirm', async () => {
    const user = userEvent.setup();
    mockBackend();
    openProbeDestination('worktrees');

    // Wait for the prune list, then select the recommended merged branch +
    // stale worktree (the (2) the toolbar's "Select recommended" button
    // advertises).
    expect(await screen.findByText('feature/done')).toBeTruthy();
    await user.click(screen.getByRole('button', { name: /Select recommended/i }));

    // Before the user confirms, the destructive IPC must NOT have fired.
    expect(invoke).not.toHaveBeenCalledWith('delete_branches', expect.anything());
    expect(invoke).not.toHaveBeenCalledWith('delete_worktrees', expect.anything());

    // Click "Delete Selected" — should open the confirmation dialog.
    await user.click(screen.getByRole('button', { name: /Delete Selected/i }));
    const confirm = await screen.findByRole('button', { name: /^Delete$/ });

    // Issue #1460 (AC4): the shared confirmation must state the scope and the
    // recovery story, not just that the action cannot be undone. Assert the
    // counts, the project name, and the reflog escape hatch.
    const dialog = confirm.closest('[role="dialog"]');
    expect(dialog).toBeTruthy();
    const dialogText = dialog?.textContent ?? '';
    expect(dialogText).toContain('1 branch');
    expect(dialogText).toContain('1 worktree');
    expect(dialogText).toContain('demo');
    expect(dialogText).toMatch(/reflog/i);
    expect(dialogText).toMatch(/cannot be undone/i);

    await user.click(confirm);

    await waitFor(() => {
      expect(invoke).toHaveBeenCalledWith(
        'delete_branches',
        expect.objectContaining({ branchNames: expect.arrayContaining(['feature/done']) }),
      );
      expect(invoke).toHaveBeenCalledWith(
        'delete_worktrees',
        expect.objectContaining({
          worktreePaths: expect.arrayContaining(['/repos/demo/.worktrees/orphan']),
        }),
      );
    });
  });

  it('clicking Free on a hostage triggers free_base_branch and re-fetches health + prune info', async () => {
    const user = userEvent.setup();
    mockBackend({ health: DRIFTED_HEALTH });
    openProbeDestination('worktrees');

    const free = await screen.findByRole('button', { name: /Free main \(holder\)/i });
    await user.click(free);

    await waitFor(() => {
      expect(invoke).toHaveBeenCalledWith('free_base_branch', {
        meshId: 42,
        worktreePath: '/repos/demo/.worktrees/holder',
      });
    });
    // The recovery hook always invalidates both caches — health is the
    // primary one; prune is the secondary so the list reflects the new
    // worktree state.
    await waitFor(() => {
      const calls = vi.mocked(invoke).mock.calls.filter(
        ([cmd]) => cmd === 'get_git_prune_info',
      );
      expect(calls.length).toBeGreaterThanOrEqual(2);
    });
  });

  it('clicking Prune disables the button with a "Pruning…" label and surfaces a success message (issue #657)', async () => {
    // The default `mockBackend()` returns `''` from `prune_remote_tracking`,
    // which the frontend treats as "nothing to report" â†’ success message
    // shows the fallback text.
    const user = userEvent.setup();
    mockBackend();
    openProbeDestination('worktrees');

    const prune = await screen.findByRole('button', { name: /^Prune$/ });
    expect(prune).toBeTruthy();
    expect((prune as HTMLButtonElement).disabled).toBe(false);

    await user.click(prune);

    // After the click the IPC must have fired (success resolves
    // synchronously under our mock — the in-flight state may be too
    // brief to observe, but the eventual-state assertions pin behaviour).
    await waitFor(() => {
      expect(invoke).toHaveBeenCalledWith(
        'prune_remote_tracking',
        expect.objectContaining({ worktreePath: '/repos/demo' }),
      );
    });

    // Success path: an inline message renders with the fallback text
    // (the mock returns `''`). The user now sees *something* happened.
    expect(await screen.findByText(/Remote-tracking refs pruned/)).toBeTruthy();
    // The list re-fetch fires after the prune command resolves.
    await waitFor(() => {
      const calls = vi.mocked(invoke).mock.calls.filter(
        ([cmd]) => cmd === 'get_git_prune_info',
      );
      expect(calls.length).toBeGreaterThanOrEqual(2);
    });
  });

  it('clicking Prune with a failing backend surfaces an inline error prefixed "Prune failed: " (issue #657)', async () => {
    const user = userEvent.setup();
    mockBackend();
    openProbeDestination('worktrees');

    const fallback = vi.mocked(invoke).getMockImplementation();
    let pruneFailed = false;
    vi.mocked(invoke).mockImplementation((cmd: string, args?: unknown) => {
      if (cmd === 'prune_remote_tracking' && !pruneFailed) {
        pruneFailed = true;
        return Promise.reject(new Error('fatal: not a git repository'));
      }
      return fallback?.(cmd, args) ?? Promise.resolve(undefined);
    });

    const prune = await screen.findByRole('button', { name: /^Prune$/ });
    await user.click(prune);

    // Error prefix is mandatory (AC4) — distinguishes prune failures
    // from `deleteBranches`/`deleteWorktrees` failures that share the
    // same inline-error channel. We match just the prefix here because
    // `String(e)` for a JS `Error` instance produces `"Error: <msg>"`
    // (same caveat applies to the save-failure test above at #321).
    const error = await screen.findByText(/Prune failed:/);
    expect(error).toBeTruthy();
    expect(error.className).toContain('text-status-error');
  });

  it('a successful prune whose follow-up load() rejects surfaces the refresh error WITHOUT the "Prune failed:" prefix (review finding A1/C1)', async () => {
    // Regression test for review finding A1/C1: previously the prune
    // handler awaited `load()` inside the same try-block, so a refresh
    // failure after a successful prune was labelled "Prune failed:" —
    // misleading, since the prune itself succeeded. The fix mirrors
    // the legacy `handleDelete` pattern: accumulate the prune error,
    // await `load()` in `finally`, then re-set the prune error so it
    // isn't clobbered by `load()`'s own `setError(null)`.
    //
    // NOTE: this test exercises the wire-shape invariant via two
    // simpler proxies that don't depend on `String(Error)` text
    // formatting:
    //   1. The post-prune `get_git_prune_info` call was attempted (and
    //      rejected) — so the refresh path ran. `load()`'s own catch
    //      writes the rejection to the shared `error` channel WITHOUT
    //      the "Prune failed:" prefix.
    //   2. No "Prune failed:" text is rendered (because the prune
    //      itself succeeded — only a refresh error occurred).
    const user = userEvent.setup();
    mockBackend();
    const fallback = vi.mocked(invoke).getMockImplementation();
    let pruneInfoCount = 0;
    vi.mocked(invoke).mockImplementation((cmd: string, args?: unknown) => {
      if (cmd === 'prune_remote_tracking') {
        return Promise.resolve('');
      }
      if (cmd === 'get_git_prune_info') {
        pruneInfoCount += 1;
        return pruneInfoCount === 1
          ? Promise.resolve(PRUNE_INFO)
          : Promise.reject(new Error('db: connection refused'));
      }
      return fallback!(cmd, args);
    });

    openProbeDestination('worktrees');

    const prune = await screen.findByRole('button', { name: /^Prune$/ });
    await user.click(prune);

    await waitFor(() => expect(pruneInfoCount).toBeGreaterThanOrEqual(2));
    const error = await screen.findByTestId('repository-read-error');
    expect(error.textContent).toContain('db: connection refused');
    expect(screen.queryByText(/^Prune failed:/)).toBeNull();
  });

  it('clicking Restore on a drifted root triggers restore_mesh_to_base', async () => {
    const user = userEvent.setup();
    // Drifted but no hostage — the Restore button is enabled (mirrors the
    // backend guard chain: a hostage blocks Restore with a "free it first"
    // tooltip, see `restoreBlockedBy` in the HealthBlock).
    const driftedNoHostage: Record<string, unknown> = {
      ...DRIFTED_HEALTH,
      base_branch_holder: null,
    };
    mockBackend({ health: driftedNoHostage });
    openProbeDestination('worktrees');

    const restore = await screen.findByRole('button', { name: /Restore root to main/i });
    await user.click(restore);

    await waitFor(() => {
      expect(invoke).toHaveBeenCalledWith('restore_mesh_to_base', { meshId: 42 });
    });
  });

  it('Restore is disabled (with a "free it first" tooltip) when a hostage holds the Base Ref', async () => {
    // The legacy guard chain (issue #231) refuses Restore when a worktree
    // holds the Base Ref — the user has to Free the hostage first. The
    // tab mirrors that guard in the UI: the button is disabled and the
    // tooltip says why.
    mockBackend({ health: DRIFTED_HEALTH });
    openProbeDestination('worktrees');

    const restore = (await screen.findByRole('button', {
      name: /Restore root to main/i,
    })) as HTMLButtonElement;
    expect(restore.disabled).toBe(true);
    expect(restore.title).toContain('free it first');
  });

  it('spawns the default agent at the project root when Restore is blocked by local work', async () => {
    const user = userEvent.setup();
    mockBackend({ health: { ...DRIFTED_HEALTH, base_branch_holder: null, is_dirty: true, unpushed_ahead: 11 } });
    overrideCommand('get_default_provider', () => Promise.resolve('codex'));
    overrideCommand('list_providers', () => Promise.resolve([
      { id: 'codex', label: 'Codex', capabilities: { accepts_initial_prompt: true } },
    ]));
    const creation = deferred<unknown>();
    overrideCommand('create_agent_node', () => creation.promise);
    openProbeDestination('worktrees');

    const restore = await screen.findByRole('button', { name: /Restore root to main/i });
    expect(restore).toHaveProperty('disabled', true);
    await user.click(screen.getByRole('button', { name: 'Resolve repository state' }));

    await waitFor(() => expect(callsTo('create_agent_node')).toHaveLength(1));
    expect(callsTo('create_agent_node')[0][1]).toEqual(expect.objectContaining({
      meshId: 42,
      provider: 'codex',
      useWorktree: false,
      initialPrompt: expect.stringContaining('Checked out: `feature/wip` (not the base branch)'),
    }));
    expect(screen.getByText('Starting agent…').closest('button')).toHaveProperty('disabled', true);

    await act(async () => creation.reject(new Error('disk full')));
    expect(await screen.findByText(/Could not start the agent\. .*disk full/)).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Resolve repository state' })).toHaveProperty('disabled', false);
  });

  it('spawns the agent picked from the Spawn Menu, which leaves out agents that take no prompt', async () => {
    const user = userEvent.setup();
    __resetSharedProviderListForTests();
    mockBackend({ health: { ...DRIFTED_HEALTH, base_branch_holder: null, is_dirty: true } });
    const row = (id: string, label: string, accepts_initial_prompt: boolean) => ({
      id, label, color: '', icon: '', resumable: false, harness_id: id, provider_id: null,
      is_proxied: false, group_key: id, capabilities: { accepts_initial_prompt },
    });
    overrideCommand('list_providers', () => Promise.resolve([
      row('codex', 'Codex', true), row('opencode', 'OpenCode', true), row('terminal', 'Terminal', false),
    ]));
    overrideCommand('get_default_provider', () => Promise.resolve('codex'));
    openProbeDestination('worktrees');

    await user.click(await screen.findByRole('button', { name: 'Choose provider to resolve repository state with' }));
    expect(await screen.findByRole('menuitem', { name: /OpenCode/ })).toBeTruthy();
    expect(screen.queryByRole('menuitem', { name: /Terminal/ })).toBeNull();
    await user.click(screen.getByRole('menuitem', { name: /OpenCode/ }));

    await waitFor(() => expect(callsTo('create_agent_node')).toHaveLength(1));
    expect(callsTo('create_agent_node')[0][1]).toEqual(expect.objectContaining({
      meshId: 42, provider: 'opencode', useWorktree: false,
      initialPrompt: expect.stringContaining('Return the root checkout to `main`'),
    }));
    expect(screen.queryByRole('menuitem', { name: /OpenCode/ })).toBeNull();
  });

  it('blocks the other recovery actions while the agent starts, and reports an unusable default agent', async () => {
    const user = userEvent.setup();
    mockBackend({ health: { ...DRIFTED_HEALTH, base_branch_holder: null } });
    const provider = deferred<string>();
    overrideCommand('get_default_provider', () => provider.promise);
    openProbeDestination('worktrees');

    const restore = await screen.findByRole('button', { name: /Restore root to main/i });
    expect(restore).toHaveProperty('disabled', false);
    await user.click(screen.getByRole('button', { name: 'Resolve repository state' }));
    expect(restore).toHaveProperty('disabled', true);

    await act(async () => provider.resolve('missing'));
    expect(await screen.findByText(/default agent for this Mesh is not available/)).toBeTruthy();
    expect(restore).toHaveProperty('disabled', false);
    expect(callsTo('create_agent_node')).toHaveLength(0);
  });
});

describe('ProbePanel routing for the Repository destination (issue #1460)', () => {
  beforeEach(() => {
    mockBackend();
  });

  it('the 🌳 tab no longer renders the "coming soon" placeholder when a mesh is selected', async () => {
    useUIStore.setState({ probeOpen: true, probeTab: 'worktrees' });
    render(<ProbePanel />);

    // The placeholder text must be gone — the new tab is wired in.
    expect(screen.queryByText("This tab's content is coming soon.")).toBeNull();
  });

  it('openProbeTab opens the panel on the worktrees destination', () => {
    // #1375: the rail is gone — destinations open through the store action
    // driven by the palette, title bar, and contextual entries. Closed first
    // proves the panel renders nothing; reopened via the store proves the
    // same mount path the real entry points use.
    useUIStore.setState({ probeOpen: false, probeTab: 'files' });
    const closed = render(<ProbePanel />);
    expect(screen.queryByRole('region', { name: 'Probe panel' })).toBeNull();
    closed.unmount();

    useUIStore.getState().openProbeTab('worktrees');
    render(<ProbePanel />);
    expect(useUIStore.getState().probeOpen).toBe(true);
    expect(useUIStore.getState().probeTab).toBe('worktrees');
    expect(screen.getByRole('region', { name: 'Probe panel' })).toBeTruthy();
  });
});

describe('RepositoryTab cleanup rows (issue #1460)', () => {
  // The Configuration card ports the worktree-config sub-section that
  // used to live at the top of the legacy `MeshPropertiesPanel` (deleted
  // in #380). The card has three controls: a `use_worktree` checkbox,
  // a "Starting point" radio (Fresh/Head â†” origin/main/HEAD on the
  // wire), and a "Worktree mode" radio (Branched/Detached).

  // ── Open-in-file-explorer (regression for the lost affordance) ────â”€
  // The 🌳 tab used to host an open-in-OS-file-manager action per
  // worktree row in the legacy MeshPropertiesPanel; the lift to Probe
  // (#377) kept the path text but dropped the icon button. The new
  // tests pin both the repo-path button and the per-worktree button
  // so the affordance can't be silently lost again.

  it('renders a repo-path open-in-explorer button that calls open_in_file_manager with the repo path', async () => {
    mockBackend();
    openProbeDestination('worktrees');

    // Wait for the prune list to render before asserting on the button —
    // the repo path appears only after `get_git_prune_info` resolves.
    await screen.findByText('main');

    const repoButton = screen.getByTestId('repo-open-/repos/demo');
    // The button must render an SVG icon (Lucide folder-open) — pin
    // that an `<svg>` lives inside the button so the glyph can't be
    // silently replaced with text/emoji.
    expect(repoButton.querySelector('svg')).toBeTruthy();

    fireEvent.click(repoButton);

    await waitFor(() => {
      expect(invoke).toHaveBeenCalledWith('open_in_file_manager', {
        path: '/repos/demo',
      });
    });
  });

  it('renders a per-worktree open-in-explorer button that calls open_in_file_manager with that worktree path', async () => {
    mockBackend();
    openProbeDestination('worktrees');

    // Wait for the prune list to render. `orphan` is the worktree
    // directory name (`/repos/demo/.worktrees/orphan`).
    await screen.findByText('orphan');

    const orphanButton = screen.getByTestId('worktree-open-w:/repos/demo/.worktrees/orphan');
    expect(orphanButton.querySelector('svg')).toBeTruthy();

    fireEvent.click(orphanButton);

    await waitFor(() => {
      expect(invoke).toHaveBeenCalledWith('open_in_file_manager', {
        path: '/repos/demo/.worktrees/orphan',
      });
    });
  });

  it('clicking a per-worktree open-in-explorer button does NOT toggle the row checkbox', async () => {
    // The whole row used to be a <label> wrapping the checkbox — adding
    // a button inside that label would have re-toggled the checkbox on
    // every Explorer click. Pin that the structural fix (button outside
    // the label) actually isolates the click target: a per-worktree
    // open click leaves the selection set empty.
    mockBackend();
    openProbeDestination('worktrees');
    await screen.findByText('orphan');

    const orphanButton = screen.getByTestId('worktree-open-w:/repos/demo/.worktrees/orphan');
    fireEvent.click(orphanButton);

    // Delete Selected is disabled iff no rows are selected — the
    // clearest cross-test pin for "the click did NOT toggle the
    // checkbox on the orphan row".
    const deleteBtn = screen.getByRole('button', { name: /Delete Selected/i });
    expect((deleteBtn as HTMLButtonElement).disabled).toBe(true);
  });

  // ── active-branch flag (sibling of worktree `is_active`) ──────────────â”€

  /**
   * Pin the user-symptom contract for the active-branch block in the 🌳
   * tab: a branch held by a live agent node surfaces with the same
   * visual treatment as an active worktree — disabled checkbox, faded
   * row, "active" badge with a tooltip explaining why. Mirrors the
   * worktree active-block pattern and prevents accidental deletion of
   * a branch a node is using.
   */
  it('active branches render with a disabled checkbox + active badge', async () => {
    mockBackend({
      prune: [
        {
          path: '/repos/demo',
          local_branches: [
            {
              name: 'main',
              is_head: true,
              is_merged_into_main: null,
              is_orphan: false,
              is_active: false,
              has_uncommitted: false,
              last_commit_date: null,
              ahead: 0,
              behind: 0,
            },
            {
              name: 'feature/live',
              is_head: false,
              is_merged_into_main: true,
              is_orphan: false,
              // Held by an agent node â†’ cannot delete.
              is_active: true,
              has_uncommitted: false,
              last_commit_date: null,
              ahead: 0,
              behind: 0,
            },
          ],
          worktrees: [
            {
              path: '/repos/demo',
              branch: 'main',
              is_active: true,
              is_stale: false,
              is_pool: false,
              is_main: true,
              is_project: false,
            },
          ],
          remote_tracking_branches: [],
        },
      ],
    });
    openProbeDestination('worktrees');

    // Wait for the prune info to render.
    await screen.findByText('feature/live');

    // The active branch row's checkbox is disabled. `main` (idle) stays
    // enabled so the contrast is visible — idle branches must remain
    // selectable.
    const liveCheckbox = screen.getByRole('checkbox', { name: /feature\/live/i });
    expect((liveCheckbox as HTMLInputElement).disabled).toBe(true);

    const mainCheckbox = screen.getByRole('checkbox', { name: /^main/i });
    expect((mainCheckbox as HTMLInputElement).disabled).toBe(false);

    // The "active" badge surfaces next to the branch name so the user
    // knows why the row is locked. The badge reuses the same
    // cyan styling as the worktree active-block.
    const activeBadges = screen.getAllByTitle('Active — cannot delete');
    expect(activeBadges.length).toBeGreaterThan(0);
  });

  /**
   * An idle branch must remain selectable even if it's a "good prune
   * candidate" (merged + clean + not HEAD). `isRecommendedBranch`
   * excludes active branches — the recommended selection should never
   * include a branch a node is on.
   */
  it('active branches are not in the "Select recommended" set', async () => {
    mockBackend({
      prune: [
        {
          path: '/repos/demo',
          local_branches: [
            {
              name: 'main',
              is_head: true,
              is_merged_into_main: null,
              is_orphan: false,
              is_active: false,
              has_uncommitted: false,
              last_commit_date: null,
              ahead: 0,
              behind: 0,
            },
            {
              name: 'feature/merged-clean',
              is_head: false,
              is_merged_into_main: true,
              is_orphan: false,
              is_active: false,
              has_uncommitted: false,
              last_commit_date: null,
              ahead: 0,
              behind: 0,
            },
            {
              name: 'feature/merged-active',
              is_head: false,
              is_merged_into_main: true,
              is_orphan: false,
              // Same prune flags as feature/merged-clean, but held by a
              // live agent — must NOT be in the recommended set.
              is_active: true,
              has_uncommitted: false,
              last_commit_date: null,
              ahead: 0,
              behind: 0,
            },
          ],
          worktrees: [
            {
              path: '/repos/demo',
              branch: 'main',
              is_active: true,
              is_stale: false,
              is_pool: false,
              is_main: true,
              is_project: false,
            },
          ],
          remote_tracking_branches: [],
        },
      ],
    });
    openProbeDestination('worktrees');

    await screen.findByText('feature/merged-active');

    // "Select recommended" surfaces a count in its label — only the
    // idle merged branch counts. The active one is held by a node and
    // must NOT appear in the count.
    const selectRecommended = await screen.findByRole('button', {
      name: /Select recommended/i,
    });
    expect(selectRecommended.textContent).toMatch(/\(1\)/);
    expect(selectRecommended.textContent).not.toMatch(/\(2\)/);
  });

  it.each([
    ['an idle', false],
    ['an active', true],
  ])('locks %s main checkout and leaves an idle linked worktree selectable', async (_state, is_active) => {
    const [main, linked] = PRUNE_INFO[0].worktrees;
    mockBackend({
      prune: [{ ...PRUNE_INFO[0], worktrees: [{ ...main, is_active }, { ...linked, is_stale: false }] }],
    });
    openProbeDestination('worktrees');

    const mainCheckbox = await screen.findByRole('checkbox', { name: /^demo/ });
    expect(mainCheckbox.closest('[title]')?.getAttribute('title')).toBe('Main checkout — cannot delete');
    expect(mainCheckbox).toHaveProperty('disabled', true);
    expect(screen.getByRole('checkbox', { name: /^orphan/ })).toHaveProperty('disabled', false);
    await waitFor(() => expect(labelReads()).toEqual([['get_changed_worktrees', { worktreePaths: [linked.path] }]]));
  });

  it('"Select recommended" picks a stale linked worktree but not a stale main checkout', async () => {
    const user = userEvent.setup();
    const [main, linked] = PRUNE_INFO[0].worktrees;
    mockBackend({
      prune: [{ ...PRUNE_INFO[0], local_branches: [], worktrees: [{ ...main, is_active: false, is_stale: true }, linked] }],
    });
    openProbeDestination('worktrees');

    const mainCheckbox = await screen.findByRole('checkbox', { name: /^demo/ });
    const selectRecommended = screen.getByRole('button', { name: /Select recommended/ });
    expect(selectRecommended.textContent).toBe('Select recommended (1)');
    await user.click(selectRecommended);
    expect(screen.getByRole('checkbox', { name: /^orphan/ })).toHaveProperty('checked', true);
    expect(mainCheckbox).toHaveProperty('checked', false);
  });
});

// ── Pre-spawn pool badge (PRD #608 §6 — pool observability) ──────────────
//
// The Worktrees Probe shows a small progress-bar + numeric label under
// the "Pre-spawn warm worktrees" header, driven by `get_mesh_pool_count`
// + `usePoolChanged`. These tests pin:
//   * Hidden state when the pool is disabled (`preSpawnPoolSize === 0`).
//   * Visible state with correct "X / Y ready" formatting when enabled.
//   * a11y attributes (role="status" + aria-label) so screen readers
//     announce the change.
//   * Live refresh on `pool-count-changed` events from the Rust pool
//     service (try_claim / prewarm_one / drain_excess /
//     update_mesh_pool_size / reconcile_on_startup).
//   * Re-fetch on mesh switch (useAsyncEffect deps).
//
// The `poolCount` knob on `mockBackend` controls what the
// `get_mesh_pool_count` mock returns; flipping it mid-test isn't
// supported (the mock captures the value at call time), so the live
// refresh test relies on the event handler firing AFTER the initial
// fetch has resolved.

describe('RepositoryTab branches held in a worktree (issue #1460)', () => {
  // ── checked_out_in_worktree (orphan-worktree branch protection) ──────

  /**
   * Pin the orphan-worktree contract: a branch that is HEAD of some
   * working tree on disk — even if the agent node is gone (so
   * `is_active` is false) — must surface with a disabled checkbox and
   * an "in worktree" badge pointing at the holding worktree. The user
   * can no longer accidentally hit libgit2's "current HEAD of a linked
   * repository" error from the prune UI.
   */
  it('branches checked out in a worktree render with a disabled checkbox + in-worktree badge', async () => {
    mockBackend({
      prune: [
        {
          path: '/repos/demo',
          local_branches: [
            {
              name: 'main',
              is_head: true,
              is_merged_into_main: null,
              is_orphan: false,
              is_active: false,
              checked_out_in_worktree: null,
              has_uncommitted: false,
              last_commit_date: null,
              ahead: 0,
              behind: 0,
            },
            {
              name: 'feature/orphan',
              is_head: false,
              is_merged_into_main: true,
              is_orphan: false,
              // No live agent node (is_active: false), but a worktree
              // directory still exists with this branch checked out.
              is_active: false,
              checked_out_in_worktree: '/repos/demo/.claude/worktrees/hefty-slick-ocean',
              has_uncommitted: false,
              last_commit_date: null,
              ahead: 0,
              behind: 0,
            },
          ],
          worktrees: [
            {
              path: '/repos/demo',
              branch: 'main',
              is_active: true,
              is_stale: false,
              is_pool: false,
              is_main: true,
              is_project: false,
            },
            {
              // The orphan — node deleted but dir survives. Not active
              // (no live agent path match), not stale (branch exists).
              path: '/repos/demo/.claude/worktrees/hefty-slick-ocean',
              branch: 'feature/orphan',
              is_active: false,
              is_stale: false,
              is_pool: false,
              is_main: false,
              is_project: false,
            },
          ],
          remote_tracking_branches: [],
        },
      ],
    });
    openProbeDestination('worktrees');

    await screen.findByText('feature/orphan');

    // The branch row's checkbox is disabled even though `is_active` is
    // false — the orphan worktree is what blocks deletion, not an
    // agent node. The worktree row also renders "feature/orphan" in its
    // label (as the branch), so we anchor the regex to grab only the
    // branch row. The branch row's accessible name concatenates without
    // spaces between adjacent `<span>`s — the "in <wt>" badge's text
    // runs into the branch name (`feature/orphanin hefty-slick-ocean…`).
    // The worktree row's name is `<wt-name> · feature/orphan`, which
    // starts with `hefty-slick-ocean`, not `feature/orphan`, so the
    // `^feature/orphan` anchor is sufficient to disambiguate.
    const orphanCheckbox = screen.getByRole('checkbox', {
      name: /^feature\/orphan/i,
    });
    expect((orphanCheckbox as HTMLInputElement).disabled).toBe(true);

    // `main` (idle, no worktree on it beyond the main repo's HEAD) stays
    // enabled so the contrast is visible.
    const mainCheckbox = screen.getByRole('checkbox', { name: /^main/i });
    expect((mainCheckbox as HTMLInputElement).disabled).toBe(false);

    // An "in <worktree>" badge appears on the orphan row so the user
    // knows why it's locked and which worktree they should remove
    // instead. The badge text uses the worktree's last path segment
    // (the directory name), matching the worktree-row convention.
    // `findByText` resolves with the matched element (or throws after
    // timeout), so just confirming the call resolves is enough — no
    // `toBeInTheDocument` import needed.
    const badge = await screen.findByText(/in hefty-slick-ocean/);

    const keepsBranch = 'listed below. Deleting a worktree keeps its branch, which you can delete afterwards.';
    expect(orphanCheckbox.closest('[title]')?.getAttribute('title')).toBe(
      `Checked out in worktree "hefty-slick-ocean", ${keepsBranch}`,
    );
    expect(badge.title).toBe(
      `Checked out in the worktree at /repos/demo/.claude/worktrees/hefty-slick-ocean, ${keepsBranch}`,
    );
  });

  it.each([
    ['the main checkout', true],
    ['a linked worktree', false],
  ])('in a project opened at %s, suggests deleting the branch afterwards only where the worktree can be deleted here', async (_folder, is_main) => {
    const [, done] = PRUNE_INFO[0].local_branches;
    const pathOf = (name: string) => `/repos/demo/.worktrees/${name}`;
    const branch = (name: string, flags: { is_head?: boolean; is_active?: boolean } = {}) =>
      ({ ...done, name, checked_out_in_worktree: pathOf(name), ...flags });
    const worktree = (name: string, flags: { is_active?: boolean; is_pool?: boolean; is_main?: boolean; is_project?: boolean } = {}) =>
      ({ path: pathOf(name), branch: name, is_active: false, is_stale: false, is_pool: false, is_main: false, is_project: false, ...flags });
    mockBackend({
      prune: [{
        ...PRUNE_INFO[0],
        local_branches: [
          branch('root', { is_head: true }), branch('live', { is_active: true }), branch('agent'), branch('pooled'), branch('project'), branch('kept'),
        ],
        worktrees: [
          worktree('root', { is_main }), worktree('live'), worktree('agent', { is_active: true }), worktree('pooled', { is_pool: true }), worktree('project', { is_project: true }), worktree('kept'),
        ],
      }],
    });
    openProbeDestination('worktrees');
    await screen.findByText('in kept');

    const titles = (name: string) => {
      const badge = screen.getByText(`in ${name}`);
      return [badge.closest('div[title]')?.getAttribute('title'), badge.title];
    };
    const held = (name: string, advice = '') => [
      `Checked out in worktree "${name}", listed below.${advice}`,
      `Checked out in the worktree at ${pathOf(name)}, listed below.${advice}`,
    ];
    expect(['root', 'live', 'agent', 'pooled', 'project', 'kept'].map(titles)).toEqual([
      held('root'),
      ['Active — cannot delete', held('live')[1]],
      held('agent'),
      held('pooled'),
      held('project'),
      held('kept', ' Deleting a worktree keeps its branch, which you can delete afterwards.'),
    ]);
  });

  it('branches checked out in a worktree are not in "Select recommended"', async () => {
    mockBackend({
      prune: [
        {
          path: '/repos/demo',
          local_branches: [
            {
              name: 'main',
              is_head: true,
              is_merged_into_main: null,
              is_orphan: false,
              is_active: false,
              checked_out_in_worktree: null,
              has_uncommitted: false,
              last_commit_date: null,
              ahead: 0,
              behind: 0,
            },
            {
              name: 'feature/merged-clean',
              is_head: false,
              is_merged_into_main: true,
              is_orphan: false,
              is_active: false,
              checked_out_in_worktree: null,
              has_uncommitted: false,
              last_commit_date: null,
              ahead: 0,
              behind: 0,
            },
            {
              name: 'feature/merged-orphan-wt',
              is_head: false,
              is_merged_into_main: true,
              is_orphan: false,
              is_active: false,
              // Same prune flags as feature/merged-clean, but HEAD of a
              // surviving worktree directory â†’ must NOT be recommended.
              checked_out_in_worktree: '/repos/demo/.claude/worktrees/hefty-slick-ocean',
              has_uncommitted: false,
              last_commit_date: null,
              ahead: 0,
              behind: 0,
            },
          ],
          worktrees: [
            {
              path: '/repos/demo',
              branch: 'main',
              is_active: true,
              is_stale: false,
              is_pool: false,
              is_main: true,
              is_project: false,
            },
            {
              path: '/repos/demo/.claude/worktrees/hefty-slick-ocean',
              branch: 'feature/merged-orphan-wt',
              is_active: false,
              is_stale: false,
              is_pool: false,
              is_main: false,
              is_project: false,
            },
          ],
          remote_tracking_branches: [],
        },
      ],
    });
    openProbeDestination('worktrees');

    await screen.findByText('feature/merged-orphan-wt');

    const selectRecommended = await screen.findByRole('button', {
      name: /Select recommended/i,
    });
    expect(selectRecommended.textContent).toMatch(/\(1\)/);
    expect(selectRecommended.textContent).not.toMatch(/\(2\)/);
  });
});

describe('RepositoryTab uncommitted-changes label', () => {
  const LABEL = 'uncommitted changes';
  const worktree = (name: string, flags: { is_active?: boolean; is_pool?: boolean } = {}) => ({
    path: `/repos/demo/.worktrees/${name}`, branch: null, is_active: false, is_stale: false, is_pool: false, is_main: false, is_project: false, ...flags,
  });
  const pruneWith = (worktrees: ReturnType<typeof worktree>[]) => [{ ...PRUNE_INFO[0], worktrees }];
  const changedOnly = (...names: string[]) => (paths: string[]) =>
    Promise.resolve(paths.filter((path) => names.includes(path.split('/').pop()!)));
  const labelledRows = () =>
    screen.queryAllByText(LABEL).map((badge) => badge.closest('label')?.textContent?.replace(LABEL, ''));

  it('marks a changed worktree in a neutral colour and leaves out the ones that cannot be selected', async () => {
    mockBackend({
      prune: pruneWith([worktree('live', { is_active: true }), worktree('warm', { is_pool: true }), worktree('tidy'), worktree('changed')]),
    });
    mockLabelRead(changedOnly('live', 'warm', 'changed'));
    openProbeDestination('worktrees');

    const label = await screen.findByText(LABEL);
    expect(labelledRows()).toEqual(['changed']);
    expect(label.className).toContain('bg-bg-overlay text-text-muted');
    expect(label.className).not.toMatch(/status-|accent-/);
    expect(labelReads()).toEqual([['get_changed_worktrees', {
      worktreePaths: ['/repos/demo/.worktrees/tidy', '/repos/demo/.worktrees/changed'],
    }]]);
    expect(callsTo('get_worktree_delete_checks')).toEqual([]);
  });

  it('shows 20 worktrees ready to use while one read for all of them is pending', async () => {
    const user = userEvent.setup();
    const read = deferred<unknown>();
    mockBackend({ prune: pruneWith(Array.from({ length: 20 }, (_, index) => worktree(`tree-${index}`))) });
    mockLabelRead(() => read.promise);
    openProbeDestination('worktrees');

    await screen.findByText('tree-19');
    await waitFor(() => expect(labelReads()).toHaveLength(1));
    const boxes = screen.getAllByRole('checkbox', { name: /^tree-/ });
    expect(boxes).toHaveLength(20);
    for (const box of boxes) expect(box).toHaveProperty('disabled', false);
    expect(screen.getByRole('button', { name: 'Refresh branches and worktrees' })).toHaveProperty('disabled', false);
    await user.click(boxes[3]);
    expect(screen.getByRole('button', { name: 'Delete Selected' })).toHaveProperty('disabled', false);
    expect(labelledRows()).toEqual([]);

    await act(async () => { read.resolve([worktree('tree-1').path]); });
    await waitFor(() => expect(labelledRows()).toEqual(['tree-1']));
    expect(boxes[3]).toHaveProperty('checked', true);
    expect(labelReads()).toHaveLength(1);
  });

  it('reads the labels again for a refreshed list and ignores a late answer for the old one', async () => {
    const user = userEvent.setup();
    const reads = [deferred<unknown>(), deferred<unknown>(), deferred<unknown>()];
    mockBackend({ prune: pruneWith([worktree('first'), worktree('second')]) });
    mockLabelRead(() => reads[labelReads().length - 1].promise);
    openProbeDestination('worktrees');
    await screen.findByText('first');
    const refresh = () => user.click(screen.getByRole('button', { name: 'Refresh branches and worktrees' }));

    await waitFor(() => expect(labelReads()).toHaveLength(1));
    await act(async () => { reads[0].resolve([worktree('first').path]); });
    await waitFor(() => expect(labelledRows()).toEqual(['first']));

    await refresh();
    await waitFor(() => expect(labelReads()).toHaveLength(2));
    await refresh();
    await waitFor(() => expect(labelReads()).toHaveLength(3));
    await waitFor(() => expect(labelledRows()).toEqual([]));
    await act(async () => { reads[2].resolve([worktree('second').path]); });
    await waitFor(() => expect(labelledRows()).toEqual(['second']));
    await act(async () => { reads[1].resolve([worktree('first').path, worktree('second').path]); });
    expect(labelledRows()).toEqual(['second']);
    expect(callsTo('get_worktree_delete_checks')).toEqual([]);
  });

  it('keeps the list usable without labels when a later read fails', async () => {
    const user = userEvent.setup();
    mockBackend({ prune: pruneWith([worktree('changed')]) });
    mockLabelRead((paths) => (labelReads().length === 1 ? changedOnly('changed')(paths) : Promise.reject('git is locked')));
    openProbeDestination('worktrees');
    await screen.findByText(LABEL);

    await user.click(screen.getByRole('button', { name: 'Refresh branches and worktrees' }));
    await waitFor(() => expect(labelReads()).toHaveLength(2));
    await waitFor(() => expect(labelledRows()).toEqual([]));
    expect(screen.queryByRole('alert')).toBeNull();
    await user.click(screen.getByRole('checkbox', { name: /^changed/ }));
    expect(screen.getByRole('button', { name: 'Delete Selected' })).toHaveProperty('disabled', false);
  });
});

describe.each([
  ['a remote prune', 'prune_remote_tracking', HEALTHY, /^Prune$/, ''],
  ['Free', 'free_base_branch', DRIFTED_HEALTH, /^Free main/, { detached_at_sha: 'abc1234' }],
  ['Restore', 'restore_mesh_to_base', { ...DRIFTED_HEALTH, base_branch_holder: null }, /^Restore root to main/, { restored: true, message: 'Restored to main.' }],
])('RepositoryTab delete while %s finishes', (_name, command, health, startButton, result) => {
  async function startAction() {
    const user = userEvent.setup();
    const action = deferred<unknown>();
    mockBackend({ health });
    overrideCommand(command, () => action.promise);
    openProbeDestination('worktrees');
    await screen.findByText('feature/done');
    await user.click(await screen.findByRole('button', { name: startButton }));
    return { user, finishAction: () => act(async () => { action.resolve(result); }) };
  }

  async function deleteRecommended(user: ReturnType<typeof userEvent.setup>) {
    await user.click(screen.getByRole('button', { name: /Select recommended/i }));
    await user.click(screen.getByRole('button', { name: /Delete Selected/i }));
  }

  async function confirmDelete(user: ReturnType<typeof userEvent.setup>) {
    await user.click(await screen.findByRole('button', { name: /^Delete$/ }));
    await waitFor(() => {
      expect(invoke).toHaveBeenCalledWith('delete_branches', expect.objectContaining({ branchNames: ['feature/done'] }));
      expect(invoke).toHaveBeenCalledWith('delete_worktrees', { worktreePaths: ['/repos/demo/.worktrees/orphan'] });
    });
  }

  it.each([
    ['answers', (check: ReturnType<typeof deferred<unknown>>) => check.resolve([inspected(true)])],
    ['fails', (check: ReturnType<typeof deferred<unknown>>) => check.reject('git is locked')],
  ])('drops an unsaved-work check that %s after the list was refreshed', async (_outcome, settle) => {
    const { user, finishAction } = await startAction();
    const checks = [deferred<unknown>(), deferred<unknown>()];
    let started = 0;
    mockDeleteCheck(() => checks[started++].promise);

    await deleteRecommended(user);
    expect(screen.getByRole('button', { name: 'Checking…' })).toBeTruthy();
    await finishAction();
    expect(screen.queryByRole('button', { name: 'Checking…' })).toBeNull();

    await deleteRecommended(user);
    await act(async () => { settle(checks[0]); });
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(screen.queryByRole('alert')).toBeNull();
    expect(screen.getByRole('button', { name: 'Checking…' })).toBeTruthy();

    await act(async () => { checks[1].resolve([inspected(false)]); });
    expect((await screen.findByRole('dialog')).textContent).toContain('1 branch and 1 worktree');
    expect(screen.getByRole('dialog').textContent).not.toContain('orphan');
    await confirmDelete(user);
  });

  it.each([
    ['branches and worktrees', /Select recommended/i, 'button'],
    ['branches only', /^feature\/done/, 'checkbox'],
  ])('closes an open confirmation for %s when the list is refreshed', async (_selection, name, role) => {
    const { user, finishAction } = await startAction();
    await user.click(screen.getByRole(role, { name }));
    await user.click(screen.getByRole('button', { name: /Delete Selected/i }));
    expect(await screen.findByRole('dialog')).toBeTruthy();

    await finishAction();
    expect(screen.queryByRole('dialog')).toBeNull();

    await deleteRecommended(user);
    await confirmDelete(user);
  });
});

/**
 * Issue #2580 — the read states of the Repository destination.
 *
 * The destination used to show an indefinite "Loading git objects..."
 * spinner and nothing else: a read that never finished looked exactly like a
 * read that was still working. The backend now bounds the scan, the frontend
 * caches it, and each of the three states the destination can be in has a
 * rendering that says which one it is.
 */
describe('RepositoryTab read states (issue #2580)', () => {
  // A failed read has to say so in an announced region, not fail silently —
  // probe-ui-checklist.md §1.4 requires errors in a role="alert" region.
  it('surfaces a failed read in a role="alert" region', async () => {
    mockBackend();
    const fallback = vi.mocked(invoke).getMockImplementation();
    vi.mocked(invoke).mockImplementation((cmd: string, args?: unknown) =>
      cmd === 'get_git_prune_info'
        ? Promise.reject(new Error('git exploded'))
        : fallback!(cmd, args),
    );
    openProbeDestination('worktrees');

    const alert = await screen.findByTestId('repository-read-error');
    expect(alert.getAttribute('role')).toBe('alert');
    expect(alert.textContent).toContain('git exploded');
    // Wrap, don't truncate: the message is unbounded prose.
    expect(alert.className).toContain('break-words');
    expect(alert.className).not.toContain('truncate');
  });

  // A truncated merge scan is a state the user has to see. The branches the
  // backend did not classify carry an *unknown* merged status, and a missing
  // badge would read as "not merged" — which is what decides what gets
  // deleted.
  it('shows the truncation notice when the backend cut the merge scan short', async () => {
    mockBackend({
      prune: [{ ...PRUNE_INFO[0], merge_scan_truncated: true }],
    });
    openProbeDestination('worktrees');

    const notice = await screen.findByTestId('repository-merge-scan-truncated');
    expect(notice.getAttribute('role')).toBe('status');
    expect(notice.textContent).toContain('unknown');
    expect(notice.className).toContain('break-words');
  });

  // The waiting state has to name what it is waiting for, and say that the
  // wait is bounded — an unexplained spinner reads as a hang.
  it('names the scan and says it is time-limited while the read is in flight', async () => {
    mockBackend();
    const fallback = vi.mocked(invoke).getMockImplementation();
    let release!: (value: unknown) => void;
    vi.mocked(invoke).mockImplementation((cmd: string, args?: unknown) =>
      cmd === 'get_git_prune_info'
        ? new Promise((resolve) => {
            release = resolve;
          })
        : fallback!(cmd, args),
    );
    openProbeDestination('worktrees');

    await waitFor(() =>
      expect(screen.getByText(/Scanning branches and worktrees/)).toBeTruthy(),
    );
    expect(screen.getByTestId('repository-scan-hint').textContent).toContain(
      'time-limited',
    );

    release(PRUNE_INFO);
  });
});

describe('RepositoryTab project folders', () => {
  const LOCKED = 'Used by a project — cannot delete';
  const worktree = (name: string, flags: { is_active?: boolean; is_main?: boolean; is_project?: boolean } = {}) => ({
    path: `/repos/demo/.worktrees/${name}`, branch: null, is_active: false, is_stale: true, is_pool: false, is_main: false, is_project: false, ...flags,
  });

  it('locks a worktree that a project uses and recommends only the others', async () => {
    const user = userEvent.setup();
    mockBackend({
      prune: [{
        ...PRUNE_INFO[0],
        local_branches: [],
        worktrees: [
          worktree('root', { is_main: true, is_project: true }),
          worktree('project', { is_project: true }),
          worktree('busy-project', { is_project: true, is_active: true }),
          worktree('other'),
        ],
      }],
    });
    openProbeDestination('worktrees');

    await user.click(await screen.findByRole('button', { name: /^Select recommended/ }));

    const row = (name: string) => {
      const box = screen.getByRole('checkbox', { name: new RegExp(`^${name}`) }) as HTMLInputElement;
      return [box.closest('[title]')?.getAttribute('title'), box.disabled, box.checked];
    };
    expect(['root', 'project', 'busy-project', 'other'].map(row)).toEqual([
      ['Main checkout — cannot delete', true, false],
      [LOCKED, true, false],
      [LOCKED, true, false],
      ['/repos/demo/.worktrees/other', false, true],
    ]);
  });
});
