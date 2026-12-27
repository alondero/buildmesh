import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { listen } from '@tauri-apps/api/event';
import {
  attachAgentNodeListeners,
  type AgentNodeActionSurface,
} from '../../src/stores/agentNodeListeners';
import type { AgentNode } from '../../src/types/generated/AgentNode';

// A spawn failure carries its reason in the event payload, so the listener
// turns it into a toast. Mock the wrapper the production module imports — the
// same `vi.hoisted` + named-export pattern the store tests use — so the
// assertion pins what the user is shown. `toastStackMock` stands in for the
// live toast stack the listener consults before adding a second toast for a
// reason that is already on screen.
const { addToastMock, toastStackMock } = vi.hoisted(() => ({
  addToastMock: vi.fn(),
  toastStackMock: [] as { message: string }[],
}));
vi.mock('../../src/stores/toastStore', () => ({
  addToast: addToastMock,
  dismissToast: vi.fn(),
  useToastStore: { getState: () => ({ toasts: toastStackMock }) },
}));
import { addToast } from '../../src/stores/toastStore';

// The wording the backend's preflight produces for a missing harness binary
// (`agent/spawn/preflight.rs` `missing_stem_message`). The duplicate-toast
// guard compares the reason verbatim, so the fixture uses the real text.
const PROVIDER_ERROR_MESSAGE =
  "agy can't start: the `agy` command wasn't found. Install the CLI and make sure it's on your PATH, then start the node again.";

/**
 * Unit tests for `attachAgentNodeListeners` (issue #1054).
 *
 * The store's `initAttentionListeners` now delegates to this module.
 * The listener module owns the event-name → action map; the store
 * provides a typed `AgentNodeActionSurface`. These tests substitute a
 * spy surface and assert each event fires the right dispatch — no
 * Zustand store, no IPC, no terminal mocks required.
 *
 * The end-to-end coverage (store wires the surface correctly + the
 * mockEmit helpers fire real handlers) lives in
 * `tests/unit/agent-node-store.test.ts` and
 * `tests/unit/node-cache-invalidation.test.ts`. Here the listeners
 * are exercised in isolation.
 */

interface SpySurface extends AgentNodeActionSurface {
  __calls: { method: string; args: unknown[] }[];
}

function makeSurface(nodes: AgentNode[] = []): SpySurface {
  // One recorder per surface method: pushes onto __calls on every
  // invocation. The `as unknown as T` cast is needed because `vi.fn`
  // can't preserve the original return-type narrower than its
  // implementation signature here — kept local to the helper so the
  // per-test assertions stay terse.
  const __calls: { method: string; args: unknown[] }[] = [];
  const spy = <T extends (...a: unknown[]) => unknown>(
    method: string,
    impl: T,
  ): SpySurface[typeof method] =>
    vi.fn((...args: unknown[]) => {
      __calls.push({ method, args });
      return impl(...args);
    }) as unknown as SpySurface[typeof method];
  return {
    fetchAgentNodes: spy('fetchAgentNodes', async () => undefined),
    refreshIfStale: spy('refreshIfStale', async () => undefined),
    setActiveNode: spy('setActiveNode', () => {}),
    patchAgentNode: spy('patchAgentNode', () => {}),
    patchCircuitOwnershipState: spy('patchCircuitOwnershipState', () => {}),
    refreshCircuitOwnerships: spy('refreshCircuitOwnerships', async () => undefined),
    setSemanticTurn: spy('setSemanticTurn', () => {}),
    findAgentNode: spy('findAgentNode', (id: number) =>
      nodes.find(n => n.id === id),
    ),
    removeAgentNode: spy('removeAgentNode', () => {}),
    __calls,
  };
}

describe('attachAgentNodeListeners', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    toastStackMock.length = 0;
  });

  // Each test below overrides `listen`'s mock implementation to
  // capture the handler it registers. `vi.clearAllMocks()` clears
  // calls/results but does NOT restore the default implementation —
  // we need `mockReset()` so the next test sees the setup's default
  // (which adds to the `mockListeners` Map and is what every other
  // test file relies on). Without this, the second test in this
  // file would inherit the previous test's handler-capture shim.
  afterEach(() => {
    vi.mocked(listen).mockReset();
  });

  it('registers a handler for every agent-node event the store cares about', async () => {
    const surface = makeSurface();

    await attachAgentNodeListeners(surface);

    // Ten event subscriptions should be live after attach — one per
    // event the store cares about. We read the setup's listener map
    // directly rather than going through `listen`'s mock, because
    // the mock returns Promise<unlistenFn> per call and doesn't
    // expose the underlying map.
    const mockListen = listen as ReturnType<typeof vi.fn>;
    const eventNames = mockListen.mock.calls.map(([name]) => name);
    expect(eventNames).toEqual(expect.arrayContaining([
      'attention-cleared',
      'agent-lifecycle',
      'node-renamed',
      'node-created',
      'node-deleted',
      'node-activated',
      'node-spawn-completed',
      'node-spawn-failed',
      'circuit-run-updated',
      'circuit-pr-ready',
    ]));
    // No `attention-needed` store listener: the backend emits
    // `agent-lifecycle` on every mark transition (issue #1364), so a
    // second listener would duplicate the state mutations.
    expect(eventNames).not.toContain('attention-needed');
    expect(eventNames).toHaveLength(10);
  });

  describe('a session id the backend read from terminal output', () => {
    const deliver = async (node: Partial<AgentNode>, payload: Record<string, unknown>) => {
      let lifecycle: ((event: { payload: unknown }) => void) | undefined;
      vi.mocked(listen).mockImplementation(async (name, handler) => {
        if (name === 'agent-lifecycle') lifecycle = handler as typeof lifecycle;
        return () => {};
      });
      const surface = makeSurface([{ id: 7, ...node } as AgentNode]);
      await attachAgentNodeListeners(surface);
      lifecycle?.({ payload: { session_id: 7, kind: 'process_exited', ...payload } });
      return surface;
    };

    it('is fetched when a node stops and the desktop has no id for it', async () => {
      const surface = await deliver({ cli_session_id: null }, { status: 'suspended' });
      expect(surface.fetchAgentNodes).toHaveBeenCalledOnce();
    });

    it.each([
      ['the id is already known', { cli_session_id: 'session_1' }, { status: 'suspended' }],
      ['the node is still running', { cli_session_id: null }, { status: 'running' }],
      ['the backend just dropped the id', { cli_session_id: null }, { status: 'error', cleared_session_id: 'old' }],
    ])('is not fetched when %s', async (_, node, payload) => {
      const surface = await deliver(node, payload);
      expect(surface.fetchAgentNodes).not.toHaveBeenCalled();
    });
  });

  it('returns a single unlisten handle that detaches every registered handler', async () => {
    // The setup's `listen` mock returns a Promise<() => void>. We
    // capture every unlistenFn and assert attach returns a function
    // that calls each one — issue #547-style aggregation.
    const unlistenFns: Array<() => void> = [];
    const mockListen = listen as ReturnType<typeof vi.fn>;
    mockListen.mockImplementation(() => {
      const fn = () => unlistenFns.push(fn);
      return Promise.resolve(fn);
    });

    const surface = makeSurface();
    const unlisten = await attachAgentNodeListeners(surface);

    expect(typeof unlisten).toBe('function');
    // One unlisten per registered event, including Circuit ownership changes.
    expect(mockListen).toHaveBeenCalledTimes(10);
    expect(unlistenFns).toHaveLength(0);

    unlisten();
    expect(unlistenFns).toHaveLength(10);
  });

  // Issue #1524 — `listen` is awaited sequentially, so a rejection
  // part-way through used to leave the earlier handlers live on the event
  // bus and the later ones missing, while the store recorded success.
  // These two tests pin the all-or-nothing contract that makes a boot
  // Retry able to repair the wiring.
  it('rolls back every handler registered before a mid-sequence failure', async () => {
    const unlistenFns: string[] = [];
    const mockListen = listen as ReturnType<typeof vi.fn>;
    let call = 0;
    mockListen.mockImplementation((name: string) => {
      call += 1;
      // Third registration is `attention-cleared`.
      if (call === 3) return Promise.reject(new Error(`listen failed: ${name}`));
      const fn = () => unlistenFns.push(name);
      return Promise.resolve(fn);
    });

    const surface = makeSurface();
    await expect(attachAgentNodeListeners(surface)).rejects.toThrow(
      'listen failed: attention-cleared',
    );

    // Registration stops at the failure — the four events after it are
    // never attempted, so they are silently absent rather than half-live.
    expect(mockListen).toHaveBeenCalledTimes(3);
    // ...and the two that did register are torn down, so a retry cannot
    // double-fire them.
    expect(unlistenFns).toEqual(['circuit-run-updated', 'circuit-pr-ready']);
  });

  it('registers one handler per event when a retry follows a failed attach', async () => {
    // Track LIVE handlers, not `listen` calls: the two events that
    // registered before the failure are legitimately attempted twice
    // (once per attach) but must end up subscribed once.
    const live = new Map<string, Set<unknown>>();
    const mockListen = listen as ReturnType<typeof vi.fn>;
    let call = 0;
    let failNext = true;
    mockListen.mockImplementation((name: string, handler: unknown) => {
      call += 1;
      if (failNext && call === 3) return Promise.reject(new Error('listen failed'));
      const set = live.get(name) ?? new Set();
      set.add(handler);
      live.set(name, set);
      return Promise.resolve(() => set.delete(handler));
    });

    await expect(attachAgentNodeListeners(makeSurface())).rejects.toThrow();
    // The rollback emptied the bus: no event is subscribed by the
    // attempt that failed.
    expect([...live.values()].reduce((n, s) => n + s.size, 0)).toBe(0);

    failNext = false;
    await attachAgentNodeListeners(makeSurface());

    // Every event the store cares about is subscribed exactly once.
    expect(live.size).toBe(10);
    for (const set of live.values()) expect(set.size).toBe(1);
  });

  it('unregisters the remaining handlers when one unlisten throws', async () => {
    // A cleanup handle that throws must not strand the rest of the bus,
    // and must not replace the registration error the caller needs to see.
    const unlistenLog: string[] = [];
    const mockListen = listen as ReturnType<typeof vi.fn>;
    let call = 0;
    mockListen.mockImplementation((name: string) => {
      const ordinal = (call += 1);
      if (ordinal === 3) return Promise.reject(new Error(`listen failed: ${name}`));
      return Promise.resolve(() => {
        // The first unlisten explodes; `circuit-pr-ready` must still run.
        if (ordinal === 1) throw new Error(`unlisten exploded: ${name}`);
        unlistenLog.push(name);
      });
    });
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});

    try {
      await expect(attachAgentNodeListeners(makeSurface())).rejects.toThrow(
        'listen failed: attention-cleared',
      );

      // The second handler was still unregistered...
      expect(unlistenLog).toEqual(['circuit-pr-ready']);
      // ...the broken handle was reported rather than silently dropped...
      expect(warn).toHaveBeenCalledWith(
        '[agentNodeListeners] unlisten failed:',
        expect.any(Error),
      );
    } finally {
      // Assert before restoring: `mockRestore` discards the recorded calls.
      warn.mockRestore();
    }
  });

  it('keeps unregistering the remaining handlers when the cleanup handle throws', async () => {
    // Same contract on the success path: the returned handle unregisters
    // every event, and one broken handle neither escapes nor skips the rest.
    const unlistenLog: string[] = [];
    const mockListen = listen as ReturnType<typeof vi.fn>;
    let call = 0;
    mockListen.mockImplementation((name: string) => {
      const ordinal = (call += 1);
      return Promise.resolve(() => {
        if (ordinal === 1) throw new Error(`unlisten exploded: ${name}`);
        unlistenLog.push(name);
      });
    });
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});

    try {
      const detach = await attachAgentNodeListeners(makeSurface());
      expect(() => detach()).not.toThrow();
    } finally {
      warn.mockRestore();
    }

    expect(unlistenLog).toHaveLength(9);
    expect(unlistenLog).not.toContain('circuit-run-updated');
  });

  it('reconciles Circuit ownership for every live and terminal run transition', async () => {
    const mockListen = listen as ReturnType<typeof vi.fn>;
    let capturedHandler: ((event: { payload: unknown }) => void) | undefined;
    mockListen.mockImplementation((eventName: string, handler: (event: { payload: unknown }) => void) => {
      if (eventName === 'circuit-run-updated') capturedHandler = handler;
      return Promise.resolve(() => {});
    });

    const surface = makeSurface();
    await attachAgentNodeListeners(surface);

    for (const state of ['pending', 'running', 'paused', 'completed', 'failed', 'cancelled']) {
      capturedHandler!({ payload: { run_id: 9, state } });
    }
    capturedHandler!({ payload: { run_id: 9, state: 'unknown' } });
    await Promise.resolve();

    expect(surface.__calls).toEqual([
      { method: 'patchCircuitOwnershipState', args: [9, 'pending'] },
      // Live states also re-read the ownership ledger: the patch can only
      // rewrite known rows, so the satellite read is what introduces a node
      // to the map (e.g. the source node's first run).
      { method: 'refreshCircuitOwnerships', args: [] },
      { method: 'patchCircuitOwnershipState', args: [9, 'running'] },
      { method: 'refreshCircuitOwnerships', args: [] },
      { method: 'patchCircuitOwnershipState', args: [9, 'paused'] },
      { method: 'refreshCircuitOwnerships', args: [] },
      { method: 'patchCircuitOwnershipState', args: [9, 'completed'] },
      { method: 'patchCircuitOwnershipState', args: [9, 'failed'] },
      { method: 'patchCircuitOwnershipState', args: [9, 'cancelled'] },
    ]);
  });

  it('terminal circuit-run-updated patches ownership without refetching nodes', async () => {
    const mockListen = listen as ReturnType<typeof vi.fn>;
    let capturedHandler: ((event: { payload: unknown }) => void) | undefined;
    mockListen.mockImplementation((eventName: string, handler: (event: { payload: unknown }) => void) => {
      if (eventName === 'circuit-run-updated') capturedHandler = handler;
      return Promise.resolve(() => {});
    });

    const surface = makeSurface();
    await attachAgentNodeListeners(surface);

    capturedHandler!({ payload: { run_id: 4, state: 'completed' } });
    await Promise.resolve();

    expect(surface.fetchAgentNodes).not.toHaveBeenCalled();
    expect(surface.__calls).toEqual([
      { method: 'patchCircuitOwnershipState', args: [4, 'completed'] },
    ]);
  });

  // The narrow surface contract: every handler must dispatch to the
  // store via the surface, not via some other path. We test this by
  // calling the handler we registered (the second arg to listen) and
  // asserting only the expected surface methods were called.
  // The attention-needed store listener was removed (issue #1364): the
  // backend emits `agent-lifecycle` on every mark transition, and a second
  // listener would duplicate the state mutations. Marks are asserted via
  // the agent-lifecycle handler below.

  it('legacy attention-cleared cannot overwrite normalized status', async () => {
    const mockListen = listen as ReturnType<typeof vi.fn>;
    let capturedHandler: ((event: { payload: unknown }) => void) | undefined;
    mockListen.mockImplementation((eventName: string, handler: (event: { payload: unknown }) => void) => {
      if (eventName === 'attention-cleared') {
        capturedHandler = handler;
      }
      return Promise.resolve(() => {});
    });

    const surface = makeSurface();
    await attachAgentNodeListeners(surface);

    capturedHandler!({ payload: { session_id: 7 } });

    expect(surface.__calls).toEqual([
      { method: 'setSemanticTurn', args: [7, null] },
    ]);
  });

  it('agent-lifecycle dispatches the resulting status + signal health (issue #1364)', async () => {
    const mockListen = listen as ReturnType<typeof vi.fn>;
    let capturedHandler: ((event: { payload: unknown }) => void) | undefined;
    mockListen.mockImplementation((eventName: string, handler: (event: { payload: unknown }) => void) => {
      if (eventName === 'agent-lifecycle') {
        capturedHandler = handler;
      }
      return Promise.resolve(() => {});
    });

    const surface = makeSurface();
    await attachAgentNodeListeners(surface);

    capturedHandler!({
      payload: {
        session_id: 42,
        kind: 'turn_completed',
        status: 'ready',
        message: 'turn finished',
        provider_event: 'Stop',
        provider_session_id: null,
        completion_reason: 'end_turn',
        transcript_path: null,
        timestamp: '2026-08-31T00:00:00+00:00',
        signal_health: 'ok',
        semantic_turn: null,
      },
    });

    // One batched patch per event (issue #1364 review) — never two
    // back-to-back patchAgentNode calls.
    expect(surface.__calls).toEqual([
      { method: 'patchAgentNode', args: [42, { status: 'ready', signal_health: 'ok', lifecycle: expect.objectContaining({ status: 'ready' }), status_changed_at: '2026-08-31T00:00:00+00:00' }] },
      { method: 'setSemanticTurn', args: [42, null] },
    ]);
  });

  it('process_running adopts the stored snapshot and does not copy signal health', async () => {
    const mockListen = listen as ReturnType<typeof vi.fn>;
    let capturedHandler: ((event: { payload: unknown }) => void) | undefined;
    mockListen.mockImplementation((eventName: string, handler: (event: { payload: unknown }) => void) => {
      if (eventName === 'agent-lifecycle') capturedHandler = handler;
      return Promise.resolve(() => {});
    });

    const surface = makeSurface();
    await attachAgentNodeListeners(surface);
    const payload = {
      session_id: 4884,
      provider: null,
      kind: 'process_running',
      status: 'running',
      message: 'agent process is running',
      provider_event: null,
      provider_session_id: null,
      completion_reason: null,
      transcript_path: null,
      timestamp: '2026-10-03T14:32:26+00:00',
      signal_health: 'ok',
      semantic_turn: null,
    };
    capturedHandler!({ payload });

    expect(surface.__calls).toEqual([
      { method: 'patchAgentNode', args: [4884, { status: 'running', lifecycle: payload, status_changed_at: payload.timestamp }] },
    ]);
  });

  it('work_resumed clears a stale semantic attention reason', async () => {
    const mockListen = listen as ReturnType<typeof vi.fn>;
    let capturedHandler: ((event: { payload: unknown }) => void) | undefined;
    mockListen.mockImplementation((eventName: string, handler: (event: { payload: unknown }) => void) => {
      if (eventName === 'agent-lifecycle') capturedHandler = handler;
      return Promise.resolve(() => {});
    });

    const surface = makeSurface();
    await attachAgentNodeListeners(surface);
    capturedHandler!({
      payload: {
        session_id: 42,
        kind: 'work_resumed',
        status: 'running',
        message: 'agent resumed work',
        provider_event: 'PermissionResult',
        provider_session_id: null,
        completion_reason: null,
        transcript_path: null,
        timestamp: '2026-09-12T00:00:00+00:00',
        signal_health: 'ok',
        semantic_turn: null,
      },
    });

    expect(surface.__calls).toEqual([
      { method: 'patchAgentNode', args: [42, { status: 'running', signal_health: 'ok', lifecycle: expect.objectContaining({ status: 'running' }), status_changed_at: '2026-09-12T00:00:00+00:00' }] },
      { method: 'setSemanticTurn', args: [42, null] },
    ]);
  });

  it('agent-lifecycle with a semantic turn patches it through (issue #1364)', async () => {
    const mockListen = listen as ReturnType<typeof vi.fn>;
    let capturedHandler: ((event: { payload: unknown }) => void) | undefined;
    mockListen.mockImplementation((eventName: string, handler: (event: { payload: unknown }) => void) => {
      if (eventName === 'agent-lifecycle') {
        capturedHandler = handler;
      }
      return Promise.resolve(() => {});
    });

    const surface = makeSurface();
    await attachAgentNodeListeners(surface);

    capturedHandler!({
      payload: {
        session_id: 42,
        kind: 'permission_requested',
        status: 'awaiting_input',
        message: null,
        provider_event: 'PermissionRequest',
        provider_session_id: null,
        completion_reason: null,
        transcript_path: null,
        timestamp: '2026-08-31T00:00:00+00:00',
        signal_health: 'ok',
        semantic_turn: {
          node_id: 42,
          kind: 'permission_request',
          description: 'Allow edit: src/lib/auth.ts',
        },
      },
    });

    const calls = surface.__calls;
    expect(calls[0]).toEqual({
      method: 'patchAgentNode',
      args: [42, { status: 'awaiting_input', signal_health: 'ok', lifecycle: expect.objectContaining({ status: 'awaiting_input' }), status_changed_at: '2026-08-31T00:00:00+00:00' }],
    });
    // The semantic turn flows to the banner; it is NOT cleared.
    expect(calls[1]).toEqual({
      method: 'setSemanticTurn',
      args: [42, { node_id: 42, kind: 'permission_request', description: 'Allow edit: src/lib/auth.ts' }],
    });
  });

  it('node-renamed dispatches patchAgentNode with the new name', async () => {
    const mockListen = listen as ReturnType<typeof vi.fn>;
    let capturedHandler: ((event: { payload: unknown }) => void) | undefined;
    mockListen.mockImplementation((eventName: string, handler: (event: { payload: unknown }) => void) => {
      if (eventName === 'node-renamed') {
        capturedHandler = handler;
      }
      return Promise.resolve(() => {});
    });

    const surface = makeSurface();
    await attachAgentNodeListeners(surface);

    capturedHandler!({ payload: { node_id: 11, name: 'fix-auth-flow' } });

    expect(surface.__calls).toEqual([
      { method: 'patchAgentNode', args: [11, { name: 'fix-auth-flow' }] },
    ]);
  });

  it('node-activated dispatches setActiveNode', async () => {
    const mockListen = listen as ReturnType<typeof vi.fn>;
    let capturedHandler: ((event: { payload: unknown }) => void) | undefined;
    mockListen.mockImplementation((eventName: string, handler: (event: { payload: unknown }) => void) => {
      if (eventName === 'node-activated') {
        capturedHandler = handler;
      }
      return Promise.resolve(() => {});
    });

    const surface = makeSurface();
    await attachAgentNodeListeners(surface);

    capturedHandler!({ payload: { node_id: 99 } });

    expect(surface.__calls).toEqual([
      { method: 'setActiveNode', args: [99] },
    ]);
  });

  it('node-spawn-completed dispatches fetchAgentNodes + invalidateNodeCaches (issue #1004)', async () => {
    const mockListen = listen as ReturnType<typeof vi.fn>;
    let capturedHandler: ((event: { payload: unknown }) => void) | undefined;
    mockListen.mockImplementation((eventName: string, handler: (event: { payload: unknown }) => void) => {
      if (eventName === 'node-spawn-completed') {
        capturedHandler = handler;
      }
      return Promise.resolve(() => {});
    });

    const surface = makeSurface([
      { id: 50, mesh_id: 1, name: 'n50', path: '/p/50', branch: 'main', env: 'windows', provider: 'anthropic', status: 'pending', created_at: '', use_worktree: true, position: 0, is_pinned: false },
    ]);
    await attachAgentNodeListeners(surface);

    capturedHandler!({ payload: { node_id: 50 } });

    // Two surface calls: refresh status + find the row for cache
    // invalidation. The `findAgentNode` happens unconditionally; the
    // invalidation itself is internal to the listener module.
    expect(surface.__calls.map(c => c.method)).toEqual([
      'fetchAgentNodes',
      'findAgentNode',
    ]);
    expect(surface.__calls[0].args).toEqual([]);
    expect(surface.__calls[1].args).toEqual([50]);
  });

  it('node-spawn-completed no-ops the cache invalidation for an unseen node', async () => {
    const mockListen = listen as ReturnType<typeof vi.fn>;
    let capturedHandler: ((event: { payload: unknown }) => void) | undefined;
    mockListen.mockImplementation((eventName: string, handler: (event: { payload: unknown }) => void) => {
      if (eventName === 'node-spawn-completed') {
        capturedHandler = handler;
      }
      return Promise.resolve(() => {});
    });

    // The store has no row for node 999 — `findAgentNode` returns
    // undefined and the listener skips cache invalidation.
    const surface = makeSurface([]);
    await attachAgentNodeListeners(surface);

    capturedHandler!({ payload: { node_id: 999 } });

    expect(surface.__calls.map(c => c.method)).toEqual([
      'fetchAgentNodes',
      'findAgentNode',
    ]);
  });




  it('node-created triggers refreshIfStale with the new id (issue #1751)', async () => {
    const mockListen = listen as ReturnType<typeof vi.fn>;
    let capturedHandler: ((event: { payload: unknown }) => void) | undefined;
    mockListen.mockImplementation((eventName: string, handler: (event: { payload: unknown }) => void) => {
      if (eventName === 'node-created') {
        capturedHandler = handler;
      }
      return Promise.resolve(() => {});
    });

    const surface = makeSurface();
    await attachAgentNodeListeners(surface);

    await capturedHandler!({ payload: { id: 99 } });

    // Scoped conditional refresh (issue #1751): the event carries the
    // new row's id, so the store can skip a redundant fan-out for an
    // already-known row instead of always refetching the full table.
    expect(surface.__calls).toEqual([
      { method: 'refreshIfStale', args: [[99]] },
    ]);
    expect(surface.fetchAgentNodes).not.toHaveBeenCalled();
  });

  it('node-deleted drops the retired node (Circuit CloseAgentNode cleanup)', async () => {
    const mockListen = listen as ReturnType<typeof vi.fn>;
    let capturedHandler: ((event: { payload: unknown }) => void) | undefined;
    mockListen.mockImplementation((eventName: string, handler: (event: { payload: unknown }) => void) => {
      if (eventName === 'node-deleted') {
        capturedHandler = handler;
      }
      return Promise.resolve(() => {});
    });

    const surface = makeSurface([
      { id: 77, mesh_id: 1, name: 'reviewer', path: '/p/77', branch: 'main', env: 'windows', provider: 'anthropic', status: 'running', created_at: '', use_worktree: true, position: 0, is_pinned: false },
    ]);
    await attachAgentNodeListeners(surface);

    capturedHandler!({ payload: { node_id: 77 } });

    // The node is dropped from the store (which disposes its terminal); no
    // refetch is needed, so an intermediate review close costs no round-trip.
    expect(surface.__calls).toEqual([
      { method: 'removeAgentNode', args: [77] },
    ]);
  });


  it.each(['idle', 'spawning', 'error', 'running', 'archived'] as const)(
    'node-spawn-failed respects the current %s state', async (status) => {
    const mockListen = listen as ReturnType<typeof vi.fn>;
    let capturedHandler: ((event: { payload: unknown }) => void) | undefined;
    mockListen.mockImplementation((eventName: string, handler: (event: { payload: unknown }) => void) => {
      if (eventName === 'node-spawn-failed') {
        capturedHandler = handler;
      }
      return Promise.resolve(() => {});
    });

    const surface = makeSurface([{ id: 33, status } as AgentNode]);
    await attachAgentNodeListeners(surface);

    capturedHandler!({ payload: { node_id: 33, error: 'spawn failed', node_failed: true } });

    expect(surface.__calls).toEqual([
      { method: 'findAgentNode', args: [33] },
      ...(['idle', 'spawning', 'error'].includes(status)
        ? [{ method: 'patchAgentNode', args: [33, { status: 'error' }] }] : []),
    ]);
  });

  it('node-spawn-failed shows the reason the spawn failed', async () => {
    const mockListen = listen as ReturnType<typeof vi.fn>;
    let capturedHandler: ((event: { payload: unknown }) => void) | undefined;
    mockListen.mockImplementation((eventName: string, handler: (event: { payload: unknown }) => void) => {
      if (eventName === 'node-spawn-failed') {
        capturedHandler = handler;
      }
      return Promise.resolve(() => {});
    });

    const surface = makeSurface([{ id: 5814, status: 'spawning' } as AgentNode]);
    await attachAgentNodeListeners(surface);

    capturedHandler!({
      payload: {
        node_id: 5814,
        error: 'F:\\src\\pixelpath is marked as a bare repository (core.bare=true in its Git config)',
        node_failed: true,
      },
    });

    // The red badge says the spawn failed; only the reason says why. The
    // reason exists in the event payload and the backend log, so the toast
    // is the only place the user can read it.
    expect(vi.mocked(addToast)).toHaveBeenCalledWith(
      'Spawn',
      'Node 5814: F:\\src\\pixelpath is marked as a bare repository (core.bare=true in its Git config)',
      'error',
    );
  });

  it('node-spawn-failed does not re-toast a reason already on the stack', async () => {
    // A missing harness produces `provider-error` (the reason, labelled with
    // the harness) *and* `node-spawn-failed` (the state change, same reason).
    // Two labels mean two toasts for one failure, and the stack holds three.
    const mockListen = listen as ReturnType<typeof vi.fn>;
    let capturedHandler: ((event: { payload: unknown }) => void) | undefined;
    mockListen.mockImplementation((eventName: string, handler: (event: { payload: unknown }) => void) => {
      if (eventName === 'node-spawn-failed') {
        capturedHandler = handler;
      }
      return Promise.resolve(() => {});
    });

    toastStackMock.push({ message: PROVIDER_ERROR_MESSAGE });

    const surface = makeSurface([{ id: 5814, status: 'spawning' } as AgentNode]);
    await attachAgentNodeListeners(surface);

    capturedHandler!({
      payload: { node_id: 5814, error: PROVIDER_ERROR_MESSAGE, node_failed: true },
    });

    expect(vi.mocked(addToast)).not.toHaveBeenCalled();
  });

  it('node-spawn-failed stays quiet for a deferred attempt', async () => {
    // The orchestrator left a `Suspended` node alone on purpose so the
    // user's Resume / Regenerate affordances stay reachable. The node is not
    // broken, so an error toast — or a red badge — would report a failure
    // that did not happen.
    const mockListen = listen as ReturnType<typeof vi.fn>;
    let capturedHandler: ((event: { payload: unknown }) => void) | undefined;
    mockListen.mockImplementation((eventName: string, handler: (event: { payload: unknown }) => void) => {
      if (eventName === 'node-spawn-failed') {
        capturedHandler = handler;
      }
      return Promise.resolve(() => {});
    });

    const surface = makeSurface([{ id: 5814, status: 'suspended' } as AgentNode]);
    await attachAgentNodeListeners(surface);

    capturedHandler!({
      payload: { node_id: 5814, error: 'spawn skipped before process launch', node_failed: false },
    });

    expect(vi.mocked(addToast)).not.toHaveBeenCalled();
    expect(surface.__calls).toEqual([]);
  });
});
