import { useEffect, useRef, useState, useCallback, type WheelEvent as ReactWheelEvent } from 'react';
import { createPortal } from 'react-dom';
import '@xterm/xterm/css/xterm.css';
import { useAgentNodeStore } from '../../stores/agentNodeStore';
import { useNodeActivityStore } from '../../stores/nodeActivityStore';
import { useUIStore } from '../../stores/uiStore';
import { handoverTargets, type HandoverTargets } from '../../lib/nodeActivities';
import { getStatusConfig } from '../../lib/status';
import * as api from '../../lib/tauri';
import { terminalFontSize, setTerminalFontSize, TERMINAL_FONT_SIZE_DEFAULT, SEARCH_DECORATIONS, ignoreBracketedPasteForHarness, prefersNativeClipboardPasteForHarness } from './terminalConfig';
import { resolveZoomKeyAction } from './terminalKeyAction';
import { isMac, isWindows } from '../../lib/platform';
import { TerminalRegistry, type TerminalInstance } from './TerminalRegistry';
import { useAsyncEffect } from '../../hooks/useAsyncEffect';
import { shouldAdoptTerminalFocus, terminalRemainsCovered, type DeferredTerminalFocus } from './terminalFocus';
import { useClickOutside } from '../../hooks/useClickOutside';
import { useEscapeKey } from '../../hooks/useEscapeKey';
import { dropdownId } from '../../lib/dropdownId';
import { registerAttachedTerminalCounter } from '../../lib/diagnostics/rendererHealthCounters';
import type { AgentNode } from '../../types/generated/AgentNode';

export { type TerminalInstance } from './TerminalRegistry';
export const terminalManager = new TerminalRegistry({
  resolveHarness: nodeId => useAgentNodeStore.getState().nodesById[nodeId]?.provider ?? null,
});

// Issue #2833 — the renderer health line reports the number of attached
// xterm terminals as a page-size gauge. The registry owns the fact; the
// sampler reads it through this provider rather than importing the
// component module.
registerAttachedTerminalCounter('agent', () => terminalManager.attachedTerminalCount());

/**
 * Backward compatibility export
 */
export function disposeTerminal(nodeId: number) {
  terminalManager.dispose(nodeId);
}

// Expose terminal manager globally for E2E testing
declare global {
  interface Window {
    __terminalManager?: typeof terminalManager;
  }
}
window.__terminalManager = terminalManager;

// Module-level guard so the window keydown listener is installed
// exactly once across the lifetime of the app — see `installTerminalZoomListener`
// below. Tests that swap `window.setTimeout` etc. still see this fire
// once at first mount.
let terminalZoomListenerInstalled = false;

/**
 * Idempotently installs the window-level Ctrl/Cmd+0/+/- zoom listener
 * (issue #1264). Mirrors the `installListener()` pattern in
 * `src/lib/pathInvalidatedCache.ts:337` — the first `AgentTerminal` to
 * mount registers the listener, every subsequent mount early-returns
 * because the global is already `true`. We never uninstall because:
 *
 *   1. The handler is a pure read of `terminalFontSize()` + a write
 *      to the same module variable; it's safe to leave armed even
 *      when no terminal pane is mounted (keystrokes are silently
 *      dropped because `setTerminalFontSize` is a setter on a module
 *      variable that nothing else reads).
 *   2. The `AgentTerminal` component is the only consumer and it
 *      mounts/unmounts frequently in grid reshuffles — installing
 *      per-mount would register N listeners for N panes and add
 *      N× window teardown cost.
 */
function installTerminalZoomListener(): void {
  if (terminalZoomListenerInstalled) return;
  terminalZoomListenerInstalled = true;
  const handler = (e: KeyboardEvent) => {
    // Cheap out for the overwhelming majority of keystrokes that don't carry
    // a modifier at all — keeps this window-level listener off the hot path
    // for plain text input.
    if (!e.ctrlKey && !e.metaKey) return;
    const action = resolveZoomKeyAction({
      key: e.key,
      ctrlKey: e.ctrlKey,
      shiftKey: e.shiftKey,
      metaKey: e.metaKey,
      isMac,
    });
    if (action === 'reset') {
      e.preventDefault();
      setTerminalFontSize(TERMINAL_FONT_SIZE_DEFAULT);
    } else if (action === 'in') {
      e.preventDefault();
      setTerminalFontSize(terminalFontSize() + 2);
    } else if (action === 'out') {
      e.preventDefault();
      setTerminalFontSize(terminalFontSize() - 2);
    }
  };
  window.addEventListener('keydown', handler);
}

/** Test-only: reset the singleton guard so each test can re-install
 * the listener fresh. Mirrors `resetPathInvalidatedCacheForTests` in
 * `pathInvalidatedCache.ts:371`. */
export function resetTerminalZoomListenerForTests(): void {
  terminalZoomListenerInstalled = false;
}

export function AgentTerminal({ nodeId, provider, focusOnAttach = true, focusRequest = 0, focusRequestTarget, terminalVisible = true }: { nodeId: number; provider?: string; focusOnAttach?: boolean; focusRequest?: number; focusRequestTarget?: Element | null; terminalVisible?: boolean }) {
  const focusOnAttachRef = useRef(focusOnAttach);
  focusOnAttachRef.current = focusOnAttach;
  const providerRef = useRef(provider);
  providerRef.current = provider;
  const terminalVisibleRef = useRef(terminalVisible);
  terminalVisibleRef.current = terminalVisible;

  const containerRef = useRef<HTMLDivElement>(null);
  // The element that held focus when a pointer selected this node before its
  // xterm existed. Cleared once that request is applied or dropped.
  const deferredFocus = useRef<DeferredTerminalFocus | null>(null);

  // Node activity tabs own the focus intent, while the terminal owns the
  // actual xterm focus. This effect handles a mounted terminal when a pointer
  // selects it. A terminal that is still loading remembers the focused
  // element and applies the request when attach resolves.
  useEffect(() => {
    if (focusRequest === 0) return;
    useNodeActivityStore.getState().consumeTerminalFocusRequest(nodeId);
    if (nodeId !== useAgentNodeStore.getState().activeNodeId || terminalRemainsCovered()) return;
    const inst = terminalManager.getInstance(nodeId);
    if (inst && inst.attachedContainer === containerRef.current) {
      deferredFocus.current = null;
      inst.term.focus();
    } else {
      deferredFocus.current = { target: focusRequestTarget === undefined ? document.activeElement : focusRequestTarget };
    }
  }, [focusRequest, focusRequestTarget, nodeId]);
  const instRef = useRef<TerminalInstance | null>(null);
  const scrollDisposableRef = useRef<{ dispose: () => void } | null>(null);
  const isDragging = useUIStore(state => state.dragTargetNodeId === nodeId);
  // The handover target list is read imperatively when the menu opens (see
  // `handleContextMenu`) rather than through a subscription — subscribing this
  // pane to `nodesById` would re-render every terminal on every unrelated node
  // fetch and defeat the per-node selector below (issue #1384).
  const [contextMenu, setContextMenu] = useState<{
    x: number;
    y: number;
    targets: HandoverTargets;
  } | null>(null);
  const [searchOpen, setSearchOpen] = useState(false);
  const [searchQuery, setSearchQuery] = useState('');
  const [atBottom, setAtBottom] = useState(true);
  const searchInputRef = useRef<HTMLInputElement>(null);
  const [handoverProviderLabel, setHandoverProviderLabel] = useState<string | null>(null);
  const spawnAgent = useAgentNodeStore(state => state.spawnAgent);
  // Subscribe to *this* node only via the normalized `nodesById` map (issue
  // #1384). The store reconciles on every fetch, preserving the same object
  // reference for unchanged rows — so this selector only triggers a re-render
  // when THIS specific node changes (status flip, rename, etc.). Other
  // nodes' attention events no longer cascade into this pane.
  const node = useAgentNodeStore(state => state.nodesById[nodeId]);

  useEffect(() => {
    terminalManager.setOutputForeground(nodeId, terminalVisible);
  }, [nodeId, terminalVisible]);

  // OS file drops (Explorer / Finder) are handled window-level in
  // useFileDropToTerminal — Tauri intercepts the native drop before the DOM, so
  // an element-level HTML5 onDrop never receives the files.

  const handleWheel = useCallback((e: ReactWheelEvent<HTMLDivElement>) => {
    // ⌘ on macOS, Ctrl elsewhere — same platform split as the keyboard zoom
    // handler above (issue #667).
    const mod = isMac ? e.metaKey : e.ctrlKey;
    if (mod) {
      e.preventDefault();
      const delta = e.deltaY < 0 ? 2 : -2;
      setTerminalFontSize(terminalFontSize() + delta);
    }
  }, []);

  const handleContextMenu = (e: React.MouseEvent) => {
    e.preventDefault();
    e.stopPropagation();
    // Snapshot the handover candidates at open time. A node spawned while the
    // menu is up is simply not offered — the menu is transient and any
    // interaction outside it dismisses it. See the state comment above for why
    // this is an imperative read instead of a store subscription.
    const { nodesById, circuitOwnerships } = useAgentNodeStore.getState();
    setContextMenu({
      x: e.clientX,
      y: e.clientY,
      targets: handoverTargets(nodeId, nodesById, circuitOwnerships, useNodeActivityStore.getState().groups),
    });
  };

  const handleCopy = () => {
    const inst = terminalManager.getInstance(nodeId);
    if (inst && inst.term.hasSelection()) {
      navigator.clipboard.writeText(inst.term.getSelection()).catch(console.error);
    }
    setContextMenu(null);
  };

  const handlePaste = () => {
    terminalManager.pasteClipboard(nodeId).catch(console.error);
    setContextMenu(null);
  };

  const handleSelectAll = () => {
    const inst = terminalManager.getInstance(nodeId);
    if (inst) inst.term.selectAll();
    setContextMenu(null);
  };

  const handleFind = () => {
    setContextMenu(null);
    setSearchOpen(true);
  };

  const handleClear = () => {
    const inst = terminalManager.getInstance(nodeId);
    if (inst) inst.term.clear();
    setContextMenu(null);
  };

  const handleHandover = async () => {
    const inst = terminalManager.getInstance(nodeId);
    if (!inst || !inst.term.hasSelection()) { setContextMenu(null); return; }
    const selection = inst.term.getSelection();
    if (!selection.trim()) { setContextMenu(null); return; }
    if (!node) { setContextMenu(null); return; }
    try {
      await useAgentNodeStore.getState().spawnHandoverAgent(
        node.mesh_id, selection, undefined,
      );
    } catch (e) {
      console.error('[AgentTerminal] handover failed:', e);
    }
    setContextMenu(null);
  };

  // Hand this terminal's selection to an *existing* node. The paste-and-submit
  // itself is backend work (bracketed paste + decoupled Enter, issue #874) —
  // the target's xterm may not even be mounted (its card can be showing another
  // activity tab), so there is no local terminal to `paste()` into.
  const handleHandoverTo = (targetNodeId: number) => {
    const inst = terminalManager.getInstance(nodeId);
    const selection = inst?.term.getSelection() ?? '';
    setContextMenu(null);
    if (!selection.trim()) return;
    void useAgentNodeStore.getState().handoverToNode(targetNodeId, selection);
  };

  // Dismiss context menu — issue #814 converged on the shared
  // `useClickOutside` hook (#492) for the outside-mousedown path.
  // `nodeId` scopes the selector (`[data-dropdown-for="<nodeId>"]`)
  // so two terminals with open context menus wouldn't interfere. The
  // Escape handler is separate — `useClickOutside` doesn't cover keys,
  // and `useEscapeKey` (issue #649) handles that now. Gated on
  // `contextMenu !== null` so the listener only arms while the menu
  // is visible; if a modal opens above the terminal, the modal owns
  // Escape via the LIFO stack.
  //
  // Issue #1264 — prefix with the surface tag so a terminal-keyed
  // context menu can't collide with a mesh- or node-keyed menu that
  // shares the same numeric id (mesh and node ids both autoincrement
  // from the same SQLite sequence, so collisions are routine).
  useClickOutside<string>(contextMenu ? dropdownId('terminal', nodeId) : null, () => setContextMenu(null));
  useEscapeKey(() => setContextMenu(null), contextMenu !== null);

  // Focus search input when opened
  useEffect(() => {
    if (searchOpen) {
      requestAnimationFrame(() => searchInputRef.current?.focus());
    } else {
      setSearchQuery('');
      const inst = terminalManager.getInstance(nodeId);
      if (inst) inst.searchAddon.clearDecorations();
    }
  }, [searchOpen, nodeId]);

  const handleSearchChange = useCallback((e: React.ChangeEvent<HTMLInputElement>) => {
    const query = e.target.value;
    setSearchQuery(query);
    const inst = terminalManager.getInstance(nodeId);
    if (!inst) return;
    if (query) {
      inst.searchAddon.findNext(query, { incremental: true, decorations: SEARCH_DECORATIONS });
    } else {
      inst.searchAddon.clearDecorations();
    }
  }, [nodeId]);

  const handleSearchNext = useCallback(() => {
    const inst = terminalManager.getInstance(nodeId);
    if (inst && searchQuery) {
      inst.searchAddon.findNext(searchQuery, { decorations: SEARCH_DECORATIONS });
    }
  }, [nodeId, searchQuery]);

  const handleSearchPrev = useCallback(() => {
    const inst = terminalManager.getInstance(nodeId);
    if (inst && searchQuery) {
      inst.searchAddon.findPrevious(searchQuery, { decorations: SEARCH_DECORATIONS });
    }
  }, [nodeId, searchQuery]);

  const handleSearchKeyDown = useCallback((e: React.KeyboardEvent) => {
    if (e.key === 'Escape') {
      // Issue #649 review: stopPropagation here so the Escape doesn't
      // bubble to the document-level `useEscapeKey` dispatcher and trigger
      // AgentNodeView's single-mode exit (or any other mounted surface
      // stacked above the terminal). Matches `GridControls.tsx:105-111`'s
      // opt-out pattern for the search input.
      e.stopPropagation();
      e.preventDefault();
      setSearchOpen(false);
      instRef.current?.term.focus();
    } else if (e.key === 'Enter') {
      e.preventDefault();
      if (e.shiftKey) {
        handleSearchPrev();
      } else {
        handleSearchNext();
      }
    }
  }, [handleSearchNext, handleSearchPrev]);

  // Keyboard shortcuts: Ctrl+0 reset, Ctrl++ zoom in, Ctrl+- zoom out
  // (Cmd on macOS — see resolveZoomKeyAction in terminalKeyAction.ts.)
  //
  // Issue #1264 — N terminal panes previously registered N identical
  // window listeners (the handler was inside a `useEffect(() => ...)`
  // with `[]` deps that ran on every mount). The behaviour is
  // naturally idempotent (`setTerminalFontSize(x)` is a no-op for an
  // unchanged value), so the duplicate listeners only cost N× window
  // teardown on every grid reshuffle — wasteful, not broken. Hoist to
  // a module-level singleton installed once, mirroring the
  // `installListener()` pattern in `pathInvalidatedCache.ts:337`.
  useEffect(() => {
    installTerminalZoomListener();
  }, []);

  // Focus guardian. In a multi-pane grid, background DOM churn — a re-render
  // that momentarily re-parents xterm's imperatively-appended `.xterm` element,
  // an overlay mounting/unmounting next to it, or a WebView2 focus hiccup — can
  // blur the terminal's hidden helper-textarea and drop keyboard focus to
  // <body> mid-keystroke, with no user action, so the next characters go
  // nowhere. When *this* node is the active one and the app window still holds
  // OS focus, reclaim it. We act ONLY when focus has fallen to nothing
  // (<body>/null): a click that moves focus to a real control (the search box, a
  // rename input, a header button, another pane, or — the case that motivated
  // this comment — a textarea in the dock like the Scratch Pad or Mesh
  // Properties tab) lands on that element, so the guard skips and never
  // fights a legitimate move.
  //
  // The primary check uses `focusout.relatedTarget` (where focus is *going*),
  // not `document.activeElement` at microtask time. The microtask check is
  // still there as a belt-and-braces fallback for when relatedTarget is null
  // (programmatic focus changes leave it null; focus leaving the document
  // also yields null), but trusting relatedTarget first closes the
  // Chromium/WebView2 race where the focus event on the new control hasn't
  // committed to activeElement by the time the microtask runs — without
  // the relatedTarget short-circuit, the guard would see <body> and yank
  // focus back from the user's click. activeNodeId is read via getState()
  // so the listener doesn't need re-binding on every switch.
  //
  // Note we intentionally do NOT also reclaim when activeElement is
  // `<html>`: Tab-navigation out of the WebView can briefly surface the
  // document root as activeElement, and reclaiming there would pull focus
  // back from the user's deliberate Tab-out.
  useEffect(() => {
    const container = containerRef.current;
    if (!container) return;
    const onFocusOut = (e: FocusEvent) => {
      // `relatedTarget` is the element receiving focus, or null when
      // focus is leaving the document / going to body. If it's a real
      // focusable control (input, textarea, select, button,
      // [contenteditable], etc.) the user is moving focus there — never
      // reclaim against that.
      const rt = e.relatedTarget as HTMLElement | null;
      if (rt && rt !== document.body) return;
      // Defer a microtask so document.activeElement reflects where focus
      // actually landed before we judge whether it fell out entirely. The
      // relatedTarget check above already covers the common case (click
      // onto a focusable control); this catches the remaining <body>/null
      // edge cases — chiefly a stray DOM reconciliation that drops focus
      // with no element waiting to receive it.
      queueMicrotask(() => {
        if (nodeId !== useAgentNodeStore.getState().activeNodeId) return;
        if (typeof document.hasFocus === 'function' && !document.hasFocus()) return;
        const active = document.activeElement;
        if (active && active !== document.body) return; // moved to a real control — leave it
        // Read the live instance from the registry (not instRef): a node closed
        // mid-flight is removed from the registry, so this skips it rather than
        // focusing a disposed xterm (dispose() doesn't null attachedContainer).
        const inst = terminalManager.getInstance(nodeId);
        if (!inst || !inst.attachedContainer) return;
        console.warn(`[AgentTerminal] keyboard focus fell to <body> while node ${nodeId} was active — restoring terminal focus`);
        inst.term.focus();
      });
    };
    container.addEventListener('focusout', onFocusOut);
    return () => container.removeEventListener('focusout', onFocusOut);
  }, [nodeId]);

  // Attach/detach the xterm element. Keyed on nodeId ONLY. It used to also
  // depend on node.status, which meant every attention flip (running ↔
  // awaiting_input, many per minute while an agent works) tore the terminal
  // element out of the DOM and re-appended it — a visible reflow and a
  // micro-hang. The status-driven auto-spawn lives in its own effect below so
  // it no longer drags the DOM lifecycle with it.
  //
  // The xterm itself is owned by `TerminalRegistry` — `attach`/`detach`
  // reference-count it. The cleanup here releases the things this effect
  // *adds on top of* the registry's term: the scroll listener, the
  // `onFindRequest` callback, and the registry ref. The helper's returned
  // cleanup runs after the signal abort, so any pending `.then` callback
  // for `attach` short-circuits on `signal.aborted` first.
  useAsyncEffect((signal) => {
    if (!containerRef.current) return;
    const container = containerRef.current;
    setAtBottom(true);

    terminalManager.attach(nodeId, container, terminalVisibleRef.current).then((inst) => {
      if (signal.aborted || !inst) return;
      instRef.current = inst;
      terminalManager.setOutputForeground(nodeId, terminalVisibleRef.current);
      inst.onFindRequest = () => setSearchOpen(true);
      const harness = providerRef.current ?? useAgentNodeStore.getState().nodesById[nodeId]?.provider ?? '';
      inst.term.options.ignoreBracketedPasteMode = ignoreBracketedPasteForHarness(harness);
      inst.useNativeClipboardPaste = prefersNativeClipboardPasteForHarness(
        harness, useAgentNodeStore.getState().nodesById[nodeId]?.env, isWindows,
      );

      const updateAtBottom = () => {
        const buf = inst.term.buffer.active;
        setAtBottom(buf.viewportY >= buf.baseY);
      };
      scrollDisposableRef.current?.dispose(); // allow-dispose — scroll listener, not the xterm terminal
      scrollDisposableRef.current = inst.term.onScroll(updateAtBottom);
      updateAtBottom();

      // Take focus only when this attach still owns it. A node click records
      // the element that held focus and can resolve after the user has moved
      // to another control; that control keeps focus. A cold mount takes focus
      // when the document body or the terminal itself holds it. Tab selection of an
      // already-mounted terminal is the effect above, so keyboard navigation
      // keeps focus on the tab. Abort is handled at the top of this callback,
      // so a stale attach does not drop a newer request.
      const deferred = deferredFocus.current;
      deferredFocus.current = null;
      const stillActive = terminalVisibleRef.current && nodeId === useAgentNodeStore.getState().activeNodeId
        && (focusOnAttachRef.current || deferred !== null);
      if (stillActive && !terminalRemainsCovered() && shouldAdoptTerminalFocus(container, deferred)) {
        inst.term.focus();
      }
    });

    return () => {
      const inst = terminalManager.getInstance(nodeId);
      if (inst) inst.onFindRequest = null;
      scrollDisposableRef.current?.dispose(); // allow-dispose — scroll listener, not the xterm terminal
      scrollDisposableRef.current = null;
      terminalManager.detach(nodeId);
    };
    // Effect deps are intentionally `[nodeId]` only — every other value the
    // body reads is either a ref, a state setter, or a module singleton.
    // Re-keying on `node.status` would tear the DOM element out and back in
    // on every attention flip (see the comment above).
  }, [nodeId]);

  // Auto-spawn the agent for a freshly created (idle) node. Separated from the
  // attach effect so it can react to the status becoming 'idle' without
  // re-attaching the DOM. We use `attach` (not `getOrCreate`) so the term is
  // open()'d in the container BEFORE `proposeDimensions()` is called —
  // FitAddon's measurement needs the term parented, otherwise it falls back
  // to 80x24 and the agent's PTY is created at that size, wrapping its
  // first lines of output inside a wider pane (#302). `attach` is idempotent
  // with the sibling effect's call: when both fire on first mount, the
  // second one is a no-op (`attachToDOM` short-circuits on `inst.opened`).
  //
  // The xterm itself is owned by `TerminalRegistry`; this effect only
  // needs to drop its setState on cleanup (no resource teardown). The
  // helper's signal-abort covers it.
  useAsyncEffect((signal) => {
    if (!node || !node.provider || node.status !== 'idle') return;
    if (!containerRef.current) return;
    const container = containerRef.current;
    (async () => {
      const inst = await terminalManager.attach(nodeId, container, terminalVisibleRef.current);
      if (signal.aborted || !inst) return;
      const dims = inst.fitAddon.proposeDimensions();
      try {
        await spawnAgent(nodeId, node.provider, dims?.rows, dims?.cols);
      } catch {
        // spawnAgent retains the failure and surfaces the IPC detail once.
      }
    })();
  }, [nodeId, node?.provider, node?.status, spawnAgent]);

  // Resolve the default provider label for the handover menu item. The
  // `api.getDefaultProvider` and `api.listProviders` wrappers are memoised
  // in `src/lib/tauri.ts` (issue #405) — per mesh / per process, with
  // rejection-evict — so the N panes of a mesh share one
  // `get_default_provider` + one `list_providers` call instead of firing
  // 2×N IPC calls on every mesh switch.
  useAsyncEffect((signal) => {
    if (!node) return;
    (async () => {
      try {
        const [defProvider, providers] = await Promise.all([
          api.getDefaultProvider(node.mesh_id),
          api.listProviders(),
        ]);
        if (signal.aborted) return;
        const match = providers.find(p => p.id === defProvider);
        setHandoverProviderLabel(match?.label ?? defProvider);
      } catch {
        if (signal.aborted) return;
        setHandoverProviderLabel('Default');
      }
    })();
  }, [node?.mesh_id]);

  const handoverPicker = contextMenu?.targets ?? null;

  return (
    <div
      ref={containerRef}
      data-node-id={nodeId}
      className="h-full w-full relative outline-none"
      style={{ padding: '4px' }}
      tabIndex={0}
      onFocus={() => instRef.current?.term.focus()}
      onKeyDown={(e) => {
        if (e.key === 'Tab' && !e.shiftKey && !e.altKey && !e.metaKey) {
          e.preventDefault();
          instRef.current?.term.focus();
        }
      }}
      onContextMenu={handleContextMenu}
      onWheel={handleWheel}
    >
      {isDragging && (
        <div className="absolute inset-0 bg-accent-cyan/10 border-2 border-dashed border-accent-cyan rounded-lg flex items-center justify-center z-50 pointer-events-none">
          <span className="text-accent-cyan text-meta font-medium">Drop file to paste path</span>
        </div>
      )}

      {!atBottom && !isDragging && !searchOpen && (
        <button
          onClick={() => {
            instRef.current?.term.scrollToBottom();
            instRef.current?.term.focus();
          }}
          aria-label="Jump to latest output"
          data-testid="jump-to-bottom"
          className="absolute bottom-3 right-3 z-30 flex items-center gap-1 px-2.5 py-1 rounded-full bg-bg-card border border-border-default text-micro text-accent-cyan shadow-lg hover:bg-bg-base hover:border-accent-cyan transition-colors"
        >
          <span aria-hidden="true">↓</span> Latest
        </button>
      )}

      {searchOpen && (
        <div className="absolute top-1 right-1 z-50 flex items-center gap-1 bg-bg-card border border-border-default rounded-md px-2 py-1 shadow-md animate-fade-in">
          <input
            ref={searchInputRef}
            type="text"
            value={searchQuery}
            onChange={handleSearchChange}
            onKeyDown={handleSearchKeyDown}
            placeholder="Find..."
            className="bg-transparent text-micro text-text-primary outline-none w-36 placeholder:text-text-muted"
          />
          <button type="button" onClick={handleSearchPrev} className="text-text-muted hover:text-accent-cyan text-micro px-1 transition-colors" title="Previous (Shift+Enter)" aria-label="Previous match"><svg width="10" height="10" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="m3 10 5-5 5 5" /></svg></button>
          <button type="button" onClick={handleSearchNext} className="text-text-muted hover:text-accent-cyan text-micro px-1 transition-colors" title="Next (Enter)" aria-label="Next match"><svg width="10" height="10" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="m3 6 5 5 5-5" /></svg></button>
          <button type="button" onClick={() => { setSearchOpen(false); instRef.current?.term.focus(); }} className="text-text-muted hover:text-status-error text-micro px-1 transition-colors" title="Close (Esc)" aria-label="Close search"><svg width="10" height="10" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="M3 3l10 10M13 3 3 13" /></svg></button>
        </div>
      )}

      {/* Issue #1291 — portaled to `document.body` so `position:fixed`
          stays in viewport coordinates. The terminal pane nests inside
          the GridNodeHeader / GridSplitter hierarchy, and xterm's own
          container establishes a containing block (a few xterm internals
          apply `transform`/`will-change` for the renderer). Without the
          portal, `top`/`left` in viewport pixels anchored to the wrong
          box and the menu drifted on grid resize / split transitions. */}
      {contextMenu && createPortal(
        <div
          data-dropdown-for={dropdownId('terminal', nodeId)}
          className="fixed bg-bg-card border border-border-default rounded-md shadow-md z-[100] py-1 min-w-[160px] animate-scale-in origin-top-left"
          style={{ top: contextMenu.y, left: contextMenu.x }}
          onMouseDown={(e) => e.stopPropagation()}
          onContextMenu={(e) => { e.preventDefault(); e.stopPropagation(); }}
        >
          <button
            onClick={handleCopy}
            disabled={!instRef.current?.term.hasSelection()}
            className="w-full px-3 py-1.5 text-left text-micro text-text-primary hover:bg-bg-base hover:text-accent-cyan transition-colors disabled:text-text-muted disabled:cursor-default disabled:hover:bg-transparent"
          >
            Copy <span className="float-right text-text-muted">{isMac ? '⌘C' : 'Ctrl+Shift+C'}</span>
          </button>
          <button
            onClick={handlePaste}
            className="w-full px-3 py-1.5 text-left text-micro text-text-primary hover:bg-bg-base hover:text-accent-cyan transition-colors"
          >
            Paste <span className="float-right text-text-muted">{isMac ? '⌘V' : 'Ctrl+Shift+V'}</span>
          </button>
          <div className="border-t border-border-default my-0.5" />
          <button
            onClick={handleSelectAll}
            className="w-full px-3 py-1.5 text-left text-micro text-text-primary hover:bg-bg-base hover:text-accent-cyan transition-colors"
          >
            Select All <span className="float-right text-text-muted">{isMac ? '⌘A' : 'Ctrl+Shift+A'}</span>
          </button>
          <button
            onClick={handleFind}
            className="w-full px-3 py-1.5 text-left text-micro text-text-primary hover:bg-bg-base hover:text-accent-cyan transition-colors"
          >
            Find... <span className="float-right text-text-muted">{isMac ? '⌘F' : 'Ctrl+Shift+F'}</span>
          </button>
          {handoverProviderLabel !== null && (
            <>
              <div className="border-t border-border-default my-0.5" />
              <button
                onClick={handleHandover}
                disabled={!instRef.current?.term.hasSelection()}
                className="w-full px-3 py-1.5 text-left text-micro text-text-primary hover:bg-bg-base hover:text-accent-cyan transition-colors disabled:text-text-muted disabled:cursor-default disabled:hover:bg-transparent"
              >
                Handover to new Node [{handoverProviderLabel}]
              </button>
            </>
          )}
          {handoverPicker && (handoverPicker.sameActivity.length > 0 || handoverPicker.others.length > 0) && (
            <>
              <div className="border-t border-border-default my-0.5" />
              {/* Flat rows, not a flyout submenu: the target set is one Mesh's
                  agents, and keeping every item in this menu a plain sibling
                  button means the rows stay reachable with Tab/Enter — this
                  menu has no roving-tabindex or submenu keyboard contract. */}
              <div role="presentation" className="px-3 pt-1 pb-0.5 text-micro uppercase tracking-wider text-text-muted">
                Handover to node
              </div>
              {handoverPicker.sameActivity.map(target => (
                <HandoverTargetItem
                  key={target.id}
                  node={target}
                  disabled={!instRef.current?.term.hasSelection()}
                  title="Shares this node's tabs"
                  onPick={handleHandoverTo}
                />
              ))}
              {handoverPicker.sameActivity.length > 0 && handoverPicker.others.length > 0 && (
                <div className="border-t border-border-default my-0.5" />
              )}
              {handoverPicker.others.map(target => (
                <HandoverTargetItem
                  key={target.id}
                  node={target}
                  disabled={!instRef.current?.term.hasSelection()}
                  onPick={handleHandoverTo}
                />
              ))}
            </>
          )}
          <div className="border-t border-border-default my-0.5" />
          <button
            onClick={handleClear}
            className="w-full px-3 py-1.5 text-left text-micro text-text-primary hover:bg-bg-base hover:text-accent-cyan transition-colors"
          >
            Clear Terminal <span className="float-right text-text-muted">{isMac ? '⌘+Shift+K' : 'Ctrl+Shift+L'}</span>
          </button>
        </div>,
        document.body,
      )}
    </div>
  );
}

/**
 * One "Handover to node" row: the target agent's name with its status, so the
 * user can see which candidate is sitting at a prompt before handing work to it.
 * The status is load-bearing metadata, so it takes `text-secondary` rather than
 * the menu's usual decorative `text-muted` shortcut hints (DESIGN.md §Text).
 * The width cap is what makes `truncate` bite — the menu itself is only floored
 * by `min-w`, so without it a long node name would stretch the whole menu.
 */
function HandoverTargetItem({ node, disabled, title, onPick }: {
  node: AgentNode;
  disabled: boolean;
  title?: string;
  onPick: (targetNodeId: number) => void;
}) {
  return (
    <button
      type="button"
      data-handover-target={node.id}
      onClick={() => onPick(node.id)}
      disabled={disabled}
      title={title}
      className="flex w-full max-w-[260px] items-center gap-2 px-3 py-1.5 text-left text-micro text-text-primary hover:bg-bg-base hover:text-accent-cyan transition-colors disabled:text-text-muted disabled:cursor-default disabled:hover:bg-transparent"
    >
      <span className="min-w-0 flex-1 truncate">{node.name}</span>
      <span className="shrink-0 text-text-secondary">{getStatusConfig(node.status).label}</span>
    </button>
  );
}
