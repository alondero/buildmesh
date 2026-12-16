import { describe, expect, it } from 'vitest';
import {
  formatTerminalEchoLatencyStats,
  isPrintableTerminalKeyData,
  TerminalEchoLatencyTracker,
} from '../../src/lib/diagnostics/terminalEchoLatency';

describe('terminal echo latency tracker', () => {
  it('measures the first output 40 ms after a printable keystroke', () => {
    let now = 1_000;
    const tracker = new TerminalEchoLatencyTracker(() => now);

    tracker.recordKey(7, 'devin');
    now += 40;
    tracker.recordOutput(7);

    expect(tracker.readAndReset()).toEqual({
      count: 1,
      p50: 40,
      p90: 40,
      max: 40,
      harness: 'devin',
    });
  });

  it('does not count output without a preceding keystroke', () => {
    const tracker = new TerminalEchoLatencyTracker(() => 0);

    tracker.recordOutput(7);

    expect(tracker.readAndReset()).toEqual({
      count: 0,
      p50: 0,
      p90: 0,
      max: 0,
      harness: 'none',
    });
  });

  it('ignores output more than one second after the keystroke', () => {
    let now = 0;
    const tracker = new TerminalEchoLatencyTracker(() => now);

    tracker.recordKey(7, 'devin');
    now = 1_001;
    tracker.recordOutput(7);

    expect(tracker.readAndReset().count).toBe(0);
  });

  it('measures each pending printable key against the first output after it', () => {
    let now = 0;
    const tracker = new TerminalEchoLatencyTracker(() => now);

    tracker.recordKey(7, 'devin');
    now = 10;
    tracker.recordKey(7, 'devin');
    now = 40;
    tracker.recordOutput(7);

    const stats = tracker.readAndReset();
    expect(stats.count).toBe(2);
    expect(stats.p50).toBe(30);
    expect(stats.p90).toBe(40);
    expect(stats.max).toBe(40);
  });

  it('names the harness of the node with the most keys in the window', () => {
    let now = 0;
    const tracker = new TerminalEchoLatencyTracker(() => now);

    tracker.recordKey(1, 'devin');
    tracker.recordKey(2, 'claude');
    tracker.recordKey(2, 'claude');
    now = 20;
    tracker.recordOutput(1);

    expect(tracker.readAndReset().harness).toBe('claude');
  });

  it('marks a keyed node with an unresolved harness as unknown', () => {
    const tracker = new TerminalEchoLatencyTracker(() => 0);

    tracker.recordKey(7, null);

    expect(tracker.readAndReset().harness).toBe('unknown');
  });

  it('clears measured latencies and key counts between windows', () => {
    let now = 0;
    const tracker = new TerminalEchoLatencyTracker(() => now);

    tracker.recordKey(7, 'devin');
    now = 40;
    tracker.recordOutput(7);
    expect(tracker.readAndReset().count).toBe(1);

    expect(tracker.readAndReset()).toEqual({
      count: 0,
      p50: 0,
      p90: 0,
      max: 0,
      harness: 'none',
    });
  });
});

describe('printable terminal key data', () => {
  it.each([
    ['a', true],
    [' ', true],
    ['é', true],
    ['😀', true],
    ['\r', false],
    ['\t', false],
    ['\x1b[A', false],
    ['ab', false],
    ['', false],
  ])('classifies %j as printable=%s', (data, expected) => {
    expect(isPrintableTerminalKeyData(data)).toBe(expected);
  });
});

describe('terminal echo latency formatting', () => {
  it('uses the RENDER_DIAG numeric block shape', () => {
    expect(formatTerminalEchoLatencyStats({
      count: 1,
      p50: 40,
      p90: 40,
      max: 40,
      harness: 'devin',
    })).toBe('n:1/p50:40/p90:40/max:40');
  });
});
