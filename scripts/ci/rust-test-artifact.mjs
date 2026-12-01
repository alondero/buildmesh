import fs from 'node:fs';
import path from 'node:path';
import { cargoConfigEnv, libraryTestExecutable } from '../rust-test-shards.mjs';

export function artifactTargets(cwd) {
  const root = path.join(cwd, 'test-binaries');
  const manifestPath = path.join(root, 'manifest.json');
  if (!fs.existsSync(manifestPath)) return null;
  const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
  if (!Array.isArray(manifest.targets)) throw new Error(`${manifestPath} has no targets array.`);
  return manifest.targets.map((target) => {
    if (!target.name || !Array.isArray(target.kinds) || !target.file) throw new Error(`${manifestPath} has a target without name, kinds, and file.`);
    const executable = path.join(root, 'bin', target.file);
    if (!fs.existsSync(executable)) throw new Error(`${manifestPath} names missing test executable ${executable}.`);
    return { ...target, executable };
  });
}

export function artifactLibrary(cwd) {
  const targets = artifactTargets(cwd);
  if (!targets) return null;
  const lib = libraryTestExecutable(targets);
  if (!lib) throw new Error('The test-binary artifact has no library test executable.');
  return lib;
}

export function directTestEnv(cwd) {
  return { ...cargoConfigEnv(cwd), ...process.env, CARGO_MANIFEST_DIR: cwd };
}
