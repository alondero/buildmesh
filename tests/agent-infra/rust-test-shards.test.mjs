// Behaviour of the shard runner's process wrapper: a test process is finished
// when it exits, not when every descendant that inherited its pipes lets go.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { cargoConfigEnv, installShardDiagnostics, run, runScope, shardOutcome, testConcurrency, testEnvironment } from '../../scripts/rust-test-shards.mjs';

test('a test binary gets the Cargo config [env] only where the caller has not set the variable, as cargo test does', () => {
  const crate = mkdtempSync(join(tmpdir(), 'buildmesh-shard-env-'));
  try {
    mkdirSync(join(crate, '.cargo'));
    writeFileSync(join(crate, '.cargo', 'config.toml'), '[env]\nTS_RS_EXPORT_DIR = "../src/types/generated"\nOTHER = "from-config"\n');
    const env = testEnvironment({ TS_RS_EXPORT_DIR: 'C:/private/bindings' }, crate);
    assert.equal(env.TS_RS_EXPORT_DIR, 'C:/private/bindings');
    assert.equal(env.OTHER, 'from-config');
    assert.equal(env.CARGO_MANIFEST_DIR, crate);
    assert.equal(testEnvironment({}, crate).TS_RS_EXPORT_DIR, '../src/types/generated');
  } finally {
    rmSync(crate, { recursive: true, force: true });
  }
});

test('--lib limits the run to the library, and rustdoc starts only when an example can run', () => {
  const crate = mkdtempSync(join(tmpdir(), 'buildmesh-shard-scope-'));
  try {
    mkdirSync(join(crate, 'src'));
    writeFileSync(join(crate, 'src', 'lib.rs'), '/// ```text\n/// not code\n/// ```\npub fn a() {}\n');
    assert.deepEqual(runScope([], crate), { libOnly: false, doctests: false });
    writeFileSync(join(crate, 'src', 'lib.rs'), '/// ```\n/// assert!(true);\n/// ```\npub fn a() {}\n');
    assert.deepEqual(runScope([], crate), { libOnly: false, doctests: true });
    assert.deepEqual(runScope(['--lib'], crate), { libOnly: true, doctests: true });
    assert.throws(() => runScope(['--libs'], crate), /Unknown option: --libs/);
  } finally {
    rmSync(crate, { recursive: true, force: true });
  }
});

test('the test binaries keep the owner the runner computed, not the config table', () => {
  assert.equal(cargoConfigEnv().BUILDMESH_TEST_ARTIFACT_OWNER, undefined);
});

// Short enough to keep the suite quick, long enough that the child's own output
// is in the pipe before the cap expires.
const DRAIN_CAP_MS = 500;

function withTempDir(fn) {
  const dir = mkdtempSync(join(tmpdir(), 'buildmesh-shard-run-'));
  return Promise.resolve()
    .then(() => fn(dir))
    .finally(() => rmSync(dir, { recursive: true, force: true }));
}

// The grandchild outlives the child, so nothing but the drain can end the run.
function withWatchdog(work, ms, message) {
  let timer;
  const guard = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(message)), ms);
  });
  return Promise.race([work, guard]).finally(() => clearTimeout(timer));
}

function killTree(pid) {
  if (!Number.isFinite(pid) || pid <= 0) return;
  if (process.platform === 'win32') spawnSync('taskkill', ['/pid', String(pid), '/T', '/F'], { stdio: 'ignore' });
  else { try { process.kill(pid, 'SIGKILL'); } catch { /* already gone */ } }
}

function grandchildPid(pidFile) {
  if (!existsSync(pidFile)) return 0;
  return Number(readFileSync(pidFile, 'utf8').trim()) || 0;
}

// Issue #2374: a Rust test process that exits while a descendant (a lingering
// conhost, a stray cargo child) still holds the stdout/stderr pipes it inherited
// is finished. Waiting for `close` left the local wrapper pending indefinitely.
test('a descendant holding the inherited pipes cannot keep a finished process pending', async () => {
  await withTempDir(async (dir) => {
    const pidFile = join(dir, 'grandchild.pid');
    const grandchild = 'setInterval(() => {}, 1000)';
    // `unref` matters: a Node parent waits for its own spawned child, so the
    // direct child would never exit — and then nothing would be holding the
    // pipes after it. This is the shape from the issue: the child exits, the
    // grandchild stays.
    const child = [
      "const { spawn } = require('node:child_process');",
      "const { writeFileSync } = require('node:fs');",
      `const held = spawn(process.execPath, ['-e', ${JSON.stringify(grandchild)}], { stdio: 'inherit', detached: true });`,
      'held.unref();',
      'writeFileSync(process.env.SHARD_GRANDCHILD_PID, String(held.pid));',
      "console.log('test result: ok. 1 passed; 0 failed');",
    ].join('');

    const started = Date.now();
    let result;
    try {
      result = await withWatchdog(
        run('held-pipes', process.execPath, ['-e', child], {
          drainCapMs: DRAIN_CAP_MS,
          env: { ...process.env, SHARD_GRANDCHILD_PID: pidFile },
        }),
        20_000,
        `run() stayed pending ${20_000}ms after the child exited while its descendant held the pipes`,
      );
    } finally {
      // The descendant is deliberately never killed by the runner, so the test
      // owns it: leaving it running would hold a pipe in the test runner too.
      killTree(grandchildPid(pidFile));
    }

    assert.ok(grandchildPid(pidFile) > 0, 'the fixture never started its descendant');
    assert.equal(result.code, 0, result.output);
    assert.match(result.stdout, /test result: ok\. 1 passed; 0 failed/);
    // Only the cap could have ended this run: the descendant still owned the
    // write end when the result was reported, so the fixture did hold the
    // pipes rather than passing for a reason of its own.
    assert.ok(Date.now() - started >= DRAIN_CAP_MS - 50, 'the run ended before the drain cap, so the descendant was not holding the pipes');
  });
});

test('a shard ending without a test summary is named instead of passing silently', () => {
  assert.equal(shardOutcome({ code: 0, seconds: 4, output: 'test result: ok. 5 passed; 0 failed' }), null);
  assert.equal(shardOutcome({ code: 101, seconds: 2, output: 'test result: FAILED. 0 passed; 1 failed' }), null);
  assert.match(
    shardOutcome({ code: 0, seconds: 4, output: 'Compiling every Rust test target once...' }),
    /exited 0 after 4s without reporting a test result/,
  );
  assert.match(shardOutcome({ code: 1, signal: 'SIGKILL', seconds: 9, output: '' }), /terminated by SIGKILL after 9s/);
});

test('a shard killed by a signal reports that signal', async (t) => {
  if (process.platform === 'win32') return t.skip('POSIX signal exit status only');
  const result = await run('signalled-shard', process.execPath, ['-e', "process.kill(process.pid, 'SIGKILL')"], { drainCapMs: DRAIN_CAP_MS });
  assert.equal(result.signal, 'SIGKILL');
  assert.match(shardOutcome(result), /terminated by SIGKILL/);
});

test('the runner names its own termination instead of exiting without a result', () => {
  const proc = new EventEmitter();
  proc.exited = null;
  proc.exit = (code) => { proc.exited = code; };
  const stop = installShardDiagnostics(proc);
  const messages = [];
  const original = console.error;
  console.error = (message) => messages.push(String(message));
  try {
    proc.emit('SIGTERM');
    proc.emit('uncaughtException', new Error('boom'));
  } finally {
    console.error = original;
    stop();
  }
  const logged = messages.join('\n');
  assert.match(logged, /terminated by SIGTERM before the suite completed/);
  assert.match(logged, /crashed before the suite completed: Error: boom/);
  assert.equal(proc.exited, 1, 'the last diagnostic exit wins');
  assert.equal(proc.listenerCount('SIGTERM'), 0, 'restoring removes the handlers');
});

test('a normal shard run keeps its output and a failing exit code', async () => {
  const result = await run('failing-shard', process.execPath, [
    '-e',
    "console.log('test result: FAILED. 0 passed; 1 failed'); process.exit(101)",
  ], { drainCapMs: DRAIN_CAP_MS });
  assert.equal(result.code, 101, result.output);
  assert.match(result.output, /test result: FAILED\. 0 passed; 1 failed/);
});

test('the shard runner keeps a UTF-8 test name split across pipe reads', async () => {
  const child = [
    'process.stdout.write(Buffer.from([100, 98, 58, 58, 195]), () => {',
    '  setTimeout(() => process.stdout.write(Buffer.from([169, 58, 32, 116, 101, 115, 116, 10])), 100);',
    '});',
  ].join('\n');
  const result = await run('list-test-names', process.execPath, ['-e', child]);
  assert.equal(result.code, 0, result.output);
  assert.equal(result.stdout, 'db::é: test\n');
});

test('a process that cannot be started reports the spawn failure instead of hanging', async () => {
  const result = await run('missing-shard', join(tmpdir(), 'buildmesh-no-such-binary-2374'), [], {
    drainCapMs: DRAIN_CAP_MS,
  });
  assert.equal(result.code, 127, result.output);
  assert.match(result.output, /ENOENT/);
});

test('the test processes share the cores instead of each claiming all of them', () => {
  for (const cores of [4, 8, 16, 24, 64]) {
    const { slots, threads } = testConcurrency({}, cores);
    assert.ok(slots * Number(threads) <= cores, `${slots} processes x ${threads} threads on ${cores} cores`);
    assert.ok(Number(threads) >= 1);
  }
  assert.deepEqual(testConcurrency({}, 24), { slots: 4, threads: '6' });
  assert.deepEqual(testConcurrency({ BUILDMESH_RUST_TEST_THREADS: '1' }, 24), { slots: 4, threads: '1' });
  assert.deepEqual(testConcurrency({ BUILDMESH_RUST_TEST_JOBS: '2' }, 24), { slots: 2, threads: '12' });
  assert.deepEqual(testConcurrency({ BUILDMESH_RUST_TEST_CORES: '12', BUILDMESH_RUST_TEST_JOBS: '2' }, 24), { slots: 2, threads: '6' });
  assert.deepEqual(testConcurrency({ RUST_TEST_THREADS: '3' }, 24), { slots: 4, threads: '3' });
});
