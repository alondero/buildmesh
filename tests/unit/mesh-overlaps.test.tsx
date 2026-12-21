import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, waitFor, fireEvent } from '@testing-library/react';
import { invoke } from '@tauri-apps/api/core';
import { DndContext } from '@dnd-kit/core';
import { SortableContext } from '@dnd-kit/sortable';
import { MeshOverlapsTab } from '../../src/components/Probe/MeshOverlapsTab';
import { MeshItem } from '../../src/components/Sidebar/MeshItem';
import { useMeshStore } from '../../src/stores/meshStore';
import { useUIStore } from '../../src/stores/uiStore';
import { useAgentNodeStore } from '../../src/stores/agentNodeStore';
import { resetPathInvalidatedCacheForTests } from '../../src/lib/pathInvalidatedCache';
import { nodeOverlapMarker } from '../../src/lib/meshOverlap';
import type { Mesh } from '../../src/types/generated/Mesh';
import type { AgentNode } from '../../src/types/generated/AgentNode';
import type { MeshOverlapReport } from '../../src/types/generated/MeshOverlapReport';
import type { SpawnOption } from '../../src/lib/groups';
import type { NodeActivityCluster } from '../../src/lib/nodeActivities';

const MESH: Mesh = {
  id: 1,
  name: 'demo',
  path: '/repo',
  layout: 'grid',
  position: 0,
  created_at: '2026-01-01',
  scratchpad: '',
  sandbox: false,
  custom_commands: [],
  base_ref: 'origin/main',
};

function makeNode(overrides: Partial<AgentNode> = {}): AgentNode {
  return {
    id: 1,
    mesh_id: MESH.id,
    name: 'node-a',
    path: '/repo',
    branch: 'main',
    env: 'windows',
    provider: 'anthropic',
    status: 'running',
    use_worktree: true,
    created_at: '2026-01-01',
    ...overrides,
  };
}

const PROVIDERS: SpawnOption[] = [
  {
    id: 'anthropic',
    label: 'Anthropic',
    color: 'bg-blue-500',
    icon: 'A',
    harness_id: 'anthropic',
    provider_id: null,
    is_proxied: false,
    group_key: 'anthropic',
  },
];

function reportFixture(): MeshOverlapReport {
  return {
    mesh_id: 1,
    base_ref: 'origin/main',
    base_ref_available: true,
    nodes: [
      {
        node_id: 1,
        node_name: 'node-a',
        changed_files: 3,
        listed_files: 3,
        window_truncated: false,
        overlaps: true,
        stale_base: true,
        base_commits_behind: 2,
        conflicts_with_base: true,
        error: null,
      },
      {
        node_id: 2,
        node_name: 'node-b',
        changed_files: 2,
        listed_files: 2,
        window_truncated: false,
        overlaps: true,
        stale_base: false,
        base_commits_behind: 0,
        conflicts_with_base: false,
        error: null,
      },
      {
        node_id: 3,
        node_name: 'node-c',
        changed_files: 1200,
        listed_files: 1000,
        window_truncated: true,
        overlaps: false,
        stale_base: false,
        base_commits_behind: 0,
        conflicts_with_base: false,
        error: null,
      },
    ],
    files: [{ path: 'src/shared.ts', node_ids: [1, 2] }],
    pairs: [{ node_a_id: 1, node_b_id: 2, shared_paths: ['src/shared.ts'] }],
  };
}

function loneCluster(node: AgentNode): NodeActivityCluster {
  return { root: node, members: [node], paired: false, handGrouped: false };
}

describe('MeshOverlapsTab', () => {
  beforeEach(() => {
    vi.mocked(invoke).mockReset();
    vi.mocked(invoke).mockImplementation((cmd: string) => {
      if (cmd === 'get_mesh_overlap_report') return Promise.resolve(reportFixture());
      if (cmd === 'get_worktree_directory_config') {
        return Promise.resolve({ effective_directory: '/repo/.worktrees' });
      }
      if (cmd === 'get_mesh_overlap_pair_conflict') {
        return Promise.resolve({
          node_a_id: 1,
          node_b_id: 2,
          conflicts: true,
          conflicting_paths: ['src/shared.ts'],
        });
      }
      return Promise.resolve({});
    });
    useMeshStore.setState({
      meshes: [MESH],
      meshesById: new Map([[MESH.id, MESH]]),
      selectedMeshId: MESH.id,
    });
    useAgentNodeStore.setState({ nodesById: {}, nodeIds: [], activeNodeId: null });
    useUIStore.setState({ viewMode: 'mesh', probeOpen: true, probeTab: 'overlaps' });
    resetPathInvalidatedCacheForTests();
  });

  it('shows overlapping files, per-node base risk, and the bounded window notice', async () => {
    render(<MeshOverlapsTab />);

    expect(await screen.findByText('src/shared.ts')).toBeTruthy();
    expect(screen.getByText('node-a, node-b')).toBeTruthy();
    const nodeA = screen.getByTestId('overlap-node-1');
    expect(nodeA.getAttribute('data-overlaps')).toBe('true');
    expect(nodeA.getAttribute('data-stale-base')).toBe('true');
    expect(nodeA.getAttribute('data-conflicts-with-base')).toBe('true');
    expect(nodeA.textContent).toContain('Stale base: 2 commits behind');
    expect(nodeA.textContent).toContain('Conflicts with origin/main');
    expect(screen.getByTestId('overlap-node-2').textContent).toContain('Overlaps another agent');
    expect(screen.getByTestId('overlap-node-3').textContent)
      .toContain('Showing first 1000 of 1200 changed files');
    expect(screen.getByTestId('overlap-window-notice').textContent)
      .toContain('more than 1,000 changed files');
  });

  it('predicts a pair conflict on demand with an in-memory merge', async () => {
    render(<MeshOverlapsTab />);
    const pair = await screen.findByTestId('overlap-pair-1-2');
    expect(pair.textContent).toContain('node-a ↔ node-b');
    expect(pair.textContent).toContain('src/shared.ts');

    fireEvent.click(screen.getByRole('button', { name: 'Check conflict' }));

    const result = await screen.findByTestId('overlap-pair-result-1-2');
    expect(result.textContent).toBe('Conflict on src/shared.ts');
    expect(vi.mocked(invoke)).toHaveBeenCalledWith('get_mesh_overlap_pair_conflict', {
      meshId: 1,
      nodeAId: 1,
      nodeBId: 2,
    });
  });

  it('reports a clean in-memory merge and keeps the base-unavailable notice honest', async () => {
    vi.mocked(invoke).mockImplementation((cmd: string) => {
      if (cmd === 'get_mesh_overlap_report') {
        return Promise.resolve({ ...reportFixture(), base_ref_available: false });
      }
      if (cmd === 'get_worktree_directory_config') {
        return Promise.resolve({ effective_directory: '/repo/.worktrees' });
      }
      if (cmd === 'get_mesh_overlap_pair_conflict') {
        return Promise.resolve({
          node_a_id: 1,
          node_b_id: 2,
          conflicts: false,
          conflicting_paths: [],
        });
      }
      return Promise.resolve({});
    });

    render(<MeshOverlapsTab />);
    expect(await screen.findByTestId('overlap-base-unavailable')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Check conflict' }));
    const result = await screen.findByTestId('overlap-pair-result-1-2');
    expect(result.textContent).toBe('Merges cleanly (no conflicts)');
  });
});

describe('node overlap sidebar marker', () => {
  beforeEach(() => {
    vi.mocked(invoke).mockReset();
    vi.mocked(invoke).mockImplementation((cmd: string) => {
      if (cmd === 'get_mesh_overlap_report') return Promise.resolve(reportFixture());
      if (cmd === 'get_worktree_directory_config') {
        return Promise.resolve({ effective_directory: '/repo/.worktrees' });
      }
      if (cmd === 'get_github_url_for_mesh') return Promise.resolve(null);
      return Promise.resolve({});
    });
    useUIStore.setState({ probeOpen: false, probeTab: 'files', viewMode: 'mesh' });
    useAgentNodeStore.setState({ nodesById: {}, nodeIds: [], activeNodeId: null });
    resetPathInvalidatedCacheForTests();
  });

  it('marks only an agent whose work conflicts with the base and is ready to land', async () => {
    const nodeA = makeNode({ id: 1, name: 'node-a', status: 'ready' });
    const nodeB = makeNode({ id: 2, name: 'node-b', status: 'awaiting_input' });
    render(
      <DndContext>
        <SortableContext items={[MESH.id]}>
          <MeshItem
            mesh={MESH}
            isSelected={false}
            isDropdownOpen={false}
            isSpawning={false}
            providerList={PROVIDERS}
            onSelectMesh={vi.fn()}
            onNewNode={vi.fn()}
            onSelectProvider={vi.fn()}
            onOpenWorktreesProbe={vi.fn()}
            nodeClusters={[loneCluster(nodeA), loneCluster(nodeB)]}
            onActivateNode={vi.fn()}
            onDeleteNode={vi.fn()}
            getDefaultProvider={vi.fn().mockResolvedValue('anthropic')}
          />
        </SortableContext>
      </DndContext>,
    );

    const markers = await screen.findAllByTestId('node-overlap-marker');
    expect(markers).toHaveLength(1);
    expect(markers[0].getAttribute('aria-label')).toBe('Conflicts with origin/main');
    await waitFor(() => expect(screen.getByText('node-b')).toBeTruthy());
  });

  it('does not fetch the overlap report for a collapsed mesh until it is expanded', async () => {
    const nodeB = makeNode({ id: 2, name: 'node-b', status: 'idle' });
    render(
      <DndContext>
        <SortableContext items={[MESH.id]}>
          <MeshItem
            mesh={MESH}
            isSelected={false}
            isDropdownOpen={false}
            isSpawning={false}
            providerList={PROVIDERS}
            onSelectMesh={vi.fn()}
            onNewNode={vi.fn()}
            onSelectProvider={vi.fn()}
            onOpenWorktreesProbe={vi.fn()}
            nodeClusters={[loneCluster(nodeB)]}
            onActivateNode={vi.fn()}
            onDeleteNode={vi.fn()}
            getDefaultProvider={vi.fn().mockResolvedValue('anthropic')}
          />
        </SortableContext>
      </DndContext>,
    );
    await waitFor(() => expect(screen.queryByText('node-b')).toBeNull());
    expect(vi.mocked(invoke).mock.calls.filter(([cmd]) => cmd === 'get_mesh_overlap_report')).toHaveLength(0);

    fireEvent.click(screen.getByRole('button', { name: 'Show agents for demo' }));
    await waitFor(() => expect(vi.mocked(invoke).mock.calls.filter(([cmd]) => cmd === 'get_mesh_overlap_report')).toHaveLength(1));
  });

  describe('nodeOverlapMarker', () => {
    function reportWithNode(flags: Partial<MeshOverlapReport['nodes'][number]>): MeshOverlapReport {
      const report = reportFixture();
      return {
        ...report,
        nodes: [{
          ...report.nodes[0],
          overlaps: false,
          stale_base: false,
          base_commits_behind: 0,
          conflicts_with_base: false,
          ...flags,
        }],
        files: [],
        pairs: [],
      };
    }

    it('shows nothing for a stale base on its own', () => {
      const report = reportWithNode({ stale_base: true, base_commits_behind: 2 });
      expect(nodeOverlapMarker(report, 1, 'ready')).toBeNull();
    });

    it('shows nothing for an overlap on its own', () => {
      const report = reportWithNode({ overlaps: true });
      expect(nodeOverlapMarker(report, 1, 'ready')).toBeNull();
    });

    it('shows nothing for a conflict with the base while the agent is still running', () => {
      const report = reportWithNode({ conflicts_with_base: true });
      expect(nodeOverlapMarker(report, 1, 'running')).toBeNull();
    });

    it('reports a conflict with the base once the agent is ready to land', () => {
      const report = reportWithNode({ conflicts_with_base: true });
      expect(nodeOverlapMarker(report, 1, 'ready')).toBe('Conflicts with origin/main');
    });

    it('reports a conflict with the base once the agent has completed', () => {
      const report = reportWithNode({ conflicts_with_base: true });
      expect(nodeOverlapMarker(report, 1, 'completed')).toBe('Conflicts with origin/main');
    });
  });
});
