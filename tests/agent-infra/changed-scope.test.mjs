import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { categorisePath, classifyPaths } from '../../scripts/ci/changed-scope.mjs';

const script = fileURLToPath(new URL('../../scripts/ci/changed-scope.mjs', import.meta.url));

test('rust-only changes run the Rust graph and skip the frontend suites', () => {
  assert.deepEqual(classifyPaths(['src-tauri/src/services/mesh.rs']), { rust: true, frontend: false });
  assert.deepEqual(classifyPaths(['src-tauri/src/db/mod.rs']), { rust: true, frontend: false });
});

// Issue #2323: Cargo does not enforce the invariants these files hold for the
// JavaScript contract tests, so a change to them must also run Vitest.
test('src-tauri paths a Vitest contract test reads run both graphs', () => {
  const paths = [
    'src-tauri/src/lib.rs',
    'src-tauri/Cargo.toml',
    'src-tauri/Cargo.lock',
    'src-tauri/tauri.conf.json',
    'src-tauri/capabilities/default.json',
    'src-tauri/src/commands/mesh.rs',
    'src-tauri/src/http/routes/attention.rs',
    'src-tauri/src/services/mod.rs',
    'src-tauri/src/startup/mod.rs',
    'src-tauri/src/agent/process/commands.rs',
    'src-tauri/src/agent/provider/adapters/opencode_attention_plugin.js',
  ];
  for (const path of paths) {
    assert.equal(categorisePath(path), 'both', path);
    assert.deepEqual(classifyPaths([path]), { rust: true, frontend: true }, path);
  }
});

// The rest of src-tauri/src is Rust-only: reserving the frontend suites for the
// audited contract inputs keeps the Rust-only savings the split exists for.
test('ordinary Rust implementation files stay Rust-only', () => {
  for (const path of [
    'src-tauri/src/agent/spawn.rs',
    'src-tauri/src/services/transcript_reader/mod.rs',
    'src-tauri/src/http/ws.rs',
  ]) {
    assert.equal(categorisePath(path), 'rust', path);
    assert.deepEqual(classifyPaths([path]), { rust: true, frontend: false }, path);
  }
});

test('frontend-only changes run the frontend suites and skip the Rust graph', () => {
  assert.deepEqual(classifyPaths(['src/App.tsx']), { rust: false, frontend: true });
  assert.deepEqual(classifyPaths(['tests/unit/store.test.ts']), { rust: false, frontend: true });
  assert.deepEqual(classifyPaths(['playwright.config.base.ts']), { rust: false, frontend: true });
});

test('generated bindings changes run both graphs so the drift gate runs', () => {
  // src/types/generated/ is produced by ts-rs during cargo test and is
  // drift-gated only by the rust-bindings job. Classifying it as frontend
  // alone would let a hand-edited binding merge while every Rust check
  // reports green-by-skip (review of PR #1991).
  assert.equal(categorisePath('src/types/generated/bindings.ts'), 'both');
  assert.deepEqual(classifyPaths(['src/types/generated/bindings.ts']), { rust: true, frontend: true });
  assert.deepEqual(classifyPaths(['src/types/generated/file.ts']), { rust: true, frontend: true });
});

test('docs-only changes trigger neither graph', () => {
  assert.deepEqual(classifyPaths(['docs/development/releasing.md']), { rust: false, frontend: false });
  assert.deepEqual(classifyPaths(['README.md']), { rust: false, frontend: false });
  assert.deepEqual(classifyPaths(['CLAUDE.md', '.claude/skills/verify/SKILL.md']), { rust: false, frontend: false });
});

test('ordinary scripts and GitHub configuration skip the Rust graph', () => {
  for (const path of [
    'scripts/idle-animation-probe.mjs',
    'scripts/ui-mock/hub-fixtures.mjs',
    'scripts/generate-android-circuit-wire.mjs',
    'scripts/ci/new-tool.mjs',
    'scripts/harness-plan.mjs.backup',
    '.github/dependabot.yml',
    './scripts/idle-animation-probe.mjs',
    'scripts\\ui-mock\\hub-fixtures.mjs',
  ]) {
    assert.equal(categorisePath(path), 'frontend', path);
    assert.deepEqual(classifyPaths([path]), { rust: false, frontend: true }, path);
  }
});

test('scripts controlling Rust verification or supplying Rust build inputs run both graphs', () => {
  for (const path of [
    'scripts/harness.mjs',
    'scripts/harness-plan.mjs',
    'scripts/vitest-rust-inputs.mjs',
    'scripts/harness-check.mjs',
    'scripts/harness-lanes.mjs',
    'scripts/harness-state.mjs',
    'scripts/agent-tests.mjs',
    'scripts/ci/changed-scope.mjs',
    'scripts/ci/run-guarded.mjs',
    'scripts/rust-test-shards.mjs',
    'scripts/rust-local-rustflags.mjs',
    'scripts/ci/rust-shards.mjs',
    'scripts/ci/run-rust-shard.mjs',
    'scripts/ci/run-rust-nonshard.mjs',
    'scripts/ci/run-rust-fuzz-smoke.mjs',
    'scripts/ci/rust-test-artifact.mjs',
    'scripts/ci/package-rust-test-binaries.mjs',
    'scripts/ci/rust-doctests.mjs',
    'scripts/ci/apt-package-set-key.mjs',
    'scripts/check-rust-shard-coverage.mjs',
    'scripts/harness-test-failures.mjs',
    'scripts/prepare-conpty.mjs',
    'scripts/conpty-LICENSE.txt',
    '.github/actions/install-linux-build-deps/action.yml',
    '.\\scripts\\ci\\changed-scope.mjs',
  ]) {
    assert.equal(categorisePath(path), 'both', path);
    assert.deepEqual(classifyPaths([path]), { rust: true, frontend: true }, path);
  }
});

test('a verification workflow edit runs the Rust graph that validates the shard matrix', () => {
  assert.deepEqual(classifyPaths(['.github/workflows/verify.yml']), { rust: true, frontend: true });
});

test('unknown paths conservatively run both graphs', () => {
  assert.equal(categorisePath('some/unknown/file.bin'), 'both');
  assert.deepEqual(classifyPaths(['some/unknown/file.bin']), { rust: true, frontend: true });
});

test('a mixed pull request runs everything it touches', () => {
  assert.deepEqual(classifyPaths(['src-tauri/src/lib.rs', 'src/App.tsx']), { rust: true, frontend: true });
});

test('an empty change set runs neither graph', () => {
  assert.deepEqual(classifyPaths([]), { rust: false, frontend: false });
});

test('without a base revision the script reports the full scope', () => {
  const dir = mkdtempSync(join(tmpdir(), 'changed-scope-'));
  try {
    const output = join(dir, 'github-output.txt');
    const res = spawnSync(process.execPath, [script], {
      encoding: 'utf8',
      env: { ...process.env, GITHUB_OUTPUT: output },
    });
    assert.equal(res.status, 0, res.stderr);
    assert.equal(readFileSync(output, 'utf8'), 'rust=true\nfrontend=true\n');
    assert.match(res.stdout, /rust=true frontend=true/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('classifies a paths file into GitHub Actions outputs', () => {
  const dir = mkdtempSync(join(tmpdir(), 'changed-scope-'));
  try {
    const pathsFile = join(dir, 'paths.txt');
    const output = join(dir, 'github-output.txt');
    writeFileSync(pathsFile, 'scripts/idle-animation-probe.mjs\n.github/workflows/verify.yml\nREADME.md\n');
    const res = spawnSync(process.execPath, [script, '--paths-file', pathsFile], {
      encoding: 'utf8',
      env: { ...process.env, GITHUB_OUTPUT: output },
    });
    assert.equal(res.status, 0, res.stderr);
    assert.equal(readFileSync(output, 'utf8'), 'rust=true\nfrontend=true\n');
    assert.match(res.stdout, /rust=true frontend=true/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
