/**
 * WorktreeCloseDialog (#643)
 *
 * If the dialog is occluded (another buildmesh window on top, or the WebView
 * loses focus to a system-modal layer), the user has no way to dismiss it
 * via the backdrop click. Escape gives them a focus-independent path that
 * resolves the pending promise as 'cancel', unblocking `closingNodeIds`.
 */

import { describe, it, expect, beforeEach, vi } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import { WorktreeCloseDialog } from '../../src/components/WorktreeCloseDialog/WorktreeCloseDialog';
import { useWorktreeClosePromptStore } from '../../src/stores/worktreeClosePromptStore';
import { nodeIdentity } from '../../src/lib/nodeIdentity';
import type { WorktreeCloseSafety } from '../../src/lib/worktreeClose';
import type { AgentNode } from '../../src/types/generated/AgentNode';
import type { GitStatus } from '../../src/types/generated/GitStatus';

// The dialog reads the uncommitted file list through the shared git-status
// hook; stub it so these tests don't reach for a Tauri backend and can drive
// the rendered list deterministically. Issue #2328 widened the contract:
// `files` is `null` (not `[]`) while nothing has been observed, which is what
// lets the dialog separate "unavailable" from "git reports nothing".
const changed = vi.hoisted(() => ({
  files: [] as GitStatus[] | null,
  loading: false,
  stale: false,
  total: 0,
  truncated: false,
}));
vi.mock('../../src/hooks/useChangedFiles', () => ({
  useChangedFiles: () => ({
    files: changed.files,
    loading: changed.loading,
    error: null,
    stale: changed.stale,
    total: changed.total,
    truncated: changed.truncated,
    refresh: () => {},
  }),
}));

const SAFETY: WorktreeCloseSafety = {
  worktree_path: '/repo/.claude/worktrees/occluded-node',
  has_uncommitted: true,
  has_unpushed: true,
  is_detached: false,
};

describe('WorktreeCloseDialog (#643)', () => {
  beforeEach(() => {
    useWorktreeClosePromptStore.setState({ pending: null });
    changed.files = [];
    changed.loading = false;
    changed.stale = false;
    changed.total = 0;
    changed.truncated = false;
  });

  it('renders nothing when no prompt is pending', () => {
    const { container } = render(<WorktreeCloseDialog />);
    expect(container.firstChild).toBeNull();
  });

  it('focuses Cancel and preserves repository files when confirming a live root session close', async () => {
    const action = useWorktreeClosePromptStore.getState().request('Live session', {...SAFETY,worktree_path:null},'active-session');
    render(<WorktreeCloseDialog />);
    expect(screen.getByRole('heading',{name:'Close active session?'})).toBeTruthy();
    expect(screen.getByText(/Files in the repository will be kept/)).toBeTruthy();
    expect(document.activeElement).toBe(screen.getByRole('button',{name:'Cancel'}));
    fireEvent.click(screen.getByRole('button',{name:'Close session'}));
    await expect(action).resolves.toBe('remove');
  });

  it('renders the header, risk copy, and three choices when a prompt is pending', async () => {
    const actionPromise = useWorktreeClosePromptStore.getState().request('occluded-node', SAFETY);

    render(<WorktreeCloseDialog />);

    expect(screen.getByRole('heading', { name: /Remove agent worktree/i })).toBeTruthy();
    expect(screen.getByText(/has uncommitted changes and unpushed or unmerged commits/)).toBeTruthy();
    expect(screen.getByRole('button', { name: /^cancel$/i })).toBeTruthy();
    expect(screen.getByRole('button', { name: /keep worktree/i })).toBeTruthy();
    expect(screen.getByRole('button', { name: /remove anyway/i })).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: /^cancel$/i }));
    await actionPromise;
  });

  it('resolves the prompt as "cancel" when Escape is pressed (#643)', async () => {
    const actionPromise = useWorktreeClosePromptStore.getState().request('occluded-node', SAFETY);

    render(<WorktreeCloseDialog />);
    // Sanity-check the dialog is up before we send the key.
    expect(screen.getByRole('heading', { name: /Remove agent worktree/i })).toBeTruthy();

    fireEvent.keyDown(document, { key: 'Escape' });

    await expect(actionPromise).resolves.toBe('cancel');
    expect(useWorktreeClosePromptStore.getState().pending).toBeNull();
  });

  it('does not install a keydown listener while no prompt is pending', () => {
    const addSpy = vi.spyOn(document, 'addEventListener');
    expect(useWorktreeClosePromptStore.getState().pending).toBeNull();
    try {
      render(<WorktreeCloseDialog />);
      const keydownRegistrations = addSpy.mock.calls.filter(([type]) => type === 'keydown');
      expect(keydownRegistrations).toHaveLength(0);
    } finally {
      addSpy.mockRestore();
    }
  });

  it('still resolves via the Cancel button (regression guard)', async () => {
    const actionPromise = useWorktreeClosePromptStore.getState().request('occluded-node', SAFETY);

    render(<WorktreeCloseDialog />);
    fireEvent.click(screen.getByRole('button', { name: /^cancel$/i }));

    await expect(actionPromise).resolves.toBe('cancel');
  });

  it('lists the uncommitted files so the user can see what would be discarded', () => {
    changed.files = [
      { path: 'src/app.ts', status: 'modified', additions: 3, deletions: 1 },
      { path: 'README.md', status: 'added', additions: 10, deletions: 0 },
    ];
    useWorktreeClosePromptStore.getState().request('occluded-node', SAFETY);

    render(<WorktreeCloseDialog />);

    expect(screen.getByText('src/app.ts')).toBeTruthy();
    expect(screen.getByText('README.md')).toBeTruthy();
    // Per-file line counts help judge the size of what's being discarded.
    expect(screen.getByText('+3')).toBeTruthy();
    expect(screen.getByText('-1')).toBeTruthy();
  });

  it('says which window of changed files it shows when the list is capped', () => {
    changed.files = [
      { path: 'src/app.ts', status: 'modified', additions: 3, deletions: 1 },
      { path: 'README.md', status: 'added', additions: 10, deletions: 0 },
    ];
    changed.total = 5;
    changed.truncated = true;
    useWorktreeClosePromptStore.getState().request('occluded-node', SAFETY);

    render(<WorktreeCloseDialog />);

    expect(screen.getByText(/Uncommitted files \(2 of 5\)/)).toBeTruthy();
    expect(screen.getByText(/Showing the first 2 of 5 changed files/)).toBeTruthy();
  });

  it('shows a loading placeholder while the uncommitted list is fetching', () => {
    changed.files = null;
    changed.loading = true;
    useWorktreeClosePromptStore.getState().request('occluded-node', SAFETY);

    render(<WorktreeCloseDialog />);

    expect(screen.getByText(/loading/i)).toBeTruthy();
  });

  it('does not falsely reassure when the file list could not be loaded', () => {
    // Issue #2328 gave this case its own signal. The backend already flagged
    // has_uncommitted and no status fetch has ever succeeded for this path,
    // so "no uncommitted files" would wrongly imply nothing is at risk right
    // before the user clicks "Remove anyway".
    changed.files = null;
    changed.loading = false;
    useWorktreeClosePromptStore.getState().request('occluded-node', SAFETY);

    render(<WorktreeCloseDialog />);

    expect(screen.queryByText(/no uncommitted files/i)).toBeNull();
    expect(screen.getByText(/couldn.t list the changed files/i)).toBeTruthy();
  });

  it('reports an observed empty list as an observation, not as reassurance', () => {
    // Git answered, and answered "nothing uncommitted" — a real, distinct
    // outcome from the unavailable case above. The risk sentence above still
    // comes from the backend snapshot and the destructive button is still the
    // user's to press, so this narrows the evidence without softening the
    // warning.
    changed.files = [];
    changed.loading = false;
    useWorktreeClosePromptStore.getState().request('occluded-node', SAFETY);

    render(<WorktreeCloseDialog />);

    expect(screen.getByText(/no uncommitted files right now/i)).toBeTruthy();
    expect(screen.queryByText(/couldn.t list the changed files/i)).toBeNull();
    expect(screen.getByRole('button', { name: /remove anyway/i })).toBeTruthy();
  });

  it('labels preserved rows as last known when a refresh failed', () => {
    changed.files = [
      { path: 'src/app.ts', status: 'modified', additions: 3, deletions: 1 },
    ];
    changed.stale = true;
    useWorktreeClosePromptStore.getState().request('occluded-node', SAFETY);

    render(<WorktreeCloseDialog />);

    expect(screen.getByText('src/app.ts')).toBeTruthy();
    expect(screen.getByText(/last known/i)).toBeTruthy();
  });

  it('omits the file list when there are no uncommitted changes (unpushed-only)', () => {
    changed.files = [];
    useWorktreeClosePromptStore.getState().request('unpushed-node', {
      ...SAFETY,
      has_uncommitted: false,
    });

    render(<WorktreeCloseDialog />);

    // Only the unpushed-commits risk remains; no "uncommitted files" section.
    expect(screen.getByText(/has unpushed or unmerged commits/)).toBeTruthy();
    expect(screen.queryByText(/uncommitted files/i)).toBeNull();
  });

  it('names the durable worktree identity when the display title differs from the branch slug', async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText } });
    const node = {
      id: 9,
      name: 'lanky-knotty-bank',
      path: '/repos/demo',
      branch: 'origin/main',
      use_worktree: true,
      worktree_name: 'upgraded-nipping-buzzard',
      worktree_path: '/repos/demo/.worktrees/upgraded-nipping-buzzard',
    } as AgentNode;
    const safety: WorktreeCloseSafety = {
      ...SAFETY,
      worktree_path: '/repos/demo/.worktrees/upgraded-nipping-buzzard',
    };
    const action = useWorktreeClosePromptStore.getState().request(
      node.name,
      safety,
      undefined,
      nodeIdentity(node),
    );

    render(<WorktreeCloseDialog />);

    const dialog = screen.getByRole('dialog');
    expect(dialog.textContent).toContain('lanky-knotty-bank');
    expect(dialog.textContent).toContain('branch upgraded-nipping-buzzard');
    const identity = screen.getByTestId('worktree-close-identity');
    expect(identity.textContent).toContain('branch: upgraded-nipping-buzzard');
    expect(identity.textContent).toContain('/repos/demo/.worktrees/upgraded-nipping-buzzard');
    expect(identity.textContent).toContain('base ref: origin/main');

    fireEvent.click(screen.getByTestId('worktree-close-identity-copy-branch'));
    await waitFor(() => expect(writeText).toHaveBeenCalledWith('upgraded-nipping-buzzard'));
    fireEvent.click(screen.getByTestId('worktree-close-identity-copy-path'));
    await waitFor(() => expect(writeText).toHaveBeenCalledWith('/repos/demo/.worktrees/upgraded-nipping-buzzard'));

    fireEvent.click(screen.getByRole('button', { name: /^cancel$/i }));
    await expect(action).resolves.toBe('cancel');
  });

  it('falls back to the worktree directory slug when no live identity was passed', () => {
    useWorktreeClosePromptStore.getState().request('lanky-knotty-bank', {
      ...SAFETY,
      worktree_path: '/repos/demo/.worktrees/upgraded-nipping-buzzard',
    });

    render(<WorktreeCloseDialog />);

    expect(screen.getByRole('dialog').textContent).toContain('branch upgraded-nipping-buzzard');
    expect(screen.getByTestId('worktree-close-identity').textContent).toContain('branch: upgraded-nipping-buzzard');
  });

  it('keeps a root active-session confirmation free of worktree identity copy', () => {
    useWorktreeClosePromptStore.getState().request('root-agent', {
      ...SAFETY,
      worktree_path: null,
    }, 'active-session');

    render(<WorktreeCloseDialog />);

    const dialog = screen.getByRole('dialog');
    expect(dialog.textContent).toContain('root-agent is still active');
    expect(screen.queryByTestId('worktree-close-identity')).toBeNull();
    expect(dialog.textContent).not.toContain('branch:');
  });
});