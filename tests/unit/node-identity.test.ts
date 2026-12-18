import { describe, expect, it } from 'vitest';
import {
  archivedNodeIdentity,
  closePromptIdentity,
  nodeIdentity,
  nodeIdentityBranchText,
} from '../../src/lib/nodeIdentity';

describe('node identity', () => {
  it('keeps a semantically renamed worktree node tied to its immutable branch slug', () => {
    const identity = nodeIdentity({
      name: 'lanky-knotty-bank',
      path: '/repos/demo',
      branch: 'origin/main',
      use_worktree: true,
      worktree_name: 'upgraded-nipping-buzzard',
      worktree_path: null,
    });

    expect(identity).toEqual({
      displayName: 'lanky-knotty-bank',
      worktreeSlug: 'upgraded-nipping-buzzard',
      isWorktree: true,
      workingPath: '/repos/demo/.claude/worktrees/upgraded-nipping-buzzard',
      baseRef: 'origin/main',
      displayDiffersFromSlug: true,
    });
    expect(nodeIdentityBranchText(identity)).toBe('branch: upgraded-nipping-buzzard');
  });

  it('tracks a manual display rename that contains spaces and punctuation', () => {
    const identity = nodeIdentity({
      name: 'Auth refresh: token rotation',
      path: '/repos/demo',
      branch: 'origin/main',
      use_worktree: true,
      worktree_name: 'bold-keen-brook',
      worktree_path: '/worktrees/bold-keen-brook',
    });

    expect(identity.isWorktree).toBe(true);
    expect(identity.worktreeSlug).toBe('bold-keen-brook');
    expect(identity.displayName).toBe('Auth refresh: token rotation');
    expect(identity.displayDiffersFromSlug).toBe(true);
    expect(identity.workingPath).toBe('/worktrees/bold-keen-brook');
  });

  it('treats a root node as the repository root rather than inventing a branch', () => {
    const identity = nodeIdentity({
      name: 'root-agent',
      path: '/repos/demo',
      branch: 'origin/main',
      use_worktree: false,
      worktree_name: null,
    });

    expect(identity).toEqual({
      displayName: 'root-agent',
      worktreeSlug: null,
      isWorktree: false,
      workingPath: '/repos/demo',
      baseRef: 'origin/main',
      displayDiffersFromSlug: false,
    });
    expect(nodeIdentityBranchText(identity)).toBe('Repository root');
  });

  it('treats a legacy worktree row without a slug as a repository-root node', () => {
    const identity = nodeIdentity({
      name: 'legacy-node',
      path: '/repos/demo',
      branch: 'main',
      use_worktree: true,
      worktree_name: '   ',
    });

    expect(identity.isWorktree).toBe(false);
    expect(identity.worktreeSlug).toBeNull();
    expect(identity.workingPath).toBe('/repos/demo');
  });

  it('does not report a mismatch while the display title still equals the slug', () => {
    const identity = nodeIdentity({
      name: 'bold-keen-brook',
      path: '/repos/demo',
      branch: 'origin/main',
      use_worktree: true,
      worktree_name: 'bold-keen-brook',
    });

    expect(identity.displayDiffersFromSlug).toBe(false);
    expect(nodeIdentityBranchText(identity)).toBe('branch: bold-keen-brook');
  });

  it('builds the same identity vocabulary for archived sessions', () => {
    const identity = archivedNodeIdentity({
      first_message: 'Rename the display title only',
      branch: 'origin/main',
      cwd: '/repos/demo/.worktrees/upgraded-nipping-buzzard',
      worktree_name: 'upgraded-nipping-buzzard',
    });

    expect(identity.isWorktree).toBe(true);
    expect(identity.worktreeSlug).toBe('upgraded-nipping-buzzard');
    expect(identity.displayName).toBe('Rename the display title only');
    expect(identity.displayDiffersFromSlug).toBe(true);
    expect(identity.workingPath).toBe('/repos/demo/.worktrees/upgraded-nipping-buzzard');
    expect(identity.baseRef).toBe('origin/main');
  });

  it('derives a close-confirmation identity from the worktree path when the live row was not passed', () => {
    const identity = closePromptIdentity({
      nodeName: 'lanky-knotty-bank',
      worktreePath: '/repos/demo/.worktrees/upgraded-nipping-buzzard/',
    });

    expect(identity.isWorktree).toBe(true);
    expect(identity.worktreeSlug).toBe('upgraded-nipping-buzzard');
    expect(identity.displayDiffersFromSlug).toBe(true);
    expect(identity.workingPath).toBe('/repos/demo/.worktrees/upgraded-nipping-buzzard/');
  });

  it('prefers the live stored slug over the path segment in close confirmations', () => {
    const identity = closePromptIdentity({
      nodeName: 'manual title',
      worktreePath: '/repos/demo/.worktrees/custom-folder',
      worktreeSlug: 'bold-keen-brook',
      baseRef: 'origin/main',
    });

    expect(identity.worktreeSlug).toBe('bold-keen-brook');
    expect(identity.baseRef).toBe('origin/main');
    expect(identity.displayDiffersFromSlug).toBe(true);
  });

  it('keeps a root active-session close free of a worktree branch', () => {
    const identity = closePromptIdentity({ nodeName: 'root-agent', worktreePath: null });

    expect(identity.isWorktree).toBe(false);
    expect(identity.worktreeSlug).toBeNull();
    expect(nodeIdentityBranchText(identity)).toBe('Repository root');
  });
});
