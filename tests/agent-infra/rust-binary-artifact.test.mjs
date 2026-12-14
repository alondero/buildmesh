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

test('rust-build packages and uploads the compiled Rust test binaries', () => {
  const build = jobBlock('rust-build');
  assert.ok(build.includes('node scripts/ci/package-rust-test-binaries.mjs'), 'rust-build does not package the compiled test binaries');
  assert.ok(build.includes('name: rust-test-binaries'), 'rust-build does not upload the rust-test-binaries artifact');
  assert.ok(build.includes('path: src-tauri/test-binaries'), 'rust-build uploads the wrong test-binary path');
});

test('Rust test jobs restore the binary artifact instead of the Cargo target cache', () => {
  for (const job of ['rust-tests', 'rust-nonshard']) {
    const block = jobBlock(job);
    assert.ok(block.includes('name: rust-test-binaries'), `${job} does not download the rust-test-binaries artifact`);
    assert.ok(block.includes('path: src-tauri/test-binaries'), `${job} downloads the test binaries to the wrong path`);
    if (job === 'rust-tests') {
      assert.equal(block.includes('shared-key: linux-rust-target'), false, `${job} still restores the Cargo target cache`);
    } else if (block.includes('shared-key: linux-rust-target')) {
      assert.ok(block.includes("if: steps.rust-doctests.outputs.runnable == 'true'"), `${job} may restore the Cargo target cache only for runnable doctests`);
    }
    assert.ok(block.includes('chmod -R +x src-tauri/test-binaries/bin'), `${job} does not restore executable bits on the test binaries`);
    if (job === 'rust-tests') {
      assert.equal(block.includes('Setup Rust'), false, `${job} still installs a Rust toolchain it does not use`);
    } else if (block.includes('Setup Rust')) {
      assert.ok(block.includes("if: steps.rust-doctests.outputs.runnable == 'true'"), `${job} may install a Rust toolchain only for runnable doctests`);
    }
  }
});

test('rust-build lints with strict Clippy before packaging the test binaries (#1491)', () => {
  const build = jobBlock('rust-build');
  const clippy = build.indexOf('cargo clippy --locked --all-targets -- -D warnings');
  assert.notEqual(clippy, -1, 'rust-build does not run strict Clippy over all targets');
  assert.ok(build.includes('components: clippy'), 'rust-build does not install the clippy component (dtolnay installs a minimal profile)');
  assert.ok(clippy > build.indexOf('npm run build:mobile'), 'strict Clippy must run after the mobile bundle it embeds');
  assert.ok(clippy < build.indexOf('package-rust-test-binaries.mjs'), 'strict Clippy must run before the test binaries are packaged');
  assert.match(
    jobBlock('rust-bindings').match(/needs: \[[^\]]*\]/)?.[0] ?? '',
    /rust-build/,
    '`rust-bindings` no longer requires `rust-build`, so strict Clippy would run off the merge path',
  );
});

test('the non-shard pass runs export and integration binaries directly', () => {
  assert.ok(jobBlock('rust-nonshard').includes('run-rust-nonshard.mjs'), 'rust-nonshard does not use the direct test-binary runner');
});
