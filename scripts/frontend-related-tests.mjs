#!/usr/bin/env node

import { execFileSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const TEST_ROOT = 'tests/';
const SETUP_ROOT = 'tests/setup/';

const OUTSIDE_THE_GRAPH = /['"](?:node:)?(?:fs|fs\/promises|child_process|worker_threads)['"]|import\.meta\.(?:glob|resolve)|createRequire|new URL\(/;
const RELATIVE_IMPORT = /(?:from\s+|import\s*\(\s*|import\s+|require\s*\(\s*)['"](\.{1,2}\/[^'"]+)['"]/g;
const EXTENSIONS = ['', '.ts', '.tsx', '.mjs', '.js', '/index.ts', '/index.tsx'];

function resolveImport(from, specifier) {
  const base = resolve(dirname(from), specifier.replace(/\?.*$/, ''));
  return EXTENSIONS.map(extension => base + extension).find(path => existsSync(path) && statSync(path).isFile()) ?? null;
}

export function readsOutsideGraph(file, root = repoRoot, seen = new Set()) {
  if (seen.has(file)) return false;
  seen.add(file);
  const path = relative(root, file).replaceAll('\\', '/');
  if (path.startsWith('scripts/')) return true;
  if (!path.startsWith(TEST_ROOT) || path.startsWith(SETUP_ROOT)) return false;
  const source = readFileSync(file, 'utf8');
  if (OUTSIDE_THE_GRAPH.test(source)) return true;
  return [...source.matchAll(RELATIVE_IMPORT)].some(([, specifier]) => {
    const target = resolveImport(file, specifier);
    return target !== null && readsOutsideGraph(target, root, seen);
  });
}

const specificationKey = spec => `${spec.project?.name ?? ''}\0${spec.moduleId}`;

const BROWSER_TOOL_INPUTS = /^(?:scripts\/(?:ui-|vite-warm-dev|dev-server|phase-watchdog|test-bridge-auth)|tests\/integration\/ui-shot-|vite\.config\.ts$|index\.html$)/;
const STEP_FILE = /^ui-shot-[\w-]+\.(?:steps|fixtures)\.mjs$/;
const LOOKUP = /(?:TestId\(\s*|getBy(?:Text|Label|Title|Placeholder)\(\s*|data-testid\W?=|aria-label\W?=|(?:name|hasText):\s*)["'`]([^"'`$]{4,})(?:["'`]|\$\{)/g;

export function namesLookedUp(file) {
  const source = readFileSync(file, 'utf8');
  const steps = source.includes('.steps.mjs')
    ? readdirSync(dirname(file)).filter(name => STEP_FILE.test(name)).map(name => join(dirname(file), name))
    : [];
  return new Set([source, ...steps.map(path => readFileSync(path, 'utf8'))]
    .flatMap(text => [...text.matchAll(LOOKUP)].map(([, name]) => name)));
}

export function mentions(lines, names) {
  return lines.some(line => {
    const prefixes = [...line.matchAll(/([\w-]{6,})\$\{/g)].map(([, prefix]) => prefix);
    return [...names].some(name => prefixes.some(prefix => name.startsWith(prefix))
      || ['"', "'", '`', '>'].some(open => line.includes(open + name)) || line.slice(1).trim() === name);
  });
}

function removedAppLines(base) {
  return execFileSync('git', ['diff', '-U0', '--no-ext-diff', '--no-color', base, '--', 'src'], { cwd: repoRoot, encoding: 'utf8', maxBuffer: 256 * 1024 * 1024, windowsHide: true })
    .split('\n').filter(line => line.startsWith('-') && !line.startsWith('---'));
}

export function alwaysRuns(spec, changed, removed = [], root = repoRoot) {
  const file = resolve(spec.moduleId);
  if (spec.project?.name === 'browser-tools') {
    return changed.some(path => BROWSER_TOOL_INPUTS.test(path)) || mentions(removed, namesLookedUp(file));
  }
  return readsOutsideGraph(file, root);
}

export function selectSpecifications(all, related, always) {
  const affected = new Set(related.map(specificationKey));
  return all.filter(spec => affected.has(specificationKey(spec)) || always(spec));
}

async function main(argv) {
  const at = argv.indexOf('--base');
  const base = at === -1 ? undefined : argv[at + 1];
  if (!base || base.startsWith('--')) {
    console.error('Usage: node scripts/frontend-related-tests.mjs --base <commit> [--list] [vitest options]');
    process.exitCode = 2;
    return;
  }
  const list = argv.includes('--list');
  const rest = argv.filter((value, index) => index !== at && index !== at + 1 && value !== '--list');
  process.chdir(repoRoot);
  process.env.NODE_ENV ??= 'test';
  process.env.TEST ??= 'true';
  process.env.VITEST ??= 'true';
  const { createVitest, parseCLI } = await import('vitest/node');
  const { options } = parseCLI(['vitest', 'run', '--changed', base, ...rest]);
  const vitest = await createVitest('test', { ...options, watch: false });
  try {
    const all = await vitest.globTestSpecifications();
    const related = await vitest.getRelevantTestSpecifications();
    const changed = [vitest.config.related ?? []].flat().map(path => relative(repoRoot, path).replaceAll('\\', '/'));
    const removed = removedAppLines(base);
    const selected = selectSpecifications(all, related, spec => alwaysRuns(spec, changed, removed));
    console.log(`Frontend tests: ${selected.length} of ${all.length} files (${related.length} reach a changed module; the rest read files or start processes). CI runs every file.`);
    if (list) {
      for (const spec of selected) console.log(relative(repoRoot, spec.moduleId).replaceAll('\\', '/'));
      return;
    }
    if (!selected.length) throw new Error('No test was selected, although some tests always apply. Check vitest.config.ts.');
    await vitest.standalone();
    await vitest.runTestSpecifications(selected, selected.length === all.length);
  } finally {
    await vitest.close();
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  await main(process.argv.slice(2));
}
