/**
 * Regression test for the "focus stolen mid-typing" bug.
 *
 * Symptom (reported in a 3+ pane grid with a stable node list): while typing
 * into the active node's terminal, keyboard focus is silently dropped — with no
 * click or other obvious action — and the next characters go nowhere. There is
 * no static code path that *moves* focus in that scenario, which means focus is
 * falling out to <body> entirely (a stray DOM reconciliation around xterm's
 * imperatively-appended element, or a WebView2 focus hiccup), rather than being
 * handed to another control.
 *
 * Fix: a focus guardian on each AgentTerminal. When *this* node is the active
 * one and the app window still holds OS focus, but focus has fallen to
 * <body>/null, pull it straight back to the terminal. It must NOT fire when
 * focus legitimately moved to a real control (a button, the search box, a
 * rename input, another pane) — those land on an element, not <body>.
 *
 * Run with: npm test -- --run tests/integration/terminal-focus-guardian.test.tsx
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { invoke } from '@tauri-apps/api/core';
import { render, act, fireEvent, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { useAgentNodeStore } from '../../src/stores/agentNodeStore';
import { useNodeActivityStore } from '../../src/stores/nodeActivityStore';
import { useMeshStore } from '../../src/stores/meshStore';
import { useUIStore } from '../../src/stores/uiStore';
import { useWorktreeClosePromptStore } from '../../src/stores/worktreeClosePromptStore';

if (!('ResizeObserver' in globalThis)) {
  (globalThis as unknown as { ResizeObserver: unknown }).ResizeObserver = class {
    observe() {}
    unobserve() {}
    disconnect() {}
  };
}

// vi.hoisted runs before the SUT import, which triggers the TerminalRegistry
// constructor's eager listen() (issue #332). Same pattern as the auto-spawn
// test — without it the mock factory's closure over mockListeners hits TDZ.
const mockListeners = vi.hoisted(() => new Map<string, Set<(...args: unknown[]) => void>>());

vi.mock('@tauri-apps/api/event', () => ({
  listen: vi.fn().mockImplementation((event: string, callback: (event: { payload: unknown }) => void) => {
    if (!mockListeners.has(event)) mockListeners.set(event, new Set());
    mockListeners.get(event)!.add(callback as (...args: unknown[]) => void);
    return Promise.resolve(() => mockListeners.get(event)?.delete(callback as (...args: unknown[]) => void));
  }),
  emit: vi.fn().mockImplementation((event: string, payload?: unknown) => {
    mockListeners.get(event)?.forEach(cb => cb({ payload }));
    return Promise.resolve();
  }),
}));

vi.mock('@tauri-apps/api/core', async () => {
  const { MockChannel } = await import('../setup/tauriChannel');
  return {
    invoke: vi.fn().mockImplementation((cmd: string) => {
      if (cmd === 'list_agent_nodes') return Promise.resolve([]);
      // `list_providers` / `get_default_provider` are the new wrapper-memoised
      // lookups (issue #405); Terminal.tsx's handover-label effect reads them
      // on every node mount, so the mock must satisfy it with deterministic data.
      if (cmd === 'list_providers') return Promise.resolve([
        { id: 'anthropic', label: 'Claude' },
      ]);
      if (cmd === 'get_default_provider') return Promise.resolve('anthropic');
      return Promise.resolve({});
    }),
    Channel: MockChannel,
  };
});

vi.mock('@tauri-apps/plugin-opener', () => ({
  openUrl: vi.fn().mockResolvedValue(undefined),
}));

vi.mock('@xterm/xterm', () => {
  class MockTerminal {
// Honours xterm's parse-completion callback (see `terminal-container.test.tsx`).
    write = vi.fn((_data?: unknown, callback?: () => void) => {
      callback?.();
    });
    onData = vi.fn();
    onTitleChange = vi.fn();
    onResize = vi.fn();
    onScroll = vi.fn().mockReturnValue({ dispose: vi.fn() });
    open(container: HTMLElement) {
      const el = document.createElement('div');
      el.className = 'xterm';
      container.appendChild(el);
      this.element = el;
      // xterm's real `.open()` creates a hidden helper `<textarea>` that
      // receives keyboard focus when `term.focus()` is called. The focus
      // guardian in Terminal.tsx relies on this — focusout bubbles from
      // the helper textarea through `.xterm` and up to the container
      // div, so we mirror that structure here. Without a real focusable
      // child inside the container, the tests can't reproduce a click
      // that moves focus away from the terminal (and the guardian's
      // "don't fight a real control" check never fires).
      const helper = document.createElement('textarea');
      helper.className = 'xterm-helper-textarea';
      helper.setAttribute('aria-hidden', 'true');
      helper.tabIndex = 0;
      el.appendChild(helper);
      this.helperTextarea = helper;
    }
    dispose = vi.fn();
    // Mirror real xterm: focus the helper textarea (it owns keyboard
    // input). When the helper is in the DOM, .focus() moves DOM focus
    // and triggers a real focusout on whatever element previously held
    // focus, so the focus guardian's bubbling listener fires correctly.
    focus = vi.fn(() => { this.helperTextarea?.focus(); });
    loadAddon = vi.fn();
    attachCustomKeyEventHandler = vi.fn();
    scrollToBottom = vi.fn();
    refresh = vi.fn();
    clear = vi.fn();
    selectAll = vi.fn();
    hasSelection = vi.fn().mockReturnValue(false);
    getSelection = vi.fn().mockReturnValue('');
    paste = vi.fn();
    parser = {
      registerCsiHandler: vi.fn(() => ({ dispose: vi.fn() })),
    };
    buffer = { active: { getWindow: vi.fn() } };
    unicode = {
      register: vi.fn(),
      get activeVersion() { return '11'; },
      set activeVersion(_v: string) { /* noop */ },
    };
    _core = { unicodeService: { _providers: { '11': { version: '11', wcwidth: () => 1, charProperties: () => 0 } }, register: vi.fn() } };
    rows = 24;
    cols = 80;
    options = { fontSize: 10 };
    element: HTMLElement | null = null;
    helperTextarea: HTMLTextAreaElement | null = null;
    constructor(_options?: unknown) {}
  }
  return { Terminal: MockTerminal };
});

vi.mock('@xterm/addon-fit', () => ({
  FitAddon: class {
    fit = vi.fn();
    dispose = vi.fn();
    proposeDimensions = vi.fn().mockReturnValue({ cols: 80, rows: 24 });
  },
}));
vi.mock('@xterm/addon-serialize', () => ({
  SerializeAddon: class { serialize = vi.fn().mockReturnValue(''); dispose = vi.fn(); },
}));
vi.mock('@xterm/addon-search', () => ({
  SearchAddon: class { findNext = vi.fn(); findPrevious = vi.fn(); clearDecorations = vi.fn(); dispose = vi.fn(); },
}));
vi.mock('@xterm/addon-web-links', () => ({
  WebLinksAddon: class { dispose = vi.fn(); constructor(_h?: unknown) {} },
}));
vi.mock('@xterm/addon-unicode11', () => ({
  Unicode11Addon: class { dispose = vi.fn(); },
}));

// The handover label effect in AgentTerminal hits `api.getDefaultProvider`
// + `api.listProviders` (issue #405) — both are now stubbed at the IPC
// level in the `vi.mock('@tauri-apps/api/core', …)` block above, so no
// separate cache mock is needed.

import { AgentTerminal, terminalManager } from '../../src/components/Terminal/Terminal';
import { AgentNodeView } from '../../src/components/AgentNodeView/AgentNodeView';
import { NodeItem } from '../../src/components/Sidebar/NodeItem';
import { getMeshColor } from '../../src/lib/meshColors';
import { WorktreeCloseDialog } from '../../src/components/WorktreeCloseDialog/WorktreeCloseDialog';
import { seedAgentNodes } from '../unit/helpers/seedAgentNodes';
import type { AgentNode } from '../../src/types/generated/AgentNode';
import type { Mesh } from '../../src/types/generated/Mesh';

// 'running' (not 'idle') so the auto-spawn effect stays out of the way — we
// only care about the focus lifecycle here.
const RUNNING_NODE: AgentNode = {
  id: 1,
  mesh_id: 1,
  name: 'agent-1',
  path: '/repo',
  branch: 'main',
  env: 'wsl',
  provider: 'anthropic',
  status: 'running',
  use_worktree: false,
  position: 0,
  created_at: new Date(0).toISOString(),
};

const MESH: Mesh = {
  id: 1,
  name: 'demo',
  path: '/repo',
  layout: 'single',
  position: 0,
  created_at: new Date(0).toISOString(),
  scratchpad: '',
  sandbox: false,
};

async function mountAndSettle() {
  const result = render(<AgentTerminal nodeId={RUNNING_NODE.id} />);
  // Issue #1568 — `terminalManager.attach` is now async at the chunk-fetch
  // hop (xterm + addons load via `await import(...)` inside `doCreate`), so
  // the previous fixed 20ms sleep was a flake under load. Poll for the
  // instance instead of guessing a tick count.
  await act(async () => {
    await vi.waitFor(
      () => expect(terminalManager.getInstance(RUNNING_NODE.id)).toBeDefined(),
      { timeout: 5000 },
    );
  });
  const inst = terminalManager.getInstance(RUNNING_NODE.id);
  if (!inst) throw new Error('terminal instance was not created');
  // Drop the attach-time focus() call so assertions see only post-mount focus.
  vi.mocked(inst.term.focus).mockClear();
  const host = result.container.querySelector<HTMLElement>(`[data-node-id="${RUNNING_NODE.id}"]`);
  if (!host) throw new Error('terminal host element not found');
  return { ...result, inst, host };
}

async function dispatchFocusOut(host: HTMLElement) {
  await act(async () => {
    host.dispatchEvent(new FocusEvent('focusout', { bubbles: true }));
    // Flush the guardian's deferred (microtask) check.
    await new Promise((r) => setTimeout(r, 0));
  });
}

/** Pretend focus has fallen to <body>: explicitly blur whatever the helper
 *  textarea owns so the guardian's activeElement check sees body. Mirrors
 *  the runtime scenario ("xterm's helper textarea blurred mid-keystroke,
 *  no other control picked up focus"). */
function focusFallsToBody() {
  if (document.activeElement instanceof HTMLElement) {
    document.activeElement.blur();
  }
}

describe('AgentTerminal focus guardian', () => {
  beforeEach(() => {
    mockListeners.clear();
    vi.clearAllMocks();
    seedAgentNodes([RUNNING_NODE], RUNNING_NODE.id);
    useMeshStore.setState({ meshesById: new Map([[MESH.id, MESH]]), selectedMeshId: MESH.id });
    useUIStore.setState({ dragTargetNodeId: null, activeDiffFile: null, activeCircuitEditorId: null });
    useNodeActivityStore.setState({ selections: {}, utilities: {}, terminalFocusRequests: {}, consumedTerminalFocusRequests: {}, groups: [] });
    terminalManager.dispose(RUNNING_NODE.id);
    // jsdom's hasFocus() can be unreliable across versions; pin it true so the
    // guardian's "window still focused" guard doesn't gate the test.
    vi.spyOn(document, 'hasFocus').mockReturnValue(true);
    if (document.activeElement instanceof HTMLElement) document.activeElement.blur();
  });

  afterEach(() => {
    terminalManager.dispose(RUNNING_NODE.id);
    vi.restoreAllMocks();
  });

  it('restores focus to the active terminal when focus falls out to <body>', async () => {
    const { inst, host } = await mountAndSettle();
    // Blur the helper textarea (which the attach effect focuses) so the
    // guardian sees activeElement === <body> when its microtask runs —
    // the exact "focus silently dropped" signature this guard fixes.
    focusFallsToBody();
    await dispatchFocusOut(host);
    expect(inst.term.focus).toHaveBeenCalled();
  });

  it('does NOT reclaim focus when it moved to a real control (e.g. a button)', async () => {
    const { inst, host } = await mountAndSettle();
    const button = document.createElement('button');
    document.body.appendChild(button);
    button.focus(); // document.activeElement is now a real element, not <body>
    await dispatchFocusOut(host);
    expect(inst.term.focus).not.toHaveBeenCalled();
    button.remove();
  });

  it('does NOT reclaim focus for a node that is not the active one', async () => {
    const { inst, host } = await mountAndSettle();
    // Another pane is active; this terminal must not yank focus to itself.
    act(() => { useAgentNodeStore.setState({ activeNodeId: 999 }); });
    await dispatchFocusOut(host);
    expect(inst.term.focus).not.toHaveBeenCalled();
  });

  it('does NOT reclaim focus when the app window has lost OS focus', async () => {
    const { inst, host } = await mountAndSettle();
    vi.mocked(document.hasFocus).mockReturnValue(false);
    await dispatchFocusOut(host);
    expect(inst.term.focus).not.toHaveBeenCalled();
  });

  // Regression for "I open the Scratch Pad and the active terminal keeps
  // stealing focus away from the textarea". This mirrors the actual click
  // sequence in Chromium: when the user clicks a focusable element, the
  // browser synchronously moves focus as part of the mousedown handling,
  // so by the time the focusout listener fires the new element is already
  // the active element. We use the real `focus()` call (which dispatches
  // blur/focus in JSDOM the same way Chromium dispatches them mid-click) so
  // the microtask sees the textarea as the active element — and must
  // therefore not reclaim.
  it('does NOT reclaim focus when focus moves to a focusable control via real click flow', async () => {
    const { inst } = await mountAndSettle();

    const textarea = document.createElement('textarea');
    textarea.setAttribute('aria-label', 'Scratch pad');
    document.body.appendChild(textarea);

    try {
      // Real click flow: textarea.focus() moves focus synchronously, which
      // blurs the terminal helper textarea (which fires focusout on the
      // container) and focuses the textarea in the same task. By the time
      // the queued microtask runs, activeElement IS the textarea.
      textarea.focus();

      await act(async () => {
        await new Promise((r) => setTimeout(r, 0));
      });

      expect(inst.term.focus).not.toHaveBeenCalled();
      expect(document.activeElement).toBe(textarea);
    } finally {
      textarea.remove();
    }
  });

  // Regression for the user's exact complaint: the agent terminal steals
  // focus from text inputs elsewhere in the dock. To exercise the real
  // "container re-renders around me" sequence (the dock panel mounting
  // alongside the terminal), mount the terminal, focus its helper
  // textarea (the steady-state when the user opens the dock), then
  // focus a sibling textarea. The guardian must not steal it back.
  it('does NOT reclaim focus from a sibling-mounted text input when probe opens', async () => {
    // Mount the terminal first, with the helper textarea actually focused
    // — that's the steady-state when the user is mid-typing and decides to
    // click ðŸ“ to open the dock.
    const { inst } = await mountAndSettle();
    inst.term.helperTextarea?.focus();
    expect(document.activeElement).toBe(inst.term.helperTextarea);

    // Now mount a sibling (the probe panel — simplified to just the
    // ScratchpadTab). This mirrors the layout where the dock and the
    // terminal live side-by-side.
    const probe = document.createElement('textarea');
    probe.setAttribute('aria-label', 'Scratch pad');
    document.body.appendChild(probe);

    try {
      probe.focus();
      await act(async () => {
        await new Promise((r) => setTimeout(r, 0));
      });

      expect(inst.term.focus).not.toHaveBeenCalled();
      expect(document.activeElement).toBe(probe);
    } finally {
      probe.remove();
    }
  });

  // Pins the user's bug at the event-source level. The original guard
  // only checked `document.activeElement` at microtask time, which has a
  // window where Chromium (and WebView2) hasn't yet committed the
  // focus event on the new control — so `activeElement` is still
  // <body>, and the guard reclaims focus away from the user's click.
  // The fix uses `focusout.relatedTarget` (where focus is *going*) as
  // the primary check; this test spies on queueMicrotask to verify the
  // relatedTarget branch short-circuits BEFORE the microtask is queued
  // at all. With the old logic, the guard would queue a microtask on
  // every focusout (and only the activeElement check inside would
  // decide to skip) — the spy would record the call.
  it('does not queue a reclaim microtask when focusout.relatedTarget is a real control', async () => {
    const { host } = await mountAndSettle();
    const textarea = document.createElement('textarea');
    textarea.setAttribute('aria-label', 'Scratch pad');
    document.body.appendChild(textarea);

    const queueSpy = vi.spyOn(globalThis, 'queueMicrotask');
    try {
      host.dispatchEvent(new FocusEvent('focusout', {
        bubbles: true,
        relatedTarget: textarea,
      }));

      // The relatedTarget check must short-circuit before any microtask
      // is queued — that's the whole point of using relatedTarget as the
      // primary signal instead of relying on the microtask-time
      // activeElement read.
      expect(queueSpy).not.toHaveBeenCalled();
    } finally {
      textarea.remove();
      queueSpy.mockRestore();
    }
  });

  // relatedTarget === <body> (e.g. clicking a non-focusable area of the
  // dock header): focus has genuinely fallen to nothing, so the guard
  // must still reclaim. Pins the body-relatedTarget boundary so a future
  // tweak can't accidentally start skipping the real-loss case. The
  // `relatedTarget: null` case (programmatic focus change / focus
  // leaving the document) hits the exact same code path — both
  // expressions `rt && rt !== document.body` evaluate to false — so
  // exercising one pins both.
  it('still reclaims when focusout.relatedTarget is body (non-focusable click)', async () => {
    const { inst, host } = await mountAndSettle();
    focusFallsToBody();
    host.dispatchEvent(new FocusEvent('focusout', {
      bubbles: true,
      relatedTarget: document.body,
    }));

    await act(async () => {
      await new Promise((r) => setTimeout(r, 0));
    });

    expect(inst.term.focus).toHaveBeenCalled();
  });

  // Issue #1291 — the right-click Terminal context menu (Copy/Paste/Find…)
  // used to be a direct child of the terminal host, so any ancestor with
  // a `transform`/`filter`/xterm renderer override silently re-anchored
  // `position:fixed`. The fix portals the menu to `document.body` so its
  // `top`/`left` (in viewport pixels from `e.clientX/Y`) are honored
  // even when the parent GridSplitter or grid row has a containing
  // block. Pins the portal target at the DOM level — visual drift is
  // covered by the render e2e.
  function holdAttach() {
    let releaseGate: () => void = () => {};
    const gate = new Promise<void>((resolve) => { releaseGate = resolve; });
    const attach = terminalManager.attach.bind(terminalManager);
    let settled = false;
    vi.spyOn(terminalManager, 'attach').mockImplementation(async (nodeId: number, container: HTMLElement) => {
      await gate;
      return attach(nodeId, container);
    });
    return {
      async release() {
        if (settled) return;
        settled = true;
        releaseGate();
        await act(async () => {
          await vi.waitFor(() => {
            expect(terminalManager.getInstance(RUNNING_NODE.id)).toBeDefined();
          });
          // The component focuses in a microtask chained after attach resolves.
          await new Promise((resolve) => setTimeout(resolve, 0));
        });
      },
    };
  }

  function outsideButton(label: string) {
    const button = document.createElement('button');
    button.textContent = label;
    document.body.appendChild(button);
    return button;
  }

  it('does not steal focus when the terminal attaches after the user moved to another control', async () => {
    const probe = outsideButton('Probe scope');
    const pending = holdAttach();
    try {
      render(<AgentTerminal nodeId={RUNNING_NODE.id} />);
      probe.focus();
      await pending.release();
      expect(document.activeElement).toBe(probe);
    } finally {
      await pending.release();
      probe.remove();
    }
  });

  it('does not apply a deferred node-click focus after the user has moved to another control', async () => {
    const previous = outsideButton('Previous');
    const probe = outsideButton('Probe scope');
    const pending = holdAttach();
    try {
      const view = render(<AgentTerminal nodeId={RUNNING_NODE.id} focusRequest={0} />);
      previous.focus();
      await act(async () => {
        view.rerender(<AgentTerminal nodeId={RUNNING_NODE.id} focusRequest={1} />);
      });
      probe.focus();
      await pending.release();
      expect(document.activeElement).toBe(probe);
    } finally {
      await pending.release();
      previous.remove();
      probe.remove();
    }
  });

  it('still focuses the terminal for a node click when the user has not moved', async () => {
    const previous = outsideButton('Previous');
    const pending = holdAttach();
    try {
      const view = render(<AgentTerminal nodeId={RUNNING_NODE.id} focusRequest={0} />);
      previous.focus();
      await act(async () => {
        view.rerender(<AgentTerminal nodeId={RUNNING_NODE.id} focusRequest={1} />);
      });
      await pending.release();
      const inst = terminalManager.getInstance(RUNNING_NODE.id);
      expect(inst?.term.focus).toHaveBeenCalled();
      expect(document.activeElement).toBe(inst?.term.helperTextarea);
    } finally {
      await pending.release();
      previous.remove();
    }
  });

  it('judges a stale deferred request by the activation-time focus owner', async () => {
    const owner = outsideButton('Sidebar node');
    const search = outsideButton('Grid search');
    const pending = holdAttach();
    try {
      owner.focus();
      const requestTarget = owner;
      search.focus();
      render(<AgentTerminal nodeId={RUNNING_NODE.id} focusOnAttach={false} focusRequest={1} focusRequestTarget={requestTarget} />);
      await pending.release();
      const inst = terminalManager.getInstance(RUNNING_NODE.id);
      expect(inst?.term.focus).not.toHaveBeenCalled();
      expect(document.activeElement).toBe(search);
    } finally {
      await pending.release();
      owner.remove();
      search.remove();
    }
  });

  it('does not focus a terminal that remains covered by its diff overlay', async () => {
    useUIStore.setState({
      activeDiffFile: {
        view: 'file', source: 'head', rootPath: '/repo', filePath: 'src/file.ts',
        nodeId: RUNNING_NODE.id, meshId: MESH.id,
      },
    });
    const view = render(<AgentTerminal nodeId={RUNNING_NODE.id} focusOnAttach={false} focusRequest={0} />);
    await act(async () => {
      await vi.waitFor(() => expect(terminalManager.getInstance(RUNNING_NODE.id)).toBeDefined());
    });
    const inst = terminalManager.getInstance(RUNNING_NODE.id);
    vi.mocked(inst!.term.focus).mockClear();
    await act(async () => {
      view.rerender(<AgentTerminal nodeId={RUNNING_NODE.id} focusOnAttach={false} focusRequest={1} />);
    });
    expect(inst!.term.focus).not.toHaveBeenCalled();
  });

  it('does not focus a terminal covered by the circuit editor overlay', async () => {
    useUIStore.setState({ activeCircuitEditorId: 7 });
    const view = render(<AgentTerminal nodeId={RUNNING_NODE.id} focusOnAttach={false} focusRequest={0} />);
    await act(async () => {
      await vi.waitFor(() => expect(terminalManager.getInstance(RUNNING_NODE.id)).toBeDefined());
    });
    const inst = terminalManager.getInstance(RUNNING_NODE.id);
    vi.mocked(inst!.term.focus).mockClear();
    await act(async () => {
      view.rerender(<AgentTerminal nodeId={RUNNING_NODE.id} focusOnAttach={false} focusRequest={1} />);
    });
    expect(inst!.term.focus).not.toHaveBeenCalled();
  });

  it('applies an explicit deferred focus request even when cold-attach focus is suppressed', async () => {
    const previous = outsideButton('Previous');
    const pending = holdAttach();
    try {
      const view = render(<AgentTerminal nodeId={RUNNING_NODE.id} focusOnAttach={false} focusRequest={0} />);
      previous.focus();
      await act(async () => {
        view.rerender(<AgentTerminal nodeId={RUNNING_NODE.id} focusOnAttach={false} focusRequest={1} />);
      });
      await pending.release();
      const inst = terminalManager.getInstance(RUNNING_NODE.id);
      expect(inst?.term.focus).toHaveBeenCalled();
      expect(document.activeElement).toBe(inst?.term.helperTextarea);
    } finally {
      await pending.release();
      previous.remove();
    }
  });

  it('defers explicit focus while a preserved xterm is reattaching to a new pane', async () => {
    const first = await mountAndSettle();
    const inst = first.inst;
    first.unmount();
    expect(inst.attachedContainer).toBeNull();

    const previous = outsideButton('Previous');
    const pending = holdAttach();
    try {
      const view = render(<AgentTerminal nodeId={RUNNING_NODE.id} focusOnAttach={false} focusRequest={0} />);
      previous.focus();
      await act(async () => {
        view.rerender(<AgentTerminal nodeId={RUNNING_NODE.id} focusOnAttach={false} focusRequest={1} />);
      });
      expect(inst.term.focus).not.toHaveBeenCalled();

      await pending.release();
      expect(inst.term.focus).toHaveBeenCalled();
      expect(document.activeElement).toBe(inst.term.helperTextarea);
    } finally {
      await pending.release();
      previous.remove();
    }
  });

  it('consumes an explicit focus request so a later remount cannot replay it', async () => {
    useNodeActivityStore.setState({ terminalFocusRequests: { [RUNNING_NODE.id]: { sequence: 1, target: null } } });
    const pending = holdAttach();
    const first = render(<AgentTerminal nodeId={RUNNING_NODE.id} focusOnAttach={false} focusRequest={1} />);
    await pending.release();
    const inst = terminalManager.getInstance(RUNNING_NODE.id);
    expect(inst?.term.focus).toHaveBeenCalled();
    expect(useNodeActivityStore.getState().consumedTerminalFocusRequests[RUNNING_NODE.id]).toBe(1);
    first.unmount();

    vi.mocked(inst!.term.focus).mockClear();
    render(<AgentTerminal nodeId={RUNNING_NODE.id} focusOnAttach={false} focusRequest={0} />);
    await act(async () => {
      await vi.waitFor(() => expect(inst!.attachedContainer).not.toBeNull());
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect(inst!.term.focus).not.toHaveBeenCalled();
  });

  it('renders the right-click context menu on document.body, not inside the terminal host (#1291)', async () => {
    const { host } = await mountAndSettle();
    // fireEvent.contextMenu fires a real React MouseEvent so the
    // component's delegated `onContextMenu` handler captures
    // `clientX/clientY` and flips `contextMenu` state.
    fireEvent.contextMenu(host, { clientX: 42, clientY: 84 });
    const menu = document.querySelector('[role="menu"], [data-dropdown-for^="terminal-"]') as HTMLElement;
    expect(menu).toBeTruthy();
    expect(host.contains(menu)).toBe(false);
    expect(menu.parentElement).toBe(document.body);
    // Click anchor is preserved — the portal moves the DOM, not the
    // click coordinates. The viewport-anchored style values match the
    // fired MouseEvent.
    expect(menu.style.top).toBe('84px');
    expect(menu.style.left).toBe('42px');
  });
});

describe('keyboard focus after closing the active node', () => {
  const NODES = [2, 3].map(id => ({ ...RUNNING_NODE, id, name: `agent-${id}`, position: id }));
  const CLEAN_WORKTREE_CLOSES_AT_ONCE = '/repo/.claude/worktrees/agent-2';
  const REPOSITORY_ROOT_ASKS_FIRST = null;
  const answerSafety = new Map<number, (worktreePath: string | null) => void>();

  const card = (id: number) => document.querySelector<HTMLElement>(`[data-node-card-id="${id}"]`);
  const terminalInput = (id: number) => card(id)?.querySelector<HTMLElement>('.xterm-helper-textarea') ?? null;
  const clickClose = (id: number) => userEvent.click(within(card(id)!).getByRole('button', { name: 'Close agent node' }));
  const settle = () => act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
  async function finishSafetyCheck(id: number, worktreePath: string | null) {
    answerSafety.get(id)!(worktreePath);
    await settle();
  }

  beforeEach(async () => {
    vi.clearAllMocks();
    answerSafety.clear();
    vi.mocked(invoke).mockImplementation((cmd: string, args?: unknown) => {
      if (cmd === 'get_worktree_close_safety') {
        return new Promise((resolve) => {
          answerSafety.set((args as { nodeId: number }).nodeId, worktree_path => resolve({
            worktree_path, has_uncommitted: false, has_unpushed: false, is_detached: false,
          }));
        });
      }
      return Promise.resolve(cmd.startsWith('list_') ? [] : null);
    });
    seedAgentNodes(NODES, 2);
    useAgentNodeStore.setState({ closingNodeIds: new Set() });
    useWorktreeClosePromptStore.setState({ pending: null });
    useMeshStore.setState({ meshes: [MESH], meshesById: new Map([[MESH.id, MESH]]), selectedMeshId: MESH.id });
    useUIStore.setState({ viewMode: 'mesh', lastNonSingleMode: 'mesh', activeDiffFile: null, activeCircuitEditorId: null });
    useNodeActivityStore.setState({ selections: {}, utilities: {}, terminalFocusRequests: {}, consumedTerminalFocusRequests: {}, groups: [] });
    for (const { id } of NODES) await terminalManager.getOrCreate(id);
    render(<>
      <NodeItem node={NODES[0]} meshColor={getMeshColor(MESH.id)} onSelectNode={() => {}} onDeleteNode={() => {}} />
      <AgentNodeView />
      <input aria-label="Scratch pad" />
      <WorktreeCloseDialog />
    </>);
    await settle();
    act(() => terminalInput(2)!.focus());
  });

  afterEach(() => {
    for (const { id } of NODES) terminalManager.dispose(id);
  });

  function expectNeighbourHasKeyboard() {
    expect(card(2)).toBeNull();
    expect(terminalInput(3)).not.toBeNull();
    expect(document.activeElement).toBe(terminalInput(3));
  }

  it.each([
    ['its close button', () => within(card(2)!).getByRole('button', { name: 'Close agent node' })],
    ['another control of its card', () => within(card(2)!).getByRole('button', { name: 'Agent node actions' })],
    ['its sidebar row', () => document.querySelector<HTMLElement>('[data-session-id="2"]')!],
  ])('moves from %s to the terminal of the neighbour', async (_name, focused) => {
    await clickClose(2);
    act(() => focused().focus());
    expect(document.activeElement).toBe(focused());
    await finishSafetyCheck(2, CLEAN_WORKTREE_CLOSES_AT_ONCE);

    expectNeighbourHasKeyboard();
  });

  it('moves to the terminal of the neighbour after the close is confirmed', async () => {
    await clickClose(2);
    await finishSafetyCheck(2, REPOSITORY_ROOT_ASKS_FIRST);
    await userEvent.click(screen.getByRole('button', { name: 'Close session' }));
    await settle();

    expectNeighbourHasKeyboard();
  });

  it.each([
    ['a text field', () => screen.getByRole('textbox', { name: 'Scratch pad' })],
    ['a control of another card', () => within(card(3)!).getByRole('button', { name: 'Agent node actions' })],
  ])('stays on %s that the person moved to while the node was closing', async (_name, control) => {
    await clickClose(2);
    act(() => control().focus());
    await finishSafetyCheck(2, CLEAN_WORKTREE_CLOSES_AT_ONCE);

    expect(useAgentNodeStore.getState().activeNodeId).toBe(3);
    expect(document.activeElement).toBe(control());
  });

  it.each([
    ['holds the focus', () => {}],
    ['has lost the focus to the page', () => (document.activeElement as HTMLElement).blur()],
  ])('stays out of the terminals while the confirmation of another node %s', async (_name, moveFocus) => {
    await clickClose(2);
    await clickClose(3);
    await finishSafetyCheck(3, REPOSITORY_ROOT_ASKS_FIRST);
    act(moveFocus);
    const focused = document.activeElement;
    await finishSafetyCheck(2, CLEAN_WORKTREE_CLOSES_AT_ONCE);

    expect(screen.getByRole('dialog')).not.toBeNull();
    expect(useAgentNodeStore.getState().activeNodeId).toBe(3);
    expect(document.activeElement).toBe(focused);
  });
});
