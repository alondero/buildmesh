import { createHash } from 'node:crypto';
import { existsSync, readdirSync, readFileSync, statSync, utimesSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

function hashFile(file) {
  return createHash('sha256').update(readFileSync(file)).digest('hex');
}

function filesUnder(root) {
  if (!existsSync(root)) return [];
  const files = [];
  const walk = (dir) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const path = join(dir, entry.name);
      if (entry.isDirectory()) walk(path);
      else if (entry.isFile()) files.push(path);
    }
  };
  walk(root);
  return files;
}

export function snapshotTree(root) {
  const snapshot = new Map();
  for (const file of filesUnder(root)) {
    const stat = statSync(file);
    snapshot.set(relative(root, file), {
      hash: hashFile(file),
      atimeMs: stat.atimeMs,
      mtimeMs: stat.mtimeMs,
    });
  }
  return snapshot;
}

export function restoreUnchangedTree(root, snapshot) {
  for (const file of filesUnder(root)) {
    const previous = snapshot.get(relative(root, file));
    if (!previous || previous.hash !== hashFile(file)) continue;
    utimesSync(file, new Date(previous.atimeMs), new Date(previous.mtimeMs));
  }
}

async function buildBundles() {
  const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
  process.chdir(root);
  const dist = join(root, 'dist');
  const before = snapshotTree(dist);
  const { build } = await import('vite');
  await build();
  await build({ mode: 'mobile' });
  restoreUnchangedTree(dist, before);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  await buildBundles();
}
