import { resetRendererFramePipeline } from '../tauri/app';
import { logFrontend } from '../frontendLog';
import { isTauriRuntime } from '../tauri/webview';
import { formatInteractionStats, type InteractionStats } from './rendererHealth';
import type { CompositorLoad } from '../../types/generated/CompositorLoad';

export type RecoveryInteractionStats = InteractionStats;
type EvidenceWindow = [keyboard: RecoveryInteractionStats, pointer: RecoveryInteractionStats];

export const COMPOSITOR_LAG_MIN_EVENTS = 3;
export const COMPOSITOR_LAG_INPUT_P50_MS = 24;
export const COMPOSITOR_LAG_PROCESSING_P90_MS = 8;
export const COMPOSITOR_LAG_PRESENTATION_P50_MS = 16;
export const DEFAULT_RECOVERY_WINDOWS = 2;
export const DEFAULT_RECOVERY_COOLDOWN_MS = 10 * 60_000;
export const COMPOSITOR_RECOVERY_PERCENT = 25;
export const COMPOSITOR_RECOVERY_SAMPLES = 6;
export const COMPOSITOR_RECOVERY_COOLDOWN_MS = 30 * 60_000;
export const COMPOSITOR_USER_IDLE_MS = 30_000;

export type CompositorIdleReason = 'hidden' | 'unfocused' | 'no-input';

interface IdleDocument {
  readonly visibilityState: DocumentVisibilityState;
  hasFocus(): boolean;
  addEventListener(type: string, listener: () => void, options?: AddEventListenerOptions): void;
}

export class CompositorIdleTracker {
  private readonly now: () => number;
  private readonly doc: IdleDocument;
  private lastInputAt: number;

  constructor(options: { now?: () => number; doc?: IdleDocument } = {}) {
    this.now = options.now ?? (() => performance.now());
    this.doc = options.doc ?? document;
    this.lastInputAt = this.now();
    const markInput = () => { this.lastInputAt = this.now(); };
    for (const type of ['keydown', 'pointerdown', 'wheel']) {
      this.doc.addEventListener(type, markInput, { capture: true, passive: true });
    }
  }

  reason(): CompositorIdleReason | null {
    if (this.doc.visibilityState === 'hidden') return 'hidden';
    if (!this.doc.hasFocus()) return 'unfocused';
    return this.now() - this.lastInputAt >= COMPOSITOR_USER_IDLE_MS ? 'no-input' : null;
  }
}

export function isCompositorStyleInteractionLag(stats: RecoveryInteractionStats): boolean {
  return (
    stats.count >= COMPOSITOR_LAG_MIN_EVENTS &&
    stats.p50 >= COMPOSITOR_LAG_INPUT_P50_MS &&
    stats.processingP90 <= COMPOSITOR_LAG_PROCESSING_P90_MS &&
    stats.presentationP50 >= COMPOSITOR_LAG_PRESENTATION_P50_MS
  );
}

export interface RendererRecoveryControllerOptions {
  recover: () => Promise<unknown>;
  now?: () => number;
  requiredWindows?: number;
  cooldownMs?: number;
  log?: (message: string) => void;
}

export class RendererRecoveryController {
  private readonly now: () => number;
  private readonly requiredWindows: number;
  private readonly cooldownMs: number;
  private readonly log: (message: string) => void;
  private evidence: EvidenceWindow[] = [];
  private lastAttemptAt = Number.NEGATIVE_INFINITY;
  private lastCompositorAttemptAt = Number.NEGATIVE_INFINITY;
  private inFlight: Promise<unknown> | null = null;
  private outcome: 'none' | 'skip-open-window' | 'awaiting' = 'none';
  private compositorSamples: number[] = [];
  private lastCompositorSampleAt: number | null = null;
  private cycleCompletedAt: number | null = null;

  constructor(private readonly options: RendererRecoveryControllerOptions) {
    this.now = options.now ?? (() => performance.now());
    this.requiredWindows = options.requiredWindows ?? DEFAULT_RECOVERY_WINDOWS;
    this.cooldownMs = options.cooldownMs ?? DEFAULT_RECOVERY_COOLDOWN_MS;
    this.log = options.log ?? (message => logFrontend('warn', message));
  }

  observeInteractionStats(
    keyboard: RecoveryInteractionStats,
    pointer: RecoveryInteractionStats,
  ): void {
    if (this.outcome === 'skip-open-window') {
      this.outcome = 'awaiting';
      return;
    }
    if (keyboard.count === 0 && pointer.count === 0) return;
    const lagging = isCompositorStyleInteractionLag(keyboard) || isCompositorStyleInteractionLag(pointer);
    if (this.outcome === 'awaiting') {
      this.outcome = 'none';
      this.log(
        `[renderer-recovery] first interactive window after visibility cycle lag=${lagging ? 'yes' : 'no'} `
          + `ev_kb=${formatInteractionStats(keyboard)} ev_ptr=${formatInteractionStats(pointer)}`,
      );
    }
    const window: EvidenceWindow = [keyboard, pointer];
    this.evidence = lagging ? [...this.evidence, window].slice(-this.requiredWindows) : [];
    if (this.evidence.length < this.requiredWindows) return;

    const now = this.now();
    if (this.inFlight !== null || now - this.lastAttemptAt < this.cooldownMs) return;
    this.lastAttemptAt = now;
    const windows = this.evidence
      .map(([kb, ptr], index) => `w${index + 1}_kb=${formatInteractionStats(kb)} w${index + 1}_ptr=${formatInteractionStats(ptr)}`)
      .join(' ');
    this.evidence = [];
    this.log(
      '[renderer-recovery] compositor-style input lag persisted; cycling WebView visibility trigger=input '
        + `evidence_windows=${this.requiredWindows} ${windows}`,
    );
    this.cycle();
  }

  observeCompositorLoad(load: CompositorLoad | null, idle: CompositorIdleReason | null): void {
    if (load === null) {
      this.compositorSamples = [];
      return;
    }
    const sampledAt = this.now() - load.ageMs;
    const repeated = this.lastCompositorSampleAt !== null
      && Math.abs(sampledAt - this.lastCompositorSampleAt) < load.windowMs / 2;
    if (repeated) return;
    this.lastCompositorSampleAt = sampledAt;
    if (this.cycleCompletedAt !== null && sampledAt - load.windowMs >= this.cycleCompletedAt) {
      this.cycleCompletedAt = null;
      this.log(`[renderer-recovery] compositor share after visibility cycle pct=${load.percent.toFixed(1)}`);
    }
    if (load.percent < COMPOSITOR_RECOVERY_PERCENT || this.inFlight !== null) {
      this.compositorSamples = [];
      return;
    }
    this.compositorSamples = [...this.compositorSamples, load.percent].slice(-COMPOSITOR_RECOVERY_SAMPLES);
    if (this.compositorSamples.length < COMPOSITOR_RECOVERY_SAMPLES || idle === null || idle === 'hidden') return;

    const now = this.now();
    if (
      now - this.lastAttemptAt < this.cooldownMs
      || now - this.lastCompositorAttemptAt < COMPOSITOR_RECOVERY_COOLDOWN_MS
    ) return;
    this.lastAttemptAt = now;
    this.lastCompositorAttemptAt = now;
    const samples = this.compositorSamples.map(sample => sample.toFixed(1)).join(',');
    this.compositorSamples = [];
    this.log(
      '[renderer-recovery] compositor load persisted; cycling WebView visibility trigger=compositor '
        + `idle=${idle} threshold_pct=${COMPOSITOR_RECOVERY_PERCENT} compositor_pct=${samples}`,
    );
    this.cycle();
  }

  private cycle(): void {
    this.inFlight = this.options
      .recover()
      .then(() => {
        this.log('[renderer-recovery] WebView visibility cycle completed');
        this.outcome = 'skip-open-window';
        this.cycleCompletedAt = this.now();
      })
      .catch(error => {
        this.log(`[renderer-recovery] WebView visibility cycle failed: ${String(error)}`);
      })
      .finally(() => {
        this.inFlight = null;
      });
  }
}

let activeController: RendererRecoveryController | null = null;

function controller(): RendererRecoveryController {
  activeController ??= new RendererRecoveryController({ recover: () => resetRendererFramePipeline() });
  return activeController;
}

function isWindowsWebView(): boolean {
  return isTauriRuntime() && typeof navigator !== 'undefined' && navigator.userAgent.includes('Windows');
}

export function observeRendererInteractionStats(
  keyboard: RecoveryInteractionStats,
  pointer: RecoveryInteractionStats,
): void {
  if (!isWindowsWebView()) return;
  controller().observeInteractionStats(keyboard, pointer);
}

let idleTracker: CompositorIdleTracker | null = null;

export function observeRendererCompositorLoad(load: CompositorLoad | null): void {
  if (!isWindowsWebView()) return;
  idleTracker ??= new CompositorIdleTracker();
  controller().observeCompositorLoad(load, idleTracker.reason());
}

export function __setRendererRecoveryControllerForTests(next: RendererRecoveryController | null): void {
  activeController = next;
}
