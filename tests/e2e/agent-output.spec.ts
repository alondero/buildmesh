/**
 * E2E Agent Output Tests
 *
 * Tests that agent processes spawn and produce terminal output.
 *
 * Issue: Backend logs show "process spawned successfully" but terminal shows nothing.
 * This test reproduces the issue: backend thinks agent is running, but no output.
 *
 * Run with: npx playwright test tests/e2e/agent-output.spec.ts --config playwright.config.ts
 */
import { test, expect } from '@playwright/test';
import fs from 'fs';
import { randomBytes } from 'crypto';
import { BRIDGE_MISSING_HINT, invokeViaHttp, waitForPort, waitForPortClosed } from './utils/tauri-http';
import {
  spawnBuildmesh,
  terminate,
  stableHubIsRunning,
  TEST_SERVER_PORT,
  type BuildmeshProcess,
} from './utils/buildmesh-launcher';
import {
  attachToNativePage,
  findFreePort,
  invokeInNativePage,
  readNodeTerminalLines,
  waitForNativePageReady,
} from './utils/native-webview';
import { expandMeshCards } from './utils/state-waits';

// The process we last spawned. Tracked by PID so cleanup can target THAT
// process instead of falling back to `taskkill /IM buildmesh.exe /F`
// (an image-name sledgehammer that would also murder the user's stable
// hub — see `terminate()` for the deterministic shutdown handshake).
let proc: BuildmeshProcess | null = null;

function activeLogPath(): string | null {
  return proc?.logPath ?? null;
}

async function readNewLogLines(fromByte: number): Promise<string[]> {
  const logPath = activeLogPath();
  if (!logPath) return [];
  let stat: fs.Stats;
  try {
    stat = await fs.promises.stat(logPath);
  } catch {
    return [];
  }
  if (fromByte >= stat.size) return [];
  const fd = await fs.promises.open(logPath, 'r');
  try {
    const length = stat.size - fromByte;
    const buf = Buffer.alloc(length);
    await fd.read(buf, 0, length, fromByte);
    return buf.toString('utf-8').split('\n').filter((l) => l.trim().length > 0);
  } finally {
    await fd.close();
  }
}

async function logSize(): Promise<number> {
  const logPath = activeLogPath();
  if (!logPath) return 0;
  try {
    return (await fs.promises.stat(logPath)).size;
  } catch {
    return 0;
  }
}

// Captures full RFC3339 incl. fractional seconds + timezone so time-diff
// math isn't truncated to the second.
function getLogTimestamp(line: string): string | null {
  const match = line.match(
    /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:?\d{2}))/,
  );
  return match ? match[1] : null;
}

test.describe('agent output', () => {
  test.beforeEach(async ({ page: _page }, testInfo) => {
    // The stable hub does not bind the test bridge. Its pid file in the
    // real profile is the signal. Phone/Android ports 1992–1994 still
    // collide, so a live hub is a skip rather than a second writer.
    test.skip(
      testInfo.title.includes('Claude Code') && stableHubIsRunning(),
      'the stable hub is running (instance-owner.pid) — pause it first per CLAUDE.local.md before this spec can run.',
    );

    // Belt-and-braces: drain the previous run's child (if any) AND wait
    // for the kernel to release 1991. terminate() throws if the port
    // doesn't free within 5s — that surfaces as a clear beforeEach
    // failure rather than a vague spawn error downstream.
    if (proc) {
      await terminate(proc);
      proc = null;
    }
    const portReleased = await waitForPortClosed('127.0.0.1', TEST_SERVER_PORT, 5000);
    expect(portReleased, 'port 1991 should be free before the next test spawns the exe').toBe(true);
  });

  test.afterEach(async () => {
    try {
      const projects = (await invokeViaHttp('list_meshes')) as Array<{ id: number; name: string }>;
      for (const project of projects) {
        if (
          project.name.includes('Test') ||
          project.name.includes('Agent Output') ||
          project.name.includes('Claude Code') ||
          project.name.includes('Cwrap')
        ) {
          await invokeViaHttp('delete_mesh', { meshId: project.id });
        }
      }
    } catch (e) {
      console.error('Cleanup failed:', e);
    }
    if (proc) {
      await terminate(proc);
      proc = null;
    }
  });

  test('native PTY output reaches the desktop WebView xterm buffer', async () => {
    test.setTimeout(180_000);
    test.skip(process.platform !== 'win32', 'native WebView CDP attach is Windows-only');
    const cdpPort = await findFreePort();
    proc = spawnBuildmesh({ cdpPort });
    let browser: Awaited<ReturnType<typeof attachToNativePage>>['browser'] | null = null;
    try {
      const serverReady = await waitForPort('127.0.0.1', TEST_SERVER_PORT, 15000);
      expect(serverReady, BRIDGE_MISSING_HINT).toBe(true);

      const attached = await attachToNativePage(cdpPort);
      browser = attached.browser;
      const page = attached.page;
      await waitForNativePageReady(page, 60_000);
      await expect(page.getByRole('img', { name: 'Buildmesh' }), 'Buildmesh wordmark should be visible once the React shell mounts').toBeVisible({ timeout: 60_000 });

      const offsetBefore = await logSize();

      const project = (await invokeViaHttp('create_test_mesh', {
        name: 'Agent Output Test',
      })) as { id: number; path: string };
      expect(project.id).toBeGreaterThan(0);

      const session = (await invokeViaHttp('create_agent_node', {
        meshId: project.id,
        name: 'Native PTY Test',
        path: project.path,
        branch: 'main',
        provider: 'terminal',
        useWorktree: false,
      })) as { id: number };
      expect(session.id).toBeGreaterThan(0);

      await page.reload();
      await waitForNativePageReady(page, 60_000);
      await expect(page.getByRole('img', { name: 'Buildmesh' }), 'Buildmesh wordmark should be visible once the React shell mounts').toBeVisible({ timeout: 60_000 });

      const row = page.locator(`[data-session-id="${session.id}"]`);
      const xterm = page.locator(`[data-node-id="${session.id}"] .xterm`);
      await expect
        .poll(
          async () =>
            (await xterm.isVisible().catch(() => false)) || (await row.isVisible().catch(() => false)),
          { timeout: 30_000, message: 'node row or its xterm should appear in the native window' },
        )
        .toBe(true);
      if (!(await xterm.isVisible().catch(() => false))) {
        await expandMeshCards(page);
        await expect(row, 'created node row should appear in the native sidebar').toBeVisible({ timeout: 15_000 });
        await row.click();
      }
      await expect(xterm, 'selected node should mount its real xterm in the native WebView').toBeVisible({ timeout: 30_000 });

      const spawnDeadline = Date.now() + 15_000;
      let processRunning = false;
      while (Date.now() < spawnDeadline) {
        processRunning = await invokeInNativePage<boolean>(page, 'is_agent_running', {
          sessionId: session.id,
        }).catch(() => false);
        if (processRunning) break;
        await new Promise((resolve) => setTimeout(resolve, 250));
      }
      if (!processRunning) {
        await invokeViaHttp('spawn_agent', { nodeId: session.id, provider: 'terminal' });
      }

      const markerSuffix = randomBytes(6).toString('hex');
      const marker = `BUILDMESH_PTY_2894_${markerSuffix}`;
      const command = `Write-Output ('BUILDMESH_PTY_2894_' + '${markerSuffix}')\r`;

      let wroteCommand = false;
      let lastWriteAt = 0;
      let foundMarker = false;
      let bufferLines: string[] = [];
      const startedAt = Date.now();
      const deadline = startedAt + 60_000;
      while (Date.now() < deadline) {
        bufferLines = await readNodeTerminalLines(page, session.id).catch(() => [] as string[]);
        if (bufferLines.some((line) => line.trim() === marker)) {
          foundMarker = true;
          break;
        }
        const promptSeen = bufferLines.some((line) => line.includes('PS ') || line.trim().endsWith('>'));
        const now = Date.now();
        if (!wroteCommand && now - lastWriteAt > 5_000 && (promptSeen || now - startedAt > 12_000)) {
          lastWriteAt = now;
          try {
            await invokeViaHttp('write_to_agent', { nodeId: session.id, data: command });
            wroteCommand = true;
          } catch (error) {
            console.log(`write_to_agent while waiting for prompt: ${String(error)}`);
          }
        }
        await new Promise((resolve) => setTimeout(resolve, 250));
      }

      if (!foundMarker) {
        const diagnostics = (await readNewLogLines(offsetBefore))
          .filter((line) =>
            line.includes(`session ${session.id}`) ||
            line.includes('process spawned successfully') ||
            line.includes('starting reader thread') ||
            line.includes('first_pty_output') ||
            /ERROR|WARN/.test(line),
          )
          .slice(-40);
        expect(
          foundMarker,
          `native PTY marker ${marker} never appeared as its own line in the selected node's xterm buffer. ` +
            `Buffer tail:\n${bufferLines.slice(-15).join('\n')}\n` +
            `Relevant process log lines since spawn:\n${diagnostics.join('\n') || '(none)'}`,
        ).toBe(true);
      }

      console.log(`Native PTY marker reached the xterm buffer for session ${session.id}: ${marker}`);
    } finally {
      await browser?.close().catch(() => {});
    }
  });

  test('Claude Code agent process does not exit immediately when spawned', async () => {
    proc = spawnBuildmesh();

    const serverReady = await waitForPort('127.0.0.1', TEST_SERVER_PORT, 15000);
    expect(serverReady, BRIDGE_MISSING_HINT).toBe(true);

    const offsetBefore = await logSize();

    const project = (await invokeViaHttp('create_test_mesh', {
      name: 'Claude Code Exit Test',
    })) as { id: number; path: string };
    const session = (await invokeViaHttp('create_agent_node', {
      meshId: project.id,
      name: 'Claude Code Test',
      path: project.path,
      branch: 'main',
    })) as { id: number };

    const spawnResult = await invokeViaHttp('spawn_agent', {
      nodeId: session.id,
      provider: 'anthropic',
    });
    expect(spawnResult).toBeTruthy();

    // Bounded grace-window poll: a fast-crashing agent exits within
    // hundreds of ms; a healthy one keeps the reader alive. After 5 s
    // we know which class the agent is in:
    //   - Both lines present: assert timeDiff > 2000ms (bug detected).
    //   - Only start present:  healthy, test passes.
    //   - Neither present:     spawn failure, fail.
    const graceDeadline = Date.now() + 5000;
    let snapshot: { starts: string[]; exits: string[] } | null = null;
    while (Date.now() < graceDeadline) {
      const lines = await readNewLogLines(offsetBefore);
      const starts = lines.filter(
        (l) => l.includes('starting reader thread') && l.includes(`session ${session.id}`),
      );
      const exits = lines.filter(
        (l) => l.includes('PTY reader thread exited') && l.includes(`session ${session.id}`),
      );
      if (starts.length > 0 && exits.length > 0) {
        snapshot = { starts, exits };
        break;
      }
      await new Promise((r) => setTimeout(r, 200));
    }

    if (snapshot === null) {
      const lines = await readNewLogLines(offsetBefore);
      const starts = lines.filter(
        (l) => l.includes('starting reader thread') && l.includes(`session ${session.id}`),
      );
      expect(starts.length, 'Should have seen reader thread start').toBeGreaterThan(0);
      return;
    }

    const firstStart = snapshot.starts[0];
    const lastExit = snapshot.exits[snapshot.exits.length - 1];
    const startTime = getLogTimestamp(firstStart);
    const exitTime = getLogTimestamp(lastExit);
    expect(startTime, `first start line should have a parseable RFC3339 timestamp: ${firstStart}`).not.toBeNull();
    expect(exitTime, `last exit line should have a parseable RFC3339 timestamp: ${lastExit}`).not.toBeNull();
    const timeDiff = new Date(exitTime!).getTime() - new Date(startTime!).getTime();
    console.log(`Reader lifetime for session ${session.id}: ${timeDiff}ms`);
    expect(timeDiff, `Claude Code agent should keep running, not exit after ${timeDiff}ms`).toBeGreaterThan(2000);
  });
});
