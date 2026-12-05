import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  beginIpcInvocation,
  finishIpcInvocation,
  installIpcTiming,
  ipcTraceHeaders,
} from '../../src/lib/tauri/ipcTiming';

type TrackedWindow = Window & { __TAURI_INTERNALS__?: { callbacks?: Map<number, (data: unknown) => unknown> } };

describe('IPC response timing', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    delete (window as { __TAURI_INTERNALS__?: unknown }).__TAURI_INTERNALS__;
  });

  it('correlates the custom-protocol callback ids and measures callback delivery, execution, and continuation time', async () => {
    const callbacks = new Map<number, (data: unknown) => unknown>();
    (window as TrackedWindow).__TAURI_INTERNALS__ = { callbacks };
    let requestHeaders: Headers | undefined;
    const fetchMock = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      requestHeaders = init?.headers instanceof Headers ? init.headers : undefined;
      return new Response('{}');
    });
    vi.stubGlobal('fetch', fetchMock);
    installIpcTiming();

    const trace = beginIpcInvocation();
    const headers = ipcTraceHeaders(trace);
    expect(headers['x-buildmesh-ipc-id']).toBe(trace.id);
    expect(headers['x-buildmesh-ipc-sent-ms']).toMatch(/^\d+$/);

    const callback = 10;
    const error = 11;
    const promise = new Promise<unknown>((resolve, reject) => {
      callbacks.set(callback, (data) => {
        callbacks.delete(callback);
        callbacks.delete(error);
        resolve(data);
      });
      callbacks.set(error, (data) => {
        callbacks.delete(callback);
        callbacks.delete(error);
        reject(data);
      });
      void window.fetch('ipc://localhost/get_mesh_health', {
        method: 'POST',
        headers: new Headers({
          ...headers,
          'Tauri-Callback': String(callback),
          'Tauri-Error': String(error),
        }),
      });
    });

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(requestHeaders?.get('x-buildmesh-ipc-id')).toBe(trace.id);
    expect(callbacks.get(callback)).toBeTypeOf('function');

    callbacks.get(callback)?.({ ok: true });
    await expect(promise).resolves.toEqual({ ok: true });

    const timing = finishIpcInvocation(trace);
    expect(timing?.deliveryMs).toBeGreaterThanOrEqual(0);
    expect(timing?.callbackMs).toBeGreaterThanOrEqual(0);
    expect(timing?.postCallbackMs).toBeGreaterThanOrEqual(0);
  });

  it('leaves non-IPC fetches and frozen Tauri internals untouched', async () => {
    const internals = Object.freeze({ callbacks: new Map<number, (data: unknown) => unknown>() });
    (window as TrackedWindow).__TAURI_INTERNALS__ = internals;
    const response = new Response('ok');
    const fetchMock = vi.fn(async () => response);
    vi.stubGlobal('fetch', fetchMock);

    installIpcTiming();
    const trace = beginIpcInvocation();
    const result = await window.fetch('https://example.test/not-ipc');

    expect(result).toBe(response);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(internals.callbacks.size).toBe(0);
    expect(finishIpcInvocation(trace)).toBeUndefined();
  });
});
