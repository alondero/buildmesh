import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const script = fileURLToPath(new URL('../../scripts/ci/retry-resource-busy.mjs', import.meta.url));
const CREATE_FAILED = 'bundle_dmg.sh: hdiutil: create failed - Resource busy';
const EJECT_FAILED = 'hdiutil: couldn\'t eject "disk2" - Resource busy';

function runScripted(outcomes, options = ['--delay-seconds', '0']) {
  const dir = mkdtempSync(path.join(tmpdir(), 'retry-resource-busy-'));
  try {
    const counter = path.join(dir, 'runs');
    const command = path.join(dir, 'command.mjs');
    writeFileSync(counter, '0');
    writeFileSync(command, `
      import { readFileSync, writeFileSync } from 'node:fs';
      const outcomes = ${JSON.stringify(outcomes)};
      const run = Number(readFileSync(${JSON.stringify(counter)}, 'utf8'));
      writeFileSync(${JSON.stringify(counter)}, String(run + 1));
      const { code, text = '', stream = 'stderr' } = outcomes[Math.min(run, outcomes.length - 1)];
      process[stream].write(text + '\\n');
      process.exitCode = code;
    `);
    const result = spawnSync(process.execPath, [script, ...options, '--', process.execPath, command], { encoding: 'utf8' });
    return { ...result, runs: Number(readFileSync(counter, 'utf8')) };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test('a passing command runs once without a warning', () => {
  const result = runScripted([{ code: 0, text: 'bundled', stream: 'stdout' }]);
  assert.equal(result.status, 0);
  assert.equal(result.runs, 1);
  assert.match(result.stdout, /bundled/);
  assert.doesNotMatch(result.stdout, /::warning::/);
});

for (const [name, text] of [['creating', CREATE_FAILED], ['ejecting', EJECT_FAILED]]) {
  test(`a busy disk image while ${name} is retried and the retry is reported`, () => {
    const result = runScripted([{ code: 1, text }, { code: 0 }]);
    assert.equal(result.status, 0);
    assert.equal(result.runs, 2);
    assert.match(result.stderr, /Resource busy/);
    assert.match(result.stdout, /::warning::.*attempt 1 of 4/);
  });
}

test('any other failure stops at once with its own exit code', () => {
  const result = runScripted([{ code: 7, text: 'failed to sign app' }, { code: 0 }]);
  assert.equal(result.status, 7);
  assert.equal(result.runs, 1);
});

test('a different failure after a busy one is not retried', () => {
  const result = runScripted([{ code: 1, text: CREATE_FAILED }, { code: 5, text: 'failed to sign app' }, { code: 0 }]);
  assert.equal(result.status, 5);
  assert.equal(result.runs, 2);
});

test('a disk image that stays busy fails after four attempts', () => {
  const result = runScripted([{ code: 3, text: CREATE_FAILED }]);
  assert.equal(result.status, 3);
  assert.equal(result.runs, 4);
});

test('a missing command is a usage error', () => {
  const result = spawnSync(process.execPath, [script, '--'], { encoding: 'utf8' });
  assert.equal(result.status, 2);
  assert.match(result.stderr, /Usage:/);
});

test('a command that cannot start fails without a retry', () => {
  const result = spawnSync(process.execPath, [script, '--', 'buildmesh-no-such-command'], { encoding: 'utf8' });
  assert.equal(result.status, 127);
  assert.doesNotMatch(result.stdout, /::warning::/);
});

test('a helper left holding the output pipe does not hang the step', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'retry-resource-busy-helper-'));
  const pidFile = path.join(dir, 'pid');
  try {
    const command = path.join(dir, 'command.mjs');
    writeFileSync(command, `
      import { spawn } from 'node:child_process';
      import { writeFileSync } from 'node:fs';
      const helper = spawn(process.execPath, ['-e', 'process.stdin.resume(); setInterval(() => {}, 60000)'], { detached: true, stdio: ['ignore', 'inherit', 'inherit'] });
      writeFileSync(${JSON.stringify(pidFile)}, String(helper.pid));
      helper.unref();
      console.error('failed to sign app');
      process.exitCode = 6;
    `);
    const result = spawnSync(process.execPath, [script, '--', process.execPath, command], { encoding: 'utf8', timeout: 15000 });
    assert.equal(result.status, 6);
    assert.match(result.stderr, /failed to sign app/);
  } finally {
    process.kill(Number(readFileSync(pidFile, 'utf8')), 'SIGKILL');
    rmSync(dir, { recursive: true, force: true });
  }
});
