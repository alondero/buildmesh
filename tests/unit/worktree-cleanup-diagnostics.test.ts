/**
 * Blocked worktree cleanup diagnostics (issue #2139).
 *
 * The old toast hid the worktree path and the error reason, gave no recovery
 * action, and repeated itself on every drain. These tests pin the two halves
 * the new surface is judged on: the diagnostics block a user can copy, and the
 * labels that make a persisted queue row readable at a glance.
 */

import { describe, it, expect } from 'vitest';
import {
  formatCleanupDiagnostics,
  holderActions,
  holderSummary,
  lastAttemptLabel,
  nextRetryLabel,
  operationLabel,
  recommendedHolderAction,
} from '../../src/lib/worktreeCleanupDiagnostics';
import type { PendingWorktreeRemoval } from '../../src/types/generated/PendingWorktreeRemoval';
import type { BlockingProcess } from '../../src/types/generated/BlockingProcess';

const BLOCKED: PendingWorktreeRemoval = {
  worktree_path: 'C:/repo/.claude/worktrees/agent-node',
  node_name: 'agent-node',
  attempt_count: 3,
  last_attempt_at: 1_700_000_000_000,
  last_operation: 'rename-worktree-to-staging',
  last_error: 'The process cannot access the file because it is being used by another process. (os error 32)',
  retry_not_before: 1_700_000_300_000,
  notified_error: 'rename-worktree-to-staging: The process cannot access the file because it is being used by another process. (os error 32)',
};

describe('worktree cleanup diagnostics (#2139)', () => {
  it('names the failed operation in words a user can act on', () => {
    expect(operationLabel('rename-worktree-to-staging')).toMatch(/folder aside/i);
    expect(operationLabel('delete-staged-worktree')).toMatch(/deleting/i);
    expect(operationLabel('never-heard-of-this-step')).toBe(
      'never-heard-of-this-step',
      'an unknown operation still renders, so a new backend step cannot blank the UI',
    );
    expect(operationLabel(null)).toMatch(/no removal attempt/i);
  });

  it('shows when the last attempt ran', () => {
    expect(lastAttemptLabel(BLOCKED, 1_700_000_000_000)).toMatch(/just now/);
    expect(lastAttemptLabel(BLOCKED, 1_700_000_060_000)).toMatch(/1m ago/);
    const fresh = { ...BLOCKED, last_attempt_at: 0 };
    expect(lastAttemptLabel(fresh, 1_700_000_060_000)).toBe('never attempted');
  });

  it('reads the backoff as a countdown, "due now" and the launch fallback', () => {
    const now = 1_700_000_000_000;
    expect(nextRetryLabel(BLOCKED, now)).toBe('backing off for another 5m');
    expect(nextRetryLabel(BLOCKED, 1_700_000_299_000)).toBe('backing off for another 1s');
    expect(nextRetryLabel(BLOCKED, 1_700_000_400_000)).toBe('due now');
    expect(nextRetryLabel({ ...BLOCKED, retry_not_before: 0 }, now)).toBe(
      'on the next launch or close',
    );
    expect(nextRetryLabel({ ...BLOCKED, last_attempt_at: 0 }, now)).toBe(
      'on the next launch or close',
    );
  });

  it('copies everything a maintainer needs to diagnose the block', () => {
    const blockers: BlockingProcess[] = [
      {
        pid: 5212,
        name: 'powershell.exe',
        executable_path: 'C:/Windows/System32/WindowsPowerShell/v1.0/powershell.exe',
        reason: 'working-directory',
        detail: 'C:/repo/.claude/worktrees/agent-node/child',
        handle_count: 2,
        exited: false,
        recommended_action: 'end-process',
      },
    ];

    const text = formatCleanupDiagnostics(BLOCKED, blockers);

    expect(text).toContain('Node: agent-node');
    expect(text).toContain('Worktree path: C:/repo/.claude/worktrees/agent-node');
    expect(text).toContain('Failed operation: rename-worktree-to-staging');
    expect(text).toContain('Last error: The process cannot access the file');
    expect(text).toContain('os error 32');
    expect(text).toContain('Attempts: 3');
    // The diagnosis is part of the diagnostics, not a separate surface.
    expect(text).toContain('Processes holding the folder (1)');
    expect(text).toContain('powershell.exe (pid 5212) — working-directory');
    expect(text).toContain('C:/repo/.claude/worktrees/agent-node/child');
    expect(text).toContain('[2 open handle(s)]');
    // Eight fixed lines, the blocker header and one line per process.
    expect(text.split('\n').length).toBe(10);
  });

  it('says when the blocker diagnosis has not run instead of implying none exists', () => {
    // An empty diagnosis must not read as "nothing holds the folder" — the
    // error already says otherwise.
    const text = formatCleanupDiagnostics(BLOCKED, []);
    expect(text).toMatch(/not diagnosed yet/i);
    expect(text).not.toMatch(/\(0\)/);
  });

  const SHELL: BlockingProcess = {
    pid: 100,
    name: 'pwsh.exe',
    executable_path: null,
    reason: 'working-directory',
    detail: 'C:/repo/wt/src',
    handle_count: 1,
    exited: false,
    recommended_action: 'end-process',
  };
  const WATCHER: BlockingProcess = {
    ...SHELL,
    pid: 200,
    name: 'explorer.exe',
    reason: 'open-handle',
    handle_count: 3,
    recommended_action: 'release-handles',
  };
  const DEAD: BlockingProcess = {
    ...SHELL,
    pid: 300,
    name: 'powershell.exe',
    exited: true,
    recommended_action: 'release-handles',
  };
  const OURSELVES: BlockingProcess = {
    ...WATCHER,
    pid: 400,
    name: 'buildmesh.exe',
    recommended_action: 'none',
  };

  it('describes a holder by how it holds the folder and what state it is in', () => {
    expect(holderSummary(SHELL)).toBe('pwsh.exe (pid 100) — running inside the folder — 1 open handle');
    expect(holderSummary(WATCHER)).toBe('explorer.exe (pid 200) — has the folder open — 3 open handles');
    expect(holderSummary(DEAD)).toBe(
      'powershell.exe (pid 300) — running inside the folder — already exited — 1 open handle',
    );
    expect(holderSummary({ ...SHELL, name: null, reason: 'a-new-signal', handle_count: 0 })).toBe(
      'unknown process (pid 100) — a-new-signal',
    );
  });

  it('offers only the recoveries that can work on a holder', () => {
    expect(holderActions(SHELL)).toEqual(['release-handles', 'end-process']);
    expect(holderActions(WATCHER)).toEqual(['release-handles', 'end-process']);
    expect(holderActions(DEAD)).toEqual(['release-handles']);
    expect(holderActions({ ...SHELL, handle_count: 0 })).toEqual(['end-process']);
    expect(holderActions(OURSELVES)).toEqual([]);
  });

  it('force remove ends what lives in the folder and only releases what looks into it', () => {
    expect(recommendedHolderAction(SHELL)).toBe('end-process');
    expect(recommendedHolderAction(WATCHER)).toBe('release-handles');
    expect(recommendedHolderAction(DEAD)).toBe('release-handles');
    expect(recommendedHolderAction(OURSELVES)).toBeNull();
    expect(recommendedHolderAction({ ...SHELL, recommended_action: 'a-new-action' })).toBeNull();
  });

  it('labels a delete in place', () => {
    expect(operationLabel('delete-worktree-in-place')).toMatch(/where it stands/i);
  });
});
