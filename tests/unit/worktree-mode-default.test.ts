import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { DEFAULT_WORKTREE_MODE } from '../../src/types/generated/WorktreeModeDefaults';
import { DEFAULT_MESH_CREATE_SETTINGS } from '../../src/lib/meshCreateSettings';
import { wireToFormMode } from '../../src/stores/meshSettingsStore';

describe('worktree mode default', () => {
  it('uses the backend-exported default at both frontend fallback seams', () => {
    expect(wireToFormMode(null)).toBe(DEFAULT_WORKTREE_MODE);
    expect(wireToFormMode('anything-else')).toBe(DEFAULT_WORKTREE_MODE);
    expect(wireToFormMode('branched')).toBe('branched');
    expect(wireToFormMode('detached')).toBe('detached');
    expect(DEFAULT_MESH_CREATE_SETTINGS.worktreeMode).toBe(DEFAULT_WORKTREE_MODE);
  });

  it('does not restate the default value in the frontend fallback seams', () => {
    for (const path of ['src/stores/meshSettingsStore.ts', 'src/lib/meshCreateSettings.ts']) {
      const source = readFileSync(path, 'utf8');
      expect(source, path).not.toMatch(/const\s+DEFAULT_WORKTREE_MODE[^=]*=\s*['"]/);
      expect(source, path).not.toMatch(/worktreeMode:\s*['"]/);
    }
  });
});
