import { describe, it, expect, vi, beforeEach } from 'vitest';
import { toggleGridMaximize, cycleGridMode, buildFocusGridSearchBinding, triggerNewAgentShortcut } from '../../src/lib/gridShortcuts';
import { useUIStore } from '../../src/stores/uiStore';
import { useAgentNodeStore } from '../../src/stores/agentNodeStore';
import { useMeshStore } from '../../src/stores/meshStore';
import type { AgentNode } from '../../src/types/generated/AgentNode';
import type { Mesh } from '../../src/types/generated/Mesh';
import { seedAgentNodes } from './helpers/seedAgentNodes';

// Minimal valid AgentNode — we never invoke any backend; `getActiveNode` only
// scans the in-memory array. Mirrors the shape used by sibling shortcut tests
// (`tests/unit/grid-node-header.test.tsx`) so the layout stays familiar.
// `env` must be a valid `EnvType` (`'windows' | 'wsl'`); vitest transpiles
// tests with esbuild and doesn't strict-typecheck them, so a bogus value
// would slip past CI today — but the test stays correct if/when the
// vitest config adds typecheck.
const NODE: AgentNode = {
  id: 7,
  mesh_id: 1,
  name: 'agent-7',
  path: '/repo',
  branch: 'main',
  env: 'wsl',
  provider: 'claude',
  status: 'running',
  use_worktree: false,
  position: 0,
  created_at: '2026-06-27T00:00:00Z',
  scratchpad: '',
  sandbox: false,
  cli_session_id: null,
  worktree_name: null,
  source_issue: null,
  archived: false,
  is_pinned: false,
};

describe('toggleGridMaximize (#668 Alt+G / Cmd+G; View Modes wayfinder #982)', () => {
  beforeEach(() => {
    // Reset both stores to a known grid-mode baseline; tests opt-in to state.
    useUIStore.setState({ viewMode: 'mesh', lastNonSingleMode: 'mesh' });
    seedAgentNodes([]);
  });

  it('no-ops when there is no active node', () => {
    // Acceptance criterion #1: pressing Alt+G with no active node is a no-op,
    // not an error and not a phantom entry into Single.
    seedAgentNodes([NODE], null);
    toggleGridMaximize();
    expect(useUIStore.getState().viewMode).toBe('mesh');
  });

  it('no-ops when there are no nodes at all', () => {
    toggleGridMaximize();
    expect(useUIStore.getState().viewMode).toBe('mesh');
  });

  it('enters Single on the active node from a grid mode', () => {
    // Acceptance criterion #2: grid mode + active node → Single solo view.
    // Single renders the active node, so the mode switch alone solos it —
    // there is no per-node id to assert anymore.
    seedAgentNodes([NODE], NODE.id);
    toggleGridMaximize();
    expect(useUIStore.getState().viewMode).toBe('single');
  });

  it('restores the grid mode Single was entered from', () => {
    // Acceptance criterion #3: second press exits Single, regardless of
    // which node is active at the time — the restore path is keyed on the
    // mode, not the active node, so the user always gets out of whatever
    // solo view they're in.
    useUIStore.setState({ viewMode: 'single', lastNonSingleMode: 'pinned' });
    // Note: we deliberately leave `activeNodeId` pointing at a different
    // node to prove the restore doesn't depend on the active node matching.
    seedAgentNodes([NODE, { ...NODE, id: 9, name: 'agent-9', position: 1 }], 9);
    toggleGridMaximize();
    expect(useUIStore.getState().viewMode).toBe('pinned');
  });

  it('toggles back and forth: mesh → single → mesh → single', () => {
    // Sequence covers all three acceptance criteria in one call chain.
    seedAgentNodes([NODE], NODE.id);

    toggleGridMaximize();
    expect(useUIStore.getState().viewMode).toBe('single');

    toggleGridMaximize();
    expect(useUIStore.getState().viewMode).toBe('mesh');

    toggleGridMaximize();
    expect(useUIStore.getState().viewMode).toBe('single');
  });

  it('leaves the active node alone when restoring (passive Esc-style exit)', () => {
    // The Ctrl+Arrow "exit-and-move" path in App.tsx is the navigation
    // gesture. Alt+G is the *toggle* — it must not mutate `activeNodeId`,
    // because the user is in solo-view of the node they're already on.
    seedAgentNodes([NODE], NODE.id);
    toggleGridMaximize();
    toggleGridMaximize();
    expect(useAgentNodeStore.getState().activeNodeId).toBe(NODE.id);
  });
});

describe('cycleGridMode (#987 Ctrl+Alt+G / Cmd+Alt+G view-mode cycle)', () => {
  beforeEach(() => {
    // The cycle is a pure store rotation — it never reads the node arrays, so
    // agentNodes stays empty. Only the UI store's mode state matters.
    useUIStore.setState({ viewMode: 'mesh', lastNonSingleMode: 'mesh', openScopePickerRequest: 0 });
    // Reset the mesh store too — cycleGridMode's All step must clear
    // selectedMeshId (issue #1002), so the tests need a known starting
    // selection rather than whatever the previous test left behind.
    useMeshStore.setState({ selectedMeshId: null });
    seedAgentNodes([]);
  });

  it('advances Mesh → Pinned → All → Mesh in switcher order', () => {
    cycleGridMode();
    expect(useUIStore.getState().viewMode).toBe('pinned');
    cycleGridMode();
    expect(useUIStore.getState().viewMode).toBe('all');
    cycleGridMode();
    expect(useUIStore.getState().viewMode).toBe('mesh');
  });

  // #2081 review — the cycle used to call `setViewMode` directly, so landing
  // on 'mesh' with nothing selected sat silently on the "no Mesh selected"
  // empty state while the Mesh Grid segment and the `view-mesh` command both
  // asked for a Mesh. This inverts the pre-fix behaviour rather than dropping
  // the case: the cycle now routes through the same `enterMeshGrid` helper,
  // so the request fires here too.
  it('asks for a Mesh when the cycle lands on Mesh Grid with nothing selected', () => {
    // Cycle the full rotation back round onto 'mesh'; `beforeEach` left
    // selectedMeshId null and the 'all' step keeps it null.
    cycleGridMode(); // mesh → pinned
    cycleGridMode(); // pinned → all
    expect(useUIStore.getState().openScopePickerRequest).toBe(0);
    cycleGridMode();

    expect(useUIStore.getState().viewMode).toBe('mesh');
    // The mode still flips — the ask never suppresses the path it describes.
    expect(useUIStore.getState().openScopePickerRequest).toBe(1);
    expect(useMeshStore.getState().selectedMeshId).toBeNull();
  });

  it('does not ask when the cycle lands on a Mesh Grid that already has a Mesh', () => {
    // The common case: a selection exists, so Mesh Grid is not a dead end
    // and there is nothing to ask about. Same as the segment.
    useMeshStore.setState({ selectedMeshId: 3 });
    useUIStore.setState({ viewMode: 'all', lastNonSingleMode: 'all' });

    cycleGridMode(); // all → mesh

    expect(useUIStore.getState().viewMode).toBe('mesh');
    expect(useUIStore.getState().openScopePickerRequest).toBe(0);
    expect(useMeshStore.getState().selectedMeshId).toBe(3);
  });

  it('clears selectedMeshId when cycling into All Nodes (issue #1002)', () => {
    // The All Nodes invariant — `viewMode === 'all' ⟹ selectedMeshId
    // === null` — is enforced inside `setViewMode` itself, so the cycle
    // picking `all` as its next mode flips both sides of the invariant
    // in one transition. The bug this pins is the v1 form of
    // cycleGridMode, which called `setViewMode('all')` and left
    // selectedMeshId dirty.
    useMeshStore.setState({ selectedMeshId: 3 });
    useUIStore.setState({ viewMode: 'pinned' });
    cycleGridMode(); // pinned → all
    expect(useUIStore.getState().viewMode).toBe('all');
    expect(useMeshStore.getState().selectedMeshId).toBeNull();
  });

  it('re-enters the cycle at lastNonSingleMode when currently in Single', () => {
    // From a solo view, the first Ctrl+Alt+G lands you back where you were
    // (the mode Single was entered from), not skipping past it — so it does
    // not double up with the *next* mode on the very first press.
    useUIStore.setState({ viewMode: 'single', lastNonSingleMode: 'pinned' });
    cycleGridMode();
    expect(useUIStore.getState().viewMode).toBe('pinned');
    // The subsequent press advances from there.
    cycleGridMode();
    expect(useUIStore.getState().viewMode).toBe('all');
  });

  it('records each grid mode it lands on as the Single restore target', () => {
    // Every non-single mode set updates lastNonSingleMode (uiStore.setViewMode),
    // so a later Alt+G solo/exit returns to wherever the cycle left the user.
    cycleGridMode(); // mesh → pinned
    expect(useUIStore.getState().lastNonSingleMode).toBe('pinned');
    cycleGridMode(); // pinned → all
    expect(useUIStore.getState().lastNonSingleMode).toBe('all');
    cycleGridMode();
    expect(useUIStore.getState().lastNonSingleMode).toBe('mesh');
  });

  it('never lands on Single — the solo toggle owns that gesture (Alt+G)', () => {
    for (let i = 0; i < 6; i++) {
      cycleGridMode();
      expect(useUIStore.getState().viewMode).not.toBe('single');
    }
  });
});

describe('buildFocusGridSearchBinding (issue #998 Ctrl+F / ⌘+⌥+F)', () => {
  // The binding is the one piece of cross-platform state in this PR that
  // is *not* a pure store mutator: it's a literal Tauri global-shortcut
  // shape that App.tsx hands to `useGlobalShortcuts`. We test it as a
  // runtime contract (input isMac → output binding) rather than regexing
  // App.tsx source, so a refactor that inlines the ternary, extracts a
  // config map, or rewrites the binding shape in any other way that
  // preserves behaviour will keep the tests green.
  //
  // The macOS branch is the only one with a non-trivial safety contract
  // (the `Alt+` carve-out avoids re-colliding with `term-find`'s bare
  // `⌘+F`), so that's the assertion the regression guard exists to make.
  // The Win/Linux branch is asserted too, so a future refactor that
  // accidentally drops the chord entirely (or inverts the platform
  // branches) is caught.

  it('binds bare Ctrl+F on Windows / Linux (no readline collision)', () => {
    const binding = buildFocusGridSearchBinding(false);
    expect(binding.action).toBe('focus-grid-search');
    expect(binding.key).toBe('CommandOrControl+F');
  });

  it('binds Cmd+Alt+F on macOS — the term-find collision carve-out', () => {
    // The carve-out: bare ⌘+F is claimed by xterm's terminal find action
    // (matched by Terminal.tsx's `attachCustomKeyEventHandler` to the
    // `'find'` KeyAction). A Tauri global-shortcut registration at the
    // OS level would beat the focus-level handler, so every ⌘+F in an
    // agent terminal would jump to the grid search instead of opening
    // the terminal's find bar. The two-modifier ⌘+⌥+F follows the
    // readline-free two-modifier principle shared by the
    // `Ctrl/Cmd+Alt+Arrow*` grid-traversal bindings — no readline,
    // terminal, or other app shortcut uses two meta+alt modifiers
    // together, so the chord stays free.
    const binding = buildFocusGridSearchBinding(true);
    expect(binding.action).toBe('focus-grid-search');
    expect(binding.key).toBe('CommandOrControl+Alt+F');
    // Pin the *exact* form of the carve-out so a future edit that
    // changes `Alt+` to `Shift+` (which IS a readline gesture — it
    // captures Ctrl+Shift+F in many shells) or to `Meta+` (which would
    // require a different `CommandOrControl+Meta+...` form Tauri may
    // not accept) is caught here rather than at runtime in a focused
    // agent terminal.
    expect(binding.key).not.toMatch(/\+Shift\+/);
  });

  it('tags the action as a string literal type so App.tsx dispatch narrows correctly', () => {
    // App.tsx's `if (action === 'focus-grid-search')` relies on the
    // action being a string-literal type, not a generic `string`. If
    // the helper widened the action to `string`, TypeScript would
    // raise `This comparison appears unintentional` (ts(2820)) in the
    // dispatch handler. A regression that widens the type would break
    // the compile, not the runtime — but it's still worth pinning
    // here so the next maintainer doesn't "fix" the `as const` away.
    const binding = buildFocusGridSearchBinding(false);
    // The exact literal is what we care about; assignability to a
    // narrower literal type proves the type-tag survived.
    const narrowed: 'focus-grid-search' = binding.action;
    expect(narrowed).toBe('focus-grid-search');
  });
});

// Minimal Mesh shape — the handler only reads `id`, `name`, and `path`,
// but `useMeshStore.setState({ meshesById: ... })` keeps the type narrow.
// Mirrors the mesh fixture used by `tests/unit/command-omnibar.test.tsx`.
// `default_provider: null` so the per-mesh arm of `resolve_default_provider`
// is empty; only the store-side fallback matters for this test.
const MESH: Mesh = {
  id: 1,
  name: 'buildmesh',
  path: '/repo',
  layout: 'grid',
  position: 0,
  created_at: '2026-01-01T00:00:00Z',
  build_command: null,
  run_command: null,
  model: null,
  effort: null,
  use_worktree: true,
  worktree_mode: null,
  default_provider: null,
  base_ref: 'main',
  scratchpad: '',
  sandbox: false,
  pre_spawn_pool_size: 1,
  color: null,

  root_build_command: null,
  root_run_command: null,

};

describe('triggerNewAgentShortcut (#1253 Ctrl+T / ⌘+T new-agent)', () => {
  // Issue #1253 — Ctrl+T without an active node previously fell back to the
  // literal `'anthropic'` (legacy provider id, pre-#538) while the rest of
  // the codebase routes through `getDefaultProvider` → `'claude'` (post-#538
  // unified harness id). The fix collapses both paths so the spawn sees the
  // same provider resolution chain the sidebar `+` button does.
  //
  // The acceptance behaviour (issue #1253 Validation) is "the provider
  // passed to `selectProviderForMesh` from the Ctrl+T path equals
  // `getDefaultProvider`'s result". The two tests below pin:
  //   1. no active node        → defers to `getDefaultProvider(mesh.id)`
  //                                and never emits the legacy `'anthropic'`
  //                                literal on this arm
  //   2. active node present   → inherits the active node's provider
  //                                (pre-#1253 behaviour preserved so
  //                                switching nodes doesn't randomly switch
  //                                the spawn provider)
  beforeEach(() => {
    // Reset both stores to a known baseline. `meshesById` carries MESH so
    // the resolution chain has a real row to look up; `selectedMeshId` is
    // MESH.id so the "no active node" arm still has a mesh to land on.
    useUIStore.setState({ viewMode: 'mesh', lastNonSingleMode: 'mesh' });
    seedAgentNodes([]);
    useMeshStore.setState({
      meshesById: new Map([[MESH.id, MESH]]),
      selectedMeshId: MESH.id,
    });
  });

  it('defers to getDefaultProvider when no active node is set', async () => {
    // Issue #1253 Validation — "the provider passed to
    // `selectProviderForMesh` from the Ctrl+T path equals
    // `getDefaultProvider`'s result". `getDefaultProvider` is the
    // mesh-store wrapper around the IPC call; it mirrors
    // `resolve_default_provider`'s post-#538 `'claude'` fallback. The
    // `not.toBe('anthropic')` assertion is the drift guard — the pre-#1253
    // handler had `activeNode?.provider ?? 'anthropic'` and a regression
    // that reintroduces that literal (or short-circuits the IPC and
    // forwards its own default) would fail this assertion even though
    // `mockResolvedValue('claude')` makes the spy return 'claude'.
    const getDefaultSpy = vi
      .spyOn(useMeshStore.getState(), 'getDefaultProvider')
      .mockResolvedValue('claude');
    const selectSpy = vi
      .spyOn(useAgentNodeStore.getState(), 'selectProviderForMesh')
      .mockResolvedValue({} as unknown as AgentNode);

    await triggerNewAgentShortcut();

    expect(getDefaultSpy).toHaveBeenCalledWith(MESH.id);
    expect(selectSpy).toHaveBeenCalledWith(
      MESH.id,
      MESH.name,
      MESH.path,
      'claude',
      undefined,
    );
    const [passedProvider] = selectSpy.mock.calls[0].slice(3, 4);
    expect(passedProvider).not.toBe('anthropic');
  });

  it('uses the selected mesh and its default provider from Chat', async () => {
    const otherMesh = { ...MESH, id: MESH.id + 1 };
    useMeshStore.setState({ meshesById: new Map([[MESH.id, MESH], [otherMesh.id, otherMesh]]) });
    useUIStore.setState({ viewMode: 'chat' });
    seedAgentNodes([{ ...NODE, mesh_id: otherMesh.id, provider: 'minimax' }], NODE.id);
    const getDefaultSpy = vi.spyOn(useMeshStore.getState(), 'getDefaultProvider').mockResolvedValue('claude');
    const selectSpy = vi.spyOn(useAgentNodeStore.getState(), 'selectProviderForMesh').mockResolvedValue({} as AgentNode);

    await triggerNewAgentShortcut();

    expect(getDefaultSpy).toHaveBeenCalledWith(MESH.id);
    expect(selectSpy).toHaveBeenCalledWith(MESH.id, MESH.name, MESH.path, 'claude', undefined);
  });

  it('reuses the active node provider when one is in scope', async () => {
    // Active node wins — Ctrl+T with a node already on screen spawns with
    // the SAME provider that node uses, not the mesh default. This
    // preserves the pre-#1253 behaviour (it used to be `?? 'anthropic'`,
    // now it's `?? getDefaultProvider(mesh.id)`, but the active-node arm
    // is unchanged in either case).
    seedAgentNodes(
      [{ ...NODE, id: 7, mesh_id: MESH.id, provider: 'minimax' }],
      7,
    );
    const getDefaultSpy = vi.spyOn(useMeshStore.getState(), 'getDefaultProvider');
    const selectSpy = vi
      .spyOn(useAgentNodeStore.getState(), 'selectProviderForMesh')
      .mockResolvedValue({} as unknown as AgentNode);

    await triggerNewAgentShortcut();

    // `getDefaultProvider` must NOT be consulted when an active node is
    // in scope — falling through to the mesh default would silently
    // switch the spawn provider on every Ctrl+T press inside an existing
    // Minimax session.
    expect(getDefaultSpy).not.toHaveBeenCalled();
    expect(selectSpy).toHaveBeenCalledWith(
      MESH.id,
      MESH.name,
      MESH.path,
      'minimax',
      undefined,
    );
  });
});
