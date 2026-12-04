import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { localRustFlags, MSVC_NO_PDB_FLAG } from '../../scripts/rust-local-rustflags.mjs';

const manifest = fs.readFileSync(path.join(process.cwd(), 'src-tauri', 'Cargo.toml'), 'utf8');

function profileSection(name) {
  const lines = manifest.split(/\r?\n/);
  const start = lines.indexOf(`[profile.${name}]`);
  assert.notEqual(start, -1, `src-tauri/Cargo.toml has no [profile.${name}] section`);
  const body = [];
  for (const line of lines.slice(start + 1)) {
    if (line.startsWith('[')) break;
    body.push(line);
  }
  return body.join('\n');
}

test('local dev and test Rust builds omit routine debug symbols', () => {
  for (const profile of ['dev', 'test']) {
    const body = profileSection(profile);
    assert.match(
      body,
      /^debug = 0$/m,
      `[profile.${profile}] must set debug = 0; MSVC test PDBs dominate local target-dir size and link cost while the verification gates only need pass/fail behaviour`,
    );
  }
});

test('local Windows Rust entrypoints suppress PDB emission unless symbols are requested', () => {
  assert.deepEqual(localRustFlags({}, 'linux'), {});
  assert.deepEqual(localRustFlags({}, 'win32'), { RUSTFLAGS: MSVC_NO_PDB_FLAG });
  assert.deepEqual(localRustFlags({ RUSTFLAGS: '-Ctarget-cpu=native' }, 'win32'), {
    RUSTFLAGS: '-Ctarget-cpu=native ' + MSVC_NO_PDB_FLAG,
  });
  assert.deepEqual(localRustFlags({ RUSTFLAGS: MSVC_NO_PDB_FLAG }, 'win32'), {});
  assert.deepEqual(localRustFlags({ CARGO_PROFILE_TEST_DEBUG: '2' }, 'win32'), {});
  assert.deepEqual(localRustFlags({ BUILDMESH_RUST_DEBUG_SYMBOLS: '1' }, 'win32'), {});
});

test('the shard runner and verification harness apply the local Rust linker flags', () => {
  for (const file of ['scripts/rust-test-shards.mjs', 'scripts/harness.mjs']) {
    const source = fs.readFileSync(path.join(process.cwd(), file), 'utf8');
    assert.match(source, /localRustFlags/, file + ' must apply the shared local Rust flags');
    assert.match(source, /rust-local-rustflags\.mjs/, file + ' must share the flag implementation');
  }
});


test('the harness run-identity documentation names the debug-symbol controls', () => {
  const documentation = fs.readFileSync(path.join(process.cwd(), 'docs/agents/development-harness.md'), 'utf8');
  for (const key of ['BUILDMESH_RUST_DEBUG_SYMBOLS', 'CARGO_PROFILE_DEV_DEBUG', 'CARGO_PROFILE_TEST_DEBUG']) {
    assert.ok(documentation.includes(key), `development-harness.md must document ${key} as part of the run identity`);
  }
});


test('the debugging documentation distinguishes PDB permission from compiler debuginfo', () => {
  const documentation = fs.readFileSync(path.join(process.cwd(), 'docs/development/README.md'), 'utf8');
  assert.match(documentation, /BUILDMESH_RUST_DEBUG_SYMBOLS=1` only permits PDB emission/);
  assert.match(documentation, /CARGO_PROFILE_TEST_DEBUG=2` for test binaries/);
});
