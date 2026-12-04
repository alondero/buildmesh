/**
 * Event-listener module for `agentNodeStore` (issue #1054).
 *
 * Before this split, `initAttentionListeners` was a 130-line method on
 * `useAgentNodeStore` that inlined ten `listen<T>(...)` handlers. Each
 * handler reached into the store's private `set` and `get` directly —
 * the store's interface mixed actions, selectors, AND the event-driven
 * implementation. Three concerns in one place.
 *
 * After the split:
 *   - This module owns the event-name → action map (and the cache
 *     invalidation that two handlers also drive).
 *   - `agentNodeStore` owns the actions + state shape. Its
 *     `initAttentionListeners` becomes a one-line delegate.
 *   - Tests can swap in any object satisfying `AgentNodeActionSurface`
 *     to exercise dispatch in isolation — the surface is a typed seam
 *     with no transitive store imports.
 *
 * `circuit-run-updated` is the one exception (issue #2531): it is not a
 * node-lifecycle event, and six surfaces used to subscribe to it and
 * each re-implement the "is this about MY run?" filter. It now has its
 * own owner — `lib/streams/circuitRunStream` — and this module is one of
 * its consumers.
 *
 * Why a typed surface, not bare `set/get`
 * ----------------------------------------
 * The listener only needs to *dispatch* — it never reads the store
 * shape (except for the cache-invalidation lookup, which uses a
 * dedicated `findAgentNode(id)` action). Passing the whole
 * `useAgentNodeStore` would re-couple the listeners to every store
 * change. The narrow surface keeps the listeners re-attachable when
 * the store evolves.
 *
 * Why a function call, not a message bus
 * ---------------------------------------
 * Issue #1054's third leg ("replace cross-store writes with typed
 * message-passing") was considered and deferred: every other cross-
 * store reach in the repo uses the same `.getState().action(...)` /
 * imperative-wrapper convention, and the test injection points already
 * in place (`vi.mock('toastStore')`, `setWorktreeCloseActionResolverForTests`)
 * provide the isolation a message bus would otherwise buy. Adding a
 * second indirection here would add a new abstraction layer for no
 * testability gain. The dispatch surface is the smallest contract that
 * keeps the listeners testable.
 */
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

/**
 * Typed dispatch seam for the agent-node event listeners. The store
 * implements every method; tests can substitute a fake. Each method
 * has a single responsibility so the listeners stay one-liners.
 */
export interface AgentNodeActionSurface {
  /** Refetch the full node list (used by `node-created` /
   *  `node-deleted`). The store's `fetchAgentNodes` is the
   *  canonical implementation; tests that want to assert the dispatch
 *   alone can pass a spy. */
  fetchAgentNodes: () => Promise<void>;
  /** Conditional full refresh (issue #1751): skips the fan-out when the
   *  last snapshot is fresh and every scoped id is already known. Only
   *  for additive events (`node-created`); deletions (`node-deleted`)
   *  must always refetch, since presence in the cache is
   *  exactly what the fetch purges. */
  refreshIfStale: (nodeIds: number[]) => Promise<void>;
  /** Switch the active node synchronously (used by `node-activated`,
   *  the HTTP E2E test signal). */
  setActiveNode: (id: number | null) => void;
  /** Patch one or more columns of a single row. Used by every status
   *  transition (`awaiting_input`/`running`/`error`) and by
   *  `node-renamed`. */
  patchAgentNode: (id: number, patch: Partial<AgentNode>) => void;
  /** Patch every visible node owned by a Circuit run when its runner state changes. */
  patchCircuitOwnershipState: (runId: number, state: string) => void;
  /** Re-read the Circuit ownership ledger on its own. Needed because
   *  `patchCircuitOwnershipState` cannot introduce an ownership row the map
   *  has not seen yet — its match is by `run_id` over existing entries. */
  refreshCircuitOwnerships: () => Promise<void>;
  /** Set or clear the structured action shown above an awaiting terminal. */
  setSemanticTurn: (id: number, turn: SemanticTurnPayload | null) => void;
  setNodeError?: (id: number, error: string | null) => void;
  /** Read a single agent node by id — the cache-invalidation handlers
   *  need its git path. Returns `undefined` if the node is unknown
   *  (the caller treats that as a no-op; see `invalidateNodeCaches`
   *  for the structural-staleness reasoning). */
  findAgentNode: (id: number) => AgentNode | undefined;
  /** Drop a node the backend deleted (Circuit `CloseAgentNode`,
   *  cancelled-run retirement) and dispose its terminal. No-op when the
   *  row is already absent. */
  removeAgentNode: (id: number) => void;
}

// `attention-needed` / `attention-cleared` are the external
// AttentionHook protocol — the `session_id` payload key is the wire
// contract with already-deployed agent hooks (CONTEXT.md ambiguity #1
// says this stays as "session" intentionally). Map to the internal
// `node_id` alias for vocabulary consistency inside the store.
const SESSION_ID_KEY = 'session_id';

/**
 * Run every accumulated unlisten handle, isolating individual failures.
 *
 * A throwing handle must not strand the rest of the bus: the rollback path
 * rethrows its own registration error afterwards (that error is what Retry
 * reports), so letting a cleanup failure escape would both skip the
 * remaining unlistens and replace the error the caller needs to see. The
 * same holds for the returned cleanup handle — one broken event must not
 * leave the other nine subscribed. The failed handle is reported rather
 * than silently dropped: a listener that could not be unregistered is a
 * real leak, and the log is the only place that shows it.
 */
function runUnlistens(unlistens: ReadonlyArray<() => void>): void {
  for (const unlisten of unlistens) {
    try {
      unlisten();
    } catch (error) {
      console.warn('[agentNodeListeners] unlisten failed:', error);
    }
  }
}

/**
 * Subscribe every agent-node Tauri event the store cares about.
 * Returns a single async-aggregated unlisten handle (issue #547-style
 * aggregation). The store calls this from `initAttentionListeners`,
 * which gates it to one attachment at a time so React StrictMode's
 * double-mount doesn't double-register.
 *
 * Registration is all-or-nothing (issue #1524). `listen` is awaited
 * sequentially, so a rejection part-way through used to leave the
 * earlier handlers live on the Tauri event bus, the later ones
 * missing, and the caller recording success anyway — the symptom was a
 * half-wired store that a Retry could not repair. On failure the
 * accumulated handles are run and the rejection is rethrown, so the
 * next attempt starts from a clean bus and exactly one store update
 * lands per event.
 *
 * Each handler is a one-liner that dispatches to a store action, so
 * adding a new event means (1) a generated payload type, (2) a small
 * `patchAgentNode` / Circuit ownership line, (3) one entry here.
 */
export async function attachAgentNodeListeners(
  surface: AgentNodeActionSurface,
): Promise<() => void> {
  const unlistens: Array<() => void> = [];

  try {
    await registerAgentNodeListeners(surface, unlistens);
  } catch (e) {
    // Roll back every handler registered before the failure. Without
    // this the bus keeps a partial subscription set: the events that
    // did register would double-fire on a later retry, and the ones
    // that never registered stay silent.
    runUnlistens(unlistens);
    throw e;
  }

  return () => runUnlistens(unlistens);
}

/**
 * Await each `listen` in turn, appending its unlisten handle to
 * `unlistens`. The handles are handed in (rather than built here) so
 * the caller owns the single list that both the rollback path and the
 * returned cleanup handle read.
 */
async function registerAgentNodeListeners(
  surface: AgentNodeActionSurface,
  unlistens: Array<() => void>,
): Promise<void> {
  // `circuit-run-updated` is owned by `lib/streams/circuitRunStream` (issue
  // #2531): one backend subscription for the whole app, and the run-state
  // vocabulary (known / live / terminal) is derived once by the owner rather
  // than re-spelled here. This module is one of its consumers.
  //
  // The subscription is registered first so the store's all-or-nothing
  // rollback (issue #1524) still covers it: a failure further down tears this
  // one down with the rest, and the bus is clean rather than half-wired.
  unlistens.push(
    subscribeCircuitRunUpdates((update) => {
      // An event that named no run carries no state to reconcile.
      if (update.kind !== 'transition') return;
      if (update.known) {
        surface.patchCircuitOwnershipState(update.runId, update.state);
      }
      // The patch above only rewrites rows the map already holds, and the event
      // carries just `{ run_id, state }`, so the satellite re-read is what
      // introduces a node to the map (see `refreshCircuitOwnerships`).
      if (update.live) {
        void surface.refreshCircuitOwnerships();
      }
      // A terminal run has swept its remaining agents — a failed-run sweep
      // *archives* them, and archive emits no per-node event — so resync to
      // drop those cards. Deleted agents ride `node-deleted` instead.
      if (update.terminal) {
        void surface.fetchAgentNodes();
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
      // The normalized lifecycle event owns status; a late legacy clear has no revision.
    }),
  );

  // `agent-lifecycle` (issue #1364) is the normalized lifecycle event —
  // the wire carries the resulting status, the normalized kind, and the
  // full provider envelope. Both transports (this desktop bus and the
  // mobile /ws/events broadcast) share the one shape, so both clients
  // patch the affected node identically. The backend emits this event on
  // EVERY mark transition (alongside the legacy desktop `attention-needed`
  // event, which external hook consumers may still observe) — so this
  // handler is the ONLY store-side listener for marks; there is no
  // attention-needed store listener to duplicate its state mutations.
  // The status + health patches are batched into one `patchAgentNode` so
  // the store updates once per event.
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

  // `node-renamed` is the internal event emitted by `rename_agent_node`
  // (renamed from `session-renamed` in issue #490). The payload key
  // follows: `node_id`, not `session_id`.
  unlistens.push(
    await listen<NodeRenamedPayload>('node-renamed', (event) => {
      const { node_id: nodeId, name } = event.payload;
      surface.patchAgentNode(nodeId, { name });
    }),
  );

  // `node-created` is fired by the two-stage desktop spawn flow (after
  // creating the `pending` node, so the sidebar picks up the new node
  // before stage-2 finishes) and the HTTP-based E2E test server.
  // A refetch is race-free because the row is already committed by
  // the time the event fires. Scoped through `refreshIfStale` (issue
  // #1751): a genuinely new row always fetches, while a duplicate event
  // for an already-known row on the heels of a snapshot skips the
  // full-table fan-out.
  unlistens.push(
    await listen<NodeCreatedPayload>('node-created', async (event) => {
      await surface.refreshIfStale([event.payload.id]);
    }),
  );

  // `node-deleted` is emitted by the Agent Node delete seam whenever a row is
  // removed by a path the frontend did not drive — notably the Circuit
  // worker's `CloseAgentNode` step, including intermediate review verdicts
  // whose run has not yet terminated. Drop the node and dispose its terminal;
  // without this the deleted agent lingered as a ghost tab.
  unlistens.push(
    await listen<NodeDeletedPayload>('node-deleted', (event) => {
      surface.removeAgentNode(event.payload.node_id);
    }),
  );

  // `node-activated` is fired by the HTTP-based E2E test server.
  unlistens.push(
    await listen<NodeActivatedPayload>('node-activated', (event) => {
      surface.setActiveNode(event.payload.node_id);
    }),
  );

  // Two-stage spawn completion: backend reports the agent process is
  // up. The header chips' cached `null` for a node is structurally
  // wrong at this moment (the worktree now exists), so we invalidate
  // — issue #1004. No-op for an unseen node.
  unlistens.push(
    await listen<NodeSpawnCompletedPayload>('node-spawn-completed', (event) => {
      const nodeId = event.payload.node_id;
      // A hook may already have marked Ready or a human request during launch.
      // This event contains no status, so read the committed state.
      void surface.fetchAgentNodes();
      const node = surface.findAgentNode(nodeId);
      if (node) {
        invalidateNodeCaches(nodeId, getNodeGitPath(node));
      }
    }),
  );

  // Two-stage spawn failure: backend already updated the node's DB
  // status to 'error' before emitting — we mirror it in the store so
  // the sidebar/title-bar renders the red badge without a refetch.
  // The reason rides along in the same payload, so it is toasted here:
  // a red node with no cause is a dead end. A deferred attempt (the
  // backend left a Suspended node recoverable) is not a failure, and
  // says so in the payload — no badge, no toast.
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

/**
 * One failure, one toast.
 *
 * A spawn that fails because the harness binary is missing produces *two*
 * backend events: `provider-error` (the explanation, labelled with the
 * harness) and `node-spawn-failed` (the state change, carrying the same
 * reason). The toast stack's dedup key is provider + message, so a second
 * label means a second toast for one failure — two of the three slots gone.
 * The provider-error toast wins (it names the harness), so the spawn toast
 * is skipped when that exact reason is already on the stack. A spawn toast
 * reads `Node <id>: <reason>`, so its message differs from the bare reason
 * it carries and only a provider-error toast can match one. A later failure
 * with the same reason is suppressed the same way; its reason still reaches
 * that node's lifecycle record.
 */
function reportSpawnFailure(nodeId: number, reason: string): void {
  const alreadyShown = useToastStore.getState().toasts.some(
    (toast) => toast.message === reason,
  );
  if (alreadyShown) return;
  addToast('Spawn', `Node ${nodeId}: ${reason}`, 'error');
}
