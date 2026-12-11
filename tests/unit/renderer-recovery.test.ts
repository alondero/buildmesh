import { describe, expect, it, vi } from 'vitest';

const runtime = vi.hoisted(() => ({ isTauriRuntime: vi.fn(() => true) }));
vi.mock('../../src/lib/tauri/webview', () => ({ isTauriRuntime: runtime.isTauriRuntime }));

import {
  RendererRecoveryController,
  __setRendererRecoveryControllerForTests,
  isCompositorStyleInteractionLag,
  observeRendererInteractionStats,
  type RecoveryInteractionStats,
} from '../../src/lib/diagnostics/rendererRecovery';

function stats(overrides: Partial<RecoveryInteractionStats> = {}): RecoveryInteractionStats {
  return {
    count: 0,
    p50: 0,
    p90: 0,
    max: 0,
    processingP50: 0,
    processingP90: 0,
    processingMax: 0,
    presentationP50: 0,
    presentationP90: 0,
    presentationMax: 0,
    ...overrides,
  };
}

describe('isCompositorStyleInteractionLag', () => {
  it('accepts repeated input delay with cheap handlers and expensive presentation', () => {
    expect(isCompositorStyleInteractionLag(stats({
      count: 4,
      p50: 32,
      p90: 55,
      processingP50: 0.4,
      processingP90: 2,
      presentationP50: 42,
      presentationP90: 70,
    }))).toBe(true);
  });

  it('rejects slow application handlers because hiding the compositor does not fix them', () => {
    expect(isCompositorStyleInteractionLag(stats({
      count: 4,
      p50: 32,
      p90: 55,
      processingP50: 3,
      processingP90: 18,
      presentationP50: 42,
      presentationP90: 70,
    }))).toBe(false);
  });

  it('rejects isolated input because a single GC or navigation is not the session accumulation', () => {
    expect(isCompositorStyleInteractionLag(stats({
      count: 1,
      p50: 80,
      p90: 80,
      processingP90: 1,
      presentationP50: 80,
    }))).toBe(false);
  });
});

describe('RendererRecoveryController', () => {
  const compositorLag = stats({
    count: 4,
    p50: 35,
    p90: 60,
    processingP90: 2,
    presentationP50: 40,
    presentationP90: 70,
  });
  const quiet = stats();
  const healthyInteraction = stats({ count: 4, p50: 1, p90: 2, processingP90: 1, presentationP50: 8, presentationP90: 12 });

  it('requires consecutive evidence windows and then recovers once', async () => {
    let now = 1_000;
    const recover = vi.fn().mockResolvedValue(undefined);
    const controller = new RendererRecoveryController({ recover, now: () => now, cooldownMs: 60_000 });

    controller.observeInteractionStats(compositorLag, quiet);
    expect(recover).not.toHaveBeenCalled();

    now += 10_000;
    controller.observeInteractionStats(compositorLag, quiet);
    expect(recover).toHaveBeenCalledTimes(1);
    await new Promise(resolve => setTimeout(resolve, 0));
  });

  it('treats interaction-free windows as neutral rather than healthy', () => {
    const now = 1_000;
    const recover = vi.fn().mockResolvedValue(undefined);
    const controller = new RendererRecoveryController({ recover, now: () => now, cooldownMs: 60_000 });

    controller.observeInteractionStats(compositorLag, quiet);
    controller.observeInteractionStats(quiet, quiet);
    controller.observeInteractionStats(compositorLag, quiet);

    expect(recover).toHaveBeenCalledTimes(1);
  });

  it('resets the streak when a window is healthy and honours the cooldown', async () => {
    let now = 1_000;
    const recover = vi.fn().mockResolvedValue(undefined);
    const controller = new RendererRecoveryController({ recover, now: () => now, cooldownMs: 60_000 });

    controller.observeInteractionStats(compositorLag, quiet);
    controller.observeInteractionStats(healthyInteraction, quiet);
    controller.observeInteractionStats(compositorLag, quiet);
    expect(recover).not.toHaveBeenCalled();

    controller.observeInteractionStats(compositorLag, quiet);
    expect(recover).toHaveBeenCalledTimes(1);
    await new Promise(resolve => setTimeout(resolve, 0));

    now += 20_000;
    controller.observeInteractionStats(compositorLag, quiet);
    controller.observeInteractionStats(compositorLag, quiet);
    expect(recover).toHaveBeenCalledTimes(1);

    now += 41_000;
    controller.observeInteractionStats(compositorLag, quiet);
    controller.observeInteractionStats(compositorLag, quiet);
    expect(recover).toHaveBeenCalledTimes(2);
    await new Promise(resolve => setTimeout(resolve, 0));
  });

  const kbLagBlock = 'n:4/p50:35/p90:60/max:0/proc_p50:0/proc_p90:2/proc_max:0/pres_p50:40/pres_p90:70/pres_max:0';
  const kbHealthyBlock = 'n:4/p50:1/p90:2/max:0/proc_p50:0/proc_p90:1/proc_max:0/pres_p50:8/pres_p90:12/pres_max:0';
  const quietBlock = 'n:0/p50:0/p90:0/max:0/proc_p50:0/proc_p90:0/proc_max:0/pres_p50:0/pres_p90:0/pres_max:0';

  function recordingController(recover: () => Promise<unknown>, now: () => number) {
    const log = vi.fn<(message: string) => void>();
    const controller = new RendererRecoveryController({ recover, now, cooldownMs: 60_000, log });
    const messages = () => log.mock.calls.map(([message]) => message);
    return { controller, messages };
  }

  it('records the statistics of the evidence windows that triggered the cycle', async () => {
    let now = 1_000;
    const { controller, messages } = recordingController(vi.fn().mockResolvedValue(undefined), () => now);

    controller.observeInteractionStats(compositorLag, quiet);
    controller.observeInteractionStats(compositorLag, quiet);
    controller.observeInteractionStats(compositorLag, quiet);
    await new Promise(resolve => setTimeout(resolve, 0));
    now += 20_000;
    controller.observeInteractionStats(compositorLag, quiet);
    controller.observeInteractionStats(compositorLag, quiet);
    now += 41_000;
    const lastWindow = stats({ ...compositorLag, p50: 50 });
    controller.observeInteractionStats(lastWindow, quiet);

    const triggers = messages().filter(message => message.includes('cycling WebView visibility'));
    expect(triggers[0]).toBe(
      '[renderer-recovery] compositor-style input lag persisted; cycling WebView visibility '
        + `evidence_windows=2 w1_kb=${kbLagBlock} w1_ptr=${quietBlock} w2_kb=${kbLagBlock} w2_ptr=${quietBlock}`,
    );
    expect(triggers[1]).toBe(
      '[renderer-recovery] compositor-style input lag persisted; cycling WebView visibility '
        + `evidence_windows=2 w1_kb=${kbLagBlock} w1_ptr=${quietBlock} `
        + `w2_kb=${kbLagBlock.replace('p50:35', 'p50:50')} w2_ptr=${quietBlock}`,
    );
    await new Promise(resolve => setTimeout(resolve, 0));
  });

  const outcomesOf = (messages: () => string[]) => messages().filter(message => message.includes('after visibility cycle'));

  it('records the first interactive window that starts after the cycle completed, once', async () => {
    let finishCycle: () => void = () => undefined;
    const recover = vi.fn(() => new Promise<void>(resolve => { finishCycle = resolve; }));
    const { controller, messages } = recordingController(recover, () => 1_000);

    controller.observeInteractionStats(compositorLag, quiet);
    controller.observeInteractionStats(compositorLag, quiet);
    controller.observeInteractionStats(compositorLag, quiet);
    expect(outcomesOf(messages)).toEqual([]);

    finishCycle();
    await new Promise(resolve => setTimeout(resolve, 0));
    const windowOpenAtCompletion = stats({ ...compositorLag, count: 2 });
    controller.observeInteractionStats(windowOpenAtCompletion, quiet);
    controller.observeInteractionStats(quiet, quiet);
    expect(outcomesOf(messages)).toEqual([]);

    controller.observeInteractionStats(healthyInteraction, quiet);
    controller.observeInteractionStats(compositorLag, quiet);
    expect(outcomesOf(messages)).toEqual([
      `[renderer-recovery] first interactive window after visibility cycle lag=no ev_kb=${kbHealthyBlock} ev_ptr=${quietBlock}`,
    ]);
  });

  it('reports a recovery outcome that still shows the compositor lag shape', async () => {
    const { controller, messages } = recordingController(vi.fn().mockResolvedValue(undefined), () => 1_000);

    controller.observeInteractionStats(compositorLag, quiet);
    controller.observeInteractionStats(compositorLag, quiet);
    await new Promise(resolve => setTimeout(resolve, 0));
    controller.observeInteractionStats(healthyInteraction, quiet);
    controller.observeInteractionStats(compositorLag, quiet);

    expect(outcomesOf(messages)).toEqual([
      `[renderer-recovery] first interactive window after visibility cycle lag=yes ev_kb=${kbLagBlock} ev_ptr=${quietBlock}`,
    ]);
  });

  it('writes no recovery outcome when the visibility cycle failed', async () => {
    const { controller, messages } = recordingController(vi.fn().mockRejectedValue(new Error('restore failed')), () => 1_000);

    controller.observeInteractionStats(compositorLag, quiet);
    controller.observeInteractionStats(compositorLag, quiet);
    await new Promise(resolve => setTimeout(resolve, 0));
    controller.observeInteractionStats(healthyInteraction, quiet);
    controller.observeInteractionStats(healthyInteraction, quiet);

    expect(messages()).toContain('[renderer-recovery] WebView visibility cycle failed: Error: restore failed');
    expect(outcomesOf(messages)).toEqual([]);
  });

  it('stays inactive in a Windows browser that only has the mock IPC bridge', () => {
    runtime.isTauriRuntime.mockReturnValue(false);
    const original = Object.getOwnPropertyDescriptor(window.navigator, 'userAgent');
    Object.defineProperty(window.navigator, 'userAgent', {
      configurable: true,
      value: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/142 Safari/537.36',
    });
    const controller = { observeInteractionStats: vi.fn() };
    __setRendererRecoveryControllerForTests(controller as unknown as RendererRecoveryController);

    try {
      observeRendererInteractionStats(compositorLag, quiet);
      expect(controller.observeInteractionStats).not.toHaveBeenCalled();
    } finally {
      __setRendererRecoveryControllerForTests(null);
      if (original) Object.defineProperty(window.navigator, 'userAgent', original);
      runtime.isTauriRuntime.mockReturnValue(true);
    }
  });
});
