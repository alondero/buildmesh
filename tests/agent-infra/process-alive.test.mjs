import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { processAlive } from '../../scripts/process-alive.mjs';

const linuxOnly = { skip: process.platform !== 'linux' && 'reads /proc' };
const noSuchProcess = () => { throw Object.assign(new Error('kill ESRCH'), { code: 'ESRCH' }); };

async function reapedPid() {
  const child = spawn(process.execPath, ['--version'], { stdio: 'ignore' });
  await once(child, 'exit');
  return child.pid;
}

test('a running process is alive and a reaped one is not', async () => {
  assert.equal(processAlive(process.pid), true);
  assert.equal(processAlive(await reapedPid()), false);
});

test('a process reaped between the signal and the /proc read is not alive', linuxOnly, async t => {
  const pid = await reapedPid();
  const kill = t.mock.method(process, 'kill', noSuchProcess);
  kill.mock.mockImplementationOnce(() => true, 0);
  assert.equal(processAlive(pid), false);
  assert.equal(kill.mock.callCount(), 2);
});

test('a process whose /proc entry is hidden still counts as alive', linuxOnly, async t => {
  const pid = await reapedPid();
  t.mock.method(process, 'kill', () => { throw Object.assign(new Error('kill EPERM'), { code: 'EPERM' }); });
  assert.equal(processAlive(pid), true);
});

test('an exited process that its parent never reaped is not alive', { ...linuxOnly, timeout: 30000 }, async () => {
  const parent = spawn('sh', ['-c', 'sleep 0.5 & echo $!; exec sleep 25'], { stdio: ['ignore', 'pipe', 'ignore'] });
  try {
    const [line] = await once(parent.stdout, 'data');
    const pid = Number(String(line).trim());
    const deadline = Date.now() + 10000;
    while (processAlive(pid) && Date.now() < deadline) await new Promise(done => setTimeout(done, 20));
    assert.equal(processAlive(pid), false);
    assert.doesNotThrow(() => process.kill(pid, 0));
  } finally { parent.kill(); }
});
