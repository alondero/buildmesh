// Issue #2471: Tailwind's automatic source detection scans whatever is on disk
// and filters it with the repository's ignore rules, so the emitted CSS changed
// with Git metadata — a source-archive copy carrying an ignored directory, or a
// worktree whose `.git` was a file the scanner could not read, picked up classes
// no build should see. `src/App.css` now declares the whole input with
// `source(none)` plus explicit globs. This pins that boundary: every
// class-bearing frontend file must be covered by a declared glob, so no
// untracked or ignored file can add a utility and no new directory is silently
// left unscanned.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { join, relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../../', import.meta.url));
const appCss = join(root, 'src', 'App.css');

// Directories that hold no shipped frontend source: dependencies, build
// output, other toolchains, tests and prose.
const SKIP = new Set([
  'node_modules', '.git', 'dist', 'target', 'coverage', 'android', 'src-tauri',
  'tests', 'scripts', 'docs', '.claude', '.agents', '.github', 'public',
]);
const CLASS_BEARING = /className\s*=|:class\s*=|\bclass\s*=\s*["'{]/;
const SOURCE_EXTENSIONS = /\.(?:tsx?|jsx?|html)$/;

export function globToRegExp(pattern) {
  let out = '';
  for (let i = 0; i < pattern.length; i += 1) {
    const char = pattern[i];
    if (char === '*') {
      if (pattern[i + 1] === '*') {
        i += 1;
        if (pattern[i + 1] === '/') {
          i += 1;
          out += '(?:[^/]+/)*';
        } else {
          out += '.*';
        }
      } else {
        out += '[^/]*';
      }
    } else if (char === '{') {
      const end = pattern.indexOf('}', i);
      const alternatives = pattern.slice(i + 1, end).split(',').map(part => part.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
      out += `(?:${alternatives.join('|')})`;
      i = end;
    } else if ('.+^$()|[]\\'.includes(char)) {
      out += `\\${char}`;
    } else {
      out += char;
    }
  }
  return new RegExp(`^${out}$`);
}

function walk(directory, files = []) {
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    if (entry.isDirectory()) {
      if (!SKIP.has(entry.name)) walk(join(directory, entry.name), files);
    } else if (SOURCE_EXTENSIONS.test(entry.name)) {
      files.push(join(directory, entry.name));
    }
  }
  return files;
}

const toPosix = path => path.split(sep).join('/');

// An @source glob is relative to src/App.css, so a repository file is `./`
// under src/ and `../` anywhere else.
const toAppCssPath = file => (file.startsWith('./src/') ? `./${file.slice('./src/'.length)}` : `../${file.slice(2)}`);

const scannedFiles = () => walk(root).map(file => `./${toPosix(relative(root, file))}`);

export function classBearingFiles() {
  return scannedFiles().filter(file => CLASS_BEARING.test(readFileSync(join(root, file), 'utf8')));
}

test('App.css declares the whole Tailwind input boundary (#2471)', () => {
  const css = readFileSync(appCss, 'utf8');
  assert.match(
    css,
    /@import\s+"tailwindcss"\s+source\(none\)/,
    'src/App.css must disable automatic detection; otherwise the emitted CSS depends on which files happen to be on disk',
  );

  // @source paths are relative to the CSS file.
  const specs = [...css.matchAll(/@source\s+"([^"]+)"/g)].map(match => match[1].replace(/^!/, ''));
  assert.ok(specs.length >= 2, 'the HTML shell and the frontend sources must both be declared');
  const matchers = specs.map(globToRegExp);
  const files = classBearingFiles();
  const scan = scannedFiles();

  assert.ok(files.length > 50, `expected the frontend's class-bearing files, found ${files.length}`);

  for (const spec of specs) {
    assert.ok(
      scan.some(file => globToRegExp(spec).test(toAppCssPath(file))),
      `@source "${spec}" matches no frontend file, so it points at a directory that no longer exists`,
    );
  }

  const uncovered = files.filter(file => !matchers.some(matcher => matcher.test(toAppCssPath(file))));
  assert.deepEqual(
    uncovered,
    [],
    'these files carry Tailwind classes but sit outside the declared @source boundary: add their directory to src/App.css or move them under src/',
  );
});

test('a stray component outside src/ is not part of the boundary (#2471)', () => {
  const matchers = [...readFileSync(appCss, 'utf8').matchAll(/@source\s+"([^"]+)"/g)]
    .map(match => globToRegExp(match[1].replace(/^!/, '')));
  assert.equal(matchers.some(matcher => matcher.test(toAppCssPath('./stray/Widget.tsx'))), false);
  assert.equal(matchers.some(matcher => matcher.test(toAppCssPath('./src/components/Diff/Diff.tsx'))), true);
  assert.equal(matchers.some(matcher => matcher.test(toAppCssPath('./index.html'))), true);
});

// The source archive is the tracked file set, so a class-bearing file outside
// src/ would have changed the archive's CSS too — unless it is declared.
test('every frontend file outside src/ is class-free or declared (#2471)', () => {
  const outside = classBearingFiles().filter(file => !file.startsWith('./src/') && file !== './index.html');
  assert.deepEqual(outside, [], 'a class-bearing file outside src/ would be silently excluded from the CSS build');
});
