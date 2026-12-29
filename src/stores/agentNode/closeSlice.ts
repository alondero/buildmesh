import type { AgentNodeState, SetAgentNodeState, GetAgentNodeState, AgentNodeRuntime } from './types';
import type { AgentNode } from '../../types/generated/AgentNode';
import { formatError } from '../../lib/errorUtils';
import * as api from '../../lib/tauri/agentNode';
import { killAgent, cancelTerminalInput } from '../../lib/tauri/agent';
import { disposeTerminal } from '../../components/Terminal/Terminal';
import { hasWorktreeCloseRisk, type WorktreeCloseAction, type WorktreeCloseSafety } from '../../lib/worktreeClose';
import { closeMayMoveFocus, nodeSelectedAfterClose } from '../../lib/closeSelection';
import { nodeIdentity } from '../../lib/nodeIdentity';
import { requestWorktreeCloseAction, useWorktreeClosePromptStore } from '../worktreeClosePromptStore';
import { isActiveForExit } from '../../lib/exitGuard';
import { isPageNode, useBrowserStore } from '../browserStore';
import { useNodeActivityStore } from '../nodeActivityStore';
import { addToast } from '../toastStore';
import type { OptimisticFieldLedger } from '../../lib/optimistic';

type WorktreeCloseActionResolver = (
  node: AgentNode,
  safety: WorktreeCloseSafety,
) => Promise<WorktreeCloseAction>;

const defaultWorktreeCloseActionResolver: WorktreeCloseActionResolver = (node, safety) =>
  requestWorktreeCloseAction(node.name, safety, nodeIdentity(node));

let worktreeCloseActionResolver = defaultWorktreeCloseActionResolver;

export function setWorktreeCloseActionResolverForTests(resolver?: WorktreeCloseActionResolver) {
  worktreeCloseActionResolver = resolver ?? defaultWorktreeCloseActionResolver;
}

type RowRemoval = Pick<
  AgentNodeState,
  'nodesById' | 'nodeIds' | 'activeNodeId' | 'semanticTurns' | 'nodeErrors' | 'taskRequests'
>;

function withoutRow(state: AgentNodeState, id: number, nextActiveId: number | null = null): RowRemoval | null {
  if (!(id in state.nodesById)) return null;
  const nodesById = { ...state.nodesById };
  delete nodesById[id];
  const semanticTurns = { ...state.semanticTurns };
  delete semanticTurns[id];
  const nodeErrors = { ...state.nodeErrors };
  delete nodeErrors[id];
  const taskRequests = { ...state.taskRequests };
  delete taskRequests[id];
  return {
    nodesById,
    nodeIds: state.nodeIds.filter((nodeId) => nodeId !== id),
    activeNodeId: state.activeNodeId === id ? nextActiveId : state.activeNodeId,
    semanticTurns,
    nodeErrors,
    taskRequests,
  };
}


export function createCloseSlice(set: SetAgentNodeState, get: GetAgentNodeState, runtime: AgentNodeRuntime, optimisticLedger: OptimisticFieldLedger): Pick<AgentNodeState, 'deleteAgentNode' | 'removeAgentNode'> {
  return {
  deleteAgentNode: async (id, options) => {
    if (get().closingNodeIds.has(id)) return;

    set((state) => ({ closingNodeIds: new Set(state.closingNodeIds).add(id) }));
    const clearClosing = () => set((state) => {
      const next = new Set(state.closingNodeIds);
      next.delete(id);
      return { closingNodeIds: next };
    });

    const node = get().nodesById[id];

    let removeWorktree = false;
    try {
      const safety = await api.getWorktreeCloseSafety(id);
      removeWorktree = Boolean(safety.worktree_path);

      if (safety.worktree_path && hasWorktreeCloseRisk(safety)) {
        const liveNode = get().nodesById[id] ?? node;
        if (!liveNode) {
          throw new Error(`Agent node ${id} is not loaded, cannot confirm worktree removal`);
        }
        const action = await worktreeCloseActionResolver(liveNode, safety);
        if (action === 'cancel') { clearClosing(); return; }
        removeWorktree = action === 'remove';
      } else if (!safety.worktree_path && !options?.activeSessionConfirmed) {
        const liveNode = get().nodesById[id];
        if (liveNode && isActiveForExit(liveNode.status)) {
          const action = await useWorktreeClosePromptStore.getState().request(
            liveNode.name,
            safety,
            'active-session',
            nodeIdentity(liveNode),
          );
          if (action === 'cancel') { clearClosing(); return; }
        }
      }
    } catch (e) {
      clearClosing();
      set({ error: formatError(e) });
      return;
    }

    const nodeForRestore = get().nodesById[id];
    const browsers = useBrowserStore.getState();
    const tabForRestore = browsers.tabs[id];
    const wasPage = isPageNode(id, browsers);
    const nextActiveId = get().activeNodeId === id ? nodeSelectedAfterClose(id) : null;
    const focusTerminal = nextActiveId !== null && closeMayMoveFocus(id);

    set((state) => {
      const closing = new Set(state.closingNodeIds);
      closing.delete(id);
      const removed = withoutRow(state, id, nextActiveId);
      return removed ? { ...removed, closingNodeIds: closing } : { closingNodeIds: closing };
    });
    if (nextActiveId !== null) useNodeActivityStore.getState().activateNode(nextActiveId, false, undefined, focusTerminal);
    optimisticLedger.forget(id);

    try {
      await killAgent(id);
      cancelTerminalInput(id);
    } catch (e) {
      console.warn('[agentNodeStore] kill_agent failed during close, continuing', e);
    }

    try {
      await api.deleteAgentNode(id, removeWorktree);
    } catch (e) {
      if (nodeForRestore) {
        if (tabForRestore && !useBrowserStore.getState().tabs[id]) {
          useBrowserStore.getState().put(id, tabForRestore.url, wasPage);
        }
        set((state) => {
          if (state.nodesById[id]) return state;
          return {
            nodesById: { ...state.nodesById, [id]: nodeForRestore },
            nodeIds: state.nodeIds.includes(id) ? state.nodeIds : [...state.nodeIds, id],
          };
        });
      }
      addToast('Node', `Failed to close node: ${formatError(e)}`, 'error');
      throw e;
    }

    disposeTerminal(id);
  },

  removeAgentNode: (id) => {
    runtime.spawnRequests.delete(id);
    optimisticLedger.forget(id);
    if (!(id in get().nodesById)) return;
    set((state) => withoutRow(state, id) ?? state);
    disposeTerminal(id);
  },

  };
}
