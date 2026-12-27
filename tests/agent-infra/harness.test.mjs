import { test as registerTest } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { appendFileSync, existsSync, mkdtempSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, posix } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { changedPaths, clearHostEnvironment, completion, contentTree, fingerprint, identityMismatch, prPreflight, runGate, runIdentity, scopePaths, sharedKeyFor, verify, waitForVerify } from '../../scripts/harness.mjs';
import { AGENT_TEST_GATE_MINUTES, executedTests, formatDiffPaths, gateReads, planGates } from '../../scripts/harness-plan.mjs';
import { acquireSlot, heavyGateEnv, heavyGateLimit, runPlan, slotHolders } from '../../scripts/harness-lanes.mjs';
import { artifactDigest, pruneSharedGates, readSharedGate, restoreSharedArtifacts, writeSharedGate } from '../../scripts/harness-cache.mjs';
import { testConcurrency } from '../../scripts/rust-test-shards.mjs';
import { fastGates, frontendInScope, lintablePaths, planChecks, rustModule, rustPathModules, rustScope } from '../../scripts/harness-check.mjs';
import { conptyPrerequisite, flakeIssueLoader, gatePassed, githubToken, isolatedCommand, isolateTests, knownFlakes, readTestReport, reportsRuntimeError, rustFailures, validateFlakeIssues, vitestReport } from '../../scripts/harness-test-failures.mjs';
import { VERSION as CONPTY_VERSION } from '../../scripts/prepare-conpty.mjs';
import { decide as formatDecision } from '../../.claude/hooks/guard-rustfmt.mjs';

process.env.BUILDMESH_GATE_CACHE = 'off';

const part = globalThis.harnessTestPart;
let registered = 0;
const test = (...args) => (!part || registered++ % part.count === part.index ? registerTest(...args) : undefined);

const script = fileURLToPath(new URL('../../scripts/harness.mjs', import.meta.url));
const root = fileURLToPath(new URL('../../', import.meta.url));

// A fixture gate's budget is a hang detector, not a load detector. One minute
// was enough for a gate that runs a quick command, but a gate that compiles a
// crate or runs a real Vitest suite pays a machine-dependent process startup,
// and under the overlapping checks of issue #2254 those gates were still
// working when their deadline expired: the test reported TIMEOUT instead of
// the failure it was looking for.
//
// The budget is derived from the gate that runs this suite, because the two
// have to nest: a fixture gate that outlives the enclosing gate is killed by
// the enclosing run, and the fixture gate's own attribution - its name, its
// log, the failing test - is destroyed with it. Half the enclosing budget
// leaves room for the suite's own runtime plus one hung fixture, for as long
// as that runtime stays under the other half.
const FIXTURE_GATE_MINUTES = Math.floor(AGENT_TEST_GATE_MINUTES / 2);

// The harness CLI in the fixture runs real Git and real Vitest work, so its
// cost multiplies with the machine's load. Thirty seconds was a load detector
// rather than a hang detector: under issue #2254 the child was still working
// when the wrapper killed it, and the test reported the null exit status of a
// kill instead of the failure that caused it.
//
// The wrapper outlives the gate budget it wraps by a minute, so a gate that
// hangs is reported by the child - with its name and its log - and the wrapper
// only catches a child that overruns even that.
const CLI_TIMEOUT_MS = (FIXTURE_GATE_MINUTES + 1) * 60 * 1000;

// The plan `completion()` recomputes for a task. It narrows through `scopePaths`
// exactly as `verify` does, so a hand-written receipt has to be built from the
// same path list: the plan is now sensitive to its inputs, because a scoped
// contract-test gate joins it only when a changed path is one it reads (#2221).
const taskPlan = (fixture, task) => planGates(scopePaths(fixture.cwd, task.base, changedPaths(fixture.cwd, task.base)));

test('Vitest JSON and cargo failure blocks name exact tests without panic prose', () => {
  const report = vitestReport(root, { numPassedTests: 8, numFailedTests: 1, testResults: [{ name: join(root, 'tests/unit/example.test.ts'), status: 'failed', assertionResults: [{ fullName: 'suite a + (b)', status: 'failed' }] }] });
  assert.deepEqual(report.failures, [{ id: 'tests/unit/example.test.ts > suite a + (b)', file: 'tests/unit/example.test.ts', name: 'suite a + (b)' }]);
  assert.equal(report.unattributed, false);
  assert.equal(report.count, 8);
  const cargo = 'running 2 tests\ntest db::broken ... FAILED\n\nfailures:\n\n---- db::broken stdout ----\n    misleading panic detail\n\nfailures:\n\n    db::broken\n\ntest result: FAILED. 1 passed; 1 failed; 0 ignored;\n';
  assert.deepEqual(rustFailures(cargo), [{ id: 'db::broken', name: 'db::broken', target: { kind: 'lib' } }]);
  assert.equal(rustFailures(cargo, { kind: 'test', name: 'integration' })[0].id, 'test:integration > db::broken');
  assert.deepEqual(isolatedCommand(report.failures[0], 'vitest', 'report.json'), ['node', 'scripts/harness-vitest-isolate.mjs', 'tests/unit/example.test.ts', '^suite a \\+ \\(b\\)$', 'report.json']);
  assert.deepEqual(isolatedCommand(rustFailures(cargo)[0], 'rust'), ['cargo', 'test', '--locked', '--lib', 'db::broken', '--', '--exact', '--test-threads=1']);
});

test('runtime-error attribution reads Vitest\'s own structures, not test titles (#2204)', () => {
  // The strings below are copied from real `vitest run --reporter=default
  // --reporter=json` output captured on this repo, because the whole defect was
  // that the phrase "unhandled rejection" is legitimate *test data* as well as a
  // runtime diagnostic, and the surrounding structure is what tells them apart.
  //
  // The first two are a CLEAN run of tests/unit/project-settings-tab.test.tsx:
  // 49 passed, 0 failed, exit 0. The slow-test listing and the stderr prefix
  // between them put "unhandled rejection" in the output twice, purely because
  // a passing test is named "does NOT leak an unhandled rejection …". Reading
  // the phrase alone called this run FAIL with "Additional suite/runtime
  // failures remain" while its only real failure was an unrelated ui-shot flake.
  const cleanRun = [
    '',
    ' RUN  v4.1.11 F:/src/buildmesh',
    '',
    ' ✓ tests/unit/project-settings-tab.test.tsx (49 tests) 8962ms',
    '     ✓ does NOT leak an unhandled rejection on a failing blur save  430ms',
    'stderr | tests/unit/project-settings-tab.test.tsx > ProjectSettingsTab — save feedback (issue #729) > does NOT leak an unhandled rejection on a failing blur save',
    'Project setting save failed: Error: mock: update_mesh_name rejected',
    '',
    ' Test Files  1 passed (1)',
    '      Tests  49 passed (49)',
  ].join('\n');
  assert.equal(reportsRuntimeError(cleanRun), false);
  assert.equal(vitestReport(root, { numPassedTests: 49, numFailedTests: 0, testResults: [] }, cleanRun).unattributed, false);

  // Each pattern has to be load-bearing on its own. A fixture that concatenates
  // all three forms proves only that SOME pattern fires: dropping the summary
  // row or the section sentence left this suite green (review finding on #2233).
  // Each form is therefore asserted alone first, and the two full runs below are
  // kept as the end-to-end shape a real failing run produces.
  const loneForms = {
    'summary row': '     Errors  1 error',
    'section sentence': 'Vitest caught 1 unhandled error during the test run.',
    'box header': '⎯⎯⎯⎯ Unhandled Rejection ⎯⎯⎯⎯',
    'plural section banner': '⎯⎯⎯⎯⎯⎯ Unhandled Errors ⎯⎯⎯⎯⎯⎯',
    'exception box header': '⎯⎯⎯⎯ Uncaught Exception ⎯⎯⎯⎯',
  };
  for (const [name, lone] of Object.entries(loneForms)) {
    assert.equal(reportsRuntimeError(lone), true, `${name} alone must be detected`);
  }

  const unhandledRejection = [
    '     Errors  1 error',
    '⎯⎯⎯⎯⎯⎯ Unhandled Errors ⎯⎯⎯⎯⎯⎯',
    'Vitest caught 1 unhandled error during the test run.',
    'This might cause false positive tests. Resolve unhandled errors to make sure your tests are not affected.',
    '⎯⎯⎯⎯ Unhandled Rejection ⎯⎯⎯⎯',
    'Error: boom',
    ' ❯ tests/real.test.js:2:51',
  ].join('\n');
  assert.equal(reportsRuntimeError(unhandledRejection), true);

  const uncaughtException = [
    '     Errors  1 error',
    '⎯⎯⎯⎯⎯⎯ Unhandled Errors ⎯⎯⎯⎯⎯⎯',
    'Vitest caught 1 unhandled error during the test run.',
    '⎯⎯⎯⎯ Uncaught Exception ⎯⎯⎯⎯',
    'Error: kaboom',
    ' ❯ Timeout._onTimeout tests/real.test.js:2:54',
  ].join('\n');
  assert.equal(reportsRuntimeError(uncaughtException), true);

  // "Errors  0 errors" is the clean summary; it must not read as a runtime error.
  assert.equal(reportsRuntimeError('     Errors  0 errors\n Test Files  1 passed (1)'), false);
  // Called with no output at all — `stripVTControlCharacters(undefined)` throws,
  // so the default is what keeps a report-less caller off a TypeError.
  assert.equal(reportsRuntimeError(), false);
  // ANSI is stripped first, so a colourised real error is still seen.
  assert.equal(reportsRuntimeError('[31m⎯⎯ Unhandled Rejection ⎯⎯[0m'), true);
});

test('isolated passes distinguish listed flakes, unlisted flakes and persistent failures', async t => {
  const fixture = repo(t);
  const failures = [{ id: 'rust::known', name: 'rust::known' }, { id: 'rust::new', name: 'rust::new' }];
  let calls = 0;
  const run = async () => { calls += 1; return { exitCode: 0, count: 1, log: 'isolated.log' }; };
  const listed = await isolateTests(fixture.cwd, { failures: [failures[0]] }, run, { 'rust::known': 1833 });
  assert.equal(listed.outcome, 'FLAKY');
  assert.equal(listed.failures[0].issue, 1833);
  assert.equal(gatePassed(listed), true);
  const unlisted = await isolateTests(fixture.cwd, { failures }, run, { 'rust::known': 1833 });
  assert.equal(unlisted.outcome, 'FLAKY');
  assert.equal(gatePassed(unlisted), false);
  assert.match(unlisted.reason, /File an issue/);
  assert.equal(calls, 3);
  for (const rerun of [{ exitCode: 1, count: 0 }, { exitCode: 0, count: 0 }, { exitCode: 0, count: 1, matched: false }, { exitCode: 124, count: 0 }, { exitCode: 127, count: 0 }]) {
    const row = await isolateTests(fixture.cwd, { failures: [failures[0]] }, async () => rerun, { 'rust::known': 1833 });
    assert.equal(row.outcome, rerun.exitCode === 124 ? 'TIMEOUT' : rerun.exitCode === 127 ? 'BLOCKED' : 'FAIL');
    assert.equal(gatePassed(row), false);
  }
  assert.equal((await isolateTests(fixture.cwd, { failures, unattributed: true }, run, {})).outcome, 'FAIL');
});

test('known flakes reference open GitHub issues and reject closed issues or PRs', async () => {
  const entries = knownFlakes(root);
  await validateFlakeIssues(entries);
  await assert.rejects(validateFlakeIssues({ test: 1 }, async () => ({ state: 'closed' })), /open issue/);
  await assert.rejects(validateFlakeIssues({ test: 1 }, async () => ({ state: 'open', pull_request: {} })), /open issue/);
});

test('the known-flake lookup reads a token from the environment or the gh CLI and names the credential on rejection', async () => {
  assert.equal(githubToken({ GH_TOKEN: 'explicit' }, () => 'cli'), 'explicit');
  assert.equal(githubToken({ GITHUB_TOKEN: 'fallback' }, () => 'cli'), 'fallback');
  assert.equal(githubToken({}, () => 'cli'), 'cli');
  assert.equal(githubToken({}, () => null), null);

  const authorized = [];
  const load = flakeIssueLoader({
    env: {},
    readGhToken: () => 'from-gh',
    fetchImpl: async (url, init) => { authorized.push({ url, init }); return { ok: true, json: async () => ({ state: 'open' }) }; },
  });
  assert.deepEqual(await load(2222), { state: 'open' });
  assert.equal(authorized[0].init.headers.Authorization, 'Bearer from-gh');

  const anonymous = [];
  await flakeIssueLoader({
    env: {},
    readGhToken: () => null,
    fetchImpl: async (url, init) => { anonymous.push(init); return { ok: true, json: async () => ({ state: 'open' }) }; },
  })(2222);
  assert.equal('Authorization' in anonymous[0].headers, false);

  await assert.rejects(
    flakeIssueLoader({ env: {}, readGhToken: () => null, fetchImpl: async () => ({ ok: false, status: 403 }) })(2222),
    /HTTP 403[\s\S]*No GitHub credential was available[\s\S]*Set GH_TOKEN, or run gh auth login/,
  );
  await assert.rejects(
    flakeIssueLoader({ env: { GH_TOKEN: 'stale' }, fetchImpl: async () => ({ ok: false, status: 401 }) })(2222),
    /HTTP 401[\s\S]*credential was rejected or rate-limited[\s\S]*Set GH_TOKEN/,
  );
});

test('a verify run clears host variables that would otherwise change gate results', () => {
  const env = {
    BUILDMESH_PORT: '3000',
    BUILDMESH_SESSION_ID: 'agent-session',
    FORCE_COLOR: '1',
    BUILDMESH_PREFILL: '1',
    CLAUDE_CODE_ENTRYPOINT: 'cli',
    CLAUDE_PID: '1234',
    KEEP: 'unrelated',
  };
  assert.equal(clearHostEnvironment(env), env);
  for (const key of ['BUILDMESH_PORT', 'BUILDMESH_SESSION_ID', 'FORCE_COLOR', 'BUILDMESH_PREFILL', 'CLAUDE_CODE_ENTRYPOINT', 'CLAUDE_PID']) {
    assert.equal(key in env, false, `${key} must not reach a gate`);
  }
  assert.equal(env.KEEP, 'unrelated');
});

test('closed known-flake issues surface their exact validation error in the gate row', async t => {
  const fixture = repo(t);
  fixture.put('scripts/known-flakes.json', '{"test":1410}');
  fixture.put('closed-issue.cjs', "globalThis.fetch = async () => ({ ok: true, json: async () => ({ state: 'closed' }) });");
  const row = await runGate(fixture.cwd, { id: 'known-flakes', command: ['node', script, 'gate', 'flakes'], minutes: FIXTURE_GATE_MINUTES }, fixture.base, [], { NODE_OPTIONS: `--require="${join(fixture.cwd, 'closed-issue.cjs').replaceAll('\\', '/')}"` });
  assert.equal(row.outcome, 'FAIL');
  assert.match(row.reason, /Known-flake issue #1410 must be an open issue/, readFileSync(row.log, 'utf8'));
});

test('doctest failures remain named and FAIL without an unsupported isolation attempt', async t => {
  const fixture = repo(t);
  fixture.put('src-tauri/Cargo.toml', '[package]\nname="doc-fixture"\nversion="0.1.0"\nedition="2021"\n');
  fixture.put('src-tauri/src/lib.rs', '/// ```\n/// assert!(false);\n/// ```\npub fn f() {}\n/// ```\n/// assert!(true);\n/// ```\npub fn g() {}\n');
  const row = await runGate(fixture.cwd, { id: 'rust-tests', command: ['cargo', 'test', '--doc'], cwd: 'src-tauri', tests: 'rust', minutes: FIXTURE_GATE_MINUTES }, fixture.base, [], { CARGO_TERM_COLOR: 'always' });
  assert.equal(row.outcome, 'FAIL');
  assert.match(row.failures[0].name, /lib.rs - f \(line 1\)/);
  assert.equal(row.failures[0].target.kind, 'doc');
  assert.equal(row.count, 1);
  assert.equal(row.failures[0].rerun, undefined);
  assert.match(row.reason, /Doctest isolation unavailable/);
});

test('the rust-clippy gate is strict over all targets (#1491)', async t => {
  const gate = planGates(['src-tauri/src/lib.rs']).find(candidate => candidate.id === 'rust-clippy');
  assert.deepEqual(gate.command, ['cargo', 'clippy', '--locked', '--all-targets', '--manifest-path', 'Cargo.toml', '--', '-D', 'warnings']);
  assert.equal(gate.warnings, undefined);
  assert.equal(gate.heavy, true);

  const fixture = repo(t);
  const clippy = code => ({
    id: 'rust-clippy', minutes: FIXTURE_GATE_MINUTES,
    command: ['node', '-e', code],
  });

  const failing = await runGate(fixture.cwd, clippy('console.error("error: calls to `.last()` on a `DoubleEndedIterator`"); process.exit(101);'), fixture.base, []);
  assert.equal(failing.outcome, 'FAIL', JSON.stringify(failing));

  const passing = await runGate(fixture.cwd, clippy('console.log("Finished `dev` profile");'), fixture.base, []);
  assert.equal(passing.outcome, 'PASS', JSON.stringify(passing));
});

test('isolation shares a total deadline across gates and leaves remaining failures TIMEOUT', async t => {
  const fixture = repo(t);
  let clock = 0;
  const budget = { deadline: 100, now: () => clock };
  const failures = [{ id: 'a', name: 'a' }, { id: 'b', name: 'b' }, { id: 'c', name: 'c' }];
  const remaining = [];
  const run = async (_test, remainingMs) => { remaining.push(remainingMs); clock += 60; return { exitCode: 0, count: 1 }; };
  const row = await isolateTests(fixture.cwd, { failures }, run, {}, budget);
  assert.deepEqual(remaining, [100, 40]);
  assert.equal(row.outcome, 'TIMEOUT');
  assert.equal(row.failures[2].outcome, 'TIMEOUT');
  assert.equal(row.failures[2].rerun, undefined);
  assert.match(row.reason, /budget exhausted.*not isolated/);
  const next = await isolateTests(fixture.cwd, { failures: [failures[0]] }, run, {}, budget);
  assert.equal(next.outcome, 'TIMEOUT');
  assert.equal(remaining.length, 2);
});

test('product runner and shared failure parser edits select product verification', () => {
  for (const path of ['scripts/rust-test-shards.mjs', 'scripts/harness-test-failures.mjs']) {
    const ids = planGates([path]).map(gate => gate.id);
    for (const id of ['rust-format', 'rust-clippy', 'rust-tests', 'binding-drift', 'frontend-build', 'bundle', 'bundle-composition', 'frontend-tests', 'browser-smoke']) assert.ok(ids.includes(id), `${path}: ${id}`);
  }
});

test('editing the advisory self-review script does not select product verification', () => {
  const ids = planGates(['scripts/self-review.mjs']).map(gate => gate.id);
  for (const id of ['rust-tests', 'frontend-build', 'frontend-tests', 'browser-smoke']) assert.ok(!ids.includes(id), id);
  assert.ok(ids.includes('agent-tests'), 'the agent-infra tests still run');
});

test('Rust sources that an infrastructure test reads select that suite', () => {
  for (const path of ['companion/runner', 'companion/tools', 'agent/background', 'agent/spawn_environment', 'agent/provider/mod', 'commands/circuit']) {
    assert.ok(planGates([`src-tauri/src/${path}.rs`]).some(gate => gate.id === 'agent-tests'), path);
  }
  assert.ok(!planGates(['src-tauri/src/companion/dialogue.rs']).some(gate => gate.id === 'agent-tests'));
});

test('ordinary tooling changes skip Rust gates and Rust verification inputs retain them', () => {
  const rustIds = ['rust-format', 'rust-clippy', 'rust-tests', 'binding-drift'];
  const ordinary = ['scripts/idle-animation-probe.mjs', 'scripts/ui-mock/hub-fixtures.mjs', 'scripts/generate-android-circuit-wire.mjs', '.github/dependabot.yml'];
  for (const paths of [...ordinary.map(path => [path]), ordinary, [...ordinary, 'src/owner.ts']]) {
    const ids = planGates(paths).map(gate => gate.id);
    for (const id of rustIds) assert.ok(!ids.includes(id), `${paths}: ${id}`);
    assert.ok(ids.includes('agent-tests'));
    assert.ok(ids.includes('frontend-tests'));
  }
  for (const path of [
    '.github/workflows/verify.yml',
    'scripts/harness.mjs', 'scripts/harness-plan.mjs', 'scripts/harness-check.mjs', 'scripts/harness-lanes.mjs', 'scripts/harness-cache.mjs',
    'scripts/agent-tests.mjs', 'scripts/ci/run-guarded.mjs', 'scripts/ci/changed-scope.mjs',
  ]) {
    const ids = planGates([path]).map(gate => gate.id);
    for (const id of rustIds) assert.ok(ids.includes(id), `${path}: ${id}`);
  }
  for (const paths of [[...ordinary, 'src-tauri/src/lib.rs'], [...ordinary, 'src/types/generated/Example.ts']]) {
    const ids = planGates(paths).map(gate => gate.id);
    for (const id of rustIds) assert.ok(ids.includes(id), `${paths}: ${id}`);
  }
  for (const id of rustIds) assert.ok(planGates(ordinary, { full: true }).some(gate => gate.id === id), `--full: ${id}`);
});

test('uncached ConPTY checks its network prerequisite before compilation; cached packages work offline', async t => {
  const fixture = repo(t);
  const unavailable = await conptyPrerequisite(fixture.cwd, async () => { throw new Error('offline'); });
  assert.match(unavailable, /not cached.*unreachable/);
  assert.match(await conptyPrerequisite(fixture.cwd, async () => ({ ok: false, status: 503 })), /HTTP 503/);
  assert.equal(await conptyPrerequisite(fixture.cwd, async () => ({ ok: true })), null);
  fixture.put(`src-tauri/target/conpty/${CONPTY_VERSION}/package.zip`, 'cached fixture');
  assert.equal(await conptyPrerequisite(fixture.cwd, async () => { throw new Error('must not contact network'); }), null);
});

test('real Vitest gate records one exact isolated rerun and keeps unhandled errors red', async t => {
  const fixture = repo(t);
  symlinkSync(join(root, 'node_modules'), join(fixture.cwd, 'node_modules'), 'junction');
  fixture.put('scripts/harness-vitest-isolate.mjs', readFileSync(join(root, 'scripts/harness-vitest-isolate.mjs')));
  fixture.put('package.json', '{"type":"module"}');
  fixture.put('vitest.config.mjs', 'export default { cacheDir: ".harness/vite-cache", test: { include: ["tests/*.test.js"], environment: "node", passWithNoTests: false } };');
  fixture.put('tests/isolation.test.js', `import { test, expect } from 'vitest';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
test('one + (exact)', () => { mkdirSync('.harness', {recursive:true}); const seen=existsSync('.harness/seen'); writeFileSync('.harness/seen','yes'); expect(seen).toBe(true); });
test('one + (exact) sibling', () => { throw new Error('persistent sibling'); });
`);
  const gate = { id: 'frontend-tests', command: ['node', 'node_modules/vitest/vitest.mjs', 'run'], tests: 'vitest', minutes: FIXTURE_GATE_MINUTES };
  const row = await runGate(fixture.cwd, gate, fixture.base);
  assert.equal(row.outcome, 'FAIL', JSON.stringify(row));
  assert.deepEqual(row.failures.map(test => test.outcome), ['FLAKY', 'FAIL'], `${JSON.stringify(row)}\n${row.log ? readFileSync(row.log, 'utf8').slice(-4000) : 'no gate log'}`);
  assert.ok(row.failures[0].rerun.command.includes('^one \\+ \\(exact\\)$'));
  assert.equal(row.failures[0].rerun.count, 1);
  assert.equal(row.failures[1].rerun.count, 0);
  fixture.put('tests/isolation.test.js', "import { test } from 'vitest'; test('runtime error', () => { Promise.reject(new Error('unhandled rejection')); });");
  const runtime = await runGate(fixture.cwd, gate, fixture.base);
  assert.equal(runtime.outcome, 'FAIL');
  assert.equal(runtime.unattributed, true);
  assert.deepEqual(runtime.failures, []);
  fixture.put('tests/isolation.test.js', "throw new Error('collection failure');");
  const collection = await runGate(fixture.cwd, gate, fixture.base);
  assert.equal(collection.outcome, 'FAIL');
  assert.equal(collection.failures[0].id, 'tests/isolation.test.js');
  assert.equal(collection.failures[0].rerun, undefined);
  fixture.put('vitest.config.mjs', 'export default { cacheDir: ".harness/vite-cache", test: { include: ["tests/*.test.*"], environment: "node" } };');
  fixture.put('tests/isolation.test.js', "import { test, expect } from 'vitest'; test.skipIf(process.env.VITEST_MAX_WORKERS === '1')('same name', () => { expect(false).toBe(true); });");
  // The sibling test has to be GREEN so the gate has one passing and one
  // failing test with the same name. Its assertion must not compare a value
  // with itself — that assertion passes for any value, and issue #2534's
  // tautology guard rejects it.
  fixture.put('tests/isolation.test.jsx', "import { test, expect } from 'vitest'; test('same name', () => { expect([1, 2, 3].length).toBe(3); });");
  const skipped = await runGate(fixture.cwd, gate, fixture.base);
  assert.equal(skipped.outcome, 'FAIL');
  assert.equal(skipped.failures[0].rerun.count, 0);
  assert.match(readFileSync(skipped.failures[0].rerun.log, 'utf8'), /1 skipped/);
  assert.doesNotMatch(readFileSync(skipped.failures[0].rerun.log, 'utf8'), /isolation.test.jsx/);
});

test('real Vitest isolation reruns a nested test by its case title', async t => {
  const fixture = repo(t);
  symlinkSync(join(root, 'node_modules'), join(fixture.cwd, 'node_modules'), 'junction');
  fixture.put('scripts/harness-vitest-isolate.mjs', readFileSync(join(root, 'scripts/harness-vitest-isolate.mjs')));
  fixture.put('package.json', '{"type":"module"}');
  fixture.put('vitest.config.mjs', 'export default { cacheDir: ".harness/vite-cache", test: { include: ["tests/*.test.js"], environment: "node", passWithNoTests: false } };');
  fixture.put('tests/isolation.test.js', `import { describe, expect, test } from 'vitest';
describe('nested suite', () => {
  test('passes only in isolation', () => { expect(process.env.VITEST_MAX_WORKERS).toBe('1'); });
  test('sibling', () => {});
});
`);

  const row = await runGate(fixture.cwd, { id: 'frontend-tests', command: ['node', 'node_modules/vitest/vitest.mjs', 'run'], tests: 'vitest', minutes: FIXTURE_GATE_MINUTES }, fixture.base);

  assert.equal(row.failures[0].id, 'tests/isolation.test.js > nested suite passes only in isolation');
  assert.equal(row.failures[0].rerun.count, 1, JSON.stringify(row.failures[0]));
  assert.equal(row.failures[0].outcome, 'FLAKY', JSON.stringify(row.failures[0]));
});

test('a green Vitest gate is not failed by a passing test named after a runtime error (#2204)', async t => {
  // The end-to-end half of #2204: a real `vitest run` in which the only test
  // passes and is *called* "does NOT leak an unhandled rejection …". The default
  // reporter prefixes any stderr a test writes with the test's own path and
  // title, so the run's output carries the phrase while the run is green. The
  // gate has to read that as a pass, because the alternative reading is what
  // reported "Additional suite/runtime failures remain" on an otherwise healthy
  // suite and masked the one real, already-isolated ui-shot flake.
  const fixture = repo(t);
  symlinkSync(join(root, 'node_modules'), join(fixture.cwd, 'node_modules'), 'junction');
  fixture.put('scripts/harness-vitest-isolate.mjs', readFileSync(join(root, 'scripts/harness-vitest-isolate.mjs')));
  fixture.put('package.json', '{"type":"module"}');
  fixture.put('vitest.config.mjs', 'export default { cacheDir: ".harness/vite-cache", test: { include: ["tests/*.test.js"], environment: "node" } };');
  fixture.put('tests/title.test.js', `import { test, expect } from 'vitest';
test('does NOT leak an unhandled rejection on a failing blur save', () => {
  console.error('Project setting save failed: Error: mock: update_mesh_column rejected');
  expect([1, 2, 3].length).toBe(3);
});
`);

  const row = await runGate(fixture.cwd, { id: 'frontend-tests', command: ['node', 'node_modules/vitest/vitest.mjs', 'run'], tests: 'vitest', minutes: FIXTURE_GATE_MINUTES }, fixture.base);

  // Asserted first, so the assertions below mean something only when the phrase
  // is really in the log. A gate parses its report once it has already failed, so
  // attribution is asserted on the log itself and the outcome on the row.
  assert.match(readFileSync(row.log, 'utf8'), /does NOT leak an unhandled rejection/);
  assert.equal(reportsRuntimeError(readFileSync(row.log, 'utf8')), false, 'a passing test title is not a runtime error');
  assert.equal(row.count, 1);
  assert.equal(row.outcome, 'PASS', JSON.stringify(row));
});

test('a listed flake named after a runtime error can still be accepted (#2204)', async t => {
  // The same root cause reached isolation. `scripts/harness.mjs` computes an
  // isolated rerun's `matched` as `... && !report.unattributed`, so under the old
  // phrase scan a test whose NAME mentioned an unhandled rejection reported
  // unattributed and stayed FAIL in isolation, however clean that rerun was
  // (measured: `matched` was false over a real report and log before the fix).
  // Driven through the real `readTestReport` and `isolateTests` rather than a
  // hand-copied `matched`.
  const fixture = repo(t);
  const name = 'ProjectSettingsTab does NOT leak an unhandled rejection on a failing blur save';
  const id = `tests/unit/example.test.ts > ${name}`;
  const reportPath = join(fixture.cwd, 'report.json');
  // What the default reporter emits for a one-test run of that name: the title,
  // and nothing that is actually an error section.
  const output = [
    '',
    ' RUN  v4.1.11',
    '',
    ` ✓ tests/unit/example.test.ts (1 test) 3ms`,
    `     ✓ ${name}  3ms`,
    '',
    ' Test Files  1 passed (1)',
    '      Tests  1 passed (1)',
  ].join('\n');
  fixture.put('report.json', JSON.stringify({
    numPassedTests: 1,
    numFailedTests: 0,
    testResults: [{ name: join(fixture.cwd, 'tests/unit/example.test.ts'), status: 'passed', assertionResults: [{ fullName: name, status: 'passed' }] }],
  }));

  const parsed = readTestReport(fixture.cwd, 'vitest', reportPath, output);
  assert.equal(parsed.unattributed, false, `a passing test title is not a runtime error:\n${output}`);
  const rerun = { exitCode: 0, count: parsed.count, matched: !parsed.unattributed };
  const row = await isolateTests(fixture.cwd, { failures: [{ id, file: 'tests/unit/example.test.ts', name }] }, async () => rerun, { [id]: 2204 });

  assert.equal(row.outcome, 'FLAKY');
  assert.equal(row.failures[0].outcome, 'FLAKY');
  assert.equal(row.failures[0].issue, 2204);
  assert.equal(gatePassed(row), true);
});

test('real Cargo gate names a suite failure and reruns just that library test', async t => {
  const fixture = repo(t);
  fixture.put('src-tauri/Cargo.toml', '[package]\nname="harness-fixture"\nversion="0.1.0"\nedition="2021"\n');
  fixture.put('src-tauri/src/lib.rs', '#[test] fn transient() { assert!(std::env::args().any(|arg| arg == "--exact") && std::env::var("BUILDMESH_TEST_ARTIFACT_OWNER").is_ok_and(|owner| owner.starts_with("buildmesh-artifact-owner-"))); }\n#[test] fn stamped() { assert!(std::env::var("BUILDMESH_TEST_ARTIFACT_OWNER").is_ok_and(|owner| owner.starts_with("buildmesh-artifact-owner-"))); }\n#[test] fn sibling() {}\n');
  fixture.put(`src-tauri/target/conpty/${CONPTY_VERSION}/package.zip`, 'fixture');
  const row = await runGate(fixture.cwd, { id: 'rust-tests', command: ['cargo', 'test'], cwd: 'src-tauri', tests: 'rust', rust: process.platform === 'win32', minutes: FIXTURE_GATE_MINUTES }, fixture.base, [], {
    CARGO_TARGET_DIR: join(fixture.cwd, 'src-tauri/target'),
    BUILDMESH_RUST_DEBUG_SYMBOLS: undefined,
    BUILDMESH_TEST_ARTIFACT_OWNER: undefined,
    CARGO_PROFILE_DEV_DEBUG: undefined,
    CARGO_PROFILE_TEST_DEBUG: undefined,
    RUSTFLAGS: undefined,
  });
  assert.equal(row.outcome, 'FLAKY', JSON.stringify(row));
  assert.equal(row.failures.length, 1, JSON.stringify(row.failures));
  assert.equal(row.failures[0].id, 'transient');
  assert.equal(row.count, 2);
  assert.equal(row.failures[0].rerun.count, 1);
  assert.deepEqual(row.failures[0].rerun.command.slice(1), ['test', '--locked', '--lib', 'transient', '--', '--exact', '--test-threads=1']);
});

test('duplicate Vitest names report ambiguity even when both isolated matches pass', async t => {
  const fixture = repo(t);
  symlinkSync(join(root, 'node_modules'), join(fixture.cwd, 'node_modules'), 'junction');
  fixture.put('scripts/harness-vitest-isolate.mjs', readFileSync(join(root, 'scripts/harness-vitest-isolate.mjs')));
  fixture.put('package.json', '{"type":"module"}');
  fixture.put('vitest.config.mjs', 'export default { cacheDir: ".harness/vite-cache", test: { include: ["tests/*.test.js"], environment: "node" } };');
  fixture.put('tests/duplicate.test.js', "import { test, expect } from 'vitest'; test('same', () => { expect(process.env.VITEST_MAX_WORKERS).toBe('1'); }); test('same', () => {});");
  const row = await runGate(fixture.cwd, { id: 'frontend-tests', command: ['node', 'node_modules/vitest/vitest.mjs', 'run'], tests: 'vitest', minutes: FIXTURE_GATE_MINUTES }, fixture.base);
  assert.equal(row.outcome, 'FAIL');
  assert.equal(row.failures[0].rerun.exitCode, 0);
  assert.equal(row.failures[0].rerun.count, 2);
  assert.match(row.reason, /Ambiguous test name.*2 matches/);
  assert.match(row.failures[0].reason, /Ambiguous test name/);
});

test('evaluation accepts a listed isolated pass and still rejects an unlisted flake', t => {
  const fixture = repo(t);
  fixture.put('.gitignore', '.harness/\n.task.json\nnode_modules/\n');
  symlinkSync(join(root, 'node_modules'), join(fixture.cwd, 'node_modules'), 'junction');
  fixture.put('scripts/harness-vitest-isolate.mjs', readFileSync(join(root, 'scripts/harness-vitest-isolate.mjs')));
  fixture.put('package.json', '{"type":"module"}');
  fixture.put('vitest.config.mjs', 'export default { cacheDir: ".harness/vite-cache", test: { include: ["tests/*.test.js"], environment: "node" } };');
  fixture.put('tests/evaluate.test.js', "import { test, expect } from 'vitest'; test('alone', () => { expect(process.env.VITEST_MAX_WORKERS).toBe('1'); });");
  fixture.put('scripts/harness-corpus.json', JSON.stringify([{ id: 'listed', boundary: 'fixture Vitest', gate: { command: ['node', 'node_modules/vitest/vitest.mjs', 'run'], tests: 'vitest', minutes: FIXTURE_GATE_MINUTES } }]));
  fixture.put('scripts/known-flakes.json', '{"tests/evaluate.test.js > alone":1833}');
  const listed = fixture.cli('evaluate', '--case', 'listed');
  // A killed child has no exit status, so the message says which of the two
  // happened: the CLI failed, or the wrapper stopped waiting for it. Under
  // issue #2254 the second case was reported as a bare `null` and read as a
  // defect in the evaluation rather than as the load that caused it.
  assert.equal(listed.status, 0, `the evaluate CLI ${listed.status === null ? `was still running after ${CLI_TIMEOUT_MS / 1000}s and was killed` : `exited with status ${listed.status}`}\n${listed.error?.message ?? ''}\n${listed.stdout}${listed.stderr}`);
  const receipt = JSON.parse(readFileSync(join(fixture.cwd, '.harness/evaluation.json')));
  assert.equal(receipt.outcome, 'PASS');
  assert.equal(receipt.results[0].outcome, 'FLAKY');
  fixture.put('scripts/known-flakes.json', '{}');
  assert.equal(fixture.cli('evaluate', '--case', 'listed').status, 1);
});

test('the Rust shard runner records targets and reruns library and integration failures separately', async t => {
  const fixture = repo(t);
  // The runner imports the shared bounded drain from the CI guard, so the
  // fixture needs that script too: a module it cannot resolve would crash the
  // gate this test is asserting the outcome of.
  for (const path of ['scripts/rust-test-shards.mjs', 'scripts/rust-artifact-owner.mjs', 'scripts/harness-test-failures.mjs', 'scripts/ci/rust-shards.mjs', 'scripts/ci/rust-doctests.mjs', 'scripts/ci/run-guarded.mjs']) fixture.put(path, readFileSync(join(root, path)));
  fixture.put('.github/workflows/verify.yml', 'jobs:\n  rust-tests:\n    strategy:\n      matrix:\n        shard:\n          - label: fixture\n            modules: "*"\n    steps:\n');
  fixture.put('src-tauri/Cargo.toml', '[package]\nname="harness-fixture"\nversion="0.1.0"\nedition="2021"\n');
  // Shards also select tests by exact name. The isolation rerun supplies its
  // single-thread setting as one argument, which distinguishes that rerun.
  const tests = '#[test] fn transient() { assert!(std::env::args().any(|arg| arg == "--test-threads=1")); }\n#[test] fn sibling() {}\n';
  fixture.put('src-tauri/src/lib.rs', tests);
  fixture.put('src-tauri/tests/contract.rs', tests);
  fixture.put('src-tauri/Cargo.lock', 'version = 4\n[[package]]\nname = "harness-fixture"\nversion = "0.1.0"\n');
  // This std-only crate does not load ConPTY; stage placeholder assets to
  // exercise the runner's prerequisite seam separately from Tauri packaging.
  for (const asset of ['conpty.dll', 'x64/OpenConsole.exe', 'arm64/OpenConsole.exe', 'x86/OpenConsole.exe']) fixture.put(`src-tauri/target/debug/deps/${asset}`, 'fixture');
  fixture.put(`src-tauri/target/conpty/${CONPTY_VERSION}/package.zip`, 'fixture');
  const gate = { id: 'rust-tests', command: ['node', 'scripts/rust-test-shards.mjs'], tests: 'rust', minutes: FIXTURE_GATE_MINUTES };
  const extraEnv = { CARGO_TARGET_DIR: join(fixture.cwd, 'src-tauri/target') };
  const row = await runGate(fixture.cwd, gate, fixture.base, [], extraEnv);
  assert.equal(row.outcome, 'FLAKY', `${JSON.stringify(row)}\n${readFileSync(row.log, 'utf8')}`);
  assert.deepEqual(row.failures.map(test => test.id).sort(), ['test:contract > transient', 'transient']);
  assert.ok(row.failures.every(test => test.rerun.count === 1));
  const integration = row.failures.find(test => test.target.kind === 'test');
  assert.deepEqual(integration.rerun.command.slice(1), ['test', '--locked', '--test', 'contract', 'transient', '--', '--exact', '--test-threads=1']);
  if (process.platform === 'win32') {
    unlinkSync(join(fixture.cwd, 'src-tauri/target/debug/deps/conpty.dll'));
    const blocked = await runGate(fixture.cwd, gate, fixture.base, [], extraEnv);
    assert.equal(blocked.outcome, 'BLOCKED');
    assert.match(blocked.reason, /ConPTY runtime is not staged.*conpty.dll/);
  }
});

test('test prerequisite checks report missing Git as BLOCKED before launching the command', async t => {
  const fixture = repo(t);
  const row = await runGate(fixture.cwd, { id: 'rust-tests', tests: 'rust', command: ['node', '-e', 'throw new Error("must not start")'], minutes: 1 }, fixture.base, [], { PATH: fixture.cwd });
  assert.equal(row.outcome, 'BLOCKED');
  assert.match(row.reason, /Git is unavailable on PATH/);
  assert.equal(row.log, null);
});

test('completion allows only listed isolated passes and wait prints the names', async t => {
  const fixture = repo(t);
  const task = fixture.start();
  fixture.put('src/owner.ts', 'export const owner = 2;\n');
  passingReceipt(fixture, task);
  const receipt = JSON.parse(readFileSync(join(fixture.cwd, '.harness/receipt.json')));
  const row = receipt.gates.find(gate => gate.id === 'frontend-tests');
  row.outcome = 'FLAKY';
  row.failures = [{ id: 'tests/test.ts > known', outcome: 'FLAKY', issue: 1833, rerun: { count: 1, exitCode: 0 } }];
  fixture.put('.harness/receipt.json', JSON.stringify({ ...receipt, finishedAt: new Date().toISOString(), durationMs: 100 }));
  assert.equal(fixture.cli('finish').status, 0);
  const summary = await waitForVerify(fixture.cwd, { graceMs: 0 });
  assert.match(summary.lines.join('\n'), /FLAKY tests\/test.ts > known.*issues\/1833/);
  delete row.failures[0].issue;
  fixture.put('.harness/receipt.json', JSON.stringify({ ...receipt, outcome: 'FLAKY' }));
  assert.equal(fixture.cli('finish').status, 1);
});

test('verify drains both lanes before isolation and resumes only for listed flakes', async t => {
  for (const listed of [true, false]) {
    const fixture = repo(t);
    fixture.put('.gitignore', '.harness/\n.task.json\nnode_modules/\n');
    symlinkSync(join(root, 'node_modules'), join(fixture.cwd, 'node_modules'), 'junction');
    fixture.put('scripts/harness-vitest-isolate.mjs', readFileSync(join(root, 'scripts/harness-vitest-isolate.mjs')));
    fixture.put('package.json', '{"type":"module"}');
    fixture.put('vitest.config.mjs', 'export default { cacheDir: ".harness/vite-cache", test: { include: ["tests/*.test.js"], environment: "node" } };');
    fixture.put('tests/lane.test.js', `import { test, expect } from 'vitest';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
test('isolated', async () => {
  mkdirSync('.harness', {recursive:true});
  if (existsSync('.harness/failed')) { expect(existsSync('.harness/other-finished')).toBe(true); return; }
  await new Promise(resolve => { const timer=setInterval(() => { if(existsSync('.harness/other-started')) { clearInterval(timer); resolve(); } }, 10); });
  writeFileSync('.harness/failed','yes'); throw new Error('suite-only failure');
});`);
    fixture.put('scripts/known-flakes.json', JSON.stringify(listed ? { 'tests/lane.test.js > isolated': 1833 } : {}));
    const plan = () => [
      { id: 'frontend-tests', lane: 'frontend', tests: 'vitest', minutes: FIXTURE_GATE_MINUTES, command: ['node', 'node_modules/vitest/vitest.mjs', 'run'] },
      { id: 'other', lane: 'rust', minutes: FIXTURE_GATE_MINUTES, command: ['node', '-e', "const fs=require('fs'); fs.mkdirSync('.harness',{recursive:true}); fs.writeFileSync('.harness/other-started','yes'); const timer=setInterval(()=>{if(fs.existsSync('.harness/failed')){clearInterval(timer);fs.writeFileSync('.harness/other-finished','yes');}},10);"] },
      { id: 'after', lane: 'frontend', minutes: FIXTURE_GATE_MINUTES, command: ['node', '-e', "require('fs').writeFileSync('.harness/after','yes')"] },
    ];
    const printed = [];
    const originalLog = console.log;
    let receipt;
    try {
      console.log = (...args) => printed.push(args.join(' '));
      receipt = await verify(fixture.cwd, { base: fixture.base, plan });
    } finally { console.log = originalLog; }
    assert.match(printed.join('\n'), /FAIL frontend-tests \(0 passed\)/);
    assert.equal(receipt.outcome, listed ? 'PASS' : 'FLAKY', JSON.stringify(receipt));
    const row = receipt.gates.find(item => item.id === 'frontend-tests');
    assert.equal(row.outcome, 'FLAKY');
    assert.equal(row.failures[0].rerun.count, 1);
    assert.equal(existsSync(join(fixture.cwd, '.harness/after')), listed);
    const stored = JSON.parse(readFileSync(join(fixture.cwd, '.harness/receipt.json')));
    assert.deepEqual(stored.gates.find(item => item.id === row.id).failures, row.failures);
    assert.match((await waitForVerify(fixture.cwd, { graceMs: 0 })).lines.join('\n'), /FLAKY tests\/lane.test.js > isolated/);
    const cache = JSON.parse(readFileSync(join(fixture.cwd, '.harness/gate-cache.json')));
    assert.equal(cache.gates['frontend-tests'], undefined);
  }
});
function repo(t) {
  const cwd = mkdtempSync(join(tmpdir(), 'buildmesh-harness-'));
  t.after(() => rmSync(cwd, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 }));
  const git = (...args) => execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
  git('init', '-q');
  appendFileSync(join(cwd, '.git', 'config'), `\n[user]\n\tname = Harness test\n\temail = harness@example.invalid\n[core]\n\tautocrlf = false\n\thooksPath = ${JSON.stringify(join(cwd, 'absent-hooks'))}\n`);
  const put = (path, data) => { mkdirSync(join(cwd, path, '..'), { recursive: true }); writeFileSync(join(cwd, path), data); };
  const commit = () => { git('add', '.'); git('-c', 'commit.gpgsign=false', 'commit', '-qm', 'fixture'); return git('rev-parse', 'HEAD').trim(); };
  put('.gitignore', '.harness/\n.task.json\n');
  put('src/owner.ts', 'export const owner = 1;\n');
  const base = commit();
  const run = (args, env) => spawnSync(process.execPath, [script, ...args], { cwd, encoding: 'utf8', timeout: CLI_TIMEOUT_MS, env: { BUILDMESH_TOOLCHAIN_PROBE_TIMEOUT_MS: '1000', ...process.env, ...env } });
  const cli = (...args) => run(args);
  // The hook is the same harness CLI, reading the same task state, so it gets
  // the same budget: fifteen seconds was a load detector, and a hook that was
  // killed on a busy machine left the test with an empty stdout to parse
  // (issue #2254).
  const hook = (payload, env) => spawnSync(process.execPath, [script, 'hook'], { cwd, encoding: 'utf8', input: JSON.stringify(payload), timeout: CLI_TIMEOUT_MS, env: { BUILDMESH_TOOLCHAIN_PROBE_TIMEOUT_MS: '1000', ...process.env, ...env } });
  const start = () => {
    put('.task.json', JSON.stringify({ goal: 'Preserve owner state', criteria: ['Switches preserve state'], plannedEdits: ['src/owner.ts'], base }));
    const result = cli('start', '--spec', '.task.json');
    assert.equal(result.status, 0, result.stderr);
    return JSON.parse(result.stdout);
  };
  return { cwd, git, put, commit, base, run, cli, hook, start };
}
function watchProcess(proc) {
  const output = { stdout: '', stderr: '' };
  proc.stdout.on('data', chunk => { output.stdout += chunk; });
  proc.stderr.on('data', chunk => { output.stderr += chunk; });
  const closed = new Promise(resolvePromise => proc.on('close', resolvePromise));
  const waitFor = pattern => new Promise((resolvePromise, rejectPromise) => {
    let settled = false;
    const cleanup = () => {
      proc.stdout.off('data', onData);
      proc.off('close', onClose);
      proc.off('error', onError);
      clearTimeout(timer);
    };
    const finish = () => { if (settled) return; settled = true; cleanup(); resolvePromise(); };
    const fail = error => { if (settled) return; settled = true; cleanup(); rejectPromise(error); };
    const onData = () => { if (pattern.test(output.stdout)) finish(); };
    const onClose = code => fail(new Error(`process exited with ${code} before ${pattern}:\n${output.stdout}\n${output.stderr}`));
    const onError = error => fail(error);
    const timer = setTimeout(() => fail(new Error(`timed out waiting for ${pattern}:\n${output.stdout}\n${output.stderr}`)), CLI_TIMEOUT_MS);
    proc.stdout.on('data', onData);
    proc.once('close', onClose);
    proc.once('error', onError);
    if (pattern.test(output.stdout)) finish();
  });
  return { output, closed, waitFor };
}
// The harness CLI runs inside the fixture, so the fixture needs the modules the
// CLI imports. Reading the imports keeps the fixture honest: a module the CLI
// gains reaches the fixture without anyone remembering to add it, and an
// omission shows up as a fixture whose CLI fails to start.
function harnessModules(entry = 'scripts/harness.mjs') {
  const seen = new Set();
  const queue = [entry];
  while (queue.length) {
    const path = queue.pop();
    if (seen.has(path)) continue;
    seen.add(path);
    const source = readFileSync(join(root, path), 'utf8');
    const specifiers = [...source.matchAll(/from\s+'(\.[^']+)'/g), ...source.matchAll(/import\('(\.[^']+)'\)/g)];
    for (const match of specifiers) queue.push(posix.normalize(posix.join(posix.dirname(path), match[1])));
  }
  return [...seen];
}
function installHarness(fixture, extra = []) {
  for (const path of [...harnessModules(), ...extra]) fixture.put(path, readFileSync(join(root, path)));
}
// The identity belongs to the environment that writes the receipt, so the
// recording process computes it: a copied-in fixture value would make the
// staleness assertions below compare the test process with itself.
function passingReceipt(fixture, task) {
  const gatePlan = taskPlan(fixture, task);
  fixture.put('.harness/receipt.json', JSON.stringify({ root: fixture.cwd, taskId: task.id, base: task.base, tree: fingerprint(fixture.cwd, task.base), contentTree: contentTree(fixture.cwd), full: false, gatePlan, gates: gatePlan.map(gate => ({ id: gate.id, outcome: 'PASS' })), outcome: 'PASS', runIdentity: runIdentity(fixture.cwd, task.base) }));
  const tree = fingerprint(fixture.cwd, task.base);
  fixture.put('.harness/active-task.json', JSON.stringify({ ...task, evidence: ['Observed state after owner switch'], evidenceTree: tree, reviewTree: tree, review: { reviewer: 'independent fixture', verdict: 'APPROVE', reviewedTree: contentTree(fixture.cwd), findings: [], summary: 'Approved current change' } }));
}

test('scope includes committed, staged, unstaged, untracked, deletion and Unicode paths', t => {
  const fixture = repo(t);
  fixture.put('src/owner.ts', 'export const owner = 2;\n');
  fixture.commit();
  fixture.put('src/staged.ts', 'export {};\n');
  fixture.git('add', '.');
  fixture.put('src/staged.ts', 'export const edited = true;\n');
  fixture.put('src/space λ.ts', 'export {};\n');
  fixture.git('rm', 'src/owner.ts');
  assert.deepEqual(changedPaths(fixture.cwd, fixture.base), ['src/owner.ts', 'src/space λ.ts', 'src/staged.ts']);
  assert.throws(() => changedPaths(fixture.cwd, 'missing-base'));
});
test('scope preserves generated-binding Rust gates and conservative unknowns', () => {
  const ids = paths => planGates(paths).map(row => row.id);
  assert.ok(ids(['src/types/generated/Example.ts']).includes('rust-tests'));
  assert.ok(ids(['unknown/input']).includes('browser-smoke'));
  assert.ok(ids(['unknown/input']).includes('rust-tests'));
  assert.ok(!ids(['docs/page.md', '.claude/hooks/example.mjs']).includes('rust-tests'));
  assert.ok(ids(['.claude/hooks/example.mjs']).includes('agent-tests'));
  assert.ok(ids(['src/owner.ts']).includes('browser-smoke'));
  assert.ok(!ids(['src/owner.ts']).includes('rust-tests'));
  assert.ok(ids(['docs/page.md']).includes('lint'));
});
test('Rust tests run as the CI shards in concurrent processes and still count executed tests', () => {
  const rust = planGates(['src-tauri/src/lib.rs']).find(row => row.id === 'rust-tests');
  assert.deepEqual(rust.command, ['node', 'scripts/rust-test-shards.mjs']);
  assert.equal(rust.tests, 'rust');
  // The runner prints each passing process's summary lines; they still sum.
  assert.equal(executedTests('rust', '[db] passed in 27s\ntest result: ok. 300 passed; 0 failed;\n[agent] passed in 47s\ntest result: ok. 764 passed; 0 failed;'), 1064);
});
test('the rustfmt gate checks the whole crate, so any diff fails', () => {
  const output = [
    'Diff in \\\\?\\F:\\repo\\src-tauri\\src\\agent\\background.rs:104:',
    ' fn untouched() {}',
    'Diff in /home/runner/work/repo/src-tauri/src/db/mod.rs:12:',
    'Diff in F:\\repo\\src-tauri\\src\\db\\mod.rs:40:',
  ].join('\n');
  // Repo-relative, and each file named once however many hunks it has.
  assert.deepEqual(formatDiffPaths(output), [
    'src-tauri/src/agent/background.rs',
    'src-tauri/src/db/mod.rs',
  ]);
  // No recognisable diff means rustfmt failed some other way: never a pass.
  assert.deepEqual(formatDiffPaths('error: expected item, found `}`'), []);
  const format = planGates(['src-tauri/src/lib.rs']).find(row => row.id === 'rust-format');
  // The crate is rustfmt-clean (#2022), so the gate carries no touched-only
  // exemption: dropping `touchedFormat` is what restores whole-crate checking.
  assert.deepEqual(format.command, ['cargo', 'fmt', '--all', '--check', '--manifest-path', 'Cargo.toml']);
  assert.equal(format.touchedFormat, undefined);
});
test('opposite staged and working edits cannot disappear or reuse prior evidence', t => {
  const fixture = repo(t);
  const original = fingerprint(fixture.cwd, fixture.base);
  fixture.put('src/owner.ts', 'throw new Error("bad staged code");\n');
  fixture.git('add', 'src/owner.ts');
  fixture.put('src/owner.ts', 'export const owner = 1;\n');
  assert.deepEqual(changedPaths(fixture.cwd, fixture.base), ['src/owner.ts']);
  assert.notEqual(fingerprint(fixture.cwd, fixture.base), original);
  const result = fixture.cli('gate', 'staging');
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /Staged content differs/);
});
test('amending a commit message invalidates receipts consumed by the docs gate', t => {
  const fixture = repo(t);
  const before = fingerprint(fixture.cwd, fixture.base);
  fixture.git('-c', 'commit.gpgsign=false', 'commit', '--amend', '-qm', 'Different documentation decision');
  assert.notEqual(fingerprint(fixture.cwd, fixture.base), before);
  const docs = planGates(['docs/page.md']).find(row => row.id === 'docs');
  assert.deepEqual(docs.command.slice(-2), ['--base', '$BASE']);
});
test('staged deletion with an untracked replacement cannot certify a different commit', t => {
  const fixture = repo(t);
  fixture.git('rm', 'src/owner.ts');
  fixture.put('src/owner.ts', 'export const owner = 1;\n');
  assert.deepEqual(changedPaths(fixture.cwd, fixture.base), ['src/owner.ts']);
  const result = fixture.cli('gate', 'staging');
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /Staged content differs/);
});
test('a rejected independent review cannot complete a green task', t => {
  const fixture = repo(t);
  const task = fixture.start();
  passingReceipt(fixture, task);
  fixture.put('.task.json', JSON.stringify({ review: { reviewer: 'adversarial', verdict: 'REQUEST_CHANGES', findings: ['State leaks across meshes'], summary: 'Rejected' } }));
  assert.equal(fixture.cli('update', '--spec', '.task.json').status, 0);
  assert.equal(fixture.cli('finish').status, 2);
  assert.match(completion(fixture.cwd).reason, /APPROVE/);
});
test('the run fingerprint does not change when the toolchain probe expires (#2581)', t => {
  const fixture = repo(t);
  const task = fixture.start();
  const tree = fingerprint(fixture.cwd, task.base);
  // The probe is bounded, so a toolchain too slow to answer under load records
  // the absence of information rather than a different toolchain.
  process.env.BUILDMESH_TOOLCHAIN_PROBE_TIMEOUT_MS = '1';
  t.after(() => { delete process.env.BUILDMESH_TOOLCHAIN_PROBE_TIMEOUT_MS; });
  const undetermined = runIdentity(fixture.cwd, task.base);
  assert.equal(JSON.parse(undetermined).tools.cargo, 'undetermined', 'a probe that did not answer records no toolchain');
  assert.equal(fingerprint(fixture.cwd, task.base), tree, 'the fingerprint does not move with the probe');
  // The identity still records what the run read, and an undetermined probe is
  // not reported as a difference between two runs. The recorded toolchain is
  // written here rather than read from the machine, so the case does not
  // depend on which toolchain this host has.
  delete process.env.BUILDMESH_TOOLCHAIN_PROBE_TIMEOUT_MS;
  const at = version => JSON.stringify({ ...JSON.parse(undetermined), tools: { ...JSON.parse(undetermined).tools, cargo: version } });
  const recorded = at('cargo 1.0.0 (probe 1970-01-01)');
  assert.deepEqual(identityMismatch(undetermined, recorded), [], 'an undetermined probe is not a difference between two runs');
  // A toolchain that really changed is still a difference between two runs.
  assert.deepEqual(identityMismatch(recorded, at('cargo 2.0.0 (probe 1970-01-01)')), ['tools.cargo: recorded cargo 1.0.0 (probe 1970-01-01), now cargo 2.0.0 (probe 1970-01-01)']);
  // A receipt written while the probe did not answer is not a receipt from
  // another run: the verdict still reads the tree it certified.
  passingReceipt(fixture, task);
  const receipt = JSON.parse(readFileSync(join(fixture.cwd, '.harness/receipt.json')));
  receipt.runIdentity = undetermined;
  fixture.put('.harness/receipt.json', JSON.stringify(receipt));
  assert.equal(completion(fixture.cwd).outcome, 'PASS', 'a receipt whose probe did not answer is still current');
});
test('batched review repairs can proceed before full verification but cannot finish', t => {
  const fixture = repo(t);
  const task = fixture.start();
  const update = spec => {
    fixture.put('.task.json', JSON.stringify(spec));
    const result = fixture.cli('update', '--spec', '.task.json');
    assert.equal(result.status, 0, result.stderr);
    return JSON.parse(result.stdout);
  };
  const rejected = update({ phase: 'review', review: { reviewer: 'independent fixture', verdict: 'REQUEST_CHANGES', findings: ['Owner state is stale', 'Owner update is missing'], summary: 'Complete initial findings batch' } });
  assert.equal(rejected.review.findings.length, 2);
  fixture.put('src/owner.ts', 'export const owner = 2;\n');
  update({ phase: 'implement', nextAction: 'Run focused owner regressions and request follow-up review' });
  const approved = update({ phase: 'review', review: { reviewer: 'independent fixture', verdict: 'APPROVE', reviewedTree: contentTree(fixture.cwd), findings: [], summary: 'Both findings resolved; approved the complete current change' } });
  assert.equal(approved.reviewTree, fingerprint(fixture.cwd, task.base));
  assert.equal(existsSync(join(fixture.cwd, '.harness/receipt.json')), false);
  const finished = fixture.cli('finish');
  assert.equal(finished.status, 2);
  assert.match(finished.stdout, /Verification is missing or stale/);
  const stopped = JSON.parse(fixture.hook({ hook_event_name: 'Stop' }).stdout);
  assert.equal(stopped.decision, 'block');
  assert.match(stopped.reason, /Verification is missing or stale/);
  assert.equal(JSON.parse(fixture.cli('status').stdout).task.phase, 'review');
});

// The gh2599 review rounds had nowhere to land: four rounds over one change,
// each re-reading the whole diff, and `review` still null after twelve
// verification attempts, so the task had no verdict for `finish` to check. The
// ledger is the durable record a follow-up reviewer picks up.
test('the review ledger records a round that a follow-up reviewer can pick up', t => {
  const fixture = repo(t);
  const task = fixture.start();
  fixture.put('src/owner.ts', 'export const owner = 2;\n');
  const recorded = fixture.cli('review', '--verdict', 'REQUEST_CHANGES', '--reviewer', 'independent fixture', '--summary', 'Two findings', '--finding', 'Owner state is stale', '--finding', 'Owner update is missing');
  assert.equal(recorded.status, 0, recorded.stderr);
  const round = JSON.parse(recorded.stdout).recorded;
  assert.equal(round.round, 1);
  assert.equal(round.verdict, 'REQUEST_CHANGES');
  assert.deepEqual(round.findings, ['Owner state is stale', 'Owner update is missing']);
  assert.deepEqual(round.scope, ['src/owner.ts']);
  assert.equal(round.tree, fingerprint(fixture.cwd, task.base));
  const recordedTask = JSON.parse(readFileSync(join(fixture.cwd, '.harness/active-task.json')));
  assert.equal(recordedTask.review.verdict, 'REQUEST_CHANGES');
  assert.equal(recordedTask.reviewTree, round.tree);
  const shown = JSON.parse(fixture.cli('review', '--show').stdout);
  assert.equal(shown.rounds, 1);
  assert.deepEqual(shown.outstanding, ['Owner state is stale', 'Owner update is missing']);
  // The round covered the whole change, and the tree has not moved since it.
  assert.deepEqual(shown.last.scope, ['src/owner.ts']);
  assert.deepEqual(shown.repairScope, []);
  assert.match(shown.commands.scopedCheck, /npm run harness -- check --base /);
});

test('the review ledger keeps findings outstanding until an approval clears them', t => {
  const fixture = repo(t);
  fixture.start();
  fixture.cli('review', '--verdict', 'REQUEST_CHANGES', '--reviewer', 'first round', '--summary', 'one', '--finding', 'Owner state is stale');
  fixture.cli('review', '--verdict', 'REQUEST_CHANGES', '--reviewer', 'second round', '--summary', 'two', '--finding', 'Owner update is missing');
  const pending = JSON.parse(fixture.cli('review', '--show').stdout);
  assert.deepEqual(pending.outstanding, ['Owner update is missing', 'Owner state is stale']);
  fixture.cli('review', '--verdict', 'APPROVE', '--reviewed-tree', contentTree(fixture.cwd), '--reviewer', 'third round', '--summary', 'Both repaired');
  const cleared = JSON.parse(fixture.cli('review', '--show').stdout);
  assert.deepEqual(cleared.outstanding, []);
  assert.equal(cleared.rounds, 3);
  assert.equal(cleared.last.verdict, 'APPROVE');
});

test('approval requires an explicit reviewed tree and rejects a delayed stale approval', t => {
  const fixture = repo(t);
  fixture.start();
  const before = readFileSync(join(fixture.cwd, '.harness/active-task.json'), 'utf8');
  const missing = fixture.cli('review', '--verdict', 'APPROVE', '--reviewer', 'reviewer', '--summary', 'Approved');
  assert.equal(missing.status, 2);
  assert.match(missing.stderr, /reviewed.tree.*required/i);
  assert.equal(readFileSync(join(fixture.cwd, '.harness/active-task.json'), 'utf8'), before);
  assert.equal(existsSync(join(fixture.cwd, '.harness/reviews.jsonl')), false);
  const reviewedTree = JSON.parse(fixture.cli('review', '--show').stdout).currentContentTree;
  fixture.put('src/owner.ts', 'export const owner = 2;\n');
  const stateBefore = readFileSync(join(fixture.cwd, '.harness/active-task.json'), 'utf8');
  const eventsBefore = readFileSync(join(fixture.cwd, '.harness/events.jsonl'), 'utf8');
  const stale = fixture.cli('review', '--verdict', 'APPROVE', '--reviewed-tree', reviewedTree, '--reviewer', 'reviewer', '--summary', 'Earlier review');
  assert.equal(stale.status, 2);
  assert.match(stale.stderr, /reviewed tree.*current/i);
  fixture.put('.task.json', JSON.stringify({ phase: 'review', evidence: ['New evidence'], review: { verdict: 'APPROVE', reviewer: 'reviewer', summary: 'Earlier review', reviewedTree } }));
  const update = fixture.cli('update', '--spec', '.task.json');
  assert.equal(update.status, 2);
  assert.match(update.stderr, /reviewed tree.*current/i);
  assert.equal(readFileSync(join(fixture.cwd, '.harness/active-task.json'), 'utf8'), stateBefore);
  assert.equal(readFileSync(join(fixture.cwd, '.harness/events.jsonl'), 'utf8'), eventsBefore);
  assert.equal(existsSync(join(fixture.cwd, '.harness/reviews.jsonl')), false);
});

test('legacy approval without an explicit reviewed tree cannot finish', t => {
  const fixture = repo(t);
  const task = fixture.start();
  passingReceipt(fixture, task);
  const state = JSON.parse(readFileSync(join(fixture.cwd, '.harness/active-task.json'), 'utf8'));
  delete state.review.reviewedTree;
  fixture.put('.harness/active-task.json', JSON.stringify(state));
  assert.equal(completion(fixture.cwd).outcome, 'BLOCKED');
  assert.match(completion(fixture.cwd).reason, /reviewed.tree/i);
});

test('the review ledger counts a blocked round\'s findings as outstanding', t => {
  const fixture = repo(t);
  fixture.start();
  fixture.cli('review', '--verdict', 'BLOCKED', '--reviewer', 'blocked round', '--summary', 'missing prerequisite', '--finding', 'The upstream schema is not available');
  const shown = JSON.parse(fixture.cli('review', '--show').stdout);
  assert.deepEqual(shown.outstanding, ['The upstream schema is not available']);
  assert.equal(shown.last.verdict, 'BLOCKED');
});

test('the review ledger reports only the paths whose content changed since the round', t => {
  const fixture = repo(t);
  fixture.start();
  fixture.put('src/owner.ts', 'export const owner = 2;\n');
  fixture.put('src/other.ts', 'export const other = 2;\n');
  fixture.cli('review', '--verdict', 'REQUEST_CHANGES', '--reviewer', 'first round', '--summary', 'one', '--finding', 'Owner state is stale');
  const reviewed = JSON.parse(fixture.cli('review', '--show').stdout);
  assert.deepEqual(reviewed.last.scope, ['src/other.ts', 'src/owner.ts']);
  assert.deepEqual(reviewed.repairScope, []);
  // Repairing one file narrows the scope to that file: the reviewer is told
  // what moved, not what the whole change was.
  fixture.put('src/owner.ts', 'export const owner = 3;\n');
  const repaired = JSON.parse(fixture.cli('review', '--show').stdout);
  assert.deepEqual(repaired.repairScope, ['src/owner.ts']);
  fixture.put('src/other.ts', 'export const other = 2;\n');
  assert.deepEqual(JSON.parse(fixture.cli('review', '--show').stdout).repairScope, ['src/owner.ts']);
});

test('the review ledger keeps one task\'s rounds out of the next task', t => {
  const fixture = repo(t);
  fixture.start();
  fixture.cli('review', '--verdict', 'REQUEST_CHANGES', '--reviewer', 'first task', '--summary', 'one', '--finding', 'Owner state is stale');
  const first = JSON.parse(fixture.cli('review', '--show').stdout);
  assert.equal(first.rounds, 1);
  assert.deepEqual(first.outstanding, ['Owner state is stale']);
  // A new task in the same worktree starts with an empty ledger: the previous
  // task's verdict and findings are not this task's evidence.
  fixture.put('.harness/active-task.json', JSON.stringify({ ...JSON.parse(readFileSync(join(fixture.cwd, '.harness/active-task.json'))), id: 'a-different-task' }));
  const second = JSON.parse(fixture.cli('review', '--show').stdout);
  assert.equal(second.rounds, 0);
  assert.equal(second.last, null);
  assert.deepEqual(second.outstanding, []);
});

test('the review ledger refuses an approval that carries findings and a verdict it does not know', t => {
  const fixture = repo(t);
  fixture.start();
  const withFindings = fixture.cli('review', '--verdict', 'APPROVE', '--reviewed-tree', contentTree(fixture.cwd), '--reviewer', 'reviewer', '--summary', 'summary', '--finding', 'cannot ship');
  assert.equal(withFindings.status, 2);
  assert.match(withFindings.stderr, /APPROVE cannot carry findings/);
  const unknown = fixture.cli('review', '--verdict', 'MAYBE', '--reviewer', 'reviewer', '--summary', 'summary');
  assert.equal(unknown.status, 2);
  assert.match(unknown.stderr, /--verdict must be one of/);
  const untasked = repo(t);
  const orphan = untasked.cli('review', '--verdict', 'APPROVE', '--reviewed-tree', contentTree(fixture.cwd), '--reviewer', 'reviewer', '--summary', 'summary');
  assert.equal(orphan.status, 2);
  assert.match(orphan.stderr, /no active task/);
});

test('a review round can read its findings from a file', t => {
  const fixture = repo(t);
  fixture.start();
  fixture.put('findings.txt', 'Owner state is stale\nOwner update is missing\n');
  const result = fixture.cli('review', '--verdict', 'REQUEST_CHANGES', '--reviewer', 'reviewer', '--summary', 'from a file', '--findings-file', 'findings.txt');
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(JSON.parse(result.stdout).recorded.findings, ['Owner state is stale', 'Owner update is missing']);
});

// A verdict that reaches the task by any route belongs in the ledger. The
// `update --spec` path existed before the ledger and still writes the task's
// review field, so leaving it as a second writer is how a task ends up with a
// recorded APPROVE and an empty ledger: a follow-up reviewer then reads
// "no previous review" and repeats the whole change (issue #2630).
test('a verdict recorded through update --spec appends a round to the ledger', t => {
  const fixture = repo(t);
  fixture.start();
  fixture.put('.task.json', JSON.stringify({ review: { reviewer: 'independent fixture', verdict: 'REQUEST_CHANGES', findings: ['Owner state is stale'], summary: 'Repair required' } }));
  const updated = fixture.cli('update', '--spec', '.task.json');
  assert.equal(updated.status, 0, updated.stderr);
  const shown = JSON.parse(fixture.cli('review', '--show').stdout);
  assert.equal(shown.rounds, 1, 'the round is in the ledger, not only in the task');
  assert.equal(shown.last.verdict, 'REQUEST_CHANGES');
  assert.equal(shown.last.reviewer, 'independent fixture');
  assert.deepEqual(shown.outstanding, ['Owner state is stale']);
});

// `update` applies a spec or leaves the task untouched. A verdict the ledger
// refuses must not advance the task first and fail afterwards: the task state
// and the event log would then disagree about what happened, which is the
// same "a record and the state diverge" shape this ledger exists to remove.
test('an update with an invalid review leaves the task and the events untouched', t => {
  const fixture = repo(t);
  fixture.start();
  const before = JSON.parse(readFileSync(join(fixture.cwd, '.harness/active-task.json')));
  const eventsBefore = readFileSync(join(fixture.cwd, '.harness/events.jsonl'), 'utf8');
  // The ways a review payload can be malformed, including one that is
  // present but null: the rule owns the payload, so each of these is refused
  // with the rule's message and leaves the task as it was.
  const malformed = [
    { review: { reviewer: 'independent fixture', verdict: 'APPROVE', summary: 'Approved' }, message: /review\.reviewedTree is required/ },
    { review: { reviewer: 'independent fixture', verdict: 'APPROVE', reviewedTree: 'bad', summary: 'Approved' }, message: /review\.reviewedTree must be/ },
    { review: { reviewer: 'independent fixture', verdict: 'APPROVE', reviewedTree: contentTree(fixture.cwd), findings: ['an approval cannot carry these'], summary: 'Approved' }, message: /APPROVE cannot carry findings/ },
    { review: { reviewer: 'independent fixture', verdict: 'MAYBE', findings: [], summary: 'Unknown verdict' }, message: /review\.verdict must be one of/ },
    { review: { reviewer: '  ', verdict: 'APPROVE', reviewedTree: contentTree(fixture.cwd), findings: [], summary: 'Approved' }, message: /review\.reviewer is required/ },
    { review: { reviewer: 'independent fixture', verdict: 'APPROVE', reviewedTree: contentTree(fixture.cwd), findings: [], summary: '  ' }, message: /review\.summary is required/ },
    { review: { reviewer: 'independent fixture', verdict: 'APPROVE', reviewedTree: contentTree(fixture.cwd), findings: [42], summary: 'Approved' }, message: /review\.findings must be an array of strings/ },
    { review: null, message: /review\.verdict must be one of/ },
  ];
  for (const { review, message } of malformed) {
    fixture.put('.task.json', JSON.stringify({
      phase: 'verify',
      nextAction: 'progress that should not be applied',
      evidence: ['observed the owner state'],
      review,
    }));
    const refused = fixture.cli('update', '--spec', '.task.json');
    assert.equal(refused.status, 2, JSON.stringify(review));
    assert.match(refused.stderr, message, JSON.stringify(review));
    assert.doesNotMatch(refused.stderr, /Cannot read properties of/, `a malformed payload must not reach a property access: ${JSON.stringify(review)}`);
    const after = JSON.parse(readFileSync(join(fixture.cwd, '.harness/active-task.json')));
    assert.equal(after.phase, before.phase, 'the phase must not advance');
    assert.equal(after.nextAction, before.nextAction, 'the next action must not be replaced');
    assert.deepEqual(after.evidence, before.evidence, 'the acceptance evidence must not be recorded');
    assert.equal(after.evidenceTree, before.evidenceTree, 'the evidence tree must not be set');
    assert.equal(after.review, before.review, 'no verdict may be recorded');
    assert.equal(readFileSync(join(fixture.cwd, '.harness/events.jsonl'), 'utf8'), eventsBefore, 'no event may be written');
    assert.equal(existsSync(join(fixture.cwd, '.harness/reviews.jsonl')), false, 'no round may be appended');
  }
});

// A read that reports success while the write it was combined with is
// discarded loses the round without an error, and the loss surfaces much later
// as an unexplained `finish` block.
test('review --show refuses to be combined with a verdict', t => {
  const fixture = repo(t);
  fixture.start();
  const combined = fixture.cli('review', '--show', '--verdict', 'APPROVE', '--reviewed-tree', contentTree(fixture.cwd), '--reviewer', 'reviewer', '--summary', 'approved');
  assert.notEqual(combined.status, 0, 'the combination is rejected, not silently read');
  assert.match(combined.stderr, /--show only reads the ledger/);
  assert.match(combined.stderr, /--verdict/);
  const shown = JSON.parse(fixture.cli('review', '--show').stdout);
  assert.equal(shown.rounds, 0);
  assert.equal(shown.last, null);
  assert.equal(JSON.parse(readFileSync(join(fixture.cwd, '.harness/active-task.json'))).review ?? null, null);
});

// The reviewer and the implementer are separate processes, and the repo
// deliberately gives them different environments: `scripts/review-checkout.mjs`
// sets its own CARGO_TARGET_DIR, and a task-local CARGO_TARGET_DIR is the
// documented way to verify concurrent worktrees. An approval bound to the
// environment-bound fingerprint could therefore not match a receipt
// produced elsewhere: the task recorded an APPROVE and `finish` reported the
// APPROVE missing. The approval is bound to the code it read.
test('an approval recorded in another environment still covers the verified tree', t => {
  const fixture = repo(t);
  const task = fixture.start();
  fixture.put('src/owner.ts', 'export const owner = 2;\n');
  const gatePlan = taskPlan(fixture, task);
  const tree = fingerprint(fixture.cwd, task.base);
  fixture.put('.harness/receipt.json', JSON.stringify({ root: fixture.cwd, taskId: task.id, base: task.base, tree, contentTree: contentTree(fixture.cwd), full: false, gatePlan, gates: gatePlan.map(gate => ({ id: gate.id, outcome: 'PASS' })), outcome: 'PASS', runIdentity: runIdentity(fixture.cwd, task.base) }));
  fixture.put('.harness/active-task.json', JSON.stringify({ ...task, evidence: ['Observed the owner state'], evidenceTree: tree }));
  // The reviewer runs somewhere else: a different target directory is enough
  // to move the environment-bound tree hash.
  const recorded = fixture.run(['review', '--verdict', 'APPROVE', '--reviewed-tree', contentTree(fixture.cwd), '--reviewer', 'independent reviewer', '--summary', 'Approved the current change'], { CARGO_TARGET_DIR: join(fixture.cwd, 'other-target') });
  assert.equal(recorded.status, 0, recorded.stderr);
  const state = JSON.parse(readFileSync(join(fixture.cwd, '.harness/active-task.json')));
  assert.notEqual(state.reviewTree, tree, 'the two environments produce different tree hashes');
  assert.equal(state.reviewContentTree, contentTree(fixture.cwd), 'the same code, bound by content');
  assert.equal(completion(fixture.cwd).outcome, 'PASS');
  // The difference is reported rather than hidden: "the approval is missing"
  // and "the approval was recorded elsewhere" are different repairs.
  const status = JSON.parse(fixture.cli('status').stdout);
  assert.equal(status.review.verdict, 'APPROVE');
  assert.equal(status.review.coversReceipt, true);
  assert.ok(status.review.environment.some(entry => /CARGO_TARGET_DIR/.test(entry)), JSON.stringify(status.review.environment));
});

// The approval covers the code. An edit after the approval is a different
// tree, and the reason says which precondition is missing.
test('an approval does not cover code that changed after it was recorded', t => {
  const fixture = repo(t);
  const task = fixture.start();
  fixture.put('src/owner.ts', 'export const owner = 2;\n');
  const gatePlan = taskPlan(fixture, task);
  const tree = fingerprint(fixture.cwd, task.base);
  fixture.put('.harness/receipt.json', JSON.stringify({ root: fixture.cwd, taskId: task.id, base: task.base, tree, contentTree: contentTree(fixture.cwd), full: false, gatePlan, gates: gatePlan.map(gate => ({ id: gate.id, outcome: 'PASS' })), outcome: 'PASS', runIdentity: runIdentity(fixture.cwd, task.base) }));
  fixture.put('.harness/active-task.json', JSON.stringify({ ...task, evidence: ['Observed the owner state'], evidenceTree: tree }));
  assert.equal(fixture.cli('review', '--verdict', 'APPROVE', '--reviewed-tree', contentTree(fixture.cwd), '--reviewer', 'independent fixture', '--summary', 'Approved the current change').status, 0);
  assert.equal(completion(fixture.cwd).outcome, 'PASS');
  fixture.put('src/owner.ts', 'export const owner = 3;\n');
  const gatePlanAfter = taskPlan(fixture, task);
  const treeAfter = fingerprint(fixture.cwd, task.base);
  fixture.put('.harness/receipt.json', JSON.stringify({ root: fixture.cwd, taskId: task.id, base: task.base, tree: treeAfter, contentTree: contentTree(fixture.cwd), full: false, gatePlan: gatePlanAfter, gates: gatePlanAfter.map(gate => ({ id: gate.id, outcome: 'PASS' })), outcome: 'PASS', runIdentity: runIdentity(fixture.cwd, task.base) }));
  fixture.put('.harness/active-task.json', JSON.stringify({ ...JSON.parse(readFileSync(join(fixture.cwd, '.harness/active-task.json'))), evidenceTree: treeAfter }));
  assert.equal(completion(fixture.cwd).outcome, 'BLOCKED');
  assert.match(completion(fixture.cwd).reason, /does not cover the verified code/);
});

test('a recorded verdict keeps the completion guards intact', t => {
  const fixture = repo(t);
  const task = fixture.start();
  passingReceipt(fixture, task);
  const rejected = fixture.cli('review', '--verdict', 'REQUEST_CHANGES', '--reviewer', 'independent fixture', '--summary', 'still stale', '--finding', 'Owner state is stale');
  assert.equal(rejected.status, 0, rejected.stderr);
  assert.equal(fixture.cli('finish').status, 2);
  assert.match(completion(fixture.cwd).reason, /APPROVE/);
  assert.equal(fixture.cli('review', '--verdict', 'APPROVE', '--reviewed-tree', contentTree(fixture.cwd), '--reviewer', 'independent fixture', '--summary', 'Repaired and approved').status, 0);
  assert.equal(completion(fixture.cwd).outcome, 'PASS');
});

test('a recorded approval is bound to the tree it was recorded for', t => {
  const fixture = repo(t);
  const task = fixture.start();
  // A receipt for the current tree with acceptance evidence but no review, so
  // the only thing that can make the task completable is the recorded verdict.
  const recordReceipt = () => {
    const current = fingerprint(fixture.cwd, task.base);
    const plan = taskPlan(fixture, task);
    fixture.put('.harness/receipt.json', JSON.stringify({ root: fixture.cwd, taskId: task.id, base: task.base, tree: current, contentTree: contentTree(fixture.cwd), full: false, gatePlan: plan, gates: plan.map(gate => ({ id: gate.id, outcome: 'PASS' })), outcome: 'PASS' }));
    // Keep whatever the command recorded; only the evidence and the receipt
    // are refreshed for the new tree.
    const state = JSON.parse(readFileSync(join(fixture.cwd, '.harness/active-task.json')));
    fixture.put('.harness/active-task.json', JSON.stringify({ ...state, evidence: ['Observed the owner state'], evidenceTree: current }));
  };
  recordReceipt();
  assert.equal(completion(fixture.cwd).outcome, 'BLOCKED');
  assert.match(completion(fixture.cwd).reason, /independent APPROVE/);
  assert.equal(fixture.cli('review', '--verdict', 'APPROVE', '--reviewed-tree', contentTree(fixture.cwd), '--reviewer', 'independent fixture', '--summary', 'Approved the current change').status, 0);
  // The command binds the approval to the tree it was recorded for, so the
  // task completes; without that binding the approval would not count.
  assert.equal(completion(fixture.cwd).outcome, 'PASS');
  // A later edit is a different tree. With a fresh receipt and fresh
  // acceptance evidence for it, the old approval is what still fails.
  fixture.put('src/owner.ts', 'export const owner = 3;\n');
  recordReceipt();
  assert.equal(completion(fixture.cwd).outcome, 'BLOCKED');
  assert.match(completion(fixture.cwd).reason, /independent APPROVE/);
});

test('review repairs require final-tree verification, acceptance and renewed independent approval', t => {
  const fixture = repo(t);
  const task = fixture.start();
  passingReceipt(fixture, task);
  const update = spec => {
    fixture.put('.task.json', JSON.stringify(spec));
    const result = fixture.cli('update', '--spec', '.task.json');
    assert.equal(result.status, 0, result.stderr);
  };
  // Simulate all planned gates passing; leave acceptance and reviewer state intact.
  const recordVerification = () => {
    const gatePlan = taskPlan(fixture, task);
    fixture.put('.harness/receipt.json', JSON.stringify({ root: fixture.cwd, taskId: task.id, base: task.base, tree: fingerprint(fixture.cwd, task.base), contentTree: contentTree(fixture.cwd), full: false, gatePlan, gates: gatePlan.map(gate => ({ id: gate.id, outcome: 'PASS' })), outcome: 'PASS' }));
  };
  update({ review: { reviewer: 'independent fixture', verdict: 'REQUEST_CHANGES', findings: ['Update the owner state'], summary: 'Repair required' } });
  fixture.put('src/owner.ts', 'export const owner = 2;\n');
  update({ review: { reviewer: 'independent fixture', verdict: 'APPROVE', reviewedTree: contentTree(fixture.cwd), findings: [], summary: 'Repair inspected; approved the complete current change' } });
  assert.equal(fixture.cli('finish').status, 2);
  assert.match(completion(fixture.cwd).reason, /Verification is missing or stale/);

  recordVerification();
  assert.equal(fixture.cli('finish').status, 2, 'the original acceptance evidence remains stale');
  assert.match(completion(fixture.cwd).reason, /one evidence entry per acceptance criterion/);
  update({ evidence: ['Observed owner state after the repair'] });
  assert.equal(completion(fixture.cwd).outcome, 'PASS');

  fixture.put('src/owner.ts', 'export const owner = 3;\n');
  recordVerification();
  update({ evidence: ['Observed owner state after the subsequent change'] });
  assert.equal(fixture.cli('finish').status, 2, 'fresh checks and acceptance cannot carry approval across an unreviewed edit');
  assert.match(completion(fixture.cwd).reason, /independent APPROVE/);
  update({ review: { reviewer: 'independent fixture', verdict: 'APPROVE', reviewedTree: contentTree(fixture.cwd), findings: [], summary: 'Subsequent edit inspected; approved the complete final change' } });
  // The completion reason names the way out, so a failure here says which
  // precondition the tree still misses rather than only the exit status.
  assert.equal(fixture.cli('finish').status, 0, completion(fixture.cwd).reason);
  assert.equal(JSON.parse(fixture.cli('status').stdout).task.phase, 'complete');
});

test('package scope narrows harness commands but never dependencies or product scripts', t => {
  const fixture = repo(t);
  const initial = { scripts: { build: 'tsc', 'test:agent': 'node --test original.test.mjs' }, dependencies: { react: '19' } };
  fixture.put('package.json', JSON.stringify(initial));
  const base = fixture.commit();
  fixture.put('package.json', JSON.stringify({ ...initial, scripts: { ...initial.scripts, verify: 'node scripts/harness.mjs verify' } }));
  assert.deepEqual(scopePaths(fixture.cwd, base, ['package.json']), []);
  fixture.put('package.json', JSON.stringify({ ...initial, dependencies: { react: '20' } }));
  assert.deepEqual(scopePaths(fixture.cwd, base, ['package.json']), ['package.json']);
  fixture.put('package.json', JSON.stringify({ ...initial, scripts: { ...initial.scripts, build: 'echo skipped' } }));
  assert.deepEqual(scopePaths(fixture.cwd, base, ['package.json']), ['package.json']);
});
test('task start cannot replace an unfinished task or update its immutable base', t => {
  const fixture = repo(t);
  fixture.start();
  assert.equal(fixture.cli('start', '--spec', '.task.json').status, 2);
  fixture.put('.task.json', JSON.stringify({ base: 'HEAD' }));
  assert.equal(fixture.cli('update', '--spec', '.task.json').status, 2);
  assert.equal(fixture.cli('finish').status, 2);
  assert.match(fixture.cli('status').stdout, /Preserve owner state/);
});
test('progress transitions persist phase timing and continuity', t => {
  const fixture = repo(t);
  const task = fixture.start();
  fixture.put('.harness/active-task.json', JSON.stringify({ ...task, phaseStartedAt: '2020-01-01T00:00:00Z' }));
  fixture.put('.task.json', JSON.stringify({ phase: 'implement', nextAction: 'Exercise the owning transition' }));
  const result = fixture.cli('update', '--spec', '.task.json');
  assert.equal(result.status, 0, result.stderr);
  const updated = JSON.parse(result.stdout);
  assert.equal(updated.phase, 'implement');
  assert.ok(updated.phaseDurationsMs.understand > 0);
  assert.equal(updated.nextAction, 'Exercise the owning transition');
});
test('receipts reject missing acceptance, source edits and partial gates', t => {
  const fixture = repo(t);
  const task = fixture.start();
  passingReceipt(fixture, task);
  assert.equal(completion(fixture.cwd).outcome, 'PASS');
  const receipt = JSON.parse(readFileSync(join(fixture.cwd, '.harness/receipt.json')));
  receipt.gates.pop();
  fixture.put('.harness/receipt.json', JSON.stringify(receipt));
  assert.match(completion(fixture.cwd).reason, /every required gate/);
  passingReceipt(fixture, task);
  fixture.put('src/owner.ts', 'export const owner = 3;\n');
  assert.match(completion(fixture.cwd).reason, /stale/);
  fixture.put('src/owner.ts', 'export const owner = 1;\n');
  fixture.put('.harness/active-task.json', JSON.stringify(task));
  assert.match(completion(fixture.cwd).reason, /acceptance criterion/);
});
test('fingerprint ignores local logs but sees tests, lockfile, deletions and untracked data', t => {
  const fixture = repo(t);
  const original = fingerprint(fixture.cwd, fixture.base);
  fixture.put('.harness/logs/temp.log', 'runtime only');
  assert.equal(fingerprint(fixture.cwd, fixture.base), original);
  fixture.put('package-lock.json', '{}');
  assert.notEqual(fingerprint(fixture.cwd, fixture.base), original);
  assert.notEqual(fingerprint(fixture.cwd, 'different-base'), original);
});
test('a short --base passes binding-drift, and a gate that rewrites the bindings still fails it (#2350)', async t => {
  const fixture = repo(t);
  // The gate is the real CLI in the fixture, so the harness it spawns must be there.
  installHarness(fixture);
  fixture.put('src/types/generated/Example.ts', 'export type Example = { id: number };\n');
  const base = fixture.commit();
  const short = base.slice(0, 8);
  // One commit, two identities: the assertion below is why the run and the
  // gate it spawns have to agree on which spelling of the base they hash.
  assert.notEqual(fingerprint(fixture.cwd, short, 'src/types/generated/'), fingerprint(fixture.cwd, base, 'src/types/generated/'));
  const drift = planGates(['src/types/generated/Example.ts']).find(gate => gate.id === 'binding-drift');
  // Only a verify run publishes what this gate reads; the assertion below keeps
  // the scoped check from planning a gate whose identity it would not publish.
  assert.ok(!planChecks(['src/types/generated/Example.ts']).checks.some(gate => gate.id === 'binding-drift'));
  const clean = await verify(fixture.cwd, { base: short, plan: () => [drift], selfReview: false });
  assert.equal(clean.outcome, 'PASS', `${clean.reason ?? ''} ${JSON.stringify(clean.gates)}`);
  // ...and the gate keeps its teeth: a gate that regenerates the bindings is drift.
  fixture.put('regenerate.mjs', 'import { writeFileSync } from \'node:fs\';\nwriteFileSync(\'src/types/generated/Example.ts\', \'export type Example = { id: string };\\n\');\n');
  const regenerated = await verify(fixture.cwd, { base: short, plan: () => [{ id: 'regenerate', command: ['node', 'regenerate.mjs'], minutes: FIXTURE_GATE_MINUTES }, drift], selfReview: false });
  assert.equal(regenerated.gates.find(gate => gate.id === 'regenerate').outcome, 'PASS', JSON.stringify(regenerated.gates));
  const driftRow = regenerated.gates.find(gate => gate.id === 'binding-drift');
  assert.equal(driftRow.outcome, 'FAIL', JSON.stringify(regenerated.gates));
  assert.match(readFileSync(driftRow.log, 'utf8'), /Generated bindings changed during verification/);
});
test('verify exports Rust bindings to a private folder, so a clean run rewrites nothing under src/', async t => {
  const fixture = repo(t);
  installHarness(fixture);
  const treeFile = join(fixture.cwd, 'src/types/generated/Example.ts');
  fixture.put('src/types/generated/Example.ts', 'export type Example = { id: number };\n');
  fixture.put('export.mjs', [
    "import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';",
    "import { join } from 'node:path';",
    "const dir = process.env.TS_RS_EXPORT_DIR ?? 'src/types/generated';",
    "const content = existsSync('export.txt') ? readFileSync('export.txt', 'utf8') : 'export type Example = { id: number };\\n';",
    "if (content !== 'none') { mkdirSync(dir, { recursive: true }); writeFileSync(join(dir, 'Example.ts'), content); }",
    "console.log('test result: ok. 1 passed; 0 failed');",
  ].join('\n'));
  const base = fixture.commit();
  const rustTests = { id: 'rust-tests', tests: 'rust', lane: 'rust', ignores: ['^docs/'], minutes: FIXTURE_GATE_MINUTES, command: ['node', 'export.mjs'] };
  const drift = planGates(['src/types/generated/Example.ts']).find(gate => gate.id === 'binding-drift');
  const run = () => verify(fixture.cwd, { base, plan: () => [rustTests, drift], selfReview: false });
  const exportedFolders = () => existsSync(join(fixture.cwd, '.harness/bindings')) ? readdirSync(join(fixture.cwd, '.harness/bindings')) : [];

  const logs = receipt => receipt.gates.filter(row => row.outcome !== 'PASS' && row.log).map(row => readFileSync(row.log, 'utf8')).join('\n');
  const before = statSync(treeFile).mtimeMs;
  const clean = await run();
  assert.equal(clean.outcome, 'PASS', logs(clean));
  assert.equal(statSync(treeFile).mtimeMs, before, 'a run without drift must not rewrite the tree file other lanes read');
  assert.ok(exportedFolders().some(name => existsSync(join(fixture.cwd, '.harness/bindings', name, 'Example.ts'))), exportedFolders().join(','));

  rmSync(join(fixture.cwd, '.harness/bindings'), { recursive: true, force: true });
  const rerun = await run();
  assert.equal(rerun.outcome, 'PASS', logs(rerun));
  assert.notEqual(rerun.gates.find(row => row.id === 'rust-tests').cached, true);
  assert.notEqual(rerun.gates.find(row => row.id === 'binding-drift').cached, true, 'a fresh export must be compared, not covered by an earlier binding-drift PASS');

  fixture.put('export.txt', 'none');
  const empty = await run();
  const emptyRow = empty.gates.find(row => row.id === 'binding-drift');
  assert.equal(emptyRow.outcome, 'FAIL', JSON.stringify(empty.gates));
  assert.match(readFileSync(emptyRow.log, 'utf8'), /exported no bindings/);

  fixture.put('export.txt', 'export type Example = { id: string };\n');
  const drifted = await run();
  const driftRow = drifted.gates.find(row => row.id === 'binding-drift');
  assert.equal(driftRow.outcome, 'FAIL', JSON.stringify(drifted.gates));
  assert.match(readFileSync(driftRow.log, 'utf8'), /src\/types\/generated\/Example\.ts/);
  assert.equal(readFileSync(treeFile, 'utf8'), 'export type Example = { id: string };\n', 'drift leaves the regenerated file in the tree to commit');
});
test('only binding-drift reads the export folder, and a verify run inside another ignores the outer one', async t => {
  const fixture = repo(t);
  installHarness(fixture);
  fixture.put('src/types/generated/Example.ts', 'export type Example = { id: number };\n');
  fixture.put('export.mjs', [
    "import { mkdirSync, writeFileSync } from 'node:fs';",
    "import { join } from 'node:path';",
    "const dir = process.env.TS_RS_EXPORT_DIR ?? 'src/types/generated';",
    "mkdirSync(dir, { recursive: true }); writeFileSync(join(dir, 'Example.ts'), 'export type Example = { id: number };\\n');",
    "console.log('test result: ok. 1 passed; 0 failed');",
  ].join('\n'));
  fixture.put('probe.mjs', "import { writeFileSync } from 'node:fs';\nwriteFileSync('.harness/probe.txt', process.env.BUILDMESH_BINDINGS_EXPORT_DIR ?? '');\n");
  const base = fixture.commit();
  const outer = mkdtempSync(join(tmpdir(), 'buildmesh-outer-export-'));
  const inherited = process.env.BUILDMESH_BINDINGS_EXPORT_DIR;
  process.env.BUILDMESH_BINDINGS_EXPORT_DIR = outer;
  t.after(() => {
    if (inherited === undefined) delete process.env.BUILDMESH_BINDINGS_EXPORT_DIR;
    else process.env.BUILDMESH_BINDINGS_EXPORT_DIR = inherited;
    rmSync(outer, { recursive: true, force: true });
  });
  const drift = planGates(['src/types/generated/Example.ts']).find(gate => gate.id === 'binding-drift');
  const probe = { id: 'probe', command: ['node', 'probe.mjs'], minutes: FIXTURE_GATE_MINUTES };
  const rustTests = { id: 'rust-tests', tests: 'rust', lane: 'rust', ignores: ['^docs/'], minutes: FIXTURE_GATE_MINUTES, command: ['node', 'export.mjs'] };
  const logs = receipt => receipt.gates.filter(row => row.outcome !== 'PASS' && row.log).map(row => readFileSync(row.log, 'utf8')).join('\n');

  const alone = await verify(fixture.cwd, { base, plan: () => [probe, drift], selfReview: false });
  assert.equal(alone.outcome, 'PASS', `${alone.reason ?? ''} ${logs(alone)}`);
  assert.equal(readFileSync(join(fixture.cwd, '.harness/probe.txt'), 'utf8'), '');

  const exported = await verify(fixture.cwd, { base, plan: () => [rustTests, probe, drift], selfReview: false });
  assert.equal(exported.outcome, 'PASS', `${exported.reason ?? ''} ${JSON.stringify(exported.gates)} ${logs(exported)}`);
  assert.equal(readFileSync(join(fixture.cwd, '.harness/probe.txt'), 'utf8'), '');
  assert.notEqual(exported.gates.find(row => row.id === 'binding-drift').cached, true, 'binding-drift must compare the export rust-tests just wrote');
});
test('two real worktrees have isolated task state and cannot reuse receipts', t => {
  const fixture = repo(t);
  const task = fixture.start();
  passingReceipt(fixture, task);
  const other = join(fixture.cwd, '..', `${task.id}-worktree`);
  fixture.git('worktree', 'add', '--detach', other, fixture.base);
  t.after(() => rmSync(other, { recursive: true, force: true }));
  assert.equal(completion(other).outcome, 'BLOCKED');
  mkdirSync(join(other, '.harness'));
  writeFileSync(join(other, '.harness/active-task.json'), JSON.stringify(task));
  assert.throws(() => completion(other), /different worktree/);
});
test('checkpoint references belong to the goal and restore use is verified', t => {
  const fixture = repo(t);
  const task = fixture.start();
  const result = fixture.cli('checkpoint');
  assert.equal(result.status, 0, result.stderr);
  const checkpoint = JSON.parse(result.stdout);
  assert.ok(checkpoint.ref.includes(task.id));
  assert.equal(fixture.git('rev-parse', checkpoint.ref).trim(), fixture.base);
  fixture.put('src/owner.ts', 'export const owner = 4;\n');
  fixture.commit();
  assert.equal(fixture.cli('record-rollback', '--ref', checkpoint.ref).status, 2);
  // Recovery is an operator action in this disposable fixture, never implicit.
  fixture.git('reset', '--hard', checkpoint.ref);
  assert.equal(fixture.cli('record-rollback', '--ref', checkpoint.ref).status, 0);
  assert.equal(readFileSync(join(fixture.cwd, 'src/owner.ts'), 'utf8'), 'export const owner = 1;\n');
  assert.match(readFileSync(join(fixture.cwd, '.harness/events.jsonl'), 'utf8'), /"type":"rollback"/);
});
test('repair-loop verification requires deliberate opt-in before changing state or starting gates', async t => {
  for (const progress of [
    { phase: 'implement' },
    { phase: 'review', review: { reviewer: 'independent fixture', verdict: 'REQUEST_CHANGES', findings: ['Repair owner state'], summary: 'Needs repair' } },
    { phase: 'implement', review: { reviewer: 'independent fixture', verdict: 'APPROVE', findings: [], summary: 'Earlier approval' } },
  ]) {
    const fixture = repo(t);
    fixture.start();
    if (progress.review?.verdict === 'APPROVE') progress.review.reviewedTree = contentTree(fixture.cwd);
    fixture.put('.task.json', JSON.stringify(progress));
    assert.equal(fixture.cli('update', '--spec', '.task.json').status, 0);
    const taskPath = join(fixture.cwd, '.harness/active-task.json');
    const before = readFileSync(taskPath, 'utf8');
    const denied = fixture.cli('verify');
    assert.equal(denied.status, 2, denied.stdout + denied.stderr);
    assert.match(denied.stderr, /repair-loop/i);
    assert.ok(denied.stderr.includes(`npm run harness -- check --base ${fixture.base}`));
    assert.match(denied.stderr, /--repair/);
    assert.equal(readFileSync(taskPath, 'utf8'), before);
    assert.equal(existsSync(join(fixture.cwd, '.harness/receipt.json')), false);
    assert.equal(existsSync(join(fixture.cwd, '.harness/gate-cache.json')), false);
    assert.equal(existsSync(join(fixture.cwd, '.harness/lock')), false);
  }
});

test('repair opt-in is recorded for each deliberate run and remains required until approval', async t => {
  const fixture = repo(t);
  fixture.start();
  fixture.put('.task.json', JSON.stringify({ phase: 'implement', review: { reviewer: 'independent fixture', verdict: 'REQUEST_CHANGES', findings: ['Repair owner state'], summary: 'Needs repair' } }));
  fixture.cli('update', '--spec', '.task.json');
  const plan = () => [{ id: 'fixture', command: ['node', '-e', ''], minutes: FIXTURE_GATE_MINUTES }];
  const receipt = await verify(fixture.cwd, { plan, repair: true });
  assert.equal(receipt.outcome, 'PASS');
  assert.deepEqual(receipt.repair, { optedIn: true, phase: 'implement', verdict: 'REQUEST_CHANGES' });
  const events = readFileSync(join(fixture.cwd, '.harness/events.jsonl'), 'utf8').trim().split('\n').map(JSON.parse);
  assert.deepEqual(events.find(row => row.type === 'verification').repair, receipt.repair);
  const previous = readFileSync(join(fixture.cwd, '.harness/receipt.json'), 'utf8');
  await assert.rejects(verify(fixture.cwd, { plan }), /repair-loop/i);
  assert.equal(readFileSync(join(fixture.cwd, '.harness/receipt.json'), 'utf8'), previous);
  const invalid = fixture.cli('check', '--repair');
  assert.equal(invalid.status, 2);
  assert.match(invalid.stderr, /--repair applies only to npm run verify/);
  // Exercise the real CLI parser too; its fixture gate may fail, but it must
  // reach verification and persist the deliberate run.
  const deliberate = fixture.cli('verify', '--repair');
  assert.doesNotMatch(deliberate.stderr, /harness start --spec|requires --repair/);
  const stored = JSON.parse(readFileSync(join(fixture.cwd, '.harness/receipt.json')));
  assert.deepEqual(stored.repair, { optedIn: true, phase: 'verify', verdict: 'REQUEST_CHANGES' });
  assert.equal(JSON.parse(readFileSync(join(fixture.cwd, '.harness/active-task.json'))).verificationAttempts, 2);
  fixture.cli('review', '--verdict', 'APPROVE', '--reviewed-tree', contentTree(fixture.cwd), '--reviewer', 'independent fixture', '--summary', 'Repairs resolved');
  assert.equal((await verify(fixture.cwd, { plan })).outcome, 'PASS');
});

test('gate timeout reports elapsed time and deadline before the other lane finishes', async t => {
  const fixture = repo(t);
  const printed = [];
  const originalLog = console.log;
  const release = join(fixture.cwd, '.harness/release');
  // The other lane can finish only after the timeout has been reported and
  // persisted. Its longer deadline is a failsafe, not the expected runtime.
  const plan = () => [
    { id: 'short-budget', lane: 'frontend', minutes: 0.01, command: ['node', '-e', 'setInterval(() => {}, 1000)'] },
    { id: 'other-lane', lane: 'rust', minutes: 0.5, command: ['node', '-e', "const fs=require('node:fs');const timer=setInterval(()=>{if(fs.existsSync('.harness/release')){clearInterval(timer);}},10);"] },
    { id: 'must-not-start', lane: 'frontend', minutes: 1, command: ['node', '-e', 'throw new Error("unexpected gate")'] },
  ];
  let receipt;
  try {
    console.log = (...args) => {
      const line = args.join(' ');
      printed.push(line);
      if (line.startsWith('TIMEOUT short-budget')) {
        const stored = JSON.parse(readFileSync(join(fixture.cwd, '.harness/receipt.json')));
        assert.equal(stored.gates.find(row => row.id === 'short-budget').outcome, 'TIMEOUT');
        assert.equal(stored.gates.some(row => row.id === 'other-lane'), false);
        writeFileSync(release, 'reported');
      }
    };
    receipt = await verify(fixture.cwd, { base: fixture.base, plan });
  } finally { console.log = originalLog; }
  const timedOut = receipt.gates.find(row => row.id === 'short-budget');
  assert.equal(receipt.outcome, 'TIMEOUT');
  assert.equal(timedOut.deadlineMs, 600);
  assert.ok(timedOut.elapsedMs >= timedOut.deadlineMs);
  assert.match(printed.join('\n'), /TIMEOUT short-budget: .*elapsed .*deadline .*600ms/);
  assert.equal(receipt.gates.find(row => row.id === 'other-lane').outcome, 'PASS');
  assert.equal(receipt.gates.some(row => row.id === 'must-not-start'), false);
  const summary = await waitForVerify(fixture.cwd, { graceMs: 0 });
  assert.match(summary.lines.join('\n'), /TIMEOUT short-budget: .*elapsed .*deadline/);
});

test('real gate execution separates assertion failure, unavailable tool and timeout', async t => {
  const fixture = repo(t);
  const gate = (id, command, minutes = 1) => runGate(fixture.cwd, { id, command, minutes }, fixture.base);
  assert.equal((await gate('pass', ['node', '-e', 'process.exit(0)'])).outcome, 'PASS');
  assert.equal((await gate('fail', ['node', '-e', 'process.exit(3)'])).outcome, 'FAIL');
  assert.equal((await gate('missing', ['buildmesh-tool-does-not-exist'])).outcome, 'BLOCKED');
  assert.equal((await gate('timeout', ['node', '-e', 'setInterval(() => {}, 1000)'], 0.01)).outcome, 'TIMEOUT');
});
test('the format gate fails on any rustfmt diff and names the files', async t => {
  const fixture = repo(t);
  const formatter = output => ['node', '-e', `console.log(${JSON.stringify(output)}); process.exit(1)`];
  const gate = output => runGate(fixture.cwd, { id: 'rust-format', command: formatter(output), minutes: FIXTURE_GATE_MINUTES }, fixture.base);
  const diff = await gate([
    'Diff in \\\\?\\F:\\repo\\src-tauri\\src\\agent\\background.rs:104:',
    'Diff in F:\\repo\\src-tauri\\src\\db\\mod.rs:40:',
  ].join('\n'));
  assert.equal(diff.outcome, 'FAIL');
  assert.match(diff.reason, /src-tauri\/src\/agent\/background\.rs, src-tauri\/src\/db\/mod\.rs/);
  const remediation = diff.reason.match(/Run `([^`]+)`/)?.[1];
  assert.match(remediation, /^node scripts\/rustfmt-touched\.mjs/);
  assert.match(remediation, /src-tauri\/src\/agent\/background\.rs.*src-tauri\/src\/db\/mod\.rs/);
  assert.equal(formatDecision(remediation), null, 'the real formatter hook permits the suggested command');
  // The gate checks the final tree, so formatting goes in its own commit after the behaviour change.
  assert.match(diff.reason, /commit the result alone as `style\(rust\)/);
  // A rustfmt failure that reports no diff is never a pass.
  assert.equal((await gate('error: unexpected token')).outcome, 'FAIL');
  assert.match((await gate('error: unexpected token')).reason, /without reporting a formatting diff/);
});
test('behavior gates reject zero tests and preserve executed counts', async t => {
  const fixture = repo(t);
  const zero = await runGate(fixture.cwd, { id: 'zero', command: ['node', '-e', 'console.log("# pass 0")'], minutes: FIXTURE_GATE_MINUTES, tests: 'node' }, fixture.base);
  assert.equal(zero.outcome, 'FAIL');
  assert.equal(zero.count, 0);
  fixture.put('behavior.test.mjs', 'import { test } from "node:test"; import assert from "node:assert/strict"; test("literal output", () => assert.equal(2 + 2, 4));\n');
  const executed = await runGate(fixture.cwd, { id: 'test', command: ['node', '--test', 'behavior.test.mjs'], minutes: FIXTURE_GATE_MINUTES, tests: 'node' }, fixture.base);
  assert.equal(executed.outcome, 'PASS', executed.log ? readFileSync(executed.log, 'utf8') : executed.reason);
  assert.equal(executed.count, 1);
  assert.equal(executedTests('rust', 'test result: ok. 2 passed;\ntest result: ok. 3 passed;'), 5);
});
test('a gate receives the environment it declares, and the test environment otherwise', async t => {
  // The subprocess boundary itself: what the child process actually reads.
  const fixture = repo(t);
  for (const [declared, expected] of [[{ nodeEnv: 'production' }, 'production'], [undefined, 'test']]) {
    const result = await runGate(fixture.cwd, {
      id: 'boundary', minutes: FIXTURE_GATE_MINUTES, ...(declared ? declared : {}),
      command: ['node', '-e', `if (process.env.NODE_ENV !== '${expected}') throw new Error(process.env.NODE_ENV);`],
    }, fixture.base);
    assert.equal(result.outcome, 'PASS', result.log ? readFileSync(result.log, 'utf8') : result.reason);
  }
});
test('run identity includes local Rust debug-symbol controls', t => {
  const keys = ['BUILDMESH_RUST_DEBUG_SYMBOLS', 'CARGO_PROFILE_DEV_DEBUG', 'CARGO_PROFILE_TEST_DEBUG'];
  const before = Object.fromEntries(keys.map(key => [key, process.env[key]]));
  t.after(() => {
    for (const key of keys) {
      if (before[key] === undefined) delete process.env[key];
      else process.env[key] = before[key];
    }
  });
  for (const key of keys) process.env[key] = `${key}-value`;
  const environment = new Map(JSON.parse(runIdentity(root, 'fixture-base')).environment);
  assert.deepEqual(keys.map(key => [key, environment.get(key)]), keys.map(key => [key, `${key}-value`]));
});

test('each planned build gate declares the production environment', () => {
  // Issue #2013 - the plan declares the environment, not a list of gate ids
  // inside the executor. Both build plans are covered: a Rust-only change runs
  // `mobile-build` and takes the `else if` branch, so the frontend plan alone
  // would not exercise it.
  const frontend = planGates(['src/App.tsx']);
  const rustOnly = planGates(['src-tauri/src/db/mod.rs']);
  const declared = gates => gates.filter(gate => gate.nodeEnv === 'production').map(gate => gate.id);
  assert.deepEqual(declared(frontend), ['frontend-build']);
  assert.deepEqual(declared(rustOnly), ['mobile-build']);
  // Ties the declaration to the command, so renaming or adding a build gate
  // fails here until it says which environment it builds in.
  for (const gate of [...frontend, ...rustOnly]) {
    const builds = gate.command.join(' ').includes('run build');
    assert.equal(gate.nodeEnv === 'production', builds, `${gate.id} declares the wrong environment`);
  }
  // Test gates keep the harness-wide test environment React's `act` needs.
  for (const id of ['frontend-tests', 'docs-tests', 'lint']) {
    assert.equal(frontend.find(gate => gate.id === id).nodeEnv, undefined, `${id} must not claim a production build`);
  }
});
test('the Windows wrapper builds in production and leaves the caller environment alone', () => {
  // scripts/check.ps1 is a second entry point that runs the same build, so it
  // has to make the same choice; the repository documents NODE_ENV=test for
  // vitest, and inheriting that here fails the bundle budget on the React
  // development runtime. Parsed as text: PowerShell is not a test dependency.
  const wrapper = readFileSync(join(root, 'scripts/check.ps1'), 'utf8');
  const helper = wrapper.slice(wrapper.indexOf('function Invoke-ProductionBuild'), wrapper.indexOf('function Ensure-MobileBuilt'));
  assert.match(helper, /\$env:NODE_ENV = 'production'/);
  assert.match(helper, /\$env:NODE_ENV = \$previous/, 'the caller environment must be restored');
  // Both build entry points route through the helper, and the vitest calls
  // must not, or they would run without `act`.
  assert.match(wrapper, /Invoke-ProductionBuild build:mobile/);
  assert.match(wrapper, /Invoke-ProductionBuild build(\s|')/);
  assert.doesNotMatch(wrapper, /Invoke-ProductionBuild (?:unit|integration|test)\b/);
  for (const call of ['npx vitest run --pool=vmThreads tests/unit', 'npx vitest run --pool=vmThreads tests/integration']) {
    assert.ok(wrapper.includes(call) && !wrapper.includes(`Invoke-ProductionBuild ${call}`), `${call} must keep the test environment`);
  }
});
test('the Windows wrapper forwards build arguments to npm, which actually run them (#2255)', { skip: process.platform !== 'win32' ? 'the npm.cmd/npm.ps1 shim split only exists on Windows' : false }, t => {
  // The text assertions above cannot see this defect: `& npm run @args` is a
  // perfectly plausible-looking line that dropped its argument on the way to npm.
  // In its `-Command` branch npm.ps1 rebuilds its own argv by re-parsing the
  // *text* of the calling command, and the splat did not survive that. Observed
  // against the pre-fix line: npm printed the lifecycle script list, exited 0,
  // and the bundle gate only failed later on a missing dist. So drive the
  // wrapper's own helper, executed, against a fixture package whose scripts
  // record which one ran and under which NODE_ENV.
  const cwd = mkdtempSync(join(tmpdir(), 'buildmesh-check-wrapper-'));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  // `npm_lifecycle_event` is npm's own name for the script it dispatched, which
  // is what makes this a proof that the argument arrived rather than a check
  // that the wrapper still contains the word `build`.
  writeFileSync(join(cwd, 'record.cjs'), "const { writeFileSync } = require('node:fs');\nwriteFileSync(process.argv[2], JSON.stringify({ event: process.env.npm_lifecycle_event ?? null, nodeEnv: process.env.NODE_ENV ?? null }));\n");
  writeFileSync(join(cwd, 'package.json'), JSON.stringify({
    name: 'check-wrapper-fixture',
    version: '0.0.0',
    private: true,
    scripts: { build: 'node record.cjs build.marker', 'build:mobile': 'node record.cjs mobile.marker' }
  }, null, 2));
  // Load the helper out of the real wrapper rather than restating it here, so
  // this stays a regression against scripts/check.ps1 itself. The helper reads
  // only $args and $env:NODE_ENV, so the region up to the next function is
  // self-contained.
  writeFileSync(join(cwd, 'drive.ps1'), [
    "$ErrorActionPreference = 'Stop'",
    "$wrapper = [IO.File]::ReadAllText($args[0])",
    "$from = $wrapper.IndexOf('function Resolve-NpmCommand')",
    "$to = $wrapper.IndexOf('function Ensure-MobileBuilt')",
    "if ($from -lt 0 -or $to -le $from) { throw 'could not locate the production-build helpers in scripts/check.ps1' }",
    'Invoke-Expression $wrapper.Substring($from, $to - $from)',
    'Write-Host "RESOLVED=$(Resolve-NpmCommand)"',
    "$env:NODE_ENV = 'test'",
    'Push-Location $args[1]',
    'try {',
    '  Invoke-ProductionBuild build:mobile',
    "  Write-Host \"MOBILE_EXIT=$LASTEXITCODE\"",
    '  Invoke-ProductionBuild build',
    "  Write-Host \"BUILD_EXIT=$LASTEXITCODE\"",
    '} finally { Pop-Location }',
    'Write-Host "RESTORED=[$env:NODE_ENV]"'
  ].join('\n'));

  const run = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', join(cwd, 'drive.ps1'), join(root, 'scripts/check.ps1'), cwd], { cwd: root, encoding: 'utf8', timeout: 120000 });
  const output = `${run.stdout || ''}${run.stderr || ''}`;
  assert.equal(run.status, 0, `${run.error || ''}\n${output}`);
  // Pin the branch that fixes the bug: the .cmd shim is the one that carries a
  // real argument vector. On a PATH without it the wrapper falls back to npm.ps1
  // and this defect returns, so fail loudly rather than pass by accident.
  const resolved = /RESOLVED=(.+)/.exec(run.stdout)?.[1]?.trim();
  assert.match(resolved ?? '', /npm\.cmd$/i, `expected the .cmd shim, resolved "${resolved}"`);
  // The dropped-argument symptom, named so a regression reports as itself.
  assert.doesNotMatch(output, /Scripts available in .*npm run/, 'npm listed scripts instead of running one');
  const marker = name => {
    const path = join(cwd, name);
    assert.ok(existsSync(path), `${name} was never written, so the build argument did not reach npm:\n${output}`);
    return JSON.parse(readFileSync(path, 'utf8'));
  };
  assert.deepEqual(marker('mobile.marker'), { event: 'build:mobile', nodeEnv: 'production' });
  assert.deepEqual(marker('build.marker'), { event: 'build', nodeEnv: 'production' });
  // npm prints its own banner between the two calls, so assert each exit code
  // on its own rather than expecting them to be adjacent.
  assert.match(run.stdout, /MOBILE_EXIT=0/, output);
  assert.match(run.stdout, /BUILD_EXIT=0/, output);
  // #2013 still holds across the fixed invocation: the caller's test environment
  // comes back, because the vitest gates in the same script depend on it.
  assert.match(run.stdout, /RESTORED=\[test\]/, output);
});
// Issue #1426 — the title symptom (`React.act is not a function`, every .tsx
// test) is not a React or vitest bug: an agent shell leaks NODE_ENV=production
// and Vitest then loads React's production build, which exports no `act`. The
// same shell also leaked npm_config_omit=dev, which strips devDependencies at
// install time. The repair is the shape check.ps1 already used for
// BUILDMESH_PREFILL: scrub the calling shell's environment once, before any gate
// runs.
const LEAKED_ENV = ['NODE_ENV', 'npm_config_omit', 'COMMANDCODE_SCRATCHPAD', 'BUILDMESH_PREFILL'];

// The scrub as the file ships it: the function and the top-level call that runs
// it, so the executed text is the committed text rather than a copy that can
// drift away from it.
//
// The end of the region is "the next function", never a named one. #2275 landed
// its own helper (`Resolve-NpmCommand`) into this same stretch of the file, and
// its regression slices Resolve-NpmCommand..Ensure-MobileBuilt out and evaluates
// it. A hard-coded end marker therefore silently started spanning a neighbour's
// helper: the probe would execute unrelated npm-dispatch code, and a reorder
// would have put this scrub inside *their* evaluated region. Bounding by the
// next declaration keeps each test on its own helper whatever order they land in.
function shippedFunction(wrapper, name) {
  const start = wrapper.indexOf(`function ${name} {`);
  assert.ok(start > 0, `check.ps1 must define ${name}`);
  const next = wrapper.indexOf('\nfunction ', start + 1);
  return wrapper.slice(start, next === -1 ? wrapper.length : next);
}

function shippedEnvScrub(wrapper = readFileSync(join(root, 'scripts/check.ps1'), 'utf8')) {
  return shippedFunction(wrapper, 'Clear-LeakedEnv');
}

test('the Windows wrapper scrubs the caller environment once, before any gate runs', () => {
  const wrapper = readFileSync(join(root, 'scripts/check.ps1'), 'utf8');
  const scrub = shippedEnvScrub(wrapper);
  for (const name of LEAKED_ENV) {
    assert.ok(scrub.includes(`'${name}'`), `Clear-LeakedEnv must scrub ${name}`);
  }
  // Isolation, asserted rather than assumed: the region this test executes must
  // be the scrub alone. If a future helper is declared inside it, this fails
  // here instead of quietly running that helper's code inside the probe — and,
  // in the other direction, it is also how this test's region is kept clear of
  // the Resolve-NpmCommand..Ensure-MobileBuilt window that #2255 evaluates.
  for (const other of wrapper.match(/^function (\S+) \{$/gm) ?? []) {
    const name = other.match(/^function (\S+) \{$/)[1];
    if (name !== 'Clear-LeakedEnv') assert.ok(!scrub.includes(`function ${name} {`), `${name} must not sit inside the scrub region`);
  }
  assert.ok(!scrub.includes('Invoke-Expression'), 'the scrub region must not carry another test\u2019s evaluated region');
  // The #2255 window must still contain only its own two helpers, so neither PR
  // can absorb the other's code by reordering the file.
  const npmWindow = wrapper.slice(wrapper.indexOf('function Resolve-NpmCommand {'), wrapper.indexOf('function Ensure-MobileBuilt'));
  assert.ok(!npmWindow.includes('function Clear-LeakedEnv {'), 'Clear-LeakedEnv must stay outside the region #2255 evaluates');
  // Called once, at top level — not nested in a gate, which would leave every
  // earlier gate exposed. Exactly one bare call, so a second scrub cannot
  // quietly disagree with the first about the list.
  const calls = wrapper.match(/^Clear-LeakedEnv$/gm) ?? [];
  assert.equal(calls.length, 1, 'Clear-LeakedEnv must be invoked exactly once at top level');
  // `\r?\n`, not `\n`: `.gitattributes` stores this file LF and checks it out CRLF
  // (issue #2044), so the statement delimiter on a Windows worktree is CRLF.
  const invoked = wrapper.search(/\r?\nClear-LeakedEnv\r?\n/);
  assert.ok(invoked > 0, 'the top-level call must exist as its own statement');
  // Ordering is the behaviour: a scrub declared after a vitest call cannot help
  // that vitest call, and one before Invoke-ProductionBuild cannot be undone by
  // the build helper re-exporting NODE_ENV for its own invocation.
  for (const gate of ['npx vitest run --pool=vmThreads tests/unit', 'npx vitest run --pool=vmThreads tests/integration', '& npm run test:agent', "Write-Host '== agent infrastructure"]) {
    assert.ok(invoked < wrapper.indexOf(gate), `the scrub must precede ${gate}`);
  }
  assert.ok(wrapper.indexOf('function Invoke-ProductionBuild') < wrapper.indexOf('npx vitest run --pool=vmThreads tests/unit'));
  // Single owner. The rust gate used to clear BUILDMESH_PREFILL itself; that
  // made the rust gate the only place that knew the leak existed, so a new gate
  // inherited the same fragility.
  assert.doesNotMatch(wrapper, /\$env:BUILDMESH_PREFILL = \$null/);
  // An install that honoured npm_config_omit=dev cannot be undone here, so the
  // repair has to be documented where someone hitting it will look.
  assert.match(wrapper, /npm ci --include=dev/);
});

test('the env scrub clears the leaks, keeps the documented test environment, and leaves the rest alone', { skip: process.platform === 'win32' ? false : 'the wrapper is Windows-only' }, t => {
  // Runs the shipped function text in a real PowerShell child with the leaks
  // planted, so this asserts the committed statements work — not that the file
  // mentions the right words. The second run plants nothing, which is the only
  // observable form of "no leak": PowerShell's Env: provider cannot hold an empty
  // value distinct from an unset one, so an empty-value probe would assert
  // nothing.
  const cwd = mkdtempSync(join(tmpdir(), 'buildmesh-env-scrub-'));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  // Each child starts from a scrubbed parent: PowerShell inherits this process's
  // environment, so a developer (or CI) that really does export NODE_ENV — the
  // very leak under test — would otherwise make the "nothing leaked" probe report
  // a leak it never planted. The leaky probe plants its own.
  const childEnv = { ...process.env };
  for (const name of LEAKED_ENV) delete childEnv[name];
  // `powershell.exe` plus an explicit `-ExecutionPolicy Bypass`, matching the
  // #2255 probe: a machine whose default script policy is `Restricted` refuses
  // to run the file at all, which would report as an unrelated spawn failure
  // instead of a result.
  const probe = (label, plants, survey) => {
    const file = join(cwd, `probe-${label}.ps1`);
    writeFileSync(file, [...plants, shippedEnvScrub(), ...survey].join('\n'));
    const run = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', file], { encoding: 'utf8', timeout: CLI_TIMEOUT_MS, env: childEnv });
    // A missing or unlaunchable powershell has no exit status, so checking that
    // first reports "powershell could not start" instead of a bare null !== 0.
    assert.ok(!run.error, `could not run powershell: ${run.error?.message ?? 'unknown'}`);
    assert.equal(run.status, 0, run.stderr || run.stdout);
    return run.stdout;
  };
  const survey = [
    "$names = @()",
    `foreach ($n in @(${LEAKED_ENV.map(name => `'${name}'`).join(', ')})) { if ($null -ne [Environment]::GetEnvironmentVariable($n)) { $names += $n } }`,
    `Write-Output ("SURVIVED=" + $names.Count)`,
    `if ($names.Count -gt 0) { Write-Output ("SURVIVING=" + ($names -join ',')) }`,
    `Write-Output ("UNRELATED=" + [Environment]::GetEnvironmentVariable('BUILDMESH_PROBE_UNRELATED'))`,
  ];
  const leaky = probe('leaky', [
    `$env:NODE_ENV = 'production'`,
    `$env:npm_config_omit = 'dev'`,
    `$env:COMMANDCODE_SCRATCHPAD = 'C:\\Users\\probe\\AppData\\Local\\Temp\\commandcode\\scratch'`,
    `$env:BUILDMESH_PREFILL = 'leaked from the agent shell'`,
    `$env:BUILDMESH_PROBE_UNRELATED = 'keepme'`,
  ], survey);
  assert.match(leaky, /^SURVIVED=0$/m, `the scrub left a variable set: ${leaky}`);
  assert.match(leaky, /^UNRELATED=keepme$/m, 'the scrub must not disturb an unrelated variable');
  // A green bar nobody can explain is the failure mode this replaces, so the
  // scrub has to report what it removed rather than muting the gate silently.
  assert.match(leaky, /env leak from the calling shell: cleared NODE_ENV, npm_config_omit, COMMANDCODE_SCRATCHPAD, BUILDMESH_PREFILL/);

  // …and must stay quiet when there is nothing to report, or every run of the
  // wrapper claims a leak it never found.
  const clean = probe('clean', [`$env:BUILDMESH_PROBE_UNRELATED = 'keepme'`], survey);
  assert.match(clean, /^SURVIVED=0$/m);
  assert.doesNotMatch(clean, /env leak from the calling shell/, 'nothing leaked, so nothing must be reported');
  assert.match(clean, /^UNRELATED=keepme$/m);

  // The documented frontend test environment is not a leak. AGENTS.md tells
  // developers and agents to run vitest with NODE_ENV=test, so scrubbing it and
  // printing a warning would punish following this project's own advice — and
  // clearing it only worked by accident, because Vitest defaults back to `test`.
  const documented = probe('documented', [
    `$env:NODE_ENV = 'test'`,
    `$env:BUILDMESH_PROBE_UNRELATED = 'keepme'`,
  ], survey);
  assert.match(documented, /^SURVIVING=NODE_ENV$/m, `NODE_ENV=test must survive the scrub: ${documented}`);
  assert.doesNotMatch(documented, /env leak from the calling shell/, 'the documented test environment is not a leak');
  assert.match(documented, /^UNRELATED=keepme$/m);
  // Still distinct from the leak it must clear, or the exemption swallows it.
  assert.match(leaky, /^SURVIVED=0$/m);
});
test('missing dependencies preflight BLOCKED without launching tests', async t => {
  const fixture = repo(t);
  const result = await runGate(fixture.cwd, { id: 'frontend', command: ['npm', 'run', 'test'], minutes: FIXTURE_GATE_MINUTES, tests: 'vitest' }, fixture.base);
  assert.equal(result.outcome, 'BLOCKED');
  assert.equal(result.log, null);
  assert.match(result.reason, /node_modules/);
});
test('canonical verification rejects a source mutation even when every child check passes', t => {
  const fixture = repo(t);
  // Stand-in executables keep this a process/orchestration regression, without
  // coupling it to a full Tauri or frontend installation.
  installHarness(fixture);
  for (const path of ['scripts/check-agent-diff.mjs', 'scripts/check-docs.mjs', 'scripts/check-readme-drift.mjs', 'scripts/check-process-spawn-discipline.mjs']) fixture.put(path, 'process.exit(0);\n');
  fixture.put('.gitignore', '.harness/\n.task.json\nnode_modules/\n');
  fixture.put('node_modules/eslint/package.json', '{"version":"fixture"}');
  fixture.put('fixture.test.mjs', 'import { test } from "node:test"; import assert from "node:assert/strict"; test("child runs", () => assert.equal(process.env.NODE_ENV, "test"));\n');
  fixture.put('npm-cli.mjs', `import { spawnSync } from 'node:child_process'; import { writeFileSync } from 'node:fs';
const script = process.argv[3];
if (script.endsWith('tests') || script.startsWith('test:')) {
  const child = spawnSync(process.execPath, ['--test', '--test-reporter=tap', 'fixture.test.mjs'], { stdio: 'inherit', env: process.env });
  process.exitCode = child.status;
} else if (script === 'lint') writeFileSync('src/owner.ts', 'export const owner = 999;\\n');
`);
  const base = fixture.commit();
  const result = spawnSync(process.execPath, [script, 'verify', '--base', base], { cwd: fixture.cwd, encoding: 'utf8', timeout: CLI_TIMEOUT_MS, env: { ...process.env, npm_execpath: join(fixture.cwd, 'npm-cli.mjs') } });
  assert.equal(result.status, 1, result.stderr);
  const receipt = JSON.parse(readFileSync(join(fixture.cwd, '.harness/receipt.json')));
  assert.ok(receipt.gates.every(gate => gate.outcome === 'PASS'), result.stdout);
  assert.equal(receipt.outcome, 'FAIL');
  assert.match(receipt.reason, /Source changed during verification/);
});
test('hook stdin restores context, guards state writes and rejects stale completion', t => {
  const fixture = repo(t);
  fixture.start();
  const context = fixture.hook({ hook_event_name: 'SessionStart' });
  assert.equal(context.status, 0, context.stderr);
  assert.match(JSON.parse(context.stdout).hookSpecificOutput.additionalContext, /Preserve owner state/);
  const denied = fixture.hook({ hook_event_name: 'PreToolUse', tool_input: { file_path: '.harness/receipt.json' } });
  assert.equal(JSON.parse(denied.stdout).hookSpecificOutput.permissionDecision, 'deny');
  const stop = fixture.hook({ hook_event_name: 'Stop' });
  assert.equal(JSON.parse(stop.stdout).decision, 'block');
  assert.equal(fixture.hook({ hook_event_name: 'Stop', stop_hook_active: true }).stdout, '');
  assert.equal(JSON.parse(readFileSync(join(fixture.cwd, '.harness/active-task.json'))).phase, 'understand');
});
test('a failed gate keeps blocking Stop, names the way out, and releases once update records a blocked handoff', t => {
  const fixture = repo(t);
  const task = fixture.start();
  const gatePlan = taskPlan(fixture, task);
  fixture.put('.harness/receipt.json', JSON.stringify({ root: fixture.cwd, taskId: task.id, base: task.base, tree: fingerprint(fixture.cwd, task.base), full: false, gatePlan, gates: [], outcome: 'FAIL', reason: 'Command failed. See the gate log; failure attribution is unverified.' }));
  // A written report alone must not release a FAIL; only recorded blockers do.
  for (const payload of [{ hook_event_name: 'Stop' }, { hook_event_name: 'Stop', stop_hook_active: true }]) {
    const stop = JSON.parse(fixture.hook(payload).stdout);
    assert.equal(stop.decision, 'block');
    assert.match(stop.reason, /npm run harness -- update --phase blocked --blocker/);
  }
  const update = fixture.cli('update', '--phase', 'blocked', '--blocker', 'rust-tests fails on a pre-existing host-dependent test');
  assert.equal(update.status, 0, update.stderr);
  // The recorded handoff is released on the first stop of every later turn, not
  // only on a recursive one, and it still never marks the task complete.
  for (const payload of [{ hook_event_name: 'Stop' }, { hook_event_name: 'Stop', stop_hook_active: true }]) {
    assert.equal(fixture.hook(payload).stdout, '', JSON.stringify(payload));
  }
  const recorded = JSON.parse(readFileSync(join(fixture.cwd, '.harness/active-task.json')));
  assert.equal(recorded.phase, 'blocked');
  assert.equal(fixture.cli('finish').status, 1, 'a blocked handoff still fails finish on the failing receipt');
  // Clearing the blockers restores the guard instead of leaving a silent pass.
  fixture.put('.task.json', JSON.stringify({ phase: 'verify', blockers: [] }));
  assert.equal(fixture.cli('update', '--spec', '.task.json').status, 0);
  assert.equal(JSON.parse(fixture.hook({ hook_event_name: 'Stop' }).stdout).decision, 'block');
});
test('Stop reports an incomplete state once per session and tree, but repeats a FAIL', t => {
  const fixture = repo(t);
  const task = fixture.start();
  const stop = (session_id = 'one') => fixture.hook({ hook_event_name: 'Stop', session_id }).stdout;
  assert.match(JSON.parse(stop()).reason, /Verification is missing or stale/);
  assert.equal(stop(), '', 'the same state is not news on the next wake-up');
  assert.equal(JSON.parse(stop('two')).decision, 'block', 'another session has not heard it');
  fixture.put('src/owner.ts', 'export const owner = 3;\n');
  assert.equal(JSON.parse(stop('two')).decision, 'block', 'an edit makes it news again');
  fixture.put('.harness/receipt.json', JSON.stringify({ root: fixture.cwd, taskId: task.id, base: task.base, tree: fingerprint(fixture.cwd, task.base), full: false, gatePlan: taskPlan(fixture, task), gates: [], outcome: 'FAIL', reason: 'Command failed.' }));
  assert.equal(JSON.parse(stop('two')).decision, 'block');
  assert.equal(JSON.parse(stop('two')).decision, 'block');
});
test('start and update accept field flags in place of a spec file', t => {
  const fixture = repo(t);
  assert.match(fixture.cli('start', '--goal', 'Keep state', '--criterion', 'one', '--planned-edit', 'a', '--evidence', 'x').stderr, /start does not record evidence/);
  const started = fixture.cli('start', '--goal', 'Keep state', '--criterion', 'one', '--criterion', 'two', '--planned-edit', 'src/owner.ts');
  assert.equal(started.status, 0, started.stderr);
  assert.deepEqual(JSON.parse(started.stdout).criteria, ['one', 'two']);
  const updated = fixture.cli('update', '--phase', 'implement', '--evidence', 'first', '--evidence', 'second', '--next', 'Verify');
  assert.equal(updated.status, 0, updated.stderr);
  const task = JSON.parse(updated.stdout);
  assert.deepEqual([task.phase, task.nextAction, task.evidence], ['implement', 'Verify', ['first', 'second']]);
  fixture.put('.task.json', '{}');
  for (const args of [['update'], ['update', '--spec', '.task.json', '--phase', 'verify'], ['update', '--goal', 'moved'], ['update', '--phase', 'complete'], ['finish', '--phase', 'verify']]) {
    assert.notEqual(fixture.cli(...args).status, 0, args.join(' '));
  }
  assert.equal(JSON.parse(fixture.cli('status').stdout).task.goal, 'Keep state');
});
test('Stop names the running verify instead of the previous receipt', t => {
  const fixture = repo(t);
  const task = fixture.start();
  const gatePlan = taskPlan(fixture, task);
  fixture.put('.harness/receipt.json', JSON.stringify({ root: fixture.cwd, taskId: task.id, base: task.base, tree: fingerprint(fixture.cwd, task.base), full: false, gatePlan, gates: [], outcome: 'FAIL', reason: 'Command failed. See the gate log; failure attribution is unverified.' }));
  fixture.put('.harness/lock', JSON.stringify({ pid: process.pid, action: 'verify', startedAt: new Date().toISOString() }));
  const stop = JSON.parse(fixture.hook({ hook_event_name: 'Stop' }).stdout);
  assert.equal(stop.decision, 'block');
  assert.match(stop.reason, new RegExp(`verify is still running \\(pid ${process.pid}\\)`));
  assert.match(stop.reason, /npm run harness -- wait/);
  assert.doesNotMatch(stop.reason, /Command failed/);
  assert.equal(fixture.hook({ hook_event_name: 'Stop', stop_hook_active: true }).stdout, '');
  const dead = spawnSync(process.execPath, ['-e', ''], { encoding: 'utf8' }).pid;
  fixture.put('.harness/lock', JSON.stringify({ pid: dead, action: 'verify', startedAt: new Date().toISOString() }));
  assert.match(JSON.parse(fixture.hook({ hook_event_name: 'Stop' }).stdout).reason, /Command failed/);
});
test('Stop does not re-block a task whose phase is already complete (#2407)', t => {
  // CARGO_TARGET_DIR is part of the run identity, so verifying under a different
  // target directory invalidates the recorded tree.
  const stale = fixture => ({ CARGO_TARGET_DIR: join(fixture.cwd, 'other-target') });
  // Control: the same environment change does re-block an unfinished task, so the
  // silence below is the phase guard and not an environment override that failed
  // to reach the child process.
  const pending = repo(t);
  passingReceipt(pending, pending.start());
  const blocked = JSON.parse(pending.hook({ hook_event_name: 'Stop' }, stale(pending)).stdout);
  assert.equal(blocked.decision, 'block');
  assert.match(blocked.reason, /Verification is missing or stale/);

  const fixture = repo(t);
  const task = fixture.start();
  passingReceipt(fixture, task);
  assert.equal(fixture.cli('finish').status, 0, 'a recorded PASS receipt, evidence and approval finish the task');
  assert.equal(JSON.parse(fixture.cli('status').stdout).task.phase, 'complete');
  // Evidence that a later run invalidated must read as finished work, not as a
  // turn that needs another verify, or the agent is re-blocked on every later
  // stop for a task it already completed.
  for (const payload of [{ hook_event_name: 'Stop' }, { hook_event_name: 'Stop', stop_hook_active: true }]) {
    const stop = fixture.hook(payload, stale(fixture));
    assert.equal(stop.stdout, '', `a complete task must not emit a block decision for ${JSON.stringify(payload)}`);
  }
  assert.equal(JSON.parse(readFileSync(join(fixture.cwd, '.harness/active-task.json'))).phase, 'complete');
});
test('a stale receipt names the run identity that differs, and a source change does not (#2377)', async t => {
  const fixture = repo(t);
  const task = fixture.start();
  passingReceipt(fixture, task);
  // Read the receipt under a different target directory, with no source edit:
  // the tree is untouched, so only the environment can explain the stale tree.
  const other = { CARGO_TARGET_DIR: join(fixture.cwd, 'other-target') };
  const finished = fixture.run(['finish'], other);
  assert.equal(finished.status, 2);
  assert.match(finished.stdout, /Verification is missing or stale: this is not the run that verified/);
  assert.match(finished.stdout, /CARGO_TARGET_DIR: recorded .*, now \S+/, `the message must name the differing variable: ${finished.stdout}`);
  assert.match(finished.stdout, /Re-run npm run verify in this environment/, 'the repair differs from an ordinary missing receipt');

  // The Stop hook reads the same reason, so an agent blocked on a turn is told
  // which environment disagrees instead of re-running verify blind.
  const blocked = JSON.parse(fixture.hook({ hook_event_name: 'Stop' }, other).stdout);
  assert.equal(blocked.decision, 'block');
  assert.match(blocked.reason, /CARGO_TARGET_DIR: recorded .*, now \S+/);
  // `harness status` reports the same cause, so `current: false` is not a dead end.
  const reported = JSON.parse(fixture.run(['status'], other).stdout).verification;
  assert.equal(reported.current, false);
  assert.equal(reported.differs.length, 1, `expected one differing part, got ${JSON.stringify(reported.differs)}`);
  assert.match(reported.differs[0], /^CARGO_TARGET_DIR: /);
  // The comparison itself: a run compared with itself reports no difference,
  // and a receipt that recorded no identity has no comparison to make.
  const current = runIdentity(fixture.cwd, task.base);
  assert.deepEqual(identityMismatch(current, current), []);
  assert.deepEqual(identityMismatch(undefined, current), []);
  // A run that differs in everything stays readable: the reader needs to know
  // the list is truncated, so the marker has to survive the cap.
  const moved = JSON.parse(current);
  moved.node = 'v0.0.0-moved';
  moved.platform = `${moved.platform}-moved`;
  moved.environment = moved.environment.map(([key, value]) => [key, value === null ? 'set' : null]);
  const everywhere = identityMismatch(current, JSON.stringify(moved));
  assert.equal(everywhere.length, 5, `expected four differences and a marker, got ${JSON.stringify(everywhere)}`);
  const uncappedDifferences = moved.environment.length + 2;
  assert.equal(everywhere.at(-1), `(+${uncappedDifferences - 4} more)`);

  // The persisted receipt is what a real verify leaves behind, so the identity
  // has to reach disk: the fixture above writes its own copy, which does not
  // cover the production write.
  const written = repo(t);
  const { gate } = fakeGates(written);
  await verify(written.cwd, { base: written.base, plan: () => [gate('docs-fake')], selfReview: false });
  const persisted = JSON.parse(readFileSync(join(written.cwd, '.harness/receipt.json')));
  assert.equal(persisted.runIdentity, runIdentity(written.cwd, written.base));

  // A source change is the ordinary case and keeps its ordinary advice; naming
  // an environment that did not change would send the reader to the wrong fix.
  const edited = repo(t);
  const editedTask = edited.start();
  passingReceipt(edited, editedTask);
  edited.put('src/owner.ts', 'export const owner = 2;\n');
  const source = edited.cli('finish');
  assert.equal(source.status, 2);
  assert.match(source.stdout, /Verification is missing or stale\. Run npm run verify\./);
  assert.doesNotMatch(source.stdout, /this is not the run that verified/);
  assert.deepEqual(JSON.parse(edited.cli('status').stdout).verification.differs, []);

  // A receipt written before the run identity was recorded predates this
  // contract. It must fall back to the generic reason rather than guess, and
  // still read as stale after a source edit.
  const receipt = JSON.parse(readFileSync(join(edited.cwd, '.harness/receipt.json')));
  delete receipt.runIdentity;
  edited.put('.harness/receipt.json', JSON.stringify(receipt));
  const legacy = edited.cli('finish');
  assert.equal(legacy.status, 2);
  assert.match(legacy.stdout, /Verification is missing or stale\. Run npm run verify\./);
});
test('the operation lock blocks a live owner, and a lock left by a dead process is reclaimed', t => {
  const fixture = repo(t);
  fixture.start();
  fixture.put('.harness/lock', JSON.stringify({ pid: process.pid }));
  const held = fixture.cli('finish');
  assert.equal(held.status, 2);
  assert.match(held.stderr, /another harness operation/);
  // An interrupted process leaves the lock behind; the next operation takes it.
  const dead = spawnSync(process.execPath, ['-e', ''], { encoding: 'utf8' }).pid;
  fixture.put('.harness/lock', JSON.stringify({ pid: dead, startedAt: '2026-01-01T00:00:00.000Z' }));
  const reclaimed = fixture.cli('finish');
  assert.equal(reclaimed.status, 2);
  assert.doesNotMatch(reclaimed.stderr, /another harness operation/);
  assert.equal(existsSync(join(fixture.cwd, '.harness/lock')), false, 'the reclaiming run must leave no lock behind');
  assert.match(readFileSync(join(fixture.cwd, '.harness/events.jsonl'), 'utf8'), new RegExp(`"type":"lock-reclaimed","lock":"lock","pid":${dead}`));
  // A lock that cannot be attributed to a dead owner stays put for the operator.
  fixture.put('.harness/lock', 'not json');
  assert.match(fixture.cli('finish').stderr, /another harness operation/);
});
test('read-only sessions and unrelated hook events do not require a task', t => {
  const fixture = repo(t);
  assert.equal(fixture.hook({ hook_event_name: 'Stop' }).stdout, '');
  assert.equal(fixture.hook({ hook_event_name: 'OtherEvent' }).stdout, '');
});
// --- Parallel lanes, machine-wide heavy-gate slots and `harness wait` (#2104) ---
const settle = () => new Promise(done => setImmediate(done));
// Fake gates that run until the test finishes them, so overlap and ordering are
// observed directly instead of inferred from timings.
function controlledGates() {
  const log = [];
  const open = new Map();
  const execute = gate => new Promise(resolve => {
    log.push(`start ${gate.id}`);
    open.set(gate.id, outcome => { log.push(`end ${gate.id}`); resolve({ id: gate.id, outcome }); });
  });
  const started = async id => { for (let i = 0; i < 1000 && !open.has(id); i += 1) await settle(); assert.ok(open.has(id), `${id} never started: ${log}`); };
  const finish = async (id, outcome = 'PASS') => { await started(id); const resolve = open.get(id); open.delete(id); resolve(outcome); };
  const idle = async () => { for (let i = 0; i < 20; i += 1) await settle(); };
  return { log, execute, started, finish, idle };
}
const lanePlan = () => [
  { id: 'infra' },
  { id: 'build', lane: 'frontend' }, { id: 'ui-tests', lane: 'frontend' },
  { id: 'fmt', lane: 'rust' }, { id: 'compile', lane: 'rust', after: ['build'] }, { id: 'rust-tests', lane: 'rust' },
];

test('the product plan splits into frontend and Rust lanes that wait for the build before compiling', () => {
  const both = planGates(['unknown/input']);
  const byId = id => both.find(row => row.id === id);
  assert.deepEqual(both.filter(row => !row.lane).map(row => row.id).slice(0, 3), ['whitespace', 'staged-content', 'agent-rules']);
  assert.deepEqual(both.filter(row => row.lane === 'frontend').map(row => row.id), ['frontend-build', 'bundle', 'bundle-composition', 'frontend-tests', 'browser-smoke']);
  assert.deepEqual(both.filter(row => row.lane === 'rust').map(row => row.id), ['rust-format', 'rust-clippy', 'rust-tests', 'binding-drift']);
  // vite build empties dist/mobile, which the Rust crate embeds.
  assert.deepEqual(byId('rust-clippy').after, ['frontend-build']);
  assert.deepEqual(byId('rust-tests').after, ['frontend-build']);
  assert.equal(byId('rust-format').after, undefined);
  assert.equal(byId('browser-smoke').after, undefined);
  assert.deepEqual(both.filter(row => row.heavy).map(row => row.id), ['frontend-tests', 'rust-clippy', 'rust-tests']);
  // Without a frontend build the mobile build opens the Rust lane, so nothing needs to wait.
  const rustOnly = planGates(['src-tauri/src/services/mesh.rs']);
  assert.deepEqual(rustOnly.filter(row => row.lane === 'rust').map(row => row.id).slice(0, 2), ['mobile-build', 'rust-format']);
  assert.ok(rustOnly.filter(row => row.after).every(row => row.after.length === 0));
  const contract = planGates(['src-tauri/src/lib.rs']);
  assert.ok(contract.some(row => row.id === 'frontend-tests'), 'a contract file Vitest reads also runs the frontend lane');
  assert.ok(contract.every(row => row.id !== 'frontend-build'));
  assert.ok(contract.some(row => row.id === 'mobile-build'));
  assert.ok(planGates(['docs/page.md']).every(row => !['frontend', 'rust'].includes(row.lane)));
});
test('only the quick checks run before the lanes; the slow contract suites run beside the product lanes', () => {
  const plan = planGates(['unknown/input'], { full: true });
  assert.deepEqual(plan.filter(row => !row.lane).map(row => row.id),
    ['whitespace', 'staged-content', 'agent-rules', 'docs', 'readme', 'process-spawns', 'known-flakes', 'lint-comments', 'rust-paths']);
  assert.deepEqual(plan.filter(row => row.lane === 'infra').map(row => row.id), ['agent-tests']);
  assert.deepEqual(plan.filter(row => row.lane === 'checks').map(row => row.id),
    ['lint-tests', 'readme-tests', 'wire-fixtures', 'lint-fixtures', 'docs-tests', 'lint']);
  assert.ok(plan.filter(row => ['infra', 'checks'].includes(row.lane)).every(row => !row.after && !row.heavy));
  const android = planGates(['android/app/build.gradle.kts']).find(row => row.id === 'android');
  assert.equal(android.lane, 'checks');
});
test('lanes run concurrently, and a gate starts only after the gates it names have passed', async () => {
  const fake = controlledGates();
  const run = runPlan(lanePlan(), { execute: fake.execute });
  await fake.finish('infra');
  // Both lanes are in flight at once.
  await fake.started('build');
  await fake.started('fmt');
  await fake.finish('fmt');
  await fake.idle();
  assert.ok(!fake.log.includes('start compile'), 'compile must wait for the build');
  await fake.finish('build');
  await fake.finish('compile');
  await fake.finish('ui-tests');
  await fake.finish('rust-tests');
  await run;
  assert.ok(fake.log.indexOf('end build') < fake.log.indexOf('start compile'));
});
test('a failed gate stops further gates from starting in every lane but lets running ones finish', async () => {
  const fake = controlledGates();
  const rows = [];
  const run = runPlan(lanePlan(), { execute: fake.execute, onResult: row => rows.push(`${row.id}:${row.outcome}`) });
  await fake.finish('infra');
  await fake.started('build');
  await fake.started('fmt');
  await fake.finish('build', 'FAIL');
  await fake.finish('fmt');
  await fake.idle();
  // Nothing after the failure started, including the gate that depended on the build.
  assert.deepEqual(fake.log.filter(entry => entry.startsWith('start')).sort(), ['start build', 'start fmt', 'start infra']);
  await run;
  assert.deepEqual(rows.sort(), ['build:FAIL', 'fmt:PASS', 'infra:PASS']);
});
test('a failing infrastructure gate keeps the lanes from starting', async () => {
  const fake = controlledGates();
  const run = runPlan(lanePlan(), { execute: fake.execute });
  await fake.finish('infra', 'TIMEOUT');
  await fake.idle();
  assert.deepEqual(fake.log, ['start infra', 'end infra']);
  await run;
});
test('a queued gate that finds the plan already failed leaves no row and starts nothing after it', async () => {
  const fake = controlledGates();
  const rows = [];
  let leaveQueue;
  const queue = new Promise(done => { leaveQueue = done; });
  const run = runPlan([{ id: 'a', lane: 'x' }, { id: 'b', lane: 'y' }, { id: 'c', lane: 'y' }, { id: 'd', lane: 'z', after: ['b'] }], {
    // b models a heavy gate waiting for a machine-wide slot.
    execute: async (gate, isStopped) => gate.id === 'b' ? (await queue, isStopped() ? null : { id: 'b', outcome: 'PASS' }) : fake.execute(gate),
    onResult: row => rows.push(`${row.id}:${row.outcome}`),
  });
  await fake.finish('a', 'FAIL');
  await fake.idle();
  leaveQueue();
  await run;
  assert.deepEqual(rows, ['a:FAIL']);
  assert.deepEqual(fake.log, ['start a', 'end a']);
});
test('a gate whose dependency did not pass is not run', async () => {
  const fake = controlledGates();
  const run = runPlan([{ id: 'a', lane: 'x' }, { id: 'b', lane: 'y', after: ['a'] }], { execute: fake.execute });
  await fake.finish('a', 'BLOCKED');
  await fake.idle();
  assert.deepEqual(fake.log, ['start a', 'end a']);
  await run;
});

test('overlapping heavy suites split the cores, and a lone one keeps the whole machine', () => {
  const both = planGates(['unknown/input']);
  const byId = id => both.find(row => row.id === id);
  assert.deepEqual(heavyGateEnv(byId('frontend-tests'), both, 24), { BUILDMESH_FRONTEND_TEST_WORKERS: '12' });
  assert.deepEqual(heavyGateEnv(byId('rust-clippy'), both, 24), { CARGO_BUILD_JOBS: '12' });
  assert.deepEqual(heavyGateEnv(byId('rust-tests'), both, 24), { CARGO_BUILD_JOBS: '12', BUILDMESH_RUST_TEST_CORES: '12', BUILDMESH_RUST_TEST_JOBS: '2' });
  const { slots, threads } = testConcurrency(heavyGateEnv(byId('rust-tests'), both, 24), 24);
  assert.ok(slots * Number(threads) <= 12, `the Rust half of the machine runs ${slots} x ${threads} test threads`);
  assert.deepEqual(heavyGateEnv(byId('frontend-tests'), both, 1), { BUILDMESH_FRONTEND_TEST_WORKERS: '2' });
  assert.deepEqual(heavyGateEnv(byId('lint'), both, 24), {});
  for (const paths of [['src/owner.ts'], ['src-tauri/src/services/mesh.rs']]) {
    const lone = planGates(paths);
    for (const row of lone.filter(item => item.heavy)) assert.deepEqual(heavyGateEnv(row, lone, 24), {}, row.id);
  }
});

test('a lone heavy gate shares the cores once another worktree holds a machine-wide slot', () => {
  const lone = planGates(['src-tauri/src/services/mesh.rs']);
  const byId = id => lone.find(row => row.id === id);
  assert.deepEqual(heavyGateEnv(byId('rust-clippy'), lone, 24, { others: 0, limit: 2 }), {});
  assert.deepEqual(heavyGateEnv(byId('rust-clippy'), lone, 24, { others: 1, limit: 2 }), { CARGO_BUILD_JOBS: '12' });
  assert.deepEqual(heavyGateEnv(byId('rust-tests'), lone, 24, { others: 1, limit: 2 }), { CARGO_BUILD_JOBS: '12', BUILDMESH_RUST_TEST_CORES: '12', BUILDMESH_RUST_TEST_JOBS: '2' });
  assert.deepEqual(heavyGateEnv(byId('rust-clippy'), lone, 24, { others: 3, limit: 4 }), { CARGO_BUILD_JOBS: '6' });
  assert.deepEqual(heavyGateEnv(byId('rust-clippy'), lone, 24, { others: 9, limit: 2 }), { CARGO_BUILD_JOBS: '12' });
  const frontend = planGates(['src/owner.ts']);
  assert.deepEqual(heavyGateEnv(frontend.find(row => row.id === 'frontend-tests'), frontend, 24, { others: 1, limit: 2 }), { BUILDMESH_FRONTEND_TEST_WORKERS: '12' });
  const { checks } = planChecks(['src/owner.ts', 'src-tauri/src/services/mesh.rs']);
  const scoped = checks.filter(row => row.heavy);
  assert.deepEqual(scoped.map(row => row.id), ['check-frontend-tests', 'check-rust-1']);
  assert.deepEqual(heavyGateEnv(scoped[0], checks, 24, { others: 1, limit: 2 }), { BUILDMESH_FRONTEND_TEST_WORKERS: '12' });
  assert.deepEqual(heavyGateEnv(scoped[1], checks, 24, { others: 1, limit: 2 }), { CARGO_BUILD_JOBS: '12', RUST_TEST_THREADS: '12' });
  assert.deepEqual(heavyGateEnv(scoped[1], checks, 24, { others: 0, limit: 2 }), {});
});

const slotsDir = t => {
  const dir = mkdtempSync(join(tmpdir(), 'buildmesh-slots-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
};
test('heavy-gate slots admit up to the limit, queue the rest with a notice, and free on release', async t => {
  const dir = slotsDir(t);
  const options = { dir, limit: 2, pollMs: 10, root: 'wt' };
  const first = await acquireSlot({ ...options, gate: 'a' });
  const second = await acquireSlot({ ...options, gate: 'b' });
  const queued = [];
  const third = acquireSlot({ ...options, gate: 'c', onQueued: holders => queued.push(holders.map(held => held.gate).sort()) });
  let admitted = false;
  third.then(() => { admitted = true; });
  for (let i = 0; i < 400 && !queued.length; i += 1) await new Promise(done => setTimeout(done, 5));
  assert.deepEqual(queued[0], ['a', 'b']);
  await new Promise(done => setTimeout(done, 60));
  assert.equal(admitted, false, 'a third gate must not run while two hold slots');
  first.release();
  const slot = await third;
  assert.ok(slot.queuedMs > 0);
  second.release();
  slot.release();
  assert.equal(slotHolders(dir, 2).length, 0);
});
test('a slot left by a dead process is reclaimed, and a stale release never frees a newer owner', async t => {
  const dir = slotsDir(t);
  const dead = spawnSync(process.execPath, ['-e', ''], { encoding: 'utf8' }).pid;
  writeFileSync(join(dir, 'slot-0.json'), JSON.stringify({ pid: dead, token: 'old', gate: 'crashed' }));
  const mine = await acquireSlot({ dir, limit: 1, pollMs: 10, gate: 'a', root: 'wt' });
  assert.equal(mine.queuedMs, 0, 'a dead owner must not queue anyone');
  // Someone else takes over this slot (e.g. after we were reclaimed while paused).
  writeFileSync(join(dir, 'slot-0.json'), JSON.stringify({ pid: process.pid, token: 'newer', gate: 'b' }));
  mine.release();
  assert.equal(JSON.parse(readFileSync(join(dir, 'slot-0.json'), 'utf8')).token, 'newer');
});
test('the heavy-gate limit defaults to two and rejects nonsense values', () => {
  assert.equal(heavyGateLimit({}), 2);
  assert.equal(heavyGateLimit({ BUILDMESH_HEAVY_GATE_LIMIT: '3' }), 3);
  for (const bad of ['0', '-1', '1.5', 'many', '']) assert.equal(heavyGateLimit({ BUILDMESH_HEAVY_GATE_LIMIT: bad }), 2, bad);
});
test('separate processes never hold more heavy-gate slots than the limit', async t => {
  const dir = slotsDir(t);
  const marks = mkdtempSync(join(tmpdir(), 'buildmesh-marks-'));
  t.after(() => rmSync(marks, { recursive: true, force: true }));
  const lanes = pathToFileURL(join(root, 'scripts/harness-lanes.mjs')).href;
  // Each child is a stand-in for a worktree's heavy gate: it counts the markers
  // present while it holds a slot, so a leak above the limit shows as a count.
  const child = [
    "import { appendFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';",
    "import { join } from 'node:path';",
    `import { acquireSlot } from ${JSON.stringify(lanes)};`,
    "const slot = await acquireSlot({ dir: process.argv[1], limit: 2, pollMs: 15, gate: 'fake', root: 'wt' });",
    "const mark = join(process.argv[2], String(process.pid));",
    "writeFileSync(mark, '');",
    "appendFileSync(join(process.argv[2], 'counts.log'), readdirSync(process.argv[2]).filter(name => name !== 'counts.log').length + '\\n');",
    "await new Promise(done => setTimeout(done, 300));",
    "rmSync(mark);",
    "slot.release();",
  ].join('\n');
  const runs = Array.from({ length: 5 }, () => new Promise((resolve, reject) => {
    const proc = spawn(process.execPath, ['--input-type=module', '-e', child, dir, marks], { stdio: ['ignore', 'ignore', 'pipe'] });
    let stderr = '';
    proc.stderr.on('data', chunk => { stderr += chunk; });
    proc.on('close', code => code === 0 ? resolve() : reject(new Error(stderr)));
  }));
  await Promise.all(runs);
  const counts = readFileSync(join(marks, 'counts.log'), 'utf8').trim().split('\n').map(Number);
  assert.equal(counts.length, 5);
  assert.ok(Math.max(...counts) <= 2, `concurrent heavy gates: ${counts}`);
});

test('a slot freed while a gate queues goes to that gate, not to one that arrives later, even within one millisecond', async t => {
  t.mock.method(Date, 'now', () => 1_800_000_000_000);
  for (let round = 0; round < 20; round += 1) {
    const dir = mkdtempSync(join(tmpdir(), 'buildmesh-slot-order-'));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const options = { dir, limit: 1, root: 'wt', pollMs: 5 };
    const holder = await acquireSlot({ ...options, gate: 'holder' });
    const order = [];
    let markQueued;
    const queued = new Promise(done => { markQueued = done; });
    const waiter = acquireSlot({ ...options, gate: 'waiter', onQueued: () => markQueued() }).then(slot => { order.push('waiter'); return slot; });
    await queued;
    holder.release();
    const newcomer = acquireSlot({ ...options, gate: 'newcomer' }).then(slot => { order.push('newcomer'); return slot; });
    (await Promise.race([waiter, newcomer])).release();
    (await (order[0] === 'waiter' ? newcomer : waiter)).release();
    assert.deepEqual(order, ['waiter', 'newcomer'], `round ${round}`);
  }
});

test('a queue ticket left by a process that died does not hold the line', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'buildmesh-slot-dead-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  mkdirSync(join(dir, 'queue'));
  writeFileSync(join(dir, 'queue', `${'0'.repeat(15)}-dead.json`), JSON.stringify({ pid: 2 ** 22 + 7, token: 'dead' }));
  const slot = await acquireSlot({ dir, limit: 1, root: 'wt', pollMs: 5, gate: 'live' });
  slot.release();
  assert.deepEqual(readdirSync(join(dir, 'queue')), []);
});

function writeReceipt(fixture, overrides = {}) {
  fixture.put('.harness/receipt.json', JSON.stringify({
    startedAt: '2026-01-01T00:00:00.000Z', finishedAt: '2026-01-01T00:05:00.000Z', durationMs: 300000, outcome: 'PASS',
    gatePlan: [{ id: 'a' }, { id: 'b' }, { id: 'c' }], gates: [{ id: 'a', outcome: 'PASS' }, { id: 'b', outcome: 'PASS' }, { id: 'c', outcome: 'PASS' }], ...overrides,
  }));
}
const spawnWait = (fixture, ...args) => new Promise(resolve => {
  const proc = spawn(process.execPath, [script, 'wait', ...args], { cwd: fixture.cwd, stdio: ['ignore', 'pipe', 'pipe'] });
  let stdout = '';
  proc.stdout.on('data', chunk => { stdout += chunk; });
  proc.on('close', status => resolve({ status, stdout }));
});
test('wait reports a finished PASS receipt and exits 0', t => {
  const fixture = repo(t);
  writeReceipt(fixture);
  const result = fixture.cli('wait');
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /^PASS: 3\/3 gates in 300s\. Receipt: \.harness\/receipt\.json/);
});
test('wait on FAIL names the failed gates with their logs in at most 30 lines and exits 1', async t => {
  const fixture = repo(t);
  const gates = Array.from({ length: 20 }, (_, index) => ({ id: `gate-${index}`, outcome: 'FAIL', reason: `broke\n${'x'.repeat(2000)}`, log: `.harness/logs/${index}.log` }));
  writeReceipt(fixture, { outcome: 'FAIL', gates, gatePlan: gates.map(({ id }) => ({ id })) });
  const summary = await waitForVerify(fixture.cwd, { graceMs: 0 });
  assert.equal(summary.outcome, 'FAIL');
  assert.ok(summary.lines.length <= 30, `${summary.lines.length} lines`);
  assert.ok(summary.lines.every(line => line.length < 400));
  assert.match(summary.lines.join('\n'), /FAIL gate-0: broke/);
  assert.match(summary.lines.join('\n'), /\.harness\/logs\/0\.log/);
  assert.match(summary.lines.at(-1), /\+12 more/);
  assert.equal(fixture.cli('wait').status, 1);
});
test('wait blocks while a verify holds the lock, then reports the receipt that verify wrote', async t => {
  const fixture = repo(t);
  writeReceipt(fixture, { startedAt: '2020-01-01T00:00:00.000Z', outcome: 'PASS' });
  fixture.put('.harness/lock', JSON.stringify({ pid: process.pid, action: 'verify', startedAt: '2026-06-01T00:00:00.000Z' }));
  const waiting = spawnWait(fixture, '--max-seconds', '30');
  await new Promise(done => setTimeout(done, 1500));
  // The old green receipt must not be reported while the run is still going.
  writeReceipt(fixture, { startedAt: '2026-06-01T00:00:01.000Z', outcome: 'FAIL', gates: [{ id: 'a', outcome: 'FAIL', reason: 'broke', log: '.harness/logs/a.log' }] });
  unlinkSync(join(fixture.cwd, '.harness/lock'));
  const result = await waiting;
  assert.equal(result.status, 1, result.stdout);
  assert.match(result.stdout, /FAIL a: broke/);
});
test('wait times out with exit 124 and the gates finished so far while the run is still going', t => {
  const fixture = repo(t);
  writeReceipt(fixture, { finishedAt: undefined, outcome: 'BLOCKED', gates: [{ id: 'a', outcome: 'PASS' }] });
  fixture.put('.harness/lock', JSON.stringify({ pid: process.pid, action: 'verify', startedAt: '2020-01-01T00:00:00.000Z' }));
  const result = fixture.cli('wait', '--max-seconds', '1');
  assert.equal(result.status, 124, result.stderr);
  assert.match(result.stdout, /^TIMEOUT: still running after \d+s.*a:PASS.*wait again/);
});
test('wait never reports a stale or missing result as success', async t => {
  const fixture = repo(t);
  assert.equal((await waitForVerify(fixture.cwd, { graceMs: 0 })).outcome, 'BLOCKED');
  // A verify that was killed leaves an unfinished receipt and a dead owner's lock.
  writeReceipt(fixture, { finishedAt: undefined, outcome: 'BLOCKED' });
  const dead = spawnSync(process.execPath, ['-e', ''], { encoding: 'utf8' }).pid;
  fixture.put('.harness/lock', JSON.stringify({ pid: dead, action: 'verify', startedAt: '2026-01-01T00:00:00.000Z' }));
  const interrupted = await waitForVerify(fixture.cwd, { graceMs: 0 });
  assert.equal(interrupted.outcome, 'BLOCKED');
  assert.match(interrupted.lines[0], /never finished/);
  // A verify that ended before it wrote any receipt leaves the previous run's PASS.
  writeReceipt(fixture, { startedAt: '2020-01-01T00:00:00.000Z' });
  const stale = await waitForVerify(fixture.cwd, { graceMs: 0 });
  assert.equal(stale.outcome, 'BLOCKED');
  assert.match(stale.lines[0], /without writing a receipt/);
});
test('verify queues a heavy gate behind held machine-wide slots and runs it once one frees', async t => {
  const fixture = repo(t);
  installHarness(fixture);
  for (const path of ['scripts/check-agent-diff.mjs', 'scripts/check-docs.mjs', 'scripts/check-readme-drift.mjs', 'scripts/check-process-spawn-discipline.mjs']) fixture.put(path, 'process.exit(0);\n');
  fixture.put('.gitignore', '.harness/\n.task.json\nnode_modules/\n');
  fixture.put('node_modules/eslint/package.json', '{"version":"fixture"}');
  fixture.put('npm-cli.mjs', [
    'const script = process.argv[3];',
    "if (script.startsWith('test:')) console.log('# pass 1');",
  ].join('\n'));
  fixture.put('scripts/frontend-related-tests.mjs', "console.log('Tests  1 passed (1)');\n");
  const base = fixture.commit();
  fixture.put('src/owner.ts', 'export const owner = 2;\n');
  const slots = slotsDir(t);
  // Another worktree's heavy gate (a live process: this one) holds the only slot.
  writeFileSync(join(slots, 'slot-0.json'), JSON.stringify({ pid: process.pid, token: 'other-worktree', gate: 'rust-tests', root: 'elsewhere' }));
  const proc = spawn(process.execPath, [script, 'verify', '--base', base], { cwd: fixture.cwd, stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env, npm_execpath: join(fixture.cwd, 'npm-cli.mjs'), BUILDMESH_GATE_SLOTS_DIR: slots, BUILDMESH_HEAVY_GATE_LIMIT: '1' } });
  const watched = watchProcess(proc);
  t.after(async () => { if (proc.exitCode === null) proc.kill(); await watched.closed; });
  await watched.waitFor(/QUEUED frontend-tests/);
  assert.match(watched.output.stdout, /QUEUED frontend-tests: waiting for a heavy-gate slot \(limit 1; held by rust-tests in elsewhere\)/);
  assert.doesNotMatch(watched.output.stdout, /PASS frontend-tests/, 'the gate must not run while the slot is held');
  unlinkSync(join(slots, 'slot-0.json'));
  await watched.closed;
  const receipt = JSON.parse(readFileSync(join(fixture.cwd, '.harness/receipt.json')));
  const rows = Object.fromEntries(receipt.gates.map(row => [row.id, row]));
  assert.equal(rows['frontend-tests'].outcome, 'PASS', watched.output.stdout);
  assert.ok(rows['frontend-tests'].queuedMs > 0);
  assert.equal(rows['frontend-build'].outcome, 'PASS');
  // The receipt reads in plan order even though lanes finish in any order.
  const order = receipt.gates.map(row => row.id);
  assert.deepEqual(order, planGates(['src/owner.ts']).map(gate => gate.id).filter(id => order.includes(id)));
});

test('verify queues the infrastructure suite behind a held agent-test slot and runs it once one frees', async t => {
  const fixture = repo(t);
  // The suite's scheduling owner has to be in the fixture: the harness only
  // takes the agent-test slot for a repository that can run the suite.
  installHarness(fixture, ['scripts/agent-tests.mjs']);
  for (const path of ['scripts/check-agent-diff.mjs', 'scripts/check-docs.mjs', 'scripts/check-readme-drift.mjs', 'scripts/check-process-spawn-discipline.mjs']) fixture.put(path, 'process.exit(0);\n');
  fixture.put('.gitignore', '.harness/\n.task.json\nnode_modules/\n');
  fixture.put('node_modules/eslint/package.json', '{"version":"fixture"}');
  fixture.put('npm-cli.mjs', [
    'const script = process.argv[3];',
    "if (script === 'test') console.log('Tests  1 passed (1)');",
    // The gate that runs the suite is told the slot is already held, so the
    // suite never waits for a slot its own tree holds. Without that flag the
    // real runner would wait for itself, and the gate would run out of time;
    // here it exits with a status no gate treats as success.
    "else if (script === 'test:agent') { if (process.env.BUILDMESH_AGENT_TEST_SLOT !== 'held') process.exit(3); console.log('# pass 1'); }",
    "else if (script.startsWith('test:')) console.log('# pass 1');",
  ].join('\n'));
  const base = fixture.commit();
  // A path the infrastructure suite reads, so the plan includes the gate:
  // `src/**` is one of the paths that gate ignores.
  fixture.put('tests/agent-infra/owner.test.mjs', 'export const owner = 2;\n');
  const slots = slotsDir(t);
  // Another worktree's copy of the suite (a live process: this one) holds the
  // only slot.
  writeFileSync(join(slots, 'slot-0.json'), JSON.stringify({ pid: process.pid, token: 'other-worktree', gate: 'agent-tests', root: 'elsewhere' }));
  const env = { ...process.env, npm_execpath: join(fixture.cwd, 'npm-cli.mjs'), BUILDMESH_AGENT_TEST_SLOTS_DIR: slots, BUILDMESH_AGENT_TEST_LIMIT: '1' };
  // The harness under test is an independent caller, not a nested run, so it
  // must not inherit the flag that says the slot is already held.
  delete env.BUILDMESH_AGENT_TEST_SLOT;
  const proc = spawn(process.execPath, [script, 'verify', '--base', base], { cwd: fixture.cwd, stdio: ['ignore', 'pipe', 'pipe'], env });
  const watched = watchProcess(proc);
  t.after(async () => { if (proc.exitCode === null) proc.kill(); await watched.closed; });
  await watched.waitFor(/QUEUED agent-tests/);
  assert.match(watched.output.stdout, /QUEUED agent-tests: waiting for an infrastructure-suite slot \(limit 1; held by agent-tests in elsewhere\)/);
  assert.doesNotMatch(watched.output.stdout, /PASS agent-tests/, 'the suite must not run while the slot is held');
  unlinkSync(join(slots, 'slot-0.json'));
  await watched.closed;
  const receipt = JSON.parse(readFileSync(join(fixture.cwd, '.harness/receipt.json')));
  const rows = Object.fromEntries(receipt.gates.map(row => [row.id, row]));
  assert.equal(rows['agent-tests'].outcome, 'PASS', watched.output.stdout);
  assert.ok(rows['agent-tests'].queuedMs > 0, 'the gate must record that it waited');
});

// Fake gates append their id to an untracked log, so a test can tell which gates
// really ran. `ignores` is the same input declaration the real plan uses.
function fakeGates(fixture) {
  const log = join(fixture.cwd, '.harness/ran.log');
  const marker = name => {
    mkdirSync(join(fixture.cwd, '.harness'), { recursive: true });
    return join(fixture.cwd, '.harness', name);
  };
  const gate = (id, ignores, body = '') => ({
    id, minutes: FIXTURE_GATE_MINUTES, ...(ignores ? { ignores } : {}),
    command: ['node', '-e', `const fs=require('node:fs');fs.appendFileSync(${JSON.stringify(log)},${JSON.stringify(`${id}\n`)});${body}`],
  });
  const failWhen = name => `if(fs.existsSync(${JSON.stringify(marker(name))}))process.exit(1);`;
  const mutateWhen = name => `if(fs.existsSync(${JSON.stringify(marker(name))}))fs.writeFileSync(${JSON.stringify(join(fixture.cwd, 'src/owner.ts'))},'export const owner = 999;\\n');`;
  const ran = () => {
    const lines = existsSync(log) ? readFileSync(log, 'utf8').split('\n').filter(Boolean) : [];
    rmSync(log, { force: true });
    return lines;
  };
  return { gate, failWhen, mutateWhen, ran, marker };
}
const rows = receipt => Object.fromEntries(receipt.gates.map(row => [row.id, row]));

test('a passed gate is reused until a file it reads changes, not until anything changes', async t => {
  const fixture = repo(t);
  const { gate, ran } = fakeGates(fixture);
  const plan = () => [gate('frontend-fake', ['^src-tauri/', '^docs/']), gate('rust-fake', ['^src/', '^docs/']), gate('docs-fake')];
  const run = () => verify(fixture.cwd, { base: fixture.base, plan });
  const first = await run();
  assert.equal(first.outcome, 'PASS');
  assert.deepEqual(ran(), ['frontend-fake', 'rust-fake', 'docs-fake']);
  assert.ok(first.gates.every(row => !row.cached && /^[0-9a-f]{64}$/.test(row.inputs)));

  // A Rust-only edit re-runs the Rust gate and the whole-tree gate; the frontend gate is cached against the same hash.
  fixture.put('src-tauri/src/secret_scrubber.rs', 'pub fn scrub() {}\n');
  const rust = await run();
  assert.deepEqual(ran(), ['rust-fake', 'docs-fake']);
  assert.equal(rust.outcome, 'PASS');
  assert.equal(rows(rust)['frontend-fake'].cached, true);
  assert.equal(rows(rust)['frontend-fake'].inputs, rows(first)['frontend-fake'].inputs);
  assert.notEqual(rows(rust)['rust-fake'].inputs, rows(first)['rust-fake'].inputs);

  // A docs-only edit re-runs only the gate that reads docs.
  fixture.put('docs/page.md', '# Page\n');
  const docs = await run();
  assert.deepEqual(ran(), ['docs-fake']);
  assert.deepEqual(docs.gates.map(row => !!row.cached), [true, true, false]);

  // A frontend edit re-runs the frontend gate and leaves the Rust gate cached.
  fixture.put('src/owner.ts', 'export const owner = 2;\n');
  await run();
  assert.deepEqual(ran(), ['frontend-fake', 'docs-fake']);

  // Nothing changed: everything is cached, and committing does not invalidate the gates that never read the index or HEAD.
  assert.equal((await run()).gates.every(row => row.cached), true);
  assert.deepEqual(ran(), []);
  fixture.commit();
  await run();
  assert.deepEqual(ran(), ['docs-fake']);
});

test('verify prints the self-review prompts before the gates and a trailer when they flagged something', async t => {
  const fixture = repo(t);
  const { gate } = fakeGates(fixture);
  fixture.put('docs/note.md', 'Nothing here can ever go wrong.\n');
  const plan = () => [gate('docs-fake', ['^src/'])];
  const lines = [];
  t.mock.method(console, 'log', (...args) => { lines.push(args.join(' ')); });

  // A substituted plan is a test double: it does not pay for a git scan it did not ask for.
  await verify(fixture.cwd, { base: fixture.base, plan });
  assert.equal(lines.some(line => /Self-review prompts/.test(line)), false);

  lines.length = 0;
  await verify(fixture.cwd, { base: fixture.base, plan, selfReview: true });
  const text = lines.join('\n');
  assert.match(text, /Self-review prompts \(advisory/);
  assert.match(text, /docs\/note\.md:1/);
  assert.ok(text.indexOf('Self-review prompts (advisory') < text.indexOf('PASS docs-fake'), 'prompts come before the gate rows');
  assert.match(lines.at(-1), /Self-review prompts above flagged 1 item\b/);

  // An agent that ran verify in the background only reads `wait`'s summary, so the flags must reach it too.
  const summary = (await waitForVerify(fixture.cwd, { graceMs: 0 })).lines.join('\n');
  assert.match(summary, /^PASS: 1\/1 gates/);
  assert.match(summary, new RegExp(`Self-review prompts flagged 1 item.*npm run self-review -- --base ${fixture.base.slice(0, 8)}`));
});

test('verify keeps going when the self-review prompts cannot be produced', async t => {
  const fixture = repo(t);
  const { gate } = fakeGates(fixture);
  const lines = [];
  t.mock.method(console, 'log', (...args) => { lines.push(args.join(' ')); });
  const receipt = await verify(fixture.cwd, { base: fixture.base, plan: () => [gate('docs-fake')], selfReview: () => { throw new Error('boom'); } });
  assert.equal(receipt.outcome, 'PASS');
  assert.ok(lines.some(line => /Self-review prompts unavailable: boom/.test(line)));
});

test('a failed attempt keeps the gates it passed across attempts', async t => {
  const fixture = repo(t);
  const { gate, failWhen, ran, marker } = fakeGates(fixture);
  const plan = () => [gate('first', ['^docs/']), gate('flaky', ['^docs/'], failWhen('fail')), gate('last', ['^docs/'])];
  const run = () => verify(fixture.cwd, { base: fixture.base, plan });
  writeFileSync(marker('fail'), '');
  const failed = await run();
  assert.equal(failed.outcome, 'FAIL');
  assert.deepEqual(ran(), ['first', 'flaky']);
  rmSync(marker('fail'));
  const recovered = await run();
  assert.equal(recovered.outcome, 'PASS');
  // `first` kept its PASS across the failed attempt; the gates after the failure had never run.
  assert.deepEqual(ran(), ['flaky', 'last']);
  assert.equal(rows(recovered).first.cached, true);
});

test('reuse is keyed on the toolchain and the gate definition, not on the task, and a corrupt cache only costs time', async t => {
  const fixture = repo(t);
  const { gate, ran } = fakeGates(fixture);
  let plan = () => [gate('scoped', ['^docs/'])];
  const run = () => verify(fixture.cwd, { base: fixture.base, plan });
  const cache = join(fixture.cwd, '.harness/gate-cache.json');
  await run();
  ran();
  await run();
  assert.deepEqual(ran(), [], 'identical inputs are reused');

  // Same files, different toolchain environment: the PASS no longer applies.
  const before = process.env.RUSTFLAGS;
  t.after(() => { if (before === undefined) delete process.env.RUSTFLAGS; else process.env.RUSTFLAGS = before; });
  process.env.RUSTFLAGS = '-D warnings';
  await run();
  assert.deepEqual(ran(), ['scoped']);
  await run();
  assert.deepEqual(ran(), []);

  // Same files, edited gate definition (here: its input list) never reuses a PASS from the old definition.
  plan = () => [gate('scoped', ['^docs/', '^android/'])];
  await run();
  assert.deepEqual(ran(), ['scoped']);

  writeFileSync(cache, JSON.stringify({ ...JSON.parse(readFileSync(cache, 'utf8')), taskId: 'some-other-task' }));
  await run();
  assert.deepEqual(ran(), []);

  writeFileSync(cache, 'not json');
  assert.equal((await run()).outcome, 'PASS');
  assert.deepEqual(ran(), ['scoped']);
});

function twoWorktrees(t) {
  const first = repo(t);
  const store = mkdtempSync(join(tmpdir(), 'buildmesh-gate-store-'));
  const elsewhere = mkdtempSync(join(tmpdir(), 'buildmesh-harness-worktree-'));
  t.after(() => { for (const dir of [store, elsewhere]) rmSync(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 }); });
  const second = join(elsewhere, 'second');
  first.git('worktree', 'add', '-q', '--detach', second, 'HEAD');
  const log = join(store, 'ran.log');
  const gate = (id, extra = {}, body = '') => ({
    id, minutes: FIXTURE_GATE_MINUTES, ignores: ['^docs/'], ...extra,
    command: ['node', '-e', `const fs=require('node:fs');fs.appendFileSync(${JSON.stringify(log)},${JSON.stringify(`${id}\n`)});${body}`],
  });
  const ran = () => {
    const lines = existsSync(log) ? readFileSync(log, 'utf8').split('\n').filter(Boolean) : [];
    rmSync(log, { force: true });
    return lines;
  };
  return { first, second, store: join(store, 'results'), gate, ran };
}

test('a PASS is reused by another worktree over the same inputs, and only there', async t => {
  const { first, second, store, gate, ran } = twoWorktrees(t);
  const plan = () => [gate('pure'), gate('builder', { writes: 'dist/' }), gate('whole-tree', { ignores: undefined })];
  const earned = await verify(first.cwd, { base: first.base, plan, gateCache: store });
  assert.equal(earned.outcome, 'PASS');
  assert.deepEqual(ran(), ['pure', 'builder', 'whole-tree']);

  const lines = [];
  t.mock.method(console, 'log', (...args) => { lines.push(args.join(' ')); });
  const reused = await verify(second, { base: first.base, plan, gateCache: store });
  assert.equal(reused.outcome, 'PASS');
  assert.deepEqual(ran(), ['builder']);
  assert.equal(rows(reused).pure.cached, true);
  assert.equal(rows(reused).pure.inputs, rows(earned).pure.inputs);
  assert.equal(rows(reused)['whole-tree'].cached, true);
  assert.notEqual(rows(reused).builder.cached, true);
  assert.ok(lines.some(line => line.startsWith('PASS pure (cached') && line.includes(`verified in ${first.cwd}`)), lines.join('\n'));

  writeFileSync(join(second, 'src/owner.ts'), 'export const owner = 2;\n');
  await verify(second, { base: first.base, plan, gateCache: store });
  assert.deepEqual(ran(), ['pure', 'builder', 'whole-tree']);

  writeFileSync(join(first.cwd, 'src/owner.ts'), 'export const owner = 2;\n');
  await verify(first.cwd, { base: first.base, plan, gateCache: null });
  assert.deepEqual(ran(), ['pure', 'builder', 'whole-tree']);
});

test('a shared PASS brings its whole export and is refused when the stored export is not the one that passed', t => {
  const dir = mkdtempSync(join(tmpdir(), 'buildmesh-gate-store-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const exported = join(dir, 'exported');
  mkdirSync(join(exported, 'nested'), { recursive: true });
  writeFileSync(join(exported, 'A.ts'), 'a');
  writeFileSync(join(exported, 'nested', 'B.ts'), 'b');
  const store = join(dir, 'store');
  const row = { id: 'rust-tests', outcome: 'PASS', inputs: 'abc123' };
  assert.equal(writeSharedGate(store, row, { root: 'elsewhere', artifacts: exported, key: 'key1' }), true);
  assert.equal(readSharedGate(store, 'rust-tests', 'abc123'), null, 'the entry lives under its own key');
  const shared = readSharedGate(store, 'rust-tests', 'abc123', 'key1');
  assert.equal(shared.artifactDigest, artifactDigest(exported));

  const partial = join(dir, 'partial');
  mkdirSync(partial);
  writeFileSync(join(partial, 'A.ts'), 'stale');
  writeFileSync(join(partial, 'Leftover.ts'), 'from a killed run');
  assert.equal(restoreSharedArtifacts(store, shared, partial, 'key1'), true);
  assert.deepEqual(readdirSync(partial, { recursive: true }).sort(), ['A.ts', 'nested', join('nested', 'B.ts')]);
  assert.equal(readFileSync(join(partial, 'A.ts'), 'utf8'), 'a');

  rmSync(join(store, 'rust-tests', 'key1.files', 'nested'), { recursive: true });
  assert.equal(restoreSharedArtifacts(store, shared, partial, 'key1'), false);
  assert.equal(existsSync(partial), false, 'a mismatched export is not left for binding-drift');
  assert.equal(restoreSharedArtifacts(store, { ...shared, artifactDigest: undefined }, partial, 'key1'), false);
  assert.equal(sharedKeyFor({ id: 'lint' }, 'abc123', () => { throw new Error('not probed'); }), 'abc123');
  assert.equal(sharedKeyFor({ id: 'rust-clippy', rust: true }, 'abc123', () => 'undetermined'), null);
  assert.equal(sharedKeyFor({ id: 'rust-tests', tests: 'rust' }, 'abc123', () => ''), null);
  assert.notEqual(sharedKeyFor({ id: 'rust-clippy', rust: true }, 'abc123', () => 'cargo 1.90.0'), sharedKeyFor({ id: 'rust-clippy', rust: true }, 'abc123', () => 'cargo 1.91.0'));
  const staged = join(store, 'rust-tests', 'key1.files.tmp-0a1b2c3d-0000-4000-8000-000000000000');
  mkdirSync(staged);
  pruneSharedGates(store, Date.now() + 2 * 60 * 60 * 1000);
  assert.equal(existsSync(staged), false);
  assert.equal(readSharedGate(store, 'rust-tests', 'abc123', 'key1')?.id, 'rust-tests');
  assert.equal(writeSharedGate(store, { ...row, id: '..' }, { root: 'elsewhere' }), true);
  assert.equal(existsSync(join(store, '_', 'abc123.json')), true);
});

test('a run whose sources moved publishes nothing, and neither does a gate that did not pass', async t => {
  const { first, second, store, gate, ran } = twoWorktrees(t);
  const mutate = `fs.writeFileSync(${JSON.stringify(join(first.cwd, 'src/owner.ts'))},'export const owner = 999;\\n');`;
  const moved = await verify(first.cwd, { base: first.base, plan: () => [gate('pure'), gate('mutator', {}, mutate)], gateCache: store });
  assert.equal(moved.outcome, 'FAIL');
  assert.match(moved.reason, /Source changed during verification/);
  ran();
  await verify(second, { base: first.base, plan: () => [gate('pure')], gateCache: store });
  assert.deepEqual(ran(), ['pure']);

  const failing = await verify(second, { base: first.base, plan: () => [gate('broken', {}, 'process.exit(1);')], gateCache: store });
  assert.equal(failing.outcome, 'FAIL');
  first.git('checkout', '-q', '--', 'src/owner.ts');
  ran();
  await verify(first.cwd, { base: first.base, plan: () => [gate('broken', {}, 'process.exit(1);')], gateCache: store });
  assert.deepEqual(ran(), ['broken']);
});

test('a source change during verification fails the attempt and nothing it passed is reused', async t => {
  const fixture = repo(t);
  const { gate, mutateWhen, ran, marker } = fakeGates(fixture);
  const plan = () => [gate('reads-src', ['^docs/']), gate('mutator', ['^docs/'], mutateWhen('mutate'))];
  const run = () => verify(fixture.cwd, { base: fixture.base, plan });
  writeFileSync(marker('mutate'), '');
  const mutated = await run();
  assert.equal(mutated.outcome, 'FAIL');
  assert.match(mutated.reason, /Source changed during verification/);
  assert.ok(mutated.gates.every(row => row.outcome === 'PASS'));
  ran();
  // The tree is back to what `reads-src` was keyed on, but it ran while the source was being rewritten.
  rmSync(marker('mutate'));
  fixture.put('src/owner.ts', 'export const owner = 1;\n');
  const clean = await run();
  assert.equal(clean.outcome, 'PASS');
  assert.deepEqual(ran(), ['reads-src', 'mutator']);
});

test('completion needs every gate PASS on the current tree, cached or fresh', t => {
  const fixture = repo(t);
  const task = fixture.start();
  const cachedReceipt = () => {
    passingReceipt(fixture, task);
    const receipt = JSON.parse(readFileSync(join(fixture.cwd, '.harness/receipt.json')));
    receipt.gates = receipt.gates.map(row => ({ ...row, cached: true, inputs: 'a'.repeat(64) }));
    fixture.put('.harness/receipt.json', JSON.stringify(receipt));
    return receipt;
  };
  cachedReceipt();
  assert.equal(completion(fixture.cwd).outcome, 'PASS');
  // A cached row still has to be PASS, and the receipt still has to list every planned gate.
  const failing = cachedReceipt();
  failing.gates[0].outcome = 'FAIL';
  failing.outcome = 'FAIL';
  fixture.put('.harness/receipt.json', JSON.stringify(failing));
  assert.equal(completion(fixture.cwd).outcome, 'FAIL');
  const partial = cachedReceipt();
  partial.gates.pop();
  fixture.put('.harness/receipt.json', JSON.stringify(partial));
  assert.match(completion(fixture.cwd).reason, /every required gate/);
  // Cached rows do not carry a receipt across an edit: the receipt itself is bound to the current tree.
  cachedReceipt();
  fixture.put('src/owner.ts', 'export const owner = 5;\n');
  assert.match(completion(fixture.cwd).reason, /stale/);
});

test('the real plan reuses frontend gates after a Rust-only edit and docs-only edits skip code gates', () => {
  const plan = planGates(['src/owner.ts', 'src-tauri/src/lib.rs']);
  const rerun = path => plan.filter(row => gateReads(row, path)).map(row => row.id);
  const frontend = ['frontend-build', 'bundle', 'bundle-composition', 'frontend-tests', 'browser-smoke'];
  const rust = ['rust-format', 'rust-clippy', 'rust-tests', 'binding-drift'];

  const rustOnly = rerun('src-tauri/src/secret_scrubber.rs');
  for (const id of [...rust, 'lint-comments']) assert.ok(rustOnly.includes(id), id);
  for (const id of [...frontend, 'lint', 'lint-fixtures', 'lint-tests']) assert.ok(!rustOnly.includes(id), `${id} must be reused after a Rust-only edit`);
  // A Rust source file is an input of docs-tests (git2-ownership walks every
  // src-tauri/src/**/*.rs) and of the repo-wide infrastructure gates, but not of
  // the scoped contract tests: no agent-infra, README or lint-fixture test reads
  // it, so a Rust-only edit now skips all four (#2221).
  for (const id of ['whitespace', 'staged-content', 'agent-rules', 'docs', 'readme', 'process-spawns', 'known-flakes', 'docs-tests']) assert.ok(rustOnly.includes(id), id);
  for (const id of ['agent-tests', 'readme-tests']) assert.ok(!rustOnly.includes(id), `${id} must be skipped after a Rust-only edit`);

  const docsOnly = rerun('docs/agents/development-harness.md');
  assert.deepEqual(docsOnly, ['whitespace', 'staged-content', 'agent-rules', 'docs', 'readme', 'process-spawns', 'known-flakes', 'docs-tests']);

  const frontendEdit = rerun('src/App.tsx');
  for (const id of frontend) assert.ok(frontendEdit.includes(id), id);
  for (const id of rust) assert.ok(!frontendEdit.includes(id), `${id} must be reused after a component edit`);
  for (const path of ['src/types/generated/Example.ts', 'src/components/Circuits/circuitVocabulary.ts', 'mobile/index.html']) {
    for (const id of rust) assert.ok(rerun(path).includes(id), `${path}: ${id}`);
  }
  // An unknown path is still read by every gate that has not proved otherwise,
  // so nothing that depends on the diff is skipped. The plan is itself scoped,
  // so this diff needs a path agent-tests reads for that gate to be in it.
  const withHarness = planGates(['scripts/harness.mjs', 'some-new-top-level-dir/file']);
  const unknown = withHarness.filter(row => gateReads(row, 'some-new-top-level-dir/file')).map(row => row.id);
  for (const id of ['whitespace', 'staged-content', 'agent-rules', 'docs', 'readme', 'process-spawns', 'known-flakes', 'docs-tests', 'agent-tests']) assert.ok(unknown.includes(id), id);
});

test('Vitest keeps re-running for the src-tauri files it reads, and every Rust gate shares one input list', () => {
  const plan = planGates(['src/owner.ts', 'src-tauri/src/lib.rs']);
  const byId = Object.fromEntries(plan.map(row => [row.id, row]));
  for (const path of ['src-tauri/Cargo.toml', 'src-tauri/Cargo.lock', 'src-tauri/tauri.conf.json', 'src-tauri/tauri.dev.conf.json', 'src-tauri/tauri.windows.conf.json', 'src-tauri/capabilities/default.json', 'src-tauri/src/lib.rs', 'src-tauri/src/commands/file_tree.rs', 'src-tauri/src/services/mod.rs', 'src-tauri/src/startup/mod.rs', 'src-tauri/src/http/routes/issues.rs', 'src-tauri/src/agent/provider/adapters/opencode_attention_plugin.js', 'docs/brand/b3-relay-icon.svg', 'src/types/generated/Example.ts']) {
    assert.ok(gateReads(byId['frontend-tests'], path), path);
  }
  for (const path of ['src-tauri/src/secret_scrubber.rs', 'src-tauri/src/db/mod.rs', 'src-tauri/tests/fixtures/transcripts/muse/muse_transcript.jsonl', 'docs/page.md']) {
    assert.ok(!gateReads(byId['frontend-tests'], path), path);
  }
  assert.ok(gateReads(byId['frontend-build'], 'package.json') && gateReads(byId['frontend-build'], 'vite.config.ts'));
  for (const path of ['src/types/generated/Example.ts', 'mobile/index.html', 'package-lock.json', 'src-tauri/tests/fixtures/x.json', 'scripts/rust-test-shards.mjs']) {
    assert.ok(gateReads(byId['rust-tests'], path), path);
  }
  const rustInputs = ['rust-format', 'rust-clippy', 'rust-tests', 'binding-drift'].map(id => JSON.stringify(byId[id].ignores));
  assert.equal(new Set(rustInputs).size, 1, 'binding-drift must never be reused while rust-tests re-runs');
  assert.ok(rustInputs[0] !== undefined);
  // Gates the audit did not cover keep reading the whole tree. readme-tests,
  // lint-tests and lint-fixtures were audited and now declare their real inputs
  // so a change they cannot be affected by skips them (#2221); docs-tests reads
  // all of docs/** plus every src-tauri/src/**/*.rs, so it stays whole-tree.
  for (const id of ['whitespace', 'staged-content', 'agent-rules', 'docs', 'readme', 'process-spawns', 'known-flakes', 'docs-tests']) assert.equal(byId[id].ignores, undefined, id);
  // This diff reads none of their inputs, so they are absent from the plan; check
  // the declarations themselves on a plan that does contain them.
  for (const id of ['agent-tests', 'readme-tests', 'lint-tests', 'lint-fixtures']) assert.equal(byId[id], undefined, id);
  const fullPlan = Object.fromEntries(planGates(['src/owner.ts'], { full: true }).map(row => [row.id, row]));
  for (const id of ['agent-tests', 'readme-tests', 'lint-tests', 'lint-fixtures']) assert.ok(Array.isArray(fullPlan[id]?.ignores) && fullPlan[id].ignores.length, `${id} must declare its inputs`);
});

test('a scoped contract-test gate joins the plan exactly when a changed path is one of its inputs', () => {
  // The mapping is the issue's acceptance criterion: each contract-test gate is
  // selected by the paths it reads, so an unaffected change never pays for it.
  const selected = paths => planGates(paths).map(gate => gate.id);
  const scoped = ['agent-tests', 'readme-tests', 'lint-tests', 'lint-fixtures'];

  for (const path of ['tests/unit/example.test.ts', 'tests/integration/x.test.tsx', 'tests/e2e/smoke.spec.ts', 'tests/setup/vitest.setup.ts']) {
    const ids = selected([path]);
    assert.ok(!ids.includes('agent-tests'), `agent-tests must be skipped for ${path}`);
    assert.ok(ids.includes('docs-tests'), `docs-tests must run for ${path}`);
  }
  const scripts = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')).scripts;
  assert.ok(scripts['test:docs'].split(' ').includes('tests/agent-infra/product-test-contracts.test.mjs'));
  assert.ok(!scripts['test:agent'].includes('product-test-contracts'));
  for (const path of ['scripts/harness.mjs', 'tests/agent-infra/harness.test.mjs', 'tests/unit/helpers/pullRequestFeed.ts', '.github/workflows/verify.yml', 'package.json', 'docs/agents/self-review.md']) {
    const ids = selected([path]);
    assert.ok(ids.includes('agent-tests'), `agent-tests must run for ${path}`);
  }
  for (const path of ['README.md', 'src/types/generated/Provider.ts', 'src/types/generated/HarnessCapabilitiesTable.json']) {
    assert.ok(selected([path]).includes('readme-tests'), `readme-tests must run for ${path}`);
  }
  for (const path of ['eslint.config.js', 'tests/lint-fixtures/conditional-hook.tsx', 'tests/lint-fixtures/missing-deps.tsx']) {
    const ids = selected([path]);
    for (const id of ['lint-tests', 'lint-fixtures']) assert.ok(ids.includes(id), `${id} must run for ${path}`);
  }

  // Paths none of them read, so all four are skipped.
  for (const path of ['src/App.tsx', 'src-tauri/src/db/mod.rs', 'docs/agents/engineering.md']) {
    const ids = selected([path]);
    for (const id of scoped) assert.ok(!ids.includes(id), `${id} must be skipped for ${path}`);
  }

  // docs-tests reads all of docs/** and every src-tauri/src/**/*.rs (git2-ownership),
  // so it survives every one of those changes while the others do not.
  for (const path of ['docs/page.md', 'src-tauri/src/db/mod.rs', 'src/App.tsx']) {
    assert.ok(selected([path]).includes('docs-tests'), `docs-tests must run for ${path}`);
  }

  // A contract-test gate always reads its own implementation and its own test
  // file — those two files ARE the gate. Auditing only the repo files a suite
  // opens at runtime drops them, and then a change to either skips the suite
  // that would have caught it (review of PR #2232).
  const selfOwned = [
    ['scripts/check-readme-drift.mjs', 'readme-tests'],
    ['tests/agent-infra/check-readme-drift.test.mjs', 'readme-tests'],
    ['scripts/check-eslint-fixtures.mjs', 'lint-tests'],
    ['tests/agent-infra/check-eslint-fixtures.test.mjs', 'lint-tests'],
    ['scripts/check-eslint-fixtures.mjs', 'lint-fixtures'],
    ['tests/agent-infra/check-eslint-fixtures.test.mjs', 'lint-fixtures'],
  ];
  for (const [path, id] of selfOwned) {
    assert.ok(selected([path]).includes(id), `${id} must run when its own source or test file changes (${path})`);
  }

  // --full and an empty diff run the whole plan rather than a narrowed list.
  const full = planGates(['src/App.tsx'], { full: true }).map(gate => gate.id);
  for (const id of scoped) assert.ok(full.includes(id), `--full must include ${id}`);
  for (const id of scoped) assert.ok(planGates([]).map(gate => gate.id).includes(id), `an empty diff must include ${id}`);
});

test('the scoped check maps each changed-file category to its own command', () => {
  const commands = (paths) => planChecks(paths).checks.map(gate => [gate.id, gate.command.join(' ')]);
  // Agent rules run for every diff; lint and tsc follow the hook's own rules.
  for (const [id, command] of commands(['src/App.tsx'])) {
    if (id === 'fast-agent-rules') assert.equal(command, 'node scripts/check-agent-diff.mjs --base $BASE');
  }
  assert.deepEqual(fastGates(['README.md']).map(gate => gate.id), ['fast-agent-rules'], 'a docs-only diff has no lintable source and no tsc input');

  // Frontend source selects Vitest against the diff, not the whole suite.
  assert.ok(frontendInScope(['src/App.tsx', 'tests/unit/x.test.ts']));
  const frontend = commands(['src/App.tsx']).find(([id]) => id === 'check-frontend-tests');
  assert.equal(frontend[1], 'node node_modules/vitest/vitest.mjs run --changed $BASE --passWithNoTests');
  // An unknown path is 'both' to the plan but selects nothing here: starting
  // Vitest for a diff no frontend test imports would only fail on passWithNoTests.
  assert.equal(frontendInScope(['scripts/whatever.mjs', '.github/workflows/ci.yml']), false);
  // `categorisePath` calls every tests/ path 'frontend', so using it here made
  // agent-infra, e2e and lint-fixture edits start Vitest and select nothing
  // (review of PR #2232). Only the trees Vitest runs over select it.
  for (const path of ['tests/agent-infra/harness.test.mjs', 'tests/e2e/app-launch.spec.ts', 'tests/lint-fixtures/missing-deps.tsx', 'android/app/build.gradle.kts']) {
    assert.equal(frontendInScope([path]), false, `${path} must not start Vitest`);
    assert.equal(planChecks([path]).checks.some(gate => gate.id === 'check-frontend-tests'), false, path);
  }
  for (const path of ['src/App.tsx', 'src/types/generated/Provider.ts', 'tests/unit/example.test.ts', 'tests/integration/x.test.ts', 'tests/setup/vitest.setup.ts', 'public/icon.svg', 'vitest.config.ts', 'docs/brand/mark.svg']) {
    assert.equal(frontendInScope([path]), true, `${path} must select Vitest`);
  }

  // Each changed Rust module gets its own filtered --lib run.
  assert.deepEqual(rustScope(['src-tauri/src/db/mod.rs', 'src-tauri/src/env/host_path.rs', 'src-tauri/src/services/mod.rs']), {
    modules: ['db', 'env::host_path', 'services'], whole: false, unscoped: [],
  });
  const rust = commands(['src-tauri/src/db/mod.rs']);
  assert.deepEqual(rust.find(([id]) => id === 'check-rust-1'), ['check-rust-1', 'cargo test --lib db::']);

  // A deleted or moved Rust file has no module left to select: its filter
  // would match no test, and the strict zero-test rule would fail the gate
  // on a module that is gone. The new path of a move carries the coverage.
  const gone = path => path !== 'src-tauri/src/db/gone.rs';
  assert.deepEqual(
    rustScope(['src-tauri/src/db/gone.rs'], { exists: gone }),
    { modules: [], whole: false, unscoped: [] },
    'a deleted Rust path must select nothing',
  );
  assert.deepEqual(
    rustScope(['src-tauri/src/db/gone.rs', 'src-tauri/src/db/mod.rs'], { exists: gone }),
    { modules: ['db'], whole: false, unscoped: [] },
    'a moved file keeps the coverage of its new path',
  );

  // The crate root, a manifest and an integration test cannot narrow, so the
  // whole lib suite runs and the unscoped paths are reported.
  for (const path of ['src-tauri/src/lib.rs', 'src-tauri/src/main.rs', 'src-tauri/Cargo.toml', 'src-tauri/build.rs', 'Cargo.lock', 'src-tauri/tests/command.rs']) {
    const scope = rustScope([path]);
    assert.equal(scope.whole, true, `${path} must not narrow`);
    assert.deepEqual(scope.modules, [], path);
  }
  assert.deepEqual(commands(['src-tauri/Cargo.toml']).find(([id]) => id === 'check-rust-tests'), ['check-rust-tests', 'cargo test --lib']);

  // A docs-only diff selects neither suite.
  assert.deepEqual(commands(['docs/agents/engineering.md']).map(([id]) => id), ['fast-agent-rules']);
});

test('only the scoped Vitest check tolerates an empty selection', () => {
  // `vitest --changed` matching nothing is a normal answer, but a required gate
  // that executed nothing is a failure — so the exemption is declared per gate
  // and never reaches npm run verify.
  const vitest = planChecks(['src/App.tsx']).checks.find(gate => gate.id === 'check-frontend-tests');
  assert.equal(vitest.emptyOk, true);
  assert.equal(planChecks(['docs/page.md']).checks.some(gate => gate.emptyOk), false);
  for (const gate of planGates(['src/App.tsx'], { full: true })) assert.equal(gate.emptyOk, undefined, gate.id);

  // The Rust module checks keep the strict rule: a filter that matches no test
  // usually means the module mapping is wrong, so it must not pass quietly.
  const rust = planChecks(['src-tauri/src/db/mod.rs']).checks.find(gate => gate.id === 'check-rust-1');
  assert.equal(rust.tests, 'rust');
  assert.equal(rust.emptyOk, undefined);
});

test('the scoped check rejects --full rather than reporting a narrow run as the whole plan', t => {
  const fixture = repo(t);
  const blocked = fixture.cli('check', '--base', fixture.base, '--full');
  assert.equal(blocked.status, 2);
  assert.match(blocked.stderr, /--full expands npm run verify/);
});

test('a Rust file attached with #[path] selects the module that owns it', () => {
  const routes = rustPathModules(root);
  const moduleFor = path => rustModule(path, routes);
  // A plain path walk would map src/git/mesh_health_tests.rs to
  // `git::mesh_health_tests`, which matches no test: the module is declared
  // inside git/health.rs, so its tests run under `git::health::mesh_health_tests`.
  assert.equal(moduleFor('src-tauri/src/git/mesh_health_tests.rs'), 'git::health::mesh_health_tests');
  assert.equal(moduleFor('src-tauri/src/git/fetch_origin_tests.rs'), 'git::sync::fetch_origin_tests');
  assert.equal(moduleFor('src-tauri/src/commands/prune_tests.rs'), 'commands::prune::prune_tests');
  assert.equal(moduleFor('src-tauri/src/commands/file_tree_tests.rs'), 'commands::file_tree::file_tree_tests');
  assert.equal(moduleFor('src-tauri/src/services/legacy_retirement/retirement_crash_tests.rs'), 'services::legacy_retirement::retirement_crash_tests');
  assert.equal(moduleFor('src-tauri/src/agent/terminal_input.rs'), 'agent::process::terminal_input');
  assert.equal(moduleFor('src-tauri/src/agent/prompt_delivery_tests.rs'), 'agent::prompt_delivery::tests');
  assert.equal(moduleFor('src-tauri/src/agent/prompt_delivery/prefill_tests.rs'), 'agent::prompt_delivery::prefill_tests');
  assert.equal(moduleFor('src-tauri/src/agent/prompt_delivery/operation_tests.rs'), 'agent::prompt_delivery::operation_tests');
  assert.equal(moduleFor('src-tauri/src/agent/prompt_delivery/conpty_tests.rs'), 'agent::prompt_delivery');
  assert.equal(moduleFor('src-tauri/src/agent/prompt_delivery/observation.rs'), 'agent::prompt_delivery');
  assert.equal(moduleFor('src-tauri/src/agent/spawn/startup_prompt.rs'), 'agent::prompt_delivery');
  // A production file whose tests live in a sibling `<stem>_tests` module the
  // PARENT declares: a plain path walk maps it to a module that holds no
  // tests, so the filter would select zero and the strict zero-test rule
  // would report a failure that carries no information about the code.
  assert.equal(moduleFor('src-tauri/src/db/warm_pool.rs'), 'db::warm_pool_tests');
  assert.equal(moduleFor('src-tauri/src/agent/spawn/provision.rs'), 'agent::spawn::provision_tests');
  assert.equal(moduleFor('src-tauri/src/agent/spawn/prepare.rs'), 'agent::spawn::prepare_tests');
  // The siblings of that shape, so an edit to one of these files does not
  // leave the scoped check with a filter that selects zero tests.
  assert.equal(moduleFor('src-tauri/src/agent/spawn/command.rs'), 'agent::spawn::command_tests');
  assert.equal(moduleFor('src-tauri/src/agent/spawn/orchestrator.rs'), 'agent::spawn::orchestrator_tests');
  assert.equal(moduleFor('src-tauri/src/agent/spawn/preflight.rs'), 'agent::spawn::preflight_tests');
  assert.equal(moduleFor('src-tauri/src/agent/spawn/reader.rs'), 'agent::spawn::reader_tests');
  assert.equal(moduleFor('src-tauri/src/agent/spawn/streams.rs'), 'agent::spawn::streams_tests');
  assert.equal(moduleFor('src-tauri/src/commands/mesh.rs'), 'commands::mesh_tests');
  assert.equal(moduleFor('src-tauri/src/companion/runner.rs'), 'companion');
  assert.equal(moduleFor('src-tauri/src/companion/tools.rs'), 'companion::tests');
  assert.equal(moduleFor('src-tauri/src/db/circuit/operator_push.rs'), 'db::circuit::operator_push_tests');
  // Files whose tests live in a suite that covers a whole subtree: the suite
  // is declared by an ancestor, so a path walk maps them to a module that
  // holds no tests of its own.
  assert.equal(moduleFor('src-tauri/src/db/circuit/queue.rs'), 'db::circuit_tests');
  // Recovery owns new tests and keeps its historical sibling corpus.
  assert.equal(moduleFor('src-tauri/src/db/circuit/recovery.rs'), 'db');
  assert.equal(moduleFor('src-tauri/src/services/circuit_worker/admission.rs'), 'services::circuit_worker::tests');
  assert.equal(moduleFor('src-tauri/src/services/circuit_worker/restart.rs'), 'services::circuit_worker::tests');
  assert.equal(moduleFor('src-tauri/src/db/create_operation.rs'), 'db::create_operation_tests');
  assert.equal(moduleFor('src-tauri/src/db/mesh.rs'), 'db::mesh_tests');
  assert.equal(moduleFor('src-tauri/src/services/github/pagination.rs'), 'services::github::pagination_tests');
  // The Circuit control module's `#[path]` suites (issue #2673).
  assert.equal(moduleFor('src-tauri/src/commands/circuit_tests.rs'), 'commands::circuit::tests');
  assert.equal(moduleFor('src-tauri/src/services/circuit_control/control_tests.rs'), 'services::circuit_control::tests');
  assert.equal(moduleFor('src-tauri/src/services/circuit_control/cancellation_tests.rs'), 'services::circuit_control::cancellation::tests');
  // A production file that carries test items of its own keeps its own
  // module: redirecting it to the sibling module would skip those tests.
  assert.equal(moduleFor('src-tauri/src/agent/spawn/launch.rs'), 'agent::spawn::launch');
  assert.equal(moduleFor('src-tauri/src/commands/git.rs'), 'commands::git');
  // A module file maps to its own module; a directory mod.rs to its directory.
  assert.equal(moduleFor('src-tauri/src/db/mod.rs'), 'db');
  assert.equal(moduleFor('src-tauri/src/env/host_path.rs'), 'env::host_path');
  assert.equal(moduleFor('src-tauri/src/session_naming.rs'), 'session_naming');
  for (const path of ['src-tauri/src/lib.rs', 'src-tauri/src/mod.rs', 'src-tauri/src/adapters/plugin.js', 'src-tauri/build.rs']) {
    assert.equal(moduleFor(path), null, path);
  }
});

test('extracted Rust implementations and included worker tests select their contract suites', () => {
  const owners = [
    ['agent/provider/adapters/opencode2/config.rs', 'agent::provider::adapters::opencode2'],
    ['agent/process/registry.rs', 'agent::process'],
    ['agent/provider/adapters/codex/install_probe.rs', 'agent::provider::adapters::codex'],
    ['services/agent_node/cleanup.rs', 'services::agent_node'],
    ['services/github/pr_workflow.rs', 'services::github::pr_tests'],
    ['git/worktree/maintenance.rs', 'git::worktree'],
    ['db/circuit/evidence/transition.rs', 'db::circuit::evidence'],
    ['services/circuit_worker/tests/result_delivery.rs', 'services::circuit_worker::tests'],
    ['services/circuit_control/operator.rs', 'services::circuit_control'],
    ['services/circuit_control/review.rs', 'services::circuit_control'],
    ['services/circuit_control/catalog.rs', 'services::circuit_control'],
  ];
  for (const [file, owner] of owners) {
    const path = `src-tauri/src/${file}`;
    assert.equal(rustModule(path), owner, file);
    const checks = planChecks([path]).checks.filter(check => check.module);
    assert.deepEqual(checks.map(check => check.module), [owner], file);
  }
});

test('the #[path] drift check runs on the Rust diff that can introduce one', () => {
  // agent-tests owns the guard but is skipped for a Rust-only diff, so the
  // scoped check carries it too (review of PR #2232).
  const ids = paths => planChecks(paths).checks.map(gate => gate.id);
  for (const path of ['src-tauri/src/agent/process.rs', 'src-tauri/src/db/mod.rs']) assert.ok(ids([path]).includes('check-rust-paths'), path);
  for (const path of ['src/App.tsx', 'docs/page.md', 'scripts/harness.mjs']) assert.ok(!ids([path]).includes('check-rust-paths'), path);
  const gate = planChecks(['src-tauri/src/agent/process.rs']).checks.find(row => row.id === 'check-rust-paths');
  assert.deepEqual(gate.command, ['node', 'scripts/harness.mjs', 'gate', 'rust-paths']);
});

test('rust-paths CLI resolves renamed and nested modules and reports missing source', t => {
  const fixture = repo(t);
  const file = 'src-tauri/src/alternate/test_body.rs';
  fixture.put('src-tauri/src/lib.rs', [
    '// #[path = "missing.rs"] mod example;',
    '#[path = "alternate"]',
    'mod nested {',
    '    #[path = /* "wrong.rs" */ r#"test_body.rs"#]',
    '    pub(crate) mod named_suite;',
    '}',
  ].join('\n'));
  fixture.put(file, 'pub fn example() {}\n');
  const passing = fixture.cli('gate', 'rust-paths');
  assert.equal(passing.status, 0, passing.stderr);
  const pathModules = rustPathModules(fixture.cwd);
  assert.deepEqual(planChecks([file], { pathModules }).rust.modules, ['nested::named_suite']);
  for (const path of [file, 'scripts/harness.mjs', 'scripts/harness-check.mjs', 'scripts/check-rust-test-layout.mjs']) {
    assert.ok(planGates([path]).some(row => row.id === 'rust-paths' && gateReads(row, path)), path);
  }

  unlinkSync(join(fixture.cwd, file));
  const failing = fixture.cli('gate', 'rust-paths');
  assert.equal(failing.status, 2, failing.stderr);
  assert.match(failing.stderr, /named_suite.*missing source src-tauri\/src\/alternate\/test_body\.rs/);
});

test('wire-fixtures gate type-checks the shared feed builder and rejects an omitted cursor', t => {
  const fixture = repo(t);
  const helper = 'tests/unit/helpers/pullRequestFeed.ts';
  const paths = ['package.json', 'tsconfig.json', 'tsconfig.wire-fixtures.json', helper,
    ...['GitHubPullRequestFeed', 'GitHubPullRequest', 'GitHubPageCompleteness', 'GitHubIncompleteReason', 'OpenPrRemoteState']
      .map(name => `src/types/generated/${name}.ts`)];
  for (const path of paths) fixture.put(path, readFileSync(join(root, path)));
  const tsc = join(root, 'node_modules/typescript/bin/tsc');
  const compile = () => spawnSync(process.execPath, [tsc, '--project', 'tsconfig.wire-fixtures.json'], {
    cwd: fixture.cwd, encoding: 'utf8', timeout: CLI_TIMEOUT_MS,
  });
  const passing = compile();
  assert.equal(passing.status, 0, passing.stdout + passing.stderr);
  fixture.put(helper, readFileSync(join(root, helper), 'utf8').replace(/^ *next_cursor: null,\r?\n/m, ''));
  const failing = compile();
  assert.equal(failing.status, 2, failing.stdout + failing.stderr);
  assert.match(failing.stdout, /Property 'next_cursor' is missing/);
  for (const path of paths) {
    assert.ok(planGates([path]).some(row => row.id === 'wire-fixtures' && gateReads(row, path)), path);
    assert.ok(planChecks([path]).checks.some(row => row.id === 'check-wire-fixtures'), path);
  }
  assert.ok(!planGates(['docs/page.md']).some(row => row.id === 'wire-fixtures'));
});

test('verify records ahead and behind divergence against the fetched remote branch', async t => {
  const fixture = repo(t);
  const branch = 'feature/review-loop';
  fixture.git('checkout', '-qb', branch);
  const remote = mkdtempSync(join(tmpdir(), 'buildmesh-harness-remote-'));
  t.after(() => rmSync(remote, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 }));
  execFileSync('git', ['init', '-q', '--bare', remote]);
  fixture.git('remote', 'add', 'origin', remote);
  fixture.git('push', '-q', 'origin', branch);

  const copy = mkdtempSync(join(tmpdir(), 'buildmesh-harness-copy-'));
  t.after(() => rmSync(copy, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 }));
  execFileSync('git', ['clone', '-q', '--branch', branch, remote, copy]);
  const copyGit = (...args) => execFileSync('git', args, { cwd: copy, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
  copyGit('config', 'user.name', 'Harness remote');
  copyGit('config', 'user.email', 'remote@example.invalid');
  writeFileSync(join(copy, 'src/remote.ts'), 'export const remote = 1;\n');
  copyGit('add', '.');
  copyGit('-c', 'commit.gpgsign=false', 'commit', '-qm', 'remote movement');
  writeFileSync(join(copy, 'src/remote-second.ts'), 'export const remoteSecond = 2;\n');
  copyGit('add', '.');
  copyGit('-c', 'commit.gpgsign=false', 'commit', '-qm', 'more remote movement');
  copyGit('push', '-q', 'origin', branch);
  const remoteSha = copyGit('rev-parse', 'HEAD').trim();

  fixture.put('src/local.ts', 'export const local = 1;\n');
  const localSha = fixture.commit();
  const receipt = await verify(fixture.cwd, { base: fixture.base, plan: () => [], selfReview: false });
  assert.equal(receipt.head, localSha);
  assert.equal(receipt.outcome, 'PASS');
  assert.equal(receipt.remoteDivergence?.status, 'diverged');
  assert.equal(receipt.remoteDivergence?.branch, branch);
  assert.equal(receipt.remoteDivergence?.remote, 'origin');
  assert.equal(receipt.remoteDivergence?.remoteBranch, branch);
  assert.equal(receipt.remoteDivergence?.ahead, 1);
  assert.equal(receipt.remoteDivergence?.behind, 2);
  assert.equal(receipt.remoteDivergence?.remoteSha, remoteSha);
});

test('PR preflight uses exact CI head evidence and distinguishes conflicts from computing', t => {
  const fixture = repo(t);
  const head = fixture.base;
  const pr = { number: 5, html_url: 'https://github.com/example/buildmesh/pull/5', state: 'open',
    head: { sha: head }, base: { sha: 'b'.repeat(40), ref: 'main' }, mergeable: null };
  const run = { id: 14, head_sha: head, status: 'completed', conclusion: 'success' };
  const exec = (command, args) => {
    assert.equal(command, 'gh');
    if (args.at(-1) === 'repos/example/buildmesh/pulls/5') return JSON.stringify(pr);
    assert.equal(args.at(-1), 'repos/example/buildmesh/actions/runs/14');
    return JSON.stringify(run);
  };
  const preflight = () => prPreflight(fixture.cwd, pr.html_url, '14', { exec });
  const ready = preflight();
  assert.deepEqual(ready.problems, []);
  assert.equal(ready.mergeability, 'unknown');
  assert.deepEqual(ready.targetBase, pr.base);
  assert.equal(ready.ciVerification.head, ready.head);
  assert.equal(ready.remoteDivergence.status, 'no-upstream');

  const task = fixture.start();
  passingReceipt(fixture, task);
  const receiptPath = join(fixture.cwd, '.harness/receipt.json');
  fixture.put('.harness/receipt.json', JSON.stringify({ ...JSON.parse(readFileSync(receiptPath, 'utf8')), head }));
  assert.equal(preflight().localVerification.outcome, 'PASS');
  const taskPath = join(fixture.cwd, '.harness/active-task.json');
  fixture.put('.harness/active-task.json', JSON.stringify({ ...JSON.parse(readFileSync(taskPath, 'utf8')), phase: 'complete' }));
  assert.equal(preflight().localVerification.outcome, 'PASS');

  pr.mergeable = false;
  fixture.put('src/owner.ts', 'export const owner = 2;\n');
  pr.head.sha = fixture.commit();
  const blocked = preflight();
  assert.equal(blocked.mergeability, 'conflicting');
  assert.equal(blocked.localVerification.outcome, 'BLOCKED');
  assert.match(blocked.problems.join('\n'), /confirmed merge conflicts[\s\S]*different PR head[\s\S]*cited GitHub Actions run/);
});

test('the scoped check and the hook share one fast-gate table', () => {
  // If these drifted, `harness -- check` would stop predicting what Claude's
  // PostToolUse hook actually runs.
  const paths = ['src/App.tsx', 'src/types/generated/Provider.ts', 'tests/lint-fixtures/missing-deps.tsx', 'scripts/harness.mjs'];
  assert.deepEqual(fastGates(paths).map(gate => gate.id), ['fast-agent-rules', 'fast-lint', 'fast-types']);
  assert.deepEqual(
    lintablePaths(paths),
    ['src/App.tsx', 'scripts/harness.mjs'],
    'generated bindings and the deliberate lint fixtures are excluded',
  );
  // A deleted file has nothing left to lint, so the hook drops it from the run.
  assert.deepEqual(lintablePaths(['src/gone.ts'], path => path !== 'src/gone.ts'), []);
  assert.deepEqual(planChecks(paths).checks.slice(0, 3).map(gate => gate.id), ['fast-agent-rules', 'fast-lint', 'fast-types']);
});

test('a Rust path read by a Vitest contract test schedules the frontend tests', () => {
  const ids = paths => planGates(paths).map(gate => gate.id);
  for (const path of ['src-tauri/src/lib.rs', 'src-tauri/src/http/routes/attention.rs', 'src-tauri/capabilities/default.json']) {
    assert.ok(ids([path]).includes('frontend-tests'), `${path} must schedule the contract tests it is read by`);
    const gate = planGates([path]).find(candidate => candidate.id === 'frontend-tests');
    assert.equal(gateReads(gate, path), true, `${path} must also be an input of frontend-tests`);
  }
  const rustOnly = ids(['src-tauri/src/services/mesh.rs']);
  assert.ok(rustOnly.includes('rust-tests'));
  assert.equal(rustOnly.includes('frontend-tests'), false, 'ordinary Rust files keep the Rust-only plan');
});

test('a product edit runs the tests it can affect, and --full runs what CI runs', () => {
  const plan = (paths, options) => Object.fromEntries(planGates(paths, options).map(gate => [gate.id, gate]));
  const component = plan(['src/App.tsx']);
  assert.deepEqual(component['frontend-tests'].command, ['node', 'scripts/frontend-related-tests.mjs', '--base', '$BASE']);
  assert.ok(component['browser-smoke'].command.includes('tests/e2e/verify-smoke.spec.ts'));
  assert.equal(component['rust-tests'], undefined);
  assert.deepEqual(plan(['src-tauri/src/db/mod.rs'])['rust-tests'].command, ['node', 'scripts/rust-test-shards.mjs', '--lib']);
  for (const path of ['src-tauri/src/agent/process/mod.rs', 'src-tauri/src/circuit/security.rs', 'src-tauri/src/secret_scrubber.rs', 'src-tauri/src/process_util.rs', 'src-tauri/src/models/mod.rs', 'src-tauri/src/pty/batch.rs', 'src-tauri/src/sandbox/mod.rs', 'src-tauri/src/preferences/mod.rs', 'src-tauri/src/lib.rs', 'src-tauri/src/main.rs', 'src-tauri/tests/pty_spawn.rs', 'src-tauri/examples/scrub_alloc_bench.rs', 'src-tauri/build.rs', 'src-tauri/build_support.rs', 'src-tauri/Cargo.toml', 'src-tauri/proc-macros/src/lib.rs']) {
    assert.deepEqual(plan([path])['rust-tests'].command, ['node', 'scripts/rust-test-shards.mjs'], path);
  }
  const spec = 'tests/e2e/mesh-chat-verify-smoke.spec.ts';
  assert.ok(plan([spec])['browser-smoke'].command.includes(spec));
  for (const path of ['tests/e2e/global-setup.ts', 'playwright.config.ts', 'scripts/ui-mock/tauri-mock.mjs']) {
    assert.ok(!plan([path])['browser-smoke'].command.some(part => part.endsWith('.spec.ts')), path);
  }
  for (const [paths, options] of [[['src/App.tsx', 'src-tauri/src/db/mod.rs'], { full: true }], [['unknown/input']], [['scripts/harness-plan.mjs']], [['package-lock.json', 'src-tauri/src/db/mod.rs']], [['scripts/frontend-related-tests.mjs', 'src-tauri/src/db/mod.rs']]]) {
    const wide = plan(paths, options);
    assert.deepEqual(wide['frontend-tests'].command, ['npm', 'run', 'test']);
    assert.deepEqual(wide['rust-tests'].command, ['node', 'scripts/rust-test-shards.mjs']);
    assert.ok(!wide['browser-smoke'].command.some(part => part.endsWith('.spec.ts')));
  }
});

test('the infrastructure suite runs when a build file it asserts on changes', () => {
  for (const path of ['src-tauri/build.rs', 'src-tauri/build_support.rs', 'src-tauri/dev-app.cargo.toml', 'src-tauri/.cargo/config.toml', 'src-tauri/proc-macros/src/lib.rs']) {
    assert.ok(planGates([path]).some(gate => gate.id === 'agent-tests'), path);
  }
});

test('a test-only edit builds no bundle and starts no browser', () => {
  const ids = planGates(['tests/unit/example.test.ts']).map(gate => gate.id);
  assert.ok(ids.includes('frontend-tests'));
  for (const id of ['frontend-build', 'bundle', 'bundle-composition', 'browser-smoke']) assert.ok(!ids.includes(id), id);
});
