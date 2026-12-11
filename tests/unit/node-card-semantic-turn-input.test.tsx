import { createEvent, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { seedAgentNodes } from './helpers/seedAgentNodes';

vi.mock('@dnd-kit/core', () => ({
  useDraggable: () => ({ setNodeRef: vi.fn(), listeners: {}, attributes: {}, isDragging: false }),
  useDroppable: () => ({ setNodeRef: vi.fn() }),
}));
vi.mock('../../src/components/Terminal/Terminal', () => ({
  AgentTerminal: () => (
    <div data-testid="agent-terminal">
      <textarea className="xterm-helper-textarea" data-testid="xterm-helper-textarea" />
    </div>
  ),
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

import { NodeCard } from '../../src/components/AgentNodeView/NodeCard';
import { useAgentNodeStore } from '../../src/stores/agentNodeStore';
import type { AgentNode } from '../../src/types/generated/AgentNode';

const originalWriteToAgent = useAgentNodeStore.getState().writeToAgent;
const originalClearAttention = useAgentNodeStore.getState().clearAttention;

function makeNode(overrides: Partial<AgentNode> = {}): AgentNode {
  return {
    id: 5,
    mesh_id: 1,
    name: 'bold-keen-brook',
    path: '/a',
    branch: 'main',
    env: 'windows',
    provider: 'anthropic',
    status: 'awaiting_input',
    created_at: '',
    use_worktree: true,
    position: 0,
    ...overrides,
  };
}

function renderCard(kind: 'permission_request' | 'turn_finished') {
  const node = makeNode();
  seedAgentNodes([node], node.id);
  useAgentNodeStore.setState({
    semanticTurns: {
      [node.id]: { node_id: node.id, kind, description: 'Allow edit: src/lib/auth.ts' },
    },
  });
  render(<NodeCard nodeId={node.id} isActive onActivate={vi.fn()} />);
  return node.id;
}

function keyDownOnXterm(key: string): KeyboardEvent {
  const textarea = screen.getByTestId('xterm-helper-textarea');
  textarea.focus();
  const event = createEvent.keyDown(textarea, { key });
  fireEvent(textarea, event);
  return event as KeyboardEvent;
}

describe('NodeCard semantic turn terminal input', () => {
  const writeToAgent = vi.fn(async () => undefined);
  const clearAttention = vi.fn(async () => undefined);

  beforeEach(() => {
    useAgentNodeStore.setState({
      nodesById: {},
      nodeIds: [],
      activeNodeId: null,
      semanticTurns: {},
      writeToAgent,
      clearAttention,
    });
    vi.clearAllMocks();
  });

  afterEach(() => {
    useAgentNodeStore.setState({
      writeToAgent: originalWriteToAgent,
      clearAttention: originalClearAttention,
    });
  });

  it.each(['y', 'n', 'Enter'])('passes bare %s through to the focused xterm', (key) => {
    renderCard('permission_request');

    const event = keyDownOnXterm(key);

    expect(event.defaultPrevented).toBe(false);
    expect(writeToAgent).not.toHaveBeenCalled();
    expect(clearAttention).not.toHaveBeenCalled();
  });

  it('passes bare Enter through to the focused xterm after a finished turn', () => {
    renderCard('turn_finished');

    const event = keyDownOnXterm('Enter');

    expect(event.defaultPrevented).toBe(false);
    expect(writeToAgent).not.toHaveBeenCalled();
    expect(clearAttention).not.toHaveBeenCalled();
  });
});
