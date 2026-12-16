import { describe, it, expect, vi, beforeEach } from 'vitest';
import {
  TerminalWriter,
  INTERACTIVE_FAST_PATH_BYTES,
  INTERACTIVE_INPUT_WINDOW_MS,
} from '../../src/components/Terminal/TerminalWriter';

describe('TerminalWriter recent-input fast path (issue #3230)', () => {
  let writer: TerminalWriter;
  let scheduledCallbacks: (() => void)[];
  let now: number;

  beforeEach(() => {
    scheduledCallbacks = [];
    now = 1000;
    writer = new TerminalWriter(
      (cb) => scheduledCallbacks.push(cb),
      () => {},
      () => now,
    );
  });

  function flush() {
    const cbs = [...scheduledCallbacks];
    scheduledCallbacks.length = 0;
    cbs.forEach((cb) => cb());
  }

  it('writes a 52-byte echo directly after a recorded keystroke', () => {
    const writeFn = vi.fn();
    writer.register(1, writeFn);
    writer.recordInput(1);
    const echo = 'x'.repeat(52);
    writer.append(1, echo);
    expect(writeFn).toHaveBeenCalledExactlyOnceWith(echo);
    expect(scheduledCallbacks).toHaveLength(0);
  });

  it('schedules the same 52-byte payload without recent keyboard input', () => {
    const writeFn = vi.fn();
    writer.register(1, writeFn);
    const echo = 'x'.repeat(52);
    writer.append(1, echo);
    expect(writeFn).not.toHaveBeenCalled();
    expect(scheduledCallbacks).toHaveLength(1);
    flush();
    expect(writeFn).toHaveBeenCalledExactlyOnceWith(echo);
  });

  it('schedules the 52-byte payload while a frame is already requested', () => {
    const writeFn = vi.fn();
    writer.register(1, writeFn);
    const bulk = 'b'.repeat(INTERACTIVE_FAST_PATH_BYTES + 1);
    writer.append(1, bulk);
    writer.recordInput(1);
    const echo = 'x'.repeat(52);
    writer.append(1, echo);
    expect(writeFn).not.toHaveBeenCalled();
    expect(scheduledCallbacks).toHaveLength(1);
    flush();
    expect(writeFn).toHaveBeenCalledExactlyOnceWith(bulk + echo);
  });

  it('accepts a 2 KiB payload inside the recent-input window', () => {
    const writeFn = vi.fn();
    writer.register(1, writeFn);
    writer.recordInput(1);
    now += INTERACTIVE_INPUT_WINDOW_MS;
    const echo = 'x'.repeat(INTERACTIVE_FAST_PATH_BYTES);
    writer.append(1, echo);
    expect(writeFn).toHaveBeenCalledExactlyOnceWith(echo);
    expect(scheduledCallbacks).toHaveLength(0);
  });

  it('schedules a payload after the recent-input window expires', () => {
    const writeFn = vi.fn();
    writer.register(1, writeFn);
    writer.recordInput(1);
    now += INTERACTIVE_INPUT_WINDOW_MS + 1;
    const echo = 'x'.repeat(52);
    writer.append(1, echo);
    expect(writeFn).not.toHaveBeenCalled();
    expect(scheduledCallbacks).toHaveLength(1);
    flush();
    expect(writeFn).toHaveBeenCalledExactlyOnceWith(echo);
  });

  it('schedules a payload over 2 KiB even after a recorded keystroke', () => {
    const writeFn = vi.fn();
    writer.register(1, writeFn);
    writer.recordInput(1);
    const echo = 'x'.repeat(INTERACTIVE_FAST_PATH_BYTES + 1);
    writer.append(1, echo);
    expect(writeFn).not.toHaveBeenCalled();
    expect(scheduledCallbacks).toHaveLength(1);
    flush();
    expect(writeFn).toHaveBeenCalledExactlyOnceWith(echo);
  });

  it('coalesces a stream of payloads up to 2 KiB without keyboard input into one write per frame', () => {
    const writeFn = vi.fn();
    writer.register(1, writeFn);
    const chunks = Array.from({ length: 20 }, (_, i) =>
      `chunk-${String(i).padStart(2, '0')}-${'x'.repeat(INTERACTIVE_FAST_PATH_BYTES - 9)}`,
    );
    for (const chunk of chunks) writer.append(1, chunk);
    expect(writeFn).not.toHaveBeenCalled();
    expect(scheduledCallbacks).toHaveLength(1);
    flush();
    expect(writeFn).toHaveBeenCalledExactlyOnceWith(chunks.join(''));
  });

  it('still defers incomplete UTF-8 bytes after a recorded keystroke', () => {
    const writeFn = vi.fn();
    writer.register(1, writeFn);
    writer.recordInput(1);
    writer.append(1, new Uint8Array([0xe2, 0x96]));
    expect(writeFn).not.toHaveBeenCalled();
    expect(scheduledCallbacks).toHaveLength(1);
  });
});
