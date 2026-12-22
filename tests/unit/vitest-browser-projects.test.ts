// The browser-owning tests run in their own Vitest project, after the jsdom
// pool drains, one file at a time. That layout is the fix for issue #2538: a
// browser file that runs beside hundreds of component transforms makes each
// Chromium launch and close slow enough to cross the suite budget, and the
// failure it produces is a bare "Test timed out in 30000ms" that names no
// cause.
//
// The layout lives in `vitest.config.ts`, and this file is the check that
// reads it: a later edit — a new browser test file filed under the wrong
// project, a dropped `groupOrder`, a renamed project — would otherwise
// restore the flake with no test failing anywhere. This reads the resolved
// config together with the suite's own sources, so the partition is proved
// rather than trusted: the same reason the CI shard gate reads the workflow
// matrix instead of believing it.
//
// Both projects name the browser files as concrete paths, so the partition
// below is a plain membership check. The set of process-owning files is small
// and worth reading in full, and a glob would hide which files own a browser.

import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join, relative, resolve, sep } from 'node:path';
import { describe, expect, it } from 'vitest';
import vitestConfig from '../../vitest.config';
import { ELEMENT_VISIBLE_TIMEOUT_MS, LAZY_SURFACE_TIMEOUT_MS, MOUNT_TIMEOUT_MS, STEP_SCRIPT_TIMEOUT_MS } from '../../scripts/ui-shot-budgets.mjs';

const root = resolve(import.meta.dirname, '../..');

type ProjectOptions = {
  name?: string;
  include?: string[];
  exclude?: string[];
  fileParallelism?: boolean;
  sequence?: { groupOrder?: number };
  testTimeout?: number;
};

/** Vitest wraps each project's own options in a `test` block. */
const projects = ((vitestConfig.test?.projects ?? []) as unknown as { test?: ProjectOptions }[])
  .map(project => project.test)
  .filter((options): options is ProjectOptions => options !== undefined);

const parallel = projects.find(options => options.name === 'jsdom');
const browser = projects.find(options => options.name === 'browser-tools');

/**
 * The budget a project actually runs under: its own `testTimeout`, or the
 * root's when it declares none. The parallel project inherits the root's
 * 30s, so comparing the browser project's declared value against the
 * parallel project's *declared* value would compare against 0 and pass for a
 * budget too small to supervise anything.
 */
const rootTimeout = (vitestConfig.test?.testTimeout ?? 0) as number;
const effectiveTimeout = (options: ProjectOptions | undefined) => options?.testTimeout ?? rootTimeout;

/**
 * A test file that owns a real browser or dev-server process. The markers are
 * matched against the file's code after `stripComments` removes the comments,
 * so a doc comment does not reach the markers:
 * `tests/unit/tauri-mock-harness.test.ts` names `scripts/ui-shot.mjs` in a
 * doc comment and owns no process, so a comment that read as a marker would
 * file a harmless test under the browser project.
 *
 * The playwright marker wants a value import. A type-only import names the
 * package without launching anything, and asking such a file to sit in the
 * browser project would send a harmless file down the slow lane.
 */
const PROCESS_OWNING_MARKERS = [
  /ui-shot(?:-server)?\.mjs/,
  /(?:^|\n)\s*import\s+(?!type\b)[^;]*?from\s+['"]playwright['"]/,
];

function stripComments(source: string): string {
  return source
    .replace(/\/\*[\s\S]*?\*\//g, ' ')
    .replace(/(^|[^:\\])\/\/[^\n]*/g, '$1');
}

function testFilesUnder(directory: string): string[] {
  const found: string[] = [];
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    const path = join(directory, entry.name);
    if (entry.isDirectory()) found.push(...testFilesUnder(path));
    else if (/\.test\.(ts|tsx)$/.test(entry.name)) found.push(path);
  }
  return found;
}

/** The repo-relative POSIX path of a file, the way the config names them. */
function repoPath(path: string): string {
  return relative(root, path).split(sep).join('/');
}

const thisFile = resolve(import.meta.dirname, 'vitest-browser-projects.test.ts');

const processOwningFiles = [
  ...testFilesUnder(join(root, 'tests', 'unit')),
  ...testFilesUnder(join(root, 'tests', 'integration')),
]
  .filter(path => path !== thisFile)
  .filter(path => PROCESS_OWNING_MARKERS.some(marker => marker.test(stripComments(readFileSync(path, 'utf8')))))
  .map(repoPath)
  .sort();

describe('the Vitest project layout', () => {
  it('declares the parallel project and the browser project', () => {
    expect(parallel, 'vitest.config.ts must keep the jsdom project').toBeDefined();
    expect(browser, 'vitest.config.ts must keep the browser-tools project').toBeDefined();
  });

  it('runs the browser project one file at a time, after the parallel pool', () => {
    // One browser file at a time: two Chromium owners side by side is the
    // contention the sequencing exists to remove.
    expect(browser?.fileParallelism).toBe(false);
    // After the parallel pool: Vitest runs project groups in `groupOrder`, so
    // a browser file that shares group 0 still competes with the transforms.
    expect(browser?.sequence?.groupOrder ?? 0).toBeGreaterThan(parallel?.sequence?.groupOrder ?? 0);
  });

  it('gives the browser project a budget above the one it supervises', () => {
    expect(effectiveTimeout(browser)).toBeGreaterThan(effectiveTimeout(parallel));
  });

  it('keeps the browser project serial under the harness worker budget', () => {
    const config = readFileSync(resolve(root, 'vitest.config.ts'), 'utf8');
    expect(config).toContain('BUILDMESH_FRONTEND_TEST_WORKERS');
    expect(config).not.toContain('process.env.VITEST_MAX_WORKERS');
  });

  it('keeps each discovered process-owning test file out of the parallel project', () => {
    expect(processOwningFiles.length).toBeGreaterThan(0);
    for (const file of processOwningFiles) {
      expect(browser?.include, `${file} owns a browser process, so the browser project must name it`).toContain(file);
      expect(parallel?.exclude, `${file} owns a browser process, so the parallel project must exclude it`).toContain(file);
    }
  });

  it('names real files in the browser project, so the partition above stays checkable', () => {
    for (const entry of browser?.include ?? []) {
      expect(
        existsSync(resolve(root, entry)),
        `${entry} is not a file on disk — name the browser files as concrete paths so this gate can compare them`,
      ).toBe(true);
    }
  });

  it('covers both suites in the parallel project, so the partition is not limited to one of them', () => {
    const include = parallel?.include ?? [];
    expect(include.some(pattern => pattern.startsWith('tests/unit/'))).toBe(true);
    expect(include.some(pattern => pattern.startsWith('tests/integration/'))).toBe(true);
  });
});

describe('spawn-test budgets (issue #3092)', () => {
  const budgetOf = (file: string, name: string) => {
    const source = readFileSync(resolve(root, file), 'utf8');
    const match = new RegExp(`const ${name} = ([\\d_]+);`).exec(source);
    expect(match, `${file} must declare ${name} as a numeric literal budget`).not.toBeNull();
    return { source, value: Number(match![1].replace(/_/g, '')) };
  };

  const guardFile = 'tests/unit/guard-commit-staging.test.ts';
  const loaderFile = 'tests/unit/tauri-mock-loader.test.ts';

  it('gives the child spawns an explicit timeout in both files', () => {
    const timeoutSites = (source: string) => source.split('timeout: SPAWN_CHILD_TIMEOUT_MS').length - 1;
    expect(timeoutSites(budgetOf(guardFile, 'SPAWN_CHILD_TIMEOUT_MS').source)).toBe(2);
    expect(timeoutSites(budgetOf(loaderFile, 'SPAWN_CHILD_TIMEOUT_MS').source)).toBe(1);
  });

  it('lets each test outlive its sequential children, with a suite budget of slack', () => {
    const guardChild = budgetOf(guardFile, 'SPAWN_CHILD_TIMEOUT_MS').value;
    const guardTest = budgetOf(guardFile, 'SPAWN_TEST_TIMEOUT_MS').value;
    const loaderChild = budgetOf(loaderFile, 'SPAWN_CHILD_TIMEOUT_MS').value;
    const loaderTest = budgetOf(loaderFile, 'SPAWN_TEST_TIMEOUT_MS').value;
    expect(guardTest).toBeGreaterThanOrEqual(3 * guardChild + 30_000);
    expect(loaderTest).toBeGreaterThanOrEqual(2 * loaderChild + 30_000);
  });

  it('leaves both #3092 tests out of known-flakes.json', () => {
    const flakes = JSON.parse(readFileSync(resolve(root, 'scripts/known-flakes.json'), 'utf8')) as Record<string, number>;
    const listed = Object.entries(flakes).filter(([id, issue]) => issue === 3092 && (id.startsWith(guardFile) || id.startsWith(loaderFile)));
    expect(listed).toEqual([]);
  });
});

describe('spawn-configuration effort-test budget (issue #3180)', () => {
  const spawnFile = 'tests/unit/spawn-configurations.test.tsx';
  const effortTest = 'clears a pending static effort that the discovered model does not support';

  const effortTestBlock = () => {
    const source = readFileSync(resolve(root, spawnFile), 'utf8');
    const start = source.indexOf(`it('${effortTest}'`);
    expect(start, `${spawnFile} must declare the ${effortTest} test`).toBeGreaterThanOrEqual(0);
    const end = source.indexOf("\n  it(", start + 1);
    expect(end, `${spawnFile} must declare a test after ${effortTest}`).toBeGreaterThan(start);
    return source.slice(start, end);
  };

  it('leaves the effort test with one timed async wait, inside the suite test budget', () => {
    const timedWaits = (source: string) => source.match(/\b(?:findBy\w*|waitFor)\s*\(/g) ?? [];
    const source = readFileSync(resolve(root, spawnFile), 'utf8');
    const opener = source.slice(source.indexOf('async function clickNewConfiguration()'), source.indexOf('\nafterEach('));
    expect(timedWaits(opener)).toHaveLength(1);
    expect(opener).toContain('expect(item.disabled).toBe(false)');
    expect(effortTestBlock().match(/await clickNewConfiguration\(\)/g)).toHaveLength(1);
    expect(timedWaits(effortTestBlock())).toEqual([]);
  });

  it('opens a new configuration only through the helper that waits for the enabled item', () => {
    const source = readFileSync(resolve(root, spawnFile), 'utf8');
    expect(source.match(/name: \/New configuration\//g)).toHaveLength(1);
  });

  it('leaves the effort test out of known-flakes.json', () => {
    const flakes = JSON.parse(readFileSync(resolve(root, 'scripts/known-flakes.json'), 'utf8')) as Record<string, number>;
    const listed = Object.entries(flakes).filter(([id, issue]) => issue === 3180 && id.startsWith(spawnFile));
    expect(listed).toEqual([]);
  });
});

describe('recorded-flake budgets (issue #3182)', () => {
  it('leaves all three #3182 tests out of known-flakes.json', () => {
    const flakes = JSON.parse(readFileSync(resolve(root, 'scripts/known-flakes.json'), 'utf8')) as Record<string, number>;
    const listed = Object.entries(flakes).filter(([id, issue]) => issue === 3182
      || id.includes('keeps narrow workspaces')
      || id.includes('git_fetch_deadline'));
    expect(listed).toEqual([]);
  });

  it('writes the Mesh Channel reply with one deterministic fill, not per-character keystrokes', () => {
    const spec = readFileSync(resolve(root, 'tests/e2e/mesh-chat-verify-smoke.spec.ts'), 'utf8');
    expect(spec).not.toContain('pressSequentially');
    expect(spec).toContain("await input.fill('@diff-panel-refactor Use the existing parser.');");
    expect(spec).toContain("await expect(input).toHaveValue('@diff-panel-refactor Use the existing parser.');");
  });

  it('prices the circuit-editor lazy-surface wait above the Playwright default, inside the step budget', () => {
    expect(LAZY_SURFACE_TIMEOUT_MS).toBeGreaterThan(30000);
    expect(LAZY_SURFACE_TIMEOUT_MS).toBeLessThan(STEP_SCRIPT_TIMEOUT_MS);
    const steps = readFileSync(resolve(root, 'tests/integration/ui-shot-critical-ux.steps.mjs'), 'utf8');
    expect(steps).toContain("getByTestId('editor-save').waitFor({ state: 'visible', timeout: LAZY_SURFACE_TIMEOUT_MS })");
    const settings = readFileSync(resolve(root, 'tests/integration/tauri-mock-settings.test.ts'), 'utf8');
    expect(settings).toContain('NAVIGATION_TIMEOUT_MS + 2 * LAZY_SURFACE_TIMEOUT_MS');
  });

  it('keeps the Mesh Channel landing fixture merged PRs inside today after midnight', () => {
    const steps = readFileSync(resolve(root, 'tests/integration/ui-shot-mesh-chat-landing.steps.mjs'), 'utf8');
    expect(steps).toContain('Math.max(startOfToday + 1, now - pr.ago)');
    const unit = readFileSync(resolve(root, 'tests/unit/mesh-chat-landing.test.tsx'), 'utf8');
    expect(unit).toContain('Math.max(startOfToday + 1, now - 2 * HOUR)');
    expect(unit).toContain('Math.max(startOfToday + 1, now - 1 * HOUR)');
  });

  it('gives the git fetch transport observer deadlines that outlive the fetch deadline', () => {
    const rust = readFileSync(resolve(root, 'src-tauri/src/process_util_git_timeout_tests.rs'), 'utf8');
    expect(rust).toContain('SPAWN_FETCH_TIMEOUT');
    expect(rust).not.toContain('Duration::from_secs(4)');
    expect(rust).toContain('fetch_deadline + OBSERVER_SLACK');
  });
});

describe('active grid filter chips after a reload', () => {
  it('waits for the remount and the configuration label on the runner budgets, not the 5s default', () => {
    const steps = readFileSync(resolve(root, 'tests/integration/ui-shot-active-grid-filters.steps.mjs'), 'utf8');
    expect(steps).toContain("page.locator('#root > *').first().waitFor({ state: 'attached', timeout: MOUNT_TIMEOUT_MS })");
    expect(steps.match(/Remove provider filter: \$\{LONG_CONFIG_LABEL\}` \}\)\)\.toBeVisible\(\{ timeout: ELEMENT_VISIBLE_TIMEOUT_MS \}\)/g)).toHaveLength(1);
    expect(steps).toContain('await expect(providerChip).toBeVisible({ timeout: ELEMENT_VISIBLE_TIMEOUT_MS });');
    expect(MOUNT_TIMEOUT_MS + ELEMENT_VISIBLE_TIMEOUT_MS).toBeLessThan(STEP_SCRIPT_TIMEOUT_MS);
  });
});
