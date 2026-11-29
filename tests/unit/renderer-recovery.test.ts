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
