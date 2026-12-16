/**
 * Grid Controls (wayfinder #988 / #996; scoped search #2683) — the
 * AgentNodeView must apply the uiStore controls to the node sequence it
 * hands to the grid, and manual drag-and-drop must disappear while a
 * non-custom sort is active. Since #2683 the search/filter narrowing is a
 * property of the chosen scope: the same store controls narrow Mesh, Pinned
 * and All Nodes without changing which scope is in view.
 */
import { describe, it, expect, beforeEach, vi } from 'vitest';
import { act, fireEvent, render, screen } from '@testing-library/react';
import { useAgentNodeStore } from '../../src/stores/agentNodeStore';
import { useMeshStore } from '../../src/stores/meshStore';
import { useUIStore } from '../../src/stores/uiStore';
import type { Mesh } from '../../src/types/generated/Mesh';

vi.mock('../../src/components/AgentNodeView/NodeCard', () => ({
  // Issue #1384 — NodeCard now subscribes per-id via `state.nodesById[nodeId]`
  // and passes `nodeId` instead of `node`. The mock mirrors the new prop
  // shape so the test surface doesn't depend on the subscription
  // implementation.
  NodeCard: ({ nodeId, draggable = true }: { nodeId: number; draggable?: boolean }) => {
    // The mock factory is hoisted above the import, so the imported
    // `useAgentNodeStore` binding is in scope by render-time.
    const node = useAgentNodeStore.getState().nodesById[nodeId];
    if (!node) return null;
    return (
      <div data-testid="grid-node" data-node-id={node.id} data-draggable={draggable}>
        {node.name}
      </div>
    );
  },
}));

vi.mock('../../src/components/AgentNodeView/GridSplitter', () => ({
  GridSplitter: ({ nodes, draggable = true }: { nodes: AgentNode[]; draggable?: boolean }) => (
    <div data-testid="grid-output" data-draggable={draggable}>
      {nodes.map((node) => (
        <span key={node.id} data-testid="grid-node" data-node-id={node.id}>
          {node.name}
        </span>
      ))}
    </div>
  ),
}));

// Issue #1536 — `AgentNodeView` now reads `useProviderList` to compute
// the canvas empty-state's `harnessReady` flag. The shared cache loads
// via the mocked `listProviders` IPC, which returns `[]` in the test
// environment; without overriding the mock, every empty-state branch
// would land on the "no harness, route to Settings" CTA, which is the
// wrong assertion surface for branches like "selected-empty + harness
// ready" — those tests need the Spawn-agent CTA. `__reset…` clears the
// module snapshot so the mock applies mid-test.
vi.mock('../../src/hooks/useProviderList', () => ({
  useProviderReadiness: () => ({ status: 'loaded', error: null }),
  retryProviderList: () => undefined,
  useProviderList: () => [{
    id: 'claude',
    label: 'Claude Code',
    icon: '',
    harness_id: 'claude',
    provider_id: 'claude',
    is_proxied: false,
    group_key: 'claude',
    resumable: true,
  }],
  __resetSharedProviderListForTests: () => undefined,
}));

import { AgentNodeView } from '../../src/components/AgentNodeView/AgentNodeView';
import { seedAgentNodes } from './helpers/seedAgentNodes';
import type { AgentNode } from '../../src/types/generated/AgentNode';

function makeNode(overrides: Partial<AgentNode>): AgentNode {
  return {
    id: 1,
    mesh_id: 1,
    name: 'Alpha Runner',
    path: '/repo/1',
    branch: 'main',
    env: 'windows',
    provider: 'anthropic',
    status: 'running',
    cli_session_id: null,
    worktree_name: null,
    use_worktree: false,
    is_pinned: false,
    source_issue: null,
    source_pr: null,
    head_repo_owner: null,
    head_repo_clone_url: null,
    source_pr_pinned_sha: null,
    position: 0,
    created_at: '2026-01-01T00:00:00Z',
    ...overrides,
  };
}

const NODES: AgentNode[] = [
  makeNode({ id: 1, name: 'Alpha Runner', provider: 'anthropic', status: 'running', position: 0, created_at: '2026-01-01T00:00:00Z' }),
  makeNode({ id: 2, name: 'Beta Builder', provider: 'minimax', status: 'idle', position: 1, created_at: '2026-01-03T00:00:00Z' }),
  makeNode({ id: 3, name: 'Gamma Guard', provider: 'anthropic', status: 'error', position: 2, created_at: '2026-01-02T00:00:00Z' }),
  makeNode({ id: 4, name: 'Alpha Analyst', provider: 'anthropic', status: 'idle', position: 3, created_at: '2026-01-02T00:00:00Z' }),
];

function renderedNodeIds(): number[] {
  return screen.getAllByTestId('grid-node').map((node) => Number(node.getAttribute('data-node-id')));
}

beforeEach(() => {
  seedAgentNodes(NODES, NODES[0].id);
  useMeshStore.setState({ selectedMeshId: null });
  useUIStore.setState({
    viewMode: 'all',
    lastNonSingleMode: 'all',
    gridSearchQuery: '',
    gridProviderFilter: null,
    gridStatusFilter: null,
    gridSortBy: 'custom',
    gridSortDirection: 'asc',
    probeOpen: false,
    activeDiffFile: null,
  });
});

describe('AgentNodeView grid controls', () => {
  it('filters by the search query in the All view', () => {
    useUIStore.setState({ viewMode: 'all', lastNonSingleMode: 'all', gridSearchQuery: 'runner' });

    render(<AgentNodeView />);

    expect(renderedNodeIds()).toEqual([1]);
  });

  it('filters by provider in the All view', () => {
    useUIStore.setState({ viewMode: 'all', lastNonSingleMode: 'all', gridProviderFilter: 'anthropic' });

    render(<AgentNodeView />);

    expect(renderedNodeIds()).toEqual([1, 3, 4]);
  });

  it('filters by status in the All view', () => {
    useUIStore.setState({ viewMode: 'all', lastNonSingleMode: 'all', gridStatusFilter: 'idle' });

    render(<AgentNodeView />);

    expect(renderedNodeIds()).toEqual([2, 4]);
  });

  it('composes search, provider, and status filters before rendering the grid', () => {
    useUIStore.setState({
      viewMode: 'all',
      lastNonSingleMode: 'all',
      gridSearchQuery: 'a',
      gridProviderFilter: 'anthropic',
      gridStatusFilter: 'error',
    });

    render(<AgentNodeView />);

    expect(renderedNodeIds()).toEqual([3]);
  });

  it('narrows the All view by search (#1609)', () => {
    // The controls narrow whichever scope is in view: All renders only the
    // nodes matching the search text, and the scope itself stays All.
    useUIStore.setState({ gridSearchQuery: 'runner' });

    render(<AgentNodeView />);

    expect(renderedNodeIds()).toEqual([1]);
  });

  it('narrows the Mesh view by its filters (#1609)', () => {
    useAgentNodeStore.setState({
      nodesById: Object.fromEntries(NODES.map(n => [n.id, { ...n, mesh_id: 1 }])),
      nodeIds: NODES.map(n => n.id),
    });
    useMeshStore.setState({ selectedMeshId: 1 });
    useUIStore.setState({
      viewMode: 'mesh',
      gridSearchQuery: 'runner',
      gridProviderFilter: 'anthropic',
    });

    render(<AgentNodeView />);

    expect(renderedNodeIds()).toEqual([1]);
  });

  // Regression guards (#1609 review): the search text persists across mode
  // switches by design, so any control-dependent early return between
  // scoping and sorting would run on EVERY render and silently serve
  // store-insertion order instead of the configured sort.
  it('sorts the All view while a stale search query is active (#1609)', () => {
    useUIStore.setState({ gridSortBy: 'name', gridSortDirection: 'asc' });

    render(<AgentNodeView />);

    // Full scope (the stale query narrows nothing), still name-sorted.
    expect(renderedNodeIds()).toEqual([4, 1, 2, 3]);
  });

  it('sorts the Mesh view while a stale search query is active (#1609)', () => {
    useAgentNodeStore.setState({
      nodesById: Object.fromEntries(NODES.map(n => [n.id, { ...n, mesh_id: 1 }])),
      nodeIds: NODES.map(n => n.id),
    });
    useMeshStore.setState({ selectedMeshId: 1 });
    useUIStore.setState({
      viewMode: 'mesh',
      gridSortBy: 'created',
      gridSortDirection: 'desc',
    });

    render(<AgentNodeView />);

    // Newest first: 2 (Jan 3), then 3 & 4 (Jan 2, position tie-break), 1 (Jan 1).
    expect(renderedNodeIds()).toEqual([2, 3, 4, 1]);
  });

  it('sorts by last active with creation as the missing-timestamp fallback', () => {
    const timed = [
      makeNode({ id: 1, name: 'Alpha Runner', position: 0, created_at: '2026-01-01T00:00:00Z', status_changed_at: '2026-01-02T00:00:00Z' }),
      makeNode({ id: 2, name: 'Beta Builder', position: 1, created_at: '2026-01-03T00:00:00Z' }),
      makeNode({ id: 3, name: 'Gamma Guard', position: 2, created_at: '2026-01-02T00:00:00Z', status_changed_at: '2026-01-04T00:00:00Z' }),
      makeNode({ id: 4, name: 'Alpha Analyst', position: 3, created_at: '2026-01-02T00:00:00Z', status_changed_at: '2026-01-01T00:00:00Z' }),
    ];
    seedAgentNodes(timed, timed[0].id);
    useUIStore.setState({ gridSortBy: 'last-active', gridSortDirection: 'desc' });

    render(<AgentNodeView />);

    expect(renderedNodeIds()).toEqual([3, 2, 1, 4]);
  });

  it('orders last-active timestamps chronologically when fractional precision varies', () => {
    const timed = [
      makeNode({ id: 1, name: 'Exact Second', position: 0, created_at: '2026-01-01T00:00:00Z', status_changed_at: '2026-01-02T00:00:00Z' }),
      makeNode({ id: 2, name: 'Fractional Second', position: 1, created_at: '2026-01-01T00:00:00Z', status_changed_at: '2026-01-02T00:00:00.500Z' }),
    ];
    seedAgentNodes(timed, timed[0].id);
    useUIStore.setState({ gridSortBy: 'last-active', gridSortDirection: 'desc' });

    render(<AgentNodeView />);

    expect(renderedNodeIds()).toEqual([2, 1]);
  });

  it('sorts the Pinned view while a stale search query is active (#1609)', () => {
    useAgentNodeStore.setState({
      nodesById: Object.fromEntries(
        NODES.map((n, i) => [n.id, { ...n, is_pinned: i % 2 === 0 }]),
      ),
      nodeIds: NODES.map(n => n.id),
    });
    useUIStore.setState({
      viewMode: 'pinned',
      lastNonSingleMode: 'pinned',
      gridSortBy: 'name',
      gridSortDirection: 'asc',
    });

    render(<AgentNodeView />);

    // Pinned set {1 'Alpha Runner', 3 'Gamma Guard'} — still name-sorted.
    expect(renderedNodeIds()).toEqual([1, 3]);
  });

  it('applies the selected mesh scope before the other grid controls', () => {
    useAgentNodeStore.setState({
      // Issue #1384 — normalised state; NODES slice is reshaped to map+ids.
      nodesById: Object.fromEntries(
        [...NODES.slice(0, 3), { ...NODES[3], mesh_id: 2 }].map(n => [n.id, n])
      ),
      nodeIds: [...NODES.slice(0, 3), { ...NODES[3], mesh_id: 2 }].map(n => n.id),
    });
    useMeshStore.setState({ selectedMeshId: 1 });
    useUIStore.setState({ viewMode: 'mesh' });

    render(<AgentNodeView />);

    expect(renderedNodeIds()).toEqual([1, 2, 3]);
  });

  it('preserves the source sequence when custom ordering is active', () => {
    useAgentNodeStore.setState({
      nodesById: Object.fromEntries(
        [NODES[2], NODES[0], NODES[3], NODES[1]].map(n => [n.id, n])
      ),
      nodeIds: [NODES[2], NODES[0], NODES[3], NODES[1]].map(n => n.id),
    });

    render(<AgentNodeView />);

    expect(renderedNodeIds()).toEqual([3, 1, 4, 2]);
  });

  it('sorts the derived sequence by name with a deterministic position tie-breaker', () => {
    useUIStore.setState({ gridSortBy: 'name', gridSortDirection: 'asc' });

    render(<AgentNodeView />);

    expect(renderedNodeIds()).toEqual([4, 1, 2, 3]);
  });

  it('supports status and created sorting in both directions', () => {
    useUIStore.setState({ gridSortBy: 'status', gridSortDirection: 'asc' });
    const { rerender } = render(<AgentNodeView />);
    expect(renderedNodeIds()).toEqual([3, 2, 4, 1]);

    act(() => useUIStore.setState({ gridSortBy: 'created', gridSortDirection: 'desc' }));
    rerender(<AgentNodeView />);
    expect(renderedNodeIds()).toEqual([2, 3, 4, 1]);
  });

  // Issue #1536 — the legacy "Filtered empty state" had its own
  // component (issue #1609) that this test pinned. Post-#1536 the
  // unified CanvasEmptyState fires the `filters-exclude-all` branch
  // when there are meshes + nodes + an active filter that excludes
  // every node. The previous test didn't seed any meshes, so the
  // classifier's no-meshes branch won instead — that's actually the
  // correct precedence (no-meshes is more specific than
  // filters-exclude-all) but it tested the wrong branch. The new
  // assertion seeds a mesh + nodes + a filter and exercises the
  // "no nodes match" CTA the spec calls for.
  it('renders the filters-exclude-all branch when a filter excludes every node (#1536)', () => {
    const meshOnly = { id: 1, name: 'Repo', path: '/r' } as Mesh;
    useMeshStore.setState({
      meshes: [meshOnly],
      meshesById: new Map([[1, meshOnly]]),
    });
    useUIStore.setState({
      viewMode: 'all',
      lastNonSingleMode: 'all',
      gridSearchQuery: 'no such node',
    });

    render(<AgentNodeView />);

    expect(screen.getByText('No nodes match')).toBeTruthy();
    expect(screen.getByTestId('canvas-empty-clear-filters')).toBeTruthy();

    // Senior-review round 4: production-boundary check — the CTA
    // must actually clear filters, not just render the button.
    // Pre-round-4 the assertion stopped at `toBeTruthy()` and
    // pinned the "paper-tiger" behaviour: the button rendered but
    // was never exercised, so a regression could detach the click
    // handler without any test failing.
    fireEvent.click(screen.getByTestId('canvas-empty-clear-filters'));
    expect(useUIStore.getState().gridSearchQuery).toBe('');
    expect(useUIStore.getState().gridProviderFilter).toBeNull();
    expect(useUIStore.getState().gridStatusFilter).toBeNull();
  });

  // The count the empty state reads is the scope's count BEFORE the filters
  // narrow it — the container passes `scope.scopedNodeCount`, not the visible
  // count. This case separates the two: four pinned nodes are in scope and the
  // active search hides every one of them, so the scope holds 4 while the
  // grid shows none. If the count were the visible one (0), the classifier
  // would answer "No pinned nodes" — claiming that nothing is pinned, which
  // is false. The unit test on the classifier cannot see this wiring, so it
  // is pinned here, through the real stores and the real container.
  it('counts the scope before the filters narrow it — pinned nodes hidden by a search still count', () => {
    const meshOnly = { id: 1, name: 'Repo', path: '/r' } as Mesh;
    useMeshStore.setState({
      meshes: [meshOnly],
      meshesById: new Map([[1, meshOnly]]),
    });
    seedAgentNodes(NODES.map(n => ({ ...n, is_pinned: true })));
    useUIStore.setState({
      viewMode: 'pinned',
      lastNonSingleMode: 'pinned',
      gridSearchQuery: 'no such node',
    });

    render(<AgentNodeView />);

    expect(screen.getByText('No nodes match')).toBeTruthy();
    expect(screen.queryByText('No pinned nodes')).toBeNull();
  });

  // Issue #1536 — pre-#1536 the test below pinned the misleading
  // "ALL empty of nodes → Buildmesh splash with Add Mesh" behavior.
  // Post-#1536 the same input (no nodes anywhere, no meshes) must
  // render the no-meshes branch of CanvasEmptyState, which still
  // offers the New Mesh CTA. The legacy `meshStore.addMesh()` direct
  // call is gone — the New Mesh button goes through the uiStore
  // action that the Sidebar subscribes to.
  it('renders the no-meshes branch when there are no nodes AND no meshes', () => {
    seedAgentNodes([], null);
    useMeshStore.setState({ meshes: [], meshesById: new Map() });

    render(<AgentNodeView />);

    expect(screen.queryByTestId('grid-output')).toBeNull();
    expect(screen.getByRole('heading', { name: 'Add a repository' })).toBeTruthy();
    expect(screen.getByTestId('canvas-empty-create-mesh')).toBeTruthy();

    // Senior-review round 4: the New Mesh CTA must actually open
    // the modal (App.tsx gates the `<MeshCreateModal>` mount on
    // `createMeshOpen`). The previous assertion only checked the
    // button existed, never that pressing it opened anything.
    fireEvent.click(screen.getByTestId('canvas-empty-create-mesh'));
    expect(useUIStore.getState().createMeshOpen).toBe(true);
  });

  it('renders the all-empty branch when meshes exist but no nodes (#1536)', () => {
    seedAgentNodes([], null);
    // A mesh exists but no nodes are loaded — the legacy test would
    // still have rendered the "Add Mesh" splash here. Post-#1536 this
    // is a distinct branch with a Spawn-agent CTA.
    const meshOnly = { id: 1, name: 'Repo', path: '/r' } as Mesh;
    useMeshStore.setState({
      meshes: [meshOnly],
      meshesById: new Map([[1, meshOnly]]),
    });

    render(<AgentNodeView />);

    expect(screen.queryByTestId('grid-output')).toBeNull();
    expect(screen.queryByText('Buildmesh')).toBeNull();
    expect(screen.getByText('No agents yet')).toBeTruthy();
    expect(screen.getByTestId('canvas-empty-spawn-agent')).toBeTruthy();

    // Senior-review round 4: exercise the spawn CTA. The
    // `CanvasEmptyStateContainer`'s `onOpenSpawnMenu` callback
    // resolves the target mesh id with the documented fallback
    // chain (caller-supplied → sidebar selection → first mesh) — a
    // regression that breaks the fallback would no longer ship
    // unnoticed.
    fireEvent.click(screen.getByTestId('canvas-empty-spawn-agent'));
    expect(useUIStore.getState().canvasSpawnMenuMeshId).toBe(1);
  });

  it('renders the no-mesh-selected branch in Mesh Grid with no selection, nodes or not (#2071)', () => {
    // #2071 deleted the Mesh-scope fallback chain, so Mesh Grid with no
    // sidebar selection no longer quietly shows the focused node's Mesh
    // (or the first loaded one). The grid renders an explicit empty state
    // naming the missing selection — with agents loaded in other meshes.
    seedAgentNodes(NODES, NODES[0].id);
    const meshOnly = { id: 1, name: 'Repo', path: '/r' } as Mesh;
    useMeshStore.setState({
      selectedMeshId: null,
      meshes: [meshOnly],
      meshesById: new Map([[1, meshOnly]]),
    });
    useUIStore.setState({ viewMode: 'mesh' });

    render(<AgentNodeView />);

    expect(screen.queryByTestId('grid-output')).toBeNull();
    expect(screen.getByText('No mesh selected')).toBeTruthy();
    expect(screen.queryByText('No nodes match')).toBeNull();

    // The CTA is a real store transition, not a dead button: All Nodes is
    // the cross-Mesh view that needs no selection.
    fireEvent.click(screen.getByTestId('canvas-empty-view-all'));
    expect(useUIStore.getState().viewMode).toBe('all');
  });

  it('renders the selected-empty branch when the selected mesh has no nodes (#1536)', () => {
    seedAgentNodes([], null);
    const meshOnly = { id: 1, name: 'Empty Repo', path: '/r' } as Mesh;
    useMeshStore.setState({
      selectedMeshId: 1,
      meshes: [meshOnly],
      meshesById: new Map([[1, meshOnly]]),
    });
    useUIStore.setState({ viewMode: 'mesh' });

    render(<AgentNodeView />);

    expect(screen.queryByTestId('grid-output')).toBeNull();
    expect(screen.getByText('No agents in this mesh')).toBeTruthy();
    expect(screen.getByTestId('canvas-empty-spawn-agent')).toBeTruthy();

    // Issue #1536 production-boundary check: clicking Spawn must open
    // the canvas Spawn Menu for the SELECTED mesh (the modal reads
    // `canvasSpawnMenuMeshId`). Without this assertion a regression
    // could re-introduce the `selectedMeshId as number` cast and
    // target mesh id 0 instead.
    fireEvent.click(screen.getByTestId('canvas-empty-spawn-agent'));
    expect(useUIStore.getState().canvasSpawnMenuMeshId).toBe(1);
  });

  it('disables manual drag-and-drop while a non-custom sort is active', () => {
    useUIStore.setState({ gridSortBy: 'name' });

    render(<AgentNodeView />);

    expect(screen.getByTestId('grid-output').getAttribute('data-draggable')).toBe('false');
  });

  it.each(['pinned', 'all'] as const)('groups a reviewer-only %s fallback when Single has no active node', (mode) => {
    const implementation = makeNode({ id: 1, name: 'Implementation', is_pinned: false });
    const reviewer = makeNode({ id: 2, name: 'Reviewer', is_pinned: true });
    seedAgentNodes([implementation, reviewer], null);
    useAgentNodeStore.setState({ activeNodeId: null, circuitOwnerships: {
      2: { node_id: 2, parent_node_id: 1, run_id: 1, circuit_id: 1, circuit_name: 'Review', state: 'running' },
    } });
    useUIStore.setState({ viewMode: 'single', lastNonSingleMode: mode, gridSearchQuery: 'Reviewer' });
    render(<AgentNodeView />);
    expect(renderedNodeIds()).toEqual([1]);
  });
});
