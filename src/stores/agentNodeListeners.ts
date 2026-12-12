import { listen } from '../lib/tauri/eventListen';
import type { AttentionClearedPayload } from '../types/generated/AttentionClearedPayload';
import type { LifecycleChangedPayload } from '../types/generated/LifecycleChangedPayload';
import type { SemanticTurnPayload } from '../types/generated/SemanticTurnPayload';
import type { NodeRenamedPayload } from '../types/generated/NodeRenamedPayload';
import type { NodeCreatedPayload } from '../types/generated/NodeCreatedPayload';
import type { NodeDeletedPayload } from '../types/generated/NodeDeletedPayload';
import type { NodeActivatedPayload } from '../types/generated/NodeActivatedPayload';
import type { NodeSpawnCompletedPayload } from '../types/generated/NodeSpawnCompletedPayload';
import type { NodeSpawnFailedPayload } from '../types/generated/NodeSpawnFailedPayload';
import type { AgentNode } from '../types/generated/AgentNode';
import type { CircuitPrReadyPayload } from '../types/generated/CircuitEvents';
import { subscribeCircuitRunUpdates } from '../lib/streams/circuitRunStream';
import { invalidateNodeCaches } from '../hooks/invalidateNodeCaches';
import { getNodeGitPath } from '../lib/paths';
import { lifecycleNodePatch } from '../lib/status';
import { addToast, useToastStore } from './toastStore';

export interface AgentNodeActionSurface {
  fetchAgentNodes: () => Promise<void>;
  refreshIfStale: (nodeIds: number[]) => Promise<void>;
  setActiveNode: (id: number | null) => void;
  patchAgentNode: (id: number, patch: Partial<AgentNode>) => void;
  patchCircuitOwnershipState: (runId: number, state: string) => void;
  refreshCircuitOwnerships: () => Promise<void>;
  setSemanticTurn: (id: number, turn: SemanticTurnPayload | null) => void;
  setNodeError?: (id: number, error: string | null) => void;
  findAgentNode: (id: number) => AgentNode | undefined;
  removeAgentNode: (id: number) => void;
}

const SESSION_ID_KEY = 'session_id';

/**
 * Whether this bundle should listen for the test-only `node-activated`
 * event. Vite freezes `import.meta.env.MODE` at build time, so a shipped
 * build never registers the handler and never appears in its listener
 * list; `vite dev` and `vitest` keep it because the end-to-end test server
 * drives activation through it.
 */
export function subscribesToNodeActivated(mode: string = import.meta.env.MODE): boolean {
  return mode !== 'production';
}

function runUnlistens(unlistens: ReadonlyArray<() => void>): void {
  for (const unlisten of unlistens) {
    try {
      unlisten();
    } catch (error) {
      console.warn('[agentNodeListeners] unlisten failed:', error);
    }
  }
}

export async function attachAgentNodeListeners(
  surface: AgentNodeActionSurface,
): Promise<() => void> {
  const unlistens: Array<() => void> = [];

  try {
    await registerAgentNodeListeners(surface, unlistens);
  } catch (e) {
    runUnlistens(unlistens);
    throw e;
  }

  return () => runUnlistens(unlistens);
}

async function registerAgentNodeListeners(
  surface: AgentNodeActionSurface,
  unlistens: Array<() => void>,
): Promise<void> {
  unlistens.push(
    subscribeCircuitRunUpdates((update) => {
      if (update.kind !== 'transition') return;
      if (update.known) {
        surface.patchCircuitOwnershipState(update.runId, update.state);
      }
      if (update.live) {
        void surface.refreshCircuitOwnerships();
      }
    }),
  );

  unlistens.push(
    await listen<CircuitPrReadyPayload>('circuit-pr-ready', ({ payload }) => {
      const node = surface.findAgentNode(payload.node_id);
      if (node) invalidateNodeCaches(node.id, getNodeGitPath(node));
    }),
  );

  unlistens.push(
    await listen<AttentionClearedPayload>('attention-cleared', (event) => {
      const nodeId = event.payload[SESSION_ID_KEY];
      surface.setSemanticTurn(nodeId, null);
    }),
  );

  unlistens.push(
    await listen<LifecycleChangedPayload>('agent-lifecycle', (event) => {
      const nodeId = event.payload.session_id;
      surface.patchAgentNode(nodeId, lifecycleNodePatch(event.payload));
      if (event.payload.kind === 'signal_unavailable' || event.payload.kind === 'process_running') {
        return;
      }
      if (event.payload.semantic_turn) {
        surface.setSemanticTurn(nodeId, event.payload.semantic_turn);
      } else if (
        event.payload.kind === 'work_resumed' ||
        event.payload.kind === 'turn_completed' ||
        event.payload.kind === 'input_required' ||
        event.payload.kind === 'permission_requested' ||
        event.payload.kind === 'question_requested'
      ) {
        surface.setSemanticTurn(nodeId, null);
      }
    }),
  );

  unlistens.push(
    await listen<NodeRenamedPayload>('node-renamed', (event) => {
      const { node_id: nodeId, name } = event.payload;
      surface.patchAgentNode(nodeId, { name });
    }),
  );

  unlistens.push(
    await listen<NodeCreatedPayload>('node-created', async (event) => {
      await surface.refreshIfStale([event.payload.id]);
    }),
  );

  unlistens.push(
    await listen<NodeDeletedPayload>('node-deleted', (event) => {
      surface.removeAgentNode(event.payload.node_id);
    }),
  );

  // `node-activated` is emitted only by the HTTP end-to-end test server
  // (`src-tauri/src/commands/test.rs`), never by the shipped backend, so
  // only development and test bundles subscribe to it. Selecting a node is
  // a local store write in production.
  if (subscribesToNodeActivated()) {
    unlistens.push(
      await listen<NodeActivatedPayload>('node-activated', (event) => {
        surface.setActiveNode(event.payload.node_id);
      }),
    );
  }

  unlistens.push(
    await listen<NodeSpawnCompletedPayload>('node-spawn-completed', (event) => {
      const nodeId = event.payload.node_id;
      void surface.fetchAgentNodes();
      const node = surface.findAgentNode(nodeId);
      if (node) {
        invalidateNodeCaches(nodeId, getNodeGitPath(node));
      }
    }),
  );

  unlistens.push(
    await listen<NodeSpawnFailedPayload>('node-spawn-failed', (event) => {
      if (!event.payload.node_failed) return;
      const node = surface.findAgentNode(event.payload.node_id);
      if (node && ['idle', 'spawning', 'error'].includes(node.status)) {
        surface.patchAgentNode(event.payload.node_id, { status: 'error' });
      }
      surface.setNodeError?.(event.payload.node_id, event.payload.error);
      reportSpawnFailure(event.payload.node_id, event.payload.error);
    }),
  );
}

function reportSpawnFailure(nodeId: number, reason: string): void {
  const alreadyShown = useToastStore.getState().toasts.some(
    (toast) => toast.message === reason,
  );
  if (alreadyShown) return;
  addToast('Spawn', `Node ${nodeId}: ${reason}`, 'error');
}
