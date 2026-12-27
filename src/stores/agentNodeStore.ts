import { canAskForTask } from '../lib/nodeTask';
import { createCloseSlice } from './agentNode/closeSlice';
import { createMutationSlice } from './agentNode/mutationSlice';
import { createLifecycleSlice } from './agentNode/lifecycleSlice';
import { createCreationSlice } from './agentNode/creationSlice';
import { shallowEqualAgentNode, reconcileOwnerships } from './agentNode/reconciliation';
import type { AgentNodeState, AgentNodeRuntime } from './agentNode/types';
export type { SpawnAgentOptions } from './agentNode/types';
export { setWorktreeCloseActionResolverForTests } from './agentNode/closeSlice';
import { formatError } from '../lib/errorUtils';
import { structuralEqual } from '../lib/structuralEqual';
import { bumpRendererActivity } from '../lib/diagnostics/rendererHealthCounters';
import { create } from 'zustand';
import * as api from '../lib/tauri';
import {
  createOptimisticFieldLedger,
  type AgentNodeField,
  type OptimisticSurface,
} from '../lib/optimistic';
import { attachAgentNodeListeners } from './agentNodeListeners';
import { disposeTerminal } from '../components/Terminal/Terminal';

import type { AgentNode } from '../types/generated/AgentNode';

function createCoalescedRefresh(task: () => Promise<void>): () => Promise<void> {
  let inFlight: Promise<void> | null = null;
  let queued: Promise<void> | null = null;
  const run = (): Promise<void> => {
    if (inFlight) {
      if (!queued) {
        const current = inFlight;
        const afterInFlight = () => {
          queued = null;
          return run();
        };
        queued = current.then(afterInFlight, afterInFlight);
      }
      return queued;
    }
    const tracked = task().finally(() => {
      if (inFlight === tracked) inFlight = null;
    });
    inFlight = tracked;
    return tracked;
  };
  return run;
}

let derivedNodesCache: {
  nodeIds: readonly number[];
  nodesById: Record<number, AgentNode>;
  nodes: readonly AgentNode[];
} | null = null;

function deriveAgentNodes(
  nodeIds: readonly number[],
  nodesById: Record<number, AgentNode>,
): readonly AgentNode[] {
  const cached = derivedNodesCache;
  if (cached && cached.nodeIds === nodeIds && cached.nodesById === nodesById) {
    return cached.nodes;
  }
  const derived: AgentNode[] = [];
  for (const id of nodeIds) {
    const node = nodesById[id];
    if (node !== undefined) derived.push(node);
  }
  const previous = cached?.nodes;
  if (previous && previous.length === derived.length) {
    let identical = true;
    for (let i = 0; i < derived.length; i += 1) {
      if (previous[i] !== derived[i]) {
        identical = false;
        break;
      }
    }
    if (identical) {
      derivedNodesCache = { nodeIds, nodesById, nodes: previous };
      return previous;
    }
  }
  derivedNodesCache = { nodeIds, nodesById, nodes: derived };
  return derived;
}

export function useAllAgentNodes(): readonly AgentNode[] {
  return useAgentNodeStore((s) => deriveAgentNodes(s.nodeIds, s.nodesById));
}

export const REFRESH_IF_STALE_MS = 10_000;

export function createAgentNodeStore() {
  return create<AgentNodeState>((set, get) => {
  let circuitOwnershipsRevision = 0;
  const runtime: AgentNodeRuntime = { nodeRevision: 0, spawnRequests: new Map(), pageCreation: Promise.resolve() };
  let lastFetchedAtMs = 0;
  const optimisticLedger = createOptimisticFieldLedger({
    onFieldWrite: () => { runtime.nodeRevision += 1; },
  });
  const optimisticSurface: OptimisticSurface = {
    getAgentNode: (nodeId) => get().nodesById[nodeId],
    setAgentNode: (nodeId, next) => {
      set((state) => {
        const current = state.nodesById[nodeId];
        if (!current) return state;
        return {
          nodesById: { ...state.nodesById, [nodeId]: next(current) },
        };
      });
    },
    setError: (error) => set({ error }),
  };

  const fetchAgentNodes = createCoalescedRefresh(async () => {
    const ownershipRevision = circuitOwnershipsRevision;
    const observedNodeRevision = runtime.nodeRevision;
    set({ loading: true, error: null });
    try {
      const [agentNodes, circuitOwnerships, semanticTurns] = await Promise.all([
        api.listAgentNodes(),
        api.listCircuitAgentOwnerships().catch(() => null),
        api.listSemanticTurns().catch(() => null),
      ]);
      await runtime.pageCreation;
      if (observedNodeRevision !== runtime.nodeRevision) {
        void fetchAgentNodes();
        return;
      }
      const oldById = get().nodesById;
      const newById: Record<number, AgentNode> = {};
      const newIds: number[] = [];
      for (const n of agentNodes) {
        const old = oldById[n.id];
        newById[n.id] = old && shallowEqualAgentNode(old, n) ? old : n;
        newIds.push(n.id);
      }
      const ownershipsStale = ownershipRevision !== circuitOwnershipsRevision;
      const reconciledOwnerships = Array.isArray(circuitOwnerships) && !ownershipsStale
        ? reconcileOwnerships(get().circuitOwnerships, circuitOwnerships).ownerships
        : get().circuitOwnerships;
      if (!ownershipsStale) circuitOwnershipsRevision += 1;
      const prevErrors = get().nodeErrors;
      const nextErrors: Record<number, string> = {};
      for (const [rawId, msg] of Object.entries(prevErrors)) {
        const id = Number(rawId);
        if (newById[id]?.status === 'error') nextErrors[id] = msg;
      }
      const prevState = get();
      const rowsUnchanged = newIds.length === prevState.nodeIds.length
        && newIds.every((id, index) => prevState.nodeIds[index] === id && newById[id] === prevState.nodesById[id]);
      let nextSemanticTurns = prevState.semanticTurns;
      if (Array.isArray(semanticTurns)) {
        const prevTurns = prevState.semanticTurns;
        const turns: Record<number, (typeof semanticTurns)[number]> = {};
        let turnsUnchanged = Object.keys(prevTurns).length === semanticTurns.length;
        for (const turn of semanticTurns) {
          const prevTurn = prevTurns[turn.node_id];
          const unchanged = prevTurn !== undefined && structuralEqual(prevTurn, turn);
          turns[turn.node_id] = unchanged ? prevTurn : turn;
          if (!unchanged) turnsUnchanged = false;
        }
        nextSemanticTurns = turnsUnchanged ? prevTurns : turns;
      }
      const errorsUnchanged = Object.keys(prevErrors).length === Object.keys(nextErrors).length
        && Object.entries(nextErrors).every(([id, msg]) => prevErrors[Number(id)] === msg);
      set({
        nodesById: rowsUnchanged ? prevState.nodesById : newById,
        nodeIds: rowsUnchanged ? prevState.nodeIds : newIds,
        circuitOwnerships: reconciledOwnerships,
        semanticTurns: nextSemanticTurns,
        nodeErrors: errorsUnchanged ? prevErrors : nextErrors,
        taskRequests: openTaskRequests(prevState.taskRequests, newById),
        loading: false,
      });
      for (const [rawId, old] of Object.entries(oldById)) {
        const id = Number(rawId);
        const next = newById[id];
        if (old.status !== 'archived' && (!next || next.status === 'archived')) {
          disposeTerminal(id);
        }
      }
      lastFetchedAtMs = Date.now();
    } catch (e) {
      set({ error: formatError(e), loading: false });
    }
  });

  const refreshCircuitOwnerships = createCoalescedRefresh(async () => {
    const revision = circuitOwnershipsRevision;
    try {
      const rows = await api.listCircuitAgentOwnerships();
      if (revision !== circuitOwnershipsRevision) return;
      const { ownerships, changed } = reconcileOwnerships(get().circuitOwnerships, rows);
      if (changed) set({ circuitOwnerships: ownerships });
    } catch {
    }
  });

  const refreshIfStale = async (nodeIds?: number[]): Promise<void> => {
    const fresh = Date.now() - lastFetchedAtMs < REFRESH_IF_STALE_MS;
    if (fresh && (!nodeIds || nodeIds.every((id) => get().nodesById[id] !== undefined))) {
      return;
    }
    await fetchAgentNodes();
  };

  return {
  nodesById: {},
  nodeIds: [],
  circuitOwnerships: {},
  semanticTurns: {},
  nodeErrors: {},
  taskRequests: {},
  activeNodeId: null,
  loading: false,
  error: null,
  closingNodeIds: new Set(),
  stalledInputs: {},

  getAgentNodes: () => {
    const { nodesById, nodeIds } = get();
    return nodeIds.map(id => nodesById[id]).filter((n): n is AgentNode => n !== undefined);
  },

  getActiveNode: () => {
    const { nodesById, activeNodeId } = get();
    if (activeNodeId === null) return null;
    return nodesById[activeNodeId] ?? null;
  },

  getActiveMeshId: () => {
    const node = get().getActiveNode();
    return node?.mesh_id ?? null;
  },

  fetchAgentNodes,
  refreshIfStale,

  patchAgentNode: (id, patch) => {
    const current = get().nodesById[id];
    const shouldClearError = current !== undefined
      && patch.status !== undefined && patch.status !== 'error'
      && get().nodeErrors[id] !== undefined;
    const isNoOp = current !== undefined && !shouldClearError
      && Object.entries(patch).every(([key, value]) => {
        const held = (current as unknown as Record<string, unknown>)[key];
        return Object.is(held, value) || structuralEqual(held, value);
      });
    if (isNoOp) {
      optimisticLedger.release(id, Object.keys(patch) as AgentNodeField[]);
      return;
    }
    runtime.nodeRevision += 1;
    if (patch.status !== undefined) bumpRendererActivity('node_status');
    optimisticLedger.release(id, Object.keys(patch) as AgentNodeField[]);
    if (patch.status && !['idle', 'spawning', 'error'].includes(patch.status)) {
      runtime.spawnRequests.delete(id);
    }
    set((state) => {
      const row = state.nodesById[id];
      if (!row) return state;
      const clearError = patch.status !== undefined && patch.status !== 'error' && state.nodeErrors[id] !== undefined;
      if (!clearError) {
        return {
          nodesById: { ...state.nodesById, [id]: { ...row, ...patch } },
        };
      }
      const nextErrors = { ...state.nodeErrors };
      delete nextErrors[id];
      return {
        nodesById: { ...state.nodesById, [id]: { ...row, ...patch } },
        nodeErrors: nextErrors,
      };
    });
    if (patch.status !== undefined && !canAskForTask({ status: patch.status })) get().cancelTaskRequest(id);
    if (patch.status === 'archived') disposeTerminal(id);
  },
  patchCircuitOwnershipState: (runId, state) => {
    circuitOwnershipsRevision += 1;
    set((current) => {
      let changed = false;
      const circuitOwnerships = Object.fromEntries(
        Object.entries(current.circuitOwnerships).map(([nodeId, ownership]) => {
          if (ownership.run_id !== runId || ownership.state === state) return [nodeId, ownership];
          changed = true;
          return [nodeId, { ...ownership, state }];
        }),
      );
      return changed ? { circuitOwnerships } : current;
    });
  },
  refreshCircuitOwnerships,
  findAgentNode: (id) => get().nodesById[id],

  ...(() => {
    let attachment: 'idle' | 'attaching' | 'attached' = 'idle';
    let attachPromise: Promise<void> | null = null;

    let stallWatchAttached = false;

    return {
      initTerminalInputWatch: () => {
        if (stallWatchAttached) return;
        stallWatchAttached = true;
        api.subscribeTerminalInputStall((nodeId, stall) => get().setStalledInput(nodeId, stall));
      },
      initAttentionListeners: () => {
        get().initTerminalInputWatch();
        if (attachment === 'attached') return Promise.resolve();
        if (attachPromise) return attachPromise;

        attachment = 'attaching';
        const attempt = attachAgentNodeListeners({
          fetchAgentNodes: get().fetchAgentNodes,
          refreshIfStale: get().refreshIfStale,
          setActiveNode: get().setActiveNode,
          patchAgentNode: get().patchAgentNode,
          patchCircuitOwnershipState: get().patchCircuitOwnershipState,
          refreshCircuitOwnerships: get().refreshCircuitOwnerships,
          setSemanticTurn: get().setSemanticTurn,
          setNodeError: get().setNodeError,
          findAgentNode: get().findAgentNode,
          removeAgentNode: get().removeAgentNode,
        })
          .then(
            () => {
              attachment = 'attached';
            },
            (e) => {
              attachment = 'idle';
              throw e;
            },
          )
          .finally(() => {
            if (attachPromise === attempt) attachPromise = null;
          });
        attachPromise = attempt;
        return attempt;
      },
    };
  })(),

  ...createCreationSlice(set, get, runtime),

  ...createCloseSlice(set, get, runtime, optimisticLedger),

  ...createMutationSlice(set, get, optimisticSurface, optimisticLedger),

  setActiveNode: (id) => { set({ activeNodeId: id }); },

  ...createLifecycleSlice(set, get, runtime),

  setSemanticTurn: (id, turn) => {
    set((state) => {
      const held = state.semanticTurns[id];
      if (turn ? (held !== undefined && structuralEqual(held, turn)) : held === undefined) return state;
      const semanticTurns = { ...state.semanticTurns };
      if (turn) semanticTurns[id] = turn;
      else delete semanticTurns[id];
      return { semanticTurns };
    });
  },

  setNodeError: (id, error) => {
    set((state) => {
      if (error === null) {
        if (state.nodeErrors[id] === undefined) return {};
        const nodeErrors = { ...state.nodeErrors };
        delete nodeErrors[id];
        return { nodeErrors };
      }
      if (state.nodeErrors[id] === error) return {};
      return { nodeErrors: { ...state.nodeErrors, [id]: error } };
    });
  },

  setStalledInput: (nodeId, stall) => {
    set((state) => {
      const current = state.stalledInputs[nodeId];
      if (stall === null) {
        if (current === undefined) return {};
        const next = { ...state.stalledInputs };
        delete next[nodeId];
        return { stalledInputs: next };
      }
      if (current && current.pendingBytes === stall.pendingBytes && current.attempts === stall.attempts) {
        return {};
      }
      return { stalledInputs: { ...state.stalledInputs, [nodeId]: stall } };
    });
  },
  };
  });
}

function openTaskRequests(requests: Record<number, true>, nodesById: Record<number, AgentNode>): Record<number, true> {
  const open = Object.keys(requests).map(Number).filter((id) => {
    const node = nodesById[id];
    return node !== undefined && canAskForTask(node);
  });
  return open.length === Object.keys(requests).length
    ? requests
    : Object.fromEntries(open.map((id) => [id, true as const]));
}

export const useAgentNodeStore = createAgentNodeStore();
