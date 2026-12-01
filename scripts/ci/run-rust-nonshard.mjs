import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { artifactLibrary, artifactTargets, directTestEnv } from './rust-test-artifact.mjs';

function run(cwd, executable, args) {
  const result = spawnSync(executable, args, { cwd, env: directTestEnv(cwd), stdio: 'inherit' });
  if (result.error) throw result.error;
  if (result.status !== 0) {
    process.exitCode = result.status ?? 1;
    return false;
  }
  return true;
}

try {
  const cwd = process.cwd();
  const targets = artifactTargets(cwd);
  if (!targets) throw new Error('The Rust test-binary artifact is missing. Restore src-tauri/test-binaries before running the non-shard pass.');
  const lib = artifactLibrary(cwd);
  const integrationFiles = fs.readdirSync(path.join(cwd, 'tests'))
    .filter(file => file.endsWith('.rs'))
    .map(file => file.slice(0, -3))
    .sort();
  const integrationTargets = targets
    .filter(target => target.kinds.includes('test'))
    .map(target => target.name)
    .sort();
  if (JSON.stringify(integrationFiles) !== JSON.stringify(integrationTargets)) {
    throw new Error(`The test-binary artifact does not match tests/*.rs. files=${integrationFiles.join(',') || '(none)'} artifact=${integrationTargets.join(',') || '(none)'}`);
  }
  if (!run(cwd, lib.executable, ['export_bindings'])) process.exit(process.exitCode);
  for (const name of integrationFiles) {
    const target = targets.find(candidate => candidate.name === name && candidate.kinds.includes('test'));
    if (!run(cwd, target.executable, [])) process.exit(process.exitCode);
  }
} catch (error) {
  console.error(`::error::${error.message}`);
  process.exitCode = 1;
}
