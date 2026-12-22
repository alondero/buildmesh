import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, fireEvent, waitFor, cleanup, act, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { invoke } from '@tauri-apps/api/core';
import { emit } from '@tauri-apps/api/event';
import type { ComponentProps } from 'react';
import {
  DndContext,
  KeyboardSensor,
  PointerSensor,
  useSensor,
  useSensors,
  type DragEndEvent,
} from '@dnd-kit/core';
import {
  SortableContext,
  sortableKeyboardCoordinates,
  verticalListSortingStrategy,
} from '@dnd-kit/sortable';
import { MeshItem } from '../../src/components/Sidebar/MeshItem';
import { needsAttention } from '../../src/lib/notifications';
import { reportMeshSync, useMeshSyncCompletion } from '../../src/lib/meshSyncFeedback';
import { useToastStore } from '../../src/stores/toastStore';
import { useAgentNodeStore } from '../../src/stores/agentNodeStore';
import { useMeshStore } from '../../src/stores/meshStore';
import { useUIStore } from '../../src/stores/uiStore';
import { useRelayStore } from '../../src/stores/relayStore';
import type { SpawnOption } from '../../src/lib/groups';
import type { NodeActivityCluster } from '../../src/lib/nodeActivities';
import type { AgentNode } from '../../src/types/generated/AgentNode';
import type { Mesh } from '../../src/types/generated/Mesh';

// `@tauri-apps/plugin-opener`'s `openUrl` shells out to the OS. Mock it
// at file scope so the new "View on GitHub" click test (and any
// future tests that need to assert the click route) can spy on the
// call. `vi.hoisted` so the mock factory can capture the spy ref
// before the `vi.mock` call hoists the module replacement — same
// pattern as git-issues-tab.test.tsx:33-38.
const { openUrlMock } = vi.hoisted(() => ({
  openUrlMock: vi.fn<[], Promise<void>>().mockResolvedValue(undefined),
}));
vi.mock('@tauri-apps/plugin-opener', () => ({
  openUrl: openUrlMock,
}));

const { launchMeshRootActionMock } = vi.hoisted(() => ({
  launchMeshRootActionMock: vi.fn().mockResolvedValue(undefined),
}));
vi.mock('../../src/lib/meshCommands', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/lib/meshCommands')>();
  return { ...actual, launchMeshRootAction: launchMeshRootActionMock };
});

// Row-body execution counter for the #1748 memo tests below, mirroring
// the CountingNodeItem seam in sidebar-render-count.test.tsx: the mocked
// spawn form renders exactly once per MeshItem body execution, so a
// skipped memo re-render reads as a flat counter across a rerender with
// fresh-but-equal props. The wrapper renders the real form, so every
// other test in this file still sees the real spawn affordance.
const rowBodyRenders = vi.hoisted(() => ({ count: 0 }));

vi.mock('../../src/components/Sidebar/NodeCreationForm', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/components/Sidebar/NodeCreationForm')>();
  const RealForm = actual.NodeCreationForm;
  function CountingForm(props: ComponentProps<typeof RealForm>) {
    rowBodyRenders.count += 1;
    return <RealForm {...props} />;
  }
  return { ...actual, NodeCreationForm: CountingForm };
});

const MESH: Mesh = {
  id: 3,
  name: 'my-mesh',
  path: '/tmp/my-mesh',
  layout: 'single',
  position: 0,
  created_at: '2026-01-01',
  scratchpad: '',
  sandbox: false,
  custom_commands: [],
};

const PROVIDERS: SpawnOption[] = [
  { id: 'anthropic', label: 'Anthropic', color: 'bg-blue-500', icon: 'A', harness_id: 'anthropic', provider_id: null, is_proxied: false, group_key: 'anthropic' },
];

function makeNode(overrides: Partial<AgentNode> = {}): AgentNode {
  return {
    id: 10,
    mesh_id: 3,
    name: 'node-a',
    path: '/tmp/my-mesh',
    branch: 'main',
    env: 'wsl',
    provider: 'anthropic',
    status: 'running',
    use_worktree: false,
    created_at: '2026-01-01',
    ...overrides,
  };
}

/** A cluster of one — what `clusterActivityNodes` returns for an unpaired node,
 *  and the shape the sidebar renders as a bare row (no rail, no indent). */
function loneCluster(node: AgentNode): NodeActivityCluster {
  return { root: node, members: [node], paired: false, handGrouped: false };
}

type Props = React.ComponentProps<typeof MeshItem>;

// Stable across renders: a fresh items array would churn SortableContext
// and re-render the row underneath the memo boundary (issue #1748), which
// is not what the isolation test measures.
const SORTABLE_IDS = [MESH.id];

function headerEl(): HTMLElement {
  const header = screen.getByText('my-mesh').closest('div[data-mesh-card] > div');
  if (!header) throw new Error('mesh header div not found');
  return header as HTMLElement;
}

/**
 * The mesh title — the row's select control since issue #2464. It is a
 * real `<button>`, so it takes focus in the Tab order and activates on
 * Enter and Space; it is also where the context menu returns focus.
 */
function meshTitleEl(): HTMLElement {
  const title = document.getElementById(`mesh-item-name-${MESH.id}`);
  if (!title) throw new Error('mesh title not found');
  return title as HTMLElement;
}

function colourPill(name = 'my-mesh') {
  return screen.getByRole('button', {
    name: `Change mesh colour for ${name} — Enter to open, Space to pick up for reordering`,
  });
}

function headerLine(): HTMLElement {
  const line = meshTitleEl().closest('[data-mesh-header-line]');
  if (!line) throw new Error('mesh header line not found');
  return line as HTMLElement;
}

interface MockObserverRecord {
  callback: IntersectionObserverCallback;
  elements: Set<Element>;
  observer: IntersectionObserver;
}

function installIntersectionObserverMock() {
  const records: MockObserverRecord[] = [];
  class MockIntersectionObserver {
    readonly root = null;
    readonly rootMargin = '0px';
    readonly thresholds = [0];
    private readonly record: MockObserverRecord;

    constructor(callback: IntersectionObserverCallback) {
      this.record = {
        callback,
        elements: new Set<Element>(),
        observer: this as unknown as IntersectionObserver,
      };
      records.push(this.record);
    }

    observe(element: Element) {
      this.record.elements.add(element);
    }

    unobserve(element: Element) {
      this.record.elements.delete(element);
    }

    disconnect() {
      this.record.elements.clear();
    }

    takeRecords(): IntersectionObserverEntry[] {
      return [];
    }
  }
  vi.stubGlobal('IntersectionObserver', MockIntersectionObserver);
  return {
    trigger(element: Element, isIntersecting: boolean) {
      for (const record of records) {
        if (!record.elements.has(element)) continue;
        record.callback([
          { isIntersecting, target: element } as IntersectionObserverEntry,
        ], record.observer);
      }
    },
  };
}

function renderMeshItem(overrides: Partial<Props> = {}) {
  const props: Props = {
    mesh: MESH,
    isSelected: false,
    isDropdownOpen: false,
    isSpawning: false,
    providerList: PROVIDERS,
    onSelectMesh: vi.fn(),
    onNewNode: vi.fn(),
    onSelectProvider: vi.fn(),
    onOpenWorktreesProbe: vi.fn(),
    // Paired agents are clustered by Node Activity in `Sidebar` (via
    // `clusterActivityNodes`) and handed down as clusters, so a mesh with no
    // pairings passes an empty cluster list rather than a flat node list.
    nodeClusters: [],
    onActivateNode: vi.fn(),
    onDeleteNode: vi.fn(),
    getDefaultProvider: vi.fn().mockResolvedValue('anthropic'),
    ...overrides,
  };
  // `useSortable` needs the dnd-kit context Sidebar provides in production.
  const renderEl = (p: Props) => (
    <DndContext>
      <SortableContext items={SORTABLE_IDS}>
        <MeshItem {...p} />
      </SortableContext>
    </DndContext>
  );
  const result = render(renderEl(props));
  return {
    ...result,
    props,
    rerenderWith: (o: Partial<Props>) => result.rerender(renderEl({ ...props, ...o })),
  };
}

describe('MeshItem', () => {
  it('uses static-limit copy in collapsed node status tooltips', () => {
    const node = makeNode({ provider: 'dsh', signal_health: 'unavailable' });
    renderMeshItem({ nodeClusters: [loneCluster(node)] });
    const dot = document.querySelector('span[title^="node-a — "]');
    expect(dot?.getAttribute('title')).toContain('Live status is limited for this harness');
    expect(dot?.getAttribute('title')).not.toContain('Restarting the node');
  });

  beforeEach(() => {
    // Reset the file-scoped openUrl mock between tests so a per-test
    // `mockImplementationOnce` from a sibling doesn't leak into the
    // next "View on GitHub" click test (and silently mask an
    // assertion failure). Mirrors git-issues-tab.test.tsx:124-126.
    openUrlMock.mockReset();
    openUrlMock.mockResolvedValue(undefined);
    launchMeshRootActionMock.mockReset();
    launchMeshRootActionMock.mockResolvedValue(undefined);
    vi.mocked(invoke).mockReset();
    vi.mocked(invoke).mockImplementation((cmd: string) =>
      Promise.resolve(cmd === 'get_github_url_for_mesh' ? null : {}),
    );
    // The toast store is a module singleton and now receives a notification
    // for every sync, so it has to be reset between tests or one test's sync
    // failure is the next test's "Needs attention" item.
    useToastStore.setState({ toasts: [], notifications: [], worktreeRevision: 0, cleanupError: null, cleanupLoading: false });
    // Also the published-completion store: a test that leaves a completion
    // behind would make the next test's row clear a badge it never lit.
    useMeshSyncCompletion.setState({ completions: {} });
    // The row reads its own `openNodeId` bit off this store, so a test that
    // leaves an active agent behind would start the next test's row already
    // expanded.
    useAgentNodeStore.setState({ nodesById: {}, nodeIds: [], activeNodeId: null });
  });

  // RTL doesn't auto-unmount in this vitest setup, so the previous
  // render's DOM (with its own context menu + keydown listener) would
  // still be in the document — `getAllByRole('[role="menuitem"]')`
  // then returns 2× the items and ArrowDown's focus lands on the
  // wrong element. The PR-tab test file does the same. Mirrors
  // git-pull-requests-tab.test.tsx:181-183.
  afterEach(() => {
    vi.unstubAllGlobals();
    cleanup();
  });

  it('orders mesh-root actions after Open Folder and before Tools', () => {
    const mesh = {
      ...MESH,
      build_command: 'npm run build',
      root_build_command: 'cargo build',
      run_command: 'npm run dev',
      root_run_command: null,
      custom_commands: [
        { name: 'Pull latest', command: 'git pull' },
        { name: 'Test', command: 'npm test' },
      ],
    } as Mesh;
    renderMeshItem({ mesh });
    fireEvent.contextMenu(headerEl());

    const labels = screen.getAllByRole('menuitem').map((item) => item.textContent);
    expect(labels.slice(0, 8)).toEqual([
      'Open Folder in File Explorer',
      '›Open terminal at mesh root',
      '›Build',
      '›Run',
      '›Pull latest',
      '›Test',
      '⋯Manage commands…',
      'Tools▸',
    ]);
  });

  it('clears a Mesh\'s unread Channel count from its menu without opening the Channel', async () => {
    useRelayStore.setState({ channelUnread: { [MESH.id]: { unread: 59, readAt: 1 } } });
    renderMeshItem();
    fireEvent.contextMenu(headerEl());

    await userEvent.click(screen.getByRole('menuitem', { name: 'Mark Channel read (59 new)' }));

    expect(vi.mocked(invoke)).toHaveBeenCalledWith('relay_mark_read', expect.objectContaining({ meshId: MESH.id }));
    expect(screen.queryByRole('menu')).toBeNull();
    expect(useUIStore.getState().viewMode).not.toBe('chat');
  });

  it('offers no mark-read item when the Channel has nothing unread', () => {
    useRelayStore.setState({ channelUnread: {} });
    renderMeshItem();
    fireEvent.contextMenu(headerEl());
    expect(screen.queryByRole('menuitem', { name: /Mark Channel read/ })).toBeNull();
  });

  it('shows terminal and Manage commands even without configured commands', () => {
    renderMeshItem();
    fireEvent.contextMenu(headerEl());

    expect(screen.getByRole('menuitem', { name: /Open terminal at mesh root/ })).toBeTruthy();
    expect(screen.getByRole('menuitem', { name: /Manage commands…/ })).toBeTruthy();
    expect(screen.queryByRole('menuitem', { name: /^Build$/ })).toBeNull();
    expect(screen.queryByRole('menuitem', { name: /^Run$/ })).toBeNull();
  });

  it('opens Project Settings on its Commands section from Manage commands…', async () => {
    useUIStore.setState({ probeOpen: false, probeTab: 'files', pendingProjectSettingsView: null });
    renderMeshItem();
    fireEvent.contextMenu(headerEl());

    await userEvent.click(screen.getByRole('menuitem', { name: /Manage commands…/ }));

    expect(useMeshStore.getState().selectedMeshId).toBe(MESH.id);
    expect(useUIStore.getState()).toMatchObject({
      probeOpen: true,
      probeTab: 'properties',
      pendingProjectSettingsView: 'commands',
    });
  });

  it('launches the matching root action when a command row is clicked', async () => {
    const mesh = {
      ...MESH,
      root_build_command: 'cargo build',
      build_command: null,
      run_command: null,
      custom_commands: [],
    } as Mesh;
    renderMeshItem({ mesh });
    fireEvent.contextMenu(headerEl());

    await userEvent.click(screen.getByRole('menuitem', { name: 'Build' }));

    expect(launchMeshRootActionMock).toHaveBeenCalledWith(mesh, { kind: 'build' });
  });

  it('renders the mesh name with one colour pill that recolours and reorders', () => {
    renderMeshItem();
    expect(screen.getByText('my-mesh')).toBeTruthy();
    expect(colourPill().title).toBe('Drag or press Space to reorder my-mesh · click or press Enter to change mesh colour');
    expect(screen.queryByRole('button', { name: 'Reorder my-mesh' })).toBeNull();
  });

  it('defers mesh git lookups until the row intersects the viewport', async () => {
    const intersections = installIntersectionObserverMock();
    vi.mocked(invoke).mockImplementation((cmd: string, args?: { branchPaths?: string[]; meshIds?: number[] }) => {
      if (cmd === 'get_mesh_git_state_batch') {
        const status = { name: 'main', ahead: 0, behind: 2, short_sha: 'abc1234' };
        const health = {
          is_dirty: false,
          is_drifted: true,
          unpushed_ahead: 0,
          base_branch_holder: null,
          local_base_branch: 'main',
          current_branch: 'feature/x',
          current_short_sha: 'abc1234',
          authenticated: false,
        };
        return Promise.resolve({
          branch_statuses: (args?.branchPaths ?? []).map((path) => ({ path, status, error: null })),
          mesh_healths: (args?.meshIds ?? []).map((mesh_id) => ({ mesh_id, health, error: null })),
        });
      }
      if (cmd === 'get_github_url_for_mesh') return Promise.resolve('https://github.com/example/repo');
      return Promise.resolve({});
    });

    renderMeshItem();
    await act(async () => {
      await new Promise(resolve => setTimeout(resolve, 0));
    });

    const gitCalls = () => vi.mocked(invoke).mock.calls.filter(([cmd]) =>
      cmd === 'get_mesh_git_state_batch' || cmd === 'get_github_url_for_mesh');
    expect(gitCalls()).toEqual([]);

    const card = document.querySelector(`[data-mesh-card="${MESH.id}"]`);
    expect(card).not.toBeNull();
    await act(async () => {
      intersections.trigger(card as Element, true);
    });

    await screen.findByTitle('my-mesh — 2 commits behind upstream');
    await screen.findByLabelText('Mesh health issue for my-mesh');
    await waitFor(() => expect(gitCalls().map(([cmd]) => cmd).sort()).toEqual([
      'get_github_url_for_mesh',
      'get_mesh_git_state_batch',
    ]));
  });

  it('defers a sync completion received offscreen until the row becomes visible again', async () => {
    const intersections = installIntersectionObserverMock();
    let behind = 2;
    vi.mocked(invoke).mockImplementation((cmd: string) => {
      if (cmd === 'get_git_branch_status') {
        return Promise.resolve({ name: 'main', ahead: 0, behind, short_sha: 'abc1234' });
      }
      if (cmd === 'get_github_url_for_mesh') return Promise.resolve(null);
      return Promise.resolve({});
    });

    renderMeshItem();
    const card = document.querySelector(`[data-mesh-card="${MESH.id}"]`) as Element;
    await act(async () => {
      intersections.trigger(card, true);
    });
    await screen.findByTitle('my-mesh — 2 commits behind upstream');
    const branchReads = () => vi.mocked(invoke).mock.calls.filter(([cmd]) => cmd === 'get_git_branch_status').length;
    const readsBeforeSync = branchReads();

    await act(async () => {
      intersections.trigger(card, false);
    });
    await act(async () => {
      reportMeshSync({ name: MESH.name, path: MESH.path }, {
        fetched: true,
        pulled: true,
        new_commits: 2,
        message: 'Pulled 2 new commits',
        status: 'synced',
      });
      await new Promise(resolve => setTimeout(resolve, 0));
    });
    expect(branchReads()).toBe(readsBeforeSync);

    behind = 1;
    await act(async () => {
      intersections.trigger(card, true);
    });
    await waitFor(() => expect(branchReads()).toBeGreaterThan(readsBeforeSync));
    await screen.findByTitle('my-mesh — 1 commit behind upstream');
  });

  it('does not let an older deferred sync completion erase a newer offscreen warning', async () => {
    const intersections = installIntersectionObserverMock();
    renderMeshItem();
    const card = document.querySelector(`[data-mesh-card="${MESH.id}"]`) as Element;

    await act(async () => {
      reportMeshSync({ name: MESH.name, path: MESH.path }, {
        fetched: true,
        pulled: true,
        new_commits: 2,
        message: 'Pulled 2 new commits',
        status: 'synced',
      });
    });
    await act(async () => {
      await emit('mesh-sync-warning', {
        node_id: 10,
        mesh_path: MESH.path,
        outcome: 'fetch_failed',
        new_commits: null,
        pr_number: null,
        head_ref: null,
        expected_sha: null,
        actual_sha: null,
        fallback_base_ref: null,
        head_repo_owner: null,
        head_repo_clone_url: null,
        message: 'fetch failed: network down',
      });
    });

    await act(async () => {
      intersections.trigger(card, true);
    });
    await screen.findByLabelText(/^Sync failed for /);
  });

  it('lets a newer deferred verified completion clear an older offscreen warning', async () => {
    const intersections = installIntersectionObserverMock();
    renderMeshItem();
    const card = document.querySelector(`[data-mesh-card="${MESH.id}"]`) as Element;

    await act(async () => {
      await emit('mesh-sync-warning', {
        node_id: 10,
        mesh_path: MESH.path,
        outcome: 'fetch_failed',
        new_commits: null,
        pr_number: null,
        head_ref: null,
        expected_sha: null,
        actual_sha: null,
        fallback_base_ref: null,
        head_repo_owner: null,
        head_repo_clone_url: null,
        message: 'fetch failed: network down',
      });
    });
    await act(async () => {
      reportMeshSync({ name: MESH.name, path: MESH.path }, {
        fetched: true,
        pulled: true,
        new_commits: 2,
        message: 'Pulled 2 new commits',
        status: 'synced',
      });
      await new Promise(resolve => setTimeout(resolve, 0));
    });

    await act(async () => {
      intersections.trigger(card, true);
      await new Promise(resolve => setTimeout(resolve, 0));
    });
    expect(screen.queryByLabelText(/^Sync failed for /)).toBeNull();
  });

  it('keeps View on GitHub stable when its open menu scrolls offscreen', async () => {
    const intersections = installIntersectionObserverMock();
    vi.mocked(invoke).mockImplementation((cmd: string) => {
      if (cmd === 'get_github_url_for_mesh') return Promise.resolve('https://github.com/acme/my-mesh');
      return Promise.resolve({});
    });

    renderMeshItem();
    const card = document.querySelector(`[data-mesh-card="${MESH.id}"]`) as Element;
    await act(async () => {
      intersections.trigger(card, true);
    });
    fireEvent.contextMenu(screen.getByText('my-mesh'));
    await screen.findByText('View on GitHub');

    await act(async () => {
      intersections.trigger(card, false);
      await new Promise(resolve => setTimeout(resolve, 0));
    });

    expect(screen.getByText('View on GitHub')).toBeTruthy();
  });

  it('applies the selected styling only when selected', async () => {
    const { rerenderWith } = renderMeshItem({ isSelected: false });
    expect(headerEl().className.split(/\s+/)).not.toContain('bg-bg-card');

    rerenderWith({ isSelected: true });
    // Polled, not raced: the commit that follows a `rerender` can land a
    // tick late when a sibling's async hook resolves at the same moment.
    await waitFor(() => expect(headerEl().className.split(/\s+/)).toContain('bg-bg-card'));
  });

  it('calls onSelectMesh when the header is clicked', async () => {
    const { props } = renderMeshItem();
    await userEvent.click(screen.getByText('my-mesh'));
    expect(props.onSelectMesh).toHaveBeenCalledWith(3);
  });

  // Issue #2774 — the sidebar's two compact controls (the mesh title, which
  // selects the row, and the Show/Hide agents toggle, which expands it) were
  // 18.85px and 16px high with a single pixel between them, so they were
  // both undersized and easy to activate by accident. jsdom applies no CSS,
  // so these assertions pin the class contract that produces the rendered
  // result; `tests/integration/ui-shot-compact-controls.steps.mjs` measures
  // the real bounds in Chromium.
  it('gives the mesh title, colour pill and the expand toggle a 24px minimum target in both dimensions (#2774)', () => {
    renderMeshItem({ nodeClusters: [loneCluster(makeNode())] });
    const title = meshTitleEl();
    const titleClasses = title.className.split(/\s+/);
    expect(titleClasses).toContain('min-h-[24px]');
    expect(titleClasses).toContain('min-w-[24px]');

    for (const control of [colourPill(), screen.getByRole('button', { name: 'Show agents for my-mesh' })]) {
      const classes = control.className.split(/\s+/);
      expect(classes).toContain('min-h-[24px]');
      expect(classes).toContain('min-w-[24px]');
    }

    // The name keeps its ellipsis: a flex button does not truncate its own
    // text, so the name lives in a block child with `min-w-0`.
    const name = title.querySelector('.truncate');
    expect(name?.textContent).toBe('my-mesh');
  });

  it('expands the mesh without selecting it, and selects it without expanding it (#2774)', async () => {
    const { props } = renderMeshItem({ nodeClusters: [loneCluster(makeNode())] });
    const expand = screen.getByRole('button', { name: 'Show agents for my-mesh' });

    await userEvent.click(expand);
    // Only the expansion happened — the row did not also select the mesh.
    expect(props.onSelectMesh).not.toHaveBeenCalled();
    expect(screen.getByRole('button', { name: 'Hide agents for my-mesh' })).toBeTruthy();

    await userEvent.click(meshTitleEl());
    expect(props.onSelectMesh).toHaveBeenCalledTimes(1);
    expect(props.onSelectMesh).toHaveBeenCalledWith(3);
    // Selecting did not toggle the expansion back.
    expect(screen.getByRole('button', { name: 'Hide agents for my-mesh' })).toBeTruthy();
  });

  it('renders a NodeItem per mesh node and selects it on click', async () => {
    const { props } = renderMeshItem({ nodeClusters: [loneCluster(makeNode())] });
    // The seeded node is `running`, which is not "hot", so the card
    // starts collapsed and the cluster is not in the DOM yet. Open the
    // dots line first so the assertion is about the row, not the toggle.
    expect(screen.queryByText('node-a')).toBeNull();
    await userEvent.click(screen.getByRole('button', { name: 'Show agents for my-mesh' }));
    await userEvent.click(screen.getByText('node-a'));
    expect(props.onActivateNode).toHaveBeenCalledWith(10, true);
  });

  it('opens the clicked mesh directory in the native file manager', async () => {
    useMeshStore.setState({ selectedMeshId: 99 });
    renderMeshItem();
    fireEvent.contextMenu(meshTitleEl());

    await userEvent.click(screen.getByRole('menuitem', { name: 'Open Folder in File Explorer' }));

    expect(invoke).toHaveBeenCalledWith('open_in_file_manager', { path: MESH.path });
    expect(useMeshStore.getState().selectedMeshId).toBe(99);
    expect(screen.queryByRole('menu')).toBeNull();
  });

  it('reports when the mesh folder cannot be opened', async () => {
    vi.mocked(invoke).mockImplementation(cmd => cmd === 'open_in_file_manager'
      ? Promise.reject('Path does not exist')
      : Promise.resolve(cmd === 'get_github_url_for_mesh' ? null : {}));
    renderMeshItem();
    fireEvent.contextMenu(meshTitleEl());

    await userEvent.click(screen.getByRole('menuitem', { name: 'Open Folder in File Explorer' }));

    expect(useToastStore.getState().toasts[0]?.message).toContain('Could not open the folder for my-mesh. Path does not exist');
  });

  it('routes the drift `!` badge to the Worktree Manager probe (issue #767)', async () => {
    // Issue #767 — the badge previously opened the ⚙️ Mesh Properties
    // tab (issue #375), but the recovery actions (Restore/Free the
    // hostage branch, prune remote-tracking refs) live on the 🌳
    // Worktree Manager tab. The right-click "Properties" item still
    // routes to ⚙️; only the badge moves.
    vi.mocked(invoke).mockImplementation((cmd: string) =>
      cmd === 'get_mesh_health'
        ? Promise.resolve({
            is_dirty: false,
            is_drifted: true,
            unpushed_ahead: 0,
            base_branch_holder: null,
            local_base_branch: 'main',
            current_branch: 'feature/x',
            current_short_sha: 'abc1234',
            authenticated: false,
          })
        : Promise.resolve(cmd === 'get_github_url_for_mesh' ? null : {}),
    );
    const { props } = renderMeshItem();
    const badge = await screen.findByLabelText(/^Mesh health issue/);
    await userEvent.click(badge);
    expect(props.onOpenWorktreesProbe).toHaveBeenCalledWith(3);
  });

  // Companion to the drift case above: the badge's predicate is an OR
  // (`is_drifted || base_branch_holder !== null`). Pre-#767 both branches
  // routed to Properties (a dead-end for the hostage case), so this gap
  // didn't matter; post-#767 they share a destination, but a regression
  // that breaks rendering when only the hostage branch is set would now
  // slip past CI. Lock both halves of the OR.
  it('routes the hostage-branch `!` badge to the Worktree Manager probe (issue #767)', async () => {
    vi.mocked(invoke).mockImplementation((cmd: string) =>
      cmd === 'get_mesh_health'
        ? Promise.resolve({
            is_dirty: false,
            is_drifted: false,
            unpushed_ahead: 0,
            base_branch_holder: { path: '/tmp/other-wt', name: 'other-wt', is_active: true },
            local_base_branch: 'main',
            current_branch: 'main',
            current_short_sha: 'abc1234',
            authenticated: false,
          })
        : Promise.resolve(cmd === 'get_github_url_for_mesh' ? null : {}),
    );
    const { props } = renderMeshItem();
    const badge = await screen.findByLabelText(/^Mesh health issue/);
    await userEvent.click(badge);
    expect(props.onOpenWorktreesProbe).toHaveBeenCalledWith(3);
  });

  // The header carries no *always-on* sync button — syncs are automatic
  // (background sync + spawn-time auto-sync) and a permanent button
  // duplicated the Regenerate icon for an action the user rarely needs
  // (ADR 0020). The card has no textual status line either, so the
  // failure-only badge IS the retry affordance — it must appear only
  // once the backend has actually reported a failed sync for this mesh.
  it('renders no always-on sync control in the header — the retry badge appears only after a failed sync', async () => {
    /** Header buttons that read as a sync control (matched on the visible
     *  label, so a future rename of the badge's copy can't silently make
     *  this pass again). */
    const syncControls = () => Array.from(headerEl().querySelectorAll('button')).filter(
      (b) => /sync/i.test(`${b.title} ${b.getAttribute('aria-label') ?? ''}`),
    );

    renderMeshItem();
    expect(syncControls()).toHaveLength(0);
    expect(screen.queryByLabelText(/^Sync failed for /)).toBeNull();

    await act(async () => {
      await emit('mesh-sync-warning', {
        node_id: 10,
        mesh_path: MESH.path,
        outcome: 'fetch_failed',
        new_commits: null,
        pr_number: null,
        head_ref: null,
        expected_sha: null,
        actual_sha: null,
        fallback_base_ref: null,
        head_repo_owner: null,
        head_repo_clone_url: null,
        message: 'fetch failed: network down',
      });
    });

    const retry = await screen.findByLabelText(/^Sync failed for /);
    // It is the same element the header grew — not a card-level banner.
    expect(headerEl().contains(retry)).toBe(true);
    expect(syncControls()).toHaveLength(1);
  });

  it('lights the sync-failure badge when the backend reports a failed sync for this mesh', async () => {
    // Spawn-time auto-sync failures (fetch failed, diverged history, …)
    // arrive as a `mesh-sync-warning` Tauri event carrying the mesh path
    // that failed. The card has no textual status, so the badge is a
    // button: click it to retry the same `git_sync` the context menu's
    // "Force sync from upstream" runs.
    renderMeshItem();
    expect(screen.queryByLabelText(/^Sync failed for /)).toBeNull();

    await act(async () => {
      await emit('mesh-sync-warning', {
        node_id: 10,
        mesh_path: MESH.path,
        outcome: 'fetch_failed',
        new_commits: null,
        pr_number: null,
        head_ref: null,
        expected_sha: null,
        actual_sha: null,
        fallback_base_ref: null,
        head_repo_owner: null,
        head_repo_clone_url: null,
        message: 'fetch failed: network down',
      });
    });

    const badge = await screen.findByLabelText('Sync failed for my-mesh — click to retry');
    expect(badge.tagName).toBe('BUTTON');
    expect(badge.getAttribute('title')).toBe('Last sync from upstream failed — click to retry.');
  });

  it('ignores mesh-sync-warning events for other meshes', async () => {
    renderMeshItem();
    await act(async () => {
      await emit('mesh-sync-warning', {
        node_id: 10,
        mesh_path: '/tmp/some-other-mesh',
        outcome: 'diverged',
        new_commits: null,
        pr_number: null,
        head_ref: null,
        expected_sha: null,
        actual_sha: null,
        fallback_base_ref: null,
        head_repo_owner: null,
        head_repo_clone_url: null,
        message: 'diverged from upstream',
      });
    });

    // Give any (incorrect) state update a tick to flush, then assert the
    // icon never lit.
    await waitFor(() => {});
    expect(screen.queryByLabelText(/^Sync failed for /)).toBeNull();

    // Positive control in the same test: the label exists in the DOM once
    // an event for THIS mesh's path arrives. Without it, the assertion
    // above would still pass if the listener were dead or the label had
    // been renamed out from under the test — i.e. vacuously.
    await act(async () => {
      await emit('mesh-sync-warning', {
        node_id: 10,
        mesh_path: MESH.path,
        outcome: 'diverged',
        new_commits: null,
        pr_number: null,
        head_ref: null,
        expected_sha: null,
        actual_sha: null,
        fallback_base_ref: null,
        head_repo_owner: null,
        head_repo_clone_url: null,
        message: 'diverged from upstream',
      });
    });
    expect(await screen.findByLabelText(/^Sync failed for /)).toBeTruthy();
  });

  it('retries the sync when the failure badge is clicked', async () => {
    vi.mocked(invoke).mockImplementation((cmd: string) =>
      cmd === 'git_sync' ? Promise.resolve({ fetched: true, pulled: false, new_commits: 0, message: 'Already up to date', status: 'up_to_date' }) : Promise.resolve(cmd === 'get_github_url_for_mesh' ? null : {}),
    );
    renderMeshItem();
    await act(async () => {
      await emit('mesh-sync-warning', {
        node_id: 10,
        mesh_path: MESH.path,
        outcome: 'fetch_failed',
        new_commits: null,
        pr_number: null,
        head_ref: null,
        expected_sha: null,
        actual_sha: null,
        fallback_base_ref: null,
        head_repo_owner: null,
        head_repo_clone_url: null,
        message: 'fetch failed: network down',
      });
    });

    const badge = await screen.findByLabelText(/^Sync failed for /);
    await userEvent.click(badge);

    expect(vi.mocked(invoke)).toHaveBeenCalledWith('git_sync', { path: '/tmp/my-mesh' });
    await waitFor(() => expect(screen.queryByLabelText(/^Sync failed for /)).toBeNull());
  });

  it('keeps the failure badge lit when a retry fails', async () => {
    // A failed retry must leave the mesh looking not-in-sync: the badge is
    // cleared only by a sync that actually completed, and the failure is also
    // reported as a toast and a Needs-attention item (pinned below).
    vi.mocked(invoke).mockImplementation((cmd: string) =>
      cmd === 'git_sync' ? Promise.reject(new Error('fetch failed: network down')) : Promise.resolve(cmd === 'get_github_url_for_mesh' ? null : {}),
    );
    renderMeshItem();
    await act(async () => {
      await emit('mesh-sync-warning', {
        node_id: 10,
        mesh_path: MESH.path,
        outcome: 'fetch_failed',
        new_commits: null,
        pr_number: null,
        head_ref: null,
        expected_sha: null,
        actual_sha: null,
        fallback_base_ref: null,
        head_repo_owner: null,
        head_repo_clone_url: null,
        message: 'fetch failed: network down',
      });
    });

    const badge = await screen.findByLabelText(/^Sync failed for /);
    await userEvent.click(badge);

    // The rejected sync still leaves the badge lit; the retry affordance is
    // usable again once the sync settles.
    await waitFor(() => expect(badge.hasAttribute('disabled')).toBe(false));
    expect(screen.getByLabelText(/^Sync failed for /)).toBe(badge);
  });

  it('keeps the behind-upstream count out of the row and in the mesh name tooltip', async () => {
    vi.mocked(invoke).mockImplementation((cmd: string) =>
      cmd === 'get_git_branch_status'
        ? Promise.resolve({ name: 'main', ahead: 0, behind: 2 })
        : Promise.resolve(cmd === 'get_github_url_for_mesh' ? null : {}),
    );
    renderMeshItem();
    await waitFor(() => expect(meshTitleEl().getAttribute('title')).toBe('my-mesh — 2 commits behind upstream'));
    expect(screen.queryByText(/↓/)).toBeNull();
  });

  it('shows unread Channel messages as a dot with no visible count', async () => {
    useRelayStore.setState({ channelUnread: { [MESH.id]: { unread: 12, readAt: 100 } } });
    try {
      renderMeshItem();
      const dot = await screen.findByTestId(`mesh-chat-unread-${MESH.id}`);
      expect(screen.getByRole('button', { name: 'Open the Channel for my-mesh, 12 new' })).toBeTruthy();
      expect(dot.getAttribute('title')).toBe('12 new in the Channel');
      expect(dot.getAttribute('aria-hidden')).toBe('true');
      expect(dot.textContent).toBe('');
      useRelayStore.setState({ channelUnread: {} });
      await waitFor(() => expect(screen.getByRole('button', { name: 'Open the Channel for my-mesh' })).toBeTruthy());
      expect(screen.queryByTestId(`mesh-chat-unread-${MESH.id}`)).toBeNull();
    } finally {
      useRelayStore.setState({ channelUnread: {} });
    }
  });

  it('hides the Channel icon until the row is hovered or focused, unless the mesh is selected', () => {
    const { rerenderWith } = renderMeshItem({ isSelected: false });
    const channelIcon = () => screen.getByRole('button', { name: 'Open the Channel for my-mesh' }).querySelector('svg');
    expect(channelIcon()?.classList.contains('opacity-0')).toBe(true);
    expect(channelIcon()?.classList.contains('group-hover/mesh:opacity-100')).toBe(true);
    expect(channelIcon()?.classList.contains('group-focus-within/mesh:opacity-100')).toBe(true);
    rerenderWith({ isSelected: true });
    expect(channelIcon()?.classList.contains('opacity-0')).toBe(false);
  });

  it('keeps the colour pill visible at rest', () => {
    renderMeshItem();
    expect(colourPill().classList.contains('opacity-0')).toBe(false);
  });

  it('hides the behind-count badge when the branch is up to date', async () => {
    vi.mocked(invoke).mockImplementation((cmd: string) =>
      cmd === 'get_git_branch_status'
        ? Promise.resolve({ name: 'main', ahead: 0, behind: 0 })
        : Promise.resolve(cmd === 'get_github_url_for_mesh' ? null : {}),
    );
    renderMeshItem();
    await screen.findByText('my-mesh');
    expect(screen.queryByText(/↓/)).toBeNull();
  });

  it('offers "Force sync from upstream" in the context menu and runs gitSync when clicked', async () => {
    let resolveSync!: (v: unknown) => void;
    vi.mocked(invoke).mockImplementation((cmd: string) => {
      if (cmd === 'git_sync') return new Promise((res) => { resolveSync = res; });
      if (cmd === 'get_github_url_for_mesh') return Promise.resolve(null);
      return Promise.resolve({});
    });
    renderMeshItem();

    fireEvent.contextMenu(screen.getByText('my-mesh'));
    await userEvent.click(screen.getByText('Force sync from upstream'));

    // The menu closes on click (the sync runs in the sidebar row, not the
    // menu). The outcome is reported as a toast, pinned in the test below.
    expect(screen.queryByText('Force sync from upstream')).toBeNull();
    expect(vi.mocked(invoke)).toHaveBeenCalledWith('git_sync', { path: '/tmp/my-mesh' });

    resolveSync({ fetched: true, pulled: true, new_commits: 3, message: 'Pulled 3 new commits', status: 'synced' });
    await act(async () => {});
  });

  it('reports a successful force sync as a toast', async () => {
    // The sync result used to be discarded, so a successful pull and a failed
    // fetch were indistinguishable. The toast is the whole of that fix.
    vi.mocked(invoke).mockImplementation((cmd: string) =>
      cmd === 'git_sync'
        ? Promise.resolve({ fetched: true, pulled: true, new_commits: 3, message: 'Pulled 3 new commits', status: 'synced' })
        : Promise.resolve(cmd === 'get_github_url_for_mesh' ? null : {}),
    );
    renderMeshItem();
    fireEvent.contextMenu(screen.getByText('my-mesh'));
    await userEvent.click(screen.getByText('Force sync from upstream'));

    await waitFor(() => expect(useToastStore.getState().toasts[0]?.message)
      .toBe('my-mesh: Pulled 3 new commits'));
    expect(useToastStore.getState().toasts[0].severity).toBe('success');
    expect(useToastStore.getState().notifications.filter(needsAttention)).toHaveLength(0);
  });

  it('raises a Needs-attention item when a force sync fetches but does not fast-forward', async () => {
    // The reported field case: the commits arrive, the working tree does not
    // move, so the behind marker stays — and the user is told why instead of
    // finding an unchanged number after clicking Sync.
    const detail = 'Fetched 1 new commit but fast-forward failed: not possible to fast-forward';
    vi.mocked(invoke).mockImplementation((cmd: string) =>
      cmd === 'git_sync'
        ? Promise.resolve({ fetched: true, pulled: false, new_commits: 1, message: detail, status: 'partial' })
        : Promise.resolve(cmd === 'get_github_url_for_mesh' ? null : {}),
    );
    renderMeshItem();
    fireEvent.contextMenu(screen.getByText('my-mesh'));
    await userEvent.click(screen.getByText('Force sync from upstream'));

    await waitFor(() => expect(useToastStore.getState().notifications.filter(needsAttention)).toHaveLength(1));
    expect(useToastStore.getState().notifications[0].action).toEqual({
      kind: 'mesh-sync-failure', path: MESH.path, meshName: MESH.name, detail, evidence: 'behind',
    });
    expect(useToastStore.getState().toasts[0].severity).toBe('warning');
  });

  it('reports a force sync that the backend could not perform', async () => {
    vi.mocked(invoke).mockImplementation((cmd: string) =>
      cmd === 'git_sync'
        ? Promise.resolve({ fetched: false, pulled: false, new_commits: 0, message: 'Fetch failed: could not resolve host', status: 'failed' })
        : Promise.resolve(cmd === 'get_github_url_for_mesh' ? null : {}),
    );
    renderMeshItem();
    fireEvent.contextMenu(screen.getByText('my-mesh'));
    await userEvent.click(screen.getByText('Force sync from upstream'));

    await waitFor(() => expect(useToastStore.getState().toasts[0]?.severity).toBe('error'));
    expect(useToastStore.getState().toasts[0].message).toBe('my-mesh: Fetch failed: could not resolve host');
    expect(useToastStore.getState().notifications.filter(needsAttention)).toHaveLength(1);
  });

  it('does not raise a Needs-attention item for a mesh with no remote', async () => {
    // A local-only Mesh is a valid setup: reporting it as a problem every sync
    // would train the user to ignore the section.
    vi.mocked(invoke).mockImplementation((cmd: string) =>
      cmd === 'git_sync'
        ? Promise.resolve({ fetched: false, pulled: false, new_commits: 0, message: 'No remote configured', status: 'skipped' })
        : Promise.resolve(cmd === 'get_github_url_for_mesh' ? null : {}),
    );
    renderMeshItem();
    fireEvent.contextMenu(screen.getByText('my-mesh'));
    await userEvent.click(screen.getByText('Force sync from upstream'));

    await waitFor(() => expect(useToastStore.getState().toasts).toHaveLength(1));
    expect(useToastStore.getState().toasts[0].message).toBe('my-mesh: No remote configured');
    expect(useToastStore.getState().notifications.filter(needsAttention)).toHaveLength(0);
  });

  it('costs no branch-status re-read for a mesh with no remote', async () => {
    // No remote means no fetch was launched, so nothing can have moved the ref
    // the behind-count is measured against. The row must not spend an IPC call
    // re-reading it — the published outcome carries that decision, and an
    // earlier `answered` flag re-read unconditionally.
    vi.mocked(invoke).mockImplementation((cmd: string) =>
      cmd === 'git_sync'
        ? Promise.resolve({ fetched: false, pulled: false, new_commits: 0, message: 'No remote configured', status: 'skipped' })
        : Promise.resolve(cmd === 'get_github_url_for_mesh' ? null : {}),
    );
    renderMeshItem();
    await waitFor(() => expect(vi.mocked(invoke).mock.calls.filter(c => c[0] === 'get_git_branch_status').length).toBeGreaterThan(0));
    const readsBefore = vi.mocked(invoke).mock.calls.filter(c => c[0] === 'get_git_branch_status').length;

    fireEvent.contextMenu(screen.getByText('my-mesh'));
    await userEvent.click(screen.getByText('Force sync from upstream'));
    await waitFor(() => expect(useToastStore.getState().toasts).toHaveLength(1));

    expect(vi.mocked(invoke).mock.calls.filter(c => c[0] === 'get_git_branch_status').length).toBe(readsBefore);
  });

  it('clears the failure badge after a successful force sync', async () => {
    // The stale indicator must be reset by a successful manual sync —
    // otherwise the user stays alarmed after the mesh is demonstrably
    // fresh again.
    vi.mocked(invoke).mockImplementation((cmd: string) =>
      cmd === 'git_sync' ? Promise.resolve({ fetched: true, pulled: true, new_commits: 0, message: 'Pulled 0 new commits', status: 'synced' }) : Promise.resolve(cmd === 'get_github_url_for_mesh' ? null : {}),
    );
    renderMeshItem();
    await act(async () => {
      await emit('mesh-sync-warning', {
        node_id: 10,
        mesh_path: MESH.path,
        outcome: 'fetch_failed',
        new_commits: null,
        pr_number: null,
        head_ref: null,
        expected_sha: null,
        actual_sha: null,
        fallback_base_ref: null,
        head_repo_owner: null,
        head_repo_clone_url: null,
        message: 'fetch failed: network down',
      });
    });
    await screen.findByLabelText(/^Sync failed for /);

    fireEvent.contextMenu(screen.getByText('my-mesh'));
    await userEvent.click(screen.getByText('Force sync from upstream'));

    await waitFor(() => expect(screen.queryByLabelText(/^Sync failed for /)).toBeNull());
  });

  it('clears the badge when a sync the row did not start is verified', async () => {
    // The spawn-time warning and the row's cached behind-count are local to
    // this component, so a retry run from the Notifications probe would leave
    // both stale. The row reacts to the published completion instead.
    renderMeshItem();
    await act(async () => {
      await emit('mesh-sync-warning', {
        node_id: 10,
        mesh_path: MESH.path,
        outcome: 'fetch_failed',
        new_commits: null,
        pr_number: null,
        head_ref: null,
        expected_sha: null,
        actual_sha: null,
        fallback_base_ref: null,
        head_repo_owner: null,
        head_repo_clone_url: null,
        message: 'fetch failed: network down',
      });
    });
    await screen.findByLabelText(/^Sync failed for /);

    const readsBefore = vi.mocked(invoke).mock.calls.filter(c => c[0] === 'get_git_branch_status').length;
    await act(async () => { reportMeshSync({ name: MESH.name, path: MESH.path }, {
      fetched: true, pulled: true, new_commits: 2, message: 'Pulled 2 new commits', status: 'synced',
    }); });

    await waitFor(() => expect(screen.queryByLabelText(/^Sync failed for /)).toBeNull());
    // …and the behind-count is re-read, not left showing the pre-sync value.
    await waitFor(() => expect(vi.mocked(invoke).mock.calls.filter(c => c[0] === 'get_git_branch_status').length)
      .toBeGreaterThan(readsBefore));
  });

  it('refreshes the behind-count when a fetch the row did not start did not complete', async () => {
    // `git fetch` runs without `--atomic`, so a failed fetch can update some
    // remote-tracking refs before failing on another. The count is therefore
    // possibly stale and must be re-read — even though the result reports
    // `fetched: false`, which means "did not complete", not "moved nothing".
    // The badge stays lit because nothing resolved this mesh — which is not the
    // same as knowing it is behind.
    renderMeshItem();
    await act(async () => {
      await emit('mesh-sync-warning', {
        node_id: 10,
        mesh_path: MESH.path,
        outcome: 'fetch_failed',
        new_commits: null,
        pr_number: null,
        head_ref: null,
        expected_sha: null,
        actual_sha: null,
        fallback_base_ref: null,
        head_repo_owner: null,
        head_repo_clone_url: null,
        message: 'fetch failed: network down',
      });
    });
    await screen.findByLabelText(/^Sync failed for /);

    const readsBefore = vi.mocked(invoke).mock.calls.filter(c => c[0] === 'get_git_branch_status').length;
    await act(async () => { reportMeshSync({ name: MESH.name, path: MESH.path }, {
      fetched: false, pulled: false, new_commits: 0, message: 'Fetch failed: could not resolve host', status: 'failed',
    }); });

    await waitFor(() => expect(vi.mocked(invoke).mock.calls.filter(c => c[0] === 'get_git_branch_status').length)
      .toBeGreaterThan(readsBefore));
    // The badge stays lit because nothing resolved this mesh — which is not
    // the same as knowing it is behind, only that the state is unresolved.
    expect(screen.getByLabelText(/^Sync failed for /)).toBeTruthy();
  });

  it('refreshes the behind-count when a sync the row did not start only fetched', async () => {
    // A partial run advances the remote-tracking ref without fast-forwarding.
    // The count is therefore stale — this is the originally reported symptom —
    // while the badge is correct, because the mesh is still behind.
    renderMeshItem();
    await act(async () => {
      await emit('mesh-sync-warning', {
        node_id: 10,
        mesh_path: MESH.path,
        outcome: 'fetch_failed',
        new_commits: null,
        pr_number: null,
        head_ref: null,
        expected_sha: null,
        actual_sha: null,
        fallback_base_ref: null,
        head_repo_owner: null,
        head_repo_clone_url: null,
        message: 'fetch failed: network down',
      });
    });
    await screen.findByLabelText(/^Sync failed for /);

    const readsBefore = vi.mocked(invoke).mock.calls.filter(c => c[0] === 'get_git_branch_status').length;
    await act(async () => { reportMeshSync({ name: MESH.name, path: MESH.path }, {
      fetched: true, pulled: false, new_commits: 9, message: 'Fetched 9 new commits but fast-forward failed: diverged', status: 'partial',
    }); });

    await waitFor(() => expect(vi.mocked(invoke).mock.calls.filter(c => c[0] === 'get_git_branch_status').length)
      .toBeGreaterThan(readsBefore));
    // Still behind, so the badge stays lit — the fetch resolved nothing.
    expect(screen.getByLabelText(/^Sync failed for /)).toBeTruthy();
  });

  it('keeps the badge lit when a sync the row did not start only skipped the mesh', async () => {
    renderMeshItem();
    await act(async () => {
      await emit('mesh-sync-warning', {
        node_id: 10,
        mesh_path: MESH.path,
        outcome: 'fetch_failed',
        new_commits: null,
        pr_number: null,
        head_ref: null,
        expected_sha: null,
        actual_sha: null,
        fallback_base_ref: null,
        head_repo_owner: null,
        head_repo_clone_url: null,
        message: 'fetch failed: network down',
      });
    });
    await screen.findByLabelText(/^Sync failed for /);

    // A mesh with no remote was never contacted, so the earlier failure stands.
    await act(async () => { reportMeshSync({ name: MESH.name, path: MESH.path }, {
      fetched: false, pulled: false, new_commits: 0, message: 'No remote configured', status: 'skipped',
    }); });

    expect(screen.getByLabelText(/^Sync failed for /)).toBeTruthy();
  });

  describe('card header, dots line and colour pill', () => {
    it('renders the mesh name with dots and a count, and no textual status labels', () => {
      renderMeshItem({ nodeClusters: [loneCluster(makeNode())] });
      expect(screen.getByText('my-mesh')).toBeTruthy();
      // Dots carry status without words: none of the status vocabulary
      // appears as text…
      for (const word of ['Running', 'Idle', 'Needs attention', 'Starting…', 'Ready', 'Suspended', 'Error', 'Lost', 'PR opened', 'Archived']) {
        expect(screen.queryByText(word)).toBeNull();
      }
      // …but it is all still exposed to assistive tech on the dots span,
      // so the check above is a real "dots, not words" assertion and not
      // a missing-status one.
      expect(screen.getByRole('img', { name: '1 agent: Running' })).toBeTruthy();
      expect(screen.getByText('1')).toBeTruthy();
    });

    it('starts collapsed for quiet meshes and expands via the chevron', async () => {
      renderMeshItem({ nodeClusters: [loneCluster(makeNode({ status: 'idle' }))] });
      expect(screen.queryByText('node-a')).toBeNull();
      await userEvent.click(screen.getByRole('button', { name: 'Show agents for my-mesh' }));
      expect(screen.getByText('node-a')).toBeTruthy();
      await userEvent.click(screen.getByRole('button', { name: 'Hide agents for my-mesh' }));
      expect(screen.queryByText('node-a')).toBeNull();
    });

    it('starts expanded for meshes with a node needing attention', () => {
      renderMeshItem({ nodeClusters: [loneCluster(makeNode({ id: 11, name: 'node-b', status: 'awaiting_input' }))] });
      expect(screen.getByText('node-b')).toBeTruthy();
    });

    it('draws a one-line header for an expanded mesh: no dots, no count', async () => {
      renderMeshItem({ nodeClusters: [loneCluster(makeNode())] });
      expect(screen.getByRole('img', { name: '1 agent: Running' })).toBeTruthy();

      await userEvent.click(screen.getByRole('button', { name: 'Show agents for my-mesh' }));

      expect(screen.getByText('node-a')).toBeTruthy();
      expect(screen.queryByRole('img', { name: '1 agent: Running' })).toBeNull();
      expect(headerEl().querySelector('[data-mesh-status-line]')).toBeNull();
      expect(headerLine().contains(screen.getByRole('button', { name: 'Hide agents for my-mesh' }))).toBe(true);

      await userEvent.click(screen.getByRole('button', { name: 'Hide agents for my-mesh' }));
      expect(screen.getByRole('img', { name: '1 agent: Running' })).toBeTruthy();
    });

    it('clips the dots before the count when a collapsed mesh has more agents than fit', () => {
      const nodes = Array.from({ length: 9 }, (_, index) => makeNode({ id: 20 + index, name: `node-${index}`, status: 'idle' }));
      renderMeshItem({ nodeClusters: nodes.map(loneCluster) });
      const dots = screen.getByRole('img', { name: /^9 agents: / });
      expect(dots.classList.contains('overflow-hidden')).toBe(true);
      expect(dots.classList.contains('min-w-0')).toBe(true);
      expect(dots.classList.contains('shrink-0')).toBe(false);
      expect(screen.getByText('9').classList.contains('shrink-0')).toBe(true);
    });

    it('draws an empty mesh as its name alone, with no status line or expand toggle', () => {
      renderMeshItem();
      expect(screen.queryByText('No agents yet')).toBeNull();
      expect(headerEl().querySelector('[data-mesh-status-line]')).toBeNull();
      expect(screen.queryByRole('button', { name: /^(Show|Hide) agents for / })).toBeNull();
    });

    it('puts the health badge, sync retry, Channel and spawn controls on the name line', async () => {
      vi.mocked(invoke).mockImplementation((cmd: string) =>
        cmd === 'get_mesh_health'
          ? Promise.resolve({
              is_dirty: false,
              is_drifted: true,
              unpushed_ahead: 0,
              base_branch_holder: null,
              local_base_branch: 'main',
              current_branch: 'feature/x',
              current_short_sha: 'abc1234',
              authenticated: false,
            })
          : Promise.resolve(cmd === 'get_github_url_for_mesh' ? null : {}),
      );
      renderMeshItem({ nodeClusters: [loneCluster(makeNode())] });
      await act(async () => {
        await emit('mesh-sync-warning', {
          node_id: 10,
          mesh_path: MESH.path,
          outcome: 'fetch_failed',
          new_commits: null,
          pr_number: null,
          head_ref: null,
          expected_sha: null,
          actual_sha: null,
          fallback_base_ref: null,
          head_repo_owner: null,
          head_repo_clone_url: null,
          message: 'fetch failed: network down',
        });
      });

      const line = headerLine();
      expect(line.contains(await screen.findByLabelText(/^Mesh health issue/))).toBe(true);
      expect(line.contains(await screen.findByLabelText(/^Sync failed for /))).toBe(true);
      expect(line.contains(screen.getByRole('button', { name: 'Open the Channel for my-mesh' }))).toBe(true);
      expect(line.contains(screen.getByTestId('spawn-default'))).toBe(true);
      expect(line.contains(screen.getByRole('button', { name: 'Show agents for my-mesh' }))).toBe(true);
    });

    it('keeps the spawn pair at the 24px compact size and out of the wrap decision', () => {
      renderMeshItem();
      for (const control of [screen.getByTestId('spawn-default'), screen.getByTestId('spawn-dropdown-toggle')]) {
        const classes = control.className.split(/\s+/);
        expect(classes).toContain('h-[24px]');
        expect(classes.some((name) => name === 'min-w-[24px]' || name === 'w-[24px]')).toBe(true);
      }
      const actions = screen.getByTestId('spawn-default').closest('.contain-inline-size');
      expect(actions?.classList.contains('flex-[1_0_77px]')).toBe(true);
      expect(headerLine().classList.contains('flex-wrap')).toBe(true);
    });

    it('makes the colour pill both picker and reorder handle', () => {
      renderMeshItem();
      const pill = colourPill();
      expect(pill.title).toBe('Drag or press Space to reorder my-mesh · click or press Enter to change mesh colour');
      expect(pill.getAttribute('aria-roledescription')).toBe('sortable');
      expect(pill.getAttribute('aria-describedby')).toBeTruthy();
    });

    it('widens the pill and reveals grip dots on hover and keyboard focus', () => {
      renderMeshItem();
      const pill = colourPill();
      expect(pill.classList.contains('cursor-grab')).toBe(true);

      const swatch = pill.querySelector('[data-mesh-colour-pill]');
      expect(swatch?.classList.contains('w-[4px]')).toBe(true);
      expect(swatch?.classList.contains('group-hover/pill:w-[10px]')).toBe(true);
      expect(swatch?.classList.contains('group-focus-visible/pill:w-[10px]')).toBe(true);

      const grip = pill.querySelector('svg');
      expect(grip?.querySelectorAll('circle')).toHaveLength(6);
      expect(grip?.classList.contains('opacity-0')).toBe(true);
      expect(grip?.classList.contains('group-hover/pill:opacity-100')).toBe(true);
      expect(grip?.classList.contains('group-focus-visible/pill:opacity-100')).toBe(true);
    });

    it('keeps the header out of the tab order and announces the pill as sortable', () => {
      renderMeshItem({ nodeClusters: [loneCluster(makeNode())] });
      const pill = colourPill();
      expect(pill.getAttribute('aria-roledescription')).toBe('sortable');
      // The header is a plain clickable div, not a widget: no role would
      // make the buttons nested inside it invalid descendants. It also
      // carries no tabindex — issue #2464 removed the old `tabIndex={-1}`,
      // which made the header a focusable-but-inert stop (Enter and Space
      // on it had no effect). The mesh title is the row's select control.
      const header = pill.closest('[data-mesh-card]')?.firstElementChild;
      expect(header?.getAttribute('tabindex')).toBeNull();
      expect(header?.getAttribute('role')).toBeNull();
    });

    it('opens the picker on a mouse press-and-release in place', () => {
      renderMeshItem();
      const pill = colourPill();
      fireEvent.pointerDown(pill, { clientX: 10, clientY: 10 });
      fireEvent.click(pill, { clientX: 10, clientY: 10, detail: 1 });
      expect(screen.getByText('Colour for my-mesh')).toBeTruthy();
    });

    it('swallows the trailing click after the pointer travelled (a drag ran)', () => {
      renderMeshItem();
      const pill = colourPill();
      fireEvent.pointerDown(pill, { clientX: 10, clientY: 10 });
      fireEvent.click(pill, { clientX: 60, clientY: 10, detail: 1 });
      expect(screen.queryByText('Colour for my-mesh')).toBeNull();
    });

    it('does not open the picker after a real drag sequence ending on the pill', () => {
      renderMeshItem();
      const pill = colourPill();
      fireEvent.pointerDown(pill, { clientX: 10, clientY: 10 });
      fireEvent.pointerUp(pill, { clientX: 60, clientY: 10 });
      fireEvent.click(pill, { clientX: 60, clientY: 10, detail: 1 });
      expect(screen.queryByText('Colour for my-mesh')).toBeNull();
    });

    it('does not select the mesh on the trailing click of a travelled press', () => {
      const { props } = renderMeshItem();
      const pill = colourPill();
      fireEvent.pointerDown(pill, { clientX: 10, clientY: 10 });
      fireEvent.click(pill, { clientX: 60, clientY: 10, detail: 1 });
      expect(props.onSelectMesh).not.toHaveBeenCalled();
    });

    it('opens the picker on AT activation even after an off-target travelled press', () => {
      renderMeshItem();
      const pill = colourPill();
      fireEvent.pointerDown(pill, { clientX: 100, clientY: 100 });
      fireEvent.pointerUp(document.body, { clientX: 400, clientY: 100 });
      expect(screen.queryByText('Colour for my-mesh')).toBeNull();
      fireEvent.click(pill, { detail: 0 });
      expect(screen.getByText('Colour for my-mesh')).toBeTruthy();
    });

    it('splits Enter (open the picker) from Space (dnd-kit pickup) on the pill', () => {
      renderMeshItem();
      const pill = colourPill();

      fireEvent.keyDown(pill, { key: 'Enter', code: 'Enter' });
      expect(screen.getByText('Colour for my-mesh')).toBeTruthy();
      expect(pill.getAttribute('aria-pressed')).not.toBe('true');
    });

    it('leaves Space to the reorder sensor and does not open the picker', async () => {
      // The keyboard-drag sequence itself (pickup → ArrowDown → drop) is
      // covered in the `keyboard drag handle a11y` suite below, which
      // mounts the multi-row harness the sensor needs an `over` target
      // for. Here we only pin the negative half: Space must not double as
      // "open the picker", otherwise a keyboard user reordering a mesh
      // gets a modal in the face.
      const { props } = renderMeshItem();
      const pill = colourPill();

      fireEvent.keyDown(pill, { key: ' ', code: 'Space' });
      expect(pill.getAttribute('aria-pressed')).toBe('true');
      await waitFor(() => expect(screen.queryByText('Colour for my-mesh')).toBeNull());
      // A pickup must not select the mesh either.
      expect(props.onSelectMesh).not.toHaveBeenCalled();

      // Cancel the pickup so the drag does not outlive this test.
      // dnd-kit's KeyboardSensor attaches a document-level keydown
      // listener while a drag is live and treats Tab as a drag-end
      // (`keyboardCodes.end` is Space/Enter/Tab), so a drag left running
      // here would swallow a later Tab keypress with `preventDefault()` —
      // breaking later tests in this file that tab between controls.
      await new Promise((r) => setTimeout(r, 0));
      fireEvent.keyDown(document, { key: 'Escape', code: 'Escape' });
      expect(pill.getAttribute('aria-pressed')).not.toBe('true');
    });

    it('expands when heat arrives after mount, but yields to a manual collapse', async () => {
      const hot = makeNode({ id: 11, name: 'node-hot', status: 'awaiting_input' });
      const { rerenderWith } = renderMeshItem({ nodeClusters: [] });
      expect(screen.queryByText('node-hot')).toBeNull();

      rerenderWith({ nodeClusters: [loneCluster(hot)] });
      // `findByText` because the "heat arrived" expansion is an effect on
      // the incoming cluster list, so the node is not guaranteed to be in
      // the DOM the instant `rerender` returns.
      expect(await screen.findByText('node-hot')).toBeTruthy();

      await userEvent.click(screen.getByRole('button', { name: 'Hide agents for my-mesh' }));
      expect(screen.queryByText('node-hot')).toBeNull();
      rerenderWith({ nodeClusters: [loneCluster({ ...hot, id: 12, name: 'node-hotter' })] });
      expect(screen.queryByText('node-hotter')).toBeNull();
    });
  });

  // Opening a mesh or one of its agents expands its sidebar row, so the
  // agent the user just opened is visible in the list they open it from. The
  // row owns the open-agent bit (`openNodeId` above) rather than taking a
  // prop from `Sidebar`; the tests drive it through the store.
  describe('revealing the row for the open mesh and agent', () => {
    it('expands when the mesh becomes the selected one', () => {
      const { rerenderWith } = renderMeshItem({ nodeClusters: [loneCluster(makeNode({ status: 'idle' }))] });
      expect(screen.queryByText('node-a')).toBeNull();

      rerenderWith({ isSelected: true });
      expect(screen.getByText('node-a')).toBeTruthy();
    });

    it('expands when one of its agents becomes the active one', async () => {
      const node = makeNode({ status: 'idle' });
      renderMeshItem({ nodeClusters: [loneCluster(node)] });
      expect(screen.queryByText('node-a')).toBeNull();

      await act(async () => {
        useAgentNodeStore.setState({ nodesById: { [node.id]: node }, nodeIds: [node.id], activeNodeId: node.id });
      });
      expect(screen.getByText('node-a')).toBeTruthy();
    });

    it('expands on mount when an agent is already open', () => {
      const node = makeNode({ status: 'idle' });
      useAgentNodeStore.setState({ nodesById: { [node.id]: node }, nodeIds: [node.id], activeNodeId: node.id });

      renderMeshItem({ nodeClusters: [loneCluster(node)] });
      expect(screen.getByText('node-a')).toBeTruthy();
    });

    it('leaves the row alone when the active agent belongs to another mesh', async () => {
      const node = makeNode({ status: 'idle' });
      renderMeshItem({ nodeClusters: [loneCluster(node)] });

      const elsewhere = makeNode({ id: 99, mesh_id: 4, name: 'node-elsewhere', status: 'idle' });
      await act(async () => {
        useAgentNodeStore.setState({
          nodesById: { [elsewhere.id]: elsewhere },
          nodeIds: [elsewhere.id],
          activeNodeId: elsewhere.id,
        });
      });
      expect(screen.queryByText('node-a')).toBeNull();
      expect(screen.getByRole('button', { name: 'Show agents for my-mesh' })).toBeTruthy();
    });

    it('keeps a deliberate collapse while the same mesh and agent stay open, and reopens on a new one', async () => {
      const node = makeNode({ status: 'idle' });
      renderMeshItem({ nodeClusters: [loneCluster(node)], isSelected: true });
      expect(screen.getByText('node-a')).toBeTruthy();

      // The user folds the row they are already looking at. Later updates
      // must not spring it open again — only a NEW open event may.
      await userEvent.click(screen.getByRole('button', { name: 'Hide agents for my-mesh' }));
      expect(screen.queryByText('node-a')).toBeNull();
      await act(async () => {});
      expect(screen.queryByText('node-a')).toBeNull();

      const sibling = makeNode({ id: 11, name: 'node-b', status: 'idle' });
      await act(async () => {
        useAgentNodeStore.setState({
          nodesById: { [sibling.id]: sibling },
          nodeIds: [sibling.id],
          activeNodeId: sibling.id,
        });
      });
      expect(screen.getByText('node-a')).toBeTruthy();
    });
  });

  // Issue #1748 — the memo boundary on the row. The counting
  // `NodeCreationForm` wrapper at the top of this file provides the
  // render seam; the per-mesh async hooks are held still by the
  // never-resolving `invoke` below (the same isolation the prototype
  // file got from mocking `useMeshHealth` / `useGitBranchStatus` at module
  // scope) so no background fetch can self-render the row inside the
  // measurement window.
  describe('row memoization (issue #1748)', () => {
    beforeEach(() => {
      vi.mocked(invoke).mockImplementation((cmd: string) =>
        ['get_mesh_health', 'get_git_branch_status', 'get_github_url_for_mesh'].includes(cmd)
          ? new Promise<never>(() => {})
          : Promise.resolve({}),
      );
    });

    it('skips re-render when clusters are fresh arrays with identical members (#1748)', async () => {
      const node = makeNode({ status: 'idle' });
      const { rerenderWith } = renderMeshItem({ nodeClusters: [loneCluster(node)] });
      await act(async () => {});
      rowBodyRenders.count = 0;

      // Fresh cluster wrappers, identical member references — what
      // Sidebar's grouped map produces on every unrelated store update.
      rerenderWith({ nodeClusters: [loneCluster(node)] });
      await act(async () => {});
      expect(rowBodyRenders.count).toBe(0);
      // (The sibling test changes a member and watches the same counter
      // move, so a dead counter can't make this pass vacuously.)
    });

    it('still re-renders when a member actually changes', async () => {
      const node = makeNode({ status: 'idle' });
      const { rerenderWith } = renderMeshItem({ nodeClusters: [loneCluster(node)] });
      await act(async () => {});
      rowBodyRenders.count = 0;

      rerenderWith({ nodeClusters: [loneCluster({ ...node, status: 'running' })] });
      // Polled for the same reason as the sibling test's "stays at 0":
      // the counter is the observation, and a commit that lands a tick
      // late must not read as "the row skipped its re-render".
      await vi.waitFor(() => expect(rowBodyRenders.count).toBeGreaterThan(0));
    });
  });

  // Issue #735 — viewport clamping + WAI-ARIA menu keyboard nav.
  // The context menu must have `role="menu"`, items `role="menuitem"`,
  // an `aria-labelledby` pointing at the mesh-name span, a roving tabindex
  // (only the active item is in the Tab order), arrow / Home / End focus
  // traversal with wrap-around, an autofocus-on-open, Escape closes and
  // returns focus to the trigger, and viewport clamping at edges.
  describe('context menu a11y + keyboard nav (issue #735)', () => {
    /**
     * Right-click on the mesh header with custom clientX/Y. Uses
     * `fireEvent.contextMenu` (not a raw `dispatchEvent`) so React's
     * delegated `onContextMenu` receives the MouseEvent with both
     * `clientX`/`clientY` and the trigger's `e.preventDefault()` path.
     */
    function openContextMenu(clientX = 100, clientY = 200) {
      fireEvent.contextMenu(headerEl(), { clientX, clientY });
    }

    // The MeshItem's keydown handler is attached to `document` (not window).
    // jsdom treats window and document as independent event targets, so the
    // existing convention from `worktree-close-dialog.test.tsx` (fire on
    // `window`) does NOT reach our listener — we must target `document`.
    function pressKey(key: string) {
      fireEvent.keyDown(document, { key });
    }

    function stubMenuSize(menu: HTMLElement, width = 200, height = 220) {
      Object.defineProperties(menu, {
        offsetWidth: { value: width },
        offsetHeight: { value: height },
      });
    }

    it('marks the menu container with role="menu" and each item with role="menuitem"', () => {
      renderMeshItem();
      openContextMenu();
      const menu = screen.getByRole('menu', { name: 'my-mesh' });
      expect(within(menu).getAllByRole('menuitem').map(item => item.textContent)).toEqual([
        'Open Folder in File Explorer', '›Open terminal at mesh root', '⋯Manage commands…', 'Tools▸', 'Force sync from upstream',
      ]);
    });

    it('uses the Probe labels and icons for Mesh tools and the former Archive entry', async () => {
      renderMeshItem();
      openContextMenu();
      await userEvent.click(screen.getByRole('menuitem', { name: 'Tools' }));
      const menu = screen.getByRole('menu', { name: 'Tools' });
      const expectedLabels = [
        'Project Files',
        'Mesh Overlaps',
        'Project Settings',
        'Repository',
        'GitHub Issues',
        'GitHub Pull Requests',
        'Circuits',
        'Prompts',
        'Agent History',
        'Notes',
        'Token Use',
      ];
      const items = within(menu).getAllByRole('menuitem');
      expect(items.map(item => item.textContent)).toEqual(expectedLabels);
      for (const item of items) {
        expect(item.querySelector('svg')).not.toBeNull();
      }
    });

    it('paints menu rows with the contrasting hover surface, not bg-bg-card', () => {
      // The menu sits on `bg-bg-overlay`; `hover:bg-bg-card` is ~1/255
      // brighter and therefore invisible. Align with the app's menu-row
      // pattern (CommandOmnibar / QuickConnectMenu).
      renderMeshItem();
      openContextMenu();
      const items = Array.from(document.querySelectorAll('[role="menuitem"]'));
      expect(items.length).toBeGreaterThan(0);
      for (const item of items) {
        const classes = item.className.split(/\s+/);
        expect(classes).not.toContain('hover:bg-bg-card');
        expect(classes).toContain('hover:bg-bg-card-hover');
      }
    });

    it('opens Prompts for the context-menu Mesh', async () => {
      useMeshStore.setState({ selectedMeshId: null });
      useUIStore.setState({ probeOpen: false, viewMode: 'all' });
      renderMeshItem();
      openContextMenu();
      await userEvent.click(screen.getByRole('menuitem', { name: 'Tools' }));
      await userEvent.click(screen.getByRole('menuitem', { name: 'Prompts' }));
      expect(useMeshStore.getState().selectedMeshId).toBe(MESH.id);
      expect(useUIStore.getState().probeTab).toBe('prompts');
      expect(useUIStore.getState().probeOpen).toBe(true);
      expect(useUIStore.getState().viewMode).toBe('mesh');
    });

    it('adds a "View on GitHub" item when the mesh has a GitHub origin', async () => {
      // Wire `get_github_url_for_mesh` to resolve a URL so the
      // conditional render in MeshItem shows the new item. The test
      // also re-asserts the base items in render order so a future
      // refactor that shuffles the menu doesn't break this contract.
      vi.mocked(invoke).mockImplementation((cmd: string) => {
        if (cmd === 'get_github_url_for_mesh') {
          return Promise.resolve('https://github.com/acme/my-mesh');
        }
        return Promise.resolve({});
      });
      renderMeshItem();
      openContextMenu();

      // Wait for the hook's IPC to resolve and the conditional item
      // to mount — `findByText` is the async query that retries.
      await screen.findByText('View on GitHub');
      const items = document.querySelectorAll('[role="menuitem"]');
      expect(items).toHaveLength(6);
      expect(items[5].textContent).toBe('View on GitHub');
    });

    it('hides "View on GitHub" when the mesh has no GitHub origin (returns null)', async () => {
      vi.mocked(invoke).mockImplementation((cmd: string) => {
        if (cmd === 'get_github_url_for_mesh') return Promise.resolve(null);
        return Promise.resolve({});
      });
      renderMeshItem();
      openContextMenu();

      // Give the IPC a tick to resolve, then assert the item is
      // absent. `queryByText` returns null (not throws) for absent
      // elements, so a small wait + query is enough.
      await waitFor(() => {
        expect(screen.queryByText('View on GitHub')).toBeNull();
      });
      const items = document.querySelectorAll('[role="menuitem"]');
      expect(items).toHaveLength(5);
    });

    it('clicking "View on GitHub" opens the resolved URL via openUrl', async () => {
      // The click must go through `openUrl` (Tauri 2's `target="_blank"`
      // is silently dropped without an explicit capability we don't
      // grant). The file-scoped `openUrlMock` (set up at the top of
      // this file via `vi.hoisted` + `vi.mock('@tauri-apps/plugin-opener')`)
      // captures the call — same pattern as git-issues-tab.test.tsx.
      vi.mocked(invoke).mockImplementation((cmd: string) => {
        if (cmd === 'get_github_url_for_mesh') {
          return Promise.resolve('https://github.com/acme/my-mesh');
        }
        return Promise.resolve({});
      });
      renderMeshItem();
      openContextMenu();

      const item = await screen.findByText('View on GitHub');
      await userEvent.click(item);

      // Pin the full URL — the menu must pass the bare repo URL
      // (NOT `{base}/issues` — that's the Issues probe's destination).
      // The mesh context menu is the repo-home affordance.
      expect(openUrlMock).toHaveBeenCalledWith('https://github.com/acme/my-mesh');
    });

    it('labels the menu with the mesh name via aria-labelledby', () => {
      renderMeshItem();
      openContextMenu();
      const menu = document.querySelector('[role="menu"]')!;
      // The mesh-name span carries `id="mesh-item-name-3"` (mesh.id = 3).
      expect(menu.getAttribute('aria-labelledby')).toBe('mesh-item-name-3');
      // And the labelled element actually exists in the document.
      expect(document.getElementById('mesh-item-name-3')!.textContent).toBe('my-mesh');
    });

    it('autofocuses the first menuitem on open (roving tabindex)', async () => {
      // Issue #837 — the keyboard nav cycle (ArrowDown/Up wrap, Home/End
      // jump), the focus-gate (ignore keystrokes when focus is outside),
      // and the Tab-close behaviour are now covered by the hook tests
      // in `tests/unit/use-aria-menu.test.tsx`. This smoke stays because
      // it's the per-component wiring assertion: a regression that
      // swapped the hook for a no-op would flip this.
      renderMeshItem();
      openContextMenu();
      const items = Array.from(document.querySelectorAll('[role="menuitem"]')) as HTMLButtonElement[];
      // Only the first item is in the Tab order (tabindex=0); the rest are
      // -1 so a single Tab moves focus out of the menu instead of cycling.
      expect(items[0].getAttribute('tabindex')).toBe('0');
      for (let i = 1; i < items.length; i++) {
        expect(items[i].getAttribute('tabindex')).toBe('-1');
      }
      // And the first menuitem is the document.activeElement. The focus
      // is moved via useLayoutEffect inside the hook, so wait one tick.
      await waitFor(() => {
        expect(document.activeElement).toBe(items[0]);
      });
    });

    it('ArrowDown moves focus to the next menuitem (#837 — single smoke)', async () => {
      // Single ArrowDown smoke — proves the hook's `setActiveIndex` is
      // wired into MeshItem's render. The wrap-cycle (and Home/End) are
      // covered by the hook tests.
      renderMeshItem();
      openContextMenu();
      const items = Array.from(document.querySelectorAll('[role="menuitem"]')) as HTMLButtonElement[];

      pressKey('ArrowDown');
      await waitFor(() => expect(document.activeElement).toBe(items[1]));
      expect(items[1].getAttribute('tabindex')).toBe('0');
    });

    it('keeps Tools open when keyboard focus enters during the hover close delay', async () => {
      vi.useFakeTimers();
      try {
        renderMeshItem();
        await act(async () => {});
        openContextMenu();
        pressKey('ArrowDown');
        pressKey('ArrowDown');
        pressKey('ArrowDown');
        const trigger = screen.getByRole('menuitem', { name: 'Tools' });
        expect(document.activeElement).toBe(trigger);
        fireEvent.pointerOver(trigger);
        fireEvent.mouseEnter(trigger);
        const submenu = screen.getByRole('menu', { name: 'Tools' });

        fireEvent.mouseLeave(trigger);
        fireEvent.keyDown(trigger, { key: 'ArrowRight' });
        const files = within(submenu).getByRole('menuitem', { name: 'Project Files' });
        expect(document.activeElement).toBe(files);
        act(() => vi.advanceTimersByTime(120));

        expect(trigger.getAttribute('aria-expanded')).toBe('true');
        expect(document.activeElement).toBe(files);
      } finally {
        vi.useRealTimers();
      }
    });

    it('ArrowLeft closes a hover-opened Tools submenu while focus is on another item', () => {
      renderMeshItem();
      openContextMenu();
      const trigger = screen.getByRole('menuitem', { name: 'Tools' });
      const sibling = document.querySelector<HTMLElement>('[role="menuitem"]')!;
      fireEvent.pointerOver(trigger);
      fireEvent.mouseEnter(trigger);
      expect(screen.getByRole('menu', { name: 'Tools' })).toBeTruthy();
      sibling.focus();
      expect(document.activeElement).toBe(sibling);

      pressKey('ArrowLeft');
      expect(screen.queryByRole('menu', { name: 'Tools' })).toBeNull();
      expect(document.activeElement).toBe(trigger);
    });

    it('Escape closes the menu and returns focus to the mesh title (#735, #837, #2464)', async () => {
      // Per-component rAF behavior — the hook fires `onClose`, the
      // component's own closure does `requestAnimationFrame(() =>
      // trigger.focus())`. The hook tests cover the Escape-dispatch
      // path; this proves the trigger-focus return is wired.
      renderMeshItem();
      openContextMenu();
      // Sanity: the menu is in the DOM before we press Escape.
      expect(document.querySelector('[role="menu"]')).toBeTruthy();

      pressKey('Escape');

      // The menu unmounts.
      await waitFor(() => {
        expect(document.querySelector('[role="menu"]')).toBeNull();
      });
      // Focus is restored to the mesh title — the row's select control,
      // the one a keyboard user can activate to choose the mesh (issue
      // #2464). It used to land on the header div, which carried
      // `tabIndex={-1}` and had no effect on Enter or Space.
      const title = meshTitleEl();
      await waitFor(() => expect(document.activeElement).toBe(title));
    });

    it('clicking outside the menu closes it and returns focus to the mesh title (#735, #2464)', () => {
      // Review catch: the document-level mousedown handler must route
      // through closeContextMenu() — otherwise outside-click closes the
      // menu but leaves focus on document.body instead of returning it
      // to the row.
      renderMeshItem();
      openContextMenu();
      expect(document.querySelector('[role="menu"]')).toBeTruthy();
      const title = meshTitleEl();

      // Mouse down somewhere outside both the menu and the trigger row.
      // The menu div uses onMouseDown={e => e.stopPropagation()}, so a
      // mousedown on document.body is what reaches our document listener.
      fireEvent.mouseDown(document.body);

      expect(document.querySelector('[role="menu"]')).toBeNull();
      // Focus returns to the trigger via requestAnimationFrame; flush it.
      // (Promise.resolve + immediate rAF callback both fire in jsdom.)
      return waitFor(() => expect(document.activeElement).toBe(title));
    });

    it('Tab closes the menu so the user can move focus to the next tabbable element (#735, #837)', async () => {
      // Issue #837 — the `closeOnTab` default in `useAriaMenu` is `true`,
      // so Tab invokes the hook's `onClose`. This smoke proves the
      // hook's default value is what MeshItem consumes.
      renderMeshItem();
      openContextMenu();
      expect(document.querySelector('[role="menu"]')).toBeTruthy();

      pressKey('Tab');

      await waitFor(() => {
        expect(document.querySelector('[role="menu"]')).toBeNull();
      });
    });

    it('ArrowDown on a keydown target outside the menu does not move menu focus (#735, #837)', () => {
      // Issue #837 — the focus-gate (the hook's `rootRef.current.contains(
      // document.activeElement)` check) is covered by the hook tests in
      // detail. This smoke proves the same focus-gate is wired into
      // MeshItem's render: a sibling trigger with focus must not be
      // hijacked by the document-level listener.
      renderMeshItem();
      openContextMenu();
      const items = Array.from(document.querySelectorAll('[role="menuitem"]')) as HTMLButtonElement[];
      // Force focus elsewhere to simulate the user having left the menu.
      // The mesh title is the row's focusable control (#2464), so it is
      // the natural "focus is outside the menu" target.
      const trigger = meshTitleEl();
      trigger.focus();

      fireEvent.keyDown(document, { key: 'ArrowDown' });

      // The menu stays open and the trigger (not a menuitem) keeps focus.
      expect(document.querySelector('[role="menu"]')).toBeTruthy();
      expect(document.activeElement).toBe(trigger);
      expect(document.activeElement).not.toBe(items[1]);
    });

    it('renders the menu on document.body, not inside the sortable mesh card', () => {
      // Same containing-block trap as NodeItem: MeshItem is a dnd-kit
      // sortable, so `style.transform` (during/after drag) retargets
      // `position:fixed` onto the row. Portaling to `document.body`
      // keeps the click-point `top`/`left` in viewport coordinates.
      renderMeshItem();
      openContextMenu();
      const card = headerEl().closest('div[data-mesh-card]')!;
      const menu = document.querySelector('[role="menu"]') as HTMLElement;
      expect(menu).toBeTruthy();
      expect(card.contains(menu)).toBe(false);
      expect(menu.parentElement).toBe(document.body);
    });

    it('repositions the menu inside the viewport when overflowing the right edge (#735)', async () => {
      renderMeshItem();
      openContextMenu(950, 100);
      const menu = document.querySelector('[role="menu"]') as HTMLElement;
      expect(menu).toBeTruthy();
      stubMenuSize(menu);
      fireEvent.contextMenu(screen.getByText('my-mesh'), { clientX: 950, clientY: 100 });
      // After clamping, with viewport 1024 and MARGIN=4:
      //   overX = 1150 - 1020 = 130, nextX = 950 - 130 = 820.
      await waitFor(() => {
        const x = parseInt(menu.style.left, 10);
        expect(x).toBeGreaterThanOrEqual(4);
        expect(x).toBeLessThanOrEqual(1024 - 200);
      });
    });

    it('repositions the menu inside the viewport when overflowing the bottom edge (#735)', async () => {
      renderMeshItem();
      openContextMenu(100, 700);
      const menu = document.querySelector('[role="menu"]') as HTMLElement;
      expect(menu).toBeTruthy();
      stubMenuSize(menu);
      fireEvent.contextMenu(screen.getByText('my-mesh'), { clientX: 100, clientY: 700 });
      // After clamping, with viewport 768 and MARGIN=4:
      //   overY = 920 - 764 = 156, nextY = 700 - 156 = 544.
      await waitFor(() => {
        const y = parseInt(menu.style.top, 10);
        expect(y).toBeGreaterThanOrEqual(4);
        expect(y).toBeLessThanOrEqual(768 - 220);
      });
    });

    it('does not reposition when the menu already fits within the viewport (#735)', async () => {
      renderMeshItem();
      openContextMenu(50, 50);
      const menu = document.querySelector('[role="menu"]') as HTMLElement;
      expect(menu).toBeTruthy();
      stubMenuSize(menu);
      const before = { top: menu.style.top, left: menu.style.left };
      fireEvent.contextMenu(screen.getByText('my-mesh'), { clientX: 50, clientY: 50 });
      // Let any potential re-render settle before reading the style.
      await new Promise((r) => setTimeout(r, 10));
      expect(menu.style.top).toBe(before.top);
      expect(menu.style.left).toBe(before.left);
    });
  });

  // Issue #2464 — the mesh row had no keyboard-reachable way to select a
  // mesh. The header div carried `tabIndex={-1}` (focusable, but Enter and
  // Space on it had no effect) and the mesh title was a non-focusable span,
  // so Tab walked the bar, the badges and the spawn button and skipped
  // selection entirely.
  describe('mesh title as the keyboard-selectable control (issue #2464)', () => {
    it('is a button in the natural tab order, not a focusable-but-inert div', () => {
      renderMeshItem();
      const title = meshTitleEl();
      expect(title.tagName).toBe('BUTTON');
      // No negative tabindex: Tab reaches the title on its own.
      expect(title.getAttribute('tabindex')).toBeNull();
      // The header around it is not a focus stop of its own.
      const header = headerEl();
      expect(header.getAttribute('tabindex')).toBeNull();
      expect(header.getAttribute('role')).toBeNull();
    });

    it('is reached by Tab right after the colour pill', async () => {
      renderMeshItem();
      colourPill().focus();
      await userEvent.tab();
      expect(document.activeElement).toBe(meshTitleEl());
    });

    it('selects the mesh on Enter', async () => {
      const { props } = renderMeshItem();
      meshTitleEl().focus();
      await userEvent.keyboard('{Enter}');
      expect(props.onSelectMesh).toHaveBeenCalledTimes(1);
      expect(props.onSelectMesh).toHaveBeenCalledWith(3);
    });

    it('selects the mesh on Space', async () => {
      const { props } = renderMeshItem();
      meshTitleEl().focus();
      await userEvent.keyboard(' ');
      expect(props.onSelectMesh).toHaveBeenCalledTimes(1);
      expect(props.onSelectMesh).toHaveBeenCalledWith(3);
    });

    it('selects the mesh once when the title is clicked', async () => {
      // The title sits inside the clickable header, so the header's own
      // handler must not fire a second selection.
      const { props } = renderMeshItem();
      await userEvent.click(meshTitleEl());
      expect(props.onSelectMesh).toHaveBeenCalledTimes(1);
      expect(props.onSelectMesh).toHaveBeenCalledWith(3);
    });

    it('marks the selected mesh with aria-current', () => {
      const { rerenderWith } = renderMeshItem({ isSelected: false });
      expect(meshTitleEl().getAttribute('aria-current')).toBeNull();
      rerenderWith({ isSelected: true });
      expect(meshTitleEl().getAttribute('aria-current')).toBe('true');
    });

    it('leaves the secondary action buttons on their own controls', () => {
      renderMeshItem({ nodeClusters: [loneCluster(makeNode())] });
      const title = meshTitleEl();
      // Each secondary action stays a separate button rather than a mode
      expect(colourPill()).not.toBe(title);
      expect(screen.getByRole('button', { name: 'Show agents for my-mesh' })).not.toBe(title);
    });

    it('still selects the mesh when the header row itself is clicked', async () => {
      const { props } = renderMeshItem();
      await userEvent.click(headerEl());
      expect(props.onSelectMesh).toHaveBeenCalledTimes(1);
      expect(props.onSelectMesh).toHaveBeenCalledWith(3);
    });
  });
});

describe('MeshItem — keyboard drag handle a11y (issue #727)', () => {
  afterEach(() => cleanup());

  const MESH_A: Mesh = { ...MESH, id: 1, name: 'mesh-a' };
  const MESH_B: Mesh = { ...MESH, id: 2, name: 'mesh-b' };
  const MESH_C: Mesh = { ...MESH, id: 3, name: 'mesh-c' };

  function handleFor(name: string) {
    return screen.getByRole('button', {
      name: `Change mesh colour for ${name} — Enter to open, Space to pick up for reordering`,
    });
  }

  /**
   * Sidebar-equivalent: a DndContext with KeyboardSensor +
   * sortableKeyboardCoordinates + an onDragEnd that calls a passed
   * callback with the new id order. Mirrors Sidebar.tsx's wiring so
   * the tests prove the production contract, not a one-off fixture.
   */
  function SidebarHarness({ onReorder }: { onReorder: (order: number[]) => void }) {
    const sensors = useSensors(
      useSensor(PointerSensor),
      useSensor(KeyboardSensor, { coordinateGetter: sortableKeyboardCoordinates }),
    );
    const handleDragEnd = (event: DragEndEvent) => {
      const { active, over } = event;
      if (!over || active.id === over.id) return;
      const items = [MESH_A.id, MESH_B.id, MESH_C.id];
      const from = items.indexOf(active.id as number);
      const to = items.indexOf(over.id as number);
      if (from === -1 || to === -1) return;
      const next = [...items];
      next.splice(from, 1);
      next.splice(to, 0, active.id as number);
      onReorder(next);
    };
    return (
      <DndContext sensors={sensors} onDragEnd={handleDragEnd}>
        <SortableContext items={[MESH_A.id, MESH_B.id, MESH_C.id]} strategy={verticalListSortingStrategy}>
          <div data-testid="mesh-list">
            {[MESH_A, MESH_B, MESH_C].map(mesh => (
              <MeshItem
                key={mesh.id}
                mesh={mesh}
                isSelected={false}
                isDropdownOpen={false}
                isSpawning={false}
                providerList={PROVIDERS}
                onSelectMesh={vi.fn()}
                onNewNode={vi.fn()}
                onSelectProvider={vi.fn()}
                onOpenWorktreesProbe={vi.fn()}
                nodeClusters={[]}
                onActivateNode={vi.fn()}
                onDeleteNode={vi.fn()}
                getDefaultProvider={vi.fn().mockResolvedValue('anthropic')}
              />
            ))}
          </div>
        </SortableContext>
      </DndContext>
    );
  }

  it('renders the drag handle as a focusable button with aria-roledescription="sortable"', () => {
    render(<SidebarHarness onReorder={() => {}} />);
    const handle = handleFor('mesh-a');
    // tabIndex=0 — required for the KeyboardSensor to find the activator.
    expect(handle.getAttribute('tabindex')).toBe('0');
    // role=button is dnd-kit's default; our explicit override is idempotent.
    expect(handle.getAttribute('role')).toBe('button');
    // aria-roledescription=sortable is the WAI-ARIA description for
    // sortable list items (overrides dnd-kit's "draggable" default).
    expect(handle.getAttribute('aria-roledescription')).toBe('sortable');
  });

  it('focuses the handle when keyboard tab order lands on it', () => {
    render(<SidebarHarness onReorder={() => {}} />);
    const handle = handleFor('mesh-b');
    handle.focus();
    expect(document.activeElement).toBe(handle);
  });

  it('Space starts a drag (aria-pressed flips true) and ArrowDown then drop commits the reorder', async () => {
    // Walk through the full Space → ArrowDown → Space drop sequence.
    // dnd-kit's KeyboardSensor: Space activates the drag (aria-pressed
    // flips true), ArrowDown translates the active item to the next
    // sibling via `sortableKeyboardCoordinates`, and the second Space
    // finalises the move via `onDragEnd`. The reorder is committed
    // through the same `onReorder` callback Sidebar wires to
    // `reorderMeshes` in production.
    // Activation fires on the handle's React `onKeyDown` listener.
    // After activation, dnd-kit attaches the document-level listener
    // via `setTimeout(...)` to avoid the same keydown both activating
    // and ending the drag — flush a tick before the ArrowDown/Space.
    //
    // `sortableKeyboardCoordinates` walks siblings by comparing rect
    // tops; jsdom returns zeros, so stub each row's
    // `getBoundingClientRect` with strictly increasing tops so the
    // getter finds the next row.
    const onReorder = vi.fn();
    const { container } = render(<SidebarHarness onReorder={onReorder} />);
    const handles = container.querySelectorAll('[aria-roledescription="sortable"]');
    expect(handles.length).toBe(3);
    handles.forEach((h, i) => {
      // Walk up from the handle to the row that owns `setNodeRef` — the
      // card root carries the `data-mesh-card` seam and the `mb-1.5`
      // class, and the handle is nested two levels down inside it, so
      // `parentElement` isn't enough.
      let row: HTMLElement | null = h as HTMLElement;
      while (row && !row.className.includes('mb-1')) {
        row = row.parentElement;
      }
      expect(row).toBeTruthy();
      const top = i * 50;
      row!.getBoundingClientRect = function (this: HTMLElement) {
        return {
          width: 200,
          height: 50,
          top,
          left: 0,
          right: 200,
          bottom: top + 50,
          x: 0,
          y: top,
          toJSON() { return {}; },
        } as DOMRect;
      };
    });

    const handle = handleFor('mesh-a');
    handle.focus();
    expect(document.activeElement).toBe(handle);

    fireEvent.keyDown(handle, { key: ' ', code: 'Space' });
    expect(handle.getAttribute('aria-pressed')).toBe('true');

    await new Promise(r => setTimeout(r, 0));

    fireEvent.keyDown(document, { key: 'ArrowDown', code: 'ArrowDown' });
    fireEvent.keyDown(document, { key: ' ', code: 'Space' });

    expect(onReorder).toHaveBeenCalledTimes(1);
    expect(onReorder).toHaveBeenCalledWith([2, 1, 3]);
  });

  it('opens the colour picker on Enter without picking the row up', async () => {
    render(<SidebarHarness onReorder={() => {}} />);
    const handle = handleFor('mesh-a');
    handle.focus();

    await userEvent.keyboard('{Enter}');

    expect(screen.getAllByText('Colour for mesh-a')).toHaveLength(1);
    expect(handle.getAttribute('aria-pressed')).not.toBe('true');
  });

  it('Escape cancels the drag and does not commit a reorder', async () => {
    // Escape drops the active item back to its original slot —
    // dnd-kit dispatches `onDragCancel`, which (like Sidebar) does
    // not translate into an `onReorder` call. Cancel is an explicit
    // "no" from the user, not a commit.
    const onReorder = vi.fn();
    render(<SidebarHarness onReorder={onReorder} />);
    const handle = handleFor('mesh-a');
    handle.focus();

    fireEvent.keyDown(handle, { key: ' ', code: 'Space' });
    expect(handle.getAttribute('aria-pressed')).toBe('true');

    await new Promise(r => setTimeout(r, 0));

    fireEvent.keyDown(document, { key: 'Escape', code: 'Escape' });

    expect(onReorder).not.toHaveBeenCalled();
    expect(handle.getAttribute('aria-pressed')).not.toBe('true');
  });
});
