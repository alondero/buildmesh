import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { invoke } from '@tauri-apps/api/core';
import { runOmnibarCommand } from '../../src/components/CommandOmnibar/omnibarActions';
import { GridNodeHeader } from '../../src/components/AgentNodeView/GridNodeHeader';
import { Sidebar } from '../../src/components/Sidebar/Sidebar';
import { MeshCreateModal } from '../../src/components/Mesh/MeshCreateModal';
import { WorktreeCloseDialog } from '../../src/components/WorktreeCloseDialog/WorktreeCloseDialog';
import { closeNode } from '../../src/lib/closeNode';
import { useAgentNodeStore } from '../../src/stores/agentNodeStore';
import { useCloneActivityStore } from '../../src/stores/cloneActivityStore';
import { useMeshStore } from '../../src/stores/meshStore';
import { useToastStore } from '../../src/stores/toastStore';
import { useUIStore } from '../../src/stores/uiStore';
import { useWorktreeClosePromptStore } from '../../src/stores/worktreeClosePromptStore';
import type { AgentNode } from '../../src/types/generated/AgentNode';
import type { Mesh } from '../../src/types/generated/Mesh';
import type { WorktreeCloseSafety } from '../../src/types/generated/WorktreeCloseSafety';

vi.mock('../../src/hooks/useChangedFiles', () => ({
  useChangedFiles: () => ({ files: [], loading: false, error: null, stale: false, total: 0, truncated: false, refresh: () => {} }),
}));

vi.mock('../../src/hooks/useMeshHealth', () => ({ useMeshHealth: () => ({ health: null, refresh: vi.fn() }) }));
vi.mock('../../src/hooks/useGitBranchStatus', () => ({ useGitBranchStatus: () => ({ branchStatus: null, refresh: vi.fn() }) }));
vi.mock('../../src/hooks/useMeshGitHubUrl', () => ({ useMeshGitHubUrl: () => ({ url: null, loading: false, refresh: vi.fn() }) }));

const mockInvoke = vi.mocked(invoke);
const folder = '/home/u/buildmesh-temporary/widget-brave-otter';
const clone = {
  id: 7, name: 'widget', path: folder, layout: 'grid', position: 0, created_at: '2026-01-01',
  color: null, custom_commands: [], temporary: true, discard_on_close: true,
} as unknown as Mesh;
const node = {
  id: 70, mesh_id: 7, name: 'fix-typo', path: folder, branch: 'main', provider: 'codex', status: 'ready', position: 0,
} as unknown as AgentNode;
const clean: WorktreeCloseSafety = { worktree_path: folder, has_uncommitted: false, has_unpushed: false, is_detached: false };
const unpushed = { ...clean, has_unpushed: true };

let safeties: (WorktreeCloseSafety | null)[];
let responses: Record<string, () => unknown>;
const commands = () => mockInvoke.mock.calls.map(([name]) => name);
const calls = (cmd: string) => mockInvoke.mock.calls.filter(([name]) => name === cmd);
const toasts = () => JSON.stringify(useToastStore.getState().toasts);

function seed(mesh: Mesh | null, status: AgentNode['status'] = 'ready') {
  const meshes = mesh ? [mesh] : [];
  useMeshStore.setState({ meshes, meshesById: new Map(meshes.map((m) => [m.id, m])), selectedMeshId: null });
  useAgentNodeStore.setState({
    nodesById: mesh ? { 70: { ...node, status } } : {}, nodeIds: mesh ? [70] : [],
    activeNodeId: null, closingNodeIds: new Set(), error: null,
  });
}

beforeEach(() => {
  useToastStore.setState({ toasts: [], notifications: [] });
  useCloneActivityStore.setState({ operations: [], claimedOperationCounts: {} });
  useWorktreeClosePromptStore.setState({ pending: null });
  safeties = [clean];
  responses = {
    get_temporary_clone_close_safety: () => (safeties.length > 1 ? safeties.shift() : safeties[0]),
    get_worktree_close_safety: () => ({ ...clean, worktree_path: null }),
    clone_temporary_mesh: () => clone,
    get_default_provider: () => 'codex',
    get_app_preferences: () => ({ default_provider: 'codex' }),
    create_agent_node: () => node,
    list_providers: () => [],
    list_agent_nodes: () => [],
    list_meshes: () => [...useMeshStore.getState().meshes],
  };
  mockInvoke.mockReset();
  mockInvoke.mockImplementation(async (cmd) => responses[cmd]?.());
});
afterEach(cleanup);

describe('closing the last agent of a temporary clone', () => {
  it('deletes a fully pushed clone without asking', async () => {
    seed(clone);
    await closeNode(70);
    expect(calls('delete_mesh')).toEqual([['delete_mesh', { meshId: 7 }]]);
    expect(calls('delete_agent_node')).toHaveLength(0);
    expect(useMeshStore.getState().meshesById.has(7)).toBe(false);
    expect(useAgentNodeStore.getState().nodesById[70]).toBeUndefined();
    expect(toasts()).toContain('Deleted the temporary clone of widget');
  });

  it('stops the agent and checks again before deleting', async () => {
    seed(clone);
    safeties = [clean, unpushed];
    const closing = closeNode(70);
    await waitFor(() => expect(useWorktreeClosePromptStore.getState().pending).not.toBeNull());
    expect(commands().indexOf('kill_agent')).toBeGreaterThan(-1);
    expect(calls('delete_mesh')).toHaveLength(0);
    useWorktreeClosePromptStore.getState().choose('cancel');
    await closing;
    expect(calls('close_build_run')).toHaveLength(1);
    expect(calls('delete_mesh')).toHaveLength(0);
    expect(toasts()).toContain('fix-typo was stopped, and its clone was kept');
  });

  it('keeps the clone when another agent starts while the prompt is open', async () => {
    seed(clone, 'running');
    safeties = [unpushed, null];
    responses.get_worktree_close_safety = () => ({ ...clean, worktree_path: null });
    const closing = closeNode(70);
    await waitFor(() => expect(useWorktreeClosePromptStore.getState().pending).not.toBeNull());
    useAgentNodeStore.setState((s) => ({ nodesById: { 70: { ...s.nodesById[70], status: 'idle' } } }));
    useWorktreeClosePromptStore.getState().choose('remove');
    await closing;
    expect(calls('delete_mesh')).toHaveLength(0);
    expect(calls('delete_agent_node')).toHaveLength(1);
  });

  it.each(['sidebar', 'card header'])('is wired to the %s close button', async (surface) => {
    seed(clone);
    if (surface === 'sidebar') {
      render(<Sidebar />);
      fireEvent.click(screen.getByRole('button', { name: 'Show agents for widget' }));
      fireEvent.click(await screen.findByRole('button', { name: 'Delete fix-typo' }));
    } else {
      render(<GridNodeHeader nodeId={70} onBuildRun={vi.fn()} />);
      fireEvent.click(screen.getByRole('button', { name: 'Close agent node' }));
    }
    await waitFor(() => expect(calls('delete_mesh')).toHaveLength(1));
    expect(calls('delete_agent_node')).toHaveLength(0);
  });

  it('names what would be lost, and cancelling changes nothing', async () => {
    seed(clone);
    safeties = [unpushed];
    render(<WorktreeCloseDialog />);
    const closing = closeNode(70);
    await screen.findByRole('heading', { name: 'Delete this temporary clone?' });
    expect(screen.getByText(/commits or stashes that are not on a remote/).textContent).toContain(folder);
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    await closing;
    for (const cmd of ['kill_agent', 'delete_mesh', 'delete_agent_node']) expect(calls(cmd)).toHaveLength(0);
    expect(useAgentNodeStore.getState().closingNodeIds.has(70)).toBe(false);
  });

  it('can close the agent and keep the clone after one prompt', async () => {
    seed(clone, 'running');
    render(<WorktreeCloseDialog />);
    const closing = closeNode(70);
    expect((await screen.findByText(/still working/)).textContent).toContain('fix-typo');
    fireEvent.click(screen.getByRole('button', { name: 'Close agent, keep clone' }));
    await closing;
    expect(calls('delete_agent_node')).toHaveLength(1);
    expect(calls('delete_mesh')).toHaveLength(0);
    expect(useMeshStore.getState().meshesById.has(7)).toBe(true);
  });

  it('deletes unpushed work only after confirmation', async () => {
    seed(clone);
    safeties = [unpushed];
    render(<WorktreeCloseDialog />);
    const closing = closeNode(70);
    fireEvent.click(await screen.findByRole('button', { name: 'Delete clone' }));
    await closing;
    expect(calls('delete_mesh')).toHaveLength(1);
  });

  it('closes nothing when the check fails', async () => {
    seed(clone);
    responses.get_temporary_clone_close_safety = () => { throw new Error('database is locked'); };
    await closeNode(70);
    expect(toasts()).toContain('database is locked');
    for (const cmd of ['kill_agent', 'delete_mesh', 'delete_agent_node']) expect(calls(cmd)).toHaveLength(0);
    expect(useAgentNodeStore.getState().closingNodeIds.has(70)).toBe(false);
  });

  it('keeps the clone while another agent is in it', async () => {
    seed(clone, 'idle');
    safeties = [null];
    await closeNode(70);
    expect(calls('delete_agent_node')).toHaveLength(1);
    expect(calls('delete_mesh')).toHaveLength(0);
  });

  it.each([
    ['a scratch temporary mesh', { ...clone, discard_on_close: false }],
    ['a kept clone', { ...clone, temporary: false }],
  ])('leaves %s alone', async (_name, mesh) => {
    seed(mesh, 'idle');
    await closeNode(70);
    expect(calls('get_temporary_clone_close_safety')).toHaveLength(0);
    expect(calls('delete_agent_node')).toHaveLength(1);
    expect(calls('delete_mesh')).toHaveLength(0);
  });
});

describe('starting a temporary clone', () => {
  async function submit(onClose = vi.fn()) {
    render(<MeshCreateModal onClose={onClose} temporaryClone />);
    fireEvent.change(screen.getByLabelText('Repository'), { target: { value: 'acme/widget' } });
    fireEvent.click(screen.getByRole('button', { name: 'Clone mesh' }));
    return onClose;
  }

  it('needs only a repository, then starts the default agent in the clone', async () => {
    seed(null);
    const onClose = await submit();
    await waitFor(() => expect(calls('create_agent_node')).toHaveLength(1));
    expect(calls('clone_temporary_mesh')).toEqual([['clone_temporary_mesh', { url: 'acme/widget', color: expect.any(String) }]]);
    expect(calls('clone_mesh_repo')).toHaveLength(0);
    expect(calls('create_agent_node')[0][1]).toMatchObject({ meshId: 7, provider: 'codex', useWorktree: false });
    expect(onClose).toHaveBeenCalled();
    await waitFor(() => expect(useAgentNodeStore.getState().activeNodeId).toBe(70));
  });

  it('starts the agent without taking focus when the user hid the dialog', async () => {
    seed(null);
    let finish: (mesh: Mesh) => void = () => {};
    responses.clone_temporary_mesh = () => new Promise<Mesh>((resolve) => { finish = resolve; });
    await submit();
    cleanup();
    finish(clone);
    await waitFor(() => expect(calls('spawn_agent')).toHaveLength(1));
    expect(useAgentNodeStore.getState().activeNodeId).toBeNull();
    expect(useMeshStore.getState().selectedMeshId).toBeNull();
  });

  it('keeps the clone when the agent cannot be created', async () => {
    seed(null);
    responses.create_agent_node = () => { throw new Error('no harness'); };
    await submit();
    await waitFor(() => expect(toasts()).toContain('no harness'));
    expect(calls('delete_mesh')).toHaveLength(0);
    expect(useMeshStore.getState().meshesById.has(7)).toBe(true);
  });

  it('retries as a temporary clone', async () => {
    seed(null);
    responses.clone_temporary_mesh = () => { throw new Error('git clone failed: not found'); };
    await submit();
    await screen.findByText(/git clone failed: not found/);
    useCloneActivityStore.getState().retryClone(useCloneActivityStore.getState().operations[0].id);
    await waitFor(() => expect(calls('clone_temporary_mesh')).toHaveLength(2));
    expect(calls('clone_mesh_repo')).toHaveLength(0);
  });

  it('asks for a destination again when the option is cleared', () => {
    render(<MeshCreateModal onClose={vi.fn()} temporaryClone />);
    expect(screen.queryByRole('button', { name: /choose parent folder/i })).toBeNull();
    expect(screen.getByTestId('mesh-create-source-hint').textContent).toContain('buildmesh-temporary');
    fireEvent.click(screen.getByRole('checkbox', { name: 'Temporary clone' }));
    expect(screen.getByRole('button', { name: /choose parent folder/i })).toBeTruthy();
  });

  it('opens from the omnibar, and New mesh does not stay in that mode', () => {
    runOmnibarCommand('new-temporary-clone', { meshes: [], spawnOptions: [], setViewMode: vi.fn(), openProbeTab: vi.fn() });
    expect(useUIStore.getState()).toMatchObject({ createMeshOpen: true, createMeshTemporaryClone: true });
    useUIStore.getState().openCreateMesh();
    expect(useUIStore.getState().createMeshTemporaryClone).toBe(false);
  });
});
