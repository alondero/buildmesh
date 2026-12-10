import { describe, it, expect } from 'vitest';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';

const REPO_ROOT = resolve(__dirname, '../..');
const read = (path: string) => readFileSync(resolve(REPO_ROOT, path), 'utf8');

function sourceFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry);
    if (statSync(full).isDirectory()) out.push(...sourceFiles(full));
    else if (/\.(ts|tsx)$/.test(entry)) out.push(full);
  }
  return out;
}

describe('no OS-wide hotkeys', () => {
  it('does not depend on the Tauri global-shortcut plugin', () => {
    const pkg = JSON.parse(read('package.json')) as Record<string, Record<string, string> | undefined>;
    const deps = { ...pkg.dependencies, ...pkg.devDependencies };
    expect(Object.keys(deps)).not.toContain('@tauri-apps/plugin-global-shortcut');
    expect(read('src-tauri/Cargo.toml')).not.toMatch(/tauri-plugin-global-shortcut/);
    expect(read('src-tauri/src/lib.rs')).not.toMatch(/global_shortcut/);
  });

  it('grants no global-shortcut permission to the window', () => {
    const capability = JSON.parse(read('src-tauri/capabilities/default.json')) as { permissions: unknown[] };
    const ids = capability.permissions.map(p => (typeof p === 'string' ? p : (p as { identifier: string }).identifier));
    expect(ids.filter(id => id.startsWith('global-shortcut:'))).toEqual([]);
  });

  it('imports no global-shortcut API from the frontend', () => {
    const offenders = sourceFiles(resolve(REPO_ROOT, 'src'))
      .filter(file => readFileSync(file, 'utf8').includes('@tauri-apps/plugin-global-shortcut'));
    expect(offenders).toEqual([]);
  });
});
