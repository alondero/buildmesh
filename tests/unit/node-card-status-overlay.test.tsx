import { describe, it, expect, beforeEach, vi } from 'vitest';
import { act, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';

const { focusNodeMock, apiSpawnAgentMock } = vi.hoisted(() => ({
  focusNodeMock: vi.fn(),
  apiSpawnAgentMock: vi.fn(),
}));

vi.mock('@dnd-kit/core', () => ({
  useDraggable: () => ({ setNodeRef: vi.fn(), listeners: {}, attributes: {}, isDragging: false }),
  useDroppable: () => ({ setNodeRef: vi.fn() }),
}));
vi.mock('../../src/components/Terminal/Terminal', () => ({
  AgentTerminal: () => <div data-testid="agent-terminal" />,
}));
vi.mock('../../src/components/Terminal/BuildRunTerminal', () => ({
  BuildRunTerminal: () => <div data-testid="build-run-terminal" />,
}));
vi.mock('../../src/components/AgentNodeView/GridNodeHeader', () => ({
  GridNodeHeader: () => <div data-testid="grid-node-header" />,
}));
vi.mock('../../src/components/AgentNodeView/nodeDrag', () => ({
  NodeDropCue: () => null,
}));
vi.mock('../../src/lib/navigation', () => ({
  focusNode: focusNodeMock,
}));
vi.mock('../../src/lib/tauri/agent', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/lib/tauri/agent')>();
  return {
    ...actual,
    spawnAgent: apiSpawnAgentMock,
  };
});

import { NodeCard } from '../../src/components/AgentNodeView/NodeCard';
import { useAgentNodeStore } from '../../src/stores/agentNodeStore';
import type { AgentNode } from '../../src/types/generated/AgentNode';

const realSpawnAgent = useAgentNodeStore.getState().spawnAgent;
const realRestartFreshAgent = useAgentNodeStore.getState().restartFreshAgent;

function makeNode(overrides: Partial<AgentNode> = {}): AgentNode {
  return {
    id: 5,
    mesh_id: 1,
    name: 'bold-keen-brook',
    path: '/a',
    branch: 'main',
    env: 'windows',
    provider: 'anthropic',
    status: 'idle',
    created_at: '',
    use_worktree: true,
    position: 0,
    ...overrides,
  };
}

function renderCard(node: AgentNode, nodeErrors: Record<number, string> = {}) {
  useAgentNodeStore.setState({
    nodesById: { [node.id]: node },
    nodeIds: [node.id],
    nodeErrors,
  });
  return render(<NodeCard nodeId={node.id} isActive={false} onActivate={vi.fn()} />);
}

describe('NodeCard status overlay', () => {
  const spawnAgentSpy = vi.fn(async () => {});
  const restartFreshAgentSpy = vi.fn(async () => {});

  beforeEach(() => {
    useAgentNodeStore.setState({
      nodesById: {},
      nodeIds: [],
      activeNodeId: null,
      loading: false,
      error: null,
      nodeErrors: {},
      closingNodeIds: new Set(),
      semanticTurns: {},
      spawnAgent: spawnAgentSpy,
      restartFreshAgent: restartFreshAgentSpy,
    });
    vi.clearAllMocks();
  });

  it('does not render an overlay for running or idle nodes', () => {
    const { rerender } = renderCard(makeNode({ id: 5, status: 'running' }));
    expect(screen.queryByTestId('node-terminal-overlay')).toBeNull();
    expect(screen.getByTestId('agent-terminal')).toBeTruthy();

    act(() => {
      useAgentNodeStore.setState({ nodesById: { 5: makeNode({ id: 5, status: 'idle' }) } });
    });
    rerender(<NodeCard nodeId={5} isActive={false} onActivate={vi.fn()} />);
    expect(screen.queryByTestId('node-terminal-overlay')).toBeNull();
  });

  it('renders error overlay with captured failure message while keeping terminal mounted', async () => {
    const user = userEvent.setup();
    renderCard(makeNode({ id: 5, status: 'error', cli_session_id: null }), {
      5: 'claude binary not found on PATH',
    });

    expect(screen.getByTestId('agent-terminal')).toBeTruthy();
    const overlay = screen.getByTestId('node-terminal-overlay');
    expect(overlay).toBeTruthy();
    expect(screen.getByText('Agent failed to start')).toBeTruthy();
    expect(screen.getByText('claude binary not found on PATH')).toBeTruthy();

    await user.click(screen.getByRole('button', { name: 'Retry' }));
    expect(spawnAgentSpy).toHaveBeenCalledWith(5, 'anthropic');

    await user.click(screen.getByRole('button', { name: 'Node details' }));
    expect(focusNodeMock).toHaveBeenCalledWith(5, { probeTab: 'properties' });
  });

  it('distinguishes resumable vs non-resumable suspended nodes', async () => {
    const user = userEvent.setup();
    const { rerender } = renderCard(
      makeNode({ id: 5, status: 'suspended', cli_session_id: 'sess-123' }),
    );

    expect(screen.getByText('Session suspended')).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Resume' })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Start fresh' })).toBeTruthy();

    await user.click(screen.getByRole('button', { name: 'Resume' }));
    expect(spawnAgentSpy).toHaveBeenCalledWith(5, 'anthropic');

    act(() => {
      useAgentNodeStore.setState({
        nodesById: { 5: makeNode({ id: 5, status: 'suspended', cli_session_id: null }) },
      });
    });
    rerender(<NodeCard nodeId={5} isActive={false} onActivate={vi.fn()} />);

    expect(screen.queryByRole('button', { name: 'Resume' })).toBeNull();
    await user.click(screen.getByRole('button', { name: 'Start fresh' }));
    expect(restartFreshAgentSpy).toHaveBeenCalledWith(5);
  });

  it('renders lost state with Start fresh and Node details', async () => {
    const user = userEvent.setup();
    renderCard(makeNode({ id: 5, status: 'lost', cli_session_id: null }));

    expect(screen.getByText('Session lost')).toBeTruthy();
    await user.click(screen.getByRole('button', { name: 'Start fresh' }));
    expect(restartFreshAgentSpy).toHaveBeenCalledWith(5);
  });

  it('allows dismissing the overlay to inspect the terminal underneath', async () => {
    const user = userEvent.setup();
    renderCard(makeNode({ id: 5, status: 'error' }), { 5: 'Exited with code 1' });

    expect(screen.getByTestId('node-terminal-overlay')).toBeTruthy();
    await user.click(screen.getByRole('button', { name: 'Show terminal' }));
    expect(screen.queryByTestId('node-terminal-overlay')).toBeNull();
    expect(screen.getByTestId('agent-terminal')).toBeTruthy();
  });

  it('hides status overlay while node is closing', () => {
    useAgentNodeStore.setState({ closingNodeIds: new Set([5]) });
    renderCard(makeNode({ id: 5, status: 'error' }), { 5: 'Exited with code 1' });

    expect(screen.getByText('Closing…')).toBeTruthy();
    expect(screen.queryByTestId('node-terminal-overlay')).toBeNull();
  });

  it('re-shows overlay on a new error after the node leaves and re-enters overlay state', async () => {
    const user = userEvent.setup();
    renderCard(makeNode({ id: 5, status: 'error' }), { 5: 'First error' });

    await user.click(screen.getByRole('button', { name: 'Show terminal' }));
    expect(screen.queryByTestId('node-terminal-overlay')).toBeNull();

    act(() => {
      useAgentNodeStore.setState({
        nodesById: { 5: makeNode({ id: 5, status: 'spawning' }) },
      });
    });
    expect(screen.queryByTestId('node-terminal-overlay')).toBeNull();

    act(() => {
      useAgentNodeStore.setState({
        nodesById: { 5: makeNode({ id: 5, status: 'error' }) },
        nodeErrors: { 5: 'Second error' },
      });
    });
    expect(screen.getByTestId('node-terminal-overlay')).toBeTruthy();
    expect(screen.getByText('Second error')).toBeTruthy();
  });

  it('transitions lost node through spawning to error and records nodeErrors on restart failure', async () => {
    apiSpawnAgentMock.mockRejectedValueOnce(new Error('binary missing'));
    useAgentNodeStore.setState({
      nodesById: { 5: makeNode({ id: 5, status: 'lost', cli_session_id: null }) },
      nodeIds: [5],
      spawnAgent: realSpawnAgent,
      restartFreshAgent: realRestartFreshAgent,
    });

    await expect(useAgentNodeStore.getState().restartFreshAgent(5)).rejects.toThrow('binary missing');
    const state = useAgentNodeStore.getState();
    expect(state.nodesById[5]?.status).toBe('error');
    expect(state.nodeErrors[5]).toContain('binary missing');
  });
});
