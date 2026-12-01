import { spawnSync } from 'node:child_process';
import { exactTestBatches, listCargoUnitTests, listedUnitTests, partitionUnitTests, readShards } from './rust-shards.mjs';
import { artifactLibrary, directTestEnv } from './rust-test-artifact.mjs';

const label = process.argv[2];

function listDirectUnitTests(cwd, executable) {
  const result = spawnSync(executable, ['--list'], {
    cwd,
    env: directTestEnv(cwd),
    encoding: 'utf8',
    maxBuffer: 4 * 1024 * 1024,
  });
  if (result.error) throw result.error;
  if (result.status !== 0) throw new Error(`Listing ${executable} failed (exit ${result.status}):\n${result.stdout}${result.stderr}`);
  return listedUnitTests(result.stdout);
}

try {
  const cwd = process.cwd();
  const shards = readShards();
  if (!shards.some(shard => shard.label === label)) throw new Error(`Unknown Rust shard: ${label}`);
  const lib = artifactLibrary(cwd);
  const names = partitionUnitTests(shards, lib ? listDirectUnitTests(cwd, lib.executable) : listCargoUnitTests()).get(label);
  console.log(`Rust shard ${label}: ${names.length} assigned tests`);
  for (const batch of exactTestBatches(names)) {
    const result = lib
      ? spawnSync(lib.executable, ['--exact', ...batch], { cwd, env: directTestEnv(cwd), stdio: 'inherit' })
      : spawnSync('cargo', ['test', '--locked', '--lib', '--', '--exact', ...batch], { stdio: 'inherit' });
    if (result.error) throw result.error;
    if (result.status !== 0 && !process.exitCode) process.exitCode = result.status ?? 1;
  }
} catch (error) {
  console.error(`::error::${error.message}`);
  process.exitCode = 1;
}
