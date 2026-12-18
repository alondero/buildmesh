import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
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
