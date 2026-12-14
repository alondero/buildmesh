import type { Page } from '@playwright/test';

export interface BootSnapshot {
  rootChildCount: number;
  colourButtonCount: number;
  readyState: string;
  bodyTextPrefix: string;
}

export type BootClassification = 'delayed-boot' | 'missing-control' | 'booted';

export function classifyBoot(snapshot: Pick<BootSnapshot, 'rootChildCount' | 'colourButtonCount'>): BootClassification {
  if (snapshot.colourButtonCount > 0) return 'booted';
  return snapshot.rootChildCount > 0 ? 'missing-control' : 'delayed-boot';
}

export async function captureBootSnapshot(page: Page): Promise<BootSnapshot> {
  return page.evaluate(() => ({
    rootChildCount: document.querySelector('#root')?.childElementCount ?? -1,
    colourButtonCount: document.querySelectorAll('button[aria-label^="Change mesh colour for "]').length,
    readyState: document.readyState,
    bodyTextPrefix: (document.body?.innerText ?? '').slice(0, 600),
  }));
}

export interface BootDiagnostics {
  mark(name: string): void;
  readonly consoleErrors: string[];
  readonly failedRequests: string[];
  report(): Promise<{
    phasesMs: Record<string, number>;
    classification: BootClassification;
    snapshot: BootSnapshot;
    consoleErrors: string[];
    failedRequests: string[];
  }>;
}

export function installBootDiagnostics(page: Page): BootDiagnostics {
  const started = Date.now();
  const phasesMs: Record<string, number> = {};
  const consoleErrors: string[] = [];
  const failedRequests: string[] = [];
  page.on('console', (message) => {
    if (message.type() === 'error') consoleErrors.push(message.text().slice(0, 300));
  });
  page.on('pageerror', (error) => consoleErrors.push(`pageerror: ${String(error).slice(0, 300)}`));
  page.on('requestfailed', (request) => {
    failedRequests.push(`${request.url()} ${request.failure()?.errorText ?? ''}`.slice(0, 300));
  });
  return {
    mark(name) {
      phasesMs[name] = Date.now() - started;
    },
    consoleErrors,
    failedRequests,
    async report() {
      const snapshot = await captureBootSnapshot(page).catch(() => ({
        rootChildCount: -1,
        colourButtonCount: 0,
        readyState: 'unavailable',
        bodyTextPrefix: '',
      }));
      return {
        phasesMs: { ...phasesMs },
        classification: classifyBoot(snapshot),
        snapshot,
        consoleErrors: [...consoleErrors],
        failedRequests: [...failedRequests],
      };
    },
  };
}
