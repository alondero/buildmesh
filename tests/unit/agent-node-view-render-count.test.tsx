import { describe, it, expect, beforeEach, vi } from 'vitest';
import { act, render } from '@testing-library/react';
import { useAgentNodeStore } from '../../src/stores/agentNodeStore';
import { useMeshStore } from '../../src/stores/meshStore';
import { useUIStore } from '../../src/stores/uiStore';
import type { AgentNode } from '../../src/types/generated/AgentNode';

const nodeCardRenders = vi.hoisted(() => ({ count: 0 }));

vi.mock('../../src/components/AgentNodeView/NodeCard', () => ({
  NodeCard: ({ nodeId }: { nodeId: number }) => {
    nodeCardRenders.count += 1;
    const node = useAgentNodeStore.getState().nodesById[nodeId];
    if (!node) return null;
    return <div data-testid="grid-node" data-node-id={node.id}>{node.name}</div>;
  },
}));

vi.mock('../../src/components/AgentNodeView/GridSplitter', () => ({
  GridSplitter: ({ nodes }: { nodes: AgentNode[] }) => (
    <div>
      {nodes.map((node) => (
        <span key={node.id} data-testid="grid-node" data-node-id={node.id}>{node.name}</span>
      ))}
    </div>
  ),
}));

vi.mock('../../src/hooks/useProviderList', () => ({
  useProviderReadiness: () => ({ status: 'loaded', error: null }),
  retryProviderList: () => undefined,
  useProviderList: () => [],
  __resetSharedProviderListForTests: () => undefined,
}));

import { AgentNodeView } from '../../src/components/AgentNodeView/AgentNodeView';
import { seedAgentNodes } from './helpers/seedAgentNodes';

function makeNode(overrides: Partial<AgentNode>): AgentNode {
  return {
    id: 1,
    mesh_id: 1,
    name: 'Alpha',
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
    signal_health: 'healthy',
    position: 0,
    created_at: '2026-01-01T00:00:00Z',
    ...overrides,
  } as AgentNode;
}

beforeEach(() => {
  seedAgentNodes([
    makeNode({ id: 1, name: 'Active', position: 0 }),
    makeNode({ id: 2, name: 'Idle elsewhere', position: 1, signal_health: 'unavailable' }),
  ], 1);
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
    activeCircuitEditorId: null,
  });
});

describe('AgentNodeView render count (issue #3141)', () => {
  it('does not re-render for a no-change lifecycle patch on a non-active node', () => {
    render(<AgentNodeView />);
    const rendersAfterMount = nodeCardRenders.count;
    expect(rendersAfterMount).toBeGreaterThan(0);

    act(() => {
      useAgentNodeStore.getState().patchAgentNode(2, { signal_health: 'unavailable' });
    });

    expect(nodeCardRenders.count).toBe(rendersAfterMount);
  });

  it('does re-render when a node actually changes', () => {
    render(<AgentNodeView />);
    const rendersAfterMount = nodeCardRenders.count;

    act(() => {
      useAgentNodeStore.getState().patchAgentNode(2, { status: 'idle' });
    });

    expect(nodeCardRenders.count).toBeGreaterThan(rendersAfterMount);
  });
});
