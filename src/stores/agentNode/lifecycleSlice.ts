import type { AgentNodeState, SetAgentNodeState, GetAgentNodeState, AgentNodeRuntime } from './types';
import type { AgentNode } from '../../types/generated/AgentNode';
import { formatError } from '../../lib/errorUtils';
import { canAskForTask, nodeNeedsTask } from '../../lib/nodeTask';
import * as api from '../../lib/tauri/agent';
import { addToast } from '../toastStore';
import type { SpawnAgentIntent } from '../../types/generated/SpawnAgentIntent';
import type { SpawnAgentOptions } from './types';

function resolveSpawnAgentIntent(
  options: SpawnAgentOptions,
  node: AgentNode | undefined,
): SpawnAgentIntent {
  const startupCommand = options.startupCommand?.trim() ?? '';
  if (startupCommand !== '') {
    return { type: 'command', command: startupCommand };
  }
  const trimmed = options.prefill?.trim() ?? '';
  if (trimmed !== '') {
    return { type: 'loop', initial_prompt: trimmed };
  }
  if (options.fresh) {
    return { type: 'fresh' };
  }
  if (node?.cli_session_id) {
    return { type: 'resume' };
  }
  return { type: 'fresh' };
}
export function createLifecycleSlice(set: SetAgentNodeState, get: GetAgentNodeState, runtime: AgentNodeRuntime): Pick<AgentNodeState, 'spawnAgent' | 'cancelTaskRequest' | 'regenerateAgentNode' | 'restartFreshAgent' | 'spawnHandoverAgent' | 'killAgent' | 'sendToAgent' | 'writeToAgent' | 'handoverToNode' | 'clearAttention'> {
  return {
  spawnAgent: async (nodeId, provider, rowsOrOptions, maybeCols) => {
    const options: SpawnAgentOptions =
      typeof rowsOrOptions === 'object' && rowsOrOptions !== null
        ? rowsOrOptions
        : {
            rows: typeof rowsOrOptions === 'number' ? rowsOrOptions : undefined,
            cols: maybeCols,
          };
    const node = get().nodesById[nodeId];
    if (!node || node.status === 'archived') return;
    const intent = resolveSpawnAgentIntent(options, node);
    if (intent.type === 'fresh' && nodeNeedsTask(node)) {
      set((state) => ({ taskRequests: { ...state.taskRequests, [nodeId]: true } }));
      return;
    }
    get().cancelTaskRequest(nodeId);
    const request = Symbol('spawn');
    runtime.spawnRequests.set(nodeId, request);
    runtime.nodeRevision += 1;
    if (['idle', 'error', 'suspended', 'lost'].includes(node.status)) {
      set((state) => {
        const hasErr = state.nodeErrors[nodeId] !== undefined;
        let nextErrors = state.nodeErrors;
        if (hasErr) {
          nextErrors = { ...state.nodeErrors };
          delete nextErrors[nodeId];
        }
        return {
          nodesById: {
            ...state.nodesById,
            [nodeId]: { ...state.nodesById[nodeId]!, status: 'spawning' },
          },
          ...(hasErr ? { nodeErrors: nextErrors } : {}),
        };
      });
    } else {
      get().setNodeError(nodeId, null);
    }
    try {
      await api.spawnAgent({
        sessionId: nodeId,
        provider,
        intent,
        rows: options.rows ?? null,
        cols: options.cols ?? null,
      });
      if (runtime.spawnRequests.get(nodeId) !== request) return;
    } catch (e) {
      const current = get().nodesById[nodeId];
      if (runtime.spawnRequests.get(nodeId) === request && current &&
          ['idle', 'spawning', 'error'].includes(current.status)) {
        const message = formatError(e);
        runtime.nodeRevision += 1;
        set((state) => ({
          nodesById: {
            ...state.nodesById,
            [nodeId]: { ...state.nodesById[nodeId]!, status: 'error' },
          },
          nodeErrors: { ...state.nodeErrors, [nodeId]: message },
          error: message,
        }));
      }
      throw e;
    } finally {
      if (runtime.spawnRequests.get(nodeId) === request) runtime.spawnRequests.delete(nodeId);
    }
    await get().fetchAgentNodes();
  },

  cancelTaskRequest: (nodeId) => {
    if (get().taskRequests[nodeId] === undefined) return;
    set((state) => {
      const taskRequests = { ...state.taskRequests };
      delete taskRequests[nodeId];
      return { taskRequests };
    });
  },

  regenerateAgentNode: async (nodeId, newProviderId, selection) => {
    try {
      await api.regenerateAgentNode(nodeId, newProviderId, selection);
      await get().fetchAgentNodes();
      const updated = get().nodesById[nodeId];
      if (!updated) {
        throw new Error(`regenerate_agent_node: node ${nodeId} not found after refetch`);
      }
      if (nodeNeedsTask(updated) && !updated.cli_session_id && canAskForTask(updated)) {
        await get().restartFreshAgent(nodeId);
      }
      return updated;
    } catch (e) {
      set({ error: formatError(e) });
      throw e;
    }
  },

  restartFreshAgent: async (nodeId, options) => {
    const node = get().nodesById[nodeId];
    if (!node) {
      throw new Error(`Node ${nodeId} not found`);
    }
    return get().spawnAgent(nodeId, node.provider, { ...options, fresh: true });
  },

  spawnHandoverAgent: async (meshId: number, prefill: string, provider?: string) => {
    try {
      const node = await api.spawnHandoverAgent(meshId, prefill, provider);
      set((state) => ({
        nodesById: { ...state.nodesById, [node.id]: node },
        nodeIds: state.nodeIds.includes(node.id) ? state.nodeIds : [...state.nodeIds, node.id],
      }));
      await get().fetchAgentNodes();
      return node;
    } catch (e) {
      addToast('Handover', formatError(e), 'error');
      throw e;
    }
  },

  killAgent: async (nodeId) => {
    try {
      await api.killAgent(nodeId);
      api.cancelTerminalInput(nodeId);
      await get().fetchAgentNodes();
    } catch (e) {
      set({ error: formatError(e) });
    }
  },

  sendToAgent: async (nodeId, input) => {
    try {
      await api.sendToAgent(nodeId, input);
    } catch (e) {
      set({ error: formatError(e) });
    }
  },

  writeToAgent: async (nodeId, data) => {
    try {
      await api.writeToAgent(nodeId, data);
    } catch (e) {
      set({ error: formatError(e) });
    }
  },

  handoverToNode: async (nodeId, text) => {
    try {
      await api.handoverToAgent(nodeId, text);
    } catch (e) {
      set({ error: formatError(e) });
    }
  },

  clearAttention: async (nodeId) => {
    try { await api.clearAttentionNode(nodeId); } catch (e) { set({ error: formatError(e) }); }
  },

  };
}
