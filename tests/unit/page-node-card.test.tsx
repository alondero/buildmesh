import { beforeEach, describe, expect, it, vi } from 'vitest';
import { act, render, screen } from '@testing-library/react';
import type { AgentNode } from '../../src/types/generated/AgentNode';

vi.mock('@dnd-kit/core', () => ({
  useDraggable: () => ({ setNodeRef: vi.fn(), listeners: {}, attributes: {}, isDragging: false }),
  useDroppable: () => ({ setNodeRef: vi.fn() }),
}));
vi.mock('../../src/components/Terminal/Terminal', () => ({ AgentTerminal: () => <div data-testid="agent-terminal" /> }));
vi.mock('../../src/components/Terminal/BuildRunTerminal', () => ({ BuildRunTerminal: () => <div data-testid="build-run-terminal" /> }));
vi.mock('../../src/components/Browser/BrowserPane', () => ({ BrowserPane: () => <div data-testid="browser-pane" /> }));
vi.mock('../../src/components/AgentNodeView/GridNodeHeader', () => ({ GridNodeHeader: () => null }));
vi.mock('../../src/components/AgentNodeView/nodeDrag', () => ({ NodeDropCue: () => null }));
vi.mock('../../src/stores/meshSetupProposalStore', () => ({ usePendingMeshSetupChanges: () => 0 }));

import { NodeCard } from '../../src/components/AgentNodeView/NodeCard';
import { useAgentNodeStore } from '../../src/stores/agentNodeStore';
import { useBrowserStore } from '../../src/stores/browserStore';
import { useNodeActivityStore } from '../../src/stores/nodeActivityStore';

function show(patch: Partial<AgentNode>, page: boolean) {
  const node = { id: 5, mesh_id: 1, name: 'Docs', path: '/a', branch: 'main', env: 'windows', provider: 'terminal',
    status: 'idle', created_at: '', use_worktree: false, position: 0, ...patch } as AgentNode;
  useAgentNodeStore.setState({ nodesById: { 5: node }, nodeIds: [5], activeNodeId: 5 });
  useBrowserStore.getState().put(5, 'https://example.com/', page);
  render(<NodeCard nodeId={5} isActive onActivate={vi.fn()} />);
}

describe('page node card', () => {
  beforeEach(() => {
    localStorage.clear();
    useBrowserStore.setState({ tabs: {}, pageNodeIds: [] });
    useNodeActivityStore.setState({ selections: {}, utilities: {}, groups: [] });
  });

  it('shows only the page, with nothing selected as after a restart', async () => {
    show({}, true);
    expect(await screen.findByTestId('browser-pane')).toBeTruthy();
    expect(screen.queryByTestId('agent-terminal')).toBeNull();
    expect(screen.queryByRole('tab')).toBeNull();
  });

  it('keeps the page when the node itself is selected', async () => {
    show({}, true);
    act(() => useNodeActivityStore.getState().activateNode(5, false, undefined, true));
    expect(await screen.findByTestId('browser-pane')).toBeTruthy();
    expect(screen.queryByTestId('agent-terminal')).toBeNull();
  });

  it('puts a build terminal beside the page and returns to the page when it closes', async () => {
    show({}, true);
    act(() => useNodeActivityStore.getState().openUtility(5, 5, 'terminal'));
    expect(await screen.findByTestId('build-run-terminal')).toBeTruthy();
    expect(screen.getAllByRole('tab').map(tab => tab.textContent)).toEqual(['Terminal×', 'example.com']);
    act(() => useNodeActivityStore.getState().closeUtility(5, 5));
    expect(await screen.findByTestId('browser-pane')).toBeTruthy();
    expect(screen.queryByTestId('agent-terminal')).toBeNull();
  });

  it('shows the terminal again once a shell is running', () => {
    show({}, true);
    act(() => useBrowserStore.getState().clearPageNodes([5]));
    expect(screen.getByTestId('agent-terminal')).toBeTruthy();
    expect(screen.getAllByRole('tab')).toHaveLength(2);
  });

  it('keeps the agent tab on an ordinary node with a Browser tab', () => {
    show({ provider: 'anthropic' }, false);
    expect(screen.getByTestId('agent-terminal')).toBeTruthy();
    expect(screen.getAllByRole('tab')).toHaveLength(2);
  });
});
