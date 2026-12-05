type TauriCallback = (data: unknown) => unknown;

type TauriInternals = {
  callbacks?: Map<number, TauriCallback>;
};

type MutableTiming = {
  callbackStarted?: number;
  callbackEnded?: number;
};

export type IpcInvocationTrace = {
  id: string;
  started: number;
};

export type IpcResponseTiming = {
  deliveryMs?: number;
  callbackMs?: number;
  postCallbackMs?: number;
};

const traces = new Map<string, MutableTiming>();
let nextTraceId = 0;

function internals(): TauriInternals | undefined {
  return (window as { __TAURI_INTERNALS__?: TauriInternals }).__TAURI_INTERNALS__;
}

function headerValue(headers: HeadersInit | undefined, name: string): string | undefined {
  if (!headers) return undefined;
  if (headers instanceof Headers) return headers.get(name) ?? undefined;
  if (Array.isArray(headers)) {
    const lower = name.toLowerCase();
    const entry = headers.find(([key]) => key.toLowerCase() === lower);
    return entry?.[1];
  }
  const lower = name.toLowerCase();
  for (const [key, value] of Object.entries(headers)) {
    if (key.toLowerCase() === lower) return value;
  }
  return undefined;
}

function callbackMap(): Map<number, TauriCallback> | undefined {
  const callbacks = internals()?.callbacks;
  return callbacks instanceof Map ? callbacks : undefined;
}

function instrumentCallback(id: number, traceId: string): void {
  const callbacks = callbackMap();
  const original = callbacks?.get(id);
  if (!callbacks || !original) return;
  const alreadyTimed = original as TauriCallback & { __buildmeshIpcTimingTrace?: string };
  if (alreadyTimed.__buildmeshIpcTimingTrace === traceId) return;

  const timed = function (this: unknown, data: unknown): unknown {
    const started = performance.now();
    try {
      return original.call(this, data);
    } finally {
      const ended = performance.now();
      const timing = traces.get(traceId);
      if (timing) {
        timing.callbackStarted = started;
        timing.callbackEnded = ended;
      }
    }
  };
  (timed as TauriCallback & { __buildmeshIpcTimingTrace?: string })
    .__buildmeshIpcTimingTrace = traceId;
  callbacks.set(id, timed);
}

function observeIpcFetch(init?: RequestInit): void {
  const traceId = headerValue(init?.headers, 'x-buildmesh-ipc-id');
  if (!traceId || !traces.has(traceId)) return;
  const callback = Number(headerValue(init?.headers, 'tauri-callback'));
  const error = Number(headerValue(init?.headers, 'tauri-error'));
  if (Number.isFinite(callback)) instrumentCallback(callback, traceId);
  if (Number.isFinite(error)) instrumentCallback(error, traceId);
}

export function installIpcTiming(): void {
  if (typeof window === 'undefined' || typeof window.fetch !== 'function') return;
  const originalFetch = window.fetch as typeof window.fetch & { __buildmeshIpcTiming?: boolean };
  if (originalFetch.__buildmeshIpcTiming) return;
  const timedFetch = function (this: unknown, input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
    try {
      observeIpcFetch(init);
    } catch {
      void 0;
    }
    return originalFetch.call(this, input, init);
  } as typeof window.fetch & { __buildmeshIpcTiming?: boolean };
  timedFetch.__buildmeshIpcTiming = true;
  window.fetch = timedFetch;
}

export function beginIpcInvocation(started = performance.now()): IpcInvocationTrace {
  nextTraceId += 1;
  const trace = { id: `ipc-${nextTraceId}`, started };
  traces.set(trace.id, {});
  return trace;
}

export function ipcTraceHeaders(trace: IpcInvocationTrace): Record<string, string> {
  return {
    'x-buildmesh-ipc-id': trace.id,
    'x-buildmesh-ipc-sent-ms': String(Date.now()),
  };
}

export function finishIpcInvocation(
  trace: IpcInvocationTrace,
  now = performance.now(),
): IpcResponseTiming | undefined {
  const timing = traces.get(trace.id);
  traces.delete(trace.id);
  if (!timing || timing.callbackStarted === undefined || timing.callbackEnded === undefined) {
    return undefined;
  }
  return {
    deliveryMs: Math.max(0, timing.callbackStarted - trace.started),
    callbackMs: Math.max(0, timing.callbackEnded - timing.callbackStarted),
    postCallbackMs: Math.max(0, now - timing.callbackEnded),
  };
}
