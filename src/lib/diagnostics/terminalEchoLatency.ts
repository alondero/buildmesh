export const TERMINAL_ECHO_TIMEOUT_MS = 1_000;
const MAX_RETAINED_ECHO_SAMPLES = 4_096;

export interface TerminalEchoLatencyStats {
  count: number;
  p50: number;
  p90: number;
  max: number;
  harness: string;
}

interface PendingKey {
  at: number;
}

interface KeyWindow {
  count: number;
  harness: string | null;
}

function round(value: number): number {
  return Math.round(value * 100) / 100;
}

function nearestRank(sorted: readonly number[], fraction: number): number {
  if (sorted.length === 0) return 0;
  const index = Math.min(sorted.length - 1, Math.max(0, Math.ceil(sorted.length * fraction) - 1));
  return sorted[index];
}

function prunePending(keys: PendingKey[], at: number, timeoutMs: number): void {
  let expired = 0;
  while (expired < keys.length && at - keys[expired].at > timeoutMs) expired += 1;
  if (expired > 0) keys.splice(0, expired);
}

export function isPrintableTerminalKeyData(data: string): boolean {
  const chars = [...data];
  if (chars.length !== 1) return false;
  const codePoint = chars[0].codePointAt(0);
  if (codePoint === undefined) return false;
  return codePoint >= 0x20 && codePoint !== 0x7f && !(codePoint >= 0xd800 && codePoint <= 0xdfff);
}

export class TerminalEchoLatencyTracker {
  private readonly pending = new Map<number, PendingKey[]>();
  private readonly keyWindows = new Map<number, KeyWindow>();
  private readonly latencies: number[] = [];
  private observed = 0;

  constructor(
    private readonly now: () => number = () => performance.now(),
    private readonly timeoutMs = TERMINAL_ECHO_TIMEOUT_MS,
  ) {}

  recordKey(nodeId: number, harness?: string | null): void {
    const at = this.now();
    const keys = this.pending.get(nodeId) ?? [];
    prunePending(keys, at, this.timeoutMs);
    keys.push({ at });
    this.pending.set(nodeId, keys);

    const window = this.keyWindows.get(nodeId) ?? { count: 0, harness: null };
    window.count += 1;
    if (harness) window.harness = harness;
    this.keyWindows.set(nodeId, window);
  }

  recordOutput(nodeId: number): void {
    const at = this.now();
    const keys = this.pending.get(nodeId);
    if (!keys || keys.length === 0) return;
    prunePending(keys, at, this.timeoutMs);
    for (const key of keys) this.pushLatency(at - key.at);
    keys.length = 0;
    this.pending.delete(nodeId);
  }

  readAndReset(): TerminalEchoLatencyStats {
    const at = this.now();
    for (const [nodeId, keys] of this.pending) {
      prunePending(keys, at, this.timeoutMs);
      if (keys.length === 0) this.pending.delete(nodeId);
    }

    const sorted = [...this.latencies].sort((a, b) => a - b);
    let topHarness: string | null = null;
    let topCount = 0;
    for (const window of this.keyWindows.values()) {
      if (window.count > topCount) {
        topCount = window.count;
        topHarness = window.harness;
      }
    }

    const result = {
      count: this.observed,
      p50: nearestRank(sorted, 0.5),
      p90: nearestRank(sorted, 0.9),
      max: sorted.length === 0 ? 0 : sorted[sorted.length - 1],
      harness: topCount > 0 ? (topHarness ?? 'unknown') : 'none',
    };

    this.latencies.length = 0;
    this.observed = 0;
    this.keyWindows.clear();
    return result;
  }

  reset(): void {
    this.pending.clear();
    this.keyWindows.clear();
    this.latencies.length = 0;
    this.observed = 0;
  }

  private pushLatency(latencyMs: number): void {
    this.observed += 1;
    this.latencies.push(latencyMs);
    if (this.latencies.length > MAX_RETAINED_ECHO_SAMPLES) {
      this.latencies.splice(0, this.latencies.length - MAX_RETAINED_ECHO_SAMPLES);
    }
  }
}

export const terminalEchoLatencyTracker = new TerminalEchoLatencyTracker();

export function recordTerminalEchoKey(nodeId: number, harness?: string | null): void {
  terminalEchoLatencyTracker.recordKey(nodeId, harness);
}

export function recordTerminalEchoOutput(nodeId: number): void {
  terminalEchoLatencyTracker.recordOutput(nodeId);
}

export function readAndResetTerminalEchoLatency(): TerminalEchoLatencyStats {
  return terminalEchoLatencyTracker.readAndReset();
}

export function resetTerminalEchoLatencyForTests(): void {
  terminalEchoLatencyTracker.reset();
}

export function formatTerminalEchoLatencyStats(stats: TerminalEchoLatencyStats): string {
  return [
    `n:${stats.count}`,
    `p50:${round(stats.p50)}`,
    `p90:${round(stats.p90)}`,
    `max:${round(stats.max)}`,
  ].join('/');
}
