// harness-check.mjs — the scoped check every harness can run.
//
// `npm run verify` is the completion gate and stays the full plan. This module
// is the fast, harness-independent sibling: it maps the changed files to the
// checks that can actually exercise them, so a Codex (or any non-Claude) session
// gets real behavioural and Rust coverage from the diff instead of running
// focused commands by hand. See docs/agents/development-harness.md.
//
// It is deliberately advisory. A scoped check that passes is not completion
// evidence; `npm run verify` still runs the full plan (issue #2221).

import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { join, posix } from 'node:path';
import { maskLiterals } from './check-rust-test-layout.mjs';
import { ESLINT_CACHE_ARGS, wireFixtureInput } from './harness-plan.mjs';
import { categorisePath } from './ci/changed-scope.mjs';

const RUST_SRC = 'src-tauri/src/';

// Lintable source that ESLint actually checks. Generated bindings are produced
// by `cargo test` and fixtures must keep violating the hooks rules, so neither
// is linted here.
export function lintablePaths(paths, exists = () => true) {
  return paths.filter(path =>
    /^(?:src|tests|scripts)\/.+\.(?:tsx?|m?js)$/.test(path) &&
    !path.startsWith('src/types/generated/') &&
    !path.startsWith('tests/lint-fixtures/') &&
    exists(path));
}

// The fast gates the Claude PostToolUse hook already runs. The hook and
// `harness -- check` share this table so the two cannot drift apart.
export function fastGates(paths, { exists = () => true } = {}) {
  const gates = [{ id: 'fast-agent-rules', command: ['node', 'scripts/check-agent-diff.mjs', '--base', '$BASE'], minutes: 1 }];
  const lintable = lintablePaths(paths, exists);
  if (lintable.length) gates.push({ id: 'fast-lint', command: ['node', 'node_modules/eslint/bin/eslint.js', '--max-warnings', '0', ...ESLINT_CACHE_ARGS, ...lintable], minutes: 2 });
  if (paths.some(path => /^src\/.+\.tsx?$/.test(path))) gates.push({ id: 'fast-types', command: ['bun', 'check', '--no-pretty'], minutes: 1 });
  return gates;
}

// The trees Vitest actually runs over: the sources under test, the suites
// themselves, the shared setup file, the brand assets a test reads, and the
// build config. `categorisePath` calls every `tests/` path 'frontend', so using
// it here started Vitest for `tests/agent-infra/**`, `tests/e2e/**` and
// `tests/lint-fixtures/**` and then selected nothing — the scoped check burned a
// dependency-graph walk to execute zero tests (review of PR #2232). Generated
// wire types live under `src/types/generated/`, so `src/` already covers them.
const FRONTEND_TEST_ROOTS = [
  'src/',
  'mobile/',
  'public/',
  'tests/unit/',
  'tests/integration/',
  'tests/setup/',
  'docs/brand/',
  'vitest.config.ts',
  'vite.config.ts',
];

// Whether a frontend test could plausibly be affected. Deliberately narrower
// than `categorisePath`, which also sends an unknown path to both product
// layers: this check is a fast loop, and starting Vitest for a diff that no
// frontend test imports only costs a dependency-graph walk. Such a change stays
// the full plan's business.
export function frontendInScope(paths) {
  return paths.some(path => FRONTEND_TEST_ROOTS.some(root => path.startsWith(root)));
}

// A Rust production file whose tests live in a sibling `<stem>_tests` module
// that the PARENT declares (`mod y_tests;`) rather than the file itself
// including (`#[path = "y_tests.rs"] mod tests;`).
//
// The path walk maps the production file to its own module, and that module
// holds no tests — a scoped `cargo test --lib` filter for it selects zero,
// which the strict zero-test rule reports as a failure that carries no
// information about the code. These entries point the filter at the module
// that holds the file's tests. A file that keeps BOTH an inline `mod tests`
// and a sibling keeps its own module, so its inline tests still run.
//
// The entries below have the shape "the parent declares `mod <stem>_tests;`
// and the production file is that module's same-stem submodule". A production
// file that carries test items of its own needs no entry: a filter on its own
// module already selects them, and redirecting it would skip them.
//
// A file whose tests live in a suite that covers a whole subtree takes the
// same shape with a wider target: the parent declares one `mod <area>_tests;`
// for the area, and the production files under it share that suite. The entry
// names the suite, so a scoped filter still selects the tests that cover the
// file.
export const RUST_SIBLING_TESTS = {
  'src-tauri/src/agent/spawn/command.rs': 'agent::spawn::command_tests',
  'src-tauri/src/agent/spawn/orchestrator.rs': 'agent::spawn::orchestrator_tests',
  'src-tauri/src/agent/spawn/preflight.rs': 'agent::spawn::preflight_tests',
  'src-tauri/src/agent/spawn/prepare.rs': 'agent::spawn::prepare_tests',
  'src-tauri/src/agent/spawn/provision.rs': 'agent::spawn::provision_tests',
  'src-tauri/src/agent/spawn/reader.rs': 'agent::spawn::reader_tests',
  'src-tauri/src/agent/spawn/streams.rs': 'agent::spawn::streams_tests',
  'src-tauri/src/commands/mesh.rs': 'commands::mesh_tests',
  'src-tauri/src/commands/companion.rs': 'companion::tests',
  'src-tauri/src/companion/actions.rs': 'companion::tests',
  'src-tauri/src/companion/effects.rs': 'companion::tests',
  'src-tauri/src/companion/runner.rs': 'companion',
  'src-tauri/src/companion/tools.rs': 'companion::tests',
  'src-tauri/src/db/circuit/operator_push.rs': 'db::circuit::operator_push_tests',
  // The queue and the recovery path carry no tests of their own: the circuit
  // suite the crate root declares covers them.
  'src-tauri/src/db/circuit/queue.rs': 'db::circuit_tests',
  'src-tauri/src/db/circuit/recovery.rs': 'db',
  'src-tauri/src/db/create_operation.rs': 'db::create_operation_tests',
  'src-tauri/src/db/mesh.rs': 'db::mesh_tests',
  'src-tauri/src/db/warm_pool.rs': 'db::warm_pool_tests',
  // The startup reconcile pass is covered by the worker test suite the parent
  // declares (`tests/lineage_recovery.rs`).
  'src-tauri/src/services/circuit_worker/restart.rs': 'services::circuit_worker::tests',
  'src-tauri/src/services/circuit_worker/admission.rs': 'services::circuit_worker::tests',
  // Report admission is covered by the worker suite (`tests/review_reports.rs`,
  // `tests/result_handoff.rs`) the parent declares.
  'src-tauri/src/services/circuit_worker/readiness.rs': 'services::circuit_worker::tests',
  'src-tauri/src/services/github/pagination.rs': 'services::github::pagination_tests',
  // The preferences production files carry no tests of their own: the suites
  // the `preferences::tests` parent declares cover them.
  'src-tauri/src/preferences/secrets.rs': 'preferences::tests::secrets_tests',
  'src-tauri/src/preferences/storage.rs': 'preferences::tests::storage_tests',
  'src-tauri/src/preferences/store.rs': 'preferences::tests::store_tests',
  // The Circuit control module (issue #2673) keeps its contract tests in the
  // suite the module root declares, so an edit to a private child still runs
  // that suite rather than a filter that selects nothing.
  'src-tauri/src/services/circuit_control/mod.rs': 'services::circuit_control',
  'src-tauri/src/services/circuit_control/catalog.rs': 'services::circuit_control',
  'src-tauri/src/services/circuit_control/operator.rs': 'services::circuit_control',
  'src-tauri/src/services/circuit_control/review.rs': 'services::circuit_control',
  'src-tauri/src/services/circuit_control/cancellation.rs': 'services::circuit_control',
};

// Private implementations keep their contract tests at the owning facade.
// Map them explicitly so editing an extracted child still executes that suite.
export const RUST_IMPLEMENTATION_TESTS = {
  'src-tauri/src/agent/prompt_delivery/conpty_tests.rs': 'agent::prompt_delivery',
  'src-tauri/src/commands/git_status_bench_tests.rs': 'commands::git_tests',
  'src-tauri/src/commands/diff.rs': 'diff::engine::tests',
  'src-tauri/src/git/state_bench_tests.rs': 'git::state',
  'src-tauri/src/agent/prompt_delivery/observation.rs': 'agent::prompt_delivery',
  'src-tauri/src/agent/spawn/startup_prompt.rs': 'agent::prompt_delivery',
  'src-tauri/src/agent/provider/adapters/opencode2/config.rs': 'agent::provider::adapters::opencode2',
  'src-tauri/src/agent/process/input.rs': 'agent::process',
  'src-tauri/src/agent/process/registry.rs': 'agent::process',
  'src-tauri/src/agent/process/commands.rs': 'agent::process',
  'src-tauri/src/agent/provider/adapters/codex/hooks.rs': 'agent::provider::adapters::codex',
  'src-tauri/src/agent/provider/adapters/codex/install_cache.rs': 'agent::provider::adapters::codex',
  'src-tauri/src/agent/provider/adapters/codex/install_probe.rs': 'agent::provider::adapters::codex',
  'src-tauri/src/agent/provider/adapters/codex/profiles.rs': 'agent::provider::adapters::codex',
  'src-tauri/src/agent/provider/adapters/codex/runtime_files.rs': 'agent::provider::adapters::codex',
  'src-tauri/src/agent/provider/adapters/codex/trust.rs': 'agent::provider::adapters::codex',
  'src-tauri/src/services/agent_node/create.rs': 'services::agent_node',
  'src-tauri/src/services/agent_node/discovery.rs': 'services::agent_node',
  'src-tauri/src/services/agent_node/cleanup.rs': 'services::agent_node',
  'src-tauri/src/services/agent_node/lifecycle.rs': 'services::agent_node',
  'src-tauri/src/session_naming/engine.rs': 'session_naming',
  'src-tauri/src/git/worktree/create.rs': 'git::worktree',
  'src-tauri/src/git/worktree/include.rs': 'git::worktree',
  'src-tauri/src/git/worktree/maintenance.rs': 'git::worktree',
  'src-tauri/src/git/worktree/remove.rs': 'git::worktree',
  'src-tauri/src/git/worktree/safety.rs': 'git::worktree',
  'src-tauri/src/db/circuit/evidence/read_view.rs': 'db::circuit::evidence',
  'src-tauri/src/db/circuit/evidence/native_hooks.rs': 'db::circuit::evidence',
  'src-tauri/src/db/circuit/evidence/outcome.rs': 'db::circuit::evidence',
  'src-tauri/src/db/circuit/evidence/waits.rs': 'db::circuit::evidence',
  'src-tauri/src/db/circuit/evidence/transition.rs': 'db::circuit::evidence',
  'src-tauri/src/db/circuit/evidence/effects.rs': 'db::circuit::evidence',
  // The GitHub service files carry no tests of their own: the suite the
  // `services::github` module root declares (`pr_tests`) covers them, and
  // it moved here from `commands::pr` with the functions it exercises
  // (issue #2236).
  'src-tauri/src/services/github/feeds.rs': 'services::github::pr_tests',
  'src-tauri/src/services/github/pr_workflow.rs': 'services::github::pr_tests',
  'src-tauri/src/services/github/repository.rs': 'services::github::pr_tests',
  // The committed schema snapshot. It is not Rust, so the path filter cannot
  // scope it, and without an entry the scoped check falls back to the whole
  // lib suite. The test that owns it is the seam test.
  'src-tauri/src/db/schema_dump.txt': 'db::seam_tests',
};

function fileModule(path) {
  const parts = path.slice(RUST_SRC.length, -'.rs'.length).split('/');
  if (parts.at(-1) === 'mod' || path === `${RUST_SRC}lib.rs`) parts.pop();
  return parts;
}

export function rustPathModules(root) {
  const paths = execFileSync('git', ['ls-files', '-z', '--cached', '--others', '--exclude-standard', RUST_SRC], {
    cwd: root, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024,
  }).split('\0');
  const declared = new Map();
  for (const file of paths) {
    const absolute = join(root, file);
    if (!file.endsWith('.rs') || !existsSync(absolute)) continue;
    const source = readFileSync(absolute, 'utf8');
    if (!/#\s*\[\s*path\b/.test(source)) continue;
    const { masked, strings } = maskLiterals(source);
    const tokens = /#\s*\[\s*path\s*=\s*\]|\bmod\s+(?:r#)?([\w]+)\s*([;{])|[{}]/g;
    const scopes = [];
    let pending;
    for (const match of masked.matchAll(tokens)) {
      if (match[0].startsWith('#')) {
        const span = strings.find(({ start, end }) => start > match.index && end < match.index + match[0].length);
        const literal = span ? source.slice(span.start, span.end) : '';
        const path = /^(?:r(#*))?"([^"\\]+)"\1$/.exec(literal)?.[2];
        if (!path) throw new Error(`Unsupported Rust #[path] literal in ${file}.`);
        pending = path;
      } else if (match[1]) {
        if (pending && match[2] === ';') {
          const inline = scopes.filter(Boolean);
          const directory = inline.length && !/(?:^|\/)(?:lib|main|mod)\.rs$/.test(file)
            ? file.slice(0, -'.rs'.length) : posix.dirname(file);
          const target = posix.join(directory, ...inline.map(scope => scope.directory), pending);
          if (!target.startsWith(RUST_SRC) || !existsSync(join(root, target))) {
            throw new Error(`Rust #[path] module ${match[1]} in ${file} references missing source ${target}.`);
          }
          const declaration = { file, names: [...inline.map(scope => scope.name), match[1]] };
          const entries = declared.get(target) ?? [];
          entries.push(declaration);
          declared.set(target, entries);
        }
        if (match[2] === '{') scopes.push({ name: match[1], directory: pending ?? match[1] });
        pending = undefined;
      } else if (match[0] === '{') scopes.push(null);
      else scopes.pop();
    }
  }

  const routes = new Map();
  function resolveRoute(file, seen = new Set()) {
    if (routes.has(file)) return routes.get(file);
    if (seen.has(file)) throw new Error(`Circular Rust #[path] module declaration at ${file}.`);
    const entries = declared.get(file);
    if (!entries) return fileModule(file).join('::');
    const parents = new Set([...seen, file]);
    const names = new Set(entries.map(entry => [resolveRoute(entry.file, parents), ...entry.names].filter(Boolean).join('::')));
    if (names.size !== 1) throw new Error(`Ambiguous Rust #[path] module routes for ${file}: ${[...names].join(', ')}.`);
    const [route] = names;
    routes.set(file, route);
    return route;
  }
  for (const file of declared.keys()) resolveRoute(file);
  return routes;
}

// The `cargo test --lib` module prefix a changed Rust path belongs to, or null
// when no module filter can scope it (crate root, manifests, build script,
// integration tests, or anything outside `src-tauri/src`).
export function rustModule(path, pathModules) {
  if (RUST_SIBLING_TESTS[path]) return RUST_SIBLING_TESTS[path];
  if (RUST_IMPLEMENTATION_TESTS[path]) return RUST_IMPLEMENTATION_TESTS[path];
  if (pathModules?.has(path)) return pathModules.get(path);
  if (path.startsWith('src-tauri/src/services/circuit_worker/tests/') && path.endsWith('.rs')) {
    return 'services::circuit_worker::tests';
  }
  if (!path.startsWith(RUST_SRC)) return null;
  const rest = path.slice(RUST_SRC.length);
  // The crate root and the binary entry can reach every module.
  if (rest === 'lib.rs' || rest === 'main.rs' || !rest.endsWith('.rs')) return null;
  const parts = fileModule(path);
  return parts.length ? parts.join('::') : null;
}

// Split changed paths into the Rust modules a `--lib` filter can select, and
// the ones it cannot: the crate root, a manifest, the build script, or an
// integration-test binary, which `cargo test --lib` does not run.
//
// A path the diff DELETED is skipped: the file is gone, so the module it
// named is gone with it and no test can live under it any more. A file that
// moved is a deletion plus an addition, and the addition carries the filter
// for the module's new home — without this, each move would ask Cargo for
// tests under a module that has been deleted, and a filter that matches
// no test is reported as a failure rather than as the no-op it is.
export function rustScope(paths, { exists = () => true, pathModules } = {}) {
  const modules = new Set();
  const unscoped = [];
  for (const path of paths) {
    // `categorisePath` resolves everything under src-tauri/ (and the manifests
    // beside it) to 'rust', so that is the whole Rust surface here.
    const category = categorisePath(path);
    if (category !== 'rust' && !(category === 'both' && path.startsWith('src-tauri/'))) continue;
    if (!exists(path)) continue;
    const module = rustModule(path, pathModules);
    if (module) modules.add(module);
    else unscoped.push(path);
  }
  return {
    modules: [...modules].sort(),
    // Any Rust path that no module filter can select — the crate root, a
    // manifest, the build script, an integration test — can change anything the
    // lib suite covers, so it never narrows to a module filter.
    whole: unscoped.length > 0,
    unscoped: unscoped.sort(),
  };
}

// Every scoped check for a diff, in run order. `$BASE` is substituted by the
// gate runner, so the plan stays a pure function of the changed paths. These
// gates declare no `ignores`: that list exists to key a cached PASS in
// `verify`, and `check` re-runs everything it plans, so the field would be inert.
// `vitest --changed` selects by what the diff touches, so an unrelated change
// legitimately matches nothing: `--passWithNoTests` lets the process succeed and
// `emptyOk` lets the classifier report that honestly instead of as a failure. The
// executed count is still printed, and zero executed tests is not evidence. The
// Rust module checks deliberately keep the strict zero-test rule — a filter that
// matched nothing there usually means the module mapping is wrong.
export function planChecks(paths, { exists = () => true, pathModules } = {}) {
  const checks = fastGates(paths, { exists });
  if (paths.some(wireFixtureInput)) checks.push({ id: 'check-wire-fixtures', command: ['npm', 'run', 'check:wire-fixtures'], minutes: 2 });
  if (frontendInScope(paths)) {
    checks.push({ id: 'check-frontend-tests', command: ['node', 'node_modules/vitest/vitest.mjs', 'run', '--changed', '$BASE', '--passWithNoTests'], tests: 'vitest', minutes: 10, emptyOk: true, heavy: true });
  }
  if (paths.some(path => path.startsWith(RUST_SRC) && path.endsWith('.rs'))) {
    checks.push({ id: 'check-rust-paths', command: ['node', 'scripts/harness.mjs', 'gate', 'rust-paths'], minutes: 2 });
  }
  const rust = rustScope(paths, { exists, pathModules });
  if (rust.whole) {
    checks.push({ id: 'check-rust-tests', command: ['cargo', 'test', '--lib'], cwd: 'src-tauri', rust: true, tests: 'rust', minutes: 30, heavy: true });
  } else {
    rust.modules.forEach((module, index) => {
      checks.push({ id: `check-rust-${index + 1}`, command: ['cargo', 'test', '--lib', `${module}::`], cwd: 'src-tauri', rust: true, tests: 'rust', minutes: 30, module, heavy: true });
    });
  }
  return { checks, rust };
}
