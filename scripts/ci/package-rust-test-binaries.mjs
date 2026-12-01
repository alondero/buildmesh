import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { compileOwnedTestBinaries } from '../rust-test-shards.mjs';
import { repoRoot } from './rust-shards.mjs';

export async function packageRustTestBinaries(crateDir) {
  const artifactDir = path.join(crateDir, 'test-binaries');
  const binDir = path.join(artifactDir, 'bin');
  const compiled = await compileOwnedTestBinaries(crateDir, {
    snapshotDir: binDir,
    env: process.env,
    stream: true,
  });
  fs.writeFileSync(path.join(artifactDir, 'manifest.json'), JSON.stringify({
    targets: compiled.executables.map(({ kinds, name, executable }) => ({ kinds, name, file: path.basename(executable) })),
  }, null, 2));
  return { artifactDir, targets: compiled.executables.length };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const result = await packageRustTestBinaries(path.join(repoRoot, 'src-tauri'));
    console.log(`Packaged ${result.targets} Rust test executables in ${result.artifactDir}`);
  } catch (error) {
    console.error(`::error::${error.message}`);
    process.exitCode = 1;
  }
}
