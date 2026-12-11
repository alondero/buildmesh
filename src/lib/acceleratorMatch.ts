export interface KeyChord {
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

export function matchesAccelerator(chord: KeyChord, ev: KeyboardEvent): boolean {
  if (ev.isComposing) return false;
  if (ev.code !== chord.code) return false;
  if (ev.ctrlKey !== chord.ctrl || ev.altKey !== chord.alt
    || ev.shiftKey !== chord.shift || ev.metaKey !== chord.meta) {
    return false;
  }
  return !ev.getModifierState?.('AltGraph');
}
