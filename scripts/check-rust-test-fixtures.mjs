const RUST = /^src-tauri\/.*\.rs$/;
const TEST_TARGET = /(?:^|\/)(?:tests\/[^/]+\.rs$|[^/]*_tests\.rs$|tests\.rs$)/;

const HAND_BUILT_PATH = /temp_dir\(\s*\)\s*\.join\(\s*format!/;
const FIXED_WAIT = /\b(?:std::)?thread::sleep\s*\(/;
const ELAPSED_ASSERT = /assert(?:_eq|_ne)?!\s*\([^;]*\.elapsed\(\)/;

const PATH_OPT_OUT = /allow-handbuilt-fixture-path:/;
const TIMING_OPT_OUT = /allow-timing-assertion:/;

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
