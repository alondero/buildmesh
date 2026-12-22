import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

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

test('neither the harness nor the shard runner sets RUSTFLAGS, so a plain cargo command shares their dependencies', () => {
  for (const file of ['scripts/rust-test-shards.mjs', 'scripts/harness.mjs']) {
    assert.doesNotMatch(fs.readFileSync(path.join(process.cwd(), file), 'utf8'), /RUSTFLAGS:|\.RUSTFLAGS\s*=/, file);
  }
});

const PDB_CASES = [
  ['a default test build', {}, false],
  ['BUILDMESH_RUST_DEBUG_SYMBOLS=1', { BUILDMESH_RUST_DEBUG_SYMBOLS: '1' }, true],
  ['BUILDMESH_RUST_DEBUG_SYMBOLS=0', { BUILDMESH_RUST_DEBUG_SYMBOLS: '0' }, false],
  ['CARGO_PROFILE_TEST_DEBUG=2', { CARGO_PROFILE_TEST_DEBUG: '2' }, true],
  ['a Tauri CLI build', { TAURI_CLI_VERBOSITY: '0' }, true],
];

function pdbFixture(t) {
  const crate = fs.mkdtempSync(path.join(os.tmpdir(), 'buildmesh-pdb-'));
  t.after(() => fs.rmSync(crate, { recursive: true, force: true }));
  fs.mkdirSync(path.join(crate, 'src'));
  fs.writeFileSync(path.join(crate, 'Cargo.toml'), '[package]\nname = "pdb-fixture"\nversion = "0.1.0"\nedition = "2021"\n\n[profile.dev]\ndebug = 0\n\n[profile.test]\ndebug = 0\n');
  fs.writeFileSync(path.join(crate, 'src/lib.rs'), '#[test]\nfn runs() {}\n');
  fs.copyFileSync(path.join(process.cwd(), 'src-tauri/build_support.rs'), path.join(crate, 'build_support.rs'));
  fs.writeFileSync(path.join(crate, 'build.rs'), '#[allow(dead_code)]\nmod build_support;\nfn main() { build_support::suppress_pdb_files(); }\n');
  const env = { ...process.env };
  for (const key of ['RUSTFLAGS', 'BUILDMESH_RUST_DEBUG_SYMBOLS', 'CARGO_PROFILE_DEV_DEBUG', 'CARGO_PROFILE_TEST_DEBUG', 'TAURI_CLI_VERBOSITY']) delete env[key];
  return { crate, env };
}

test('the build script asks MSVC for no PDB only when nobody asked for symbols', t => {
  const { crate, env } = pdbFixture(t);
  const script = path.join(crate, process.platform === 'win32' ? 'script.exe' : 'script');
  execFileSync('rustc', ['--edition', '2021', path.join(crate, 'build.rs'), '-o', script], { env });
  const flags = extra => /\/DEBUG:NONE/.test(execFileSync(script, { encoding: 'utf8', env: { ...env, PROFILE: 'debug', DEBUG: 'false', CARGO_CFG_TARGET_ENV: 'msvc', ...extra } }));
  for (const [name, extra, wantsPdb] of PDB_CASES) {
    const debug = extra.CARGO_PROFILE_TEST_DEBUG ? { DEBUG: 'true' } : {};
    assert.equal(flags({ ...extra, ...debug }), !wantsPdb, name);
  }
  assert.equal(flags({ PROFILE: 'release' }), false, 'a release build');
  assert.equal(flags({ CARGO_CFG_TARGET_ENV: 'gnu' }), false, 'another linker');
  assert.match(fs.readFileSync(path.join(process.cwd(), 'src-tauri/build.rs'), 'utf8'), /^ {8}build_support::suppress_pdb_files\(\);$/m);
});

test('MSVC writes a PDB beside a test binary only when symbols are requested', { skip: process.platform !== 'win32' && 'needs the MSVC linker', timeout: 300_000 }, t => {
  const { crate, env } = pdbFixture(t);
  PDB_CASES.forEach(([name, extra, wantsPdb], index) => {
    const target = path.join(crate, `target-${index}`);
    const output = execFileSync('cargo', ['test', '--lib', '--no-run', '--message-format=json'], { cwd: crate, encoding: 'utf8', env: { ...env, ...extra, CARGO_TARGET_DIR: target }, stdio: 'pipe' });
    const binary = output.split('\n').filter(line => line.startsWith('{')).map(line => JSON.parse(line).executable).find(Boolean);
    execFileSync(binary, { stdio: 'pipe' });
    const pdbs = fs.readdirSync(path.dirname(binary)).filter(file => file.endsWith('.pdb'));
    assert.equal(pdbs.length > 0, wantsPdb, `${name}: ${pdbs.join(', ')}`);
  });
});

test('a commit does not invalidate a test build, and an app build still names its commit', () => {
  const build = fs.readFileSync(path.join(process.cwd(), 'src-tauri/build.rs'), 'utf8');
  const main = build.slice(build.indexOf('fn main()'), build.indexOf('fn embed_git_identity()'));
  assert.match(main, /let app_build = build_support::app_build\(\);/);
  assert.match(main, /if app_build \{\s*embed_git_identity\(\);/);
  assert.doesNotMatch(main, /rerun-if-changed=src"/, 'watching src/ here reruns the build script on every edit');
  assert.doesNotMatch(main, /"rev-parse"|"describe"/);
  const git = build.slice(build.indexOf('fn embed_git_identity()'));
  for (const key of ['GIT_SHA', 'BUILDMESH_GIT_COMMIT', 'BUILDMESH_GIT_SHA_SHORT', 'BUILDMESH_BUILD_TIME_UNIX_S']) {
    assert.ok(git.includes(`cargo:rustc-env=${key}={`), key);
    assert.ok(main.includes(key), `a test build must still define ${key}`);
  }
});

test('every Cargo command in the crate carries the same artifact owner', () => {
  const config = fs.readFileSync(path.join(process.cwd(), 'src-tauri/.cargo/config.toml'), 'utf8');
  assert.match(config, /^BUILDMESH_TEST_ARTIFACT_OWNER = \{ value = "\.", relative = true, force = true \}$/m);
});

test('the dev app builds with cheap settings and no installers, and a release does not', () => {
  const scripts = JSON.parse(fs.readFileSync(path.join(process.cwd(), 'package.json'), 'utf8')).scripts;
  for (const name of ['tauri:build:dev', 'tauri:build:dev:codex-hook-smoke']) {
    assert.match(scripts[name], / --no-bundle .*-- --config dev-app\.cargo\.toml$/, name);
  }
  const dev = fs.readFileSync(path.join(process.cwd(), 'src-tauri/dev-app.cargo.toml'), 'utf8');
  assert.match(dev, /^\[profile\.release\]$/m);
  assert.match(dev, /^lto = "off"$/m);
  assert.doesNotMatch(dev, /^\s*(?:panic|debug-assertions|overflow-checks)\s*=/m, 'the dev app must behave like the installed one');
  assert.match(profileSection('release'), /^lto = "thin"$/m);
  for (const file of ['.github/workflows/release.yml', '.github/workflows/build.yml']) {
    if (fs.existsSync(file)) assert.doesNotMatch(fs.readFileSync(file, 'utf8'), /dev-app\.cargo\.toml/, file);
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
