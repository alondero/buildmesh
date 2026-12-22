import { categorisePath } from './ci/changed-scope.mjs';
import { VITEST_READS_FROM_SRC_TAURI } from './vitest-rust-inputs.mjs';
import { stripVTControlCharacters } from 'node:util';

export { VITEST_READS_FROM_SRC_TAURI };

// Input sets. A gate lists the paths it provably does NOT read (regex sources,
// so the plan stays JSON-serialisable); every other tracked or untracked path is
// an input, so a new or unknown path invalidates a reused PASS. A gate with no
// `ignores` reads the whole tree, which is the safe default.
//
// These lists come from auditing what each gate really reads, and several reads
// cross the obvious Rust/frontend boundary:
//  - Vitest reads a handful of src-tauri files (config JSON, Cargo.*, lib.rs,
//    the command and route sources, services/mod.rs, startup/mod.rs, the opencode plugin) and docs/brand.
//  - rust-tests and binding-drift MUST share one list: binding-drift only
//    checks what rust-tests regenerated, so it must never be reused alone.
const DOCS = '^docs/';
const AGENT_FILES = '^\\.(?:claude|agents|opencode)/';
const ROOT_PROSE = '^[^/]+\\.md$';
const FRONTEND_BUILD_IGNORES = [
  DOCS, '^src-tauri/', '^android/', '^tests/', '^\\.github/', AGENT_FILES, ROOT_PROSE,
  '^scripts/(?!build-bundles\\.mjs$|bundle-budget\\.json$|check-bundle-|ui-mock/)',
  '^(?:vitest|playwright)[^/]*\\.config[^/]*\\.ts$', '^eslint\\.config\\.js$',
];
const BROWSER_SMOKE_IGNORES = [
  DOCS, '^src-tauri/', '^android/', '^tests/(?!e2e/)', '^\\.github/', AGENT_FILES, ROOT_PROSE,
  '^scripts/(?!ui-|vite-warm-dev|phase-watchdog)', '^vitest\\.config\\.ts$', '^eslint\\.config\\.js$',
];
const FRONTEND_TEST_IGNORES = ['^docs/(?!brand/)', `^src-tauri/(?!(?:${VITEST_READS_FROM_SRC_TAURI.join('|')}))`];
const RUST_IGNORES = [
  DOCS, '^android/(?!app/src/test/resources/mobile-wire/)', '^tests/', '^public/', AGENT_FILES, ROOT_PROSE,
  '^src/(?!types/generated/|components/Circuits/circuitVocabulary\\.ts$)', '^mobile/(?!index\\.html$)',
];
const RUST_OTHER_TARGETS = /^(?:Cargo\.|rust-toolchain|src-tauri\/(?:Cargo\.|build(?:_support)?\.rs$|\.cargo\/|proc-macros\/|tests\/(?!fixtures\/)|examples\/|[^/]*\.toml$|src\/(?:lib|main|process_util|secret_scrubber)[^/]*\.rs$|src\/(?:agent|circuit|env|models|preferences|pty|sandbox)(?:\/|\.rs$)))/;
const BROWSER_SPEC = /^tests\/e2e\/[\w-]*verify-smoke\.spec\.ts$/;
const BROWSER_SHARED = /^(?:tests\/e2e\/(?!.*\.spec\.ts$)|scripts\/(?:ui-|vite-warm-dev|phase-watchdog)|playwright\.config)/;
export const MAIN_BROWSER_SPEC = 'tests/e2e/verify-smoke.spec.ts';

// The contract-test gates read far less of the tree than they used to claim, so
// they can be skipped when nothing they read has changed (issue #2221). Each
// list below was audited from the tests and the scripts they import; a gate that
// reads a path it does not list here is re-run too often, and a gate that lists
// a path it does read can reuse a stale PASS. Both are bugs, so the lists are
// conservative and `tests/agent-infra/harness.test.mjs` pins the mapping.
//
// - agent-tests reads the harness itself: `scripts/**`, `.claude/**`,
//   `.agents/**`, `.github/**` (workflows, actions, the pin allowlist, the
//   rustsec exceptions), the manifests, `tests/**` (harness.test.mjs reads every
//   `.ts/.tsx/.mjs` under tests/unit, tests/integration, tests/e2e and
//   tests/setup), and `docs/agents/self-review.md`, which self-review.test.mjs
//   digests. That last file is why `docs/` cannot be ignored wholesale.
// - docs-tests reads all of `docs/**` plus every `src-tauri/src/**/*.rs`
//   (git2-ownership), `package.json`, the generated bindings, and the existence
//   of every path a skill or Markdown link names — so it keeps reading the whole
//   tree and stays unconditional.
// - readme-tests reads exactly three files, so it skips on almost everything.
//
// One rule cuts across all of them: a contract-test gate always reads its own
// implementation script and its own test file, because those two files *are*
// the gate. Auditing only the repo files a suite opens at runtime misses them —
// then a change to either skips the suite that would have caught it, and the
// gate reports PASS having never run (review of PR #2232).
const AGENT_TEST_IGNORES = [
  '^tests/(?:integration|e2e|setup)/',
  '^tests/unit/(?!helpers/pullRequestFeed\\.ts$)',
  '^docs/(?!agents/self-review\\.md$)',
  '^src/',
  '^android/',
  '^src-tauri/(?!Cargo\\.(?:toml|lock)$|tauri\\.conf\\.json$|build(?:_support)?\\.rs$|dev-app\\.cargo\\.toml$|\\.cargo/|proc-macros/)',
  '^(?:README|CONTEXT|CLAUDE|CONTRIBUTING|SECURITY|CODE_OF_CONDUCT)\\.md$',
  '^eslint\\.config\\.js$',
  '^tsconfig[^/]*\\.json$',
  '^(?:vite|vitest|playwright)[^/]*\\.config\\.ts$',
  '^index\\.html$',
];
const README_TEST_IGNORES = ['^(?!README\\.md$|src/types/generated/(?:Provider\\.ts|HarnessCapabilitiesTable\\.json)$|scripts/check-readme-drift\\.mjs$|tests/agent-infra/check-readme-drift\\.test\\.mjs$)'];
const LINT_FIXTURE_IGNORES = ['^(?!tests/lint-fixtures/|eslint\\.config\\.js$|scripts/check-eslint-fixtures\\.mjs$|tests/agent-infra/check-eslint-fixtures\\.test\\.mjs$)'];
const RUST_PATH_IGNORES = ['^(?!src-tauri/src/.*\\.rs$|scripts/(?:harness(?:-check)?|check-rust-test-layout)\\.mjs$)'];
const WIRE_FIXTURE_IGNORES = ['^(?!tsconfig(?:\\.wire-fixtures)?\\.json$|package(?:-lock)?\\.json$|src/types/generated/|tests/unit/helpers/pullRequestFeed\\.ts$)'];
const wireFixtureIgnore = new RegExp(WIRE_FIXTURE_IGNORES[0]);
export const wireFixtureInput = path => !wireFixtureIgnore.test(path);

export const ESLINT_CACHE_ARGS = ['--cache', '--cache-location', '.harness/eslint-cache/', '--cache-strategy', 'content'];

// Whether `path` is an input of `gate`. Paths use forward slashes.
export function gateReads(gate, path) {
  if (!gate.ignores || gate.ignores.length === 0) return true;
  if (!gate._ignoreRegexes) {
    const compiled = gate.ignores.map(source => new RegExp(source));
    try {
      Object.defineProperty(gate, '_ignoreRegexes', { value: compiled, writable: true, enumerable: false });
    } catch {
      return !compiled.some(rx => rx.test(path));
    }
  }
  return !gate._ignoreRegexes.some(rx => rx.test(path));
}

// The budget of the gate that runs the agent-infrastructure suite. The suite's
// own fixture gates each carry a hang detector of their own, and this budget
// has to leave room for the suite plus one of those: a nested budget equal to
// the enclosing one lets the enclosing kill land first, and the fixture gate's
// own attribution - its name, its log, the failing test - is lost with it
// (issue #2254).
export const AGENT_TEST_GATE_MINUTES = process.platform === 'win32' ? 15 : 10;

// A single local verification plan. Unknown inputs retain CI's conservative scope.
export function planGates(paths, { full = false } = {}) {
  let frontend = full;
  let rust = full;
  let broad = full || !paths.length;
  for (const path of paths) {
    const category = categorisePath(path);
    // Audited Rust tooling must retain product coverage even when it is also
    // harness infrastructure. Other harness-only paths keep their fast plan.
    if (isHarnessPath(path) && category !== 'both') continue;
    broad ||= /^(?:package(?:-lock)?\.json|scripts\/frontend-related-tests\.mjs)$/.test(path) || (category === 'both' && !path.startsWith('src-tauri/') && !path.startsWith('src/'));
    frontend ||= category === 'frontend' || category === 'both';
    rust ||= category === 'rust' || category === 'both';
  }
  const gates = [];
  const node = (id, args, options = {}) => gates.push({ id, command: ['node', ...args], minutes: 5, ...options });
  const npm = (id, script, options = {}) => gates.push({ id, command: ['npm', 'run', script], minutes: 5, ...options });
  // A contract-test gate joins the plan only when a changed path is one of its
  // inputs. A gate with no `ignores` reads the whole tree, so `gateReads` is
  // true for every path and it stays unconditional (issue #2221). `--full` and
  // an empty diff run the whole plan rather than trusting a narrowed list.
  const scoped = (id, script, options = {}) => {
    const gate = { id, command: ['npm', 'run', script], minutes: 5, ...options };
    if (full || !paths.length || paths.some(path => gateReads(gate, path))) gates.push(gate);
  };
  const product = gate => {
    if (broad || paths.some(path => gateReads(gate, path))) gates.push(gate);
  };
  node('whitespace', ['scripts/harness.mjs', 'gate', 'whitespace']);
  node('staged-content', ['scripts/harness.mjs', 'gate', 'staging']);
  node('agent-rules', ['scripts/check-agent-diff.mjs', '--base', '$BASE']);
  node('docs', ['scripts/check-docs.mjs', '--base', '$BASE']);
  node('readme', ['scripts/check-readme-drift.mjs']);
  node('process-spawns', ['scripts/check-process-spawn-discipline.mjs']);
  node('known-flakes', ['scripts/harness.mjs', 'gate', 'flakes']);
  // The infrastructure suite is machine-heavy too, and `npm run test:agent`
  // takes its own machine-wide slot so an overlapping copy waits instead of
  // doubling the demand (issue #2254). The gate takes that slot here rather
  // than inside the npm script, so its own deadline starts once it holds the
  // slot, exactly as a heavy gate's does.
  scoped('lint-comments', 'lint:comments', {
    command: ['npm', 'run', 'lint:comments', '--', '--base', '$BASE'],
    ignores: [DOCS, '\\.md$'],
  });
  const rustPaths = { id: 'rust-paths', ignores: RUST_PATH_IGNORES };
  if (full || !paths.length || paths.some(path => gateReads(rustPaths, path))) {
    node(rustPaths.id, ['scripts/harness.mjs', 'gate', 'rust-paths'], { ignores: RUST_PATH_IGNORES });
  }
  scoped('agent-tests', 'test:agent', { tests: 'node', ignores: AGENT_TEST_IGNORES, minutes: AGENT_TEST_GATE_MINUTES, agentTest: true, lane: 'infra' });
  scoped('lint-tests', 'test:lint', {
    tests: 'node',
    ignores: ['^(?!tests/lint-fixtures/|eslint\\.config\\.js$|scripts/check-(?:eslint-fixtures|comments)\\.mjs$|tests/agent-infra/check-(?:eslint-fixtures|comments)\\.test\\.mjs$)'],
    lane: 'checks',
  });
  scoped('readme-tests', 'test:readme', { tests: 'node', ignores: README_TEST_IGNORES, lane: 'checks' });
  scoped('wire-fixtures', 'check:wire-fixtures', { ignores: WIRE_FIXTURE_IGNORES, lane: 'checks' });
  scoped('lint-fixtures', 'lint:fixtures', { ignores: LINT_FIXTURE_IGNORES, lane: 'checks' });
  scoped('docs-tests', 'test:docs', { tests: 'node', lane: 'checks' });
  // ESLint already ignores docs/** and src-tauri/**; the Rust sources are not linted.
  gates.push({ id: 'lint', command: ['npm', 'run', 'lint', '--', ...ESLINT_CACHE_ARGS], minutes: 5, ignores: [DOCS, '^src-tauri/'], lane: 'checks' });
  if (paths.some(path => path.startsWith('android/') || /^scripts\/check-android(?:-live)?\.mjs$/.test(path) || path === '.github/workflows/android.yml')) {
    node('android', ['scripts/check-android.mjs'], { minutes: 25, tests: 'android', lane: 'checks' });
  }
  // A gate that produces the bundle under test declares `nodeEnv: 'production'`.
  // Vite resolves `process.env.NODE_ENV` when it builds, and a gate without
  // this property runs with the harness-wide `test` value, so an undeclared
  // build ships the React development runtime and `check:bundle` measures the
  // wrong artifact (issue #2013). The property travels with the gate rather
  // than living in a list of gate ids here, so a new build gate is visibly
  // undeclared instead of quietly defaulting to the test environment.
  if (frontend) {
    const build = { minutes: 10, ignores: FRONTEND_BUILD_IGNORES, lane: 'frontend' };
    product({ id: 'frontend-build', command: ['npm', 'run', 'build'], ...build, nodeEnv: 'production', writes: 'dist/' });
    product({ id: 'bundle', command: ['npm', 'run', 'check:bundle'], ...build, minutes: 5 });
    product({ id: 'bundle-composition', command: ['npm', 'run', 'check:bundle-composition'], ...build, minutes: 5 });
    gates.push({
      id: 'frontend-tests',
      command: broad ? ['npm', 'run', 'test'] : ['node', 'scripts/frontend-related-tests.mjs', '--base', '$BASE'],
      tests: 'vitest', minutes: 10, ignores: FRONTEND_TEST_IGNORES, lane: 'frontend', heavy: true,
    });
    const everySpec = broad || paths.some(path => BROWSER_SHARED.test(path));
    const specs = everySpec ? [] : [...new Set([MAIN_BROWSER_SPEC, ...paths.filter(path => BROWSER_SPEC.test(path))])];
    product({ id: 'browser-smoke', command: ['node', 'node_modules/@playwright/test/cli.js', 'test', ...specs, '--project=verify-smoke', '--reporter=line'], minutes: 5, tests: 'playwright', browser: true, ignores: BROWSER_SMOKE_IGNORES, lane: 'frontend' });
  }
  const builds = gates.some(gate => gate.id === 'frontend-build');
  if (rust && !builds) {
    npm('mobile-build', 'build:mobile', { minutes: 10, ignores: FRONTEND_BUILD_IGNORES, lane: 'rust', nodeEnv: 'production', writes: 'dist/mobile/' });
  }
  if (rust) {
    // `vite build` empties dist/ (including dist/mobile/), which the Rust crate
    // embeds, so compiling must not overlap the build. rust-format only parses.
    const built = builds ? ['frontend-build'] : [];
    const cargo = (id, args, options = {}) => {
      const separator = args.indexOf('--');
      const command = separator === -1
        ? ['cargo', ...args, '--manifest-path', 'Cargo.toml']
        : ['cargo', ...args.slice(0, separator), '--manifest-path', 'Cargo.toml', ...args.slice(separator)];
      gates.push({ id, command, cwd: 'src-tauri', minutes: 30, rust: true, ignores: RUST_IGNORES, lane: 'rust', ...options });
    };
    // The crate is rustfmt-clean (#2022), so any diff here is a regression the
    // change under review introduced, not inherited debt.
    cargo('rust-format', ['fmt', '--all', '--check']);
    cargo('rust-clippy', ['clippy', '--locked', '--all-targets', '--', '-D', 'warnings'], { after: built, heavy: true });
    const everyTarget = broad || paths.some(path => RUST_OTHER_TARGETS.test(path));
    gates.push({ id: 'rust-tests', command: ['node', 'scripts/rust-test-shards.mjs', ...(everyTarget ? [] : ['--lib'])], minutes: 30, rust: true, tests: 'rust', ignores: RUST_IGNORES, lane: 'rust', heavy: true, after: built });
    node('binding-drift', ['scripts/harness.mjs', 'gate', 'bindings'], { ignores: RUST_IGNORES, lane: 'rust' });
  }
  return gates;
}

// `cargo fmt --check` prints `Diff in <absolute path>:<line>:` per hunk, with a
// `\\?\` prefix on Windows. Returns the distinct repo-relative files rustfmt
// would rewrite, so a failure can name them; an empty list means rustfmt failed
// for some other reason and the log is the only evidence.
export function formatDiffPaths(output) {
  const relative = [...stripVTControlCharacters(output).matchAll(/^Diff in (.+?):\d+:\s*$/gm)]
    .map(match => {
      const absolute = match[1].replace(/^\\\\\?\\/, '').replaceAll('\\', '/');
      const at = absolute.lastIndexOf('src-tauri/');
      return at === -1 ? absolute : absolute.slice(at);
    });
  // One file usually produces many hunks; naming it once per hunk buries the rest.
  return [...new Set(relative)];
}

export function isHarnessPath(path) {
  return /^(?:scripts\/harness(?:-plan|-lanes|-check|-cache|-vitest-isolate)?\.mjs|scripts\/agent-tests\.mjs|scripts\/self-review\.mjs|scripts\/known-flakes\.json|scripts\/harness-corpus\.json|scripts\/ci\/run-guarded\.mjs|tests\/agent-infra\/|\.claude\/|\.agents\/|\.github\/PULL_REQUEST_TEMPLATE\.md$)/.test(path);
}

export function executedTests(kind, output) {
  output = stripVTControlCharacters(output);
  if (kind === 'node') return Number(output.match(/(?:#|ℹ)\s+pass (\d+)/)?.[1] ?? 0);
  if (kind === 'android') return Number(output.match(/Android tests: (\d+) passed/)?.[1] ?? 0);
  if (kind === 'vitest') return Number(output.match(/Tests\s+(?:\d+ failed\s*\|\s*)?(\d+) passed/)?.[1] ?? 0);
  if (kind === 'playwright') return Number(output.match(/(\d+) passed(?:\s|\()/)?.[1] ?? 0);
  if (kind === 'rust') return [...output.matchAll(/test result: ok\. (\d+) passed/g)].reduce((sum, match) => sum + Number(match[1]), 0);
  return null;
}
