import { SERIALIZE_TO_IPC_FN } from '@tauri-apps/api/core';
import type { IpcCommandMetrics } from '../../types/generated/IpcCommandMetrics';

const REPORT_INTERVAL_MS = 10_000;
const SLOW_MS = 250;
const WARNING_INTERVAL_MS = 60_000;

export const PAYLOAD_SAMPLE_INTERVAL = 16;

type Measurements = Omit<
  IpcCommandMetrics,
  | 'command'
  | 'latency'
  | 'delivery_latency'
  | 'callback_latency'
  | 'post_callback_latency'
  | 'request_bytes'
  | 'response_bytes'
> & {
  latency: Map<number, number>;
  deliveryLatency: Map<number, number>;
  callbackLatency: Map<number, number>;
  postCallbackLatency: Map<number, number>;
  calls: number;
  byteSamples: number;
  measuredRequestBytes: number;
  measuredResponseBytes: number;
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
  private payloadSampleCounts = new Map<string, number>();

  takePayloadSample(cmd: string): boolean {
    const count = this.payloadSampleCounts.get(cmd) ?? 0;
    this.payloadSampleCounts.set(cmd, count + 1);
    return count % PAYLOAD_SAMPLE_INTERVAL === 0;
  }

  record(
    cmd: string,
    elapsed: number,
    now: number,
    failed: boolean,
    request: number,
    response: number,
    segments: IpcResponseSegments = {},
    sampled = true,
  ): boolean {
    let row = this.commands.get(cmd);
    if (!row) {
      row = {
        errors: 0,
        total_ms: 0,
        max_ms: 0,
        calls: 0,
        byteSamples: 0,
        measuredRequestBytes: 0,
        measuredResponseBytes: 0,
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
    row.calls += 1;
    if (sampled) {
      row.byteSamples += 1;
      row.measuredRequestBytes += request;
      row.measuredResponseBytes += response;
    }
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
      const {
        latency,
        deliveryLatency,
        callbackLatency,
        postCallbackLatency,
        calls,
        byteSamples,
        measuredRequestBytes,
        measuredResponseBytes,
        ...measurements
      } = row;
      const scale = byteSamples > 0 ? calls / byteSamples : 0;
      return {
        ...measurements,
        command,
        latency: [...latency],
        delivery_latency: [...deliveryLatency],
        callback_latency: [...callbackLatency],
        post_callback_latency: [...postCallbackLatency],
        request_bytes: Math.round(measuredRequestBytes * scale),
        response_bytes: Math.round(measuredResponseBytes * scale),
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

function utf8ByteLength(text: string): number {
  let bytes = 0;
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i);
    if (code < 0x80) {
      bytes += 1;
    } else if (code < 0x800) {
      bytes += 2;
    } else if (code >= 0xd800 && code <= 0xdbff && i + 1 < text.length) {
      const next = text.charCodeAt(i + 1);
      if (next >= 0xdc00 && next <= 0xdfff) {
        bytes += 4;
        i += 1;
      } else {
        bytes += 3;
      }
    } else {
      bytes += 3;
    }
  }
  return bytes;
}

export function payloadBytes(value: unknown, request = false): number {
  try {
    if (value === undefined) return 0;
    if (value instanceof ArrayBuffer || ArrayBuffer.isView(value)) return value.byteLength;
    const json = JSON.stringify(value, request ? requestValue : undefined);
    return json === undefined ? 0 : utf8ByteLength(json);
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
