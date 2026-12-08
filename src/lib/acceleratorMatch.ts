/**
 * Accelerator strings (`CommandOrControl+Shift+K`) matched against DOM
 * keydown events.
 *
 * The dispatch table keeps its accelerator vocabulary; this module turns one
 * into the exact chord a keydown must carry. Keys are compared by
 * `KeyboardEvent.code` — the physical key — so the chord does not change with
 * the keyboard layout or with an Option modifier that changes the character
 * produced (macOS ⌘⌥F yields `ƒ`).
 */
export interface KeyChord {
  /** `KeyboardEvent.code` of the non-modifier key. */
  readonly code: string;
  readonly ctrl: boolean;
  readonly alt: boolean;
  readonly shift: boolean;
  readonly meta: boolean;
}

const NAMED_CODES = new Set([
  'Period', 'Comma', 'Slash', 'Space',
  'ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown',
]);

function codeFor(token: string): string | null {
  if (/^[A-Z]$/i.test(token)) return `Key${token.toUpperCase()}`;
  if (/^[0-9]$/.test(token)) return `Digit${token}`;
  if (NAMED_CODES.has(token)) return token;
  return null;
}

/**
 * Parse an accelerator for the current platform. `CommandOrControl` is ⌘ on
 * macOS and Ctrl elsewhere. Throws on a token it cannot express, so a typo in
 * the dispatch table fails a test instead of silently binding nothing.
 */
export function parseAccelerator(accelerator: string, mac: boolean): KeyChord {
  let ctrl = false;
  let alt = false;
  let shift = false;
  let meta = false;
  let code: string | null = null;
  for (const token of accelerator.split('+')) {
    switch (token) {
      case 'CommandOrControl':
      case 'CmdOrCtrl':
        if (mac) meta = true;
        else ctrl = true;
        break;
      case 'Control':
      case 'Ctrl':
        ctrl = true;
        break;
      case 'Command':
      case 'Cmd':
      case 'Super':
        meta = true;
        break;
      case 'Alt':
      case 'Option':
        alt = true;
        break;
      case 'Shift':
        shift = true;
        break;
      default: {
        const resolved = codeFor(token);
        if (resolved === null || code !== null) {
          throw new Error(`Unsupported accelerator "${accelerator}": cannot bind "${token}"`);
        }
        code = resolved;
      }
    }
  }
  if (code === null) {
    throw new Error(`Unsupported accelerator "${accelerator}": no key`);
  }
  return { code, ctrl, alt, shift, meta };
}

/**
 * True when the keydown is exactly this chord: the same physical key and the
 * same modifier set. Extra modifiers do not match, so Ctrl+T does not fire on
 * Ctrl+Shift+T.
 *
 * Windows reports AltGr as Ctrl+Alt. AltGr types characters on many European
 * layouts, so a keydown with AltGraph held is a character, not a chord.
 */
export function matchesAccelerator(chord: KeyChord, ev: KeyboardEvent): boolean {
  if (ev.isComposing) return false;
  if (ev.code !== chord.code) return false;
  if (ev.ctrlKey !== chord.ctrl || ev.altKey !== chord.alt
    || ev.shiftKey !== chord.shift || ev.metaKey !== chord.meta) {
    return false;
  }
  return !ev.getModifierState?.('AltGraph');
}
