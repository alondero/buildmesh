import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { invoke } from '@tauri-apps/api/core';
import { emit } from '@tauri-apps/api/event';
import { createElement } from 'react';
import { render, screen, waitFor } from '@testing-library/react';
import {
  REFRESH_IF_STALE_MS,
  setWorktreeCloseActionResolverForTests,
  useAgentNodeStore,
} from '../../src/stores/agentNodeStore';
import * as api from '../../src/lib/tauri';
import { attachAgentNodeListeners } from '../../src/stores/agentNodeListeners';
import { useMeshStore } from '../../src/stores/meshStore';
import { useUIStore } from '../../src/stores/uiStore';
import { useWorktreeClosePromptStore } from '../../src/stores/worktreeClosePromptStore';
import type { WorktreeCloseSafety } from '../../src/lib/worktreeClose';
import { seedAgentNodes } from './helpers/seedAgentNodes';
import { getCircuitNodePresentation } from '../../src/lib/circuitNodePresentation';
import { NodeStatusGlyph } from '../../src/components/shared/NodeStatusGlyph';
import { getNodeStatusConfig } from '../../src/lib/status';

// Issue #647: `agentNodeStore.deleteAgentNode` disposes the xterm terminal
// BEFORE the `delete_agent_node` IPC commits. On failure the restored row
// re-mounts an xterm bound to a dead PTY (the agent was already killed by
// the warn-only `kill_agent` path), so the user sees a blank terminal +
// a dead agent and has to click × again. Mock the dispose seam here so the
// test can pin both:
//   - "dispose runs AFTER delete_agent_node resolves successfully"
//   - "dispose does NOT run if delete_agent_node rejects" (terminal stays
//      live so the restored row can re-attach with its scrollback).
// `Terminal.tsx` is a React component, so we mock it as a module — only
// `disposeTerminal` is exercised here.
vi.mock('../../src/components/Terminal/Terminal', () => ({
  disposeTerminal: vi.fn(),
  AgentTerminal: () => null,
}));

// Issue #1001 — `deleteAgentNode` Phase 2 (delete_commit) now surfaces
// its failure via the shared `addToast` wrapper from `stores/toastStore`
// instead of writing to `state.error` (which would produce a duplicate
// 'System' toast alongside the explicit 'Node' toast). Mock the wrapper
// the same way `Terminal.tsx` is mocked above — production code imports
// the named export, tests capture the spy via `vi.mocked(addToast)`.
const { addToastMock } = vi.hoisted(() => ({
  addToastMock: vi.fn(),
}));
vi.mock('../../src/stores/toastStore', () => ({
  addToast: addToastMock,
  // `dismissToast` is exported by the module but isn't exercised by this
  // test file; pass through to keep the module shape intact.
  dismissToast: vi.fn(),
}));

import { disposeTerminal } from '../../src/components/Terminal/Terminal';
import { addToast } from '../../src/stores/toastStore';
import type { AgentNode } from '../../src/types/generated/AgentNode';

const mockDisposeTerminal = disposeTerminal as ReturnType<typeof vi.fn>;
const mockAddToast = vi.mocked(addToast);

const mockInvoke = invoke as ReturnType<typeof vi.fn>;
const mockEmit = emit as ReturnType<typeof vi.fn>;

function makeNode(overrides: Partial<AgentNode> = {}): AgentNode {
  return {
    id: 1, mesh_id: 1, name: 'bold-keen-brook', path: '/a', branch: 'main',
    env: 'windows', provider: 'anthropic', status: 'idle', created_at: '',
    use_worktree: true, position: 0,
    ...overrides,
  };
}

function StoreBackedCircuitIndicator({ nodeId }: { nodeId: number }) {
  const node = useAgentNodeStore(s => s.nodesById[nodeId]);
  const ownership = useAgentNodeStore(s => s.circuitOwnerships[nodeId]);
  if (!node) return null;
  const config = getNodeStatusConfig(node);
  return createElement(NodeStatusGlyph, {
    shape: config.glyph,
    colorClass: config.color,
    statusLabel: config.label,
    statusTitle: config.title,
    circuit: getCircuitNodePresentation(node, ownership),
  });
}

// Issue #1384 — seed the normalized store state via the shared
// `seedAgentNodes` helper (see ./helpers/seedAgentNodes.ts). Tests
// that need non-canonical id order (the awaiting-input cycle, the
// grid-controls scramble) call `useAgentNodeStore.setState({ nodesById,
// nodeIds })` directly.

function makeSafety(overrides: Partial<WorktreeCloseSafety> = {}): WorktreeCloseSafety {
  return {
    worktree_path: '/a/.claude/worktrees/bold-keen-brook',
    has_uncommitted: false,
    has_unpushed: false,
    is_detached: false,
    ...overrides,
  };
}

function mockDeleteFlow(safety: WorktreeCloseSafety) {
  mockInvoke.mockImplementation((cmd: string) => {
    if (cmd === 'get_worktree_close_safety') return Promise.resolve(safety);
    return Promise.resolve(undefined);
  });
}

describe('useAgentNodeStore', () => {
  beforeEach(() => {
    useAgentNodeStore.setState({
      nodesById: {},
      nodeIds: [],
      activeNodeId: null,
      circuitOwnerships: {},
      loading: false,
      error: null,
      closingNodeIds: new Set(),
    });
    vi.clearAllMocks();
    setWorktreeCloseActionResolverForTests();
    // selectProviderForMesh reaches into useMeshStore — keep it clean too so
    // a leftover selectedMeshId from a sibling test can't mask a rollback bug.
    useMeshStore.setState({
      meshes: [],
      meshesById: new Map(),
      selectedMeshId: null,
      loading: false,
      error: null,
    });
    // The #644 regression test drives the real prompt-store resolver; a
    // leftover pending from a sibling test would silently settle an
    // unrelated promise as 'cancel' on the first request() call.
    useWorktreeClosePromptStore.setState({ pending: null });
  });

  describe('fetchAgentNodes', () => {
    it('hydrates circuit ownership alongside the node list', async () => {
      const node = makeNode({ id: 7 });
      mockInvoke.mockImplementation((command: string) => {
        if (command === 'list_agent_nodes') return Promise.resolve([node]);
        if (command === 'list_circuit_agent_ownerships') {
          return Promise.resolve([
            {
              node_id: 7,
              run_id: 2,
              circuit_id: 9,
              circuit_name: 'Issue-driven review',
              state: 'running',
            },
          ]);
        }
        return Promise.resolve([]);
      });

      await useAgentNodeStore.getState().fetchAgentNodes();

      expect(useAgentNodeStore.getState().circuitOwnerships[7]).toEqual({
        node_id: 7,
        run_id: 2,
        circuit_id: 9,
        circuit_name: 'Issue-driven review',
        state: 'running',
      });
    });

    it('preserves ownership row identity for unchanged rows across a full fetch', async () => {
      const node = makeNode({ id: 7 });
      const ownership = {
        node_id: 7, run_id: 1, circuit_id: 1, circuit_name: 'Review',
        state: 'running', parent_node_id: null,
      };
      useAgentNodeStore.setState({ circuitOwnerships: { 7: ownership } });
      mockInvoke.mockImplementation((command: string) => {
        if (command === 'list_agent_nodes') return Promise.resolve([node]);
        // A fresh but field-identical row, as the IPC deserialiser produces.
        if (command === 'list_circuit_agent_ownerships') return Promise.resolve([{ ...ownership }]);
        return Promise.resolve(undefined);
      });

      await useAgentNodeStore.getState().fetchAgentNodes();

      // Same reference ⇒ per-id subscribers skip the render on an unrelated
      // full refetch (the reconciliation both read paths now share).
      expect(useAgentNodeStore.getState().circuitOwnerships[7]).toBe(ownership);
    });

    it('populates agent nodes on success', async () => {
      const nodes = [makeNode()];
      mockInvoke.mockResolvedValueOnce(nodes);

      await useAgentNodeStore.getState().fetchAgentNodes();

      // Issue #1384 — read via `getAgentNodes()` (the derived getter) so
      // the test asserts the same shape consumers downstream will see.
      expect(useAgentNodeStore.getState().getAgentNodes()).toEqual(nodes);
      expect(useAgentNodeStore.getState().loading).toBe(false);
    });

    // Issue #1384 — the perf contract. Polling (or any fetch) that does
    // not mutate a node must NOT change that node's object identity, so
    // per-id subscribers skip the render. Without the reconciliation,
    // every fetch would replace every entry with a fresh IPC-parsed
    // object, defeating the normalisation.
    it('preserves object identity for unchanged nodes across a fetch', async () => {
      const node = makeNode({ id: 7, status: 'idle' });
      seedAgentNodes([node]);

      // Same wire shape, parsed fresh — the IPC layer always returns a
      // new object tree, so the test has to mirror that.
      mockInvoke.mockResolvedValueOnce([{ ...node }]);

      const refBefore = useAgentNodeStore.getState().nodesById[7];
      await useAgentNodeStore.getState().fetchAgentNodes();
      const refAfter = useAgentNodeStore.getState().nodesById[7];

      expect(refAfter).toBe(refBefore);
    });

    it('allocates a new reference for a node whose serialized fields changed', async () => {
      const node = makeNode({ id: 7, status: 'idle' });
      seedAgentNodes([node]);

      // The wire shape carries a real change (status flipped).
      mockInvoke.mockResolvedValueOnce([{ ...node, status: 'running' }]);

      const refBefore = useAgentNodeStore.getState().nodesById[7];
      await useAgentNodeStore.getState().fetchAgentNodes();
      const refAfter = useAgentNodeStore.getState().nodesById[7];

      expect(refAfter).not.toBe(refBefore);
      expect(refAfter?.status).toBe('running');
    });

    it('sets error on fetch failure', async () => {
      mockInvoke.mockRejectedValueOnce(new Error('timeout'));

      await useAgentNodeStore.getState().fetchAgentNodes();

      expect(useAgentNodeStore.getState().error).toContain('timeout');
    });

    it('retains every satellite cache when its read fails transiently', async () => {
      const node = makeNode({ id: 12 });
      const ownership = { node_id: 12, run_id: 4, circuit_id: 2, circuit_name: 'Review', state: 'running', parent_node_id: null };
      const semanticTurn = { node_id: 12, kind: 'turn_finished' as const, description: 'ready for review' };
      useAgentNodeStore.setState({
        circuitOwnerships: { 12: ownership },
        semanticTurns: { 12: semanticTurn },
      });
      mockInvoke.mockImplementation((command: string) => {
        if (command === 'list_agent_nodes') return Promise.resolve([node]);
        return Promise.reject(new Error(`${command} unavailable`));
      });

      await useAgentNodeStore.getState().fetchAgentNodes();

      expect(useAgentNodeStore.getState().circuitOwnerships[12]).toEqual(ownership);
      expect(useAgentNodeStore.getState().semanticTurns[12]).toEqual(semanticTurn);
    });

    it('never publishes an in-flight snapshot over a newer node lifecycle event', async () => {
      const old = makeNode({ id: 7, status: 'running' });
      const ready = makeNode({ id: 7, status: 'ready' });
      useAgentNodeStore.setState({ nodesById: { 7: old }, nodeIds: [7] });
      let resolveOld!: (nodes: AgentNode[]) => void;
      let calls = 0;
      const pending = new Promise<AgentNode[]>(resolve => { resolveOld = resolve; });
      mockInvoke.mockImplementation((command: string) => command === 'list_agent_nodes'
        ? (++calls === 1 ? pending : Promise.resolve([ready])) : Promise.resolve([]));
      const fetching = useAgentNodeStore.getState().fetchAgentNodes();
      await Promise.resolve();
      useAgentNodeStore.getState().patchAgentNode(7, { status: 'ready' });
      const seen: string[] = [];
      const unsubscribe = useAgentNodeStore.subscribe(state => seen.push(state.nodesById[7].status));
      resolveOld([old]);
      await fetching;
      await vi.waitFor(() => expect(calls).toBe(2));
      unsubscribe();
      expect(seen).not.toContain('running');
      expect(useAgentNodeStore.getState().nodesById[7].status).toBe('ready');
      expect(calls).toBe(2);
    });

    it('does not let an older refresh overwrite a newer Circuit snapshot', async () => {
      const oldNode = makeNode({ id: 7, name: 'old' });
      const newNode = makeNode({ id: 7, name: 'new' });
      let listCalls = 0;
      let resolveOld!: (nodes: AgentNode[]) => void;
      const oldResponse = new Promise<AgentNode[]>(resolve => { resolveOld = resolve; });
      mockInvoke.mockImplementation((command: string) => {
        if (command === 'list_agent_nodes') {
          listCalls += 1;
          return listCalls === 1 ? oldResponse : Promise.resolve([newNode]);
        }
        if (command === 'list_circuit_agent_ownerships') {
          return listCalls === 1
            ? oldResponse.then(() => [{ node_id: 7, run_id: 1, circuit_id: 1, circuit_name: 'old', state: 'running', parent_node_id: null }])
            : Promise.resolve([{ node_id: 7, run_id: 2, circuit_id: 1, circuit_name: 'new', state: 'completed', parent_node_id: null }]);
        }
        return Promise.resolve([]);
      });

      const first = useAgentNodeStore.getState().fetchAgentNodes();
      await Promise.resolve();
      const second = useAgentNodeStore.getState().fetchAgentNodes();
      resolveOld([oldNode]);
      await first;
      await second;

      expect(useAgentNodeStore.getState().nodesById[7]?.name).toBe('new');
      expect(useAgentNodeStore.getState().circuitOwnerships[7]?.run_id).toBe(2);
    });

    it('lets an older refresh settle first before applying a newer snapshot', async () => {
      const oldNode = makeNode({ id: 9, name: 'old' });
      const newNode = makeNode({ id: 9, name: 'new' });
      let listCalls = 0;
      let resolveOld!: (nodes: AgentNode[]) => void;
      let resolveNew!: (nodes: AgentNode[]) => void;
      const oldResponse = new Promise<AgentNode[]>(resolve => { resolveOld = resolve; });
      const newResponse = new Promise<AgentNode[]>(resolve => { resolveNew = resolve; });
      mockInvoke.mockImplementation((command: string) => {
        if (command === 'list_agent_nodes') {
          listCalls += 1;
          return listCalls === 1 ? oldResponse : newResponse;
        }
        return Promise.resolve([]);
      });

      const first = useAgentNodeStore.getState().fetchAgentNodes();
      await Promise.resolve();
      const second = useAgentNodeStore.getState().fetchAgentNodes();
      resolveOld([oldNode]);
      await first;
      expect(useAgentNodeStore.getState().nodesById[9]?.name).toBe('old');
      resolveNew([newNode]);
      await second;

      expect(useAgentNodeStore.getState().nodesById[9]?.name).toBe('new');
    });

    it('ignores a stale refresh rejection after a newer refresh succeeds', async () => {
      const node = makeNode({ id: 8, name: 'new' });
      let listCalls = 0;
      let rejectOld!: (reason: Error) => void;
      const oldResponse = new Promise<AgentNode[]>((_, reject) => { rejectOld = reject; });
      mockInvoke.mockImplementation((command: string) => {
        if (command === 'list_agent_nodes') {
          listCalls += 1;
          return listCalls === 1 ? oldResponse : Promise.resolve([node]);
        }
        return Promise.resolve([]);
      });

      const first = useAgentNodeStore.getState().fetchAgentNodes();
      await Promise.resolve();
      rejectOld(new Error('stale timeout'));
      await first;
      await useAgentNodeStore.getState().fetchAgentNodes();

      expect(useAgentNodeStore.getState().nodesById[8]?.name).toBe('new');
      expect(useAgentNodeStore.getState().error).toBeNull();
    });
  });

  describe('refreshIfStale (issue #1751)', () => {
    function mockSingleNode(node: AgentNode) {
      mockInvoke.mockImplementation((command: string) => {
        if (command === 'list_agent_nodes') return Promise.resolve([node]);
        return Promise.resolve([]);
      });
    }

    it('skips the fan-out when the snapshot is fresh and every scoped id is known', async () => {
      const node = makeNode({ id: 7 });
      mockSingleNode(node);
      await useAgentNodeStore.getState().fetchAgentNodes();
      mockInvoke.mockClear();

      await useAgentNodeStore.getState().refreshIfStale([7]);

      // Duplicate-event path: the row is already in the map on the heels
      // of a snapshot, so no full-table refetch fires.
      expect(mockInvoke).not.toHaveBeenCalledWith('list_agent_nodes');
    });

    it('fetches for an unknown scoped id even when the snapshot is fresh', async () => {
      const node = makeNode({ id: 7 });
      mockSingleNode(node);
      await useAgentNodeStore.getState().fetchAgentNodes();
      mockInvoke.mockClear();

      // Genuinely new row: the event carries an id the map has never
      // seen, so the conditional refresh degrades to a full fetch.
      await useAgentNodeStore.getState().refreshIfStale([7, 99]);

      expect(mockInvoke).toHaveBeenCalledWith('list_agent_nodes');
    });

    it('fetches again once the freshness window expires', async () => {
      const node = makeNode({ id: 7 });
      mockSingleNode(node);
      await useAgentNodeStore.getState().fetchAgentNodes();
      mockInvoke.mockClear();

      // Unscoped + fresh still skips.
      await useAgentNodeStore.getState().refreshIfStale();
      expect(mockInvoke).not.toHaveBeenCalledWith('list_agent_nodes');

      vi.useFakeTimers({ toFake: ['Date'] });
      try {
        vi.setSystemTime(Date.now() + REFRESH_IF_STALE_MS + 1000);
        await useAgentNodeStore.getState().refreshIfStale([7]);
      } finally {
        vi.useRealTimers();
      }
      expect(mockInvoke).toHaveBeenCalledWith('list_agent_nodes');
    });

    it('a failed fetch does not stamp freshness, so the next event retries', async () => {
      const node = makeNode({ id: 7 });
      mockSingleNode(node);
      await useAgentNodeStore.getState().fetchAgentNodes();

      // A transient failure preserves the previous stamp instead of
      // treating the failed snapshot as fresh...
      mockInvoke.mockImplementation((command: string) => {
        if (command === 'list_agent_nodes') return Promise.reject(new Error('db locked'));
        return Promise.resolve([]);
      });
      await useAgentNodeStore.getState().fetchAgentNodes();
      expect(useAgentNodeStore.getState().error).not.toBeNull();

      // ...so a scoped check against the last good snapshot still skips.
      mockSingleNode(node);
      mockInvoke.mockClear();
      await useAgentNodeStore.getState().refreshIfStale([7]);
      expect(mockInvoke).not.toHaveBeenCalledWith('list_agent_nodes');
    });
  });

  describe('getActiveNode', () => {
    it('returns null when no active node', () => {
      expect(useAgentNodeStore.getState().getActiveNode()).toBeNull();
    });

    it('returns the active node when set', () => {
      const node = makeNode({ id: 5 });
      seedAgentNodes([node], 5);

      expect(useAgentNodeStore.getState().getActiveNode()).toEqual(node);
    });

    it('returns null if activeNodeId does not match any node', () => {
      seedAgentNodes([makeNode({ id: 5 })], 99);

      expect(useAgentNodeStore.getState().getActiveNode()).toBeNull();
    });
  });

  describe('getActiveMeshId', () => {
    it('returns mesh_id of active node', () => {
      seedAgentNodes([makeNode({ id: 3, mesh_id: 7 })], 3);

      expect(useAgentNodeStore.getState().getActiveMeshId()).toBe(7);
    });

    it('returns null when no active node', () => {
      expect(useAgentNodeStore.getState().getActiveMeshId()).toBeNull();
    });
  });

  describe('patchAgentNode no-op identity (issue #3141)', () => {
    it('keeps state, nodesById and node identity when every patched field is already equal', () => {
      const node = makeNode({ id: 5, status: 'running', signal_health: 'unavailable' });
      seedAgentNodes([node]);
      const before = useAgentNodeStore.getState();

      useAgentNodeStore.getState().patchAgentNode(5, { signal_health: 'unavailable' });

      const after = useAgentNodeStore.getState();
      expect(after).toBe(before);
      expect(after.nodesById).toBe(before.nodesById);
      expect(after.nodesById[5]).toBe(node);

      useAgentNodeStore.getState().patchAgentNode(5, { status: 'running', name: node.name });
      expect(useAgentNodeStore.getState()).toBe(before);
    });

    it('treats a structurally equal lifecycle payload as a no-op', () => {
      const lifecycle = { kind: 'turn_running', status: 'running', timestamp: 't0' } as unknown as AgentNode['lifecycle'];
      const node = makeNode({ id: 5, status: 'running', lifecycle });
      seedAgentNodes([node]);
      const before = useAgentNodeStore.getState();

      useAgentNodeStore.getState().patchAgentNode(5, {
        lifecycle: { kind: 'turn_running', status: 'running', timestamp: 't0' } as unknown as AgentNode['lifecycle'],
      });

      expect(useAgentNodeStore.getState()).toBe(before);
      expect(useAgentNodeStore.getState().nodesById[5]).toBe(node);
    });

    it('still publishes a real change, and still clears a node error on a status patch', () => {
      const node = makeNode({ id: 5, status: 'running' });
      seedAgentNodes([node]);
      useAgentNodeStore.setState({ nodeErrors: { 5: 'boom' } });
      const withError = useAgentNodeStore.getState();

      useAgentNodeStore.getState().patchAgentNode(5, { status: 'running' });
      const cleared = useAgentNodeStore.getState();
      expect(cleared).not.toBe(withError);
      expect(cleared.nodeErrors[5]).toBeUndefined();

      useAgentNodeStore.getState().patchAgentNode(5, { status: 'idle' });
      const changed = useAgentNodeStore.getState();
      expect(changed.nodesById[5]).not.toBe(cleared.nodesById[5]);
      expect(changed.nodesById[5].status).toBe('idle');
    });
  });

  describe('archived terminal disposal (issue #3138)', () => {
    it('disposes the terminal when a patch archives the node, keeping the archived row', () => {
      const node = makeNode({ id: 5, status: 'running' });
      seedAgentNodes([node]);

      useAgentNodeStore.getState().patchAgentNode(5, { status: 'archived' });

      expect(useAgentNodeStore.getState().nodesById[5]?.status).toBe('archived');
      expect(mockDisposeTerminal).toHaveBeenCalledTimes(1);
      expect(mockDisposeTerminal).toHaveBeenCalledWith(5);
    });

    it('does not dispose the terminal for a non-archived patch', () => {
      seedAgentNodes([makeNode({ id: 5, status: 'running' })]);

      useAgentNodeStore.getState().patchAgentNode(5, { status: 'awaiting_input' });

      expect(mockDisposeTerminal).not.toHaveBeenCalled();
    });

    it('does not dispose the terminal when a patch restores an archived node', () => {
      seedAgentNodes([makeNode({ id: 5, status: 'archived' })]);

      useAgentNodeStore.getState().patchAgentNode(5, { status: 'suspended' });

      expect(useAgentNodeStore.getState().nodesById[5]?.status).toBe('suspended');
      expect(mockDisposeTerminal).not.toHaveBeenCalled();
    });

    it('disposes the terminal when fetch reconcile sees the node archived', async () => {
      const node = makeNode({ id: 5, status: 'running' });
      seedAgentNodes([node]);
      mockInvoke.mockImplementation((command: string) => command === 'list_agent_nodes'
        ? Promise.resolve([{ ...node, status: 'archived' }])
        : Promise.resolve([]));

      await useAgentNodeStore.getState().fetchAgentNodes();

      expect(useAgentNodeStore.getState().nodesById[5]?.status).toBe('archived');
      expect(mockDisposeTerminal).toHaveBeenCalledWith(5);
    });

    it('disposes the terminal when fetch reconcile drops the node from the active snapshot', async () => {
      seedAgentNodes([makeNode({ id: 5, status: 'running' }), makeNode({ id: 6, status: 'running' })]);
      mockInvoke.mockImplementation((command: string) => command === 'list_agent_nodes'
        ? Promise.resolve([makeNode({ id: 6, status: 'running' })])
        : Promise.resolve([]));

      await useAgentNodeStore.getState().fetchAgentNodes();

      expect(useAgentNodeStore.getState().nodesById[5]).toBeUndefined();
      expect(mockDisposeTerminal).toHaveBeenCalledWith(5);
      expect(mockDisposeTerminal).not.toHaveBeenCalledWith(6);
    });

    it('keeps the terminal when fetch keeps the node live', async () => {
      const node = makeNode({ id: 5, status: 'running' });
      seedAgentNodes([node]);
      mockInvoke.mockImplementation((command: string) => command === 'list_agent_nodes'
        ? Promise.resolve([node])
        : Promise.resolve([]));

      await useAgentNodeStore.getState().fetchAgentNodes();

      expect(mockDisposeTerminal).not.toHaveBeenCalled();
    });

    it('does not dispose terminals when fetch fails', async () => {
      seedAgentNodes([makeNode({ id: 5, status: 'running' })]);
      mockInvoke.mockImplementation((command: string) => command === 'list_agent_nodes'
        ? Promise.reject(new Error('db locked'))
        : Promise.resolve([]));

      await useAgentNodeStore.getState().fetchAgentNodes();

      expect(useAgentNodeStore.getState().nodesById[5]?.status).toBe('running');
      expect(mockDisposeTerminal).not.toHaveBeenCalled();
    });
  });

  describe('attention event handling via initAttentionListeners', () => {
    // initAttentionListeners uses a closure guard (listenersAttached) that only
    // registers once per process. We test all scenarios in one test to keep
    // listeners alive across the mockListeners.clear() boundary.
    //
    // Issue #1364/#1449 normalised lifecycle signals onto `agent-lifecycle`
    // (see the comment at `agentNodeListeners.ts` lines 121-130: the
    // store only listens to `agent-lifecycle` for mark transitions;
    // the legacy `attention-needed` event is still emitted by the
    // backend for external hook consumers but is NOT routed through
    // the store). `attention-cleared` and `node-renamed` keep their
    // dedicated listeners.
    it('handles agent-lifecycle, attention-cleared, and node-renamed events', async () => {
      const node = makeNode({ id: 10, name: 'test-node', status: 'running' });
      seedAgentNodes([node]);
      await useAgentNodeStore.getState().initAttentionListeners();

      await mockEmit('agent-lifecycle', {
        session_id: 10,
        provider: null,
        kind: 'input_required',
        status: 'awaiting_input',
        message: null,
        provider_event: null,
        provider_session_id: null,
        completion_reason: null,
        transcript_path: null,
        timestamp: '2026-09-01T00:00:00Z',
        signal_health: 'ok',
        semantic_turn: null,
      });
      expect(useAgentNodeStore.getState().nodesById[10]?.status).toBe('awaiting_input');

      await mockEmit('attention-cleared', { session_id: 10 });
      expect(useAgentNodeStore.getState().nodesById[10]?.status).toBe('awaiting_input');

      await mockEmit('node-renamed', { node_id: 10, name: 'fix-auth-flow' });
      expect(useAgentNodeStore.getState().nodesById[10]?.name).toBe('fix-auth-flow');

      // `node-created` is the internal event the Rust spawn paths
      // (`create_issue_node`, `create_pr_node`, mobile HTTP `/nodes`) emit
      // after committing a new node row (issue #490). The store refetches
      // the full list rather than appending — the row is already committed
      // by the time the event fires, so a refetch is race-free.
      const newRow = makeNode({ id: 99, name: 'spawned-node' });
      mockInvoke.mockResolvedValueOnce([newRow]);
      await mockEmit('node-created', { id: 99 });
      // fetchAgentNodes is async; await the microtask + the awaited promise.
      await new Promise((r) => setTimeout(r, 0));
      await new Promise((r) => setTimeout(r, 0));
      expect(useAgentNodeStore.getState().nodesById[99]).toBeDefined();

      seedAgentNodes([makeNode({ id: 10, status: 'running' })]);
      await mockEmit('agent-lifecycle', {
        session_id: 999,
        provider: null,
        kind: 'input_required',
        status: 'awaiting_input',
        message: null,
        provider_event: null,
        provider_session_id: null,
        completion_reason: null,
        transcript_path: null,
        timestamp: '2026-09-01T00:00:00Z',
        signal_health: 'ok',
        semantic_turn: null,
      });
      expect(useAgentNodeStore.getState().nodesById[10]?.status).toBe('running');

      // Circuit events reconcile the ownership ledger. The shared indicator
      // observes the same node through each transition; no component remount
      // or manual reload is involved. Live transitions patch ownership in
      // place AND re-read the ownership ledger (the satellite-only read that
      // can introduce a row the map has not seen) — but never refetch the
      // full node list.
      const circuitNode = makeNode({ id: 11, status: 'running' });
      const ownershipFor = (state: string) => ({
        node_id: 11, run_id: 1, circuit_id: 1, circuit_name: 'Review', state, parent_node_id: null,
      });
      seedAgentNodes([circuitNode]);
      useAgentNodeStore.setState({ circuitOwnerships: { 11: ownershipFor('running') } });
      mockInvoke.mockClear();
      // Mirror the real ledger: the ownership read returns whatever state the
      // run is currently in, so the refresh confirms the patch rather than
      // reverting it.
      let ledgerState = 'running';
      mockInvoke.mockImplementation((cmd: string) => {
        if (cmd === 'list_circuit_agent_ownerships') return Promise.resolve([ownershipFor(ledgerState)]);
        return Promise.resolve(undefined);
      });
      const circuitStates = ['running', 'paused', 'running'] as const;
      const phases = [];
      render(createElement(StoreBackedCircuitIndicator, { nodeId: 11 }));
      const visibleLabels = ['Running. Circuit active', 'Running. Circuit waiting', 'Running. Circuit active'];
      for (const [index, state] of circuitStates.entries()) {
        ledgerState = state;
        await mockEmit('circuit-run-updated', { run_id: 1, state });
        await waitFor(() => expect(screen.getByRole('img', { name: visibleLabels[index] })).toBeTruthy());
        const ownership = useAgentNodeStore.getState().circuitOwnerships[11];
        phases.push(getCircuitNodePresentation(circuitNode, ownership)?.phase);
      }
      expect(phases).toEqual(['active', 'waiting', 'active']);
      expect(mockInvoke).toHaveBeenCalledWith('list_circuit_agent_ownerships');
      expect(mockInvoke).not.toHaveBeenCalledWith('list_agent_nodes');

      mockInvoke.mockClear();
      mockInvoke.mockImplementation((cmd: string) => {
        if (cmd === 'list_circuit_agent_ownerships') return Promise.resolve([ownershipFor('completed')]);
        return Promise.resolve(undefined);
      });
      await mockEmit('circuit-run-updated', { run_id: 1, state: 'completed' });
      await waitFor(() => expect(screen.getByRole('img', { name: 'Running. Circuit done' })).toBeTruthy());
      expect(useAgentNodeStore.getState().circuitOwnerships[11]?.state).toBe('completed');
      expect(mockInvoke).not.toHaveBeenCalledWith('list_agent_nodes');
    });

    // Issue #1751 review: `node-deleted` is an eviction from the
    // active nodes, not a patch. The backend archived the row, so the next
    // `list_agent_nodes` snapshot excludes it (`WHERE status != 'archived'`)
    // and the store must drop it from nodeIds/nodesById. Presence in the
    // cache must never guard that eviction — even with a seconds-fresh
    // snapshot, the closed node has to leave the grid.
  });

  // Regression: starting a review from a node's title bar creates the run and
  // emits `circuit-run-updated`, but the event payload only carries
  // `{ run_id, state }` — it cannot say *which* node the run owns. Before the
  // satellite re-read, the node's Pilot light (header + sidebar) and the title
  // bar's "already under review / Cancel" state stayed blank until an
  // unrelated `fetchAgentNodes` (the next node spawn). That is the trust gap
  // this covers: selection must show an indicator immediately.
  describe('refreshCircuitOwnerships', () => {
    it('introduces ownership for a node the map has never seen', async () => {
      const node = makeNode({ id: 11, status: 'running' });
      seedAgentNodes([node]);
      expect(useAgentNodeStore.getState().circuitOwnerships[11]).toBeUndefined();

      const ownership = {
        node_id: 11, run_id: 4, circuit_id: 2, circuit_name: 'Review agent 11',
        state: 'pending', parent_node_id: null,
      };
      mockInvoke.mockImplementation((cmd: string) =>
        cmd === 'list_circuit_agent_ownerships'
          ? Promise.resolve([ownership])
          : Promise.resolve(undefined),
      );

      await useAgentNodeStore.getState().refreshCircuitOwnerships();

      expect(useAgentNodeStore.getState().circuitOwnerships[11]).toEqual(ownership);
      // The indicator now resolves to a live "waiting" presentation for the
      // freshly-owned node — an immediate signal, not a silent gap.
      expect(getCircuitNodePresentation(
        node, useAgentNodeStore.getState().circuitOwnerships[11],
      )).toMatchObject({ phase: 'waiting', label: 'Circuit waiting' });
      // Satellite read only — the node list is not refetched.
      expect(mockInvoke).not.toHaveBeenCalledWith('list_agent_nodes');
    });

    it('keeps row identity for unchanged ownership so unrelated nodes do not re-render', async () => {
      const unchanged = {
        node_id: 5, run_id: 1, circuit_id: 1, circuit_name: 'Review',
        state: 'running' as const, parent_node_id: null,
      };
      useAgentNodeStore.setState({ circuitOwnerships: { 5: unchanged } });
      mockInvoke.mockImplementation((cmd: string) =>
        cmd === 'list_circuit_agent_ownerships'
          ? Promise.resolve([{ ...unchanged }])
          : Promise.resolve(undefined),
      );

      await useAgentNodeStore.getState().refreshCircuitOwnerships();

      // Same object reference ⇒ per-id subscribers (`s.circuitOwnerships[id]`)
      // skip the render on a no-op refresh.
      expect(useAgentNodeStore.getState().circuitOwnerships[5]).toBe(unchanged);
    });

    // Spec `circuit-node-indicators.md` step 7: "Give the async refresh an
    // owner so an older response cannot overwrite newer event state" — and the
    // acceptance bullet "Resolve older/newer refreshes in both orders". Each
    // test below holds one reader open, lands the newer write, then releases it:
    // whichever side is in flight, the stale snapshot must be dropped rather
    // than committed over the newer state.
    it('drops an in-flight read that resolves after a newer circuit event', async () => {
      const node = makeNode({ id: 11, status: 'running' });
      seedAgentNodes([node]);
      const running = {
        node_id: 11, run_id: 1, circuit_id: 1, circuit_name: 'Review',
        state: 'running', parent_node_id: null,
      };
      useAgentNodeStore.setState({ circuitOwnerships: { 11: running } });

      // The satellite read hangs until released, so a newer run-state event can
      // land while it is in flight. Its response still says `running` — the
      // pre-pause snapshot.
      let releaseRead!: () => void;
      const read = new Promise<void>((resolve) => { releaseRead = resolve; });
      mockInvoke.mockImplementation((cmd: string) =>
        cmd === 'list_circuit_agent_ownerships'
          ? read.then(() => [running])
          : Promise.resolve(undefined),
      );

      const pending = useAgentNodeStore.getState().refreshCircuitOwnerships();
      await Promise.resolve();
      useAgentNodeStore.getState().patchCircuitOwnershipState(1, 'paused');
      expect(useAgentNodeStore.getState().circuitOwnerships[11]?.state).toBe('paused');

      releaseRead();
      await pending;

      // The stale 'running' snapshot must not regress the newer 'paused' event.
      expect(useAgentNodeStore.getState().circuitOwnerships[11]?.state).toBe('paused');
    });

    it('drops a satellite read superseded by a newer full node snapshot', async () => {
      const node = makeNode({ id: 11, status: 'running' });
      seedAgentNodes([node]);
      const running = {
        node_id: 11, run_id: 1, circuit_id: 1, circuit_name: 'Review',
        state: 'running', parent_node_id: null,
      };
      const paused = { ...running, state: 'paused' };
      useAgentNodeStore.setState({ circuitOwnerships: { 11: running } });

      let releaseRead!: () => void;
      const read = new Promise<void>((resolve) => { releaseRead = resolve; });
      let ownershipCalls = 0;
      mockInvoke.mockImplementation((cmd: string) => {
        if (cmd === 'list_agent_nodes') return Promise.resolve([node]);
        if (cmd === 'list_circuit_agent_ownerships') {
          ownershipCalls += 1;
          // First call is the hanging satellite read; the second is the full
          // snapshot, which is the newer authority.
          return ownershipCalls === 1 ? read.then(() => [running]) : Promise.resolve([paused]);
        }
        return Promise.resolve(undefined);
      });

      const pending = useAgentNodeStore.getState().refreshCircuitOwnerships();
      await Promise.resolve();
      await useAgentNodeStore.getState().fetchAgentNodes();
      expect(useAgentNodeStore.getState().circuitOwnerships[11]?.state).toBe('paused');

      releaseRead();
      await pending;

      expect(useAgentNodeStore.getState().circuitOwnerships[11]?.state).toBe('paused');
    });

    // The third direction, and the one that hid a real bug: the FULL snapshot is
    // the reader in flight. Its ownership slice is older than the live event that
    // lands mid-fetch, so it must be dropped — and must not bump the revision,
    // or the event's own trailing satellite read would look superseded and
    // discard the newest state, stranding the stale snapshot.
    it('drops a full snapshot\u2019s ownership when a live event lands mid-fetch', async () => {
      const node = makeNode({ id: 11, status: 'running' });
      seedAgentNodes([node]);
      const running = {
        node_id: 11, run_id: 1, circuit_id: 1, circuit_name: 'Review',
        state: 'running', parent_node_id: null,
      };
      useAgentNodeStore.setState({ circuitOwnerships: { 11: running } });

      // The fetch hangs on the node-list read while its ownership satellite
      // read (still the pre-pause `running` snapshot) has already resolved
      // inside Promise.all.
      let releaseNodes!: () => void;
      const nodesRead = new Promise<AgentNode[]>((resolve) => {
        releaseNodes = () => resolve([node]);
      });
      mockInvoke.mockImplementation((cmd: string) => {
        if (cmd === 'list_agent_nodes') return nodesRead;
        if (cmd === 'list_circuit_agent_ownerships') return Promise.resolve([running]);
        return Promise.resolve(undefined);
      });

      const fetch = useAgentNodeStore.getState().fetchAgentNodes();
      await Promise.resolve();
      useAgentNodeStore.getState().patchCircuitOwnershipState(1, 'paused');
      expect(useAgentNodeStore.getState().circuitOwnerships[11]?.state).toBe('paused');

      releaseNodes();
      await fetch;

      // The stale snapshot must not overwrite the newer live event.
      expect(useAgentNodeStore.getState().circuitOwnerships[11]?.state).toBe('paused');
    });

    it('preserves the last known ownership when the satellite read fails', async () => {
      const known = {
        node_id: 6, run_id: 2, circuit_id: 1, circuit_name: 'Review',
        state: 'running' as const, parent_node_id: null,
      };
      useAgentNodeStore.setState({ circuitOwnerships: { 6: known } });
      mockInvoke.mockImplementation((cmd: string) =>
        cmd === 'list_circuit_agent_ownerships'
          ? Promise.reject(new Error('read pool busy'))
          : Promise.resolve(undefined),
      );

      await useAgentNodeStore.getState().refreshCircuitOwnerships();

      // A transient failure must not blank a live indicator.
      expect(useAgentNodeStore.getState().circuitOwnerships[6]).toBe(known);
    });
  });

  describe('createAgentNode', () => {
    it('appends new node to state', async () => {
      const newNode = { id: 20, mesh_id: 1, name: 'new-node', path: '/n', branch: 'feat', env: 'windows', provider: 'anthropic', status: 'idle', created_at: '' };
      mockInvoke.mockResolvedValueOnce(newNode);

      const result = await useAgentNodeStore.getState().createAgentNode(1, 'new-node', '/n', 'feat');

      expect(result.id).toBe(20);
      expect(useAgentNodeStore.getState().getAgentNodes()).toHaveLength(1);
      expect(useAgentNodeStore.getState().nodesById[20]?.name).toBe('new-node');
    });

    it('sets error and throws on failure', async () => {
      mockInvoke.mockRejectedValueOnce(new Error('Duplicate path'));

      await expect(
        useAgentNodeStore.getState().createAgentNode(1, 'x', '/dup', 'main')
      ).rejects.toThrow('Duplicate path');

      expect(useAgentNodeStore.getState().error).toContain('Duplicate path');
    });
  });

  describe('selectProviderForMesh', () => {
    it('notifies creation before launch, so launch failure cannot retry creating the same node', async () => {
      const newNode = {
        id: 42, mesh_id: 7, name: 'm', path: '/p', branch: 'main',
        env: 'windows', provider: 'anthropic', status: 'idle', created_at: '',
        use_worktree: true, position: 0,
      };
      const created = vi.fn();
      mockInvoke.mockImplementation((cmd: string) => {
        if (cmd === 'create_agent_node') return Promise.resolve(newNode);
        if (cmd === 'spawn_agent') {
          expect(created).toHaveBeenCalledTimes(1);
          return Promise.reject(new Error('CLI failed'));
        }
        return Promise.resolve(null);
      });
      await expect(useAgentNodeStore.getState().selectProviderForMesh(
        7, 'm', '/p', 'anthropic', true, 'Inspect this project', undefined, undefined, created,
      )).rejects.toThrow('CLI failed');
      expect(created).toHaveBeenCalledTimes(1);
      expect(useAgentNodeStore.getState().nodesById[42].status).toBe('error');
    });
    // The whole point of pulling this orchestration out of Sidebar.handleSelectProvider
    // (issue #283): the create-then-activate-then-select-mesh sequence enforces ONE
    // invariant — "only switch active mesh/node if creation succeeded" — and the
    // invariant lives next to the orchestration, not in each click handler.

    it.each([7, 99])('creation from Single follows the new node with selected mesh %s', async selectedMeshId => {
      useMeshStore.setState({ selectedMeshId });
      useUIStore.setState({ viewMode: 'single', lastNonSingleMode: 'mesh', probeOpen: false });
      mockInvoke.mockResolvedValueOnce({
        id: 42, mesh_id: 7, name: 'mesh-7', path: '/p', branch: 'main',
        env: 'windows', provider: 'anthropic', status: 'idle', created_at: '',
        use_worktree: true, position: 0,
      });
      await useAgentNodeStore.getState().selectProviderForMesh(7, 'mesh-7', '/p', 'anthropic');
      expect(useMeshStore.getState().selectedMeshId).toBe(7);
      expect(useAgentNodeStore.getState().activeNodeId).toBe(42);
      expect(useUIStore.getState().viewMode).toBe(selectedMeshId === 7 ? 'single' : 'mesh');
      expect(useUIStore.getState().probeOpen).toBe(false);
    });

    it('creates the node, then sets it active, then selects the mesh', async () => {
      const newNode = {
        id: 42, mesh_id: 7, name: 'mesh-7', path: '/p', branch: 'main',
        env: 'windows', provider: 'anthropic', status: 'idle', created_at: '',
        use_worktree: true, position: 0,
      };
      mockInvoke.mockResolvedValueOnce(newNode); // create_agent_node

      const result = await useAgentNodeStore.getState().selectProviderForMesh(
        7, 'mesh-7', '/p', 'anthropic', undefined,
      );

      expect(result.id).toBe(42);
      expect(mockInvoke).toHaveBeenCalledWith('create_agent_node', {
        meshId: 7, name: 'mesh-7', path: '/p', branch: 'main',
        provider: 'anthropic', useWorktree: undefined,
      });
      expect(useAgentNodeStore.getState().getAgentNodes()).toHaveLength(1);
      expect(useAgentNodeStore.getState().activeNodeId).toBe(42);
      expect(useMeshStore.getState().selectedMeshId).toBe(7);
    });

    it('passes useWorktree=false through to create_agent_node (mesh-root spawn)', async () => {
      // Alt-click on + spawns in the mesh root: that signal must reach the
      // backend, otherwise the new node gets a worktree it shouldn't have.
      const newNode = {
        id: 43, mesh_id: 7, name: 'm', path: '/p', branch: 'main',
        env: 'windows', provider: 'anthropic', status: 'idle', created_at: '',
        use_worktree: false, position: 0,
      };
      mockInvoke.mockResolvedValueOnce(newNode);

      await useAgentNodeStore.getState().selectProviderForMesh(7, 'm', '/p', 'anthropic', false);

      expect(mockInvoke).toHaveBeenCalledWith('create_agent_node', expect.objectContaining({
        useWorktree: false,
      }));
    });

    it('does NOT switch the active mesh when node creation fails (the bug fix)', async () => {
      // Pre-seed: a different mesh is selected. If creation fails the
      // active-mesh selection must NOT move to the new mesh — that was the
      // "mesh selected but no node exists" half-applied state called out by
      // the issue.
      useMeshStore.setState({ selectedMeshId: 99 });
      mockInvoke.mockRejectedValueOnce(new Error('create_agent_node failed'));

      await expect(
        useAgentNodeStore.getState().selectProviderForMesh(7, 'm', '/p', 'anthropic', undefined)
      ).rejects.toThrow('create_agent_node failed');

      expect(useAgentNodeStore.getState().activeNodeId).toBeNull();
      expect(useMeshStore.getState().selectedMeshId).toBe(99); // unchanged
      expect(useAgentNodeStore.getState().getAgentNodes()).toHaveLength(0);
    });

    it('spawns immediately with a Loop intent when given a non-empty initial prompt (issue #1413)', async () => {
      const newNode = {
        id: 42, mesh_id: 7, name: 'm', path: '/p', branch: 'main',
        env: 'windows', provider: 'anthropic', status: 'idle', created_at: '',
        use_worktree: true, position: 0,
      };
      mockInvoke.mockImplementation((cmd: string) => {
        if (cmd === 'create_agent_node') return Promise.resolve(newNode);
        if (cmd === 'spawn_agent') return Promise.resolve(undefined);
        if (cmd === 'list_agent_nodes') return Promise.resolve([{ ...newNode, status: 'running' }]);
        return Promise.resolve(undefined);
      });

      await useAgentNodeStore.getState().selectProviderForMesh(
        7, 'm', '/p', 'anthropic', undefined, '  fix the flaky test  ',
      );

      expect(mockInvoke).toHaveBeenCalledWith('create_agent_node', expect.objectContaining({
        initialPrompt: 'fix the flaky test',
      }));
      expect(mockInvoke).toHaveBeenCalledWith('spawn_agent', {
        request: expect.objectContaining({
          sessionId: 42,
          provider: 'anthropic',
          intent: { type: 'loop', initial_prompt: 'fix the flaky test' },
        }),
      });
      expect(useAgentNodeStore.getState().activeNodeId).toBe(42);
    });

    it('creates a named root terminal and submits a mesh command intent', async () => {
      const newNode = {
        id: 45, mesh_id: 7, name: 'Build', path: '/p', branch: 'main',
        env: 'windows', provider: 'terminal', status: 'idle', created_at: '',
        use_worktree: false, position: 0,
      };
      mockInvoke.mockImplementation((cmd: string) => {
        if (cmd === 'create_agent_node') return Promise.resolve(newNode);
        if (cmd === 'spawn_agent') return Promise.resolve(undefined);
        if (cmd === 'list_agent_nodes') return Promise.resolve([{ ...newNode, status: 'running' }]);
        return Promise.resolve(undefined);
      });

      await useAgentNodeStore.getState().selectProviderForMesh(
        7, 'm', '/p', 'terminal', false,
        undefined, undefined, undefined, undefined,
        { nameOverride: 'Build', startupCommand: 'npm run build' },
      );

      expect(mockInvoke).toHaveBeenCalledWith('create_agent_node', expect.objectContaining({
        useWorktree: false,
        nameOverride: 'Build',
      }));
      expect(mockInvoke).toHaveBeenCalledWith('spawn_agent', {
        request: expect.objectContaining({
          sessionId: 45,
          provider: 'terminal',
          intent: { type: 'command', command: 'npm run build' },
        }),
      });
    });

    it('does not spawn when the initial prompt is whitespace-only', async () => {
      const newNode = {
        id: 44, mesh_id: 7, name: 'm', path: '/p', branch: 'main',
        env: 'windows', provider: 'anthropic', status: 'idle', created_at: '',
        use_worktree: true, position: 0,
      };
      mockInvoke.mockResolvedValueOnce(newNode);

      await useAgentNodeStore.getState().selectProviderForMesh(
        7, 'm', '/p', 'anthropic', undefined, '   ',
      );

      const createCall = mockInvoke.mock.calls.find(([cmd]) => cmd === 'create_agent_node');
      expect(createCall?.[1]).not.toHaveProperty('initialPrompt');
      expect(mockInvoke).not.toHaveBeenCalledWith('spawn_agent', expect.anything());
    });
  });

  describe('spawnAgent intent (issue #1413)', () => {
    it('fences an older rejection after a newer successful spawn (#2295)', async () => {
      const node = makeNode({ id: 2295 });
      seedAgentNodes([node]);
      let reject!: (e: Error) => void;
      mockInvoke.mockImplementation((cmd: string) => {
        if (cmd === 'spawn_agent') return new Promise<void>((_resolve, fail) => { reject = fail; });
        if (cmd === 'list_agent_nodes') return Promise.resolve([{ ...node, status: 'running', cli_session_id: 'new-session' }]);
        return Promise.resolve([]);
      });
      const old = useAgentNodeStore.getState().spawnAgent(node.id, 'anthropic');
      const oldResult = expect(old).rejects.toThrow('old failure');
      mockInvoke.mockImplementation((cmd: string) => {
        if (cmd === 'list_agent_nodes') return Promise.resolve([{ ...node, status: 'running', cli_session_id: 'new-session' }]);
        return Promise.resolve([]);
      });
      await useAgentNodeStore.getState().restartFreshAgent(node.id);
      reject(new Error('old failure'));
      await oldResult;
      expect(useAgentNodeStore.getState().nodesById[node.id]?.status).toBe('running');
      expect(useAgentNodeStore.getState().nodesById[node.id]?.cli_session_id).toBe('new-session');
    });

    it.each(['deleted', 'archived'] as const)('a late rejection preserves a %s node (#2295)', async (state) => {
      const node = makeNode({ id: 2296 });
      seedAgentNodes([node]);
      let reject!: (e: Error) => void;
      mockInvoke.mockImplementation((cmd: string) => cmd === 'spawn_agent'
        ? new Promise<void>((_resolve, fail) => { reject = fail; }) : Promise.resolve([]));
      const pending = useAgentNodeStore.getState().spawnAgent(node.id, 'anthropic');
      const result = expect(pending).rejects.toThrow('late failure');
      if (state === 'deleted') useAgentNodeStore.getState().removeAgentNode(node.id);
      else useAgentNodeStore.getState().patchAgentNode(node.id, { status: 'archived' });
      reject(new Error('late failure'));
      await result;
      expect(useAgentNodeStore.getState().nodesById[node.id]?.status).toBe(state === 'deleted' ? undefined : 'archived');
    });

    it('a failed refresh after launch leaves the live node running (#2295)', async () => {
      const node = makeNode({ id: 2297, status: 'running' });
      seedAgentNodes([node]);
      mockInvoke.mockImplementation((cmd: string) => cmd === 'list_agent_nodes'
        ? Promise.reject(new Error('list unavailable')) : Promise.resolve([]));
      await useAgentNodeStore.getState().spawnAgent(node.id, 'anthropic');
      expect(useAgentNodeStore.getState().nodesById[node.id]?.status).toBe('running');
      expect(useAgentNodeStore.getState().error).toContain('list unavailable');
    });

    it('a skipped IPC acknowledgement cannot establish a running provider (#2295)', async () => {
      const node = makeNode({ id: 2299, status: 'idle' });
      seedAgentNodes([node]);
      mockInvoke.mockImplementation((cmd: string) => cmd === 'list_agent_nodes'
        ? Promise.reject(new Error('list unavailable')) : Promise.resolve([]));
      await useAgentNodeStore.getState().spawnAgent(node.id, 'anthropic');
      expect(useAgentNodeStore.getState().nodesById[node.id]?.status).toBe('spawning');
    });

    it('a backend spawning poll during a pending launch (#2295, #3046)', async () => {
      const node = makeNode({ id: 2298 });
      seedAgentNodes([node]);
      let resolve!: () => void;
      mockInvoke.mockImplementation((cmd: string) => {
        if (cmd === 'spawn_agent') return new Promise<void>(done => { resolve = done; });
        if (cmd === 'list_agent_nodes') return Promise.resolve([{ ...node, status: 'spawning' }]);
        return Promise.resolve([]);
      });
      const pending = useAgentNodeStore.getState().spawnAgent(node.id, 'anthropic');
      await useAgentNodeStore.getState().fetchAgentNodes();
      expect(useAgentNodeStore.getState().nodesById[node.id]?.status).toBe('spawning');
      resolve();
      await pending;
    });
    it('forwards a prefill option as a Loop intent', async () => {
      const existing = makeNode({ id: 42, provider: 'anthropic', status: 'idle' });
      useAgentNodeStore.setState({
        nodesById: { [existing.id]: existing }, nodeIds: [existing.id],
      });
      mockInvoke.mockImplementation((cmd: string) => {
        if (cmd === 'spawn_agent') return Promise.resolve(undefined);
        if (cmd === 'list_agent_nodes') return Promise.resolve([existing]);
        return Promise.resolve(undefined);
      });

      await useAgentNodeStore.getState().spawnAgent(42, 'anthropic', {
        rows: 24,
        cols: 80,
        prefill: 'fix the flaky test',
      });

      expect(mockInvoke).toHaveBeenCalledWith('spawn_agent', {
        request: expect.objectContaining({
          sessionId: 42,
          provider: 'anthropic',
          intent: { type: 'loop', initial_prompt: 'fix the flaky test' },
          rows: 24,
          cols: 80,
        }),
      });
    });

    it('marks an idle node spawning before the IPC resolves so auto-spawn cannot race', async () => {
      const existing = makeNode({ id: 42, provider: 'anthropic', status: 'idle' });
      useAgentNodeStore.setState({ nodesById: { [existing.id]: existing }, nodeIds: [existing.id] });
      let release!: () => void;
      const gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      mockInvoke.mockImplementation((cmd: string) => {
        if (cmd === 'spawn_agent') return gate;
        if (cmd === 'list_agent_nodes') return Promise.resolve([{ ...existing, status: 'running' }]);
        return Promise.resolve(undefined);
      });

      const pending = useAgentNodeStore.getState().spawnAgent(42, 'anthropic', {
        prefill: 'fix the flaky test',
      });
      expect(useAgentNodeStore.getState().nodesById[42]?.status).toBe('spawning');
      release();
      await pending;
    });

    it('retains error status when spawn_agent rejects', async () => {
      const existing = makeNode({ id: 42, provider: 'anthropic', status: 'idle' });
      useAgentNodeStore.setState({ nodesById: { [existing.id]: existing }, nodeIds: [existing.id] });
      mockInvoke.mockRejectedValueOnce(new Error('pty failed'));

      await expect(
        useAgentNodeStore.getState().spawnAgent(42, 'anthropic', { prefill: 'go' }),
      ).rejects.toThrow('pty failed');

      expect(useAgentNodeStore.getState().nodesById[42]?.status).toBe('error');
      expect(useAgentNodeStore.getState().error).toContain('pty failed');
    });

    it('shows the backend status when a snapshot says idle after a failed spawn (#3046)', async () => {
      const existing = makeNode({ id: 3046, provider: 'anthropic', status: 'idle' });
      useAgentNodeStore.setState({ nodesById: { [existing.id]: existing }, nodeIds: [existing.id] });
      mockInvoke.mockImplementation((cmd: string) => {
        if (cmd === 'spawn_agent') return Promise.reject(new Error('pty failed'));
        if (cmd === 'list_agent_nodes') return Promise.resolve([existing]);
        return Promise.resolve([]);
      });

      await expect(
        useAgentNodeStore.getState().spawnAgent(existing.id, 'anthropic', { prefill: 'go' }),
      ).rejects.toThrow('pty failed');
      expect(useAgentNodeStore.getState().nodesById[existing.id]?.status).toBe('error');

      await useAgentNodeStore.getState().fetchAgentNodes();

      expect(useAgentNodeStore.getState().nodesById[existing.id]?.status).toBe('idle');
    });
  });

  describe('setActiveNode', () => {
    it('switches activeNodeId synchronously, with no backend round-trip', () => {
      // The click must feel instant: the active node flips immediately and the
      // UI (highlight, terminal focus, file-watch) reacts without any IPC.
      useAgentNodeStore.getState().setActiveNode(5);

      expect(useAgentNodeStore.getState().activeNodeId).toBe(5);
      expect(mockInvoke).not.toHaveBeenCalled();
    });


    it('clears the active node when setting null', () => {
      useAgentNodeStore.setState({ activeNodeId: 5 });

      useAgentNodeStore.getState().setActiveNode(null);

      expect(useAgentNodeStore.getState().activeNodeId).toBeNull();
    });
  });

  describe('deleteAgentNode', () => {
    it.each(['running', 'spawning', 'awaiting_input', 'ready'] as const)('keeps an active root session alive until close is confirmed (%s)', async (status) => {
      const node = makeNode({id:70,status,use_worktree:false});
      seedAgentNodes([node],70);
      mockDeleteFlow(makeSafety({worktree_path:null}));
      const close = useAgentNodeStore.getState().deleteAgentNode(70);
      await vi.waitFor(()=>expect(useWorktreeClosePromptStore.getState().pending).not.toBeNull());
      expect(useAgentNodeStore.getState().nodesById[70]).toBe(node);
      expect(mockInvoke).not.toHaveBeenCalledWith('kill_agent', expect.anything());
      useWorktreeClosePromptStore.getState().choose('cancel');
      await close;
      expect(useAgentNodeStore.getState().closingNodeIds.has(70)).toBe(false);
      expect(useAgentNodeStore.getState().nodesById[70]).toBe(node);
      const confirmed = useAgentNodeStore.getState().deleteAgentNode(70);
      await vi.waitFor(()=>expect(useWorktreeClosePromptStore.getState().pending).not.toBeNull());
      useWorktreeClosePromptStore.getState().choose('remove');
      await confirmed;
      expect(mockInvoke).toHaveBeenCalledWith('delete_agent_node', {nodeId:70,removeWorktree:false});
    });

    it('attaches the live worktree identity to a risky close confirmation (issue #2987)', async () => {
      const node = makeNode({
        id: 71,
        name: 'lanky-knotty-bank',
        path: '/repos/demo',
        branch: 'origin/main',
        use_worktree: true,
        worktree_name: 'upgraded-nipping-buzzard',
        worktree_path: '/repos/demo/.worktrees/upgraded-nipping-buzzard',
      });
      seedAgentNodes([node], node.id);
      mockDeleteFlow(makeSafety({
        worktree_path: '/repos/demo/.worktrees/upgraded-nipping-buzzard',
        has_uncommitted: true,
      }));
      const close = useAgentNodeStore.getState().deleteAgentNode(node.id);
      await vi.waitFor(() => expect(useWorktreeClosePromptStore.getState().pending).not.toBeNull());
      const pending = useWorktreeClosePromptStore.getState().pending!;
      expect(pending.nodeName).toBe('lanky-knotty-bank');
      expect(pending.identity?.worktreeSlug).toBe('upgraded-nipping-buzzard');
      expect(pending.identity?.workingPath).toBe('/repos/demo/.worktrees/upgraded-nipping-buzzard');
      expect(pending.identity?.displayDiffersFromSlug).toBe(true);
      useWorktreeClosePromptStore.getState().choose('cancel');
      await close;
      expect(useAgentNodeStore.getState().nodesById[node.id]).toBe(node);
    });

    it('re-reads a node renamed during the safety check before opening the close prompt', async () => {
      const node = makeNode({
        id: 72,
        name: 'lanky-knotty-bank',
        path: '/repos/demo',
        branch: 'origin/main',
        use_worktree: true,
        worktree_name: 'upgraded-nipping-buzzard',
        worktree_path: '/repos/demo/.worktrees/upgraded-nipping-buzzard',
      });
      seedAgentNodes([node], node.id);
      let resolveSafety!: (safety: WorktreeCloseSafety) => void;
      const safetyPending = new Promise<WorktreeCloseSafety>((resolve) => { resolveSafety = resolve; });
      mockInvoke.mockImplementation((cmd: string) => {
        if (cmd === 'get_worktree_close_safety') return safetyPending;
        return Promise.resolve(undefined);
      });
      const resolvePrompt = vi.fn().mockResolvedValue('cancel');
      setWorktreeCloseActionResolverForTests(resolvePrompt);

      const close = useAgentNodeStore.getState().deleteAgentNode(node.id);
      const renamed = { ...node, name: 'Renamed while checking' };
      useAgentNodeStore.setState({
        nodesById: { ...useAgentNodeStore.getState().nodesById, [node.id]: renamed },
      });
      const safety = makeSafety({
        worktree_path: node.worktree_path,
        has_uncommitted: true,
      });
      resolveSafety(safety);
      await close;

      expect(resolvePrompt).toHaveBeenCalledWith(renamed, safety);
      expect(useAgentNodeStore.getState().nodesById[node.id].name).toBe('Renamed while checking');
    });

    it('silently removes a clean worktree when closing the node', async () => {
      seedAgentNodes([makeNode({ id: 15 })], 15);
      mockDeleteFlow(makeSafety());
      const prompt = vi.fn();
      setWorktreeCloseActionResolverForTests(prompt);

      await useAgentNodeStore.getState().deleteAgentNode(15);

      expect(prompt).not.toHaveBeenCalled();
      expect(mockInvoke).toHaveBeenCalledWith('get_worktree_close_safety', { nodeId: 15 });
      expect(mockInvoke).toHaveBeenCalledWith('kill_agent', { sessionId: 15 });
      expect(mockInvoke).toHaveBeenCalledWith('delete_agent_node', {
        nodeId: 15,
        removeWorktree: true,
      });
      expect(useAgentNodeStore.getState().getAgentNodes()).toHaveLength(0);
      expect(useAgentNodeStore.getState().activeNodeId).toBeNull();
    });

    it('clears activeNodeId only if deleted node was active', async () => {
      seedAgentNodes([makeNode({ id: 1 }), makeNode({ id: 2, path: '/b' })], 2);
      mockDeleteFlow(makeSafety());

      await useAgentNodeStore.getState().deleteAgentNode(1);

      expect(useAgentNodeStore.getState().activeNodeId).toBe(2);
      expect(useAgentNodeStore.getState().getAgentNodes()).toHaveLength(1);
    });

    it('keeps a risky worktree on disk when the prompt chooses keep', async () => {
      const node = makeNode({ id: 7 });
      seedAgentNodes([node], 7);
      mockDeleteFlow(makeSafety({ has_uncommitted: true }));
      const prompt = vi.fn().mockResolvedValue('keep');
      setWorktreeCloseActionResolverForTests(prompt);

      await useAgentNodeStore.getState().deleteAgentNode(7);

      expect(prompt).toHaveBeenCalledWith(node, makeSafety({ has_uncommitted: true }));
      expect(mockInvoke).toHaveBeenCalledWith('delete_agent_node', {
        nodeId: 7,
        removeWorktree: false,
      });
      expect(useAgentNodeStore.getState().getAgentNodes()).toEqual([]);
    });

    it('removes a risky worktree when the prompt chooses remove', async () => {
      const node = makeNode({ id: 8 });
      seedAgentNodes([node], 8);
      mockDeleteFlow(makeSafety({ has_unpushed: true }));
      const prompt = vi.fn().mockResolvedValue('remove');
      setWorktreeCloseActionResolverForTests(prompt);

      await useAgentNodeStore.getState().deleteAgentNode(8);

      expect(prompt).toHaveBeenCalledWith(node, makeSafety({ has_unpushed: true }));
      expect(mockInvoke).toHaveBeenCalledWith('delete_agent_node', {
        nodeId: 8,
        removeWorktree: true,
      });
      expect(useAgentNodeStore.getState().getAgentNodes()).toEqual([]);
    });

    it('cancels close before killing or deleting when the prompt chooses cancel', async () => {
      const node = makeNode({ id: 9 });
      seedAgentNodes([node], 9);
      mockDeleteFlow(makeSafety({ has_uncommitted: true }));
      setWorktreeCloseActionResolverForTests(vi.fn().mockResolvedValue('cancel'));

      await useAgentNodeStore.getState().deleteAgentNode(9);

      expect(mockInvoke).toHaveBeenCalledTimes(1);
      expect(mockInvoke).toHaveBeenCalledWith('get_worktree_close_safety', { nodeId: 9 });
      expect(useAgentNodeStore.getState().getAgentNodes()).toEqual([node]);
      expect(useAgentNodeStore.getState().activeNodeId).toBe(9);
    });

    it('removes the node from the UI before the worktree cleanup resolves', async () => {
      seedAgentNodes([makeNode({ id: 15 })], 15);
      let resolveDelete!: () => void;
      const deletePending = new Promise<void>((r) => { resolveDelete = r; });
      mockInvoke.mockImplementation((cmd: string) => {
        if (cmd === 'get_worktree_close_safety') return Promise.resolve(makeSafety());
        if (cmd === 'delete_agent_node') return deletePending;
        return Promise.resolve(undefined);
      });

      const closePromise = useAgentNodeStore.getState().deleteAgentNode(15);

      // The node must be gone optimistically while delete_agent_node is still pending.
      await vi.waitFor(() => {
        expect(useAgentNodeStore.getState().getAgentNodes()).toHaveLength(0);
        expect(useAgentNodeStore.getState().activeNodeId).toBeNull();
      });

      resolveDelete();
      await closePromise;
    });

    it('still deletes the session when kill_agent rejects', async () => {
      seedAgentNodes([makeNode({ id: 22 })], 22);
      mockInvoke.mockImplementation((cmd: string) => {
        if (cmd === 'get_worktree_close_safety') return Promise.resolve(makeSafety());
        if (cmd === 'kill_agent') return Promise.reject(new Error('status update failed'));
        return Promise.resolve(undefined);
      });

      await useAgentNodeStore.getState().deleteAgentNode(22);

      // A kill_agent failure must not abandon the DB-side delete, or the node
      // would resurrect on the next fetch.
      expect(mockInvoke).toHaveBeenCalledWith('delete_agent_node', {
        nodeId: 22,
        removeWorktree: true,
      });
      expect(useAgentNodeStore.getState().getAgentNodes()).toHaveLength(0);
    });

    it('marks the node closing synchronously, before the slow safety check resolves', async () => {
      // The whole point of the close UX fix: the safety check is a git status
      // + ref walk that can take seconds on a large repo, and it has to run
      // BEFORE we can drop the row (its result decides whether to prompt about
      // uncommitted work). Without an immediate "closing" flag the click looks
      // ignored for those seconds. This pins that the flag flips the instant
      // the user clicks — before any IPC resolves.
      seedAgentNodes([makeNode({ id: 30 })], 30);
      let resolveSafety!: (s: WorktreeCloseSafety) => void;
      const safetyPending = new Promise<WorktreeCloseSafety>((r) => { resolveSafety = r; });
      mockInvoke.mockImplementation((cmd: string) => {
        if (cmd === 'get_worktree_close_safety') return safetyPending;
        return Promise.resolve(undefined);
      });

      const closePromise = useAgentNodeStore.getState().deleteAgentNode(30);

      // Synchronously after the call: node is still visible (we can't know yet
      // whether to prompt) but it is flagged closing so the UI can show a
      // spinner instead of looking frozen.
      expect(useAgentNodeStore.getState().closingNodeIds.has(30)).toBe(true);
      expect(useAgentNodeStore.getState().getAgentNodes()).toHaveLength(1);

      resolveSafety(makeSafety());
      await closePromise;

      // Once the (clean) check resolves the node is gone and the flag is cleared.
      expect(useAgentNodeStore.getState().getAgentNodes()).toHaveLength(0);
      expect(useAgentNodeStore.getState().closingNodeIds.has(30)).toBe(false);
    });

    it('clears the closing flag when the prompt cancels the close', async () => {
      seedAgentNodes([makeNode({ id: 31 })], 31);
      mockDeleteFlow(makeSafety({ has_uncommitted: true }));
      setWorktreeCloseActionResolverForTests(vi.fn().mockResolvedValue('cancel'));

      await useAgentNodeStore.getState().deleteAgentNode(31);

      // Cancel keeps the node, and must not leave it stuck in the dimmed
      // "closing" state forever.
      expect(useAgentNodeStore.getState().getAgentNodes()).toHaveLength(1);
      expect(useAgentNodeStore.getState().closingNodeIds.has(31)).toBe(false);
    });

    it('ignores a repeat close while one is already in flight', async () => {
      seedAgentNodes([makeNode({ id: 32 })], 32);
      let resolveSafety!: (s: WorktreeCloseSafety) => void;
      const safetyPending = new Promise<WorktreeCloseSafety>((r) => { resolveSafety = r; });
      mockInvoke.mockImplementation((cmd: string) => {
        if (cmd === 'get_worktree_close_safety') return safetyPending;
        return Promise.resolve(undefined);
      });

      const first = useAgentNodeStore.getState().deleteAgentNode(32);
      // A double-click while the safety check is still pending must not fire a
      // second safety check / kill / delete round-trip.
      const second = useAgentNodeStore.getState().deleteAgentNode(32);

      resolveSafety(makeSafety());
      await Promise.all([first, second]);

      const safetyCalls = mockInvoke.mock.calls.filter(([cmd]) => cmd === 'get_worktree_close_safety');
      expect(safetyCalls).toHaveLength(1);
    });

    it('does not request worktree removal when the node has no worktree path', async () => {
      seedAgentNodes([makeNode({ id: 10, worktree_name: undefined })], 10);
      mockDeleteFlow(makeSafety({ worktree_path: null }));

      await useAgentNodeStore.getState().deleteAgentNode(10);

      expect(mockInvoke).toHaveBeenCalledWith('delete_agent_node', {
        nodeId: 10,
        removeWorktree: false,
      });
    });

    // Issue #645: when `delete_agent_node` rejects, the optimistic removal must
    // not be allowed to silently hide the failure. Three invariants:
    //   1. The row is restored to `nodesById` so UI/DB stay in sync — otherwise
    //      the next fetchAgentNodes (any unrelated trigger — node-created,
    //      mesh switch, …) re-fetches from the DB and the row "zombie"
    //      reappears, looking like the close silently failed. Pin the row
    //      back BEFORE the next refetch.
    //   2. The error reaches the shared toast pipeline (issue #1001).
    //      `addToast('Node', \`Failed to close node: ${formatError(e)}\`, 'error')`
    //      is the user-visible feedback path. Phase 2 no longer writes
    //      `state.error` because that would produce a duplicate 'System'
    //      toast alongside the explicit 'Node' toast (different providers,
    //      dedup wouldn't collapse them, two of three slots burned on one
    //      failure). Phase 1 (worktree safety check) still writes
    //      `state.error` — App.tsx's System toast pipeline handles it.
    //   3. The promise rejects, so any caller wanting to react (catch block,
    //      await rejection) can. Matches `createAgentNode` / `renameAgentNode`
    //      which already re-throw.
    it('restores the node on delete_agent_node failure (issue #645 zombie-row fix)', async () => {
      const node = makeNode({ id: 41 });
      seedAgentNodes([node], 41);
      mockInvoke.mockImplementation((cmd: string) => {
        if (cmd === 'get_worktree_close_safety') return Promise.resolve(makeSafety());
        if (cmd === 'delete_agent_node') return Promise.reject(new Error('db locked'));
        return Promise.resolve(undefined);
      });

      await expect(
        useAgentNodeStore.getState().deleteAgentNode(41)
      ).rejects.toThrow('db locked');

      // The row is back — UI matches the DB (which still holds the row).
      const restored = useAgentNodeStore.getState().getAgentNodes();
      expect(restored).toHaveLength(1);
      expect(restored[0]).toEqual(node);
    });

    it('surfaces the delete_agent_node rejection through the shared toast pipeline (issue #1001)', async () => {
      const node = makeNode({ id: 42 });
      seedAgentNodes([node], 42);
      mockInvoke.mockImplementation((cmd: string) => {
        if (cmd === 'get_worktree_close_safety') return Promise.resolve(makeSafety());
        if (cmd === 'delete_agent_node') return Promise.reject(new Error('foreign key violation'));
        return Promise.resolve(undefined);
      });

      await expect(
        useAgentNodeStore.getState().deleteAgentNode(42)
      ).rejects.toThrow('foreign key');

      // Issue #1001 — the failure reaches the shared toast pipeline with
      // the explicit 'Node' provider, the formatted 'Failed to close node:
      // ...' message, and the 'error' severity. The toast itself is
      // rendered by App.tsx; this test pins the wrapper was called with
      // the right args. `state.error` is NOT written here — keeping it
      // would produce a duplicate 'System' toast alongside the 'Node'
      // one (different providers → not deduped).
      expect(mockAddToast).toHaveBeenCalledWith(
        'Node',
        'Failed to close node: foreign key violation',
        'error',
      );
    });

    it('rejects the outer promise so callers can react to a delete_agent_node failure', async () => {
      const node = makeNode({ id: 43 });
      seedAgentNodes([node], 43);
      mockInvoke.mockImplementation((cmd: string) => {
        if (cmd === 'get_worktree_close_safety') return Promise.resolve(makeSafety());
        if (cmd === 'delete_agent_node') return Promise.reject(new Error('ipc disconnected'));
        return Promise.resolve(undefined);
      });

      // Pre-fix: the catch swallowed the rejection, so `await …` resolved
      // successfully and the UI thought the delete succeeded. Post-fix: the
      // store re-throws, matching createAgentNode / renameAgentNode.
      let didThrow = false;
      try {
        await useAgentNodeStore.getState().deleteAgentNode(43);
      } catch {
        didThrow = true;
      }
      expect(didThrow).toBe(true);
    });

    // Belt-and-braces: the kill_agent rejection path must still surface
    // errors. kill_agent is best-effort (warn-only), but a delete_agent_node
    // failure that follows it must not regress when we add the rollback.
    it('restores the row even when kill_agent rejects first', async () => {
      const node = makeNode({ id: 44 });
      seedAgentNodes([node], 44);
      mockInvoke.mockImplementation((cmd: string) => {
        if (cmd === 'get_worktree_close_safety') return Promise.resolve(makeSafety());
        if (cmd === 'kill_agent') return Promise.reject(new Error('status update failed'));
        if (cmd === 'delete_agent_node') return Promise.reject(new Error('db locked'));
        return Promise.resolve(undefined);
      });

      await expect(
        useAgentNodeStore.getState().deleteAgentNode(44)
      ).rejects.toThrow('db locked');

      expect(useAgentNodeStore.getState().getAgentNodes()).toEqual([node]);
    });

    // Issue #647: `disposeTerminal(id)` ran BEFORE `delete_agent_node` was
    // awaited, so on rejection the restored row re-mounted an xterm bound to
    // a dead PTY (the agent was already killed by the warn-only `kill_agent`
    // path). The terminal must outlive a failed delete so the user can
    // retry the close without losing scrollback. The fix moves
    // `disposeTerminal(id)` to AFTER the success path; on rejection it
    // must NOT run at all.
    it('does NOT dispose the terminal when delete_agent_node rejects (#647)', async () => {
      const node = makeNode({ id: 45 });
      seedAgentNodes([node], 45);
      mockInvoke.mockImplementation((cmd: string) => {
        if (cmd === 'get_worktree_close_safety') return Promise.resolve(makeSafety());
        if (cmd === 'delete_agent_node') return Promise.reject(new Error('db locked'));
        return Promise.resolve(undefined);
      });

      await expect(
        useAgentNodeStore.getState().deleteAgentNode(45)
      ).rejects.toThrow('db locked');

      // The row is restored (issue #645 invariant) AND the terminal lives —
      // so a re-mount sees its scrollback + a usable PTY, not a blank
      // terminal bound to a dead agent.
      expect(useAgentNodeStore.getState().getAgentNodes()).toEqual([node]);
      expect(mockDisposeTerminal).not.toHaveBeenCalled();
    });

    it('disposes the terminal AFTER delete_agent_node resolves successfully (#647)', async () => {
      // On the happy path the row IS gone for good, so the terminal must
      // still dispose — just after the IPC commits rather than before. Use
      // a controlled `delete_agent_node` promise so we can observe the
      // ordering against the store's optimistic remove + the IPC call.
      const node = makeNode({ id: 46 });
      seedAgentNodes([node], 46);
      const callOrder: string[] = [];
      let resolveDelete!: () => void;
      const deletePending = new Promise<void>((r) => { resolveDelete = r; });
      mockInvoke.mockImplementation((cmd: string) => {
        if (cmd === 'get_worktree_close_safety') {
          return Promise.resolve(makeSafety());
        }
        if (cmd === 'kill_agent') {
          return Promise.resolve(undefined);
        }
        if (cmd === 'delete_agent_node') {
          callOrder.push('delete_agent_node:invoked');
          return deletePending.then(() => {
            callOrder.push('delete_agent_node:resolved');
          });
        }
        return Promise.resolve(undefined);
      });
      mockDisposeTerminal.mockImplementation(() => {
        callOrder.push('disposeTerminal');
      });

      const closePromise = useAgentNodeStore.getState().deleteAgentNode(46);

      // Optimistic remove happens before the IPC resolves (already covered
      // by the prior 'removes the node from the UI before the worktree
      // cleanup resolves' test), but the terminal must NOT be disposed yet —
      // the IPC has been invoked but not resolved.
      await vi.waitFor(() => {
        expect(useAgentNodeStore.getState().getAgentNodes()).toHaveLength(0);
      });
      expect(mockDisposeTerminal).not.toHaveBeenCalled();

      resolveDelete();
      await closePromise;

      // After success: terminal is disposed, AND it ran strictly AFTER the
      // IPC resolved (not before the optimistic remove, which is the old
      // ordering the bug report calls out).
      expect(mockDisposeTerminal).toHaveBeenCalledTimes(1);
      expect(mockDisposeTerminal).toHaveBeenCalledWith(46);
      const disposeIdx = callOrder.indexOf('disposeTerminal');
      const resolveIdx = callOrder.indexOf('delete_agent_node:resolved');
      expect(disposeIdx).toBeGreaterThan(resolveIdx);
    });

    // Regression for #644 — pins the user-visible "stuck row" symptom.
    // Contract is owned by worktree-close-prompt-store.test.ts. Uses ids
    // 50/51 to avoid colliding with the #645 zombie-row tests (41-44).
    it('clears the prior closing flag when a second close supersedes the first prompt', async () => {
      const nodeA = makeNode({ id: 50, name: 'alpha' });
      const nodeB = makeNode({ id: 51, name: 'beta' });
      seedAgentNodes([nodeA, nodeB], 50);
      mockDeleteFlow(makeSafety({ has_unpushed: true }));
      // Use the real worktreeClosePromptStore resolver so this exercises the
      // actual orphan-promise code path.
      setWorktreeCloseActionResolverForTests();

      const closeA = useAgentNodeStore.getState().deleteAgentNode(50);
      await vi.waitFor(() => {
        expect(useAgentNodeStore.getState().closingNodeIds.has(50)).toBe(true);
      });

      // Before the fix: this would overwrite pending and orphan A's resolver.
      const closeB = useAgentNodeStore.getState().deleteAgentNode(51);

      // The promise returned to A must settle (as 'cancel'), allowing its
      // deleteAgentNode to clear closingNodeIds(50). If this never resolves
      // the test fails by timeout — the exact symptom of the bug.
      await closeA;

      expect(useAgentNodeStore.getState().closingNodeIds.has(50)).toBe(false);
      // A is still in the list because 'cancel' is a no-op for the actual
      // delete — only the closing flag clears.
      expect(useAgentNodeStore.getState().nodesById[50]).toBeDefined();

      // B's prompt is the one currently displayed. Dismiss it so closeB can
      // also settle — proving the dialog still works for the second node.
      useWorktreeClosePromptStore.getState().choose('cancel');
      await closeB;
      expect(useAgentNodeStore.getState().closingNodeIds.has(51)).toBe(false);
    });
  });

  describe('removeAgentNode (backend-driven retirement)', () => {
    // Regression: the Circuit worker's `CloseAgentNode` deletes a row and
    // emits `node-deleted`. The row must leave the grid AND its terminal must
    // be disposed — the deleted-node case the persistence rule allows. Without
    // disposal the ghost reviewer's xterm/WebGL/PTY subscriptions leaked.
    it('drops the node, clears it as active, and disposes its terminal', () => {
      seedAgentNodes([makeNode({ id: 70, name: 'reviewer' }), makeNode({ id: 71, name: 'source', path: '/b' })], 70);

      useAgentNodeStore.getState().removeAgentNode(70);

      const state = useAgentNodeStore.getState();
      expect(state.nodesById[70]).toBeUndefined();
      expect(state.nodeIds).toEqual([71]);
      // Cleared so the grid's focus/watch effect re-anchors.
      expect(state.activeNodeId).toBeNull();
      expect(mockDisposeTerminal).toHaveBeenCalledTimes(1);
      expect(mockDisposeTerminal).toHaveBeenCalledWith(70);
    });

    it('is a no-op when the row is already gone (the user-initiated close owns disposal)', () => {
      seedAgentNodes([makeNode({ id: 72 })], 72);
      // The user-initiated path removed the row optimistically before its
      // delete IPC resolved; the event must not dispose a second time.
      useAgentNodeStore.setState({ nodesById: {}, nodeIds: [], activeNodeId: null });

      useAgentNodeStore.getState().removeAgentNode(72);

      expect(mockDisposeTerminal).not.toHaveBeenCalled();
    });

    it('leaves sibling nodes and their terminals untouched', () => {
      seedAgentNodes([makeNode({ id: 73 }), makeNode({ id: 74, path: '/b' })], 73);

      useAgentNodeStore.getState().removeAgentNode(73);

      const state = useAgentNodeStore.getState();
      expect(Object.keys(state.nodesById).map(Number)).toEqual([74]);
      expect(state.activeNodeId).toBeNull();
      expect(mockDisposeTerminal).toHaveBeenCalledTimes(1);
      expect(mockDisposeTerminal).toHaveBeenCalledWith(73);
    });
  });

  describe('renameAgentNode', () => {
    it('optimistically updates the name and calls rename_agent_node', async () => {
      seedAgentNodes([makeNode({ id: 11, name: 'bold-keen-brook' })]);
      mockInvoke.mockResolvedValueOnce(undefined);

      await useAgentNodeStore.getState().renameAgentNode(11, 'Refactor OAuth callback');

      // The store reflects the new name.
      expect(useAgentNodeStore.getState().nodesById[11]?.name)
        .toBe('Refactor OAuth callback');
      // And the backend was told the same name, with the camelCase nodeId
      // convention used by every other agent-node invoke call.
      expect(mockInvoke).toHaveBeenCalledWith('rename_agent_node', {
        nodeId: 11,
        name: 'Refactor OAuth callback',
      });
    });

    it('rolls back the optimistic update and re-throws on invoke failure', async () => {
      seedAgentNodes([makeNode({ id: 12, name: 'old-name' })]);
      mockInvoke.mockRejectedValueOnce(new Error('name too long (max 80 chars)'));

      await expect(
        useAgentNodeStore.getState().renameAgentNode(12, 'x'.repeat(81))
      ).rejects.toThrow('name too long');

      // Rollback restored the prior name, and the error is surfaced on the store.
      expect(useAgentNodeStore.getState().nodesById[12]?.name)
        .toBe('old-name');
      expect(useAgentNodeStore.getState().error).toContain('name too long');
    });

    it('throws before any IPC when the node is not loaded', async () => {
      seedAgentNodes([makeNode({ id: 13 })]);

      await expect(
        useAgentNodeStore.getState().renameAgentNode(999, 'whatever')
      ).rejects.toThrow('not loaded');

      // No invoke call was made and the store is untouched.
      expect(mockInvoke).not.toHaveBeenCalled();
      expect(useAgentNodeStore.getState().getAgentNodes()).toHaveLength(1);
    });
  });

  describe('setNodePinned / toggleNodePinned (wayfinder #982 / #984)', () => {
    it('setNodePinned pins optimistically and reconciles the pin column from the backend row', async () => {
      seedAgentNodes([makeNode({ id: 21, is_pinned: false, name: 'local-name' })]);
      // The backend's returned row is authoritative for `is_pinned` only
      // (issue #2325) — the columns the pin never touched keep their
      // current values instead of reverting to the response's snapshot.
      mockInvoke.mockResolvedValueOnce(makeNode({ id: 21, is_pinned: true, name: 'backend-name' }));

      await useAgentNodeStore.getState().setNodePinned(21, true);

      expect(mockInvoke).toHaveBeenCalledWith('set_node_pinned', { nodeId: 21, pinned: true });
      const node = useAgentNodeStore.getState().nodesById[21]!;
      expect(node.is_pinned).toBe(true);
      expect(node.name).toBe('local-name');
    });

    it('toggleNodePinned flips optimistically so the Pinned grid re-renders instantly', () => {
      seedAgentNodes([makeNode({ id: 22, is_pinned: false })]);
      // A never-settling IPC lets us observe the optimistic window directly.
      // (Left pending on purpose — an unresolved promise holds no timers and
      // can't outlive the test.)
      mockInvoke.mockReturnValueOnce(new Promise(() => {}));

      void useAgentNodeStore.getState().toggleNodePinned(22);

      expect(useAgentNodeStore.getState().nodesById[22]!.is_pinned).toBe(true);
      expect(mockInvoke).toHaveBeenCalledWith('toggle_node_pinned', { nodeId: 22 });
    });

    it('toggleNodePinned adopts the backend row\'s pin column on success', async () => {
      seedAgentNodes([makeNode({ id: 22, is_pinned: true })]);
      mockInvoke.mockResolvedValueOnce(makeNode({ id: 22, is_pinned: false }));

      await useAgentNodeStore.getState().toggleNodePinned(22);

      expect(useAgentNodeStore.getState().nodesById[22]!.is_pinned).toBe(false);
    });

    it('toggleNodePinned rolls back ONLY is_pinned on rejection, preserving concurrent writes', async () => {
      seedAgentNodes([makeNode({ id: 23, is_pinned: false, status: 'idle' })]);
      mockInvoke.mockRejectedValueOnce(new Error('db locked'));

      const promise = useAgentNodeStore.getState().toggleNodePinned(23);
      // A concurrent write to another column (e.g. an attention status
      // flip from the orchestrator) lands while the IPC is in flight.
      // Issue #1384 — patch the single entry directly through `nodesById`
      // so the concurrent write stays surgical.
      useAgentNodeStore.setState(s => ({
        nodesById: {
          ...s.nodesById,
          23: { ...s.nodesById[23]!, status: 'awaiting_input' },
        },
      }));

      await expect(promise).rejects.toThrow('db locked');

      const node = useAgentNodeStore.getState().nodesById[23]!;
      expect(node.is_pinned).toBe(false); // rolled back
      expect(node.status).toBe('awaiting_input'); // concurrent write preserved
      expect(useAgentNodeStore.getState().error).toContain('db locked');
    });

    it('setNodePinned rolls back and re-throws on rejection', async () => {
      seedAgentNodes([makeNode({ id: 24, is_pinned: true })]);
      mockInvoke.mockRejectedValueOnce(new Error('node not found'));

      await expect(
        useAgentNodeStore.getState().setNodePinned(24, false)
      ).rejects.toThrow('node not found');

      expect(useAgentNodeStore.getState().nodesById[24]!.is_pinned).toBe(true);
      expect(useAgentNodeStore.getState().error).toContain('node not found');
    });

    it('throws before any IPC when the node is not loaded', async () => {
      seedAgentNodes([makeNode({ id: 25 })]);

      await expect(useAgentNodeStore.getState().toggleNodePinned(999)).rejects.toThrow('not loaded');
      expect(mockInvoke).not.toHaveBeenCalled();
    });

    it('setNodePinned throws before any IPC when the node is not loaded', async () => {
      seedAgentNodes([makeNode({ id: 25 })]);

      await expect(useAgentNodeStore.getState().setNodePinned(999, true)).rejects.toThrow('not loaded');
      expect(mockInvoke).not.toHaveBeenCalled();
    });
  });

  // Issue #2325 — the mutation authority policy, exercised through the
  // real store: the helper, the ledger, the event listeners and the
  // snapshot fence together. Each case uses controlled promises so the
  // ordering under test is the ordering the code sees.
  describe('optimistic mutation authority (issue #2325)', () => {
    /** A promise the test settles by hand. */
    function deferred<T>() {
      let resolve!: (value: T) => void;
      let reject!: (reason: unknown) => void;
      const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej; });
      return { promise, resolve, reject };
    }

    it('keeps a newer rename and lifecycle event through a successful pin', async () => {
      seedAgentNodes([makeNode({ id: 31, name: 'old', status: 'running', is_pinned: false })]);
      const pin = deferred<AgentNode>();
      mockInvoke.mockImplementation((command: string) => command === 'set_node_pinned'
        ? pin.promise : Promise.resolve(undefined));

      const pinning = useAgentNodeStore.getState().setNodePinned(31, true);
      await Promise.resolve();

      // An `agent-lifecycle` observation and a `node-renamed` event both
      // land while the pin IPC is in flight. `patchAgentNode` is what
      // `agentNodeListeners` dispatches for each.
      useAgentNodeStore.getState().patchAgentNode(31, { status: 'awaiting_input' });
      useAgentNodeStore.getState().patchAgentNode(31, { name: 'renamed-since' });
      // The pin's response still carries the pre-event row.
      pin.resolve(makeNode({ id: 31, name: 'old', status: 'running', is_pinned: true }));

      await pinning;

      const node = useAgentNodeStore.getState().nodesById[31]!;
      expect(node.is_pinned).toBe(true);            // its own column reconciles
      expect(node.status).toBe('awaiting_input');   // newer observation kept
      expect(node.name).toBe('renamed-since');
    });

    it('does not let an older failed rename undo a newer acknowledged rename', async () => {
      seedAgentNodes([makeNode({ id: 32, name: 'old' })]);
      const first = deferred<void>();
      const second = deferred<void>();
      let calls = 0;
      mockInvoke.mockImplementation((command: string) => {
        if (command !== 'rename_agent_node') return Promise.resolve(undefined);
        return ++calls === 1 ? first.promise : second.promise;
      });

      const older = useAgentNodeStore.getState().renameAgentNode(32, 'first');
      await Promise.resolve();
      const newer = useAgentNodeStore.getState().renameAgentNode(32, 'second');
      await Promise.resolve();

      second.resolve();
      await newer;
      first.reject(new Error('name too long (max 80 chars)'));
      await expect(older).rejects.toThrow('name too long');

      // The acknowledged rename survives; the failed one still reports.
      expect(useAgentNodeStore.getState().nodesById[32]!.name).toBe('second');
      expect(useAgentNodeStore.getState().error).toContain('name too long');
    });

    it('restores the pre-rename name when both overlapping renames fail', async () => {
      seedAgentNodes([makeNode({ id: 33, name: 'old' })]);
      const first = deferred<void>();
      const second = deferred<void>();
      let calls = 0;
      mockInvoke.mockImplementation((command: string) => {
        if (command !== 'rename_agent_node') return Promise.resolve(undefined);
        return ++calls === 1 ? first.promise : second.promise;
      });

      const older = useAgentNodeStore.getState().renameAgentNode(33, 'first');
      await Promise.resolve();
      const newer = useAgentNodeStore.getState().renameAgentNode(33, 'second');
      await Promise.resolve();

      second.reject(new Error('second failed'));
      await expect(newer).rejects.toThrow('second failed');
      first.reject(new Error('first failed'));
      await expect(older).rejects.toThrow('first failed');

      // Not "first": that rename was withdrawn too, so the durable value
      // is the pre-call name.
      expect(useAgentNodeStore.getState().nodesById[33]!.name).toBe('old');
    });

    it('does not let a read started before an acknowledged rename revert it', async () => {
      seedAgentNodes([makeNode({ id: 34, name: 'old' })]);
      const rename = deferred<void>();
      let listCalls = 0;
      let resolveStale!: (nodes: AgentNode[]) => void;
      const stale = new Promise<AgentNode[]>(resolve => { resolveStale = resolve; });
      mockInvoke.mockImplementation((command: string) => {
        if (command === 'rename_agent_node') return rename.promise;
        if (command === 'list_agent_nodes') {
          listCalls += 1;
          // The first read is the pre-rename snapshot, held until after
          // the rename is acknowledged; the trailing refresh carries it.
          return listCalls === 1 ? stale : Promise.resolve([makeNode({ id: 34, name: 'renamed' })]);
        }
        return Promise.resolve([]);
      });

      const fetching = useAgentNodeStore.getState().fetchAgentNodes();
      await Promise.resolve();
      const renaming = useAgentNodeStore.getState().renameAgentNode(34, 'renamed');
      await Promise.resolve();
      expect(useAgentNodeStore.getState().nodesById[34]!.name).toBe('renamed');

      rename.resolve();
      await renaming;
      resolveStale([makeNode({ id: 34, name: 'old' })]);
      await fetching;
      await vi.waitFor(() => expect(listCalls).toBe(2));

      // The stale snapshot was dropped, not painted: the acknowledged
      // rename is still standing after the authoritative re-read.
      expect(useAgentNodeStore.getState().nodesById[34]!.name).toBe('renamed');
    });

    it('cannot resurrect a node retired while a mutation was pending', async () => {
      seedAgentNodes([makeNode({ id: 35, name: 'old', is_pinned: false })]);
      const pin = deferred<AgentNode>();
      mockInvoke.mockImplementation((command: string) => command === 'toggle_node_pinned'
        ? pin.promise : Promise.resolve(undefined));

      const pinning = useAgentNodeStore.getState().toggleNodePinned(35);
      await Promise.resolve();
      expect(useAgentNodeStore.getState().nodesById[35]!.is_pinned).toBe(true);

      useAgentNodeStore.getState().removeAgentNode(35);
      pin.resolve(makeNode({ id: 35, name: 'old', status: 'idle', is_pinned: true }));
      await pinning;

      expect(useAgentNodeStore.getState().nodesById[35]).toBeUndefined();
      expect(useAgentNodeStore.getState().getAgentNodes()).toHaveLength(0);
    });

    it('does not let a retired mutation write over a row restored under the same id', async () => {
      // The close path drops the row optimistically and restores it when
      // `delete_agent_node` fails. A mutation that was in flight across
      // that drop owned nothing once the row left, so the restored row
      // stays authoritative until a fresh event, snapshot, or mutation
      // reconciles it.
      seedAgentNodes([makeNode({ id: 39, name: 'old', is_pinned: false })]);
      const pin = deferred<AgentNode>();
      mockInvoke.mockImplementation((command: string) => command === 'toggle_node_pinned'
        ? pin.promise : Promise.resolve(undefined));

      const pinning = useAgentNodeStore.getState().toggleNodePinned(39);
      await Promise.resolve();
      useAgentNodeStore.getState().removeAgentNode(39);
      // Stand in for the close failure's restore of the captured row.
      seedAgentNodes([makeNode({ id: 39, name: 'old', is_pinned: false })]);
      pin.resolve(makeNode({ id: 39, name: 'old', status: 'idle', is_pinned: true }));
      await pinning;

      expect(useAgentNodeStore.getState().nodesById[39]!.is_pinned).toBe(false);
    });

    it('does not roll a failed rename back over a node-renamed event', async () => {
      // The store-side half of the ownership policy: `patchAgentNode`
      // releases the columns it carries, so an event from another window
      // owns `name` and the local failure has nothing to restore.
      seedAgentNodes([makeNode({ id: 38, name: 'old' })]);
      const rename = deferred<void>();
      mockInvoke.mockImplementation((command: string) => command === 'rename_agent_node'
        ? rename.promise : Promise.resolve(undefined));

      const renaming = useAgentNodeStore.getState().renameAgentNode(38, 'typed-here');
      await Promise.resolve();
      expect(useAgentNodeStore.getState().nodesById[38]!.name).toBe('typed-here');

      // What `agentNodeListeners` dispatches for a `node-renamed` payload.
      useAgentNodeStore.getState().patchAgentNode(38, { name: 'renamed-in-other-window' });
      rename.reject(new Error('db locked'));
      await expect(renaming).rejects.toThrow('db locked');

      expect(useAgentNodeStore.getState().nodesById[38]!.name).toBe('renamed-in-other-window');
      expect(useAgentNodeStore.getState().error).toContain('db locked');
    });

    it('leaves sibling nodes unreplaced by a pin', async () => {
      seedAgentNodes([
        makeNode({ id: 36, name: 'pinned', is_pinned: false }),
        makeNode({ id: 37, name: 'sibling' }),
      ]);
      const siblingBefore = useAgentNodeStore.getState().nodesById[37];
      mockInvoke.mockResolvedValueOnce(makeNode({ id: 36, is_pinned: true }));

      await useAgentNodeStore.getState().setNodePinned(36, true);

      // Issue #1384 identity guarantee: the pin is a per-entry write.
      expect(useAgentNodeStore.getState().nodesById[37]).toBe(siblingBefore);
      expect(useAgentNodeStore.getState().nodesById[36]!.is_pinned).toBe(true);
    });
  });

  describe('reorderAgentNode', () => {
    // Three nodes in one mesh, positions 0,1,2.
    const seed = () => seedAgentNodes([
      makeNode({ id: 1, position: 0 }),
      makeNode({ id: 2, position: 1 }),
      makeNode({ id: 3, position: 2 }),
    ]);
    const order = () => useAgentNodeStore.getState().nodeIds;

    it('moves a node forward and renumbers positions contiguously', async () => {
      seed();
      mockInvoke.mockResolvedValue(undefined);

      // Move node 1 to the end (insert at flat index 3).
      await useAgentNodeStore.getState().reorderAgentNode(1, 3);

      expect(order()).toEqual([2, 3, 1]);
      const positions = useAgentNodeStore.getState().nodeIds.map(id => useAgentNodeStore.getState().nodesById[id]?.position);
      expect(positions).toEqual([0, 1, 2]);
      // Persists the full new ordering for the mesh.
      expect(mockInvoke).toHaveBeenCalledWith('update_agent_node_positions', {
        updates: [[2, 0], [3, 1], [1, 2]],
      });
    });

    it('moves a node backward (insert before an earlier node)', async () => {
      seed();
      mockInvoke.mockResolvedValue(undefined);

      // Move node 3 to the front (insert at flat index 0).
      await useAgentNodeStore.getState().reorderAgentNode(3, 0);

      expect(order()).toEqual([3, 1, 2]);
    });

    it('is a no-op when the drop lands on the node’s own slot', async () => {
      seed();
      mockInvoke.mockResolvedValue(undefined);

      await useAgentNodeStore.getState().reorderAgentNode(2, 1); // already at index 1

      expect(order()).toEqual([1, 2, 3]);
      expect(mockInvoke).not.toHaveBeenCalled();
    });

    it('rolls back via a refetch when persistence fails', async () => {
      seed();
      const serverTruth = [makeNode({ id: 1, position: 0 }), makeNode({ id: 2, position: 1 }), makeNode({ id: 3, position: 2 })];
      mockInvoke.mockImplementation((cmd: string) => {
        if (cmd === 'update_agent_node_positions') return Promise.reject(new Error('db locked'));
        if (cmd === 'list_agent_nodes') return Promise.resolve(serverTruth);
        return Promise.resolve(undefined);
      });

      await useAgentNodeStore.getState().reorderAgentNode(1, 3);

      // The optimistic move is discarded: we resync from the backend's truth
      // (the refetch clears the transient error as it reloads).
      expect(order()).toEqual([1, 2, 3]);
      expect(mockInvoke).toHaveBeenCalledWith('list_agent_nodes');
    });
  });

  describe('swapAgentNodes', () => {
    it('exchanges two nodes’ positions and persists just those two', async () => {
      seedAgentNodes([
        makeNode({ id: 1, position: 0 }),
        makeNode({ id: 2, position: 1 }),
        makeNode({ id: 3, position: 2 }),
      ]);
      mockInvoke.mockResolvedValue(undefined);

      await useAgentNodeStore.getState().swapAgentNodes(1, 3);

      expect(useAgentNodeStore.getState().nodeIds).toEqual([3, 2, 1]);
      expect(mockInvoke).toHaveBeenCalledWith('update_agent_node_positions', {
        updates: expect.arrayContaining([[1, 2], [3, 0]]),
      });
    });

    it('refuses to swap nodes that live in different meshes', async () => {
      seedAgentNodes([
        makeNode({ id: 1, mesh_id: 1, position: 0 }),
        makeNode({ id: 2, mesh_id: 2, position: 0 }),
      ]);

      await useAgentNodeStore.getState().swapAgentNodes(1, 2);

      expect(mockInvoke).not.toHaveBeenCalled();
    });
  });

  // Issue #1530 review finding 3 — stalled input is per session.
  //
  // With a single shared slot, whichever node recovered first withdrew the
  // badge that a still-wedged node still needed, and because the other lane
  // had already latched its report flag it never re-announced: the warning
  // was lost permanently. Each node owning its own entry removes the whole
  // class of bug.
  describe('stalled input (issue #1530)', () => {
    // Each case asserts on the whole map, so start from an empty one rather
    // than inheriting whatever the previous case left behind.
    beforeEach(() => {
      useAgentNodeStore.setState({ stalledInputs: {} });
    });

    it('keeps one node stalled when a different node clears', () => {      const { setStalledInput, stalledInputs } = useAgentNodeStore.getState();

      setStalledInput(1, { nodeId: 1, pendingBytes: 200, attempts: 3 });
      setStalledInput(2, { nodeId: 2, pendingBytes: 50, attempts: 1 });
      expect(Object.keys(useAgentNodeStore.getState().stalledInputs).sort()).toEqual(['1', '2']);

      // Node 2 recovers.
      useAgentNodeStore.getState().setStalledInput(2, null);
      const after = useAgentNodeStore.getState().stalledInputs;
      expect(after[1], 'node 1 is still wedged and must keep its badge').toMatchObject({
        pendingBytes: 200,
        attempts: 3,
      });
      expect(after[2], 'node 2 recovered').toBeUndefined();
      void stalledInputs;
    });

    it('leaves the map empty once every session has recovered', () => {
      useAgentNodeStore.getState().setStalledInput(4, { nodeId: 4, pendingBytes: 9, attempts: 1 });
      useAgentNodeStore.getState().setStalledInput(4, null);
      expect(useAgentNodeStore.getState().stalledInputs).toEqual({});
    });

    it('ignores a re-report that changes nothing', () => {
      useAgentNodeStore.getState().setStalledInput(5, { nodeId: 5, pendingBytes: 10, attempts: 2 });
      const before = useAgentNodeStore.getState().stalledInputs;
      useAgentNodeStore.getState().setStalledInput(5, { nodeId: 5, pendingBytes: 10, attempts: 2 });
      expect(useAgentNodeStore.getState().stalledInputs).toBe(before);
    });

    it('updates the entry when the backlog grows', () => {
      useAgentNodeStore.getState().setStalledInput(6, { nodeId: 6, pendingBytes: 10, attempts: 1 });
      useAgentNodeStore.getState().setStalledInput(6, { nodeId: 6, pendingBytes: 40, attempts: 2 });
      expect(useAgentNodeStore.getState().stalledInputs[6]).toMatchObject({
        pendingBytes: 40,
        attempts: 2,
      });
    });

    // The transport's `cancelTerminalInput` had been exported but never
    // called, so a dead node's buffered keystrokes were retried against a
    // process that no longer existed. These drive the real retry buffer: with
    // the backend refusing the write, the buffer parks holding the bytes, and
    // only an explicit cancel can settle it promptly. Left un-wired, the buffer
    // instead grinds through its whole 40-attempt budget over ~30 seconds and
    // only then reports `closed`, so the timing bound is what makes this a
    // real assertion rather than a coincidence.
    it.each([
      ['killAgent', (id: number) => useAgentNodeStore.getState().killAgent(id)],
      ['deleteAgentNode', (id: number) => useAgentNodeStore.getState().deleteAgentNode(id)],
    ])('%s releases the transport lane for a dying node', async (_name, act) => {
      const id = 987_654;
      // No worktree and a null safety path, so Phase 1 completes without
      // raising the close-confirmation prompt and the teardown leg is reached.
      seedAgentNodes([makeNode({ id, use_worktree: false })]);
      mockInvoke.mockImplementation((cmd: string) => {
        if (cmd === 'write_to_agent') {
          return Promise.resolve({
            disposition: 'backpressured',
            activity: { user_input: false, submitted: false },
          });
        }
        if (cmd === 'get_worktree_close_safety') {
          return Promise.resolve(makeSafety({ worktree_path: null }));
        }
        if (cmd === 'list_agent_nodes') return Promise.resolve([]);
        return Promise.resolve(undefined);
      });

      const pending = api.writeToAgent(id, 'held bytes');
      await vi.waitFor(() => {
        expect(mockInvoke).toHaveBeenCalledWith('write_to_agent', expect.anything());
      });

      const settled = Promise.race([
        pending.then((outcome) => outcome.disposition),
        new Promise((resolve) => setTimeout(() => resolve('still-holding'), 1_000)),
      ]);
      await act(id);
      expect(await settled, 'the lane must be cancelled, not left retrying a dead node').toBe('closed');
    });
  });
});
