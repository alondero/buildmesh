import { useEffect } from 'react';
import { matchesAccelerator, parseAccelerator } from '../lib/acceleratorMatch';
import type { ShortcutBinding, ShortcutDispatch } from '../lib/shortcutDispatch';

export type UseWindowShortcutsOptions = {
  bindings: ShortcutBinding[];
  onTrigger: (action: string, press: { repeat: boolean }) => ShortcutDispatch;
  mac: boolean;
};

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
  }, [bindings, onTrigger, mac]);
}
