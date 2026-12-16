export interface TerminalInputModes {
  applicationCursorKeys: boolean;
  bracketedPaste: boolean;
}

export interface TerminalKeyOptions {
  shift?: boolean;
  ctrl?: boolean;
  alt?: boolean;
  modes: TerminalInputModes;
}

const ESC = "\x1b";
const DEL = "\x7f";

export const COMPOSE_SUBMIT_GAP_MS = 1000;

export function readTerminalModes(term: {
  modes?: {
    applicationCursorKeysMode?: boolean;
    bracketedPasteMode?: boolean;
  };
} | null): TerminalInputModes {
  return {
    applicationCursorKeys: term?.modes?.applicationCursorKeysMode ?? false,
    bracketedPaste: term?.modes?.bracketedPasteMode ?? false,
  };
}

function carriageReturns(text: string): string {
  return text.replace(/\r\n/g, "\r").replace(/\n/g, "\r");
}

function printable(key: string, ctrl: boolean): string | null {
  if (key.length !== 1) return null;
  if (!ctrl) return key;
  const code = key.charCodeAt(0);
  let control: number | null = null;
  if (code >= 97 && code <= 122) control = code - 96;
  else if (code >= 65 && code <= 90) control = code - 64;
  else if (key === " " || key === "@" || key === "2") control = 0;
  else if (key === "[" || key === "3") control = 27;
  else if (key === "\\" || key === "4") control = 28;
  else if (key === "]" || key === "5") control = 29;
  else if (key === "^" || key === "6") control = 30;
  else if (key === "_" || key === "/" || key === "7") control = 31;
  else if (key === "?" || key === "8") control = 127;
  return control === null ? key : String.fromCharCode(control);
}

export function terminalKeyBytes(key: string, options: TerminalKeyOptions): string | null {
  const shift = options.shift ?? false;
  const ctrl = options.ctrl ?? false;
  const alt = options.alt ?? false;
  const modifier = 1 + (shift ? 1 : 0) + (alt ? 2 : 0) + (ctrl ? 4 : 0);
  const meta = alt ? ESC : "";
  const cursor = (final: string) => {
    if (modifier > 1) return `${ESC}[1;${modifier}${final}`;
    if (options.modes.applicationCursorKeys) return `${ESC}O${final}`;
    return `${ESC}[${final}`;
  };
  const tilde = (number: number) => modifier > 1 ? `${ESC}[${number};${modifier}~` : `${ESC}[${number}~`;
  switch (key) {
    case "ArrowUp": return cursor("A");
    case "ArrowDown": return cursor("B");
    case "ArrowRight": return cursor("C");
    case "ArrowLeft": return cursor("D");
    case "Home": return cursor("H");
    case "End": return cursor("F");
    case "Insert": return tilde(2);
    case "Delete": return tilde(3);
    case "PageUp": return tilde(5);
    case "PageDown": return tilde(6);
    case "Backspace": return meta + (ctrl ? "\b" : DEL);
    case "Enter": return `${meta}\r`;
    case "Tab": return shift ? `${ESC}[Z` : `${meta}\t`;
    case "Escape": return ESC;
    default: {
      const text = printable(key, ctrl);
      return text === null ? null : meta + text;
    }
  }
}

function codePoints(text: string): string[] {
  return Array.from(text);
}

function sliceCodePoints(text: string, start: number, end?: number): string {
  return codePoints(text).slice(start, end).join("");
}

export class ImeTextStream {
  private composing = "";

  setComposing(text: string): string {
    const next = carriageReturns(text);
    const out = this.replaceComposing(next);
    this.composing = next;
    return out;
  }

  commit(text: string): string {
    const out = this.replaceComposing(carriageReturns(text));
    this.composing = "";
    return out;
  }

  finishComposing(): string {
    this.composing = "";
    return "";
  }

  deleteBefore(count: number): string {
    if (count <= 0) return "";
    const points = codePoints(this.composing);
    const kept = Math.max(points.length - count, 0);
    this.composing = sliceCodePoints(this.composing, 0, kept);
    return DEL.repeat(count);
  }

  private replaceComposing(next: string): string {
    const previousPoints = codePoints(this.composing);
    const nextPoints = codePoints(next);
    let shared = 0;
    while (shared < previousPoints.length && shared < nextPoints.length && previousPoints[shared] === nextPoints[shared]) shared++;
    return DEL.repeat(previousPoints.length - shared) + nextPoints.slice(shared).join("");
  }
}

export function composePaste(text: string, modes: TerminalInputModes): string {
  const body = carriageReturns(text);
  return modes.bracketedPaste ? `${ESC}[200~${body}${ESC}[201~` : body;
}
