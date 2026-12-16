import { describe, expect, it } from "vitest";
import {
  composePaste,
  ImeTextStream,
  terminalKeyBytes,
  type TerminalInputModes,
} from "../../src/mobile/terminalInput";

const normal: TerminalInputModes = { applicationCursorKeys: false, bracketedPaste: false };
const applicationCursor: TerminalInputModes = { applicationCursorKeys: true, bracketedPaste: false };
const bracketed: TerminalInputModes = { applicationCursorKeys: false, bracketedPaste: true };

describe("mobile terminal key bytes", () => {
  it("maps editing keys to terminal sequences", () => {
    expect(terminalKeyBytes("Backspace", { modes: normal })).toBe("\x7f");
    expect(terminalKeyBytes("Delete", { modes: normal })).toBe("\x1b[3~");
    expect(terminalKeyBytes("Enter", { modes: normal })).toBe("\r");
    expect(terminalKeyBytes("Tab", { modes: normal })).toBe("\t");
    expect(terminalKeyBytes("Tab", { shift: true, modes: normal })).toBe("\x1b[Z");
    expect(terminalKeyBytes("Escape", { modes: normal })).toBe("\x1b");
    expect(terminalKeyBytes("PageUp", { modes: normal })).toBe("\x1b[5~");
    expect(terminalKeyBytes("PageDown", { modes: normal })).toBe("\x1b[6~");
  });

  it("follows the terminal cursor-key mode", () => {
    expect(terminalKeyBytes("ArrowUp", { modes: normal })).toBe("\x1b[A");
    expect(terminalKeyBytes("ArrowDown", { modes: normal })).toBe("\x1b[B");
    expect(terminalKeyBytes("ArrowRight", { modes: normal })).toBe("\x1b[C");
    expect(terminalKeyBytes("ArrowLeft", { modes: normal })).toBe("\x1b[D");
    expect(terminalKeyBytes("Home", { modes: normal })).toBe("\x1b[H");
    expect(terminalKeyBytes("End", { modes: normal })).toBe("\x1b[F");
    expect(terminalKeyBytes("ArrowUp", { modes: applicationCursor })).toBe("\x1bOA");
    expect(terminalKeyBytes("ArrowLeft", { modes: applicationCursor })).toBe("\x1bOD");
    expect(terminalKeyBytes("Home", { modes: applicationCursor })).toBe("\x1bOH");
  });

  it("carries modifiers in xterm encoding", () => {
    expect(terminalKeyBytes("ArrowLeft", { ctrl: true, modes: normal })).toBe("\x1b[1;5D");
    expect(terminalKeyBytes("ArrowUp", { shift: true, modes: applicationCursor })).toBe("\x1b[1;2A");
    expect(terminalKeyBytes("ArrowRight", { alt: true, modes: normal })).toBe("\x1b[1;3C");
    expect(terminalKeyBytes("Delete", { ctrl: true, modes: normal })).toBe("\x1b[3;5~");
  });

  it("maps control and alt chords without owning system keys", () => {
    expect(terminalKeyBytes("c", { ctrl: true, modes: normal })).toBe("\x03");
    expect(terminalKeyBytes("C", { ctrl: true, shift: true, modes: normal })).toBe("\x03");
    expect(terminalKeyBytes("[", { ctrl: true, modes: normal })).toBe("\x1b");
    expect(terminalKeyBytes(" ", { ctrl: true, modes: normal })).toBe("\x00");
    expect(terminalKeyBytes("b", { alt: true, modes: normal })).toBe("\x1bb");
    expect(terminalKeyBytes("Backspace", { alt: true, modes: normal })).toBe("\x1b\x7f");
    expect(terminalKeyBytes("Backspace", { ctrl: true, modes: normal })).toBe("\b");
    expect(terminalKeyBytes("Enter", { alt: true, modes: normal })).toBe("\x1b\r");
    expect(terminalKeyBytes("Shift", { modes: normal })).toBeNull();
  });
});

describe("mobile terminal IME stream", () => {
  it("commits text as typed and normalizes newlines", () => {
    const stream = new ImeTextStream();
    expect(stream.commit("/")).toBe("/");
    expect(stream.commit("s")).toBe("s");
    expect(stream.commit("\n")).toBe("\r");
    expect(stream.commit("a\r\nb")).toBe("a\rb");
  });

  it("streams only the difference from a held-back word", () => {
    const stream = new ImeTextStream();
    expect(stream.setComposing("/")).toBe("/");
    expect(stream.setComposing("/s")).toBe("s");
    expect(stream.setComposing("/sk")).toBe("k");
    expect(stream.setComposing("/ship")).toBe("\x7fhip");
    expect(stream.setComposing("/skill")).toBe("\x7f\x7f\x7fkill");
    expect(stream.commit("/skill")).toBe("");
    expect(stream.commit(" ")).toBe(" ");
    expect(stream.setComposing("o")).toBe("o");
    expect(stream.finishComposing()).toBe("");
    expect(stream.setComposing("k")).toBe("k");
  });

  it("erases whole code points inside composed text", () => {
    const stream = new ImeTextStream();
    expect(stream.setComposing("✓😀")).toBe("✓😀");
    expect(stream.setComposing("✓")).toBe("\x7f");
    expect(stream.deleteBefore(2)).toBe("\x7f\x7f");
    expect(stream.setComposing("")).toBe("");
  });
});

describe("mobile terminal compose paste", () => {
  it("normalizes pasted newlines and uses bracketed paste when active", () => {
    expect(composePaste("fix the build", normal)).toBe("fix the build");
    expect(composePaste("line one\nline two", normal)).toBe("line one\rline two");
    expect(composePaste("line one\r\nline two", bracketed)).toBe("\x1b[200~line one\rline two\x1b[201~");
    expect(composePaste("one line", bracketed)).toBe("\x1b[200~one line\x1b[201~");
  });
});
