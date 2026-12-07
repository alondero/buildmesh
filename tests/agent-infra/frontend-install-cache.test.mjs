import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

const root = process.cwd();
const action = fs.readFileSync(path.join(root, '.github', 'actions', 'install-frontend-deps', 'action.yml'), 'utf8');
const workflowDir = path.join(root, '.github', 'workflows');
const workflows = Object.fromEntries(fs.readdirSync(workflowDir)
  .filter((file) => file.endsWith('.yml'))
  .map((file) => [file, fs.readFileSync(path.join(workflowDir, file), 'utf8')]));

test('frontend dependency installation restores node_modules itself', () => {
  assert.match(action, /path:\s*node_modules/);
  assert.match(action, /key:\s*node-modules-\$\{\{ runner\.os \}\}-\$\{\{ runner\.arch \}\}-node22-\$\{\{ hashFiles\('package-lock\.json'\) \}\}/);
  assert.match(action, /restore-keys:\s*\|\s*\n\s*node-modules-\$\{\{ runner\.os \}\}-\$\{\{ runner\.arch \}\}-node22-/);
});

test('frontend dependency installation stays exact and is seeded only from main', () => {
  assert.match(action, /npm ci --no-audit --no-fund/);
  assert.match(action, /npm install --no-audit --no-fund/);
  assert.ok(action.includes('if [ "${{ steps.node-modules.outputs.cache-hit }}" != "true" ]'));
  assert.match(action, /npm ls --all --silent >\/dev\/null/);
  assert.match(action, /git diff --exit-code -- package\.json package-lock\.json/);
  assert.match(action, /actions\/cache\/restore@55cc8345863c7cc4c66a329aec7e433d2d1c52a9/);
  assert.match(action, /actions\/cache\/save@55cc8345863c7cc4c66a329aec7e433d2d1c52a9/);
  assert.match(action, /github\.ref == 'refs\/heads\/main'/);
});

test('frontend installation uses the cached action instead of repeated npm ci', () => {
  for (const name of ['verify.yml', 'build.yml', 'android.yml', 'release.yml']) {
    assert.match(workflows[name], /\.\/\.github\/actions\/install-frontend-deps/, `${name} does not use the cached installer`);
  }
  for (const [name, workflow] of Object.entries(workflows)) {
    assert.equal(workflow.includes('run: npm ci'), false, `${name} still pays an uncached npm ci`);
  }
});

test('setup-node does not keep a second package-manager cache beside node_modules', () => {
  for (const [name, workflow] of Object.entries(workflows)) {
    assert.equal(/cache:\s*["']?npm["']?/.test(workflow), false, `${name} still spends cache budget on npm's package cache`);
  }
});

test('every workflow uses blobless full-history checkouts rather than shallow checkouts', () => {
  for (const [name, workflow] of Object.entries(workflows)) {
    const lines = workflow.split('\n');
    const checkouts = lines.map((line, index) => ({ line, index })).filter(({ line }) => line.includes('uses: actions/checkout@'));
    assert.ok(checkouts.length > 0, `${name} has no checkout`);
    for (const checkout of checkouts) {
      let stepStart = checkout.index;
      while (stepStart >= 0 && !/^\s*- /.test(lines[stepStart])) stepStart -= 1;
      assert.ok(stepStart >= 0, `${name} checkout at line ${checkout.index + 1} has no owning step`);
      const stepIndent = lines[stepStart].indexOf('-');
      let end = checkout.index + 1;
      while (end < lines.length) {
        const line = lines[end];
        const indent = line.length - line.trimStart().length;
        if (/^\s*- /.test(line) && indent <= stepIndent) break;
        end += 1;
      }
      const body = lines.slice(stepStart, end).join('\n');
      assert.match(body, /fetch-depth:\s*0/, `${name} checkout at line ${checkout.index + 1} is shallow`);
      assert.match(body, /filter:\s*blob:none/, `${name} checkout at line ${checkout.index + 1} is not blobless`);
      const usesIndent = checkout.line.indexOf('uses:');
      const bodyLines = body.split('\n');
      const withLine = bodyLines.find((line) => line.trim() === 'with:');
      const fetchLine = bodyLines.find((line) => line.trim().startsWith('fetch-depth:'));
      const filterLine = bodyLines.find((line) => line.trim().startsWith('filter:'));
      assert.ok(withLine, `${name} checkout at line ${checkout.index + 1} has no with block`);
      assert.equal(withLine.indexOf('with:'), usesIndent, `${name} checkout at line ${checkout.index + 1} nests with: incorrectly`);
      assert.equal(fetchLine.indexOf('fetch-depth:'), usesIndent + 2, `${name} checkout at line ${checkout.index + 1} nests fetch-depth incorrectly`);
      assert.equal(filterLine.indexOf('filter:'), usesIndent + 2, `${name} checkout at line ${checkout.index + 1} nests filter incorrectly`);
    }
  }
});
