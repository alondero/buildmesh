import { chromium, type Browser, type Page } from '@playwright/test';
import { createServer } from 'node:net';

export async function findFreePort(): Promise<number> {
  const server = createServer();
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => resolve());
  });
  const address = server.address();
  const port = typeof address === 'object' && address !== null ? address.port : null;
  await new Promise<void>((resolve) => server.close(() => resolve()));
  if (port === null) throw new Error('findFreePort: OS did not report a bound port');
  return port;
}

export async function attachToNativePage(
  cdpPort: number,
  timeoutMs = 30_000,
): Promise<{ browser: Browser; page: Page }> {
  const deadline = Date.now() + timeoutMs;
  let lastError: unknown = null;
  while (Date.now() < deadline) {
    try {
      const browser = await chromium.connectOverCDP(`http://127.0.0.1:${cdpPort}`);
      const pages = browser
        .contexts()
        .flatMap((context) => context.pages())
        .filter((candidate) => !candidate.isClosed() && !candidate.url().startsWith('devtools:'));
      const page =
        pages.find((candidate) => {
          const url = candidate.url();
          return url.startsWith('tauri:') || url.includes('tauri.localhost');
        }) ?? pages.find((candidate) => candidate.url() !== 'about:blank');
      if (page) return { browser, page };
      lastError = new Error('no WebView page reported over CDP yet');
      await browser.close().catch(() => {});
    } catch (error) {
      lastError = error;
    }
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  throw new Error(
    `Timed out waiting to attach to the native WebView over CDP on port ${cdpPort}` +
      (lastError instanceof Error ? `: ${lastError.message}` : ''),
  );
}

export async function waitForNativePageReady(page: Page, timeoutMs = 30_000): Promise<void> {
  await page.waitForFunction(
    () => {
      const host = window as unknown as {
        __TAURI_INTERNALS__?: { invoke?: unknown };
        __terminalManager?: unknown;
      };
      return Boolean(host.__TAURI_INTERNALS__?.invoke) && Boolean(host.__terminalManager);
    },
    undefined,
    { timeout: timeoutMs },
  );
}

export async function invokeInNativePage<T = unknown>(
  page: Page,
  cmd: string,
  args: Record<string, unknown> = {},
): Promise<T> {
  return page.evaluate(
    ({ commandName, commandArgs }) => {
      const internals = (window as unknown as {
        __TAURI_INTERNALS__?: { invoke<T>(cmd: string, args?: Record<string, unknown>): Promise<T> };
      }).__TAURI_INTERNALS__;
      if (!internals?.invoke) throw new Error('Tauri invoke bridge is unavailable in the native page');
      return internals.invoke<T>(commandName, commandArgs);
    },
    { commandName: cmd, commandArgs: args },
  );
}

export async function readNodeTerminalLines(page: Page, nodeId: number): Promise<string[]> {
  return page.evaluate((id) => {
    const host = window as unknown as {
      __terminalManager?: {
        getTerminal(nodeId: number): {
          buffer: { active: { length: number; getLine(row: number): { translateToString(trimmed: boolean): string } | undefined } };
        } | undefined;
      };
    };
    const buffer = host.__terminalManager?.getTerminal(id)?.buffer.active;
    if (!buffer) return [];
    const lines: string[] = [];
    for (let row = 0; row < buffer.length; row++) {
      lines.push(buffer.getLine(row)?.translateToString(true) ?? '');
    }
    return lines;
  }, nodeId);
}
