import { beforeEach, describe, expect, it, vi } from 'vitest';
import { act, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';

const { apiSpawnAgentMock, apiRegenerateMock, listAgentNodesMock } = vi.hoisted(() => ({
  apiSpawnAgentMock: vi.fn(),
  apiRegenerateMock: vi.fn(),
  listAgentNodesMock: vi.fn(),
}));

vi.mock('@dnd-kit/core', () => ({
  useDraggable: () => ({ setNodeRef: vi.fn(), listeners: {}, attributes: {}, isDragging: false }),
  useDroppable: () => ({ setNodeRef: vi.fn() }),
}));
vi.mock('../../src/components/Terminal/Terminal', () => ({
  AgentTerminal: () => <div data-testid="agent-terminal" />,
}));
vi.mock('../../src/components/Terminal/BuildRunTerminal', () => ({ BuildRunTerminal: () => null }));
vi.mock('../../src/components/AgentNodeView/GridNodeHeader', () => ({ GridNodeHeader: () => null }));
vi.mock('../../src/components/AgentNodeView/nodeDrag', () => ({ NodeDropCue: () => null }));
vi.mock('../../src/lib/navigation', () => ({ focusNode: vi.fn() }));
vi.mock('../../src/lib/tauri/agent', async (importOriginal) => ({
  ...await importOriginal<typeof import('../../src/lib/tauri/agent')>(),
  spawnAgent: apiSpawnAgentMock,
  regenerateAgentNode: apiRegenerateMock,
}));
vi.mock('../../src/lib/tauri/agentNode', async (importOriginal) => ({
  ...await importOriginal<typeof import('../../src/lib/tauri/agentNode')>(),
  listAgentNodes: listAgentNodesMock,
}));

import { NodeCard } from '../../src/components/AgentNodeView/NodeCard';
import { useAgentNodeStore } from '../../src/stores/agentNodeStore';
import type { AgentNode } from '../../src/types/generated/AgentNode';

const SESSION = 'session_01AbCdEfGhJkLmNpQrStUvWx';
let nextId = 100;

function cloudNode(overrides: Partial<AgentNode> = {}): AgentNode {
  return {
    id: nextId++, mesh_id: 1, name: 'bold-keen-brook', path: '/a', branch: 'main', env: 'windows',
    provider: 'claude-cloud', status: 'idle', created_at: '', use_worktree: false, position: 0,
    ...overrides,
  };
}

function renderNode(node: AgentNode) {
  listAgentNodesMock.mockImplementation(async () => Object.values(useAgentNodeStore.getState().nodesById));
  useAgentNodeStore.setState({
    nodesById: { [node.id]: node }, nodeIds: [node.id], activeNodeId: node.id, nodeErrors: {}, taskRequests: {},
  });
  return render(<NodeCard nodeId={node.id} isActive onActivate={vi.fn()} />);
}

const launch = (node: AgentNode) => act(() => useAgentNodeStore.getState().spawnAgent(node.id, node.provider, 30, 100));

describe('a Claude Cloud node that has no task', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    apiSpawnAgentMock.mockResolvedValue(undefined);
  });

  it('asks for the task instead of launching, then launches with what was typed', async () => {
    const user = userEvent.setup();
    const node = cloudNode();
    renderNode(node);
    await launch(node);

    expect(apiSpawnAgentMock).not.toHaveBeenCalled();
    expect(useAgentNodeStore.getState().nodesById[node.id].status).toBe('idle');
    const task = screen.getByRole('textbox', { name: 'Task' });
    expect(document.activeElement).toBe(task);
    expect(screen.getByRole('button', { name: 'Start' })).toHaveProperty('disabled', true);
    expect(screen.queryByRole('button', { name: 'Cancel' })).toBeNull();

    await user.type(task, '  Fix the flaky test ');
    await user.click(screen.getByRole('button', { name: 'Start' }));

    expect(apiSpawnAgentMock).toHaveBeenCalledTimes(1);
    expect(apiSpawnAgentMock.mock.calls[0][0]).toMatchObject({
      sessionId: node.id, provider: 'claude-cloud',
      intent: { type: 'loop', initial_prompt: 'Fix the flaky test' },
    });
    expect(screen.queryByTestId('node-task-card')).toBeNull();
  });

  it('starts from the keyboard and never sends a blank task', async () => {
    const user = userEvent.setup();
    const node = cloudNode();
    renderNode(node);
    await launch(node);

    await user.keyboard('   {Control>}{Enter}{/Control}');
    expect(apiSpawnAgentMock).not.toHaveBeenCalled();
    await user.keyboard('Ship it{Control>}{Enter}{/Control}');
    expect(apiSpawnAgentMock.mock.calls[0][0].intent).toEqual({ type: 'loop', initial_prompt: 'Ship it' });
  });

  it('keeps the typed task when the launch fails', async () => {
    const user = userEvent.setup();
    const node = cloudNode();
    renderNode(node);
    await launch(node);
    apiSpawnAgentMock.mockRejectedValueOnce(new Error('claude binary not found on PATH'));

    await user.type(screen.getByRole('textbox', { name: 'Task' }), 'Ship it');
    await user.click(screen.getByRole('button', { name: 'Start' }));
    expect(await screen.findByText('claude binary not found on PATH')).toBeTruthy();

    await user.click(screen.getByRole('button', { name: 'Retry' }));
    expect(screen.getByRole('textbox', { name: 'Task' })).toHaveProperty('value', 'Ship it');
  });

  it('asks for the task after another harness is regenerated as Claude Cloud', async () => {
    const node = cloudNode({ provider: 'anthropic', cli_session_id: 'a53dd36f-e703-4f27-9356-8e523472d94e' });
    renderNode(node);
    apiRegenerateMock.mockResolvedValue(undefined);
    listAgentNodesMock.mockResolvedValue([{ ...node, provider: 'claude-cloud', cli_session_id: null }]);

    await act(() => useAgentNodeStore.getState().regenerateAgentNode(node.id, 'claude-cloud'));

    expect(screen.getByTestId('node-task-card')).toBeTruthy();
    expect(apiSpawnAgentMock).not.toHaveBeenCalled();
  });

  it.each(['event', 'fetch'])('stops asking once the node is started elsewhere, seen by %s', async (source) => {
    const node = cloudNode();
    renderNode(node);
    await launch(node);
    const store = useAgentNodeStore.getState();
    if (source === 'event') act(() => store.patchAgentNode(node.id, { status: 'running' }));
    else {
      listAgentNodesMock.mockResolvedValue([{ ...node, status: 'running' }]);
      await act(() => store.fetchAgentNodes());
    }
    act(() => store.patchAgentNode(node.id, { status: 'suspended', cli_session_id: SESSION }));

    expect(screen.queryByTestId('node-task-card')).toBeNull();
    expect(screen.getByRole('link', { name: /Open on claude\.ai/ })).toBeTruthy();
  });

  it('leaves a harness that starts without a task alone', async () => {
    const node = cloudNode({ provider: 'anthropic' });
    renderNode(node);
    await launch(node);
    expect(apiSpawnAgentMock.mock.calls[0][0].intent).toEqual({ type: 'fresh' });
    expect(screen.queryByTestId('node-task-card')).toBeNull();
  });
});

describe('a Claude Cloud node that has a session', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    apiSpawnAgentMock.mockResolvedValue(undefined);
  });

  it.each(['suspended', 'error'] as const)('links to the session on claude.ai when %s', (status) => {
    renderNode(cloudNode({ status, cli_session_id: SESSION }));
    expect(screen.getByRole('link', { name: /Open on claude\.ai/ }).getAttribute('href'))
      .toBe(`https://claude.ai/code/${SESSION}`);
  });

  it('offers no link for a local harness', () => {
    renderNode(cloudNode({ provider: 'anthropic', status: 'suspended', cli_session_id: SESSION }));
    expect(screen.queryByRole('link')).toBeNull();
  });

  it('resumes the session without asking for a task', async () => {
    const user = userEvent.setup();
    renderNode(cloudNode({ status: 'suspended', cli_session_id: SESSION }));
    await user.click(screen.getByRole('button', { name: 'Resume' }));
    expect(apiSpawnAgentMock.mock.calls[0][0].intent).toEqual({ type: 'resume' });
  });

  it('keeps the typed task when Start fresh fails', async () => {
    const user = userEvent.setup();
    const node = cloudNode({ status: 'suspended', cli_session_id: SESSION });
    renderNode(node);
    apiSpawnAgentMock.mockRejectedValueOnce(new Error('claude binary not found on PATH'));
    await user.click(screen.getByRole('button', { name: 'Start fresh' }));
    await user.type(screen.getByRole('textbox', { name: 'Task' }), 'Ship it');
    await user.click(screen.getByRole('button', { name: 'Start' }));

    await user.click(await screen.findByRole('button', { name: 'Start fresh' }));
    expect(screen.getByRole('textbox', { name: 'Task' })).toHaveProperty('value', 'Ship it');
  });

  it('does not offer the previous task again on Start fresh', async () => {
    const user = userEvent.setup();
    const node = cloudNode();
    renderNode(node);
    await launch(node);
    await user.type(screen.getByRole('textbox', { name: 'Task' }), 'Ship it');
    await user.click(screen.getByRole('button', { name: 'Start' }));
    act(() => useAgentNodeStore.getState().patchAgentNode(node.id, { status: 'suspended', cli_session_id: SESSION }));

    await user.click(screen.getByRole('button', { name: 'Start fresh' }));
    expect(screen.getByRole('textbox', { name: 'Task' })).toHaveProperty('value', '');
  });

  it('asks for a new task on Start fresh, and Cancel keeps the session', async () => {
    const user = userEvent.setup();
    const node = cloudNode({ status: 'suspended', cli_session_id: SESSION });
    renderNode(node);
    await user.click(screen.getByRole('button', { name: 'Start fresh' }));
    expect(screen.getByTestId('node-task-card')).toBeTruthy();
    expect(screen.queryByTestId('node-terminal-overlay')).toBeNull();

    await user.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(screen.getByTestId('node-terminal-overlay')).toBeTruthy();
    expect(apiSpawnAgentMock).not.toHaveBeenCalled();
    expect(useAgentNodeStore.getState().nodesById[node.id].cli_session_id).toBe(SESSION);
  });
});
