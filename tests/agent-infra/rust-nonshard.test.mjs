import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { packageRustTestBinaries } from '../../scripts/ci/package-rust-test-binaries.mjs';
import { repoRoot } from '../../scripts/ci/rust-shards.mjs';

test('non-shard runner executes export and integration binaries without cargo on PATH', async t => {
  const cwd = mkdtempSync(join(tmpdir(), 'buildmesh-rust-nonshard-'));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  writeFileSync(join(cwd, 'Cargo.toml'), '[package]\nname="nonshard-fixture"\nversion="0.1.0"\nedition="2021"\n');
  writeFileSync(join(cwd, 'Cargo.lock'), 'version = 4\n[[package]]\nname = "nonshard-fixture"\nversion = "0.1.0"\n');
  mkdirSync(join(cwd, 'src'));
  mkdirSync(join(cwd, 'tests'));
  writeFileSync(join(cwd, 'src/lib.rs'), '#[test] fn export_bindings_demo() {}\n#[test] fn ordinary_unit_test() {}\n');
  writeFileSync(join(cwd, 'tests/api.rs'), '#[test] fn integration_contract() {}\n');
  await packageRustTestBinaries(cwd);
  const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => name.toLowerCase() !== 'path'));
  env.PATH = join(cwd, 'empty-path');
  const result = spawnSync(process.execPath, [join(repoRoot, 'scripts/ci/run-rust-nonshard.mjs')], { cwd, env, encoding: 'utf8' });
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.match(result.stdout, /test export_bindings_demo \.\.\. ok/);
  assert.doesNotMatch(result.stdout, /test ordinary_unit_test \.\.\. ok/);
  assert.match(result.stdout, /test integration_contract \.\.\. ok/);
});
