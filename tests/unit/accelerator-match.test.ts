/**
 * The window-scoped accelerator matcher.
 *
 * App shortcuts are matched against keydown events inside the Buildmesh window
 * rather than registered with the OS, so a chord pressed in another
 * application (Ctrl+T in a browser) never reaches Buildmesh. The matcher
 * keeps the accelerator strings the dispatch table already uses and compares
 * them with the physical key (`KeyboardEvent.code`), so a layout or an Option
 * modifier that changes the produced character does not change the match.
 */
import { describe, it, expect } from 'vitest';
import { matchesAccelerator, parseAccelerator } from '../../src/lib/acceleratorMatch';
import { SHORTCUT_ACTIONS, shortcutBindings } from '../../src/lib/shortcutDispatch';

type Mods = { ctrl?: boolean; alt?: boolean; shift?: boolean; meta?: boolean; altGraph?: boolean };

function keydown(code: string, mods: Mods = {}, key = ''): KeyboardEvent {
  const ev = new KeyboardEvent('keydown', {
    code,
    key,
    ctrlKey: !!mods.ctrl,
    altKey: !!mods.alt,
    shiftKey: !!mods.shift,
    metaKey: !!mods.meta,
  });
  if (mods.altGraph) {
    Object.defineProperty(ev, 'getModifierState', { value: (k: string) => k === 'AltGraph' });
  }
  return ev;
}

describe('parseAccelerator', () => {
  it('resolves CommandOrControl to Ctrl off macOS and Cmd on macOS', () => {
    expect(parseAccelerator('CommandOrControl+T', false)).toEqual({
      code: 'KeyT', ctrl: true, alt: false, shift: false, meta: false,
    });
    expect(parseAccelerator('CommandOrControl+T', true)).toEqual({
      code: 'KeyT', ctrl: false, alt: false, shift: false, meta: true,
    });
  });

  it('maps named keys to KeyboardEvent.code values', () => {
    expect(parseAccelerator('CommandOrControl+Period', false).code).toBe('Period');
    expect(parseAccelerator('CommandOrControl+Alt+ArrowLeft', false)).toMatchObject({
      code: 'ArrowLeft', ctrl: true, alt: true,
    });
    expect(parseAccelerator('Alt+G', false)).toMatchObject({ code: 'KeyG', alt: true, ctrl: false });
  });

  it('rejects an accelerator it cannot express, instead of binding nothing', () => {
    expect(() => parseAccelerator('CommandOrControl+Bogus', false)).toThrow(/Bogus/);
    expect(() => parseAccelerator('Ctrl+Alt', false)).toThrow();
  });

  it('parses every accelerator in the dispatch table on both platforms', () => {
    for (const mac of [true, false]) {
      for (const { key } of shortcutBindings(mac)) {
        expect(() => parseAccelerator(key, mac), `${key} mac=${mac}`).not.toThrow();
      }
    }
    expect(SHORTCUT_ACTIONS.length).toBeGreaterThan(0);
  });
});

describe('matchesAccelerator', () => {
  const ctrlT = parseAccelerator('CommandOrControl+T', false);

  it('matches the exact chord', () => {
    expect(matchesAccelerator(ctrlT, keydown('KeyT', { ctrl: true }, 't'))).toBe(true);
  });

  it('requires the modifier set to match exactly', () => {
    expect(matchesAccelerator(ctrlT, keydown('KeyT', {}, 't'))).toBe(false);
    expect(matchesAccelerator(ctrlT, keydown('KeyT', { ctrl: true, shift: true }, 'T'))).toBe(false);
    expect(matchesAccelerator(ctrlT, keydown('KeyT', { ctrl: true, alt: true }, 't'))).toBe(false);
    expect(matchesAccelerator(ctrlT, keydown('KeyT', { ctrl: true, meta: true }, 't'))).toBe(false);
  });

  it('matches by physical key, so the produced character does not matter', () => {
    // macOS Option+F produces "ƒ"; a non-Latin layout produces a non-Latin
    // letter for the T key. The chord is still the same key.
    const cmdOptF = parseAccelerator('CommandOrControl+Alt+F', true);
    expect(matchesAccelerator(cmdOptF, keydown('KeyF', { meta: true, alt: true }, 'ƒ'))).toBe(true);
    expect(matchesAccelerator(ctrlT, keydown('KeyT', { ctrl: true }, 'е'))).toBe(true);
  });

  it('does not treat AltGr (reported as Ctrl+Alt on Windows) as a Ctrl+Alt chord', () => {
    // AltGr+G types a character on some European layouts; it must reach the
    // terminal rather than rotate the grid modes.
    const ctrlAltG = parseAccelerator('CommandOrControl+Alt+G', false);
    expect(matchesAccelerator(ctrlAltG, keydown('KeyG', { ctrl: true, alt: true }, 'g'))).toBe(true);
    expect(matchesAccelerator(ctrlAltG, keydown('KeyG', { ctrl: true, alt: true, altGraph: true }, 'ģ'))).toBe(false);
  });

  it('ignores keystrokes that are part of an IME composition', () => {
    const ev = new KeyboardEvent('keydown', { code: 'KeyT', ctrlKey: true, isComposing: true });
    expect(matchesAccelerator(ctrlT, ev)).toBe(false);
  });
});
