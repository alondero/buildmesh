import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join, posix } from 'node:path';
import { fileURLToPath } from 'node:url';
import { gateReads, planGates } from '../../scripts/harness-plan.mjs';

const root = fileURLToPath(new URL('../../', import.meta.url));

test('evaluation corpus uses present tests and names remaining runtime gaps', () => {
  const corpus = JSON.parse(readFileSync(join(root, 'scripts/harness-corpus.json')));
  assert.equal(new Set(corpus.map(row => row.id)).size, 7);
  for (const row of corpus) {
    assert.ok(row.promise && row.boundary && row.remaining);
    for (const path of row.gate.command.filter(arg => arg.startsWith('tests/'))) assert.ok(readFileSync(join(root, path)).length);
  }
});

test('new Vitest references to src-tauri are audited against the frontend-tests input list', () => {
  const files = execFileSync('git', ['ls-files', '--', 'tests/unit', 'tests/integration', 'tests/e2e', 'tests/setup'], { cwd: root, encoding: 'utf8' })
    .split('\n').filter(file => /\.(?:tsx?|mjs)$/.test(file) && existsSync(join(root, file)));
  const referencingLines = files.flatMap(file =>
    readFileSync(join(root, file), 'utf8')
      .split(/\r?\n/)
      .map(line => line.trim())
      .filter(line => line.includes('src-tauri') && !/^\s*(?:\/\/|\*|\/\*)/.test(line))
      .map(line => `${file}: ${line}`)
  ).sort();
  assert.deepEqual(referencingLines, [
    "tests/e2e/app-launch.spec.ts: const DEBUG_EXE = path.join(repoRoot, 'src-tauri', 'target', 'debug', 'buildmesh.exe');",
    "tests/e2e/utils/buildmesh-launcher.ts: 'src-tauri', 'target', 'release', 'buildmesh.exe',",
    'tests/unit/app-version.test.ts: ["src-tauri", "Cargo.lock"],',
    'tests/unit/app-version.test.ts: ["src-tauri", "Cargo.toml"],',
    'tests/unit/app-version.test.ts: ["src-tauri", "tauri.conf.json"],',
    'tests/unit/app-version.test.ts: cargo: read(["src-tauri", "Cargo.toml"]).match(/^version\\s*=\\s*"([^"]+)"/m)?.[1],',
    'tests/unit/app-version.test.ts: const cargo = readFileSync(path.join(root, "src-tauri", "Cargo.toml"), "utf8");',
    'tests/unit/app-version.test.ts: const lock = readFileSync(path.join(root, "src-tauri", "Cargo.lock"), "utf8");',
    'tests/unit/app-version.test.ts: lock: read(["src-tauri", "Cargo.lock"]).match(',
    'tests/unit/app-version.test.ts: mkdirSync(path.join(dir, "src-tauri"), { recursive: true });',
    'tests/unit/app-version.test.ts: readFileSync(path.join(root, "src-tauri", "tauri.conf.json"), "utf8"),',
    'tests/unit/app-version.test.ts: tauri: JSON.parse(read(["src-tauri", "tauri.conf.json"])).version,',
    "tests/unit/async-command-blocking.test.ts: const COMMANDS_DIR = join(REPO_ROOT, 'src-tauri', 'src', 'commands');",
    "tests/unit/async-command-blocking.test.ts: const HTTP_ROUTES_DIR = join(REPO_ROOT, 'src-tauri', 'src', 'http', 'routes');",
    "tests/unit/async-command-blocking.test.ts: it('walks src-tauri/src/commands and finds Rust files', () => {",
    "tests/unit/async-command-blocking.test.ts: it('walks src-tauri/src/http/routes and finds Rust files', () => {",
    'tests/unit/ci-rust-timeout-guard.test.ts: const path = `path: src-tauri/${logFile(script)}`;',
    "tests/unit/conpty-runtime.test.ts: const common = JSON.parse(await readFile('src-tauri/tauri.conf.json', 'utf8'));",
    "tests/unit/conpty-runtime.test.ts: const windows = JSON.parse(await readFile('src-tauri/tauri.windows.conf.json', 'utf8'));",
    'tests/unit/event-payloads.test.ts: `  2. Run \\`cargo test\\` in src-tauri/ to regenerate the .ts file.\\n` +',
    'tests/unit/event-payloads.test.ts: `payload to be a struct in src-tauri/src/ that derives #[derive(TS)] and is generated\\n` +',
    'tests/unit/guard-antipatterns.test.ts: "X:\\\\src\\\\buildmesh\\\\.claude\\\\worktrees\\\\red-rare-hedge\\\\src-tauri\\\\src\\\\db\\\\mod.rs",',
    'tests/unit/guard-antipatterns.test.ts: "X:\\\\src\\\\buildmesh\\\\src-tauri\\\\src\\\\db\\\\mod.rs",',
    'tests/unit/guard-antipatterns.test.ts: "X:\\\\src\\\\buildmesh\\\\src-tauri\\\\src\\\\db\\\\mod.rs",',
    'tests/unit/guard-antipatterns.test.ts: "src-tauri/src/agent/spawn.rs",',
    'tests/unit/guard-antipatterns.test.ts: "src-tauri/src/agent/spawn.rs",',
    'tests/unit/guard-antipatterns.test.ts: "src-tauri/src/agent/spawn.rs",',
    'tests/unit/guard-antipatterns.test.ts: "src-tauri/src/env/mod.rs",',
    'tests/unit/guard-antipatterns.test.ts: expect(checkWorktreeEscape("src-tauri/src/db/mod.rs", CWD_WORKTREE)).toBeNull();',
    'tests/unit/guard-antipatterns.test.ts: it("allows \\\\\\\\wsl$ inside src-tauri/src/env/", () => {',
    'tests/unit/ipc-contract.test.ts: `\\n  1. Add the command to tauri::generate_handler![ ... ] in src-tauri/src/lib.rs` +',
    "tests/unit/ipc-contract.test.ts: const LIB_RS = join(REPO_ROOT, 'src-tauri', 'src', 'lib.rs');",
    "tests/unit/ipc-contract.test.ts: const commands = normalize(readFileSync(join(REPO_ROOT, 'src-tauri', 'src', 'commands', 'mod.rs'), 'utf8'));",
    "tests/unit/ipc-contract.test.ts: const services = normalize(readFileSync(join(REPO_ROOT, 'src-tauri', 'src', 'services', 'mod.rs'), 'utf8'));",
    "tests/unit/ipc-contract.test.ts: const startup = normalize(readFileSync(join(REPO_ROOT, 'src-tauri', 'src', 'startup', 'mod.rs'), 'utf8'));",
    "tests/unit/ipc-control-plane.test.ts: const agentProcessCommands = readFileSync('src-tauri/src/agent/process/commands.rs', 'utf8');",
    "tests/unit/ipc-control-plane.test.ts: const diagnosticsCommands = readFileSync('src-tauri/src/commands/diagnostics.rs', 'utf8');",
    "tests/unit/ipc-control-plane.test.ts: const prCommands = readFileSync('src-tauri/src/commands/pr.rs', 'utf8');",
    "tests/unit/ipc-control-plane.test.ts: const ptyOutputCommands = readFileSync('src-tauri/src/commands/pty_output.rs', 'utf8');",
    "tests/unit/mesh-chat-digest.test.ts: const fixture = JSON.parse(readFileSync('src-tauri/src/services/fixtures/mesh_room_digest.json', 'utf8')) as {",
    "tests/unit/no-os-wide-hotkeys.test.ts: const capability = JSON.parse(read('src-tauri/capabilities/default.json')) as { permissions: unknown[] };",
    "tests/unit/no-os-wide-hotkeys.test.ts: expect(read('src-tauri/Cargo.toml')).not.toMatch(/tauri-plugin-global-shortcut/);",
    "tests/unit/no-os-wide-hotkeys.test.ts: expect(read('src-tauri/src/lib.rs')).not.toMatch(/global_shortcut/);",
    'tests/unit/opencode2-attention-plugin.test.ts: const source = readFileSync("src-tauri/src/agent/provider/adapters/opencode2_attention_plugin.ts", "utf8");',
    "tests/unit/tauri-capabilities.test.ts: describe('src-tauri/capabilities/default.json', () => {",
    "tests/unit/tauri-capabilities.test.ts: readFileSync(resolve(process.cwd(), 'src-tauri/capabilities/default.json'), 'utf8'),",
    "tests/unit/tauri-dev-config.test.ts: readFileSync(resolve(process.cwd(), 'src-tauri/tauri.conf.json'), 'utf8'),",
    "tests/unit/tauri-dev-config.test.ts: readFileSync(resolve(process.cwd(), 'src-tauri/tauri.dev.conf.json'), 'utf8'),",
    "tests/unit/test-bridge-auth.test.ts: path.resolve(__dirname, '..', '..', 'src-tauri', 'src', 'commands', 'test.rs'),",
    "tests/unit/test-bridge-auth.test.ts: path.resolve(__dirname, '..', '..', 'src-tauri', 'src', 'startup', 'mod.rs'),",
    "tests/unit/vitest-browser-projects.test.ts: const rust = readFileSync(resolve(root, 'src-tauri/src/process_util_git_timeout_tests.rs'), 'utf8');",
  ]);

  const plan = planGates(['src/owner.ts', 'src-tauri/src/lib.rs']);
  const frontendGate = plan.find(row => row.id === 'frontend-tests');
  for (const readPath of [
    'src-tauri/Cargo.toml',
    'src-tauri/Cargo.lock',
    'src-tauri/tauri.conf.json',
    'src-tauri/tauri.dev.conf.json',
    'src-tauri/tauri.windows.conf.json',
    'src-tauri/capabilities/default.json',
    'src-tauri/src/lib.rs',
    'src-tauri/src/commands/file_tree.rs',
    'src-tauri/src/services/mod.rs',
    'src-tauri/src/services/fixtures/mesh_room_digest.json',
    'src-tauri/src/startup/mod.rs',
    'src-tauri/src/http/routes/issues.rs',
    'src-tauri/src/agent/process/commands.rs',
    'src-tauri/src/commands/diagnostics.rs',
    'src-tauri/src/commands/pr.rs',
    'src-tauri/src/commands/pty_output.rs',
    'src-tauri/src/agent/provider/adapters/opencode_attention_plugin.js',
    'src-tauri/src/agent/provider/adapters/opencode2_attention_plugin.ts',
    'src-tauri/src/process_util_git_timeout_tests.rs',
  ]) {
    assert.ok(gateReads(frontendGate, readPath), `frontend-tests must read ${readPath}`);
  }
  for (const unread of ['src-tauri/src/db/mod.rs', 'src-tauri/src/agent/spawn.rs', 'src-tauri/src/env/mod.rs']) {
    assert.ok(!gateReads(frontendGate, unread), `frontend-tests must NOT read unread path ${unread}`);
  }
});

const RUST_SOURCE_ROOT = 'src-tauri/';

function rustReadsOutsideCrate(file, code) {
  const literals = [...code.matchAll(/"((?:[^"\\\n]|\\.)*)"/g)].map(([, literal]) => literal).filter(literal => literal && !/[*?<>|\0\\]/.test(literal));
  const climbs = /CARGO_MANIFEST_DIR[^;]*?(?:\.parent\(\)|\.ancestors\(\)|\.join\("\.\."\))/.test(code);
  const candidates = literals.flatMap(literal => {
    if (/(?:^|\/)\.\.(?:\/|$)/.test(literal)) return [posix.join(dirname(file), literal), posix.join(RUST_SOURCE_ROOT, literal)];
    return climbs ? [posix.normalize(literal)] : [];
  });
  return {
    climbs,
    reads: [...new Set(candidates)].map(path => path.replace(/\/$/, ''))
      .filter(path => path && !path.startsWith('..') && !path.startsWith('/') && path !== '.' && !`${path}/`.startsWith(RUST_SOURCE_ROOT) && existsSync(join(root, path))),
  };
}

test('the scan for Rust reads outside the crate sees files, directories and joined paths', () => {
  const reads = code => rustReadsOutsideCrate('src-tauri/src/http/example.rs', code).reads;
  assert.deepEqual(reads('include_str!("../../../mobile/index.html")'), ['mobile/index.html']);
  assert.deepEqual(reads('const DIR: &str = "../android/app/src";'), ['android/app/src']);
  assert.deepEqual(reads('Path::new(env!("CARGO_MANIFEST_DIR")).parent().unwrap().join("src/components")'), ['src/components']);
  assert.deepEqual(reads('Path::new(env!("CARGO_MANIFEST_DIR")).join("..").join("public")'), ['public']);
  assert.deepEqual(reads('Path::new(env!("CARGO_MANIFEST_DIR")).join("src")'), []);
  assert.deepEqual(reads('json!({"path": "src/App.tsx"})'), []);
});

test('what Rust sources read outside src-tauri matches the audited list, and each read is an input of the Rust gates', () => {
  const rust = planGates(['src-tauri/src/lib.rs']).find(gate => gate.id === 'rust-tests');
  const sources = execFileSync('git', ['ls-files', '--', 'src-tauri/src', 'src-tauri/tests', 'src-tauri/examples', 'src-tauri/proc-macros'], { cwd: root, encoding: 'utf8' })
    .split('\n').filter(file => file.endsWith('.rs') && existsSync(join(root, file)));
  const climbers = [];
  const found = new Set();
  for (const file of sources) {
    const { climbs, reads } = rustReadsOutsideCrate(file, readFileSync(join(root, file), 'utf8').replace(/^\s*\/\/.*$/gm, ''));
    if (climbs) climbers.push(file);
    for (const path of reads) found.add(path);
  }
  assert.deepEqual(climbers.sort(), [
    'src-tauri/src/agent/spawn/prepare_tests.rs',
    'src-tauri/src/circuit/vocabulary_tests.rs',
    'src-tauri/src/http/fuzz.rs',
    'src-tauri/src/services/legacy_retirement/retirement_crash_tests.rs',
  ], 'audit what this file reads from the repository root, then list it here');
  const notReads = {
    '.claude/skills': 'the target of a symlink the app writes into other repositories',
    '.tmp': 'where the fuzz test writes a failing request',
    'README.md': 'a file in a temporary fixture repository',
    'dist/mobile': 'the bundle the mobile build writes before Rust compiles',
  };
  const reads = [...found].filter(path => !notReads[path]).sort();
  assert.deepEqual(reads, [
    'android/app/src/test/resources/mobile-wire',
    'src/components/Circuits/circuitVocabulary.ts',
    'src/types/generated',
    'src/types/generated/HarnessCapabilitiesTable.json',
    'src/types/generated/RunState.ts',
    'src/types/generated/StepStatus.ts',
    'src/types/generated/WorktreeModeDefaults.ts',
  ], 'classify the new path: list it here as a read, or in notReads with the reason');
  for (const path of reads) {
    const inputs = execFileSync('git', ['ls-files', '--', path], { cwd: root, encoding: 'utf8' }).split('\n').filter(Boolean);
    for (const input of inputs) assert.ok(gateReads(rust, input), `Rust reads ${input}; take it out of RUST_IGNORES in scripts/harness-plan.mjs`);
  }
});

test('the frontend selection always includes tests that read files or start processes', async () => {
  const { alwaysRuns, namesLookedUp, readsOutsideGraph, selectSpecifications } = await import('../../scripts/frontend-related-tests.mjs');
  const at = path => join(root, path);
  for (const path of ['tests/unit/app-version.test.ts', 'tests/unit/ipc-contract.test.ts', 'tests/unit/test-tree-guards.test.ts', 'tests/unit/idle-animation-gate.test.ts']) {
    assert.ok(readsOutsideGraph(at(path)), path);
  }
  assert.equal(readsOutsideGraph(at('tests/unit/accelerator-match.test.ts')), false);
  const browser = { project: { name: 'browser-tools' }, moduleId: at('tests/integration/ui-shot.test.ts') };
  assert.equal(alwaysRuns(browser, ['src/App.tsx', 'src-tauri/src/lib.rs']), false);
  for (const path of ['scripts/ui-shot.mjs', 'scripts/ui-mock/tauri-mock.mjs', 'scripts/test-bridge-auth.mjs', 'tests/integration/ui-shot-node-groups.steps.mjs', 'vite.config.ts']) assert.ok(alwaysRuns(browser, [path]), path);
  const settings = { project: { name: 'browser-tools' }, moduleId: at('tests/integration/tauri-mock-settings.test.ts') };
  const app = ['src/components/Example.tsx'];
  assert.ok(alwaysRuns(settings, app, ['-  <label>Confirm before quitting</label>']));
  assert.ok(alwaysRuns(settings, app, ['-          Confirm before quitting']), 'JSX text on its own line');
  assert.ok(alwaysRuns(settings, app, ['-  data-testid={`probe-prompt-input-${kind}`}']));
  assert.ok(alwaysRuns(browser, app, ['-  <div data-testid="active-grid-filters">']));
  const names = namesLookedUp(browser.moduleId);
  for (const name of ['titlebar-command-search', 'run-card-']) assert.ok(names.has(name), name);
  assert.equal(alwaysRuns(settings, app, ['-  const total = rows.length;']), false);
  const spec = name => ({ project: { name: 'jsdom' }, moduleId: name });
  assert.deepEqual(selectSpecifications([spec('a'), spec('b'), spec('c')], [spec('c')], item => item.moduleId === 'a').map(item => item.moduleId), ['a', 'c']);
});
