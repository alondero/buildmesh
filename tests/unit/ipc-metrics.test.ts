import { afterEach, describe, expect, it, vi } from 'vitest';
import { invoke } from '@tauri-apps/api/core';
import { IpcMetrics, PAYLOAD_SAMPLE_INTERVAL, payloadBytes, scheduleIpcReports } from '../../src/lib/diagnostics/ipcMetrics';
import { startIpcMetrics } from '../../src/lib/tauri/app';
import { _invoke } from '../../src/lib/tauri/_invoke';

vi.mock('@tauri-apps/api/core', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@tauri-apps/api/core')>();
  return { ...actual, invoke: vi.fn(async () => null) };
});
vi.mock('../../src/lib/tauri/webview', () => ({ isTauriRuntime: () => true }));

describe('IPC diagnostics', () => {
  afterEach(() => vi.useRealTimers());

  it('batches per-command measurements and resets the reporting window', () => {
    vi.useFakeTimers();
    const metrics = new IpcMetrics();
    const report = vi.fn();
    const stop = scheduleIpcReports(metrics, report);
    metrics.record('poll', 2.1, 10, false, 12, 25);
    metrics.record('poll', 2.9, 20, true, 13, 14);
    metrics.record('fetch', 701, 800, false, 44, 55);

    vi.advanceTimersByTime(9_999);
    expect(report).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    expect(report).toHaveBeenCalledWith([
      { command: 'poll', latency: [[3, 2]], delivery_latency: [], callback_latency: [], post_callback_latency: [], errors: 1, total_ms: 5, max_ms: 2.9, request_bytes: 25, response_bytes: 39 },
      { command: 'fetch', latency: [[1024, 1]], delivery_latency: [], callback_latency: [], post_callback_latency: [], errors: 0, total_ms: 701, max_ms: 701, request_bytes: 44, response_bytes: 55 },
    ]);
    vi.advanceTimersByTime(10_000);
    expect(report).toHaveBeenCalledTimes(1);
    stop();
  });

  it('warns strictly above 250 ms and applies independent cooldowns per command', () => {
    const metrics = new IpcMetrics();
    expect(metrics.record('poll', 250, 1_000, false, 0, 0)).toBe(false);
    expect(metrics.record('poll', 250.1, 1_001, false, 0, 0)).toBe(true);
    metrics.drain();
    expect(metrics.record('poll', 300, 61_000, true, 0, 0)).toBe(false);
    expect(metrics.record('other', 300, 61_000, true, 0, 0)).toBe(true);
    expect(metrics.record('poll', 300, 61_001, true, 0, 0)).toBe(true);
  });

  it('counts UTF-8 and binary payloads and ignores values without a wire representation', () => {
    expect(payloadBytes({ x: 'é' })).toBe(10);
    expect(payloadBytes(new Uint8Array(42))).toBe(42);
    expect(payloadBytes(undefined)).toBe(0);
    expect(payloadBytes({ bytes: new Uint8Array([1, 255]), map: new Map([['key', 1]]) }, true))
      .toBe('{"bytes":[1,255],"map":{"key":1}}'.length);
    const circular: Record<string, unknown> = {};
    circular.self = circular;
    expect(payloadBytes(circular)).toBe(0);
  });

  it('counts multibyte, escaped, and surrogate content at its UTF-8 JSON length', () => {
    expect(payloadBytes({ x: '😀' })).toBe(12);
    expect(payloadBytes('a\nb')).toBe(6);
    expect(payloadBytes('\ud800')).toBe(8);
  });

  it('samples the first call per command and then every PAYLOAD_SAMPLE_INTERVAL-th', () => {
    const metrics = new IpcMetrics();
    const sampledAt: number[] = [];
    for (let call = 1; call <= PAYLOAD_SAMPLE_INTERVAL * 2 + 1; call++) {
      if (metrics.takePayloadSample('poll')) sampledAt.push(call);
    }
    expect(sampledAt).toEqual([1, PAYLOAD_SAMPLE_INTERVAL + 1, PAYLOAD_SAMPLE_INTERVAL * 2 + 1]);
    expect(metrics.takePayloadSample('fetch')).toBe(true);
    expect(metrics.takePayloadSample('fetch')).toBe(false);
  });

  it('scales sampled payload bytes by the window call-to-sample ratio at drain', () => {
    const metrics = new IpcMetrics();
    metrics.record('poll', 1, 0, false, 100, 200, {}, true);
    metrics.record('poll', 1, 1, false, 0, 0, {}, false);
    metrics.record('poll', 1, 2, false, 0, 0, {}, false);
    metrics.record('poll', 1, 3, false, 0, 0, {}, false);
    metrics.record('rare', 1, 4, false, 0, 0, {}, false);
    const rows = metrics.drain();
    expect(rows).toContainEqual(expect.objectContaining({
      command: 'poll', request_bytes: 400, response_bytes: 800,
    }));
    expect(rows).toContainEqual(expect.objectContaining({
      command: 'rare', request_bytes: 0, response_bytes: 0,
    }));
  });

  it('reports the empty Tauri request body while preserving the no-argument invoke', async () => {
    vi.useFakeTimers();
    startIpcMetrics();
    await expect(_invoke('list_pending_worktree_removals')).resolves.toBeNull();
    expect(invoke).toHaveBeenCalledWith('list_pending_worktree_removals', undefined, {
      headers: expect.objectContaining({ 'x-buildmesh-ipc-sent-ms': expect.stringMatching(/^\d+$/) }),
    });
    vi.advanceTimersByTime(10_000);
    expect(invoke).toHaveBeenCalledWith('report_ipc_metrics', {
      rows: [expect.objectContaining({
        command: 'list_pending_worktree_removals',
        request_bytes: 2,
        response_bytes: 4,
      })],
    });
  });

  it('does not stringify the response on every call, only on sampled calls', async () => {
    vi.useFakeTimers();
    startIpcMetrics();
    const payload = {
      items: Array.from({ length: 32 }, (_, i) => ({ id: i, label: `node-${i}` })),
    };
    vi.mocked(invoke).mockImplementation(async () => payload);
    const stringify = vi.spyOn(JSON, 'stringify');
    for (let i = 0; i < 64; i++) {
      await expect(_invoke('sampled_list_command')).resolves.toBe(payload);
    }
    const responseStringifies = stringify.mock.calls
      .filter(([value]) => value === payload).length;
    stringify.mockRestore();
    vi.mocked(invoke).mockImplementation(async () => null);
    expect(responseStringifies).toBe(4);
  });
});
