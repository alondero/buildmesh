import type { AgentNodeState, SetAgentNodeState, GetAgentNodeState, AgentNodeRuntime } from './types';
import type { AgentNode } from '../../types/generated/AgentNode';
import { formatError } from '../../lib/errorUtils';
import { useBrowserStore } from '../browserStore';
import * as api from '../../lib/tauri/agentNode';


export function createCreationSlice(set: SetAgentNodeState, get: GetAgentNodeState, runtime: AgentNodeRuntime): Pick<AgentNodeState, 'createAgentNode' | 'createPageNode' | 'adoptAgentNode' | 'selectProviderForMesh'> {
  return {
  createAgentNode: async (meshId, name, path, branch, provider?: string, useWorktree?: boolean, configurationId?: string, initialPrompt?: string, loginId?: string, nameOverride?: string): Promise<AgentNode> => {
    try {
      const node = await api.createAgentNode(meshId, name, path, branch, provider, useWorktree, configurationId, initialPrompt, loginId, nameOverride);
      set((state) => ({
        nodesById: { ...state.nodesById, [node.id]: node },
        nodeIds: [...state.nodeIds, node.id],
      }));
      return node;
    } catch (e) {
      set({ error: formatError(e) });
      throw e;
    }
  },

  createPageNode: async (mesh, name, url) => {
    const creation = api.createAgentNode(mesh.id, mesh.name, mesh.path, 'main', 'terminal', false,
      undefined, undefined, undefined, name).then((node) => {
      useBrowserStore.getState().put(node.id, url, true);
      get().adoptAgentNode(node);
      return node;
    });
    runtime.pageCreation = Promise.allSettled([runtime.pageCreation, creation]);
    try {
      return await creation;
    } catch (e) {
      set({ error: formatError(e) });
      throw e;
    }
  },

  adoptAgentNode: (node) => {
    if (get().nodesById[node.id]) return;
    runtime.nodeRevision += 1;
    set((state) => ({
      nodesById: { ...state.nodesById, [node.id]: node },
      nodeIds: [...state.nodeIds, node.id],
    }));
  },

  selectProviderForMesh: async (meshId, meshName, meshPath, providerId, useWorktree?: boolean, initialPrompt?: string, configurationId?: string, loginId?: string, onCreated?: (node: AgentNode) => void, launchOptions?: import('./types').MeshRootLaunchOptions): Promise<AgentNode> => {
    const { focusNode } = await import('../../lib/navigation');
    const node = await get().createAgentNode(meshId, meshName, meshPath, 'main', providerId, useWorktree, configurationId, initialPrompt, loginId, launchOptions?.nameOverride);
    focusNode(node.id, { view: 'mesh', scope: 'node' });
    onCreated?.(node);
    const startupCommand = launchOptions?.startupCommand?.trim() ?? '';
    const trimmed = initialPrompt?.trim() ?? '';
    if (startupCommand !== '') {
      await get().spawnAgent(node.id, providerId, { startupCommand });
    } else if (trimmed !== '') {
      await get().spawnAgent(node.id, providerId, { prefill: trimmed });
    }
    return node;
  },

  };
}
