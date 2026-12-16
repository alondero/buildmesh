import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { IDLE_ROOT_ATTRIBUTE } from '../../src/lib/idleAnimationGate';
import {
  TerminalWriter,
  HIDDEN_FLUSH_INTERVAL_MS,
  MAX_FLUSH_BYTES,
  MAX_INFLIGHT_WRITES,
  type TerminalWriteData,
} from '../../src/components/Terminal/TerminalWriter';

describe('TerminalWriter output cadence policy', () => {
  let writer: TerminalWriter;
  let visibleCallbacks: (() => void)[];
  let hiddenCallbacks: (() => void)[];

  beforeEach(() => {
    document.documentElement.removeAttribute(IDLE_ROOT_ATTRIBUTE);
    visibleCallbacks = [];
    hiddenCallbacks = [];
    writer = new TerminalWriter(
      (cb) => visibleCallbacks.push(cb),
      (cb) => hiddenCallbacks.push(cb),
    );
  });

  afterEach(() => {
    writer.destroy();
    document.documentElement.removeAttribute(IDLE_ROOT_ATTRIBUTE);
  });

  function flushVisible() {
    const callbacks = [...visibleCallbacks];
    visibleCallbacks.length = 0;
    callbacks.forEach(cb => cb());
  }

  function runHiddenHeartbeat() {
    const callbacks = [...hiddenCallbacks];
    hiddenCallbacks.length = 0;
    callbacks.forEach(cb => cb());
  }

  function completionSink() {
    const calls: TerminalWriteData[] = [];
    const completions: (() => void)[] = [];
    const fn = (data: TerminalWriteData, done?: () => void) => {
      calls.push(data);
      if (done) completions.push(done);
    };
    return {
      fn,
      calls,
      completeAll() {
        while (completions.length > 0) completions.shift()!();
      },
    };
  }

  function payloadText(data: TerminalWriteData): string {
    return typeof data === 'string' ? data : new TextDecoder().decode(data);
  }

  it('coalesces a hidden spinner stream into far fewer xterm writes than a visible stream without reordering it', () => {
    const visibleWrite = vi.fn();
    const hiddenWrite = vi.fn();
    writer.register(1, visibleWrite);
    writer.register(2, hiddenWrite);
    writer.setAttached(2, false);

    const frame = (i: number) =>
      `\x1b[?2026h\x1b[Hframe-${i}-${'x'.repeat(40)}\x1b[?2026l`;
    const frames = 12;
    const hiddenFrames: string[] = [];
    for (let i = 0; i < frames; i++) {
      writer.append(1, frame(i));
      flushVisible();
      writer.append(2, frame(i));
      hiddenFrames.push(frame(i));
    }

    expect(visibleWrite).toHaveBeenCalledTimes(frames);
    expect(hiddenWrite).not.toHaveBeenCalled();
    expect(hiddenCallbacks).toHaveLength(1);

    runHiddenHeartbeat();
    expect(hiddenWrite).toHaveBeenCalledTimes(1);
    expect(hiddenWrite.mock.calls[0][0]).toBe(hiddenFrames.join(''));
  });

  it('delivers terminal queries hidden in output order instead of dropping them', () => {
    const writeFn = vi.fn();
    writer.register(1, writeFn);
    writer.setAttached(1, false);
    const before = 'prompt-before';
    const deviceStatusReport = '\x1b[6n';
    const after = 'prompt-after';

    writer.append(1, before);
    writer.append(1, deviceStatusReport);
    writer.append(1, after);
    expect(writeFn).not.toHaveBeenCalled();

    runHiddenHeartbeat();
    expect(writeFn).toHaveBeenCalledTimes(1);
    expect(writeFn.mock.calls[0][0]).toBe(before + deviceStatusReport + after);
  });

  it('keeps completion-aware backpressure on the hidden heartbeat', () => {
    const sink = completionSink();
    writer.register(1, sink.fn, { completionAware: true });
    writer.setAttached(1, false);
    const block = 'b'.repeat(4096);

    for (let beat = 0; beat < MAX_INFLIGHT_WRITES + 3; beat++) {
      writer.append(1, block);
      runHiddenHeartbeat();
    }

    expect(sink.calls).toHaveLength(MAX_INFLIGHT_WRITES);
    expect(writer.inFlightWrites(1)).toBe(MAX_INFLIGHT_WRITES);
    expect(writer.queuedChunks(1)).toBeGreaterThan(0);
    expect(visibleCallbacks).toHaveLength(0);

    sink.completeAll();
    expect(visibleCallbacks).toHaveLength(0);
    expect(hiddenCallbacks).toHaveLength(1);
    runHiddenHeartbeat();
    expect(sink.calls.length).toBeGreaterThan(MAX_INFLIGHT_WRITES);
  });

  it('drains a large reattach backlog in bounded parse payloads without losing order', () => {
    const sink = completionSink();
    writer.register(1, sink.fn, { completionAware: true });
    writer.setAttached(1, false);

    const chunks = Array.from({ length: 80 }, (_, i) =>
      `chunk-${String(i).padStart(3, '0')}-${'x'.repeat(8 * 1024)}`,
    );
    const expected = chunks.join('');
    chunks.forEach(chunk => writer.append(1, chunk));

    writer.setAttached(1, true);
    flushVisible();

    expect(sink.calls).toHaveLength(1);
    expect(payloadText(sink.calls[0]).length).toBeLessThanOrEqual(MAX_FLUSH_BYTES);
    expect(writer.queuedChunks(1)).toBeGreaterThan(0);

    let iterations = 0;
    while (writer.queuedChunks(1) > 0 && iterations < 100) {
      sink.completeAll();
      flushVisible();
      iterations++;
    }

    expect(iterations).toBeLessThan(100);
    expect(writer.queuedChunks(1)).toBe(0);
    expect(sink.calls.every(call => payloadText(call).length <= MAX_FLUSH_BYTES)).toBe(true);
    expect(sink.calls.map(payloadText).join('')).toBe(expected);
  });

  it('caps an attached terminal to one coalesced flush per idle interval without rAF', () => {
    document.documentElement.setAttribute(IDLE_ROOT_ATTRIBUTE, 'true');
    const write = vi.fn();
    writer.register(1, write);
    const firstBatch = Array.from({ length: 5 }, (_, i) => `\x1b[Hframe-0-${i}`);
    const expectedWrites = Math.ceil(1000 / HIDDEN_FLUSH_INTERVAL_MS);

    firstBatch.forEach(frame => writer.append(1, frame));
    expect(visibleCallbacks).toHaveLength(0);
    expect(hiddenCallbacks).toHaveLength(1);
    runHiddenHeartbeat();
    expect(write).toHaveBeenCalledTimes(1);
    expect(write.mock.calls[0][0]).toBe(firstBatch.join(''));

    for (let batch = 1; batch < expectedWrites; batch++) {
      for (let frame = 0; frame < 5; frame++) {
        writer.append(1, `\x1b[Hframe-${batch}-${frame}`);
      }
      runHiddenHeartbeat();
    }

    expect(write).toHaveBeenCalledTimes(expectedWrites);
    expect(write.mock.calls.length).toBeLessThanOrEqual(expectedWrites);
    expect(visibleCallbacks).toHaveLength(0);
  });

  it('restores rAF scheduling and flushes the backlog when the idle attribute is removed', async () => {
    document.documentElement.setAttribute(IDLE_ROOT_ATTRIBUTE, 'true');
    const write = vi.fn();
    writer.register(1, write);
    writer.append(1, 'one');
    writer.append(1, 'two');
    expect(visibleCallbacks).toHaveLength(0);
    expect(hiddenCallbacks).toHaveLength(1);

    document.documentElement.removeAttribute(IDLE_ROOT_ATTRIBUTE);

    await vi.waitFor(() => expect(visibleCallbacks).toHaveLength(1));
    expect(write).not.toHaveBeenCalled();
    flushVisible();
    expect(write).toHaveBeenCalledTimes(1);
    expect(write.mock.calls[0][0]).toBe('onetwo');

    writer.append(1, 'three');
    expect(visibleCallbacks).toHaveLength(1);
    flushVisible();
    expect(write).toHaveBeenCalledTimes(2);
    expect(write.mock.calls[1][0]).toBe('three');

    runHiddenHeartbeat();
    expect(write).toHaveBeenCalledTimes(2);
  });

  it('keeps the interactive fast path immediate while the window is idle', () => {
    document.documentElement.setAttribute(IDLE_ROOT_ATTRIBUTE, 'true');
    const write = vi.fn();
    writer.register(1, write);
    writer.recordInput(1);

    writer.append(1, 'x');

    expect(write).toHaveBeenCalledTimes(1);
    expect(write.mock.calls[0][0]).toBe('x');
    expect(visibleCallbacks).toHaveLength(0);
    expect(hiddenCallbacks).toHaveLength(0);
  });
});
