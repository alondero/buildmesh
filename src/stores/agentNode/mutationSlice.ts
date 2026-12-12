import type { AgentNodeState, SetAgentNodeState, GetAgentNodeState } from './types';
import type { AgentNode } from '../../types/generated/AgentNode';
import { formatError } from '../../lib/errorUtils';
import * as api from '../../lib/tauri/agentNode';
import { withOptimistic, type OptimisticSurface, type OptimisticFieldLedger } from '../../lib/optimistic';

async function persistPositions(
  set: (partial: Partial<AgentNodeState>) => void,
  get: () => AgentNodeState,
  updatedMeshNodes: AgentNode[],
) {
  const byId = new Map(updatedMeshNodes.map(n => [n.id, n]));
  const mergedNodes = get().nodeIds
    .map(id => get().nodesById[id])
    .filter(n => n !== undefined)
    .map(n => byId.get(n.id) ?? n)
    .sort((x, y) => x.mesh_id - y.mesh_id || x.position - y.position);
  const mergedById: Record<number, AgentNode> = {};
  const mergedIds: number[] = [];
  for (const n of mergedNodes) {
    mergedById[n.id] = n;
    mergedIds.push(n.id);
  }
  set({ nodesById: mergedById, nodeIds: mergedIds });
  try {
    const updates = updatedMeshNodes.map(n => [n.id, n.position] as [number, number]);
    await api.updateAgentNodePositions(updates);
  } catch (e) {
    set({ error: formatError(e) });
    await get().fetchAgentNodes();
  }
}
export function createMutationSlice(set: SetAgentNodeState, get: GetAgentNodeState, optimisticSurface: OptimisticSurface, optimisticLedger: OptimisticFieldLedger): Pick<AgentNodeState, 'renameAgentNode' | 'setNodePinned' | 'toggleNodePinned' | 'reorderAgentNode' | 'swapAgentNodes'> {
  return {
  renameAgentNode: async (id, name) => {
    // Same missing-node contract as the pin actions: `withOptimistic`
    // rejects before any IPC when the row is not loaded, so a stale id
    // fails loudly instead of silently doing nothing.
    await withOptimistic({
      surface: optimisticSurface,
      ledger: optimisticLedger,
      nodeId: id,
      optimisticPatch: { name },
      mutation: () => api.renameAgentNode(id, name),
    });
  },

  setNodePinned: async (nodeId, pinned) => {
    return withOptimistic({
      surface: optimisticSurface,
      ledger: optimisticLedger,
      nodeId,
      optimisticPatch: { is_pinned: pinned },
      mutation: () => api.setNodePinned(nodeId, pinned),
      adoptResult: (updated) => updated,
    });
  },

  toggleNodePinned: async (nodeId) => {
    const prior = get().nodesById[nodeId];
    if (!prior) {
      throw new Error(`toggleNodePinned: node ${nodeId} is not loaded`);
    }
    return withOptimistic({
      surface: optimisticSurface,
      ledger: optimisticLedger,
      nodeId,
      optimisticPatch: { is_pinned: !prior.is_pinned },
      mutation: () => api.toggleNodePinned(nodeId),
      adoptResult: (updated) => updated,
    });
  },

  reorderAgentNode: async (nodeId, insertIndex) => {
    const dragged = get().nodesById[nodeId];
    if (!dragged) return;
    const meshId = dragged.mesh_id;

    const meshNodes = get().nodeIds
      .map(id => get().nodesById[id])
      .filter((n): n is AgentNode => n !== undefined && n.mesh_id === meshId)
      .sort((a, b) => a.position - b.position);
    const from = meshNodes.findIndex(n => n.id === nodeId);
    if (from === -1) return;

    let to = insertIndex;
    meshNodes.splice(from, 1);
    if (from < to) to -= 1;
    to = Math.max(0, Math.min(to, meshNodes.length));
    meshNodes.splice(to, 0, dragged);
    if (from === to) return;

    const renumbered = meshNodes.map((n, i) => ({ ...n, position: i }));
    await persistPositions(set, get, renumbered);
  },

  swapAgentNodes: async (aId, bId) => {
    if (aId === bId) return;
    const a = get().nodesById[aId];
    const b = get().nodesById[bId];
    if (!a || !b || a.mesh_id !== b.mesh_id) return;

    const swapped = get().nodeIds
      .map(id => get().nodesById[id])
      .filter((n): n is AgentNode => n !== undefined && n.mesh_id === a.mesh_id)
      .map(n => n.id === aId ? { ...n, position: b.position }
                : n.id === bId ? { ...n, position: a.position }
                : n);
    await persistPositions(set, get, swapped);
  },

  };
}
