import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

const root = process.cwd();

test('CI does not automatically rerun failed Build jobs', () => {
  assert.equal(fs.existsSync(path.join(root, '.github', 'workflows', 'ci-retry.yml')), false, 'ci-retry.yml still exists');
  assert.equal(fs.existsSync(path.join(root, 'scripts', 'ci', 'retry-failed-runs.mjs')), false, 'retry-failed-runs.mjs still exists');
  const workflowDir = path.join(root, '.github', 'workflows');
  for (const file of fs.readdirSync(workflowDir).filter((name) => name.endsWith('.yml'))) {
    const workflow = fs.readFileSync(path.join(workflowDir, file), 'utf8');
    assert.equal(workflow.includes('gh run rerun'), false, `${file} still reruns failed jobs`);
    assert.equal(workflow.includes('retry-failed-runs.mjs'), false, `${file} still invokes the retry selector`);
  }
});
