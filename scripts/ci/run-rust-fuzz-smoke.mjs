import { spawnSync } from 'node:child_process';
import { artifactLibrary, directTestEnv } from './rust-test-artifact.mjs';

try {
  const cwd = process.cwd();
  const lib = artifactLibrary(cwd);
  if (!lib) throw new Error('The Rust test-binary artifact is missing. Restore src-tauri/test-binaries before running the HTTP fuzz smoke.');
  const result = spawnSync(lib.executable, ['http::fuzz', '--nocapture'], { cwd, env: directTestEnv(cwd), stdio: 'inherit' });
  if (result.error) throw result.error;
  if (result.status !== 0) process.exitCode = result.status ?? 1;
} catch (error) {
  console.error(`::error::${error.message}`);
  process.exitCode = 1;
}
