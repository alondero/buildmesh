import { useEffect } from 'react';
import { matchesAccelerator, parseAccelerator } from '../lib/acceleratorMatch';
import type { ShortcutBinding, ShortcutDispatch } from '../lib/shortcutDispatch';

export type UseWindowShortcutsOptions = {
  bindings: ShortcutBinding[];
  /** Runs the action and reports what it did; the outcome decides who keeps the keystroke. */
  onTrigger: (action: string, press: { repeat: boolean }) => ShortcutDispatch;
  /** `CommandOrControl` is ⌘ on macOS and Ctrl elsewhere. */
  mac: boolean;
};

/**
 * App keyboard shortcuts, scoped to the Buildmesh window.
 *
 * The listener sits on `window` in the capture phase, which runs before any
 * element's own handler — xterm.js included — so a chord fires from a focused
 * terminal and is stopped before the terminal's handler runs. The OS delivers a
 * key pressed while another application is in front to that application, not
 * to this window, which is what keeps Ctrl+T in a browser opening a browser
 * tab. VS Code, Windows Terminal and
 * other editor shells dispatch their keybindings inside the window the same
 * way and reserve OS-wide hotkeys for explicit opt-in features.
 *
 * Who keeps the keystroke once a chord matches:
 *   - `blocked-focus`: the focused text input does — the event continues, so
 *     Alt+G typed into a rename box reaches the box instead of vanishing.
 *   - anything else (handled, rate-limited, held-key repeat): the shortcut
 *     does — the event is cancelled and stopped, so it is not typed into the
 *     terminal or handled by the web view.
 *
 * `bindings`, `onTrigger` and `mac` are captured on mount; App passes stable
 * values.
 */
export function useWindowShortcuts({ bindings, onTrigger, mac }: UseWindowShortcutsOptions): void {
  useEffect(() => {
    const chords = bindings.map(({ key, action }) => ({ chord: parseAccelerator(key, mac), action }));

    const onKeyDown = (ev: KeyboardEvent) => {
      const hit = chords.find(({ chord }) => matchesAccelerator(chord, ev));
      if (!hit) return;
      const outcome = onTrigger(hit.action, { repeat: ev.repeat });
      if (outcome === 'blocked-focus' || outcome === 'unknown-action') return;
      ev.preventDefault();
      ev.stopPropagation();
    };

    window.addEventListener('keydown', onKeyDown, { capture: true });
    return () => window.removeEventListener('keydown', onKeyDown, { capture: true });
    // eslint-disable-next-line react-hooks/exhaustive-deps -- bindings/onTrigger/mac captured on mount; consumer passes stable values.
  }, []);
}
