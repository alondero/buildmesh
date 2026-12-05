import assert from 'node:assert/strict';
import path from 'node:path';
import { chromium } from 'playwright';

const port = Number(process.argv[2] ?? 9237);
const repo = path.resolve('.').replaceAll(String.fromCharCode(92), '/');
const browser = await chromium.connectOverCDP(`http://127.0.0.1:${port}`);
try {
  const page = browser.contexts()[0].pages().find(p => !p.url().startsWith('devtools:'));
  assert(page, 'Native app page not found');
  await page.waitForFunction(() => window.__TAURI_INTERNALS__);

  const result = await page.evaluate(async (repoPath) => {
    const rawInvoke = window.__TAURI_INTERNALS__.invoke.bind(window.__TAURI_INTERNALS__);
    let invocation = 0;
    const invoke = (command, args) => {
      invocation += 1;
      return rawInvoke(command, args, { headers: {
        'x-buildmesh-ipc-id': `control-plane-probe-${invocation}`,
        'x-buildmesh-ipc-sent-ms': String(Date.now()),
      } });
    };
    const measure = async (kind, promise) => {
      const started = performance.now();
      try {
        await promise;
        return { kind, ms: performance.now() - started };
      } catch (error) {
        return { kind, ms: performance.now() - started, error: String(error) };
      }
    };
    const mesh = await invoke('create_mesh', { name: 'IPC lane probe', path: repoPath, color: null });
    await invoke('update_mesh_use_worktree', { meshId: mesh.id, useWorktree: false });
    let node;
    try {
      node = await invoke('create_agent_node', {
        meshId: mesh.id, name: 'IPC lane probe', path: mesh.path, branch: '',
        provider: 'terminal', useWorktree: false,
      });
      await invoke('spawn_agent', { request: {
        sessionId: node.id, provider: 'terminal', intent: { type: 'fresh' }, rows: 24, cols: 80,
      } });
      await new Promise(resolve => setTimeout(resolve, 500));

      const burstStarted = performance.now();
      const burst = Array.from({ length: 520 }, () => invoke('get_git_status', { path: repoPath })
        .then(() => null, error => String(error)));
      await new Promise(resolve => setTimeout(resolve, 100));
      const samples = [];
      for (let sample = 0; sample < 12; sample++) {
        samples.push(await measure('heartbeat', invoke('renderer_heartbeat', { visible: true, ipcInFlight: [] })));
        samples.push(await measure('terminal_ack', invoke('acknowledge_pty_output', {
          sessionId: node.id, channelId: 0, sequence: sample, buildRun: false,
        })));
        samples.push(await measure('keystroke', invoke('write_to_agent', { sessionId: node.id, data: String.fromCharCode(13) })));
      }
      const outcomes = await Promise.all(burst);
      const burstMs = performance.now() - burstStarted;
      return { burstMs, burstErrors: outcomes.filter(Boolean).slice(0, 5), burstErrorCount: outcomes.filter(Boolean).length, samples };
    } finally {
      if (node) await invoke('kill_agent', { sessionId: node.id }).catch(() => {});
      if (node) await invoke('delete_agent_node', { nodeId: node.id, removeWorktree: false }).catch(() => {});
      await invoke('delete_mesh', { meshId: mesh.id }).catch(() => {});
    }
  }, repo);

  const worst = {};
  for (const sample of result.samples) {
    worst[sample.kind] = Math.max(worst[sample.kind] ?? 0, sample.ms);
  }
  console.log(JSON.stringify({ ...result, worst }, null, 2));
  const failures = result.samples.filter(sample => sample.error || sample.ms >= 250);
  assert.equal(result.burstErrorCount, 0, `Git workload errors: ${result.burstErrors.join('; ')}`);
  assert.deepEqual(failures, [], 'control-plane sample missed the 250ms budget');
  assert(result.burstMs > 500, `Git burst drained too quickly (${result.burstMs}ms) to prove saturation`);
} finally {
  await browser.close();
}
