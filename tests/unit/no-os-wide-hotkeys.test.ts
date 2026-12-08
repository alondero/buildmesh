/**
 * Buildmesh registers no OS-wide hotkeys.
 *
 * An OS-wide hotkey is delivered to the registering process whichever
 * application is in front, and Windows does not deliver the keystroke to the
 * foreground application at all. Buildmesh's app shortcuts used to be
 * registered that way and unregistered on focus loss; when the focus-lost
 * event did not arrive, Ctrl+T in a browser spawned a Buildmesh agent instead
 * of opening a tab. App shortcuts are matched inside the window now
 * (`useWindowShortcuts`), and this test keeps the OS-wide registration path
 * out of every layer that could reintroduce it: the npm package, the Rust
 * plugin, its capability permissions and any source import.
 */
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
