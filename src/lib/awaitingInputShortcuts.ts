import { useAgentNodeStore } from '../stores/agentNodeStore';
import { useMeshStore } from '../stores/meshStore';
import { useUIStore } from '../stores/uiStore';
import { focusNode } from './navigation';
import type { AgentNode } from '../types/generated/AgentNode';

export function nextAwaitingNodeId(): number | null {
  const state = useAgentNodeStore.getState();
  const activeNode = state.getActiveNode();
  const meshId = useUIStore.getState().viewMode === 'chat'
    ? useMeshStore.getState().selectedMeshId
    : activeNode?.mesh_id;
  if (meshId == null) return null;

  // Issue #1384 — iterate `nodeIds` and dereference through `nodesById`
  // rather than the removed `agentNodes` array. The derived getter
  // `getAgentNodes()` would also work but allocates a fresh array per
  // call, which the imperative filter+sort path doesn't need.
  const meshNodes: AgentNode[] = [];
  for (const id of state.nodeIds) {
    const n = state.nodesById[id];
    if (n && n.mesh_id === meshId) meshNodes.push(n);
  }
  meshNodes.sort((a, b) => a.position - b.position);

  const len = meshNodes.length;
  const currentIndex = meshNodes.findIndex(s => s.id === activeNode?.id);

  // Walk forward from `currentIndex + 1` and return the first awaiting node
  // found. Falling off the end of the list means we wrap: scan from index 0
  // up to and including the original position. The `(i + 1) % len` offset
  // and `count <= len` bound combine to a single forward pass with implicit
  // wrap — no second loop, no set lookup. `count <= len` (not `<`) is the
  // subtle bit: the extra iteration re-examines the current index, which
  // returns the active node itself when it's the only awaiting one — i.e.
  // "I want the next awaiting node, but I'm already on it" → no-op fallback
  // to the same id rather than `null` (acceptance criterion: "no-op when
  // no nodes are awaiting input" — pressing Ctrl+. on the only awaiting
  // node is *not* that case, it's a deliberate re-focus).
  for (let count = 1; count <= len; count++) {
    const i = (currentIndex + count) % len;
    const candidate = meshNodes[i];
    if (candidate.status === 'awaiting_input') {
      return candidate.id;
    }
  }
  return null;
}

/**
 * Convenience entry point used by the App.tsx shortcut handler — runs the
 * pure cycle logic and applies the result via `activateNode`. Returning
 * the chosen id (or null) keeps the handler's "did anything happen?" branch
 * trivial for future observability hooks (toast, status-line counter, etc.)
 * without coupling this module to a logger.
 */
export function jumpToNextAwaitingNode(): number | null {
  const nextId = nextAwaitingNodeId();
  if (nextId !== null) {
    focusNode(nextId, { view: useUIStore.getState().viewMode === 'chat' ? 'mesh' : 'current' });
  }
  return nextId;
}
