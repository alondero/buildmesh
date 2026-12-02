import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { test, expect, type Browser, type CDPSession, type Page } from '@playwright/test';
import { buildInitScript, defaultFixtures } from '../../scripts/ui-mock/tauri-mock.mjs';

test.use({ reducedMotion: 'reduce' });

const FILE_COUNT = 20_000;
const MIB = 1024 * 1024;

const FILES = Array.from({ length: FILE_COUNT }, (_unused, index) => ({
  path: `src/generated/module-${index}/file-${index}.ts`,
  status: index % 3 === 0 ? 'modified' : index % 3 === 1 ? 'added' : 'deleted',
  additions: index % 9,
  deletions: index % 4,
}));

const fixtures = {
  ...defaultFixtures,
  get_mesh_health: null,
  node_changed_files: {
    files: FILES,
    total: FILE_COUNT,
    summary: {
      total: FILE_COUNT,
      added: FILES.filter((file) => file.status === 'added').length,
      modified: FILES.filter((file) => file.status === 'modified').length,
      deleted: FILES.filter((file) => file.status === 'deleted').length,
    },
  },
};

interface RendererSnapshot {
  dom: number;
  rows: number;
  nodes: number;
  layoutObjects: number;
  jsHeapBytes: number;
  processMemoryBytes: number | null;
}

async function openProbeTab(page: Page, tab: 'review' | 'notifications') {
  await page.evaluate(async (name) => {
    const { useUIStore } = await import('../../src/stores/uiStore.ts');
    useUIStore.getState().openProbeTab(name);
  }, tab);
}

function windowsProcessMemoryBytes(pids: number[]): number | null {
  if (pids.length === 0 || !pids.every((pid) => Number.isSafeInteger(pid) && pid > 0)) return null;
  try {
    const output = execFileSync('powershell', [
      '-NoProfile',
      '-Command',
      `Get-Process -Id ${pids.join(',')} -ErrorAction SilentlyContinue | Select-Object PrivateMemorySize64 | ConvertTo-Json -Compress`,
    ], { encoding: 'utf8', timeout: 10_000 });
    const parsed = JSON.parse(output) as
      | { PrivateMemorySize64?: number }
      | Array<{ PrivateMemorySize64?: number }>;
    const rows = Array.isArray(parsed) ? parsed : [parsed];
    return rows.reduce((total, row) => total + (Number(row.PrivateMemorySize64) || 0), 0);
  } catch {
    return null;
  }
}

function darwinProcessMemoryBytes(pids: number[]): number | null {
  if (pids.length === 0) return null;
  try {
    const output = execFileSync('ps', ['-o', 'rss=', '-p', pids.join(',')], {
      encoding: 'utf8',
      timeout: 5_000,
    });
    const kib = output.split(/\s+/).filter(Boolean).reduce((total, value) => total + Number(value), 0);
    return Number.isFinite(kib) && kib > 0 ? kib * 1024 : null;
  } catch {
    return null;
  }
}

function linuxProcessMemoryBytes(pids: number[]): number | null {
  let total = 0;
  let found = false;
  for (const pid of pids) {
    try {
      const status = readFileSync(`/proc/${pid}/status`, 'utf8');
      const anonymous = /^RssAnon:\s+(\d+) kB/m.exec(status);
      const resident = /^VmRSS:\s+(\d+) kB/m.exec(status);
      const kib = Number((anonymous ?? resident)?.[1]);
      if (Number.isFinite(kib)) {
        total += kib * 1024;
        found = true;
      }
    } catch {
      continue;
    }
  }
  return found ? total : null;
}

async function rendererMemoryBytes(browser: Browser): Promise<number | null> {
  const session = await browser.newBrowserCDPSession();
  try {
    const { processInfo } = await session.send('SystemInfo.getProcessInfo') as {
      processInfo: Array<{ type: string; id: number }>;
    };
    const pids = processInfo
      .filter((entry) => entry.type === 'renderer')
      .map((entry) => Number(entry.id))
      .filter((pid) => Number.isSafeInteger(pid) && pid > 0);
    if (process.platform === 'win32') return windowsProcessMemoryBytes(pids);
    if (process.platform === 'linux') return linuxProcessMemoryBytes(pids);
    if (process.platform === 'darwin') return darwinProcessMemoryBytes(pids);
    return null;
  } catch {
    return null;
  } finally {
    await session.detach().catch(() => {});
  }
}

async function measure(
  page: Page,
  browser: Browser,
  cdp: CDPSession,
): Promise<RendererSnapshot> {
  await cdp.send('HeapProfiler.collectGarbage');
  await page.waitForTimeout(100);
  const { metrics } = await cdp.send('Performance.getMetrics') as {
    metrics: Array<{ name: string; value: number }>;
  };
  const byName = Object.fromEntries(metrics.map((metric) => [metric.name, metric.value]));
  const dom = await page.evaluate(() => ({
    all: document.querySelectorAll('*').length,
    rows: document.querySelectorAll('[data-changed-file-index]').length,
  }));
  let processMemoryBytes = await rendererMemoryBytes(browser);
  if (processMemoryBytes === null && ['win32', 'linux', 'darwin'].includes(process.platform)) {
    await page.waitForTimeout(100);
    processMemoryBytes = await rendererMemoryBytes(browser);
  }
  return {
    dom: dom.all,
    rows: dom.rows,
    nodes: byName.Nodes ?? 0,
    layoutObjects: byName.LayoutObjects ?? 0,
    jsHeapBytes: byName.JSHeapUsedSize ?? 0,
    processMemoryBytes,
  };
}

function mib(bytes: number | null): string {
  return bytes === null ? 'unavailable' : `${(bytes / MIB).toFixed(1)}MiB`;
}

test('oversized agent changes stay windowed and release their DOM', async ({ page, browser }) => {
  test.setTimeout(90_000);
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.addInitScript(buildInitScript(fixtures));
  await page.goto('/');
  await expect(page.locator('#mesh-item-name-1')).toBeVisible();

  await page.locator('#mesh-item-name-1').click();
  await page.evaluate(async () => {
    const { useAgentNodeStore } = await import('../../src/stores/agentNodeStore.ts');
    useAgentNodeStore.getState().setActiveNode(1);
  });

  const cdp = await page.context().newCDPSession(page);
  await cdp.send('Performance.enable');
  const baseline = await measure(page, browser, cdp);

  await openProbeTab(page, 'review');
  await expect(page.getByText(`${FILE_COUNT} files changed`)).toBeVisible({ timeout: 30_000 });
  const open = await measure(page, browser, cdp);

  await openProbeTab(page, 'notifications');
  await expect(page.getByTestId('notifications-tab')).toBeVisible();
  await page.waitForTimeout(1_000);
  const closed = await measure(page, browser, cdp);

  console.log(
    `changed-file renderer memory: baseline dom=${baseline.dom} nodes=${baseline.nodes} ` +
    `layout=${baseline.layoutObjects} process=${mib(baseline.processMemoryBytes)}; ` +
    `open rows=${open.rows} dom=${open.dom} nodes=${open.nodes} layout=${open.layoutObjects} ` +
    `process=${mib(open.processMemoryBytes)}; closed dom=${closed.dom} nodes=${closed.nodes} ` +
    `layout=${closed.layoutObjects} heap=${mib(closed.jsHeapBytes)} process=${mib(closed.processMemoryBytes)}`,
  );

  expect.soft(open.rows).toBeGreaterThan(0);
  expect.soft(open.rows).toBeLessThan(100);
  expect.soft(open.dom - baseline.dom).toBeLessThan(1_000);
  expect.soft(open.nodes - baseline.nodes).toBeLessThan(1_500);
  expect.soft(open.layoutObjects - baseline.layoutObjects).toBeLessThan(1_500);
  expect.soft(closed.rows).toBe(0);
  expect.soft(closed.dom).toBeLessThan(baseline.dom + 1_000);
  expect.soft(closed.nodes).toBeLessThan(baseline.nodes + 1_000);
  expect.soft(closed.layoutObjects).toBeLessThan(baseline.layoutObjects + 1_000);

  if (['win32', 'linux', 'darwin'].includes(process.platform)) {
    expect.soft(baseline.processMemoryBytes).not.toBeNull();
    expect.soft(open.processMemoryBytes).not.toBeNull();
    expect.soft(closed.processMemoryBytes).not.toBeNull();
  }
  if (
    baseline.processMemoryBytes !== null &&
    open.processMemoryBytes !== null &&
    closed.processMemoryBytes !== null
  ) {
    expect.soft(open.processMemoryBytes - baseline.processMemoryBytes).toBeLessThan(96 * MIB);
    expect.soft(closed.processMemoryBytes - baseline.processMemoryBytes).toBeLessThan(24 * MIB);
  }
});
