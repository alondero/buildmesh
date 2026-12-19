import { useAgentNodeStore } from '../stores/agentNodeStore';
import { useNodeActivityStore } from '../stores/nodeActivityStore';
import { useUIStore } from '../stores/uiStore';
import { jumpToNextAwaitingNode } from './awaitingInputShortcuts';
import { isTextInputFocused } from './focusGuard';
import {
  buildFocusGridSearchBinding,
  cycleGridMode,
  toggleGridMaximize,
  triggerNewAgentShortcut,
} from './gridShortcuts';
import { traversalTargetId } from './gridTraversal';
import { createKeyRepeatThrottle } from './keyRepeatThrottle';
import { focusNode } from './navigation';
import { activityRootId, groupActivityNodes, indexAgentNodes } from './nodeActivities';
import { createShortcutGuard } from './shortcutGuard';
import { readScope } from '../hooks/useScope';
import type { ShortcutEntry } from './shortcutCatalog';

export interface ShortcutActionSpec {
  /** Stable action id — the join key with `SHORTCUT_CATALOG`. */
  readonly action: string;
  readonly accelerator: ((mac: boolean) => string) | null;
  readonly guards?: {
    /**
     * Predicate returning true when the press must be dropped because a text
     * input holds focus. `isTextInputFocused` carves out the xterm helper
     * textarea, so a terminal prompt does NOT block the action.
     */
    readonly focus?: () => boolean;
    readonly rate?: RateLimitSpec;
  };
  readonly run: () => void | Promise<void>;
  /** Cheatsheet metadata; the catalog's window-global entries come from here. */
  readonly catalog: Omit<ShortcutEntry, 'action'>;
}

/**
 * Rate limiter for one action.
 *
 * `cooldown` blocks every press inside the window (right for one-shot
 * toggles like Alt+G); `throttle` lets the first press through and rate-limits
 * the rest (right for grid traversal, where holding the arrow key SHOULD
 * repeat — just slower). They are different primitives on purpose: wrapping
 * the arrows in a cooldown would silently turn traversal into a one-shot
 * move.
 *
 * `key` is the limiter's identity and defaults to the action id. Actions that
 * must share one limiter — the four arrow directions — name the same key, so
 * holding Left does not starve Right.
 */
export interface RateLimitSpec {
  readonly kind: 'cooldown' | 'throttle';
  readonly ms: number;
  readonly key?: string;
}

/** What a dispatched action actually did. */
export type ShortcutDispatch =
  /** The handler ran. */
  | 'handled'
  /** A text input held focus, so the press was dropped before the limiter. */
  | 'blocked-focus'
  | 'blocked-repeat'
  /** The cooldown had not elapsed; the press was dropped. */
  | 'blocked-cooldown'
  /** The throttle had not elapsed; the press was dropped. */
  | 'blocked-throttle'
  /** No table entry claims this action id (terminal/modal/context gestures). */
  | 'unknown-action';

type RateGate = (run: () => void | Promise<void>) => boolean;

/**
 * Run a handler, swallowing a rejection. `createShortcutGuard` already catches
 * what it awaits, but an async row dispatched without a limiter (or through
 * the throttle) would otherwise surface as an unhandled rejection.
 */
function invoke(run: () => void | Promise<void>): void {
  const result = run();
  if (result) void result.catch(() => {});
}

// 300ms cooldown for the one-shot toggles (issue #668's Alt+G budget, shared by
// the other toggles): long enough that holding the key doesn't fire a burst,
// short enough that a deliberate second press feels responsive.
const COOLDOWN_MS = 300;
// Leading-edge throttle for arrow traversal: 200ms = ~5 moves/sec on a held
// key. Snappier than the cooldowns because navigation benefits from
// responsiveness, while still comfortably catching the OS autorepeat flood
// (~30 Hz Windows, ~15 Hz macOS).
const ARROW_THROTTLE_MS = 200;

// Limiter instances, keyed by `${kind}:${key}`. Module scope on purpose: a
// guard created inside the App render body would reset on every remount, which
// is exactly the "burst on hold" bug the limiters exist to prevent.
const rateGates = new Map<string, RateGate>();

function rateGateFor(action: string, rate: RateLimitSpec): RateGate {
  const key = `${rate.kind}:${rate.key ?? action}`;
  const existing = rateGates.get(key);
  if (existing) return existing;
  let gate: RateGate;
  if (rate.kind === 'cooldown') {
    const guard = createShortcutGuard(rate.ms);
    gate = run => {
      // `createShortcutGuard` reports only "ran / didn't run", so recover the
      // outcome from the fact that `action()` is invoked synchronously inside
      // the guard: `admitted` is already true when `run` returns.
      let admitted = false;
      guard(async () => {
        admitted = true;
        await run();
      });
      return admitted;
    };
  } else {
    const throttle = createKeyRepeatThrottle(rate.ms);
    gate = run => {
      if (!throttle()) return false;
      invoke(run);
      return true;
    };
  }
  rateGates.set(key, gate);
  return gate;
}

/**
 * Move focus one cell across the on-screen grid (Ctrl/Cmd+Alt+Arrow).
 *
 * Arrow traversal works in two phases: in Single view mode the first arrow
 * press exits the solo view back onto the node the user was viewing
 * (`activeNodeId` already points at it); on the next press (and beyond) we
 * walk the on-screen grid of the active View Mode from that node. Edge
 * semantics are defined in `arrowTargetIndex` (src/lib/gridTraversal.ts):
 * Left/Right wrap within the row, Up/Down are no-ops at the grid's vertical
 * edges.
 *
 * Note: this differs from the Escape-to-exit-Single path in AgentNodeView.tsx
 * (which leaves activeNodeId alone). Esc is a passive exit; Ctrl+Arrow is an
 * exit-and-move, so it makes sense to refocus the node the user was on.
 */
function traverseGrid(direction: ArrowDirection): void {
  // Phase 1: in Single view mode (which subsumes the old maximize wayfinder
  // #982), the first arrow press restores the grid AND keeps focus on the
  // soloed node. Single renders the active node, so exiting the mode is all
  // that's needed — activeNodeId already points at the node being viewed.
  const ui = useUIStore.getState();
  if (ui.viewMode === 'single') {
    ui.exitSingleMode();
    return;
  }

  // Phase 2: walk the grid the active View Mode actually renders. Ticket
  // #987 — `readScope` returns exactly the on-screen node set (Mesh for the
  // selected mesh, Pinned cross-mesh, or All narrowed by the Grid
  // Controls — #1609) in the store's canonical (mesh_id, position) order, so
  // traversal matches AgentNodeView cell-for-cell. This replaces the old
  // `mesh_id === activeNode.mesh_id` filter, which stranded Ctrl+Alt+Arrow
  // on the active node's mesh in Pinned/All. The scope comes from the same
  // assembly the grid renders, and with the Mesh fallback chain gone, a Mesh
  // Grid with no selection walks an empty set (there is nothing on screen to
  // walk). Focusing within the current grid preserves its mesh scope.
  const activeNode = useAgentNodeStore.getState().getActiveNode();
  if (!activeNode) return;
  // Issue #1384 — `getAgentNodes()` is the store's derived getter; it allocates
  // a fresh ordered array from `nodesById` + `nodeIds` on each call. Cheaper
  // than reading the old (now-removed) `agentNodes` field, and matches the
  // imperative-reader pattern used by `awaitingInputShortcuts` /
  // `meshStore.deleteMesh`.
  const agentNodes = useAgentNodeStore.getState().getAgentNodes();
  const ownerships = useAgentNodeStore.getState().circuitOwnerships;
  const nodeIndex = indexAgentNodes(agentNodes);
  const groups = useNodeActivityStore.getState().groups;
  const scope = readScope();
  const visibleNodes = groupActivityNodes(scope.visibleNodes, nodeIndex, ownerships, groups);
  const targetId = traversalTargetId(visibleNodes, activityRootId(activeNode.id, nodeIndex, ownerships, groups), direction);
  if (targetId !== null) {
    focusNode(targetId);
  }
}

/**
 * Every window-global shortcut in the app, in cheatsheet display order.
 *
 * Array order IS the `app` / `grid` section order of the cheatsheet, because
 * `shortcutCatalog.ts` builds its window-global entries from this list; the
 * context-bound rows (terminal, modal, grid-search Esc) live there.
 */
export const SHORTCUT_ACTIONS: readonly ShortcutActionSpec[] = [
  {
    action: 'new-agent',
    accelerator: () => 'CommandOrControl+T',
    guards: { rate: { kind: 'cooldown', ms: COOLDOWN_MS } },
    // Async on purpose: the spawn resolves the mesh's default provider over
    // IPC. The cooldown guard awaits it, so a rejection lands in the guard's
    // catch rather than becoming an unhandled rejection.
    run: triggerNewAgentShortcut,
    catalog: {
      group: 'app',
      description: 'New agent node',
      winKey: 'Ctrl+T',
      macKey: '⌘+T',
      splash: true,
    },
  },
  {
    action: 'open-cheatsheet',
    accelerator: null,
    guards: {
      focus: isTextInputFocused,
      rate: { kind: 'cooldown', ms: COOLDOWN_MS },
    },
    run: () => { useUIStore.getState().toggleCheatsheet(); },
    catalog: {
      group: 'app',
      description: 'Show this cheatsheet',
      winKey: '?',
      macKey: '?',
      splash: true,
    },
  },
  {
    action: 'jump-to-next-awaiting',
    accelerator: () => 'CommandOrControl+Period',
    run: () => { jumpToNextAwaitingNode(); },
    catalog: {
      group: 'app',
      description: 'Jump to next node awaiting input',
      winKey: 'Ctrl+.',
      macKey: '⌘+.',
      splash: true,
    },
  },
  {
    action: 'toggle-relay',
    accelerator: () => 'CommandOrControl+Alt+R',
    guards: { rate: { kind: 'cooldown', ms: COOLDOWN_MS } },
    run: () => {
      const ui = useUIStore.getState();
      ui.setShellMode(ui.shellMode === 'relay' ? 'workspace' : 'relay');
    },
    catalog: {
      group: 'app',
      description: 'Switch between Relay and Workspace (Back to Relay)',
      winKey: 'Ctrl+Alt+R',
      macKey: '⌘+⌥+R',
    },
  },
  {
    action: 'open-omnibar',
    accelerator: mac => (mac ? 'CommandOrControl+K' : 'CommandOrControl+Shift+K'),
    run: () => { useUIStore.getState().toggleOmnibar('files'); },
    catalog: {
      group: 'app',
      description: 'Open the universal command bar',
      winKey: 'Ctrl+Shift+K',
      macKey: '⌘+K',
      splash: true,
    },
  },
  {
    // Same chord family as `open-omnibar`, in command mode (editors' "quick
    // open file / run command" convention). Not flagged `splash`: the splash
    // is the pre-spawn empty-state hint, where "command" mode has nothing to
    // run yet — same discipline as `cycle-grid-modes`.
    action: 'open-omnibar-commands',
    accelerator: mac => (mac ? 'CommandOrControl+P' : 'CommandOrControl+Shift+P'),
    run: () => { useUIStore.getState().toggleOmnibar('commands'); },
    catalog: {
      group: 'app',
      description: 'Open the universal command bar (commands)',
      winKey: 'Ctrl+Shift+P',
      macKey: '⌘+P',
    },
  },
  {
    action: 'toggle-maximize-grid',
    accelerator: mac => (mac ? 'CommandOrControl+G' : 'Alt+G'),
    guards: {
      focus: isTextInputFocused,
      rate: { kind: 'cooldown', ms: COOLDOWN_MS },
    },
    run: () => { toggleGridMaximize(); },
    catalog: {
      group: 'grid',
      description: 'Toggle grid / single view',
      winKey: 'Alt+G',
      macKey: '⌘+G',
      splash: true,
    },
  },
  {
    // Ticket #987 — Ctrl+Alt+G / Cmd+Alt+G rotates the grid View Modes; the
    // rotation itself is the pure `cycleGridMode` mutator. Platform-uniform
    // `CommandOrControl+Alt+G`: it can't collide with the Single solo toggle
    // (`Alt+G` on Win/Linux, `Cmd+G` on macOS) because it carries the extra
    // Alt/⌥ modifier. Same guard discipline as Alt+G: focus guard so the
    // canvas doesn't rotate behind an inline rename, cooldown so a held key
    // can't burst-cycle through Mesh → Pinned → All faster than the user can
    // read the switcher.
    action: 'cycle-grid-modes',
    accelerator: () => 'CommandOrControl+Alt+G',
    guards: {
      focus: isTextInputFocused,
      rate: { kind: 'cooldown', ms: COOLDOWN_MS },
    },
    run: () => { cycleGridMode(); },
    catalog: {
      group: 'grid',
      description: 'Cycle grid modes (Mesh → Pinned → All)',
      winKey: 'Ctrl+Alt+G',
      macKey: '⌘+⌥+G',
    },
  },
  {
    action: 'arrow-left',
    accelerator: () => 'CommandOrControl+Alt+ArrowLeft',
    guards: arrowGuards(),
    run: () => traverseGrid('left'),
    catalog: {
      group: 'grid',
      description: 'Move focus left (wrap within row)',
      winKey: 'Ctrl+Alt+←',
      macKey: '⌘+⌥+←',
      splash: true,
    },
  },
  {
    action: 'arrow-right',
    accelerator: () => 'CommandOrControl+Alt+ArrowRight',
    guards: arrowGuards(),
    run: () => traverseGrid('right'),
    catalog: {
      group: 'grid',
      description: 'Move focus right (wrap within row)',
      winKey: 'Ctrl+Alt+→',
      macKey: '⌘+⌥+→',
      splash: true,
    },
  },
  {
    action: 'arrow-up',
    accelerator: () => 'CommandOrControl+Alt+ArrowUp',
    guards: arrowGuards(),
    run: () => traverseGrid('up'),
    catalog: {
      group: 'grid',
      description: 'Move focus up (no-op at top edge)',
      winKey: 'Ctrl+Alt+↑',
      macKey: '⌘+⌥+↑',
      splash: true,
    },
  },
  {
    action: 'arrow-down',
    accelerator: () => 'CommandOrControl+Alt+ArrowDown',
    guards: arrowGuards(),
    run: () => traverseGrid('down'),
    catalog: {
      group: 'grid',
      description: 'Move focus down (no-op at bottom edge)',
      winKey: 'Ctrl+Alt+↓',
      macKey: '⌘+⌥+↓',
      splash: true,
    },
  },
  {
    // Focus search within the current scope; Single first returns to its grid.
    // The request counter lets GridControls focus after it mounts.
    //
    // Ordering is guaranteed by React, not by defensive no-ops: leaving Single
    // and bumping the counter happen in one synchronous run, so React
    // re-renders ONCE (18 batching) with both values — the grid search's
    // input ref is already attached (the control HIDES in Single rather than
    // unmounting, #2683), and GridControls' `useLayoutEffect` runs after the
    // DOM mutation but before paint, reading the already-bumped counter. No
    // press can be dropped, and there is no "input not mounted yet" state to
    // defend against.
    action: 'focus-grid-search',
    // `buildFocusGridSearchBinding` returns a whole binding object because it
    // predates the table (issue #998); the table only needs the accelerator.
    accelerator: mac => buildFocusGridSearchBinding(mac).key,
    run: () => { useUIStore.getState().focusScopedSearch(); },
    catalog: {
      group: 'grid',
      description: 'Focus grid search',
      winKey: 'Ctrl+F',
      macKey: '⌘+⌥+F',
    },
  },
];

type ArrowDirection = 'left' | 'right' | 'up' | 'down';

export type ShortcutBinding = {
  key: string;
  action: string;
};

/**
 * The guard set shared by all four arrow rows: a defensive focus guard and the
 * shared leading-edge throttle. The focus guard matches the Alt+G row — the
 * binding is Ctrl/Cmd+Alt+Arrow, which has no readline collision, but if the
 * user is focused on a real text input (an inline rename, a future search box)
 * we'd rather not move the grid behind their typing. The
 * xterm-helper-textarea carve-out in `isTextInputFocused()` makes it a no-op
 * when an agent terminal has focus — exactly what we want.
 *
 * A THROTTLE (not a cooldown) is the right limiter here: the user DOES want a
 * held arrow to repeat, just slower. The throttle sits BELOW the focus guard
 * in `dispatchShortcut` — a held arrow inside a rename box must not consume
 * the budget, or the user's next real traversal press (after they tab out of
 * the input) would also be blocked.
 */
function arrowGuards(): NonNullable<ShortcutActionSpec['guards']> {
  return {
    focus: isTextInputFocused,
    rate: { kind: 'throttle', ms: ARROW_THROTTLE_MS, key: 'arrow' },
  };
}

const SPECS_BY_ACTION = new Map(SHORTCUT_ACTIONS.map(spec => [spec.action, spec]));

export function shortcutBindings(mac: boolean): ShortcutBinding[] {
  const bindings: ShortcutBinding[] = [];
  for (const spec of SHORTCUT_ACTIONS) {
    if (!spec.accelerator) continue;
    bindings.push({ key: spec.accelerator(mac), action: spec.action });
  }
  return bindings;
}

export function dispatchShortcut(action: string, press: { repeat?: boolean } = {}): ShortcutDispatch {
  const spec = SPECS_BY_ACTION.get(action);
  if (!spec) return 'unknown-action';
  if (spec.guards?.focus?.()) return 'blocked-focus';
  const rate = spec.guards?.rate;
  if (press.repeat && rate?.kind !== 'throttle') return 'blocked-repeat';
  if (!rate) {
    invoke(spec.run);
    return 'handled';
  }
  if (!rateGateFor(action, rate)(spec.run)) {
    return rate.kind === 'cooldown' ? 'blocked-cooldown' : 'blocked-throttle';
  }
  return 'handled';
}

/** The cheatsheet rows for the window-global actions, in catalog order. */
export function globalShortcutCatalogEntries(): ShortcutEntry[] {
  return SHORTCUT_ACTIONS.map(spec => ({ action: spec.action, ...spec.catalog }));
}

export function _resetShortcutRateGatesForTests(): void {
  rateGates.clear();
}