import { beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen } from '@testing-library/react';
import { useEffect } from 'react';
import userEvent from '@testing-library/user-event';
import { useAgentNodeStore } from '../../src/stores/agentNodeStore';
import { useNodeActivityStore } from '../../src/stores/nodeActivityStore';
import { activityMemberIds, activityRootId, groupActivityNodes, handoverTargets, indexAgentNodes } from '../../src/lib/nodeActivities';
import { deriveVisibleNodes } from '../../src/components/AgentNodeView/gridFilterSort';
import { deriveScope, type DerivedScope, type FilterControls } from '../../src/lib/viewModes';
import type { ViewMode } from '../../src/stores/uiStore';
import { NodeCard } from '../../src/components/AgentNodeView/NodeCard';
import { jumpToNextAwaitingNode } from '../../src/lib/awaitingInputShortcuts';
import type { AgentNode } from '../../src/types/generated/AgentNode';

vi.mock('@dnd-kit/core', () => ({
  useDraggable: () => ({ setNodeRef: vi.fn(), listeners: {}, attributes: {}, isDragging: false }),
  useDroppable: () => ({ setNodeRef: vi.fn() }),
}));
vi.mock('../../src/components/AgentNodeView/nodeDrag', () => ({ NodeDropCue: () => null }));
const { disposeUtility, focusAgentTerminal } = vi.hoisted(() => ({
  disposeUtility: vi.fn(),
  focusAgentTerminal: vi.fn(),
}));
vi.mock('../../src/components/Terminal/Terminal', () => ({
  AgentTerminal: ({ nodeId, focusRequest }: { nodeId: number; focusRequest?: number }) => {
    useEffect(() => { if (focusRequest) focusAgentTerminal(nodeId); }, [focusRequest, nodeId]);
    return <textarea aria-label={`Agent ${nodeId}`} />;
  },
  terminalManager: { getInstance: () => ({ term: { focus: focusAgentTerminal } }) },
}));
vi.mock('../../src/components/Terminal/BuildRunTerminal', () => ({
  BuildRunTerminal: ({ sessionId, mode }: { sessionId: number; mode: string }) =>
    <div><span>{`${mode} output ${sessionId}`}</span></div>,
}));
vi.mock('../../src/components/Terminal/BuildRunTerminalRegistry', () => ({
  buildRunTerminalManager: { dispose: disposeUtility, getInstance: () => null },
}));
vi.mock('../../src/components/AgentNodeView/GridNodeHeader', () => ({
  GridNodeHeader: ({ nodeId, titleNodeId, activity, attentionOutcome, onReveal, onBuildRun }: { nodeId: number; titleNodeId: number; activity?: { label: string }; attentionOutcome?: { label: string } | null; onReveal?: () => void; onBuildRun: (id: number, mode: string) => void }) =>
    <div><span>Title {titleNodeId}</span><span role="status">{activity?.label}</span><span>Controls {nodeId}</span><span>{attentionOutcome?.label}</span><button onClick={onReveal}>Show attention</button><button onClick={() => onBuildRun(nodeId, 'terminal')}>Open terminal</button></div>,
}));

const node = (id: number, overrides: Partial<AgentNode> = {}): AgentNode => ({
  id, mesh_id: 1, name: `Agent ${id}`, status: 'ready', provider: 'terminal',
  path: '/repo', branch: 'main', env: 'windows', use_worktree: false, position: id,
  created_at: '', cli_session_id: null, worktree_name: null, is_pinned: false,
  source_issue: null, source_pr: null, head_repo_owner: null, head_repo_clone_url: null,
  source_pr_pinned_sha: null, signal_health: null, worktree_path: null, ...overrides,
});
const ownership = (id: number, parent: number | null = null) => ({
  node_id: id, run_id: 10, circuit_id: 3, circuit_name: 'Review', state: 'running', parent_node_id: parent,
});
const nodes = [node(1), node(2, { status: 'running', name: 'Reviewer' }), node(3)];
const ownerships = { 1: ownership(1), 2: ownership(2, 1) };
const controls = { gridSearchQuery: '', gridProviderFilter: null, gridStatusFilter: null,
  gridSortBy: 'custom' as const, gridSortDirection: 'asc' as const };

// #2071 — the grid ordering layer takes the ONE derived scope rather than
// re-deriving scope from the selection and the focused node, so these tests
// hand it the same `deriveScope` the production render path builds.
const scope = (
  viewMode: ViewMode,
  agentNodes: AgentNode[],
  selectedMeshId: number | null,
  activeNodeId: number | null,
  filterControls: FilterControls,
): DerivedScope => deriveScope({
  viewMode,
  lastNonSingleMode: viewMode === 'single' ? 'all' : viewMode,
  agentNodes,
  selectedMeshId,
  activeNodeId,
  controls: filterControls,
});

function card() {
  return <NodeCard nodeId={1} memberIds={[1, 2, 4]} isActive
    onActivate={(id, utility, utilityMode, focusTerminal) => useNodeActivityStore.getState().activateNode(id, utility, utilityMode, focusTerminal)} />;
}

beforeEach(() => {
  localStorage.removeItem('buildmesh.node-groups');
  useAgentNodeStore.setState({ nodeIds: nodes.map(n => n.id), nodesById: Object.fromEntries(nodes.map(n => [n.id, n])),
    circuitOwnerships: ownerships, activeNodeId: 1, closingNodeIds: new Set(), semanticTurns: {} });
  useNodeActivityStore.setState({ selections: {}, utilities: {}, terminalFocusRequests: {}, consumedTerminalFocusRequests: {}, groups: [] });
  disposeUtility.mockClear();
  focusAgentTerminal.mockClear();
});

describe('node activities', () => {
  it('groups whole activity cards, persists membership and navigates to the selected member', () => {
    useNodeActivityStore.getState().groupNodes(1, 3);
    const state = useNodeActivityStore.getState();
    expect(state.groups).toEqual([[3, 1]]);
    expect(JSON.parse(localStorage.getItem('buildmesh.node-groups')!)).toEqual([[3, 1]]);
    expect(activityMemberIds(nodes, ownerships, state.groups)).toEqual({ 3: [3, 1, 2] });
    expect(deriveVisibleNodes(scope('all', nodes, 1, 2, controls), nodes, controls, ownerships, state.groups).map(n => n.id)).toEqual([3]);
    state.activateNode(2, true, 'build');
    expect(useNodeActivityStore.getState().selections[3]).toEqual({ nodeId: 2, utility: true });
    expect(useAgentNodeStore.getState().activeNodeId).toBe(2);
    expect(deriveVisibleNodes(scope('all', nodes, 1, 2, { ...controls, gridSearchQuery: 'Reviewer' }), nodes, { ...controls, gridSearchQuery: 'Reviewer' }, ownerships, state.groups).map(n => n.id)).toEqual([3]);
    const pinnedNodes = nodes.map(n => ({ ...n, is_pinned: n.id === 2 }));
    expect(deriveVisibleNodes(scope('pinned', pinnedNodes, 1, 2, controls), pinnedNodes, controls, ownerships, state.groups).map(n => n.id)).toEqual([3]);
  });

  it('merges groups in insertion order and refuses self, missing, archived and cross-mesh targets', () => {
    const extra = [node(4), node(5), node(6, { mesh_id: 2 }), node(7, { status: 'archived' })];
    useAgentNodeStore.setState({ nodesById: indexAgentNodes([...nodes, ...extra]) });
    const state = useNodeActivityStore.getState();
    state.groupNodes(1, 3);
    state.groupNodes(4, 5);
    state.groupNodes(3, 5);
    expect(useNodeActivityStore.getState().groups).toEqual([[5, 4, 3, 1]]);
    for (const [a, b] of [[1, 2], [1, 99], [1, 6], [7, 1]]) state.groupNodes(a, b);
    expect(useNodeActivityStore.getState().groups).toEqual([[5, 4, 3, 1]]);
  });

  it('ungroups a reviewer with its owner and utilities without closing processes', () => {
    const state = useNodeActivityStore.getState();
    state.groupNodes(1, 3);
    state.activateNode(2, true, 'run');
    state.ungroupNode(2);
    expect(useNodeActivityStore.getState().groups).toEqual([]);
    expect(useNodeActivityStore.getState().utilities[2]).toBe('run');
    expect(activityMemberIds(nodes, ownerships, useNodeActivityStore.getState().groups)).toEqual({ 1: [1, 2], 3: [3] });
    expect(disposeUtility).not.toHaveBeenCalled();
  });

  it('repairs the old card selection when ungrouping a selected source', () => {
    const state = useNodeActivityStore.getState();
    state.groupNodes(1, 3);
    expect(useNodeActivityStore.getState().selections[3]).toEqual({ nodeId: 1, utility: false });
    state.ungroupNode(1);
    expect(useNodeActivityStore.getState().selections[3]).toEqual({ nodeId: 3, utility: false });
    expect(useNodeActivityStore.getState().selections[1]).toEqual({ nodeId: 1, utility: false });
  });

  it('repairs the old card selection when ungrouping a selected reviewer', () => {
    const state = useNodeActivityStore.getState();
    state.groupNodes(1, 3);
    state.activateNode(2);
    expect(useNodeActivityStore.getState().selections[3]).toEqual({ nodeId: 2, utility: false });
    state.ungroupNode(2);
    expect(useNodeActivityStore.getState().selections[3]).toEqual({ nodeId: 3, utility: false });
    expect(useNodeActivityStore.getState().selections[1]).toEqual({ nodeId: 2, utility: false });
  });

  it('prunes deleted IDs from groups and localStorage while preserving empty bootstrap state', () => {
    useNodeActivityStore.setState({ groups: [[3, 1, 99], [2, 4]] });
    localStorage.setItem('buildmesh.node-groups', JSON.stringify([[3, 1, 99], [2, 4]]));
    useNodeActivityStore.getState().prune(new Set([1, 3]));
    expect(useNodeActivityStore.getState().groups).toEqual([[3, 1]]);
    expect(JSON.parse(localStorage.getItem('buildmesh.node-groups')!)).toEqual([[3, 1]]);
    useNodeActivityStore.setState({ groups: [[3, 1]] });
    localStorage.setItem('buildmesh.node-groups', JSON.stringify([[3, 1]]));
    useNodeActivityStore.getState().prune(new Set());
    expect(JSON.parse(localStorage.getItem('buildmesh.node-groups')!)).toEqual([[3, 1]]);
  });

  it('keeps surviving members accessible after the group representative disappears', () => {
    const groups = [[3, 1]];
    const remaining = nodes.filter(n => n.id !== 3);
    expect(activityMemberIds(remaining, ownerships, groups)).toEqual({ 1: [1, 2] });
    expect(activityRootId(2, indexAgentNodes([...remaining, node(3, { status: 'archived' })]), ownerships, groups)).toBe(1);
  });

  it('swaps and inserts grouped cards by the visible representative, not a hidden member', async () => {
    const independent = [node(1), node(2), node(3)];
    useAgentNodeStore.setState({ nodesById: indexAgentNodes(independent), circuitOwnerships: {} });
    useNodeActivityStore.getState().groupNodes(1, 3);
    const visible = () => deriveVisibleNodes(
      scope('all', useAgentNodeStore.getState().getAgentNodes(), 1, 1, controls),
      useAgentNodeStore.getState().getAgentNodes(), controls, {}, useNodeActivityStore.getState().groups,
    ).map(n => n.id);
    expect(visible()).toEqual([2, 3]);
    await useAgentNodeStore.getState().swapAgentNodes(2, 3);
    expect(visible()).toEqual([3, 2]);
    await useAgentNodeStore.getState().reorderAgentNode(3, 3);
    expect(visible()).toEqual([2, 3]);
    expect(activityMemberIds(useAgentNodeStore.getState().getAgentNodes(), {}, useNodeActivityStore.getState().groups)[3]).toEqual([3, 1]);
  });

  it('reconciles delayed circuit ownership before merging and separating groups', () => {
    useAgentNodeStore.setState({ circuitOwnerships: {}, nodesById: indexAgentNodes([...nodes, node(4)]) });
    useNodeActivityStore.getState().groupNodes(3, 2);
    expect(useNodeActivityStore.getState().groups).toEqual([[2, 3]]);
    useAgentNodeStore.setState({ circuitOwnerships: ownerships });
    useNodeActivityStore.getState().groupNodes(1, 4);
    expect(useNodeActivityStore.getState().groups).toEqual([[4, 1, 3]]);
    expect(activityMemberIds([...nodes, node(4)], ownerships, useNodeActivityStore.getState().groups)).toEqual({ 4: [4, 1, 2, 3] });
    useNodeActivityStore.getState().ungroupNode(2);
    expect(useNodeActivityStore.getState().groups).toEqual([[4, 3]]);
  });

  it('labels manual group tabs by name, switches terminals and provides keyboard-accessible ungrouping', async () => {
    useNodeActivityStore.getState().groupNodes(1, 3);
    render(<NodeCard nodeId={3} memberIds={[3, 1, 2]} isActive onActivate={useNodeActivityStore.getState().activateNode} />);
    expect(screen.getByRole('status').textContent).toBe('Running');
    fireEvent.keyDown(screen.getByRole('tab', { name: /^Agent 1/ }), { key: 'ArrowRight' });
    expect(screen.getByLabelText('Agent 2')).toBeTruthy();
    const detach = screen.getByRole('button', { name: 'Move selected node out of group' });
    detach.focus();
    await userEvent.keyboard('{Enter}');
    expect(useNodeActivityStore.getState().groups).toEqual([]);
    expect(useAgentNodeStore.getState().activeNodeId).toBe(2);
  });

  it('does not repeat grouped agent names in the All sessions menu', async () => {
    useNodeActivityStore.getState().groupNodes(1, 3);
    render(<NodeCard nodeId={3} memberIds={[3, 1, 2]} isActive onActivate={useNodeActivityStore.getState().activateNode} />);
    await userEvent.click(screen.getByRole('button', { name: 'All sessions (4)' }));
    const item = screen.getByRole('menuitem', { name: /^Agent 1/ });
    expect(item.textContent).not.toMatch(/Agent 1.*Agent 1/);
    expect(item.textContent).toContain('main');
  });

  it('coordinates entity focus and activity selection at the UI store boundary', () => {
    act(() => useNodeActivityStore.getState().activateNode(2));

    expect(useAgentNodeStore.getState().activeNodeId).toBe(2);
    expect(useNodeActivityStore.getState().selections[1]).toEqual({ nodeId: 2, utility: false });
  });

  it('opens a utility through the same coordinated transition', () => {
    act(() => useNodeActivityStore.getState().activateNode(1, true, 'terminal'));

    expect(useNodeActivityStore.getState().utilities[1]).toBe('terminal');
    expect(useNodeActivityStore.getState().selections[1]).toEqual({ nodeId: 1, utility: true });
    expect(useAgentNodeStore.getState().activeNodeId).toBe(1);
  });

  it('groups reviewers in all/mesh grids and keeps child-only filter and pin matches accessible', () => {
    const pinnedNodes = nodes.map(n => ({ ...n, is_pinned: n.id === 2 }));
    const searching = { ...controls, gridSearchQuery: 'Reviewer' };
    expect(deriveVisibleNodes(scope('all', nodes, 1, 2, controls), nodes, controls, ownerships).map(n => n.id)).toEqual([1, 3]);
    expect(deriveVisibleNodes(scope('mesh', nodes, 1, 2, controls), nodes, controls, ownerships).map(n => n.id)).toEqual([1, 3]);
    expect(deriveVisibleNodes(scope('all', nodes, 1, 2, searching), nodes, searching, ownerships).map(n => n.id)).toEqual([1]);
    expect(deriveVisibleNodes(scope('pinned', pinnedNodes, 1, 2, controls), pinnedNodes, controls, ownerships).map(n => n.id)).toEqual([1]);
  });

  it('leaves orphaned, cross-mesh and cyclic relationships accessible', () => {
    expect(groupActivityNodes([nodes[1]], indexAgentNodes([nodes[1]]), ownerships).map(n => n.id)).toEqual([2]);
    expect(activityRootId(2, indexAgentNodes([node(1, { mesh_id: 9 }), nodes[1]]), ownerships)).toBe(2);
    expect(activityRootId(2, indexAgentNodes([node(1, { status: 'archived' }), nodes[1]]), ownerships)).toBe(2);
    expect(groupActivityNodes(nodes, indexAgentNodes(nodes), { 1: ownership(1, 2), 2: ownership(2, 1) }).map(n => n.id)).toEqual([1, 2, 3]);
  });

  it('offers handover targets with the nodes sharing this activity first', () => {
    // One picker per Mesh: the source itself, another Mesh's agent, and an
    // archived row are never candidates.
    const index = indexAgentNodes([...nodes, node(5, { mesh_id: 2 }), node(6, { status: 'archived' })]);
    expect(handoverTargets(1, index, ownerships)).toEqual({ sameActivity: [nodes[1]], others: [nodes[2]] });
    // The reviewer reaches its implementer the same way, and an unknown source
    // degrades to an empty picker rather than throwing.
    expect(handoverTargets(2, index, ownerships, []).sameActivity.map(n => n.id)).toEqual([1]);
    expect(handoverTargets(99, index, ownerships)).toEqual({ sameActivity: [], others: [] });
    // A hand-made group (not ownership lineage) is one activity too, and both
    // halves come back in the grid's (position, id) order.
    useNodeActivityStore.getState().groupNodes(1, 3);
    const grouped = handoverTargets(1, index, ownerships, useNodeActivityStore.getState().groups);
    expect(grouped.sameActivity.map(n => n.id)).toEqual([2, 3]);
    expect(grouped.others).toEqual([]);
  });

  it('shows actual activity independently of the selected tab and directs controls/focus to the reviewer', () => {
    render(card());
    expect(screen.getByRole('status').textContent).toBe('Reviewing');
    expect(screen.getByRole('tab', { name: /^Implementation/ }).getAttribute('aria-selected')).toBe('true');
    fireEvent.click(screen.getByRole('tab', { name: /^Review.*Reviewer/ }));
    expect(screen.getByLabelText('Agent 2')).toBeTruthy();
    expect(screen.getByText('Controls 2')).toBeTruthy();
    expect(screen.getByText('Title 1')).toBeTruthy();
    expect(useAgentNodeStore.getState().activeNodeId).toBe(2);
    act(() => useAgentNodeStore.setState({ nodesById: { ...useAgentNodeStore.getState().nodesById, 1: node(1, { status: 'running' }) } }));
    expect(screen.getByRole('status').textContent).toBe('Implementing + reviewing');
  });

  it('uses keyboard tabs, remembers selection on remount and follows external node selection', () => {
    const first = render(card());
    fireEvent.keyDown(screen.getByRole('tab', { name: /^Implementation/ }), { key: 'ArrowRight' });
    expect(screen.getByLabelText('Agent 2')).toBeTruthy();
    first.unmount();
    render(card());
    expect(screen.getByLabelText('Agent 2')).toBeTruthy();
    act(() => useAgentNodeStore.getState().setActiveNode(2));
    expect(screen.getByLabelText('Agent 2')).toBeTruthy();
  });

  it('opens a full utility tab, retains it across tab switches/remounts and closes it explicitly', async () => {
    const first = render(card());
    fireEvent.click(screen.getByText('Open terminal'));
    expect(await screen.findByText('terminal output 1')).toBeTruthy();
    expect(screen.queryByLabelText('Agent 1')).toBeNull();
    const terminalTab = screen.getByRole('tab', { name: /Terminal.*Agent 1/ });
    expect(terminalTab.contains(screen.getByRole('button', { name: /Close Terminal/ }))).toBe(true);
    fireEvent.keyDown(terminalTab, { key: 'Delete' });
    expect(screen.queryByRole('tab', { name: /Terminal/ })).toBeNull();
    fireEvent.click(screen.getByText('Open terminal'));
    expect(await screen.findByText('terminal output 1')).toBeTruthy();
    fireEvent.click(screen.getByRole('tab', { name: /^Implementation/ }));
    expect(screen.getByLabelText('Agent 1')).toBeTruthy();
    expect(screen.queryByText('terminal output 1')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: /Close Terminal/ }));
    expect(screen.queryByRole('tab', { name: /Terminal/ })).toBeNull();
    fireEvent.click(screen.getByText('Open terminal'));
    expect(await screen.findByText('terminal output 1')).toBeTruthy();
    fireEvent.click(screen.getByRole('tab', { name: /Terminal.*Agent 1/ }));
    first.unmount();
    render(card());
    expect(await screen.findByText('terminal output 1')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: /Close Terminal/ }));
    expect(screen.queryByRole('tab', { name: /Terminal/ })).toBeNull();
    expect(screen.getByLabelText('Agent 1')).toBeTruthy();
    expect(disposeUtility).toHaveBeenCalledWith(1, 'terminal', false);
  });

  it('keeps the selected reviewer when closing a background utility, and preserves utilities on switching', async () => {
    render(card());
    fireEvent.click(screen.getByText('Open terminal'));
    await screen.findByText('terminal output 1');
    fireEvent.click(screen.getByRole('tab', { name: /^Review.*Reviewer/ }));
    expect(disposeUtility).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: /Close Terminal/ }));
    expect(screen.getByLabelText('Agent 2')).toBeTruthy();
    expect(screen.getByText('Controls 2')).toBeTruthy();
    expect(disposeUtility).toHaveBeenCalledWith(1, 'terminal', false);
  });

  it('reveals background attention and exposes full session names in the session list', () => {
    useAgentNodeStore.setState({ nodesById: { ...useAgentNodeStore.getState().nodesById, 2: node(2, { name: 'Security reviewer', status: 'awaiting_input' }) } });
    render(card());
    fireEvent.click(screen.getByText('Show attention'));
    expect(screen.getByLabelText('Agent 2')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'All sessions (3)' }));
    expect(screen.getByRole('menuitem', { name: /Security reviewer.*awaiting input/ })).toBeTruthy();
    fireEvent.click(screen.getByRole('menuitem', { name: /^Implementation/ }));
    expect(screen.getByLabelText('Agent 1')).toBeTruthy();
  });

  it('focuses the terminal when a session is chosen from All sessions with the pointer', async () => {
    render(card());
    await userEvent.click(screen.getByRole('button', { name: 'All sessions (3)' }));
    await userEvent.click(screen.getByRole('menuitem', { name: /Review.*Reviewer/ }));
    await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
    expect(focusAgentTerminal).toHaveBeenCalledWith(2);
  });

  it('passes repeated external terminal focus requests to the already-active node', () => {
    render(card());
    act(() => useNodeActivityStore.getState().activateNode(1, false, undefined, true));
    expect(focusAgentTerminal).toHaveBeenCalledTimes(1);
    expect(focusAgentTerminal).toHaveBeenLastCalledWith(1);
    act(() => useNodeActivityStore.getState().activateNode(1, false, undefined, true));
    expect(focusAgentTerminal).toHaveBeenCalledTimes(2);
  });

  it('opens the All sessions caret on the selected session, not row 0', async () => {
    // Issue #1720 follow-up — the menu rows paint off the roving
    // activeIndex, so the open caret must be seeded at the selected
    // session (the hook's mount effect would otherwise reset it to
    // row 0 and highlight the wrong row).
    render(card());
    fireEvent.click(screen.getByRole('tab', { name: /^Review.*Reviewer/ }));
    await userEvent.click(screen.getByRole('button', { name: 'All sessions (3)' }));
    const items = screen.getAllByRole('menuitem');
    // The circuit card's Overview leads the list; the caret (focus +
    // highlight) sits on the Review row (index 2), never row 0.
    expect(items[0].textContent).toContain('Overview');
    expect(document.activeElement).toBe(items[2]);
    expect(items[2].className.split(/\s+/)).toContain('bg-bg-selection');
    expect(items[0].className.split(/\s+/)).not.toContain('bg-bg-selection');
    // The committed selection marker agrees with the caret.
    expect(items[2].getAttribute('aria-current')).toBe('true');
    expect(items[0].getAttribute('aria-current')).toBeNull();
  });

  it('moves the All sessions caret to the hovered row — one highlight at any time', async () => {
    // Issue #1720 follow-up — hover joins the keyboard's single caret
    // (focus + index move together); a second row must never light up.
    render(card());
    fireEvent.click(screen.getByRole('tab', { name: /^Review.*Reviewer/ }));
    await userEvent.click(screen.getByRole('button', { name: 'All sessions (3)' }));
    const items = screen.getAllByRole('menuitem');
    // Opened on the Review row; hover the Implementation row.
    expect(items[2].className.split(/\s+/)).toContain('bg-bg-selection');
    fireEvent.mouseEnter(items[1]);
    expect(document.activeElement).toBe(items[1]);
    expect(items[1].className.split(/\s+/)).toContain('bg-bg-selection');
    expect(items[2].className.split(/\s+/)).not.toContain('bg-bg-selection');
    // No CSS hover paint on any row — hover moves the caret instead.
    for (const item of items) {
      expect(item.className.split(/\s+/)).not.toContain('hover:bg-bg-card-hover');
    }
  });

  it('keeps tab focus for keyboard activation from All sessions', async () => {
    render(card());
    await userEvent.click(screen.getByRole('button', { name: 'All sessions (3)' }));
    const reviewer = screen.getByRole('menuitem', { name: /Review.*Reviewer/ });
    reviewer.focus();
    act(() => {
      reviewer.focus();
      fireEvent.click(reviewer, { detail: 0 });
    });
    await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
    expect(focusAgentTerminal).not.toHaveBeenCalled();
    expect(document.activeElement).toBe(screen.getByRole('tab', { name: /Review.*Reviewer/ }));
  });

  it('does not allocate tabs for a standalone agent without a utility', () => {
    // No Circuit Run either: a circuit card always carries its Overview tab.
    useAgentNodeStore.setState({ circuitOwnerships: {} });
    render(<NodeCard nodeId={1} isActive onActivate={() => {}} />);
    expect(screen.queryByRole('tablist')).toBeNull();
    expect(screen.getByLabelText('Agent 1')).toBeTruthy();
  });

  it('toggles the session list closed with a second pointer click', async () => {
    render(card());
    const trigger = screen.getByRole('button', { name: 'All sessions (3)' });
    await userEvent.click(trigger);
    expect(screen.getByRole('menu', { name: 'All sessions' })).toBeTruthy();
    await userEvent.click(trigger);
    expect(screen.queryByRole('menu', { name: 'All sessions' })).toBeNull();
  });

  it('returns to the implementation when a reviewer is retired and accepts its replacement', () => {
    render(card());
    fireEvent.click(screen.getByRole('tab', { name: /^Review.*Reviewer/ }));
    act(() => useAgentNodeStore.setState({ nodeIds: [1, 3], nodesById: { 1: nodes[0], 3: nodes[2] }, activeNodeId: null }));
    expect(screen.getByLabelText('Agent 1')).toBeTruthy();
    expect(screen.queryByRole('tab', { name: /^Review/ })).toBeNull();
    act(() => useAgentNodeStore.setState({ nodeIds: [1, 3, 4], nodesById: { 1: nodes[0], 3: nodes[2], 4: node(4) },
      circuitOwnerships: { ...ownerships, 4: ownership(4, 1) } }));
    fireEvent.click(screen.getByRole('tab', { name: /Review.*Agent 4/ }));
    expect(screen.getByLabelText('Agent 4')).toBeTruthy();
  });

  it('reveals the same awaiting agent from a utility tab through the attention shortcut', async () => {
    useAgentNodeStore.setState({ nodesById: { ...useAgentNodeStore.getState().nodesById, 1: node(1, { status: 'awaiting_input' }) } });
    render(card());
    fireEvent.click(screen.getByText('Open terminal'));
    expect(await screen.findByText('terminal output 1')).toBeTruthy();
    act(() => { expect(jumpToNextAwaitingNode()).toBe(1); });
    expect(screen.getByLabelText('Agent 1')).toBeTruthy();
    expect(screen.queryByText('terminal output 1')).toBeNull();
  });
});
