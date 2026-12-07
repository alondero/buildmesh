import { SERIALIZE_TO_IPC_FN } from '@tauri-apps/api/core';
import type { IpcCommandMetrics } from '../../types/generated/IpcCommandMetrics';

const REPORT_INTERVAL_MS = 10_000;
const SLOW_MS = 250;
const WARNING_INTERVAL_MS = 60_000;

type Measurements = Omit<
  IpcCommandMetrics,
  'command' | 'latency' | 'delivery_latency' | 'callback_latency' | 'post_callback_latency'
> & {
  latency: Map<number, number>;
  deliveryLatency: Map<number, number>;
  callbackLatency: Map<number, number>;
  postCallbackLatency: Map<number, number>;
};

export type IpcResponseSegments = {
  deliveryMs?: number;
  callbackMs?: number;
  postCallbackMs?: number;
};

function latencyBucket(elapsed: number): number {
  return elapsed <= 512 ? Math.ceil(elapsed) : 2 ** Math.min(31, Math.ceil(Math.log2(elapsed)));
}

function addLatency(map: Map<number, number>, elapsed: number | undefined): void {
  if (elapsed === undefined || !Number.isFinite(elapsed)) return;
  const bucket = latencyBucket(Math.max(0, elapsed));
  map.set(bucket, (map.get(bucket) ?? 0) + 1);
}

export class IpcMetrics {
  private commands = new Map<string, Measurements>();
  private lastWarning = new Map<string, number>();

  record(
    cmd: string,
    elapsed: number,
    now: number,
    failed: boolean,
    request: number,
    response: number,
    segments: IpcResponseSegments = {},
  ): boolean {
    let row = this.commands.get(cmd);
    if (!row) {
      row = {
        errors: 0,
        total_ms: 0,
        max_ms: 0,
        request_bytes: 0,
        response_bytes: 0,
        latency: new Map(),
        deliveryLatency: new Map(),
        callbackLatency: new Map(),
        postCallbackLatency: new Map(),
      };
      this.commands.set(cmd, row);
    }
    row.errors += Number(failed);
    row.total_ms += elapsed;
    row.max_ms = Math.max(row.max_ms, elapsed);
    row.request_bytes += request;
    row.response_bytes += response;
    addLatency(row.latency, elapsed);
    addLatency(row.deliveryLatency, segments.deliveryMs);
    addLatency(row.callbackLatency, segments.callbackMs);
    addLatency(row.postCallbackLatency, segments.postCallbackMs);

    if (elapsed <= SLOW_MS || now - (this.lastWarning.get(cmd) ?? -Infinity) < WARNING_INTERVAL_MS) {
      return false;
    }
    this.lastWarning.set(cmd, now);
    return true;
  }

  drain(): IpcCommandMetrics[] {
    const batch = Array.from(this.commands, ([command, row]) => {
      const { latency, deliveryLatency, callbackLatency, postCallbackLatency, ...measurements } = row;
      return {
        ...measurements,
        command,
        latency: [...latency],
        delivery_latency: [...deliveryLatency],
        callback_latency: [...callbackLatency],
        post_callback_latency: [...postCallbackLatency],
      };
    });
    this.commands.clear();
    return batch;
  }
}

function requestValue(_key: string, value: unknown): unknown {
  if (value instanceof Map) return Object.fromEntries(value);
  if (value instanceof Uint8Array) return Array.from(value);
  if (value instanceof ArrayBuffer) return Array.from(new Uint8Array(value));
  if (value && typeof value === 'object' && SERIALIZE_TO_IPC_FN in value) {
    return (value as { [SERIALIZE_TO_IPC_FN](): unknown })[SERIALIZE_TO_IPC_FN]();
  }
  return value;
}

export function payloadBytes(value: unknown, request = false): number {
  try {
    if (value === undefined) return 0;
    if (value instanceof ArrayBuffer || ArrayBuffer.isView(value)) return value.byteLength;
    const json = JSON.stringify(value, request ? requestValue : undefined);
    return json === undefined ? 0 : new TextEncoder().encode(json).length;
  } catch {
    return 0;
  }
}

export function scheduleIpcReports(metrics: IpcMetrics, report: (rows: IpcCommandMetrics[]) => void): () => void {
  const timer = window.setInterval(() => {
    const rows = metrics.drain();
    if (rows.length > 0) report(rows);
  }, REPORT_INTERVAL_MS);
  return () => window.clearInterval(timer);
}
