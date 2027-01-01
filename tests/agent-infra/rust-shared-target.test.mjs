import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { copyFileSync, mkdtempSync, mkdirSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { artifactOwnerToken, assertOwnedLibraryBinary, cargoProfileDir, compileOwnedTestBinaries, docTestJob, localPackageNames, packageName, run, snapshotExecutables } from '../../scripts/rust-test-shards.mjs';

const srcTauri = fileURLToPath(new URL('../../src-tauri/', import.meta.url));
const macroOwner = () => /(?:^#\[cfg[^\n]*\n)?^const _ARTIFACT_OWNER[^\n]*\n/m.exec(readFileSync(join(srcTauri, 'proc-macros/src/lib.rs'), 'utf8'))[0];

test('package name is read from the package section', () => {
  assert.equal(packageName('[package]\nname = "buildmesh"\nversion = "1.0.0"\n\n[dependencies]\nserde = "1"\n'), 'buildmesh');
  assert.equal(packageName('[workspace]\nmembers = ["crate"]\n\n[package]\nname = "shared-shape"\n'), 'shared-shape');
  assert.equal(packageName('[dependencies]\nserde = "1"\n'), '');
});

test('local package names are the root crate and its path dependencies', () => {
  assert.deepEqual(localPackageNames('[package]\nname = "buildmesh"\n\n[dependencies]\nbuildmesh_macros = { path = "proc-macros" }\nserde = "1"\n'), ['buildmesh', 'buildmesh_macros']);
  const manifest = readFileSync(fileURLToPath(new URL('../../src-tauri/Cargo.toml', import.meta.url)), 'utf8');
  assert.deepEqual(localPackageNames(manifest), ['buildmesh', 'buildmesh_macros', 'tauri-plugin-opener']);
});

test('the desktop library emits only the Rust crate type its consumers link', () => {
  const manifest = readFileSync(fileURLToPath(new URL('../../src-tauri/Cargo.toml', import.meta.url)), 'utf8');
  const libStart = manifest.indexOf('[lib]');
  const libEnd = manifest.indexOf(String.fromCharCode(10) + '[', libStart);
  const lib = manifest.slice(libStart, libEnd);
  assert.equal(/^crate-type\s*=\s*\[([^\]]+)\]/m.exec(lib)?.[1], '"rlib"');
});

test('test artifact compilation opts into worktree ownership', () => {
  const build = readFileSync(join(srcTauri, 'build.rs'), 'utf8');
  const runner = readFileSync(fileURLToPath(new URL('../../scripts/rust-test-shards.mjs', import.meta.url)), 'utf8');
  assert.match(build, /^ {4}build_support::stamp_artifact_owner\(\);$/m);
  assert.match(runner, /compileEnv\.BUILDMESH_TEST_ARTIFACT_OWNER\s*=\s*owner;/);
  assert.match(macroOwner(), /option_env!\("BUILDMESH_TEST_ARTIFACT_OWNER"\)/, 'the path dependency must be rebuilt on a worktree switch too');
});

test('a Buildmesh library binary without this worktree stamp is refused', () => {
  const token = artifactOwnerToken('F:/worktrees/alpha');
  const other = artifactOwnerToken('F:/worktrees/beta');
  assert.notEqual(token, other);
  assert.throws(() => assertOwnedLibraryBinary(Buffer.from(`preamble ${other} tail`), token), /another worktree/);
  assert.doesNotThrow(() => assertOwnedLibraryBinary(Buffer.from(`preamble ${token} tail`), token));
});

// Two crates, one Cargo target. Cargo's metadata hash ignores the manifest
// path, so the second compile is handed the first crate's executable and would
// export that crate's shape (issue #2339). The runner rebuilds the local
// package and each crate must execute its own binary.
test('a shared Cargo target cannot export another crate shape', { timeout: 180_000 }, async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'buildmesh-shared-target-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const shared = join(root, 'target');
  const alphaDir = join(root, 'alpha');
  const betaDir = join(root, 'beta');
  writeCrate(alphaDir, 'alpha-field');
  writeCrate(betaDir, 'beta-field');

  const alpha = await compileOwnedTestBinaries(alphaDir, { targetDir: shared });
  const beta = await compileOwnedTestBinaries(betaDir, { targetDir: shared });
  assert.notEqual(alpha.lib, beta.lib);
  assert.notEqual(alpha.token, beta.token);

  assert.equal(exportedShape(alpha.lib, alphaDir, join(root, 'alpha-out')), 'alpha-field\n');
  assert.equal(exportedShape(beta.lib, betaDir, join(root, 'beta-out')), 'beta-field\n');
  assert.equal(alpha.attempts, 1);
  assert.equal(beta.attempts, 1, 'a worktree switch must not need the clean-and-rebuild fallback');
  const back = await compileOwnedTestBinaries(alphaDir, { targetDir: shared });
  assert.equal(back.attempts, 1);
  assert.equal(exportedShape(back.lib, alphaDir, join(root, 'alpha-again')), 'alpha-field\n');
});

test('a shared Cargo target rebuilds a path dependency for the worktree that compiles', { timeout: 180_000 }, async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'buildmesh-shared-target-dep-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const shared = join(root, 'target');
  const alphaDir = join(root, 'alpha');
  const betaDir = join(root, 'beta');
  writeCrate(alphaDir, 'unused', 'alpha-helper');
  writeCrate(betaDir, 'unused', 'beta-helper');
  const old = new Date('2020-01-01T00:00:00Z');
  for (const file of ['Cargo.toml', 'build.rs', 'src/lib.rs', 'helper/Cargo.toml', 'helper/src/lib.rs']) utimesSync(join(betaDir, file), old, old);

  const alpha = await compileOwnedTestBinaries(alphaDir, { targetDir: shared });
  const beta = await compileOwnedTestBinaries(betaDir, { targetDir: shared });
  assert.equal(exportedShape(alpha.lib, alphaDir, join(root, 'alpha-out')), 'alpha-helper\n');
  assert.equal(exportedShape(beta.lib, betaDir, join(root, 'beta-out')), 'beta-helper\n');
});

test('release builds share unchanged artifacts across worktrees that carry the owner configuration', { timeout: 120_000 }, (t) => {
  const root = mkdtempSync(join(tmpdir(), 'buildmesh-release-shared-target-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const shared = join(root, 'target');
  const crates = ['alpha', 'beta'].map(name => join(root, name));
  for (const dir of crates) {
    writeCrate(dir, 'unused', 'same-helper');
    mkdirSync(join(dir, '.cargo'));
    copyFileSync(join(srcTauri, '.cargo/config.toml'), join(dir, '.cargo/config.toml'));
  }
  const build = (dir, args) => {
    const result = cargoBuild(dir, shared, args);
    assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`);
    return result.stderr;
  };
  assert.match(build(crates[0], ['--release']), /Compiling helper/);
  assert.doesNotMatch(build(crates[1], ['--release']), /Compiling (?:helper|buildmesh)/);
  build(crates[0], []);
  const switched = build(crates[1], []);
  assert.match(switched, /Compiling helper/, 'a debug build still belongs to one worktree');
  assert.match(switched, /Compiling buildmesh/);
});

test('the doctest job reuses the library the compile step built instead of rebuilding the crate', { timeout: 180_000 }, async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'buildmesh-doc-reuse-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const crate = join(root, 'crate');
  const targetDir = join(root, 'target');
  writeCrate(crate, 'doc-field');
  const env = { ...process.env, CARGO_TARGET_DIR: targetDir, CARGO_TERM_COLOR: 'never' };
  const compiled = await compileOwnedTestBinaries(crate, { targetDir, env });
  const job = docTestJob(compiled.lib, [], env, compiled.token);
  const doc = await run(job.label, job.command, job.args, { env: job.env, cwd: crate });
  assert.equal(doc.code, 0, doc.output);
  assert.doesNotMatch(doc.output, /Compiling buildmesh/, doc.output);
  const again = await run('compile', 'cargo', ['test', '--locked', '--no-run'], { env: { ...env, BUILDMESH_TEST_ARTIFACT_OWNER: compiled.token }, cwd: crate });
  assert.doesNotMatch(again.output, /Compiling buildmesh/, again.output);
});

test('a snapshot keeps the compiled bytes after the shared file is replaced', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'buildmesh-snapshot-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const sourceDir = join(root, 'deps');
  mkdirSync(sourceDir);
  const source = join(sourceDir, 'demo.exe');
  writeFileSync(source, 'alpha-bytes');
  writeFileSync(join(sourceDir, 'conpty.dll'), 'runtime');
  const [owned] = snapshotExecutables([{ kinds: ['rlib', 'cdylib'], name: 'demo', executable: source }], join(root, 'owned'));
  writeFileSync(source, 'beta-bytes');
  assert.equal(readFileSync(owned.executable, 'utf8'), 'alpha-bytes');
  assert.equal(readFileSync(join(root, 'owned', 'conpty.dll'), 'utf8'), 'runtime');
});

for (const [layout, folder] of [
  ['deps', ['deps']],
  ['per-unit build', ['build', 'demo', 'a1b2', 'out']],
]) {
  test(`a test executable in Cargo's ${layout} folder gets the runtime staged in the profile folder`, (t) => {
    const root = mkdtempSync(join(tmpdir(), 'bm-cargo-layout-'));
    t.after(() => rmSync(root, { recursive: true, force: true }));
    const profile = join(root, 'target', 'debug');
    const sourceDir = join(profile, ...folder);
    mkdirSync(sourceDir, { recursive: true });
    const source = join(sourceDir, 'demo.exe');
    writeFileSync(source, 'bytes');
    writeFileSync(join(profile, 'conpty.dll'), 'runtime');
    snapshotExecutables([{ kinds: ['rlib'], name: 'demo', executable: source }], join(root, 'owned'));
    assert.equal(readFileSync(join(root, 'owned', 'conpty.dll'), 'utf8'), 'runtime');
    assert.equal(cargoProfileDir(source), profile);
  });
}

function cargoBuild(cwd, targetDir, args) {
  const env = { ...process.env, CARGO_TARGET_DIR: targetDir, CARGO_TERM_COLOR: 'never' };
  delete env.BUILDMESH_TEST_ARTIFACT_OWNER;
  return spawnSync('cargo', ['build', '--locked', ...args], { cwd, env, encoding: 'utf8', timeout: 60_000 });
}

function writeCrate(dir, shape, helper = null) {
  mkdirSync(join(dir, 'src'), { recursive: true });
  writeFileSync(join(dir, 'Cargo.toml'), `[package]\nname = "buildmesh"\nversion = "0.1.0"\nedition = "2021"\n${helper ? '\n[dependencies]\nhelper = { path = "helper" }\n' : ''}`);
  writeFileSync(join(dir, 'Cargo.lock'), `version = 4\n\n[[package]]\nname = "buildmesh"\nversion = "0.1.0"\n${helper ? 'dependencies = [\n "helper",\n]\n\n[[package]]\nname = "helper"\nversion = "0.1.0"\n' : ''}`);
  if (helper) {
    mkdirSync(join(dir, 'helper/src'), { recursive: true });
    writeFileSync(join(dir, 'helper/Cargo.toml'), '[package]\nname = "helper"\nversion = "0.1.0"\nedition = "2021"\n');
    writeFileSync(join(dir, 'helper/src/lib.rs'), `${macroOwner()}pub fn shape() -> &'static str { "${helper}" }\n`);
  }
  copyFileSync(join(srcTauri, 'build_support.rs'), join(dir, 'build_support.rs'));
  writeFileSync(join(dir, 'build.rs'), '#[allow(dead_code)]\nmod build_support;\nfn main() { build_support::app_build(); build_support::stamp_artifact_owner(); }\n');
  writeFileSync(join(dir, 'src/lib.rs'), `#[cfg(test)]
fn artifact_owner() -> &'static str {
    option_env!("BUILDMESH_ARTIFACT_OWNER").unwrap_or("")
}

#[test]
fn export_shape() {
    // A plain reference is not enough: the Windows linker drops it, and the
    // runner searches the executable for these bytes.
    std::hint::black_box(artifact_owner());
    let dir = std::env::var("EXPORT_DIR").unwrap();
    std::fs::create_dir_all(&dir).unwrap();
    std::fs::write(std::path::Path::new(&dir).join("Shape.txt"), format!("{}\\n", ${helper ? 'helper::shape()' : `"${shape}"`})).unwrap();
}
`);
}

function exportedShape(executable, cwd, exportDir) {
  mkdirSync(exportDir, { recursive: true });
  const result = spawnSync(executable, ['export_shape', '--exact', '--test-threads=1'], {
    cwd,
    env: { ...process.env, EXPORT_DIR: exportDir },
    encoding: 'utf8',
    timeout: 60_000,
  });
  assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`);
  return readFileSync(join(exportDir, 'Shape.txt'), 'utf8');
}
