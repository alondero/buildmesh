import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { BASELINE_PATH, checkAll, compare, helpNames, parseVersion, summaryTable } from '../../scripts/check-harness-cli-drift.mjs';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const baseline = JSON.parse(fs.readFileSync(BASELINE_PATH, 'utf8'));
const row = { version: '2.1.0', flags: ['--resume', '--model'] };

test('a minor release that keeps its flags is not drift', () => {
  assert.deepEqual(compare(row, { version: '2.9.3', flags: ['--resume', '--model'] }), []);
});

test('a major release and a dropped flag are each named', () => {
  assert.deepEqual(compare(row, { version: '3.0.0', flags: ['--model'] }),
    ['major version 2.1.0 → 3.0.0', 'help no longer names --resume']);
});

test('a CLI that could not be checked is never reported as unchanged', async () => {
  const results = await checkAll({ checked: { a: row, b: row } }, ['a', 'b'], async () => { throw new Error('registry is down'); });
  assert.deepEqual(results.map(result => result.changes), [['could not be checked: registry is down'], ['could not be checked: registry is down']]);
  assert.match(summaryTable(results, { c: 'no package' }), /\| c \| — \| — \| not checked: no package \|/);
});

test('a flag is found only as itself', () => {
  assert.equal(helpNames('  --model-name <x>', '--model'), false);
  assert.equal(helpNames('  -m, --model <x>', '--model'), true);
  assert.equal(helpNames('  -m, --model=<x>', '-m'), true);
  assert.equal(helpNames('run --no-m', '-m'), false);
});

test('versions are read from what each CLI prints', () => {
  assert.equal(parseVersion('2.1.358 (Claude Code)'), '2.1.358');
  assert.equal(parseVersion('opencode2 v0.0.0-beta-17823'), '0.0.0-beta-17823');
  assert.equal(parseVersion('no version here'), null);
});

test('the baseline accounts for every harness, and lists only flags Buildmesh passes', () => {
  const { ids } = JSON.parse(fs.readFileSync(path.join(repoRoot, 'src/types/generated/HarnessCapabilitiesTable.json'), 'utf8'));
  assert.deepEqual([...Object.keys(baseline.checked), ...Object.keys(baseline.unchecked)].sort(), [...ids].sort());
  const provider = path.join(repoRoot, 'src-tauri/src/agent/provider');
  const shared = fs.readFileSync(path.join(provider, 'mod.rs'), 'utf8');
  for (const [id, { flags, unlisted = [] }] of Object.entries(baseline.checked)) {
    const source = shared + fs.readFileSync(path.join(provider, 'adapters', `${id}.rs`), 'utf8');
    for (const flag of [...flags, ...unlisted]) assert.ok(source.includes(`"${flag}`), `${id} does not pass ${flag}`);
  }
});

test('the weekly job has no secrets and nothing to spend', () => {
  const workflow = fs.readFileSync(path.join(repoRoot, '.github/workflows/build.yml'), 'utf8');
  const job = workflow.split('  harness-cli-drift:\n')[1].split('\n\n')[0];
  assert.match(job, /github\.event_name == 'schedule'/);
  assert.match(job, /persist-credentials: false/);
  assert.doesNotMatch(job, /secrets\.|GITHUB_TOKEN|permissions:/);
  assert.match(workflow, /needs: \[[^\]]*harness-cli-drift\]/);
});
