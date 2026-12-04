import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { restoreUnchangedTree, snapshotTree } from '../../scripts/build-bundles.mjs';

test('restores timestamps only when rewritten output bytes are unchanged', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'buildmesh-build-bundles-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(join(root, 'assets'), { recursive: true });
  const same = join(root, 'assets', 'same.js');
  const changed = join(root, 'assets', 'changed.js');
  writeFileSync(same, 'same bytes');
  writeFileSync(changed, 'before bytes');
  const original = new Date('2024-01-02T03:04:05Z');
  utimesSync(same, original, original);
  utimesSync(changed, original, original);
  const snapshot = snapshotTree(root);

  writeFileSync(same, 'same bytes');
  writeFileSync(changed, 'after bytes');
  const rewritten = new Date('2025-02-03T04:05:06Z');
  utimesSync(same, rewritten, rewritten);
  utimesSync(changed, rewritten, rewritten);

  restoreUnchangedTree(root, snapshot);

  assert.equal(statSync(same).mtimeMs, original.getTime());
  assert.equal(statSync(changed).mtimeMs, rewritten.getTime());
});
