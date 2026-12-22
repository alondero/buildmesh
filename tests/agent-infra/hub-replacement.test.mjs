import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { MID_TURN_STATUSES, readMidTurnAgents, waitForAgents } from '../../scripts/wait-for-agents.mjs';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '../..');

function writeDb(path, rows) {
  mkdirSync(dirname(path), { recursive: true });
  const db = new DatabaseSync(path);
  db.exec('CREATE TABLE agent_nodes (name TEXT, status TEXT, provider TEXT)');
  const insert = db.prepare('INSERT INTO agent_nodes VALUES (?, ?, ?)');
  for (const row of rows) insert.run(...row);
  db.close();
}

function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), 'hub-replacement-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  mkdirSync(join(dir, 'scripts'));
  for (const name of ['run.ps1', 'run.sh', 'launcher-common.ps1', 'wait-for-agents.mjs']) {
    cpSync(join(root, 'scripts', name), join(dir, 'scripts', name));
  }
  const events = () => (existsSync(join(dir, 'events')) ? readFileSync(join(dir, 'events'), 'utf8').trim().split(/\r?\n/) : []);
  const minutes = () => readFileSync(join(dir, 'minutes'), 'utf8').trim();
  return { dir, events, minutes };
}

test('the script and the app agree on which statuses are mid-turn', () => {
  const source = readFileSync(join(root, 'src/lib/exitGuard.ts'), 'utf8');
  const list = source.match(/MID_TURN_STATUSES = \[([^\]]*)\]/)[1].match(/\w+/g);
  assert.deepEqual([...list].sort(), [...MID_TURN_STATUSES].sort());
});

test('only agents inside a turn are waited for', async t => {
  const { dir } = fixture(t);
  const path = join(dir, 'buildmesh.db');
  writeDb(path, [
    ['Busy', 'running', 'codex'], ['Asking', 'awaiting_input', 'anthropic'], ['Starting', 'spawning', ''], ['Creating', 'pending', 'codex'],
    ['Done', 'ready', 'codex'], ['Old', 'archived', 'codex'], ['Shell', 'running', 'terminal'],
  ]);
  assert.deepEqual((await readMidTurnAgents(path)).map(a => a.name), ['Asking', 'Busy', 'Creating', 'Starting']);
});

test('the wait ends when the last turn does, and a failed read is never idle', async () => {
  const results = [[{ name: 'A', status: 'running' }], new Error('locked'), []];
  let reads = 0;
  let clock = 0;
  const options = {
    minutes: 1,
    log: () => {},
    now: () => clock,
    pause: async ms => { clock += ms; },
  };
  const read = async () => {
    const result = results[reads++];
    if (result instanceof Error) throw result;
    return result;
  };
  assert.equal(await waitForAgents({ ...options, read }), true);
  assert.equal(reads, 3);
  clock = 0;
  assert.equal(await waitForAgents({ ...options, read: async () => { throw new Error('no such table'); } }), false);
});


function runShell({ dir }, { rows, build = 0, args = [] }) {
  const bin = join(dir, 'bin');
  mkdirSync(bin);
  const stub = (name, body) => {
    writeFileSync(join(bin, name), `#!/usr/bin/env bash\n${body}\n`);
    chmodSync(join(bin, name), 0o755);
  };
  stub('npm', `echo build >> "$EVENTS"; mkdir -p src-tauri/target/release; printf '#!/bin/sh\\necho launch >> "$EVENTS"\\nexec /bin/sleep 5 >/dev/null 2>&1\\n' > src-tauri/target/release/buildmesh; chmod +x src-tauri/target/release/buildmesh; exit ${build}`);
  stub('sleep', 'exec /bin/sleep 0.3');
  stub('pgrep', 'exit 0');
  stub('pkill', 'echo stop >> "$EVENTS"');
  stub('uname', 'echo Linux');
  stub('node', `echo "\${@: -1}" > minutes; exec '${process.execPath}' "\${@:1:$#-1}" 0`);
  writeDb(join(dir, 'data/com.alond.buildmesh/buildmesh.db'), rows);
  const result = spawnSync('bash', ['scripts/run.sh', ...args], {
    cwd: dir,
    encoding: 'utf8',
    timeout: 30_000,
    env: { ...process.env, PATH: `${bin}:${process.env.PATH}`, XDG_DATA_HOME: join(dir, 'data'), EVENTS: join(dir, 'events') },
  });
  return result;
}

const unix = { skip: process.platform === 'win32' && 'run.sh is the Unix launcher' };

test('run.sh builds, then replaces an idle hub', unix, t => {
  const f = fixture(t);
  const result = runShell(f, { rows: [['Done', 'ready', 'codex']] });
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.deepEqual(f.events(), ['build', 'stop', 'launch']);
});

test('run.sh leaves the hub running when agents stay busy, unless told not to wait', unix, t => {
  const busy = [['Busy', 'running', 'codex']];
  const f = fixture(t);
  const waited = runShell(f, { rows: busy, args: ['--wait-minutes', '7'] });
  assert.equal(waited.status, 1);
  assert.equal(f.minutes(), '7');
  assert.match(waited.stdout, /Waiting for 1 agent\(s\) to finish: Busy/);
  assert.match(waited.stdout, /ERROR: agents are still working/);
  assert.deepEqual(f.events(), ['build']);

  const forced = fixture(t);
  assert.equal(runShell(forced, { rows: busy, args: ['--now'] }).status, 0);
  assert.deepEqual(forced.events(), ['build', 'stop', 'launch']);
});

test('run.sh accepts a wait from 1 to 1440 minutes and does nothing otherwise', unix, t => {
  for (const args of [['--wait-minutes', '0'], ['--wait-minutes', '1441'], ['--wait-minutes', '99999999999999999999'], ['--wait-minutes', 'x'], ['--wait-minutes']]) {
    const f = fixture(t);
    const result = runShell(f, { rows: [], args });
    assert.equal(result.status, 1, args.join(' '));
    assert.match(result.stdout, /whole number from 1 to 1440/);
    assert.deepEqual(f.events(), []);
  }
});

test('run.sh leaves the hub running when the build fails', unix, t => {
  const f = fixture(t);
  assert.notEqual(runShell(f, { rows: [], build: 1 }).status, 0);
  assert.deepEqual(f.events(), ['build']);
});


const powershell = ['pwsh', 'powershell.exe'].find(exe => {
  try {
    execFileSync(exe, ['-NoProfile', '-Command', 'exit 0'], { stdio: 'ignore', timeout: 60_000 });
    return true;
  } catch {
    return false;
  }
});
const windowsLauncher = { skip: !powershell && 'PowerShell is not installed' };

function runPowerShell({ dir }, { rows, hub, build = 0, args = '' }) {
  writeDb(join(dir, 'data/com.alond.buildmesh/buildmesh.db'), rows);
  const release = join(dir, 'src-tauri/target/release');
  mkdirSync(join(release, 'x64'), { recursive: true });
  mkdirSync(join(release, 'deps'));
  writeFileSync(join(release, 'conpty.dll'), 'dll');
  writeFileSync(join(release, 'conpty-LICENSE.txt'), 'license');
  writeFileSync(join(release, 'x64/OpenConsole.exe'), 'host');
  const slotB = join(dir, 'src-tauri/target/hub/b');
  mkdirSync(slotB, { recursive: true });
  writeFileSync(join(slotB, 'stale.dll'), 'old');
  writeFileSync(join(release, 'deps/unrelated.dll'), 'no');
  const harness = join(dir, 'harness.ps1');
  writeFileSync(harness, `
$global:Release = Join-Path '${dir}' 'src-tauri\\target\\release'
$global:HubRoot = Join-Path '${dir}' 'src-tauri\\target\\hub'
$global:HubPath = switch ('${hub ?? ''}') {
  'release' { Join-Path $Release 'buildmesh.exe' }
  '' { $null }
  'hidden' { '' }
  default { Join-Path (Join-Path $HubRoot '${hub}') 'buildmesh.exe' }
}
function global:Note($event) { Add-Content -LiteralPath '${join(dir, 'events')}' -Value $event }
function global:Get-Process { if ($null -ne $global:HubPath) { [pscustomobject]@{ Path = $global:HubPath } } }
function global:Stop-Process { param([switch]$Force, $ErrorAction) Note 'stop'; $global:HubPath = $null }
function global:Start-Sleep { }
function global:Remove-Item { param($LiteralPath, [switch]$Recurse, [switch]$Force)
  if ($global:HubPath -eq '' -and $LiteralPath -like '*buildmesh.exe') { throw 'locked' }
  Microsoft.PowerShell.Management\\Remove-Item -LiteralPath $LiteralPath -Recurse:$Recurse -Force:$Force }
function global:node {
  Set-Content -LiteralPath '${join(dir, 'minutes')}' $args[-1]
  $forward = @($args[0..($args.Count - 2)]) + '0'
  & '${process.execPath}' @forward
}
function global:Start-Process { param($Path, [switch]$PassThru)
  Note ('launch ' + (Split-Path (Split-Path $Path) -Leaf)); [pscustomobject]@{ Id = 1; HasExited = $false } }
function global:npm { Note 'build'; Set-Content -LiteralPath (Join-Path $Release 'buildmesh.exe') 'new'; $global:LASTEXITCODE = ${build} }
. '${join(dir, 'scripts', 'run.ps1')}' ${args}
# \`exit\` in a dot-sourced script ends that script, not this one.
exit $LASTEXITCODE
`);
  return spawnSync(powershell, ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', harness], {
    encoding: 'utf8',
    timeout: 60_000,
    env: { ...process.env, APPDATA: join(dir, 'data') },
  });
}

test('run.ps1 builds, stages into the free slot, then replaces an idle hub', windowsLauncher, t => {
  const f = fixture(t);
  const result = runPowerShell(f, { rows: [['Done', 'ready', 'codex']], hub: 'a' });
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.match(result.stdout, /OK - /);
  assert.deepEqual(f.events(), ['build', 'stop', 'launch b']);
  assert.equal(f.minutes(), '30');
  assert.match(result.stdout, /Stopping existing buildmesh/);
  const slot = join(f.dir, 'src-tauri/target/hub/b');
  assert.equal(readFileSync(join(slot, 'buildmesh.exe'), 'utf8').trim(), 'new');
  assert.ok(existsSync(join(slot, 'conpty.dll')));
  assert.ok(existsSync(join(slot, 'conpty-LICENSE.txt')));
  assert.ok(!existsSync(join(slot, 'stale.dll')));
  assert.ok(existsSync(join(slot, 'x64/OpenConsole.exe')));
  assert.ok(!existsSync(join(slot, 'deps')));
});

test('run.ps1 leaves the hub running when agents stay busy or the build fails', windowsLauncher, t => {
  const failed = fixture(t);
  assert.equal(runPowerShell(failed, { rows: [], hub: 'a', build: 1 }).status, 1);
  assert.deepEqual(failed.events(), ['build']);

  const busy = fixture(t);
  const result = runPowerShell(busy, { rows: [['Busy', 'running', 'codex']], hub: 'a', args: '-WaitMinutes 7' });
  assert.equal(busy.minutes(), '7');
  assert.equal(result.status, 1);
  assert.match(result.stdout, /Waiting for 1 agent\(s\) to finish: Busy/);
  assert.match(result.stdout, /ERROR: agents are still working/);
  assert.deepEqual(busy.events(), ['build']);
});

test('run.ps1 removes nothing from a slot whose hub hides its path', windowsLauncher, t => {
  const f = fixture(t);
  const slotA = join(f.dir, 'src-tauri/target/hub/a');
  mkdirSync(join(slotA, 'x64'), { recursive: true });
  writeFileSync(join(slotA, 'buildmesh.exe'), 'running');
  writeFileSync(join(slotA, 'x64/OpenConsole.exe'), 'host');
  const result = runPowerShell(f, { rows: [], hub: 'hidden' });
  assert.equal(result.status, 1);
  assert.match(result.stdout, /could not copy the new build into place: locked/);
  assert.ok(existsSync(join(slotA, 'x64/OpenConsole.exe')));
  assert.deepEqual(f.events(), ['build']);
});

test('a running hub with no readable database is not treated as idle', t => {
  const { dir } = fixture(t);
  const result = spawnSync(process.execPath, ['scripts/wait-for-agents.mjs', '--db', 'missing.db'], { cwd: dir, encoding: 'utf8' });
  assert.equal(result.status, 1);
  assert.match(result.stdout, /agent status is unknown/);
});

test('run.ps1 -Now does not wait, and a hub in the build folder stops first', windowsLauncher, t => {
  const forced = fixture(t);
  const result = runPowerShell(forced, { rows: [['Busy', 'running', 'codex']], hub: 'b', args: '-Now' });
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.deepEqual(forced.events(), ['build', 'stop', 'launch a']);

  const legacy = fixture(t);
  assert.equal(runPowerShell(legacy, { rows: [], hub: 'release' }).status, 0);
  assert.deepEqual(legacy.events(), ['stop', 'build', 'launch a']);
});
