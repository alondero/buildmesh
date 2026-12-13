import { spawn } from 'node:child_process';
import { createServer } from 'node:net';
import { mkdtemp, readdir, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { createRequire } from 'node:module';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { startDevServer, stopDevServer } from '../../scripts/ui-shot-server.mjs';

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const require = createRequire(import.meta.url);
const viteEntrypoint = resolve(dirname(require.resolve('vite/package.json')), 'bin', 'vite.js');

const children = new Set<any>();

async function freePort() {
  const server = createServer();
  await new Promise<void>((resolvePromise, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolvePromise);
  });
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('Could not determine the free port');
  const port = address.port;
  await new Promise<void>((resolvePromise, reject) => server.close((error) => error ? reject(error) : resolvePromise()));
  return port;
}

/** A listener that holds a port and answers `respond` when asked. */
async function listening(respond?: (socket: any) => void) {
  const sockets = new Set<any>();
  const server = createServer((socket) => {
    sockets.add(socket);
    if (respond) respond(socket);
    else socket.on('data', () => {});
  });
  server.on('connection', (socket) => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
  });
  await new Promise<void>((resolvePromise, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolvePromise);
  });
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('Could not determine the free port');
  return {
    port: address.port,
    async close() {
      for (const socket of sockets) socket.destroy();
      await new Promise<void>((resolvePromise) => server.close(() => resolvePromise()));
    },
  };
}

afterEach(async () => {
  for (const child of children) await stopDevServer(child);
  children.clear();
});

/** Paths compared as forward-slash strings, folded to lower case where the file system is. */
function comparable(value: string) {
  const normalized = value.replaceAll('\\', '/').replace(/\/+$/, '');
  return process.platform === 'win32' ? normalized.toLowerCase() : normalized;
}

/** Whether `child` sits inside `parent`. */
function isInside(child: string, parent: string) {
  const from = comparable(parent);
  const to = comparable(child);
  return to === from || to.startsWith(`${from}/`);
}

function transientSocketFailure(error: unknown) {
  const cause = (error as { cause?: { code?: string } }).cause;
  return error instanceof TypeError && ['ECONNRESET', 'ECONNREFUSED', 'EPIPE'].includes(cause?.code ?? '');
}

interface ServerContext {
  label: string;
  child?: any;
}

const childOutput = new WeakMap<object, () => string>();

function hasExited(child: any) {
  return child.exitCode !== null || child.signalCode !== null;
}

function describeChild(child: any) {
  if (!child) return 'no child process was recorded';
  const how = child.exitCode !== null && child.exitCode !== undefined
    ? `exited with code ${child.exitCode}`
    : child.signalCode
      ? `was killed by signal ${child.signalCode}`
      : 'is still running';
  return `child pid=${child.pid ?? 'unknown'} ${how}`;
}

function rememberOutput(current: string, chunk: unknown) {
  return `${current}${chunk}`.slice(-4000);
}

function runLookup(command: string, args: string[], timeoutMs = 20000) {
  return new Promise<string>((resolvePromise) => {
    let output = '';
    let settled = false;
    const child = spawn(command, args, { stdio: ['ignore', 'pipe', 'pipe'] });
    const settle = (value: string) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolvePromise(value);
    };
    const timer = setTimeout(() => {
      child.kill();
      settle(output);
    }, timeoutMs);
    child.stdout?.on('data', (chunk) => { output += chunk; });
    child.stderr?.resume();
    child.once('error', () => settle(output));
    child.once('close', () => settle(output));
  });
}

async function listeningProcesses(port: number): Promise<{ pid: number; name?: string }[]> {
  try {
    if (process.platform === 'win32') {
      const script = `$connections = Get-NetTCPConnection -LocalPort ${port} -State Listen -ErrorAction SilentlyContinue; if ($connections) { foreach ($ownerPid in ($connections.OwningProcess | Sort-Object -Unique)) { $process = Get-Process -Id $ownerPid -ErrorAction SilentlyContinue; if ($process) { "pid=$ownerPid name=$($process.ProcessName)" } else { "pid=$ownerPid" } } }`;
      const output = await runLookup('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script]);
      return [...output.matchAll(/pid=(\d+)(?: name=(\S+))?/g)]
        .map((match) => ({ pid: Number(match[1]), name: match[2] }));
    }
    const lsof = await runLookup('lsof', ['-nP', `-iTCP:${port}`, '-sTCP:LISTEN', '-F', 'pc'], 5000);
    const fromLsof = [...lsof.matchAll(/^p(\d+)\r?\nc(\S+)/gm)]
      .map((match) => ({ pid: Number(match[1]), name: match[2] }));
    if (fromLsof.length > 0) return fromLsof;
    const ss = await runLookup('ss', ['-ltnp', `sport = :${port}`], 5000);
    return [...ss.matchAll(/users:\(\("([^"]+)",pid=(\d+)/g)]
      .map((match) => ({ pid: Number(match[2]), name: match[1] }));
  } catch {
    return [];
  }
}

async function describePortOwner(resource: string, child?: any) {
  let port: number;
  try {
    port = Number(new URL(resource).port);
  } catch {
    return '';
  }
  if (!port) return '';
  const owners = await listeningProcesses(port).catch(() => []);
  if (owners.length === 0) return `no process is listening on port ${port}`;
  return owners.map((owner) => {
    const relationship = child?.pid === undefined
      ? 'owns the port'
      : child.pid === owner.pid
        ? 'the child itself still owns the port'
        : 'a different process owns the port';
    return `port ${port}: pid=${owner.pid}${owner.name ? ` name=${owner.name}` : ''} (${relationship})`;
  }).join('; ');
}

async function describeFetchFailure(resource: string | URL, attempts: number, error: unknown, context?: ServerContext) {
  const cause = (error as { cause?: { code?: string; message?: string } }).cause;
  const detail = [cause?.code, cause?.message].filter(Boolean).join(': ')
    || (error as Error)?.message
    || String(error);
  const parts = [`fetch to ${String(resource)} failed after ${attempts} attempt(s): ${detail}`];
  if (context?.label) parts.push(`server: ${context.label}`);
  if (context?.child) parts.push(describeChild(context.child));
  const output = context?.child ? childOutput.get(context.child)?.().trim() : undefined;
  if (output) parts.push(`child output: ${output}`);
  const owner = await describePortOwner(String(resource), context?.child);
  if (owner) parts.push(owner);
  return parts.join('; ');
}

async function fetchWithRetries<T>(resource: string | URL, context: ServerContext | undefined, run: () => Promise<T>) {
  for (let attempt = 0; ; attempt++) {
    try {
      return await run();
    } catch (error) {
      if (!transientSocketFailure(error) || attempt >= 19) {
        throw new Error(await describeFetchFailure(resource, attempt + 1, error, context), { cause: error });
      }
      await new Promise((resolvePromise) => setTimeout(resolvePromise, 250));
    }
  }
}

async function fetchText(resource: string | URL, context?: ServerContext) {
  return fetchWithRetries(resource, context, async () => (await fetch(resource)).text());
}

async function fetchStatus(resource: string | URL, context?: ServerContext) {
  return fetchWithRetries(resource, context, async () => {
    const response = await fetch(resource);
    await response.text().catch(() => undefined);
    return response.status;
  });
}

/**
 * The directory a server serves its optimized dependencies from, read from the
 * URLs it hands the browser. A served URL names the cache directory, so this
 * observes where the server really put its optimizer output.
 */
async function dependencyDirectory(url: string, root = repoRoot, context?: ServerContext) {
  const text = await fetchText(`${url}/src/main.tsx`, context);
  const match = text.match(/["']([^"']+\/deps\/[^"']+)["']/);
  if (!match) throw new Error(`the ${context?.label ?? 'unknown'} server at ${url} served no optimized dependency URL`);
  const pathname = decodeURIComponent(new URL(match[1], url).pathname);
  // `/@fs/C:/checkout/.tmp/vite/deps/react.js` names an absolute path;
  // `/.tmp/vite/deps/react.js` is relative to the server's root.
  const absolute = pathname.startsWith('/@fs/')
    ? pathname.slice(4).replace(/^\/([a-zA-Z]:)/, '$1')
    : resolve(root, `.${pathname}`);
  const normalized = absolute.replaceAll('\\', '/');
  const marker = normalized.toLowerCase().indexOf('/deps/');
  if (marker < 0) throw new Error(`unexpected dependency URL: ${pathname}`);
  return normalized.slice(0, marker);
}

/**
 * The optimized dependency graph a browser fetches: the entry's shims and the
 * bundles those shims re-export from.
 */
async function dependencyGraph(url: string, context?: ServerContext) {
  const text = await fetchText(`${url}/src/main.tsx`, context);
  const shims = [...text.matchAll(/from\s+["']([^"']+\/deps\/[^"']+)["']/g)]
    .map((match) => new URL(match[1], url));
  const bundles: URL[] = [];
  for (const shim of shims) {
    const body = await fetchText(shim, context);
    for (const match of body.matchAll(/from\s+["']([^"']+\/deps\/[^"']+)["']/g)) {
      bundles.push(new URL(match[1], shim));
    }
  }
  return { shims, bundles };
}

/**
 * Start this worktree's own Vite server, the way `npm run dev` does: this
 * checkout's configuration and no private cache directory.
 */
async function startWorktreeDevServer(url: string, timeoutMs = 120000) {
  const env = { ...process.env };
  delete env.BUILDMESH_VITE_CACHE_DIR;
  const child = spawn(
    process.execPath,
    [viteEntrypoint, '--host', '127.0.0.1', '--port', new URL(url).port],
    { cwd: repoRoot, env, stdio: ['ignore', 'pipe', 'pipe'] },
  );
  children.add(child);
  let output = '';
  const remember = (chunk: unknown) => { output = rememberOutput(output, chunk); };
  child.stdout?.on('data', remember);
  child.stderr?.on('data', remember);
  childOutput.set(child, () => output);
  const exited = () => (hasExited(child)
    ? new Error(`the worktree dev server at ${url}: ${describeChild(child)} before it could answer.${output.trim() ? `\n${output.trim()}` : ''}`)
    : null);
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const exitBeforeProbe = exited();
    if (exitBeforeProbe) throw exitBeforeProbe;
    let ready = false;
    try {
      const probeMs = Math.min(Math.max(1, deadline - Date.now()), 5000);
      const response = await fetch(url, { signal: AbortSignal.timeout(probeMs) });
      ready = response.ok;
    } catch { /* the server is not answering yet */ }
    if (ready) {
      const exitAfterProbe = exited();
      if (exitAfterProbe) throw exitAfterProbe;
      return child;
    }
    const exitAfterFailedProbe = exited();
    if (exitAfterFailedProbe) throw exitAfterFailedProbe;
    await new Promise((resolvePromise) => setTimeout(resolvePromise, 200));
  }
  const owner = await describePortOwner(url, child);
  const state = describeChild(child);
  const tail = output.trim();
  await stopDevServer(child);
  throw new Error(
    `the worktree dev server did not answer at ${url} within ${timeoutMs}ms; ${state}; ${owner}${tail ? `; child output: ${tail}` : ''}`,
  );
}

async function startOnFreshPort(
  label: string,
  start: (url: string, timeoutMs: number) => Promise<any>,
  budgetMs = 90000,
) {
  const deadline = Date.now() + budgetMs;
  let lastError: unknown;
  let attempts = 0;
  while (Date.now() < deadline) {
    attempts++;
    const url = `http://127.0.0.1:${await freePort()}`;
    try {
      const child = await start(url, Math.max(1, deadline - Date.now()));
      if (!child) throw new Error(`did not start a server at ${url} (another process already serves that URL)`);
      return { url, child };
    } catch (error) {
      lastError = error;
    }
  }
  throw new Error(`the ${label} server did not start within ${budgetMs}ms after ${attempts} attempt(s) on fresh ports`, { cause: lastError });
}

describe('ui-shot Vite server', () => {
  it("keeps each server's dependency cache inside this worktree and out of a shared node_modules", async () => {
    // The optimizer cache is the on-disk state two Vite servers can share.
    // Vite removes `<cacheDir>/deps` when it starts with a config hash that
    // differs from the cached one, and that hash covers the absolute root, so
    // servers in different worktrees compute different hashes. With Vite's
    // default `node_modules/.vite` — one directory when the worktrees share a
    // node_modules junction — the second server removed the dependency graph
    // the first one was serving, and the browser got `504 (Outdated Optimize
    // Dep)` instead of the app (#2515). The served dependency URLs name the
    // directory each server used, so this observes the layout instead of
    // reading the configuration text.
    const worktreeServer = await startOnFreshPort('worktree', (serverUrl, timeoutMs) => startWorktreeDevServer(serverUrl, timeoutMs));
    const url = worktreeServer.url;
    const worktree = worktreeServer.child;

    const uiShotServer = await startOnFreshPort('ui-shot', (serverUrl, timeoutMs) => startDevServer(serverUrl, { timeoutMs }));
    const uiShotUrl = uiShotServer.url;
    const uiShot = uiShotServer.child;
    children.add(uiShot);

    const servers: ServerContext[] = [
      { label: 'worktree', child: worktree },
      { label: 'ui-shot', child: uiShot },
    ];
    const worktreeCache = await dependencyDirectory(url, repoRoot, servers[0]);
    const uiShotCache = await dependencyDirectory(uiShotUrl, repoRoot, servers[1]);

    // Inside this checkout: a sibling worktree's directory is a different path.
    expect(isInside(worktreeCache, repoRoot)).toBe(true);
    expect(isInside(uiShotCache, repoRoot)).toBe(true);
    // Outside node_modules: a junction may share that directory between
    // worktrees, and Vite's default cache lives there.
    expect(isInside(worktreeCache, resolve(repoRoot, 'node_modules'))).toBe(false);
    expect(isInside(uiShotCache, resolve(repoRoot, 'node_modules'))).toBe(false);
    // Not the same directory: two servers on one cache remove each other's
    // dependency graph.
    expect(comparable(worktreeCache)).not.toBe(comparable(uiShotCache));

    // Each server still serves its dependency graph while the other one runs.
    for (const [index, serverUrl] of [url, uiShotUrl].entries()) {
      const { bundles } = await dependencyGraph(serverUrl, servers[index]);
      expect(bundles.length, 'the optimizer must expose bundles behind the dependency shims').toBeGreaterThan(0);
      for (const bundle of bundles) {
        const status = await fetchStatus(bundle, servers[index]);
        expect(status, `${bundle.pathname} must survive the other server`).toBe(200);
      }
    }

    await stopDevServer(worktree);
    children.delete(worktree);
  }, 180000);

  it('names the server, its child and the process listening on the port when fetches keep failing', async () => {
    const resetter = await listening((socket) => {
      socket.on('error', () => {});
      socket.destroy();
    });
    const child = { pid: 424242, exitCode: 7, signalCode: null };
    try {
      const failure = await dependencyGraph(`http://127.0.0.1:${resetter.port}`, { label: 'worktree', child })
        .catch((error: unknown) => error);
      const message = (failure as Error)?.message;
      expect(typeof message).toBe('string');
      expect(message).toContain('server: worktree');
      expect(message).toContain(`http://127.0.0.1:${resetter.port}/src/main.tsx`);
      expect(message).toContain('child pid=424242 exited with code 7');
      expect(message).toContain(`port ${resetter.port}`);
      expect(message).toContain('a different process owns the port');
      if (process.platform === 'win32') expect(message).toContain(`pid=${process.pid}`);
    } finally {
      await resetter.close();
    }
  }, 120000);

  it('reports the worktree server exiting instead of polling a port it no longer owns', async () => {
    const occupied = await listening();
    try {
      const url = `http://127.0.0.1:${occupied.port}`;
      await expect(startWorktreeDevServer(url, 20000)).rejects.toThrow(/exited with code/);
    } finally {
      await occupied.close();
    }
  }, 60000);

  it('isolates optimizer caches for concurrent servers and removes them on stop', async () => {
    const cacheRoot = await mkdtemp(join(tmpdir(), 'buildmesh-vite-caches-'));
    const owned: any[] = [];
    const dependencies: URL[] = [];
    const servedDirectories: string[] = [];
    try {
      // Warm the first graph before starting the second. Each must remain
      // readable after the other server initializes its optimizer.
      for (let i = 0; i < 2; i++) {
        const started = await startOnFreshPort(
          'ui-shot',
          (serverUrl, timeoutMs) => startDevServer(serverUrl, { timeoutMs, cacheRoot }),
          45000,
        );
        const url = started.url;
        const child = started.child;
        owned.push(child);
        children.add(child);
        const entryText = await fetchText(`${url}/src/main.tsx`);
        const imports = [...entryText.matchAll(/from\s+["']([^"']+\/deps\/[^"']+)["']/g)];
        expect(imports.length).toBeGreaterThan(0);
        dependencies.push(...imports.map(match => new URL(match[1], url)));
        servedDirectories.push(await dependencyDirectory(url));
      }
      // Each server serves its graph from its own directory, not from a shared
      // one: a shared cache is deleted by whichever server starts last.
      expect(comparable(servedDirectories[0])).not.toBe(comparable(servedDirectories[1]));
      const directories = await readdir(cacheRoot);
      expect(directories).toHaveLength(2);
      const metadata = await Promise.all(directories.map(async directory => {
        const file = join(cacheRoot, directory, 'deps/_metadata.json');
        await expect.poll(async () => readFile(file, 'utf8').catch(() => ''), { timeout: 30000 }).not.toBe('');
        return JSON.parse(await readFile(file, 'utf8'));
      }));
      for (const graph of metadata) expect(Object.keys(graph.optimized)).toContain('react');
      for (const dependency of dependencies) {
        const status = await fetchStatus(dependency);
        expect(status, `${dependency} must survive the other optimizer's startup`).toBe(200);
      }
      await Promise.all(owned.map(child => stopDevServer(child)));
      expect(await readdir(cacheRoot)).toEqual([]);
      for (const child of owned) children.delete(child);
    } finally {
      for (const child of owned) await stopDevServer(child);
      await rm(cacheRoot, { recursive: true, force: true });
    }
  }, 120000);

  it('starts the worktree Vite entrypoint and stops the direct child', async () => {
    const port = await freePort();
    const url = `http://127.0.0.1:${port}`;
    const child = await startDevServer(url, { timeoutMs: 15000 });
    expect(child).not.toBeNull();
    children.add(child);

    expect(await fetchStatus(url)).toBe(200);
    expect(child.exitCode).toBeNull();

    await stopDevServer(child);
    expect(child.killed).toBe(true);
    children.delete(child);
    await expect(fetch(url)).rejects.toThrow();
  }, 60000);

  it('gives up on a listener that accepts connections but never answers, within its budget', async () => {
    // Each readiness probe is bounded by the time left in the budget, so a probe
    // that starts near the deadline cannot run a whole window past it — the
    // overrun issue #2063 exists to prevent.
    //
    // Driven through the reuse path because it spawns no Vite child, so the phase
    // is the polling loop alone and the total does not depend on when a child
    // happens to exit.
    const timeoutMs = 7000;
    const hung = await listening();

    const startedAt = Date.now();
    try {
      await expect(startDevServer(`http://127.0.0.1:${hung.port}`, { timeoutMs })).rejects.toThrow(
        'is listening but did not answer',
      );
      // Within the budget, with a margin far smaller than the overrun it
      // rejects: the broken run took 10.3s, so a 2s margin still catches it
      // while leaving room for a loaded machine.
      expect(Date.now() - startedAt).toBeLessThan(timeoutMs + 2000);
    } finally {
      await hung.close();
    }
  }, 60000);

  it('reuses a live dev server whose first response is slower than a probe', async () => {
    // A server that already owns the URL must be reused even if its first
    // response is slow. Deciding reuse by HTTP alone made a slow server look
    // dead and spawned a second Vite on a taken port, breaking the documented
    // contract that this returns null when the URL is already served (#2063).
    const slowResponseMs = 6000;
    const slow = await listening((socket) => {
      socket.on('data', () => {
        setTimeout(
          () => socket.end('HTTP/1.1 200 OK\r\nContent-Length: 2\r\nConnection: close\r\n\r\nok'),
          slowResponseMs,
        );
      });
    });

    try {
      // null is the contract: the URL is served, so nothing is spawned and the
      // response is waited out rather than abandoned.
      expect(await startDevServer(`http://127.0.0.1:${slow.port}`, { timeoutMs: 30000 })).toBeNull();
    } finally {
      await slow.close();
    }
  }, 60000);
});
