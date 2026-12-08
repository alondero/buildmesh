/**
 * `useWindowShortcuts` — app shortcuts scoped to the Buildmesh window.
 *
 * The shortcuts used to be OS-wide hotkeys (Tauri's global-shortcut plugin)
 * that were meant to be unregistered whenever the window lost focus. On
 * Windows the focus-lost event did not reliably arrive, so Buildmesh kept
 * Ctrl+T, Ctrl+F, Alt+G and the rest registered while another application was
 * in front: Ctrl+T in a browser spawned an agent in Buildmesh and never opened
 * the browser tab. The hook now listens for keydown in the window's capture
 * phase, which is where desktop apps built on web views (VS Code included)
 * dispatch their keybindings: a key pressed in another application never
 * reaches the window, and the capture phase runs before xterm.js sees the key.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { renderHook } from '@testing-library/react';
import { useWindowShortcuts } from '../../src/hooks/useWindowShortcuts';
import {
  _resetShortcutRateGatesForTests,
  dispatchShortcut,
  shortcutBindings,
  type ShortcutDispatch,
} from '../../src/lib/shortcutDispatch';
import { useUIStore } from '../../src/stores/uiStore';

type Mods = { ctrl?: boolean; alt?: boolean; shift?: boolean; meta?: boolean; repeat?: boolean };

function press(target: EventTarget, code: string, mods: Mods = {}): KeyboardEvent {
  const ev = new KeyboardEvent('keydown', {
    code,
    ctrlKey: !!mods.ctrl,
    altKey: !!mods.alt,
    shiftKey: !!mods.shift,
    metaKey: !!mods.meta,
    repeat: !!mods.repeat,
    bubbles: true,
    cancelable: true,
  });
  target.dispatchEvent(ev);
  return ev;
}

const BINDINGS = [
  { key: 'CommandOrControl+T', action: 'new-agent' },
  { key: 'CommandOrControl+Shift+K', action: 'open-omnibar' },
];

describe('useWindowShortcuts', () => {
  let terminalTextarea: HTMLTextAreaElement;
  let terminalSaw: string[];

  beforeEach(() => {
    _resetShortcutRateGatesForTests();
    useUIStore.setState({ omnibarOpen: false });
    // Stand-in for xterm.js's helper textarea: it handles every key itself
    // and stops propagation, the way xterm does for keys it sends to the PTY.
    terminalTextarea = document.createElement('textarea');
    terminalTextarea.className = 'xterm-helper-textarea';
    document.body.appendChild(terminalTextarea);
    terminalSaw = [];
    terminalTextarea.addEventListener('keydown', (e) => {
      terminalSaw.push(e.code);
      e.stopPropagation();
      e.preventDefault();
    });
    terminalTextarea.focus();
  });

  afterEach(() => {
    document.body.innerHTML = '';
  });

  it('dispatches a bound chord pressed inside the window', () => {
    const onTrigger = vi.fn((): ShortcutDispatch => 'handled');
    renderHook(() => useWindowShortcuts({ bindings: BINDINGS, onTrigger, mac: false }));

    const ev = press(document.body, 'KeyT', { ctrl: true });

    expect(onTrigger).toHaveBeenCalledWith('new-agent', { repeat: false });
    expect(ev.defaultPrevented).toBe(true);
  });

  it('runs before a focused terminal and keeps the chord away from it', () => {
    const onTrigger = vi.fn((): ShortcutDispatch => 'handled');
    renderHook(() => useWindowShortcuts({ bindings: BINDINGS, onTrigger, mac: false }));

    press(terminalTextarea, 'KeyT', { ctrl: true });

    expect(onTrigger).toHaveBeenCalledWith('new-agent', { repeat: false });
    expect(terminalSaw).toEqual([]);
  });

  it('leaves unbound keys to the focused element', () => {
    const onTrigger = vi.fn((): ShortcutDispatch => 'handled');
    renderHook(() => useWindowShortcuts({ bindings: BINDINGS, onTrigger, mac: false }));

    press(terminalTextarea, 'KeyT');
    press(terminalTextarea, 'KeyT', { ctrl: true, shift: true });

    expect(onTrigger).not.toHaveBeenCalled();
    expect(terminalSaw).toEqual(['KeyT', 'KeyT']);
  });

  it('hands a focus-blocked chord back to the focused input instead of swallowing it', () => {
    const onTrigger = vi.fn((): ShortcutDispatch => 'blocked-focus');
    renderHook(() => useWindowShortcuts({ bindings: BINDINGS, onTrigger, mac: false }));

    const ev = press(terminalTextarea, 'KeyT', { ctrl: true });

    expect(onTrigger).toHaveBeenCalledOnce();
    expect(terminalSaw).toEqual(['KeyT']);
    // The textarea stand-in prevents default itself; what matters is that the
    // hook let the event reach it.
    expect(ev.defaultPrevented).toBe(true);
  });

  it('still consumes a chord the rate limiter dropped, so it never leaks to the terminal', () => {
    for (const outcome of ['blocked-cooldown', 'blocked-throttle', 'blocked-repeat'] as const) {
      terminalSaw = [];
      const onTrigger = vi.fn((): ShortcutDispatch => outcome);
      const { unmount } = renderHook(() => useWindowShortcuts({ bindings: BINDINGS, onTrigger, mac: false }));
      press(terminalTextarea, 'KeyT', { ctrl: true });
      expect(terminalSaw, outcome).toEqual([]);
      unmount();
    }
  });

  it('reports autorepeat to the dispatcher', () => {
    const onTrigger = vi.fn((): ShortcutDispatch => 'handled');
    renderHook(() => useWindowShortcuts({ bindings: BINDINGS, onTrigger, mac: false }));

    press(document.body, 'KeyT', { ctrl: true, repeat: true });

    expect(onTrigger).toHaveBeenCalledWith('new-agent', { repeat: true });
  });

  it('uses Cmd for CommandOrControl on macOS', () => {
    const onTrigger = vi.fn((): ShortcutDispatch => 'handled');
    renderHook(() => useWindowShortcuts({ bindings: BINDINGS, onTrigger, mac: true }));

    press(document.body, 'KeyT', { ctrl: true });
    expect(onTrigger).not.toHaveBeenCalled();
    press(document.body, 'KeyT', { meta: true });
    expect(onTrigger).toHaveBeenCalledWith('new-agent', { repeat: false });
  });

  it('stops listening on unmount', () => {
    const onTrigger = vi.fn((): ShortcutDispatch => 'handled');
    const { unmount } = renderHook(() => useWindowShortcuts({ bindings: BINDINGS, onTrigger, mac: false }));
    unmount();

    press(document.body, 'KeyT', { ctrl: true });

    expect(onTrigger).not.toHaveBeenCalled();
  });

  it('drives the real dispatch table: a held omnibar chord toggles once', () => {
    renderHook(() => useWindowShortcuts({
      bindings: shortcutBindings(false),
      onTrigger: dispatchShortcut,
      mac: false,
    }));

    press(terminalTextarea, 'KeyK', { ctrl: true, shift: true });
    expect(useUIStore.getState().omnibarOpen).toBe(true);

    // OS autorepeat while the chord is held must not flicker the omnibar
    // closed and open again.
    press(terminalTextarea, 'KeyK', { ctrl: true, shift: true, repeat: true });
    press(terminalTextarea, 'KeyK', { ctrl: true, shift: true, repeat: true });
    expect(useUIStore.getState().omnibarOpen).toBe(true);
    expect(terminalSaw).toEqual([]);
  });
});
