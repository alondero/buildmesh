import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';

const workflow = fs.readFileSync('.github/workflows/verify.yml', 'utf8');

function jobBlock(jobId) {
  const marker = `\n  ${jobId}:\n`;
  const start = workflow.indexOf(marker);
  assert.notEqual(start, -1, `verify.yml has no \`${jobId}\` job`);
  const rest = workflow.slice(start + marker.length);
  const end = rest.search(/\n {2}[a-z][\w-]*:\n/);
  return end === -1 ? workflow.slice(start) : workflow.slice(start, start + marker.length + end);
}

test('the Rust compile job does not delete runner toolchains or create a swapfile', () => {
  const build = jobBlock('rust-build');
  for (const forbidden of ['Prepare the runner', 'runner-budget.txt', 'AGENT_TOOLSDIRECTORY', 'buildmesh-swap', 'mkswap', 'swapon']) {
    assert.equal(build.includes(forbidden), false, `rust-build still contains ${forbidden}`);
  }
});
