import { writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { chromium } from 'playwright';
import { buildInitScript, defaultFixtures } from './ui-mock/tauri-mock.mjs';
import { startDevServer, stopDevServer } from './ui-shot-server.mjs';

function arg(name, fallback) {
  const index = process.argv.indexOf(`--${name}`);
  return index !== -1 && process.argv[index + 1] ? process.argv[index + 1] : fallback;
}

function flag(name) {
  return process.argv.includes(`--${name}`);
}

const mockUrl = arg('mock-url', 'http://localhost:1420');
const iterations = Number(arg('iterations', '20'));
const [width, height] = arg('viewport', '1920x1080').split('x').map(Number);
const jsonOut = arg('json');
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function launchChromium() {
  const options = { headless: !flag('headed'), timeout: 60000 };
  const override = arg('chromium', process.env.BUILDMESH_CHROMIUM);
  if (override) return chromium.launch({ ...options, executablePath: override });
  try {
    return await chromium.launch(options);
  } catch (error) {
    const base = process.env.PLAYWRIGHT_BROWSERS_PATH;
    const candidate = base && join(base, 'chromium');
    if (candidate && existsSync(candidate)) {
      return chromium.launch({ ...options, executablePath: candidate });
    }
    throw error;
  }
}

function percentile(values, p) {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1)];
}

const template = defaultFixtures.list_agent_nodes[0];
const fixtures = {
  ...defaultFixtures,
  list_agent_nodes: Array.from({ length: 6 }, (_, index) => ({
    ...template,
    id: index + 1,
    mesh_id: 1,
    name: `switch-node-${index + 1}`,
    status: 'running',
    position: index,
  })),
};

const devServer = flag('serve') ? await startDevServer(mockUrl) : null;
let browser;
try {
  browser = await launchChromium();
  const page = await browser.newPage({ viewport: { width: width || 1920, height: height || 1080 } });
  await page.addInitScript(() => {
    window.__switchProbeLongFrames = [];
    window.__switchProbeLongFrameObserverSupported = typeof PerformanceObserver !== 'undefined'
      && PerformanceObserver.supportedEntryTypes?.includes('long-animation-frame') === true;
    try {
      new PerformanceObserver((list) => {
        for (const entry of list.getEntries()) {
          window.__switchProbeLongFrames.push({ startTime: entry.startTime, duration: entry.duration });
        }
      }).observe({ type: 'long-animation-frame', buffered: false });
    } catch {
    }
  });
  await page.addInitScript({ content: buildInitScript(fixtures) });
  await page.goto(mockUrl, { waitUntil: 'domcontentloaded', timeout: 60000 });
  await page.getByRole('button', { name: 'buildmesh', exact: true }).first().click();
  await page.locator('.xterm').first().waitFor({ state: 'attached', timeout: 15000 });
  await page.waitForFunction(() => document.querySelectorAll('.xterm').length >= 6, null, { timeout: 15000 });
  await page.evaluate(() => {
    window.__switchProbeInitialXterms = [...document.querySelectorAll('.xterm')];
  });
  await sleep(1500);

  await page.evaluate(() => {
    const internals = window.__TAURI_INTERNALS__;
    const rawInvoke = internals.invoke.bind(internals);
    window.__switchProbeIpc = {};
    internals.invoke = (cmd, args) => {
      window.__switchProbeIpc[cmd] = (window.__switchProbeIpc[cmd] || 0) + 1;
      return rawInvoke(cmd, args);
    };
  });

  const maximize = page.locator('[data-node-id="1"]').getByRole('button', { name: 'Maximize agent node' });
  const restore = page.getByRole('button', { name: 'Restore grid layout' });
  await maximize.click();
  await restore.waitFor({ state: 'visible', timeout: 5000 });
  await restore.click();
  await maximize.waitFor({ state: 'visible', timeout: 5000 });
  await sleep(1000);

  const samples = [];
  for (let index = 0; index < iterations; index += 1) {
    const enteringSingle = index % 2 === 0;
    const locator = enteringSingle ? maximize : restore;
    await locator.waitFor({ state: 'visible', timeout: 5000 });
    const sample = await locator.evaluate((button) => new Promise((resolve) => {
      const start = performance.now();
      button.click();
      requestAnimationFrame(() => requestAnimationFrame(() => {
        resolve({ start, clickToPaintMs: performance.now() - start });
      }));
    }));
    await sleep(100);
    const extra = await page.evaluate((start) => {
      const xterms = [...document.querySelectorAll('.xterm')];
      const visible = (element) => element.getClientRects().length > 0;
      const liveWebgl = (element) => [...element.querySelectorAll('canvas')].some((canvas) => {
        try {
          const gl = canvas.getContext('webgl2');
          return gl !== null && !gl.isContextLost();
        } catch {
          return false;
        }
      });
      return {
        ipc: { ...window.__switchProbeIpc },
        longFrames: window.__switchProbeLongFrames.filter((entry) => entry.startTime >= start),
        xtermCount: xterms.length,
        retainedXtermCount: window.__switchProbeInitialXterms.filter((element) => document.contains(element)).length,
        visibleLiveWebglCount: xterms.filter((element) => visible(element) && liveWebgl(element)).length,
        webglCount: window.__terminalWebglPool?.size?.() ?? null,
        longFrameObserverSupported: window.__switchProbeLongFrameObserverSupported === true,
      };
    }, sample.start);
    samples.push({
      iteration: index + 1,
      direction: enteringSingle ? 'grid-to-single' : 'single-to-grid',
      clickToPaintMs: Number(sample.clickToPaintMs.toFixed(2)),
      maxLongAnimationFrameMs: extra.longFrames.length ? Number(Math.max(...extra.longFrames.map((entry) => entry.duration)).toFixed(2)) : 0,
      longAnimationFrameCount: extra.longFrames.length,
      resizeAgentCalls: extra.ipc.resize_agent || 0,
      subscribeAgentOutputCalls: extra.ipc.subscribe_agent_output || 0,
      watchAgentNodeCalls: extra.ipc.watch_agent_node || 0,
      unwatchAgentNodeCalls: extra.ipc.unwatch_agent_node || 0,
      xtermCount: extra.xtermCount,
      retainedXtermCount: extra.retainedXtermCount,
      visibleLiveWebglCount: extra.visibleLiveWebglCount,
      webglCount: extra.webglCount,
      longFrameObserverSupported: extra.longFrameObserverSupported,
    });
    await page.evaluate(() => {
      window.__switchProbeIpc = {};
      window.__switchProbeLongFrames.length = 0;
    });
  }

  const paints = samples.map((sample) => sample.clickToPaintMs);
  const longFrames = samples.map((sample) => sample.maxLongAnimationFrameMs);
  const countsByDirection = (field) => Object.fromEntries(['grid-to-single', 'single-to-grid'].map((direction) => [
    direction,
    [...new Set(samples.filter((sample) => sample.direction === direction).map((sample) => sample[field]))],
  ]));
  const summary = {
    url: mockUrl,
    viewport: `${width}x${height}`,
    iterations: samples.length,
    clickToPaint: {
      p50: Number(percentile(paints, 50)?.toFixed(2)),
      p90: Number(percentile(paints, 90)?.toFixed(2)),
      max: Number(Math.max(...paints).toFixed(2)),
    },
    longAnimationFrame: {
      p90MaxMs: Number(percentile(longFrames, 90)?.toFixed(2)),
      worstMs: Number(Math.max(...longFrames).toFixed(2)),
      observerSupported: samples.every((sample) => sample.longFrameObserverSupported !== false),
    },
    ipcTotals: {
      resize_agent: samples.reduce((sum, sample) => sum + sample.resizeAgentCalls, 0),
      subscribe_agent_output: samples.reduce((sum, sample) => sum + sample.subscribeAgentOutputCalls, 0),
      watch_agent_node: samples.reduce((sum, sample) => sum + sample.watchAgentNodeCalls, 0),
      unwatch_agent_node: samples.reduce((sum, sample) => sum + sample.unwatchAgentNodeCalls, 0),
    },
    domXtermCounts: [...new Set(samples.map((sample) => sample.xtermCount))],
    retainedXtermCounts: [...new Set(samples.map((sample) => sample.retainedXtermCount))],
    visibleLiveWebglCounts: countsByDirection('visibleLiveWebglCount'),
    webglCounts: [...new Set(samples.map((sample) => sample.webglCount))],
    samples,
  };
  console.log(JSON.stringify(summary, null, 2));
  if (jsonOut) await writeFile(jsonOut, `${JSON.stringify(summary, null, 2)}\n`, 'utf8');
} finally {
  if (browser) await browser.close().catch(() => {});
  if (devServer) await stopDevServer(devServer);
}
