import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AgentNode } from '../../src/types/generated/AgentNode';

const agentApi = vi.hoisted(() => ({
  createAgentNode: vi.fn(),
  listAgentNodes: vi.fn(),
  listCircuitAgentOwnerships: vi.fn(async () => []),
  listSemanticTurns: vi.fn(async () => []),
  getWorktreeCloseSafety: vi.fn(async () => ({ worktree_path: null })),
  deleteAgentNode: vi.fn(),
}));
vi.mock('../../src/lib/tauri/agentNode', async (original) => ({ ...(await original<object>()), ...agentApi }));
vi.mock('../../src/lib/tauri/agent', async (original) => ({
  ...(await original<object>()), killAgent: vi.fn(async () => {}), cancelTerminalInput: vi.fn(),
}));
vi.mock('../../src/lib/tauri/browser', () => ({
  showBrowser: vi.fn(async () => {}), hideBrowser: vi.fn(async () => {}), navigateBrowser: vi.fn(async () => {}),
  browserAction: vi.fn(async () => {}), closeBrowser: vi.fn(async () => {}), resolveBrowserUrl: vi.fn(async () => 'https://example.com/'),
}));
vi.mock('../../src/lib/streams/browserStream', () => ({ subscribeBrowserUpdates: () => () => {} }));
vi.mock('../../src/lib/tauri/preferences', async (original) => ({
  ...(await original<object>()), getAppPreferences: vi.fn(async () => ({})),
}));

import { closeBrowserTab, pruneBrowserTabs, startBrowserTabs } from '../../src/lib/browserTabs';
import { launchMeshRootAction } from '../../src/lib/meshCommands';
import { useAgentNodeStore } from '../../src/stores/agentNodeStore';
import { isPageNode, useBrowserStore } from '../../src/stores/browserStore';

const URL = 'https://example.com/';
const page = (id = 7, patch: Partial<AgentNode> = {}) =>
  ({ id, mesh_id: 1, name: 'Docs', provider: 'terminal', status: 'idle', position: id, ...patch }) as AgentNode;
const settle = () => new Promise(resolve => setTimeout(resolve, 0));
const isPage = (id = 7) => isPageNode(id, useBrowserStore.getState());
const savedIds = () => JSON.parse(localStorage.getItem('buildmesh.page-nodes') ?? '[]');
const launch = () => launchMeshRootAction({ id: 1, name: 'Mesh', path: '/repo' } as never,
  { kind: 'custom', command: { name: 'Docs', command: URL } });

let stop: () => void;
beforeEach(() => {
  vi.clearAllMocks();
  localStorage.clear();
  useBrowserStore.setState({ tabs: {}, pageNodeIds: [] });
  useAgentNodeStore.setState({ nodesById: {}, nodeIds: [], activeNodeId: null, error: null });
  stop = startBrowserTabs();
});
afterEach(() => stop());

function seedPage() {
  useBrowserStore.getState().put(7, URL, true);
  useAgentNodeStore.getState().adoptAgentNode(page());
}

describe('creating a page node', () => {
  it('holds back a refresh that already lists the node until it is marked', async () => {
    let created!: (node: AgentNode) => void;
    agentApi.createAgentNode.mockReturnValueOnce(new Promise(resolve => { created = resolve; }));
    agentApi.listAgentNodes.mockResolvedValue([page()]);
    const unmarked: number[] = [];
    const unsubscribe = useAgentNodeStore.subscribe(s => { if (s.nodesById[7] && !isPage()) unmarked.push(7); });
    const launched = launch();
    await settle();
    const refreshed = useAgentNodeStore.getState().fetchAgentNodes();
    await settle();
    expect(agentApi.listAgentNodes).toHaveBeenCalled();
    expect(useAgentNodeStore.getState().nodesById[7]).toBeUndefined();
    created(page());
    await Promise.all([launched, refreshed]);
    await settle();
    unsubscribe();
    expect(unmarked).toEqual([]);
    expect(isPage()).toBe(true);
    expect(useAgentNodeStore.getState().nodeIds).toEqual([7]);
  });

  it('records a failed creation and lets refreshes continue', async () => {
    agentApi.createAgentNode.mockRejectedValueOnce(new Error('disk full'));
    await expect(launch()).rejects.toThrow('disk full');
    expect(useAgentNodeStore.getState().error).toContain('disk full');
    agentApi.listAgentNodes.mockResolvedValue([page(3)]);
    await useAgentNodeStore.getState().fetchAgentNodes();
    expect(useAgentNodeStore.getState().nodeIds).toEqual([3]);
  });
});

describe('leaving the page state', () => {
  it('stays an ordinary node after a shell ran and stopped, and is not reused', async () => {
    seedPage();
    useAgentNodeStore.getState().patchAgentNode(7, { status: 'running' });
    expect(isPage()).toBe(false);
    useAgentNodeStore.getState().patchAgentNode(7, { status: 'idle' });
    expect(isPage()).toBe(false);
    expect(savedIds()).toEqual([]);
    expect(useBrowserStore.getState().tabs[7].url).toBe(URL);
    agentApi.createAgentNode.mockResolvedValueOnce(page(8));
    await launch();
    expect(isPage(8)).toBe(true);
  });

  it('forgets a mark whose tab is already gone', () => {
    useBrowserStore.setState({ tabs: {}, pageNodeIds: [7, 8] });
    closeBrowserTab(7);
    expect(savedIds()).toEqual([8]);
    pruneBrowserTabs(new Set([1]));
    expect(savedIds()).toEqual([]);
  });

  it('drops saved marks without a saved tab on load', async () => {
    localStorage.setItem('buildmesh.node-browsers', JSON.stringify({ 7: URL }));
    localStorage.setItem('buildmesh.page-nodes', JSON.stringify([7, 8]));
    vi.resetModules();
    const fresh = await import('../../src/stores/browserStore');
    expect(fresh.useBrowserStore.getState().pageNodeIds).toEqual([7]);
  });

  it('restores the page when closing the node fails', async () => {
    seedPage();
    agentApi.deleteAgentNode.mockImplementationOnce(async () => {
      pruneBrowserTabs(new Set([1]));
      expect(isPage()).toBe(false);
      throw new Error('locked');
    });
    await expect(useAgentNodeStore.getState().deleteAgentNode(7)).rejects.toThrow('locked');
    expect(useAgentNodeStore.getState().nodesById[7]).toBeDefined();
    expect(isPage()).toBe(true);
    expect(useBrowserStore.getState().tabs[7].url).toBe(URL);
  });
});
