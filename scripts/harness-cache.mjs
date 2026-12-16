import { createHash, randomUUID } from 'node:crypto';
import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, relative } from 'node:path';
import { saveJson } from './harness-state.mjs';
import { stateBase } from './harness-lanes.mjs';

const MAX_AGE_MS = 14 * 24 * 60 * 60 * 1000;
const STALE_STAGING_MS = 60 * 60 * 1000;

export function gateCacheDirectory(env = process.env) {
  if (['0', 'off', 'false'].includes(String(env.BUILDMESH_GATE_CACHE ?? '').toLowerCase())) return null;
  if (env.BUILDMESH_GATE_CACHE_DIR) return env.BUILDMESH_GATE_CACHE_DIR;
  return join(stateBase(env) ?? tmpdir(), 'buildmesh', 'gate-results');
}

const safe = name => String(name).replace(/[^\w.-]/g, '_').replace(/^\.+$/, '_');
const entryPath = (dir, id, key) => join(dir, safe(id), `${safe(key)}.json`);
const artifactPath = (dir, id, key) => join(dir, safe(id), `${safe(key)}.files`);

export function artifactDigest(dir) {
  const hash = createHash('sha256');
  const files = readdirSync(dir, { recursive: true, withFileTypes: true })
    .filter(entry => entry.isFile())
    .map(entry => join(entry.parentPath, entry.name))
    .sort((a, b) => relative(dir, a).localeCompare(relative(dir, b), 'en'));
  for (const file of files) {
    hash.update(relative(dir, file).replaceAll('\\', '/')).update('\0').update(readFileSync(file)).update('\0');
  }
  return files.length ? hash.digest('hex') : null;
}

function replaceDirectory(from, to) {
  const staged = `${to}.tmp-${randomUUID()}`;
  try {
    mkdirSync(dirname(to), { recursive: true });
    cpSync(from, staged, { recursive: true });
    const digest = artifactDigest(staged);
    rmSync(to, { recursive: true, force: true });
    renameSync(staged, to);
    return digest;
  } finally {
    rmSync(staged, { recursive: true, force: true });
  }
}

export function readSharedGate(dir, id, inputs, key = inputs) {
  if (!dir) return null;
  try {
    const row = JSON.parse(readFileSync(entryPath(dir, id, key), 'utf8'));
    return row?.outcome === 'PASS' && row.inputs === inputs && row.id === id ? row : null;
  } catch { return null; }
}

export function writeSharedGate(dir, row, { root, artifacts = null, key = row?.inputs } = {}) {
  if (!dir || row?.outcome !== 'PASS' || typeof row.inputs !== 'string') return false;
  try {
    const entry = entryPath(dir, row.id, key);
    let artifactDigestValue;
    if (artifacts) {
      rmSync(entry, { force: true });
      artifactDigestValue = replaceDirectory(artifacts, artifactPath(dir, row.id, key));
      if (!artifactDigestValue) return false;
    }
    saveJson(entry, { ...row, cached: undefined, sharedFrom: root ?? null, sharedAt: new Date().toISOString(), artifactDigest: artifactDigestValue });
    return true;
  } catch { return false; }
}

export function restoreSharedArtifacts(dir, row, dest, key = row?.inputs) {
  if (!dir || !row?.artifactDigest) return false;
  const files = artifactPath(dir, row.id, key);
  try {
    if (!existsSync(files)) return false;
    if (replaceDirectory(files, dest) === row.artifactDigest) return true;
    rmSync(dest, { recursive: true, force: true });
    return false;
  } catch { return false; }
}

export function pruneSharedGates(dir, now = Date.now()) {
  if (!dir) return;
  let gates;
  try { gates = readdirSync(dir, { withFileTypes: true }).filter(entry => entry.isDirectory()); } catch { return; }
  for (const gate of gates) {
    const folder = join(dir, gate.name);
    let names;
    try { names = readdirSync(folder); } catch { continue; }
    for (const name of names) {
      const path = join(folder, name);
      if (/\.files\.tmp-[0-9a-f-]+$/.test(name)) {
        try { if (now - statSync(path).mtimeMs >= STALE_STAGING_MS) rmSync(path, { recursive: true, force: true }); } catch {}
        continue;
      }
      if (!name.endsWith('.json')) continue;
      try {
        if (now - statSync(path).mtimeMs < MAX_AGE_MS) continue;
        rmSync(path, { force: true });
        rmSync(`${path.slice(0, -'.json'.length)}.files`, { recursive: true, force: true });
      } catch {}
    }
  }
}
