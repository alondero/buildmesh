// Rust fixtures that rebuild a temporary directory from a pid and counter
// inherit a previous run's files or leak directories, and a fixed sleep or an
// elapsed-time comparison is a load detector rather than a test of the
// behaviour. Both patterns were witnessed repeatedly (#2119, #2191, #2217,
// #2067, #2724, #2369), so new ones are rejected on changed lines. The check
// only sees the shapes it can prove; a reasoned exception stays with the line
// (issue #2823).
const RUST = /^src-tauri\/.*\.rs$/;
const TEST_TARGET = /(?:^|\/)(?:tests\/[^/]+\.rs$|[^/]*_tests\.rs$|tests\.rs$)/;

// `temp_dir().join(format!(...))` is the hand-built path the audit found; a
// `TestDir`/`tempfile` fixture claims and removes its directory instead.
const HAND_BUILT_PATH = /temp_dir\(\s*\)\s*\.join\(\s*format!/;
// A fixed wait, or an assertion on elapsed wall-clock time, stands in for the
// result the test should observe.
const FIXED_WAIT = /\b(?:std::)?thread::sleep\s*\(/;
const ELAPSED_ASSERT = /assert(?:_eq|_ne)?!\s*\([^;]*\.elapsed\(\)/;

const PATH_OPT_OUT = /allow-handbuilt-fixture-path:/;
const TIMING_OPT_OUT = /allow-timing-assertion:/;

// A `#[cfg(test)]` item, a `*_tests.rs` file or a `tests.rs` file is a fixture;
// production code that happens to mention a temp directory is not.
export function isRustTestSource(file, source) {
  const normalised = String(file).replaceAll('\\', '/');
  return TEST_TARGET.test(normalised) || /#\[cfg\(test\)\]/.test(source);
}

export function rustTestFixtureViolations(file, source, addedLines) {
  if (!RUST.test(file)) return [];
  if (!isRustTestSource(file, source)) return [];
  const lines = source.split('\n');
  const failures = [];
  for (const lineNumber of [...addedLines].sort((a, b) => a - b)) {
    const line = lines[lineNumber - 1];
    if (line === undefined) continue;
    if (HAND_BUILT_PATH.test(line) && !PATH_OPT_OUT.test(line)) {
      failures.push(
        `${file}:${lineNumber}: hand-built fixture path. Use \`TestDir\`/\`tempfile\` (and \`TestDir::sibling\` for a directory beside it), `
          + 'or justify a seeded legacy name with `// allow-handbuilt-fixture-path: <reason>`.',
      );
      continue;
    }
    if ((FIXED_WAIT.test(line) || ELAPSED_ASSERT.test(line)) && !TIMING_OPT_OUT.test(line)) {
      failures.push(
        `${file}:${lineNumber}: timing-dependent wait or assertion. Prefer an observable result, completion signal or controlled clock, `
          + 'or justify a genuine watchdog with `// allow-timing-assertion: <reason>`.',
      );
    }
  }
  return failures;
}
