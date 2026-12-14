import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { evaluate } from '../../scripts/check-bundle-size.mjs';

const HASH = 'abcdefgh';

function makeDist() {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'bundle-size-'));
  const assets = path.join(tmp, 'dist', 'assets');
  fs.mkdirSync(assets, { recursive: true });
  const write = (name, body) => {
    fs.writeFileSync(path.join(assets, name), body);
    return fs.statSync(path.join(assets, name)).size;
  };
  const sizes = {
    entry: write(
      `index-${HASH}.js`,
      `import{"v"}from"./vendor-react-${HASH}.js";\nvoid import("./lazy-${HASH}.js");\n${'e'.repeat(50)}\n`,
    ),
    vendor: write(`vendor-react-${HASH}.js`, `import{"s"}from"./shared-${HASH}.js";\n${'v'.repeat(100)}\n`),
    shared: write(`shared-${HASH}.js`, `${'s'.repeat(40)}\n`),
    lazy: write(`lazy-${HASH}.js`, `${'l'.repeat(500)}\n`),
  };
  return { dist: path.join(tmp, 'dist'), sizes };
}

const budgetFor = (maxRaw) => ({
  checks: [{ label: 'Desktop entry JS', pattern: 'index-*.js', maxRaw, maxGzip: null }],
});

test('the JS budget counts the whole static-import closure of the entry', () => {
  const { dist, sizes } = makeDist();
  const closureRaw = sizes.entry + sizes.vendor + sizes.shared;
  const report = evaluate(budgetFor(closureRaw), dist);
  const [result] = report.results;
  assert.equal(result.rawBytes, closureRaw, 'static edges count, the dynamic lazy chunk does not');
  assert.equal(result.overBudget, false);
  assert.equal(result.initialFileCount, 3);
});

test('a static chunk that pushes the closure over budget fails even when the entry file alone fits', () => {
  const { dist, sizes } = makeDist();
  const report = evaluate(budgetFor(sizes.entry + sizes.vendor), dist);
  const [result] = report.results;
  assert.equal(result.overBudget, true, 'the shared chunk must count against the budget');
  assert.ok(result.deltaRaw > 0);
});

test('a diamond of static imports is counted once', () => {
  const { dist, sizes } = makeDist();
  const entry = path.join(dist, 'assets', `index-${HASH}.js`);
  fs.writeFileSync(entry, `import{"s"}from"./shared-${HASH}.js";\n` + fs.readFileSync(entry, 'utf8'));
  const grownEntry = fs.statSync(entry).size;
  const report = evaluate(budgetFor(Number.MAX_SAFE_INTEGER), dist);
  assert.equal(report.results[0].rawBytes, grownEntry + sizes.vendor + sizes.shared);
});
