import { describe, expect, it, vi } from 'vitest';

const runtime = vi.hoisted(() => ({ isTauriRuntime: vi.fn(() => true) }));
vi.mock('../../src/lib/tauri/webview', () => ({ isTauriRuntime: runtime.isTauriRuntime }));

import {
  COMPOSITOR_RECOVERY_COOLDOWN_MS,
  COMPOSITOR_RECOVERY_PERCENT,
  COMPOSITOR_RECOVERY_SAMPLES,
  COMPOSITOR_USER_IDLE_MS,
  CompositorIdleTracker,
  DEFAULT_RECOVERY_COOLDOWN_MS,
  RendererRecoveryController,
  __setRendererRecoveryControllerForTests,
  isCompositorStyleInteractionLag,
  observeRendererCompositorLoad,
  observeRendererInteractionStats,
  type CompositorIdleReason,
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
      '[renderer-recovery] compositor-style input lag persisted; cycling WebView visibility trigger=input '
        + `evidence_windows=2 w1_kb=${kbLagBlock} w1_ptr=${quietBlock} w2_kb=${kbLagBlock} w2_ptr=${quietBlock}`,
    );
    expect(triggers[1]).toBe(
      '[renderer-recovery] compositor-style input lag persisted; cycling WebView visibility trigger=input '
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

describe('RendererRecoveryController compositor trigger', () => {
  const high = COMPOSITOR_RECOVERY_PERCENT + 15;
  const low = COMPOSITOR_RECOVERY_PERCENT - 5;
  const windowMs = 5_000;
  const flush = () => new Promise(resolve => setTimeout(resolve, 0));
  const lag = stats({ count: 4, p50: 35, p90: 60, processingP90: 2, presentationP50: 40, presentationP90: 70 });
  const quiet = stats();

  function compositorController(
    recover: () => Promise<unknown> = vi.fn().mockResolvedValue(undefined),
    cooldownMs = 60_000,
  ) {
    let now = 100_000;
    const log = vi.fn<(message: string) => void>();
    const controller = new RendererRecoveryController({ recover, now: () => now, cooldownMs, log });
    const messages = () => log.mock.calls.map(([message]) => message);
    const advance = (ms: number) => { now += ms; };
    const load = (percent: number, ageMs = 0) => ({ percent, ageMs, windowMs });
    const feed = (percent: number | null, idle: CompositorIdleReason | null, times = 1) => {
      for (let i = 0; i < times; i += 1) {
        controller.observeCompositorLoad(percent === null ? null : load(percent), idle);
        now += windowMs;
      }
    };
    return { controller, messages, advance, feed, load };
  }

  it('cycles once after a sustained high Compositor share while the user is not interacting', async () => {
    const recover = vi.fn().mockResolvedValue(undefined);
    const { feed, messages } = compositorController(recover);

    feed(high, 'unfocused', COMPOSITOR_RECOVERY_SAMPLES - 1);
    expect(recover).not.toHaveBeenCalled();
    feed(high, 'unfocused');
    expect(recover).toHaveBeenCalledTimes(1);
    await flush();

    expect(messages().find(message => message.includes('trigger=compositor'))).toBe(
      '[renderer-recovery] compositor load persisted; cycling WebView visibility trigger=compositor '
        + `idle=unfocused threshold_pct=${COMPOSITOR_RECOVERY_PERCENT} `
        + `compositor_pct=${Array(COMPOSITOR_RECOVERY_SAMPLES).fill(high.toFixed(1)).join(',')}`,
    );
  });

  it('counts a sample exactly at the threshold as high', () => {
    const recover = vi.fn().mockResolvedValue(undefined);
    const { feed } = compositorController(recover);

    feed(COMPOSITOR_RECOVERY_PERCENT, 'no-input', COMPOSITOR_RECOVERY_SAMPLES);
    expect(recover).toHaveBeenCalledTimes(1);
  });

  it('restarts the streak on a low or missing sample', () => {
    const recover = vi.fn().mockResolvedValue(undefined);
    const { feed } = compositorController(recover);

    feed(high, 'no-input', COMPOSITOR_RECOVERY_SAMPLES - 1);
    feed(low, 'no-input');
    feed(high, 'no-input', COMPOSITOR_RECOVERY_SAMPLES - 1);
    feed(null, 'no-input');
    feed(high, 'no-input', COMPOSITOR_RECOVERY_SAMPLES - 1);
    expect(recover).not.toHaveBeenCalled();

    feed(high, 'no-input');
    expect(recover).toHaveBeenCalledTimes(1);
  });

  it('counts a sample that several heartbeats return only once', () => {
    const recover = vi.fn().mockResolvedValue(undefined);
    const { controller, advance, load } = compositorController(recover);

    for (let sample = 0; sample < COMPOSITOR_RECOVERY_SAMPLES - 1; sample += 1) {
      controller.observeCompositorLoad(load(high, 0), 'unfocused');
      advance(1_000);
      controller.observeCompositorLoad(load(high, 1_000), 'unfocused');
      advance(1_500);
      controller.observeCompositorLoad(load(high, 2_500), 'unfocused');
      advance(2_500);
    }
    expect(recover).not.toHaveBeenCalled();

    controller.observeCompositorLoad(load(high, 0), 'unfocused');
    expect(recover).toHaveBeenCalledTimes(1);
  });

  it('waits while the user is interacting or the page is hidden, and cycles once they look away', () => {
    const recover = vi.fn().mockResolvedValue(undefined);
    const { feed } = compositorController(recover);

    feed(high, null, COMPOSITOR_RECOVERY_SAMPLES + 2);
    feed(high, 'hidden', 3);
    expect(recover).not.toHaveBeenCalled();

    feed(high, 'unfocused');
    expect(recover).toHaveBeenCalledTimes(1);
  });

  it('allows one compositor-triggered cycle per compositor cooldown', async () => {
    const recover = vi.fn().mockResolvedValue(undefined);
    const { feed, advance } = compositorController(recover);

    feed(high, 'unfocused', COMPOSITOR_RECOVERY_SAMPLES);
    expect(recover).toHaveBeenCalledTimes(1);
    await flush();

    feed(high, 'unfocused', COMPOSITOR_RECOVERY_SAMPLES * 4);
    expect(recover).toHaveBeenCalledTimes(1);

    advance(COMPOSITOR_RECOVERY_COOLDOWN_MS);
    feed(high, 'unfocused', COMPOSITOR_RECOVERY_SAMPLES);
    expect(recover).toHaveBeenCalledTimes(2);
    await flush();
  });

  it('does not cycle on compositor load within the shared cooldown of an input-triggered cycle', async () => {
    const recover = vi.fn().mockResolvedValue(undefined);
    const { controller, feed, advance } = compositorController(recover, DEFAULT_RECOVERY_COOLDOWN_MS);

    controller.observeInteractionStats(lag, quiet);
    controller.observeInteractionStats(lag, quiet);
    expect(recover).toHaveBeenCalledTimes(1);
    await flush();

    feed(high, 'no-input', COMPOSITOR_RECOVERY_SAMPLES);
    expect(recover).toHaveBeenCalledTimes(1);

    advance(DEFAULT_RECOVERY_COOLDOWN_MS);
    feed(high, 'no-input');
    expect(recover).toHaveBeenCalledTimes(2);
    await flush();
  });

  it('does not cycle on input lag within the shared cooldown of a compositor-triggered cycle', async () => {
    const recover = vi.fn().mockResolvedValue(undefined);
    const { controller, feed, advance } = compositorController(recover, DEFAULT_RECOVERY_COOLDOWN_MS);

    feed(high, 'unfocused', COMPOSITOR_RECOVERY_SAMPLES);
    expect(recover).toHaveBeenCalledTimes(1);
    await flush();

    controller.observeInteractionStats(lag, quiet);
    controller.observeInteractionStats(lag, quiet);
    expect(recover).toHaveBeenCalledTimes(1);

    advance(DEFAULT_RECOVERY_COOLDOWN_MS);
    controller.observeInteractionStats(lag, quiet);
    controller.observeInteractionStats(lag, quiet);
    expect(recover).toHaveBeenCalledTimes(2);
    await flush();
  });

  it('does not count samples taken while a cycle is in flight', async () => {
    let finishCycle: () => void = () => undefined;
    const recover = vi.fn(() => new Promise<void>(resolve => { finishCycle = resolve; }));
    const { controller, feed, advance } = compositorController(recover, DEFAULT_RECOVERY_COOLDOWN_MS);

    controller.observeInteractionStats(lag, quiet);
    controller.observeInteractionStats(lag, quiet);
    feed(high, 'unfocused', COMPOSITOR_RECOVERY_SAMPLES - 1);
    finishCycle();
    await flush();
    advance(COMPOSITOR_RECOVERY_COOLDOWN_MS);

    feed(high, 'unfocused');
    expect(recover).toHaveBeenCalledTimes(1);
    feed(high, 'unfocused', COMPOSITOR_RECOVERY_SAMPLES - 1);
    expect(recover).toHaveBeenCalledTimes(2);
  });

  it('logs the first Compositor share whose sampling window starts after the cycle completed', async () => {
    let finishCycle: () => void = () => undefined;
    const recover = vi.fn(() => new Promise<void>(resolve => { finishCycle = resolve; }));
    const { controller, feed, advance, load, messages } = compositorController(recover);
    const outcomes = () => messages().filter(message => message.includes('compositor share after visibility cycle'));

    feed(high, 'unfocused', COMPOSITOR_RECOVERY_SAMPLES);
    advance(1_000);
    finishCycle();
    await flush();

    controller.observeCompositorLoad(load(high, 1_000 + windowMs), 'unfocused');
    advance(200);
    controller.observeCompositorLoad(load(high, 1_200 + windowMs), 'unfocused');
    advance(3_800);
    controller.observeCompositorLoad(load(41, 0), 'unfocused');
    expect(outcomes()).toEqual([]);

    advance(windowMs);
    controller.observeCompositorLoad(load(3.3, 0), 'unfocused');
    advance(windowMs);
    controller.observeCompositorLoad(load(2, 0), 'unfocused');
    expect(outcomes()).toEqual(['[renderer-recovery] compositor share after visibility cycle pct=3.3']);
  });

  it('records no compositor outcome when the visibility cycle failed', async () => {
    const { feed, messages } = compositorController(vi.fn().mockRejectedValue(new Error('restore failed')));

    feed(high, 'unfocused', COMPOSITOR_RECOVERY_SAMPLES);
    await flush();
    feed(3, 'unfocused', 3);

    expect(messages()).toContain('[renderer-recovery] WebView visibility cycle failed: Error: restore failed');
    expect(messages().some(message => message.includes('compositor share after visibility cycle'))).toBe(false);
  });

  it('stays inactive in a Windows browser that only has the mock IPC bridge', () => {
    runtime.isTauriRuntime.mockReturnValue(false);
    const original = Object.getOwnPropertyDescriptor(window.navigator, 'userAgent');
    Object.defineProperty(window.navigator, 'userAgent', {
      configurable: true,
      value: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/142 Safari/537.36',
    });
    const controller = { observeCompositorLoad: vi.fn() };
    __setRendererRecoveryControllerForTests(controller as unknown as RendererRecoveryController);

    try {
      observeRendererCompositorLoad({ percent: high, ageMs: 0, windowMs });
      expect(controller.observeCompositorLoad).not.toHaveBeenCalled();
    } finally {
      __setRendererRecoveryControllerForTests(null);
      if (original) Object.defineProperty(window.navigator, 'userAgent', original);
      runtime.isTauriRuntime.mockReturnValue(true);
    }
  });
});

describe('CompositorIdleTracker', () => {
  function tracker(state: { visibility?: DocumentVisibilityState; focused?: boolean } = {}) {
    let now = 50_000;
    const target = new EventTarget();
    const doc = {
      get visibilityState() { return state.visibility ?? 'visible'; },
      hasFocus: () => state.focused ?? true,
      addEventListener: target.addEventListener.bind(target),
    };
    const idle = new CompositorIdleTracker({ now: () => now, doc });
    return { idle, target, advance: (ms: number) => { now += ms; } };
  }

  it('reports a hidden document before anything else', () => {
    expect(tracker({ visibility: 'hidden', focused: false }).idle.reason()).toBe('hidden');
  });

  it('reports an unfocused window', () => {
    expect(tracker({ focused: false }).idle.reason()).toBe('unfocused');
  });

  it('treats a focused window as interacting until thirty seconds pass without input', () => {
    const { idle, target, advance } = tracker();
    expect(idle.reason()).toBeNull();

    advance(COMPOSITOR_USER_IDLE_MS - 1);
    expect(idle.reason()).toBeNull();
    advance(1);
    expect(idle.reason()).toBe('no-input');

    for (const type of ['keydown', 'pointerdown', 'wheel']) {
      target.dispatchEvent(new Event(type));
      expect(idle.reason()).toBeNull();
      advance(COMPOSITOR_USER_IDLE_MS);
      expect(idle.reason()).toBe('no-input');
    }
  });
});
