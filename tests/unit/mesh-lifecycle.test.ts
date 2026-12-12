/**
 * Mesh deletion lifecycle (issue #3050)
 *
 * `meshStore.deleteMesh` owns the `delete_mesh` write and the Mesh
 * collection. Everything that spans other stores — the Agent Nodes the Mesh
 * owned, their terminals, the selection and the scope notice — is owned by
 * `lib/meshLifecycle`, so the store needs no dynamic imports to reach them.
 *
 * These cases moved here with the code: they pin the cleanup order and the
 * "nothing happens when the backend refuses" guarantee.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { invoke } from '@tauri-apps/api/core';
import { useMeshStore, type Mesh } from '../../src/stores/meshStore';
import { useToastStore } from '../../src/stores/toastStore';
import { SCOPE_NOTICE_PROVIDER } from '../../src/lib/scopeNotices';
import type { AgentNode } from '../../src/types/generated/AgentNode';

const DELETED_MESH: Mesh = {
  id: 1, name: 'doomed', path: '/repo/1', branch: 'main', position: 0,
  color: null, layout: 'grid', use_worktree: false, created_at: '2026-01-01',
  github_owner: null, github_repo: null, github_last_synced: null, pre_spawn_pool_size: 0,
};
const OTHER_MESH: Mesh = { ...DELETED_MESH, id: 2, name: 'survivor', path: '/repo/2', position: 1 };

const mockInvoke = invoke as ReturnType<typeof vi.fn>;

// The lifecycle reads the Agent Node rows before the write and refetches them
// after it. Mock the module seam with a hoisted shared-state object so each
// test can pre-load the rows and observe the post-call effects without driving
// the real store's IPC plumbing.
const agentStoreMock = vi.hoisted(() => {
  const fetchAgentNodes = vi.fn().mockResolvedValue(undefined);
  const setActiveNode = vi.fn();
  const state: {
    nodesById: Record<number, AgentNode>;
    nodeIds: number[];
    activeNodeId: number | null;
    fetchAgentNodes: typeof fetchAgentNodes;
    setActiveNode: typeof setActiveNode;
  } = {
    nodesById: {},
    nodeIds: [],
    activeNodeId: null,
    fetchAgentNodes,
    setActiveNode,
  };
  setActiveNode.mockImplementation((id: number | null) => {
    state.activeNodeId = id;
  });
  return {
    state,
    useAgentNodeStore: {
      getState: vi.fn(() => state),
    },
  };
});

vi.mock('../../src/stores/agentNodeStore', () => ({
  useAgentNodeStore: agentStoreMock.useAgentNodeStore,
}));

// `disposeTerminal` lives in the React component module, which loads
// @xterm/xterm and the WebGL addon pool (unusable in jsdom). Mock the surface
// so the dispose fan-out is observable.
const disposeTerminalMock = vi.hoisted(() => vi.fn());
vi.mock('../../src/components/Terminal/Terminal', () => ({
  disposeTerminal: disposeTerminalMock,
  AgentTerminal: () => null,
}));

const { deleteMeshWithCleanup } = await import('../../src/lib/meshLifecycle');

function makeNode(overrides: Partial<AgentNode> = {}): AgentNode {
  return {
    id: 1,
    mesh_id: 1,
    name: 'node',
    path: '/p',
    branch: 'main',
    env: 'windows',
    provider: 'claude',
    status: 'idle',
    use_worktree: true,
    position: 0,
    created_at: '',
    ...overrides,
  };
}

function seedAgentNodes(nodes: AgentNode[]) {
  const nodesById: Record<number, AgentNode> = {};
  const nodeIds: number[] = [];
  for (const node of nodes) {
    nodesById[node.id] = node;
    nodeIds.push(node.id);
  }
  agentStoreMock.state.nodesById = nodesById;
  agentStoreMock.state.nodeIds = nodeIds;
}

function seedMeshes(meshes: Mesh[]) {
  useMeshStore.setState({
    meshes,
    meshesById: new Map(meshes.map((mesh) => [mesh.id, mesh])),
  });
}

/** The delete write succeeds and the refetch reports `remaining`. */
function stubDelete(remaining: Mesh[] = []) {
  mockInvoke
    .mockResolvedValueOnce(undefined) // delete_mesh
    .mockResolvedValueOnce(remaining); // list_meshes (refetch)
}

beforeEach(() => {
  useMeshStore.setState({
    meshes: [],
    meshesById: new Map(),
    selectedMeshId: null,
    loading: false,
    error: null,
  });
  agentStoreMock.state.nodesById = {};
  agentStoreMock.state.nodeIds = [];
  agentStoreMock.state.activeNodeId = null;
  useToastStore.setState({ toasts: [] });
  vi.clearAllMocks();
});

afterEach(() => {
  mockInvoke.mockReset();
  mockInvoke.mockResolvedValue({});
});

describe('deleteMeshWithCleanup', () => {
  it('refetches agent nodes after a successful backend delete', async () => {
    stubDelete();

    await deleteMeshWithCleanup(1);

    expect(agentStoreMock.state.fetchAgentNodes).toHaveBeenCalledTimes(1);
  });

  it('disposes each doomed node terminal and leaves the survivors alone', async () => {
    seedAgentNodes([
      makeNode({ id: 10, mesh_id: 1 }),
      makeNode({ id: 11, mesh_id: 1 }),
      makeNode({ id: 12, mesh_id: 2 }),
    ]);
    stubDelete([OTHER_MESH]);

    await deleteMeshWithCleanup(1);

    expect(disposeTerminalMock).toHaveBeenCalledTimes(2);
    expect(disposeTerminalMock).toHaveBeenCalledWith(10);
    expect(disposeTerminalMock).toHaveBeenCalledWith(11);
    expect(disposeTerminalMock).not.toHaveBeenCalledWith(12);
  });

  it('disposes nothing when the doomed Mesh had no nodes', async () => {
    seedAgentNodes([makeNode({ id: 99, mesh_id: 2 })]);
    stubDelete([OTHER_MESH]);

    await deleteMeshWithCleanup(7);

    expect(disposeTerminalMock).not.toHaveBeenCalled();
  });

  it('announces the scope move when the deleted Mesh was the selected one', async () => {
    seedMeshes([DELETED_MESH]);
    useMeshStore.setState({ selectedMeshId: 1 });
    stubDelete();

    const deleted = await deleteMeshWithCleanup(1);

    expect(deleted).toBe(true);
    const toasts = useToastStore.getState().toasts;
    expect(toasts).toHaveLength(1);
    expect(toasts[0].provider).toBe(SCOPE_NOTICE_PROVIDER);
    expect(toasts[0].message).toBe('Mesh “doomed” was deleted — the canvas moved to All Nodes.');
    expect(toasts[0].severity).toBe('info');
    expect(useMeshStore.getState().selectedMeshId).toBeNull();
  });

  it('announces nothing when a different Mesh was selected', async () => {
    seedMeshes([DELETED_MESH, OTHER_MESH]);
    useMeshStore.setState({ selectedMeshId: 2 });
    stubDelete([OTHER_MESH]);

    await deleteMeshWithCleanup(1);

    expect(useToastStore.getState().toasts).toEqual([]);
    expect(useMeshStore.getState().selectedMeshId).toBe(2);
  });

  it('nulls activeNodeId when it pointed at a doomed node', async () => {
    agentStoreMock.state.activeNodeId = 10;
    seedAgentNodes([makeNode({ id: 10, mesh_id: 1 })]);
    stubDelete();

    await deleteMeshWithCleanup(1);

    expect(agentStoreMock.state.activeNodeId).toBeNull();
    expect(agentStoreMock.state.setActiveNode).toHaveBeenCalledWith(null);
  });

  it('leaves activeNodeId alone when it pointed into another Mesh', async () => {
    agentStoreMock.state.activeNodeId = 99;
    seedAgentNodes([
      makeNode({ id: 10, mesh_id: 1 }),
      makeNode({ id: 99, mesh_id: 2 }),
    ]);
    stubDelete([OTHER_MESH]);

    await deleteMeshWithCleanup(1);

    expect(agentStoreMock.state.activeNodeId).toBe(99);
    expect(agentStoreMock.state.setActiveNode).not.toHaveBeenCalled();
  });

  it('does nothing beyond the refused write when the backend says no', async () => {
    agentStoreMock.state.activeNodeId = 10;
    seedAgentNodes([makeNode({ id: 10, mesh_id: 1 })]);
    seedMeshes([DELETED_MESH]);
    useMeshStore.setState({ selectedMeshId: 1 });
    mockInvoke.mockRejectedValueOnce(new Error('backend says no'));

    const deleted = await deleteMeshWithCleanup(1);

    expect(deleted).toBe(false);
    expect(useMeshStore.getState().error).toContain('backend says no');
    expect(disposeTerminalMock).not.toHaveBeenCalled();
    expect(agentStoreMock.state.fetchAgentNodes).not.toHaveBeenCalled();
    expect(agentStoreMock.state.activeNodeId).toBe(10);
    expect(useMeshStore.getState().selectedMeshId).toBe(1);
    expect(useToastStore.getState().toasts).toEqual([]);
  });
});
