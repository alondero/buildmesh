import { resetRendererFramePipeline } from '../tauri/app';
import { logFrontend } from '../frontendLog';
import { isTauriRuntime } from '../tauri/webview';
import type { InteractionStats } from './rendererHealth';

export type RecoveryInteractionStats = InteractionStats;

export const COMPOSITOR_LAG_MIN_EVENTS = 3;
export const COMPOSITOR_LAG_INPUT_P50_MS = 24;
export const COMPOSITOR_LAG_PROCESSING_P90_MS = 8;
export const COMPOSITOR_LAG_PRESENTATION_P50_MS = 16;
export const DEFAULT_RECOVERY_WINDOWS = 2;
export const DEFAULT_RECOVERY_COOLDOWN_MS = 10 * 60_000;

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
  private streak = 0;
  private lastAttemptAt = Number.NEGATIVE_INFINITY;
  private inFlight: Promise<unknown> | null = null;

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
    if (keyboard.count === 0 && pointer.count === 0) return;
    const evidence = isCompositorStyleInteractionLag(keyboard) || isCompositorStyleInteractionLag(pointer);
    this.streak = evidence ? this.streak + 1 : 0;
    if (this.streak < this.requiredWindows) return;

    const now = this.now();
    if (this.inFlight !== null || now - this.lastAttemptAt < this.cooldownMs) return;
    this.lastAttemptAt = now;
    this.streak = 0;
    this.log('[renderer-recovery] compositor-style input lag persisted; cycling WebView visibility');
    this.inFlight = this.options
      .recover()
      .then(() => {
        this.log('[renderer-recovery] WebView visibility cycle completed');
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

export function __setRendererRecoveryControllerForTests(next: RendererRecoveryController | null): void {
  activeController = next;
}
