import { describe, it, expect, beforeEach, vi } from 'vitest';
import { invoke } from '@tauri-apps/api/core';
import {
  applyMeshCreateSettings,
  DEFAULT_MESH_CREATE_SETTINGS,
  portabilityWork,
  type MeshCreateSettings,
} from '../../src/lib/meshCreateSettings';

const mockInvoke = invoke as ReturnType<typeof vi.fn>;

function settings(overrides: Partial<MeshCreateSettings> = {}): MeshCreateSettings {
  return { ...DEFAULT_MESH_CREATE_SETTINGS, ...overrides };
}

function commands(): string[] {
  return mockInvoke.mock.calls.map(([cmd]) => cmd as string);
}

describe('applyMeshCreateSettings', () => {
  beforeEach(() => {
    mockInvoke.mockReset();
    mockInvoke.mockImplementation(async () => null);
  });

  it('writes nothing when every choice matches what creation decided', async () => {
    const outcome = await applyMeshCreateSettings(9, settings());

    expect(outcome).toEqual({
      failures: [],
      portabilityPrUrl: null,
      portabilityPrSkipped: false,
    });
    expect(commands()).toEqual([]);
  });

  it('writes the worktree flag and the warm pool together when the choice differs', async () => {
    await applyMeshCreateSettings(9, settings({ useWorktree: false, derivedUseWorktree: true }));

    expect(mockInvoke).toHaveBeenCalledWith('update_mesh_use_worktree', {
      meshId: 9,
      useWorktree: false,
    });
    expect(mockInvoke).toHaveBeenCalledWith('update_mesh_pool_size', {
      meshId: 9,
      poolSize: 0,
    });
  });

  it('turns the warm pool back on when worktrees are chosen over creation\'s answer', async () => {
    await applyMeshCreateSettings(9, settings({ useWorktree: true, derivedUseWorktree: false }));

    expect(mockInvoke).toHaveBeenCalledWith('update_mesh_use_worktree', {
      meshId: 9,
      useWorktree: true,
    });
    expect(mockInvoke).toHaveBeenCalledWith('update_mesh_pool_size', {
      meshId: 9,
      poolSize: 1,
    });
  });

  it('writes the worktree mode only when it is not the default', async () => {
    await applyMeshCreateSettings(9, settings({ worktreeMode: 'branched' }));
    expect(commands()).toEqual([]);

    mockInvoke.mockClear();
    await applyMeshCreateSettings(9, settings({ worktreeMode: 'detached' }));
    expect(mockInvoke).toHaveBeenCalledWith('update_mesh_column', {
      meshId: 9,
      column: 'worktree_mode',
      value: 'detached',
    });
  });

  it('leaves a fresh starting point alone so the resolved base ref survives', async () => {
    await applyMeshCreateSettings(9, settings({ baseRef: 'fresh' }));
    expect(commands()).toEqual([]);

    mockInvoke.mockClear();
    await applyMeshCreateSettings(9, settings({ baseRef: 'head' }));
    expect(mockInvoke).toHaveBeenCalledWith('update_worktree_base_ref', {
      meshId: 9,
      baseRef: 'head',
    });
  });

  it('ignores the worktree mode and starting point when worktrees are off', async () => {
    const outcome = await applyMeshCreateSettings(
      9,
      settings({
        useWorktree: false,
        derivedUseWorktree: true,
        worktreeMode: 'detached',
        baseRef: 'head',
        defaultProvider: 'codex',
      }),
    );

    expect(outcome.failures).toEqual([]);
    expect(commands()).not.toContain('update_worktree_base_ref');
    expect(
      mockInvoke.mock.calls.filter(
        ([cmd, args]) =>
          cmd === 'update_mesh_column' && (args as { column?: string }).column === 'worktree_mode',
      ),
    ).toHaveLength(0);
    expect(mockInvoke).toHaveBeenCalledWith('update_mesh_column', {
      meshId: 9,
      column: 'default_provider',
      value: 'codex',
    });
  });
  it('writes the default provider only when one was chosen', async () => {
    await applyMeshCreateSettings(9, settings({ defaultProvider: '' }));
    expect(commands()).toEqual([]);

    mockInvoke.mockClear();
    await applyMeshCreateSettings(9, settings({ defaultProvider: 'codex' }));
    expect(mockInvoke).toHaveBeenCalledWith('update_mesh_column', {
      meshId: 9,
      column: 'default_provider',
      value: 'codex',
    });
  });

  it('attempts every setting even when one fails, and reports each failure', async () => {
    mockInvoke.mockImplementation(async (cmd: string) => {
      if (cmd === 'update_mesh_use_worktree') throw new Error('database is locked');
      return null;
    });

    const outcome = await applyMeshCreateSettings(
      9,
      settings({
        useWorktree: true,
        derivedUseWorktree: false,
        worktreeMode: 'detached',
        baseRef: 'head',
        defaultProvider: 'codex',
      }),
    );

    expect(commands()).toContain('update_mesh_pool_size');
    expect(commands()).toContain('update_mesh_column');
    expect(commands()).toContain('update_worktree_base_ref');
    expect(outcome.failures).toHaveLength(1);
    expect(outcome.failures[0]).toMatch(/Isolated worktrees/);
    expect(outcome.failures[0]).toMatch(/database is locked/);
  });

  it('opens the portability PR only when it was asked for', async () => {
    const withoutPr = await applyMeshCreateSettings(9, settings());
    expect(withoutPr.portabilityPrUrl).toBeNull();
    expect(commands()).not.toContain('create_ai_context_portability_pr');

    mockInvoke.mockClear();
    mockInvoke.mockImplementation(async () => 'https://github.com/o/r/pull/3');
    const withPr = await applyMeshCreateSettings(9, settings({ openPortabilityPr: true }));
    expect(mockInvoke).toHaveBeenCalledWith('create_ai_context_portability_pr', { meshId: 9 });
    expect(withPr.portabilityPrUrl).toBe('https://github.com/o/r/pull/3');
  });

  it('treats nothing-to-port as an outcome rather than a failed setting', async () => {
    mockInvoke.mockImplementation(async (cmd: string) => {
      if (cmd === 'create_ai_context_portability_pr') {
        throw new Error(
          'Nothing to port: AGENTS.md and .agents/skills already exist, or no CLAUDE.md / .claude/skills was found.',
        );
      }
      return null;
    });

    const outcome = await applyMeshCreateSettings(9, settings({ openPortabilityPr: true }));
    expect(outcome.portabilityPrUrl).toBeNull();
    expect(outcome.portabilityPrSkipped).toBe(true);
    expect(outcome.failures).toEqual([]);
  });

  it('reports a portability PR that could not be opened', async () => {
    mockInvoke.mockImplementation(async (cmd: string) => {
      if (cmd === 'create_ai_context_portability_pr') throw new Error('gh: not authenticated');
      return null;
    });

    const outcome = await applyMeshCreateSettings(9, settings({ openPortabilityPr: true }));
    expect(outcome.portabilityPrUrl).toBeNull();
    expect(outcome.portabilityPrSkipped).toBe(false);
    expect(outcome.failures).toHaveLength(1);
    expect(outcome.failures[0]).toMatch(/Portability PR/);
  });
});

describe('portabilityWork', () => {
  const base = {
    claude_md_exists: false,
    agents_md_exists: false,
    skills_dir_exists: false,
    skill_count: 0,
    agents_skills_exists: false,
    gitignore_has_agent_patterns: false,
  };

  it('reports nothing to port for a repository without Claude context', () => {
    expect(portabilityWork(base).needed).toBe(false);
  });

  it('reports nothing to port when the mirrors already exist', () => {
    const status = {
      ...base,
      claude_md_exists: true,
      agents_md_exists: true,
      skills_dir_exists: true,
      agents_skills_exists: true,
      gitignore_has_agent_patterns: true,
    };
    expect(portabilityWork(status).needed).toBe(false);
  });

  it('names what the PR would add', () => {
    const status = {
      ...base,
      claude_md_exists: true,
      skills_dir_exists: true,
      skill_count: 3,
      gitignore_has_agent_patterns: true,
    };
    const work = portabilityWork(status);
    expect(work.needed).toBe(true);
    expect(work.summary).toMatch(/AGENTS\.md/);
    expect(work.summary).toMatch(/\.agents\/skills/);
    expect(work.summary).not.toMatch(/gitignore/);
  });

  it('treats a missing agent-harness gitignore block as work on its own', () => {
    const status = {
      ...base,
      claude_md_exists: true,
      agents_md_exists: true,
      gitignore_has_agent_patterns: false,
    };
    const work = portabilityWork(status);
    expect(work.needed).toBe(true);
    expect(work.summary).toMatch(/gitignore/);
  });
});
