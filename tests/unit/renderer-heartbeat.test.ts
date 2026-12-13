import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { invoke } from '@tauri-apps/api/core';
import { startRendererHeartbeat } from '../../src/lib/diagnostics/rendererHeartbeat';
import { getDiagnosticPaths } from '../../src/lib/tauri/app';

vi.mock('../../src/lib/tauri/webview', () => ({ isTauriRuntime: () => true }));

describe('renderer heartbeat', () => {
  let stop: (() => void) | undefined;
  let visibility: DocumentVisibilityState;

  beforeEach(() => {
    vi.useFakeTimers();
    vi.mocked(invoke).mockReset().mockResolvedValue(undefined);
    visibility = 'visible';
    vi.spyOn(document, 'visibilityState', 'get').mockImplementation(() => visibility);
  });

  afterEach(() => {
    stop?.();
    stop = undefined;
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  it('sends active command names on the five-second timer and clears settled calls', async () => {
    const first = Promise.withResolvers<never>();
    const second = Promise.withResolvers<never>();
    vi.mocked(invoke).mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise);
    const firstCall = getDiagnosticPaths();
    const secondCall = getDiagnosticPaths();
    stop = startRendererHeartbeat();
    const heartbeatArgs = { visible: true, ipcInFlight: ['get_diagnostic_paths'] };
    expect(invoke).toHaveBeenLastCalledWith('renderer_heartbeat', heartbeatArgs);

    const rejected = expect(firstCall).rejects.toThrow('unavailable');
    first.reject(new Error('unavailable'));
    await rejected;
    await vi.advanceTimersByTimeAsync(4_999);
    expect(vi.mocked(invoke).mock.calls.filter(([cmd]) => cmd === 'renderer_heartbeat')).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(invoke).toHaveBeenLastCalledWith('renderer_heartbeat', heartbeatArgs);

    second.reject(new Error('closed'));
    await expect(secondCall).rejects.toThrow('closed');
    await vi.advanceTimersByTimeAsync(5_000);
    expect(invoke).toHaveBeenLastCalledWith('renderer_heartbeat', { visible: true, ipcInFlight: [] });
  });

  it('sends the latest visibility after a pending heartbeat completes', async () => {
    const pending = Promise.withResolvers<undefined>();
    vi.mocked(invoke).mockReturnValueOnce(pending.promise);
    stop = startRendererHeartbeat();

    visibility = 'hidden';
    document.dispatchEvent(new Event('visibilitychange'));
    await vi.advanceTimersByTimeAsync(10_000);
    expect(invoke).toHaveBeenCalledTimes(1);

    pending.resolve(undefined);
    await vi.advanceTimersByTimeAsync(0);
    expect(invoke).toHaveBeenCalledTimes(2);
    expect(invoke).toHaveBeenLastCalledWith('renderer_heartbeat', { visible: false, ipcInFlight: [] });

    stop();
    await vi.advanceTimersByTimeAsync(5_000);
    expect(invoke).toHaveBeenCalledTimes(2);
  });

  it('hands the Compositor share the backend returns to the load observer', async () => {
    const onCompositorLoad = vi.fn();
    const load = { percent: 42.5, ageMs: 1_200, windowMs: 5_000 };
    vi.mocked(invoke).mockResolvedValueOnce(load).mockResolvedValueOnce(null).mockResolvedValueOnce(undefined);
    stop = startRendererHeartbeat({ onCompositorLoad });
    await vi.advanceTimersByTimeAsync(0);
    expect(onCompositorLoad).toHaveBeenLastCalledWith(load);

    await vi.advanceTimersByTimeAsync(5_000);
    expect(onCompositorLoad).toHaveBeenLastCalledWith(null);

    await vi.advanceTimersByTimeAsync(5_000);
    expect(onCompositorLoad).toHaveBeenLastCalledWith(null);
    expect(onCompositorLoad).toHaveBeenCalledTimes(3);
  });

  it('reports no Compositor share when the heartbeat fails', async () => {
    const onCompositorLoad = vi.fn();
    vi.mocked(invoke).mockRejectedValueOnce(new Error('closed'));
    stop = startRendererHeartbeat({ onCompositorLoad });
    await vi.advanceTimersByTimeAsync(0);
    expect(onCompositorLoad).toHaveBeenCalledWith(null);
  });
});
