import { __resetHarnessLoginsForTests, publishHarnessLogins } from '../../src/hooks/useHarnessLogins';
/**
 * Tests for the Git Pull Requests probe tab.
 *
 * Pins the panel's invariants:
 *   - lists PRs for the active mesh (open by default) via ONE cohesive
 *     `get_repo_pulls` query carrying inline mergeability (issue #1529 —
 *     no per-row enrichment calls)
 *   - the Open/Closed toggle refetches with the chosen `state`
 *   - a mergeable open PR exposes a confirm→merge flow that calls `merge_pr`
 *     with the PR url and then refetches the list
 *   - draft / conflicting PRs are flagged non-mergeable (no merge button)
 *   - a `mergeable: null` summary (GitHub still computing / UNKNOWN) shows
 *     "Checking…" — visually distinct from conflict and transport failure
 *   - a per-PR `"error: …"` sentinel renders a distinct retryable
 *     "Check failed" state, never an indefinite "Checking…"
 *   - backend errors surface the raw message
 *   - stale list responses are ignored when the mesh changes mid-flight
 *   - removing the mesh after mount doesn't crash (ProbeTabBody owns the
 *     "no project selected" empty state, like GitIssuesTab)
 *   - open PRs expose a split Spawn button (issue #420) that calls
 *     `create_pr_node` → `start_node_background` mirroring the issue-spawn
 *     flow; dock stays open across the spawn; rejected spawns surface
 *     inline and leave the dock open for retry
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, waitFor, cleanup, act, fireEvent } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { invoke } from '@tauri-apps/api/core';
import { GitPullRequestsTab } from '../../src/components/Probe/GitPullRequestsTab';
import { useUIStore } from '../../src/stores/uiStore';
import { useMeshStore } from '../../src/stores/meshStore';
import { useAgentNodeStore } from '../../src/stores/agentNodeStore';
import type { GitHubPullRequest } from '../../src/types/generated/GitHubPullRequest';
import { seedAgentNodes } from './helpers/seedAgentNodes';
import { pullRequestFeed as feed } from './helpers/pullRequestFeed';
import type { Mesh } from '../../src/types/generated/Mesh';
import { classesOf } from './helpers/hoverStates';

// `@tauri-apps/plugin-opener`'s `openUrl` shells out to the OS to open an
// external URL. Tauri 2's WebView silently drops `target="_blank"` without
// the `core:webview:allow-create-webview-window` capability (which we don't
// grant), so the link's `onClick` must route through `openUrl` instead.
// `vi.hoisted` so the mock factory can capture the spy ref before the
// `vi.mock` call hoists the module replacement.
const { openUrlMock } = vi.hoisted(() => ({
  openUrlMock: vi.fn<[], Promise<void>>().mockResolvedValue(undefined),
}));
vi.mock('@tauri-apps/plugin-opener', () => ({
  openUrl: openUrlMock,
}));

// Issue #780 — spy on the Open PR cache invalidation the merge flow
// fires for any agent node whose branch matches the merged PR's head
// ref. We keep the rest of `useOpenPr` real (the `useOpenPr` hook is
// imported transitively by nothing in this test file, so the spy is
// the only thing the merge flow sees).
const { refreshOpenPrByPathSpy } = vi.hoisted(() => ({
  refreshOpenPrByPathSpy: vi.fn(),
}));
vi.mock('../../src/hooks/useOpenPr', async () => {
  const actual = await vi.importActual<typeof import('../../src/hooks/useOpenPr')>(
    '../../src/hooks/useOpenPr',
  );
  return { ...actual, refreshOpenPrByPath: refreshOpenPrByPathSpy };
});

const MESH: Mesh = {
  id: 42,
  name: 'demo',
  path: '/repos/demo',
  layout: 'single',
  position: 0,
  created_at: '2026-01-01',
};

// PR 201: clean/mergeable. PR 202: conflicts. PR 203: draft. PR 204: computing.
// Issue #1529: mergeability rides inline on the list (`get_repo_pulls`
// returns the cohesive summary via the GraphQL connection) — the panel
// never issues per-row enrichment calls.
// `head_ref` populated on every fixture PR — the spawn flow (issue #420)
// requires it: it's the ref `create_pr_node` stores on the new node's
// `branch` column, and stage-2 fetches `origin/<head_ref>` to cut the
// worktree from it. PRs without a head ref are fork PRs and the spawn flow
// refuses them.
const OPEN_PRS: GitHubPullRequest[] = [
  { number: 201, title: 'Add widget', body: 'Adds the widget', url: 'https://github.com/acme/demo/pull/201', state: 'open', draft: false, head_ref: 'feat/201-add-widget', head_repo_owner: 'acme', head_repo_clone_url: 'https://github.com/acme/demo.git', head_sha: 'a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1', author: 'contributor-jane', mergeable: true, mergeable_state: 'clean' },
  { number: 202, title: 'Refactor core', body: 'Big refactor', url: 'https://github.com/acme/demo/pull/202', state: 'open', draft: false, head_ref: 'refactor/202-core', head_repo_owner: 'acme', head_repo_clone_url: 'https://github.com/acme/demo.git', head_sha: 'b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2', author: 'bob', mergeable: false, mergeable_state: 'dirty' },
  { number: 203, title: 'WIP spike', body: '', url: 'https://github.com/acme/demo/pull/203', state: 'open', draft: true, head_ref: 'wip/203-spike', head_repo_owner: 'acme', head_repo_clone_url: 'https://github.com/acme/demo.git', head_sha: 'c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3', author: 'bob', mergeable: false, mergeable_state: 'draft' },
  { number: 204, title: 'Fresh PR', body: '', url: 'https://github.com/acme/demo/pull/204', state: 'open', draft: false, head_ref: 'fresh/204-pr', head_repo_owner: 'acme', head_repo_clone_url: 'https://github.com/acme/demo.git', head_sha: 'd4d4d4d4d4d4d4d4d4d4d4d4d4d4d4d4d4d4d4d4', author: '', mergeable: null, mergeable_state: 'unknown' },
];

const CLOSED_PRS: GitHubPullRequest[] = [
  { number: 150, title: 'Old change', body: 'merged ages ago', url: 'https://github.com/acme/demo/pull/150', state: 'closed', draft: false, head_ref: 'old/150-change', head_repo_owner: 'acme', head_repo_clone_url: 'https://github.com/acme/demo.git', head_sha: 'e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5', author: 'contributor-jane', mergeable: true, mergeable_state: 'clean' },
];

const PROVIDERS = [
  { id: 'anthropic', label: 'Anthropic', color: '#000', icon: '' },
  { id: 'minimax', label: 'Minimax', color: '#000', icon: '' },
  { id: 'opencode2', label: 'OpenCode', color: '#000', icon: '' },
];

// Stage-1 return value — the same shape `create_issue_node` returns, so
// `create_pr_node` reuses the generated `IssueNodeDraft` TS type. The
// `branch` field carries the PR's head ref (set server-side from the
// `head_ref` arg) and `source_pr` records the originating PR number
// (issue #420) so stage-2's `spawn_agent_inner` can override the
// worktree's `base_ref` to `origin/<head_ref>`.
const PR_DRAFT = {
  id: 17,
  mesh_id: 42,
  name: 'pr201-add-widget',
  path: '/repos/demo',
  branch: 'feat/201-add-widget',
  env: 'wsl',
  provider: 'anthropic',
  status: 'pending',
  use_worktree: true,
  source_issue: null,
  source_pr: 201,
  // Mirrors the Rust `source_pr_pinned_sha` (issue #444) — the backend
  // stores the PR's head SHA here for the exact-pinning drift check.
  // OPEN_PRS[0] (PR 201) has head_sha 'a1a1...a1', so the persisted
  // value is the same. Without this field, future tests reading
  // `draft.node.source_pr_pinned_sha` would see `undefined` at runtime
  // (the fixture is inferred, no TS type to catch the drift).
  source_pr_pinned_sha: 'a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1',
  position: 0,
  created_at: '2026-01-01',
  // PR prefill intentionally omits title (grumpy persona, PR #1560).
  prefill:
    'Review PR #201 as a grumpy senior engineer who is obsessed with writing the right code, clean code, and having the right architecture\nhttps://github.com/acme/demo/pull/201',
};

/**
 * Wire the mocked `invoke` to answer each command the tab calls. `get_repo_pulls`
 * branches on the `state` arg so the toggle test can assert per-filter results.
 * Issue #1529: the panel consumes ONE cohesive query (`get_repo_pulls` with
 * inline mergeability) and never issues per-row enrichment — the mock pins
 * that by answering the list only. The legacy `get_pr_mergeability` /
 * `get_prs_mergeability` commands survive on the backend for compat but the
 * panel must not call them.
 */
function mockBackend(opts: { open?: GitHubPullRequest[]; closed?: GitHubPullRequest[]; providers?: Array<Record<string, unknown>> } = {}) {
  vi.mocked(invoke).mockImplementation((cmd: string, args?: unknown) => {
    switch (cmd) {
      case 'get_repo_pulls': {
        const state = (args as { state?: string })?.state;
        return Promise.resolve(feed(state === 'closed' ? (opts.closed ?? CLOSED_PRS) : (opts.open ?? OPEN_PRS)));
      }
      case 'list_providers':
        return Promise.resolve(opts.providers ?? PROVIDERS);
      case 'get_default_provider':
      case 'get_default_reviewer_provider':
        return Promise.resolve('anthropic');
      case 'create_pr_node':
        return Promise.resolve(PR_DRAFT);
      case 'merge_pr':
        return Promise.resolve('Merged (squash) via abc123 — done');
      case 'get_github_url_for_mesh':
        return Promise.resolve(null);
      default:
        return Promise.resolve({});
    }
  });
}

const SETTLED_PRS = OPEN_PRS.filter((pr) => pr.mergeable !== null);

// Issue #1066 — the merge button renders with the list (inline mergeability,
// issue #1529 — no second enrichment round-trip). Under full-suite load
// (160 files concurrent, jsdom), the React scheduler's batching can stretch
// the list render to 1.5–2s, well past `@testing-library`'s default 1000ms
// `findByRole` timeout. 5s is the budget we extend to everywhere.
const MERGE_BTN_FIND_TIMEOUT_MS = 5000;

describe('GitPullRequestsTab', () => {
  beforeEach(() => {
    __resetHarnessLoginsForTests();
    // `mockReset` (not `mockClear`) wipes both call history AND any
    // per-test `mockImplementationOnce` / `mockRejectedValueOnce`
    // overrides — guards against a future test that adds a one-off
    // override and accidentally leaks the override into siblings.
    // Re-establish the default resolved value after the reset.
    openUrlMock.mockReset();
    openUrlMock.mockResolvedValue(undefined);
    refreshOpenPrByPathSpy.mockReset();
    useUIStore.setState({ probeOpen: true, probeTab: 'pulls', activeDiffFile: null });
    useMeshStore.setState({
      meshesById: new Map([[MESH.id, MESH]]),
      selectedMeshId: MESH.id,
    });
    // Clear any agent nodes left over from sibling tests — this tab
    // doesn't render them, but the merge-wiring test below reads them
    // via `useAgentNodeStore`.
    seedAgentNodes([]);
  });

  // RTL doesn't auto-unmount between tests in this vitest setup, so the
  // previous render's DOM would still be in the document — `getByText`
  // then throws on multiple matches. Cleanup after each test.
  afterEach(() => {
    cleanup();
  });

  it('passes the Harness Login chosen from the shared Spawn Menu to node creation', async () => {
    mockBackend({ providers: [{ id: 'codex', label: 'Codex', harness_id: 'codex', group_key: 'codex', provider_id: null, is_proxied: false, icon: 'X', color: '#fff', resumable: true }] });
    publishHarnessLogins(['default', 'work'].map(id => ({
      id, harness_id: 'codex', label: id === 'work' ? 'Work' : 'Default',
      home: 'C:/codex/' + id, is_default: id === 'default', signed_in: true,
      email: null, plan: null, same_account_as: null, sign_in: null,
    })));
    render(<GitPullRequestsTab />);
    const toggles = await screen.findAllByTestId('spawn-dropdown-toggle');
    await userEvent.click(toggles[0]);
    await userEvent.click(screen.getByRole('button', { name: 'Codex logins' }));
    await userEvent.click(screen.getByRole('menuitem', { name: 'Work' }));
    await waitFor(() => expect(invoke).toHaveBeenCalledWith('create_pr_node', expect.objectContaining({ provider: 'codex', loginId: 'work' })));
  });

  it('lists open pull requests for the active mesh', async () => {
    mockBackend();
    render(<GitPullRequestsTab />);

    expect(await screen.findByText('Add widget')).toBeTruthy();
    expect(screen.getByText('#201')).toBeTruthy();
    expect(screen.getByText('Refactor core')).toBeTruthy();

    await waitFor(() => {
      expect(invoke).toHaveBeenCalledWith('get_repo_pulls', { meshId: 42, state: 'open' });
    });
  });

  it('filters PRs by the search query across title, body, and branch ref', async () => {
    // The toolbar search narrows the loaded list in place. Matching the
    // head_ref matters: a user who knows the branch name can jump
    // straight to its PR. Clearing the box restores the full list.
    mockBackend();
    render(<GitPullRequestsTab />);

    await screen.findByText('Add widget');
    const search = screen.getByLabelText('Filter pull requests');

    // Branch-ref match narrows to that PR only.
    await userEvent.type(search, 'refactor/202-core');
    expect(screen.getByText('Refactor core')).toBeTruthy();
    expect(screen.queryByText('Add widget')).toBeNull();

    // Non-matching query shows the no-matches empty state.
    await userEvent.clear(search);
    await userEvent.type(search, 'zzz-no-such-pr');
    expect(screen.getByText('No matches')).toBeTruthy();

    // Clearing restores all rows.
    await userEvent.clear(search);
    expect(await screen.findByText('Add widget')).toBeTruthy();
    expect(screen.getByText('Refactor core')).toBeTruthy();
  });

  it('renders the branch-ref chip under the title', async () => {
    // The head ref is the one piece of context a reviewer needs to
    // locate the work locally. It renders as a quiet chip with the
    // full ref on the tooltip — the full text is never truncated
    // away (probe-ui-checklist §2: branch names wrap, never clip).
    mockBackend();
    render(<GitPullRequestsTab />);

    const title = await screen.findByText('Add widget');
    const row = title.closest('[data-pr-row]')!;
    const chip = row.querySelector('[title="Branch: feat/201-add-widget"]');
    expect(chip).toBeTruthy();
    expect(chip!.textContent).toContain('feat/201-add-widget');
  });

  it('toggling to Closed refetches with state: "closed"', async () => {
    mockBackend();
    render(<GitPullRequestsTab />);

    await screen.findByText('Add widget');
    await userEvent.click(screen.getByRole('radio', { name: 'Closed' }));

    expect(await screen.findByText('Old change')).toBeTruthy();
    await waitFor(() => {
      expect(invoke).toHaveBeenCalledWith('get_repo_pulls', { meshId: 42, state: 'closed' });
    });
  });

  it('renders the first page immediately, then appends the next page on Load more', async () => {
    // The closed history is read one page at a time: the feed answers with
    // `next_cursor`, the tab renders that page without waiting for the rest,
    // and "Load more" sends the cursor back for the older rows.
    const older: GitHubPullRequest = {
      ...CLOSED_PRS[0],
      number: 100,
      title: 'Ancient change',
      url: 'https://github.com/acme/demo/pull/100',
    };
    vi.mocked(invoke).mockImplementation((cmd: string, args?: unknown) => {
      switch (cmd) {
        case 'get_repo_pulls': {
          const { state, cursor } = args as { state?: string; cursor?: string };
          if (state !== 'closed') return Promise.resolve(feed(OPEN_PRS));
          if (cursor === 'cursor-2') return Promise.resolve({ ...feed([older]), next_cursor: null });
          return Promise.resolve({ ...feed(CLOSED_PRS), next_cursor: 'cursor-2' });
        }
        case 'list_providers':
          return Promise.resolve(PROVIDERS);
        case 'get_github_url_for_mesh':
          return Promise.resolve(null);
        default:
          return Promise.resolve({});
      }
    });
    render(<GitPullRequestsTab />);

    await screen.findByText('Add widget');
    await userEvent.click(screen.getByRole('radio', { name: 'Closed' }));

    expect(await screen.findByText('Old change')).toBeTruthy();
    // First page carries no cursor, so the initial read is unchanged.
    expect(invoke).toHaveBeenCalledWith('get_repo_pulls', { meshId: 42, state: 'closed' });
    // The rest of the history is a separate, user-driven read.
    expect(screen.queryByText('Ancient change')).toBeNull();
    await userEvent.click(screen.getByRole('button', { name: 'Load older pull requests' }));

    expect(await screen.findByText('Ancient change')).toBeTruthy();
    expect(invoke).toHaveBeenCalledWith(
      'get_repo_pulls',
      { meshId: 42, state: 'closed', cursor: 'cursor-2' },
    );
    // The cursor chain ended, so the affordance is gone.
    expect(screen.queryByRole('button', { name: 'Load older pull requests' })).toBeNull();
  });

  it('drops an in-flight older page when the list is refreshed first', async () => {
    // A slow "Load more" must not append rows (and its cursor) onto a page 1
    // that has since been reloaded — the refresh resets the list.
    const older: GitHubPullRequest = {
      ...CLOSED_PRS[0],
      number: 100,
      title: 'Ancient change',
      url: 'https://github.com/acme/demo/pull/100',
    };
    let resolveOlder: ((value: unknown) => void) | undefined;
    vi.mocked(invoke).mockImplementation((cmd: string, args?: unknown) => {
      switch (cmd) {
        case 'get_repo_pulls': {
          const { state, cursor } = args as { state?: string; cursor?: string };
          if (state !== 'closed') return Promise.resolve(feed(OPEN_PRS));
          if (cursor === 'cursor-2') {
            return new Promise((resolve) => {
              resolveOlder = resolve;
            });
          }
          return Promise.resolve({ ...feed(CLOSED_PRS), next_cursor: 'cursor-2' });
        }
        case 'list_providers':
          return Promise.resolve(PROVIDERS);
        case 'get_github_url_for_mesh':
          return Promise.resolve(null);
        default:
          return Promise.resolve({});
      }
    });
    render(<GitPullRequestsTab />);

    await screen.findByText('Add widget');
    await userEvent.click(screen.getByRole('radio', { name: 'Closed' }));
    expect(await screen.findByText('Old change')).toBeTruthy();

    await userEvent.click(screen.getByRole('button', { name: 'Load older pull requests' }));
    // Refresh while the older page is still in flight.
    await userEvent.click(screen.getByRole('button', { name: 'Refresh pull requests' }));
    await act(async () => {
      resolveOlder?.({ ...feed([older]), next_cursor: null });
    });

    expect(screen.queryByText('Ancient change')).toBeNull();
    // The reloaded page 1 is still the lazy list's first page.
    expect(screen.getByRole('button', { name: 'Load older pull requests' })).toBeTruthy();
  });

  it('reports the last page as truncated even when it carries no cursor', async () => {
    // GitHub can say "more pages" and still hand back no `endCursor`. That
    // page is incomplete with no way to continue; presenting it as the end of
    // the history would hide rows.
    vi.mocked(invoke).mockImplementation((cmd: string, args?: unknown) => {
      switch (cmd) {
        case 'get_repo_pulls': {
          const { state, cursor } = args as { state?: string; cursor?: string };
          if (state !== 'closed') return Promise.resolve(feed(OPEN_PRS));
          if (cursor === 'cursor-2') {
            return Promise.resolve({
              ...feed<GitHubPullRequest>([]),
              completeness: {
                returned: 0,
                pages_fetched: 1,
                complete: false,
                incomplete_reason: 'safety_cap',
                reported_total: null,
              },
              next_cursor: null,
            });
          }
          return Promise.resolve({ ...feed(CLOSED_PRS), next_cursor: 'cursor-2' });
        }
        case 'list_providers':
          return Promise.resolve(PROVIDERS);
        case 'get_github_url_for_mesh':
          return Promise.resolve(null);
        default:
          return Promise.resolve({});
      }
    });
    render(<GitPullRequestsTab />);

    await screen.findByText('Add widget');
    await userEvent.click(screen.getByRole('radio', { name: 'Closed' }));
    expect(await screen.findByText('Old change')).toBeTruthy();
    // While a cursor remains, "Load more" is the whole story.
    expect(screen.queryByTestId('feed-completeness-note')).toBeNull();

    await userEvent.click(screen.getByRole('button', { name: 'Load older pull requests' }));

    expect(await screen.findByTestId('feed-completeness-note')).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Load older pull requests' })).toBeNull();
  });

  it.each(['missing', 'non_github'])('says the mesh has no GitHub remote when the feed says %s, before the URL lookup answers', async (remote_state) => {
    mockBackend({ open: [] });
    const backend = vi.mocked(invoke).getMockImplementation()!;
    vi.mocked(invoke).mockImplementation((cmd, args) => {
      if (cmd === 'get_github_url_for_mesh') return new Promise(() => {});
      return cmd === 'get_repo_pulls' ? Promise.resolve({ ...feed([]), remote_state }) : backend(cmd, args);
    });
    const { container } = render(<GitPullRequestsTab />);

    await waitFor(() => expect(container.textContent).toContain('No GitHub remote'));
    expect(screen.getByText('Pull requests need a repository whose origin remote is on GitHub.')).toBeTruthy();
    expect(screen.queryByText('No open pull requests')).toBeNull();
  });

  it('shows a friendly empty state per filter when there are no PRs', async () => {
    mockBackend({ open: [] });
    render(<GitPullRequestsTab />);
    expect(await screen.findByText('No open pull requests')).toBeTruthy();
  });

  it('surfaces backend errors with the raw message', async () => {
    vi.mocked(invoke).mockImplementation((cmd: string) => {
      if (cmd === 'get_repo_pulls') return Promise.reject(new Error('gh: not authenticated'));
      if (cmd === 'get_github_url_for_mesh') return Promise.resolve(null);
      return Promise.resolve({});
    });
    render(<GitPullRequestsTab />);

    expect(await screen.findByText('Failed to load pull requests')).toBeTruthy();
    expect(screen.getByText('gh: not authenticated')).toBeTruthy();
  });

  it('flags a mergeable PR with a Merge button and confirms before merging', async () => {
    mockBackend();
    render(<GitPullRequestsTab />);

    // PR 201 is clean — its row gets an enabled Merge button once the
    // mergeability renders with the list. The button is now icon-only (git-merge
    // SVG) so the accessible name comes from the aria-label.
    // The merge button renders with the list (inline mergeability).
    // See `MERGE_BTN_FIND_TIMEOUT_MS` above for why the explicit timeout.
    const mergeBtn = await screen.findByRole(
      'button',
      { name: 'Merge pull request #201' },
      { timeout: MERGE_BTN_FIND_TIMEOUT_MS },
    );
    await userEvent.click(mergeBtn);

    // First click reveals the inline confirm — no merge IPC yet.
    expect(invoke).not.toHaveBeenCalledWith('merge_pr', expect.anything());
    const confirmBtn = await screen.findByRole('button', { name: /confirm squash merge/i });
    await userEvent.click(confirmBtn);

    await waitFor(() => {
      expect(invoke).toHaveBeenCalledWith('merge_pr', {
        prUrl: 'https://github.com/acme/demo/pull/201',
        mergeMethod: 'squash',
      });
    });
    // After a successful merge the list refetches.
    await waitFor(() => {
      expect(vi.mocked(invoke).mock.calls.filter(([c]) => c === 'get_repo_pulls').length).toBeGreaterThan(1);
    });
  });

  it('draws the row actions in the colour steps that stay readable on a hovered row', async () => {
    mockBackend();
    render(<GitPullRequestsTab />);
    const merge = await screen.findByRole('button', { name: 'Merge pull request #201' }, { timeout: MERGE_BTN_FIND_TIMEOUT_MS });
    expect(classesOf(merge)).toContain('text-text-primary');
    expect(classesOf(screen.getByRole('button', { name: 'Choose merge strategy for pull request #201' })))
      .toEqual(expect.arrayContaining(['text-text-secondary', 'hover:text-text-primary']));
    expect(classesOf(screen.getByRole('button', { name: 'View changes in PR #201' }))).toContain('hover:text-accent-cyan-strong');
  });

  // ----- Merge strategy picker -------------------------------------------
  // The merge control is a split cluster: the left half arms the confirm
  // for the currently selected strategy (squash by default — the
  // historical behaviour), the ▾ half lists the strategies GitHub's REST
  // merge endpoint accepts. Picking one arms the confirm with THAT
  // strategy, and the confirm button names it, so the irreversible action
  // never hides which technique will land.

  it('offers squash, merge-commit, and rebase in the strategy picker', async () => {
    mockBackend();
    render(<GitPullRequestsTab />);

    const strategyBtn = await screen.findByRole(
      'button',
      { name: 'Choose merge strategy for pull request #201' },
      { timeout: MERGE_BTN_FIND_TIMEOUT_MS },
    );
    await userEvent.click(strategyBtn);

    const menu = await screen.findByRole('menu', {
      name: 'Merge strategy for pull request #201',
    });
    const items = Array.from(menu.querySelectorAll('[role="menuitem"]')).map(
      (el) => el.textContent,
    );
    expect(items).toEqual(['Squash and merge', 'Create a merge commit', 'Rebase and merge']);
    expect(menu.parentElement).toBe(document.body);
    expect(document.activeElement?.textContent).toBe('Squash and merge');
    fireEvent.keyDown(document, { key: 'Escape' });
    expect(screen.queryByRole('menu', { name: 'Merge strategy for pull request #201' })).toBeNull();
    expect(document.activeElement).toBe(strategyBtn);
  });

  it('arms the confirm for the picked strategy and merges with it', async () => {
    mockBackend();
    render(<GitPullRequestsTab />);

    const strategyBtn = await screen.findByRole(
      'button',
      { name: 'Choose merge strategy for pull request #201' },
      { timeout: MERGE_BTN_FIND_TIMEOUT_MS },
    );
    await userEvent.click(strategyBtn);
    await userEvent.click(await screen.findByRole('menuitem', { name: 'Rebase and merge' }));

    // Picking a strategy arms the confirm — it must NOT merge on the
    // click itself (irreversible outward action keeps its confirm gate).
    expect(invoke).not.toHaveBeenCalledWith('merge_pr', expect.anything());
    // The confirm names the strategy so the user can see what will land.
    const confirmBtn = await screen.findByRole('button', {
      name: 'Confirm rebase merge of pull request #201',
    });
    await userEvent.click(confirmBtn);

    await waitFor(() => {
      expect(invoke).toHaveBeenCalledWith('merge_pr', {
        prUrl: 'https://github.com/acme/demo/pull/201',
        mergeMethod: 'rebase',
      });
    });
  });

  it('defaults to squash when the primary merge half is clicked', async () => {
    mockBackend();
    render(<GitPullRequestsTab />);

    const mergeBtn = await screen.findByRole(
      'button',
      { name: 'Merge pull request #201' },
      { timeout: MERGE_BTN_FIND_TIMEOUT_MS },
    );
    await userEvent.click(mergeBtn);

    // The default confirm names squash — the same strategy the pre-picker
    // UI silently used.
    const confirmBtn = await screen.findByRole('button', {
      name: 'Confirm squash merge of pull request #201',
    });
    await userEvent.click(confirmBtn);

    await waitFor(() => {
      expect(invoke).toHaveBeenCalledWith('merge_pr', {
        prUrl: 'https://github.com/acme/demo/pull/201',
        mergeMethod: 'squash',
      });
    });
  });

  it('closes the strategy picker on an outside mousedown (click-outside contract)', async () => {
    // `useClickOutside` scopes the document mousedown listener to the
    // tagged container (`data-dropdown-for="pr-method-201"`). A
    // mismatched selector would close the menu on every click — including
    // the item's own mousedown, unmounting it before the click lands — or
    // leave it open forever. Pin the real DOM path: `fireEvent.mouseDown`
    // on the document handler, then on the menu itself.
    mockBackend();
    render(<GitPullRequestsTab />);

    const strategyBtn = await screen.findByRole(
      'button',
      { name: 'Choose merge strategy for pull request #201' },
      { timeout: MERGE_BTN_FIND_TIMEOUT_MS },
    );
    await userEvent.click(strategyBtn);
    expect(
      await screen.findByRole('menu', { name: 'Merge strategy for pull request #201' }),
    ).toBeTruthy();

    // A mousedown on the menu's own item must NOT close the menu — the
    // hook's scoped selector has to match the tagged container. This is
    // the exact failure mode of a bare-number hook argument: with
    // `[data-dropdown-for="201"]` the item's mousedown reads as
    // "outside" and the menu unmounts before the click.
    fireEvent.mouseDown(screen.getByRole('menuitem', { name: 'Rebase and merge' }));
    expect(
      screen.queryByRole('menu', { name: 'Merge strategy for pull request #201' }),
    ).toBeTruthy();

    // A mousedown genuinely outside the menu dismisses it.
    fireEvent.mouseDown(document.body);
    await waitFor(() => {
      expect(
        screen.queryByRole('menu', { name: 'Merge strategy for pull request #201' }),
      ).toBeNull();
    });
  });

  // ----- Contributor pill ------------------------------------------------
  // The author of each PR / issue renders as a small `@login` pill beside
  // the branch chip (PRs) / label chips (issues) that opens the
  // contributor's GitHub profile.

  it('renders the contributor pill next to the branch chip', async () => {
    mockBackend();
    render(<GitPullRequestsTab />);

    const title = await screen.findByText('Add widget');
    const row = title.closest('[data-pr-row]')!;
    const pill = row.querySelector('[title="@contributor-jane on GitHub"]');
    expect(pill).toBeTruthy();
    expect(pill!.textContent).toContain('@contributor-jane');
    expect(pill!.getAttribute('href')).toBe('https://github.com/contributor-jane');
  });

  it('opens the contributor profile via openUrl when the pill is clicked', async () => {
    mockBackend();
    render(<GitPullRequestsTab />);

    const pill = await screen.findByRole('link', {
      name: "Open contributor-jane's GitHub profile",
    });
    await userEvent.click(pill);

    expect(openUrlMock).toHaveBeenCalledWith('https://github.com/contributor-jane');
  });

  it('omits the contributor pill when the author is empty', async () => {
    // PR 204's fixture carries `author: ''` (partial GitHub payload) — an
    // empty login must render nothing rather than a dead link to
    // `https://github.com/`.
    mockBackend();
    render(<GitPullRequestsTab />);

    const title = await screen.findByText('Fresh PR');
    const row = title.closest('[data-pr-row]')!;
    expect(row.querySelector('[title^="@"]')).toBeNull();
  });

  // ----- Full-width body -------------------------------------------------
  // The body text spans the whole row width BELOW the title + action
  // columns, so long issue/PR text isn't squeezed into the column left of
  // the buttons. The COLLAPSED preview is a disclosure control that
  // expands; the EXPANDED panel is an inert reading region (no toggle
  // on click — text selection and Space scrolling must not snap the row
  // shut). ProbeRow pins the interaction contract; these two pin the
  // assembled layout contract.

  it('renders the collapsed preview below the action column, not beside it', async () => {
    mockBackend();
    render(<GitPullRequestsTab />);

    const title = await screen.findByText('Add widget');
    const row = title.closest('[data-pr-row]')!;
    const leftColumn = title.closest('[role="button"]')!;
    // The preview's wrapper is a sibling of the row holding the title +
    // right slot — i.e. it spans the row's full width rather than
    // stopping at the action column.
    const clampedBody = row.querySelector('p.line-clamp-2') as HTMLElement;

    expect(clampedBody).toBeTruthy();
    expect(leftColumn.contains(clampedBody)).toBe(false);
    expect(row.contains(clampedBody)).toBe(true);
    const titleRow = leftColumn.parentElement!.parentElement!;
    expect(clampedBody.parentElement!.parentElement).toBe(titleRow.parentElement);
  });

  it('keeps the expanded panel inert — clicking it does not collapse the row', async () => {
    // The expanded reading panel is deliberately NOT a `role="button"`:
    // wrapping scrollable text in a button collapsed the row on
    // click-release after every text selection and trapped Space-bar
    // scrolling. Pin the assembled-contract: expand via the preview,
    // click the panel, the row stays expanded.
    mockBackend();
    render(<GitPullRequestsTab />);

    const title = await screen.findByText('Add widget');
    const row = title.closest('[data-pr-row]')!;
    await userEvent.click(row.querySelector('p.line-clamp-2') as HTMLElement);

    const panel = row.querySelector('[data-pr-body-expanded]') as HTMLElement;
    expect(panel).toBeTruthy();
    await userEvent.click(panel);
    expect(row.querySelector('[data-pr-body-expanded]')).toBeTruthy();
    expect(row.querySelector('p.line-clamp-2')).toBeNull();
  });

  // Issue #780 — the merge flow must force-invalidate the Open PR
  // cache for any agent node whose branch matches the merged PR's head
  // ref, so the chip in GridNodeHeader updates immediately instead of
  // waiting up to 60s for the freshness window to expire. The cache
  // primitive is unit-tested in `dual-key-cache.test.ts`; this test
  // pins the wiring between the merge flow and the cache primitive.
  it('drops a merged PR on the acknowledgement, without waiting for the list to be read again', async () => {
    mockBackend({ open: SETTLED_PRS });
    render(<GitPullRequestsTab />);
    const target = SETTLED_PRS.find(pr => pr.mergeable)!;
    await screen.findByText(target.title);
    const base = vi.mocked(invoke).getMockImplementation()!;
    vi.mocked(invoke).mockImplementation((cmd: string, args?: Record<string, unknown>) => (
      cmd === 'get_repo_pulls' ? new Promise(() => {}) : base(cmd, args)
    ));
    await userEvent.click(screen.getByRole('button', { name: `Merge pull request #${target.number}` }));
    await userEvent.click(screen.getByRole('button', { name: `Confirm squash merge of pull request #${target.number}` }));
    await waitFor(() => expect(screen.queryByText(target.title)).toBeNull());
  });

  it('reopens on its last rows, holds merging until they are confirmed, and keeps them when the read fails', async () => {
    mockBackend({ open: SETTLED_PRS });
    const target = SETTLED_PRS.find(pr => pr.mergeable)!;
    const mergeButton = () => screen.getByRole('button', { name: `Merge pull request #${target.number}` }) as HTMLButtonElement;
    const first = render(<GitPullRequestsTab />);
    await screen.findByText(target.title);
    expect(mergeButton().disabled).toBe(false);
    first.unmount();

    let fail!: (error: Error) => void;
    const base = vi.mocked(invoke).getMockImplementation()!;
    vi.mocked(invoke).mockImplementation((cmd: string, args?: Record<string, unknown>) => (
      cmd === 'get_repo_pulls' ? new Promise((_, reject) => { fail = reject; }) : base(cmd, args)
    ));
    render(<GitPullRequestsTab />);
    expect(screen.getByText(target.title)).toBeTruthy();
    expect(mergeButton().disabled).toBe(true);
    await act(async () => fail(new Error('offline')));
    expect(screen.getByRole('alert').textContent).toContain('offline');
    expect(screen.getByText(target.title)).toBeTruthy();
    expect(mergeButton().disabled).toBe(true);

    vi.mocked(invoke).mockImplementation(base);
    await userEvent.click(screen.getByRole('button', { name: 'Refresh pull requests' }));
    await waitFor(() => expect(mergeButton().disabled).toBe(false));
  });

  it('after a successful merge, refreshOpenPrByPath fires for matching agent nodes', async () => {
    // Agent node whose branch matches PR 201's head ref (`feat/201-add-widget`).
    // Worktree name is empty â†’ `getNodeGitPath` returns `node.path`
    // (the mesh root), which is the simplest assertion target.
    const matchingNode = {
      id: 99,
      mesh_id: 42,
      name: 'feat-201',
      path: '/repos/demo',
      branch: 'feat/201-add-widget',
      worktree_name: null,
      use_worktree: false,
      env: 'wsl',
      provider: 'anthropic',
      status: 'idle',
      session_id: null,
      created_at: '2026-01-01',
      position: 0,
      source_issue: null,
      source_pr: null,
      is_pinned: false,
    };
    // Sibling node whose branch does NOT match — must NOT trigger refresh.
    const unrelatedNode = {
      ...matchingNode,
      id: 100,
      name: 'other-branch',
      branch: 'feat/999-different',
    };
    seedAgentNodes([matchingNode, unrelatedNode]);

    mockBackend();
    render(<GitPullRequestsTab />);

    // The merge button renders with the list (inline mergeability).
    // See `MERGE_BTN_FIND_TIMEOUT_MS` above for why the explicit timeout.
    const mergeBtn = await screen.findByRole(
      'button',
      { name: 'Merge pull request #201' },
      { timeout: MERGE_BTN_FIND_TIMEOUT_MS },
    );
    await userEvent.click(mergeBtn);
    const confirmBtn = await screen.findByRole('button', { name: /confirm squash merge/i });
    await userEvent.click(confirmBtn);

    // The merge flow must invalidate the cache for the matching node's
    // resolved git path (mesh root here, because `use_worktree: false`).
    await waitFor(() => {
      expect(refreshOpenPrByPathSpy).toHaveBeenCalledWith('/repos/demo');
    });
    // …and NOT for the sibling node (different branch) — refresh is
    // scoped to chips that actually change.
    expect(refreshOpenPrByPathSpy).not.toHaveBeenCalledWith(expect.stringContaining('feat/999'));
    // Called exactly once for the matching node (no double-fire from
    // sibling hook instances on the same path).
    expect(refreshOpenPrByPathSpy).toHaveBeenCalledTimes(1);
  });

  it('after a successful merge, refreshOpenPrByPath fires with the worktree subdir for Worktree Nodes', async () => {
    // Pin the path derivation: a Worktree Node (use_worktree: true +
    // worktree_name) resolves to `<path>/.claude/worktrees/<name>` per
    // `getNodeGitPath`, not the mesh root. The merge-flow invalidation
    // must use the same path the chip's `useOpenPr` subscribed to,
    // otherwise the subscriber wouldn't fire (path mismatch).
    const worktreeNode = {
      id: 99,
      mesh_id: 42,
      name: 'feat-201',
      path: '/repos/demo',
      branch: 'feat/201-add-widget',
      worktree_name: 'swift-otter',
      use_worktree: true,
      env: 'wsl',
      provider: 'anthropic',
      status: 'idle',
      session_id: null,
      created_at: '2026-01-01',
      position: 0,
      source_issue: null,
      source_pr: null,
      is_pinned: false,
    };
    seedAgentNodes([worktreeNode]);

    mockBackend();
    render(<GitPullRequestsTab />);

    // The merge button renders with the list (inline mergeability).
    // See `MERGE_BTN_FIND_TIMEOUT_MS` above for why the explicit timeout.
    const mergeBtn = await screen.findByRole(
      'button',
      { name: 'Merge pull request #201' },
      { timeout: MERGE_BTN_FIND_TIMEOUT_MS },
    );
    await userEvent.click(mergeBtn);
    const confirmBtn = await screen.findByRole('button', { name: /confirm squash merge/i });
    await userEvent.click(confirmBtn);

    await waitFor(() => {
      expect(refreshOpenPrByPathSpy).toHaveBeenCalledWith('/repos/demo/.claude/worktrees/swift-otter');
    });
  });

  it('after a successful merge, refreshOpenPrByPath does NOT fire when no agent node matches the head ref', async () => {
    // The invalidation is scoped to matching branches — if no agent
    // node has the merged PR's head ref as its branch, there is no
    // chip to update and the refresh is a no-op (the spy confirms no
    // spurious invalidations are emitted for unrelated nodes).
    useAgentNodeStore.setState({ nodesById: {}, nodeIds: [] });

    mockBackend();
    render(<GitPullRequestsTab />);

    // The merge button renders with the list (inline mergeability).
    // See `MERGE_BTN_FIND_TIMEOUT_MS` above for why the explicit timeout.
    const mergeBtn = await screen.findByRole(
      'button',
      { name: 'Merge pull request #201' },
      { timeout: MERGE_BTN_FIND_TIMEOUT_MS },
    );
    await userEvent.click(mergeBtn);
    const confirmBtn = await screen.findByRole('button', { name: /confirm squash merge/i });
    await userEvent.click(confirmBtn);

    await waitFor(() => {
      expect(invoke).toHaveBeenCalledWith('merge_pr', expect.anything());
    });
    expect(refreshOpenPrByPathSpy).not.toHaveBeenCalled();
  });

  it('cancelled merge does NOT fire refreshOpenPrByPath', async () => {
    // Pin the negative case: the confirm-then-cancel path dismisses
    // the confirm UI without firing `merge_pr`, and must therefore NOT
    // touch the Open PR cache. A regression that wires refresh into
    // the wrong branch (e.g. the cancel button's onClick) would be
    // caught here.
    seedAgentNodes([{
        id: 99,
        mesh_id: 42,
        name: 'feat-201',
        path: '/repos/demo',
        branch: 'feat/201-add-widget',
        worktree_name: null,
        use_worktree: false,
        env: 'wsl',
        provider: 'anthropic',
        status: 'idle',
        session_id: null,
        created_at: '2026-01-01',
        position: 0,
        source_issue: null,
        source_pr: null,
        is_pinned: false,
      }]);

    mockBackend();
    render(<GitPullRequestsTab />);

    // The merge button renders with the list (inline mergeability).
    // See `MERGE_BTN_FIND_TIMEOUT_MS` above for why the explicit timeout.
    const mergeBtn = await screen.findByRole(
      'button',
      { name: 'Merge pull request #201' },
      { timeout: MERGE_BTN_FIND_TIMEOUT_MS },
    );
    await userEvent.click(mergeBtn);
    const cancelBtn = await screen.findByRole('button', { name: /cancel merge/i });
    await userEvent.click(cancelBtn);

    // No merge IPC after cancellation.
    expect(invoke).not.toHaveBeenCalledWith('merge_pr', expect.anything());
    expect(refreshOpenPrByPathSpy).not.toHaveBeenCalled();
  });

  /// The confirm step now exposes a Cancel button (icon-only) so the user
  /// can back out of an accidental click. It must dismiss the confirm state
  /// without firing `merge_pr`. Pin both the label and the cancel behavior
  /// so a future regression that hides the cancel button (or wires the
  /// wrong handler) is caught here.
  it('exposes a Cancel button in the confirm state that dismisses without merging', async () => {
    mockBackend();
    render(<GitPullRequestsTab />);

    // The merge button renders with the list (inline mergeability).
    // See `MERGE_BTN_FIND_TIMEOUT_MS` above for why the explicit timeout.
    const mergeBtn = await screen.findByRole(
      'button',
      { name: 'Merge pull request #201' },
      { timeout: MERGE_BTN_FIND_TIMEOUT_MS },
    );
    await userEvent.click(mergeBtn);

    const cancelBtn = await screen.findByRole('button', { name: /cancel merge/i });
    await userEvent.click(cancelBtn);

    // No merge IPC after cancellation, and the original Merge button
    // re-appears (confirm state cleared). See `MERGE_BTN_FIND_TIMEOUT_MS`
    // above for why the explicit timeout is needed.
    expect(invoke).not.toHaveBeenCalledWith('merge_pr', expect.anything());
    expect(
      await screen.findByRole(
        'button',
        { name: 'Merge pull request #201' },
        { timeout: MERGE_BTN_FIND_TIMEOUT_MS },
      ),
    ).toBeTruthy();
  });

  it('flags a conflicting PR as non-mergeable (no merge button)', async () => {
    mockBackend();
    render(<GitPullRequestsTab />);

    // PR 202 is "dirty" — flagged as Conflicts, not mergeable.
    expect(await screen.findByText('Conflicts')).toBeTruthy();
  });

  it('flags a draft PR as Draft with no enrichment call', async () => {
    mockBackend();
    render(<GitPullRequestsTab />);

    await screen.findByText('WIP spike');
    expect(await screen.findByText('Draft')).toBeTruthy();
    // Issue #1529: mergeability rides inline on the list — the panel never
    // issues enrichment calls. Draft is derived from the list flag.
    await waitFor(() => {
      expect(invoke).toHaveBeenCalledWith('get_repo_pulls', { meshId: 42, state: 'open' });
    });
    expect(invoke).not.toHaveBeenCalledWith('get_prs_mergeability', expect.anything());
    expect(invoke).not.toHaveBeenCalledWith('get_pr_mergeability', expect.anything());
  });

  it('shows "Checking…" while GitHub computes mergeability (mergeable: null)', async () => {
    mockBackend();
    render(<GitPullRequestsTab />);

    // PR 204 carries inline mergeable: null (UNKNOWN) — renders checking
    // while the bounded re-poll below still has budget, visually distinct
    // from conflict ("Conflicts"). No second IPC fires for the render.
    expect(await screen.findByText('Fresh PR')).toBeTruthy();
    expect(await screen.findByText('Checking…')).toBeTruthy();
    expect(invoke).not.toHaveBeenCalledWith('get_prs_mergeability', expect.anything());
  });

  /// Issues #419 (via #1529): a list arriving with `mergeable: null`
  /// (GitHub still computing) must re-poll — not leave the row stuck on
  /// "Checking…" forever. The retry path refetches the whole list (one IPC
  /// / GraphQL page per attempt, so O(pages) holds on retries too), not one
  /// call per stuck PR. Fake timers make the shared `setTimeout`
  /// deterministic; render + advances are wrapped in `act(async …)` so
  /// React state updates and vitest microtasks drain together.
  it('re-polls the list when it returns mergeable: null for a PR', async () => {
    vi.useFakeTimers();
    try {
      let pullsCalls = 0;
      vi.mocked(invoke).mockImplementation((cmd: string) => {
        if (cmd === 'get_repo_pulls') {
          pullsCalls += 1;
          // First load: PR 204 unknown; the re-poll sees it resolved.
          return Promise.resolve(
            feed(
              OPEN_PRS.map((pr) =>
                pr.number === 204 && pullsCalls > 1
                  ? { ...pr, mergeable: true, mergeable_state: 'clean' }
                  : pr,
              ),
            ),
          );
        }
        if (cmd === 'get_github_url_for_mesh') return Promise.resolve(null);
        return Promise.resolve({});
      });

      await act(async () => {
        render(<GitPullRequestsTab />);
        await vi.advanceTimersByTimeAsync(0);
      });

      expect(screen.getAllByText('Checking…').length).toBeGreaterThanOrEqual(1);
      expect(pullsCalls).toBe(1);

      // Past the first retry delay (1.5s): one list refetch, and PR 204's
      // row flips from Checking… to a Merge button.
      await act(async () => {
        await vi.advanceTimersByTimeAsync(1500);
      });

      const mergeButtons = screen.getAllByRole('button', { name: /merge pull request #/i });
      expect(mergeButtons.length).toBeGreaterThanOrEqual(2);
      expect(screen.queryByText('Checking…')).toBeNull();
      expect(pullsCalls).toBe(2);
      // The retry is a single cohesive list call — never per-PR enrichment.
      expect(invoke).not.toHaveBeenCalledWith('get_prs_mergeability', expect.anything());
      expect(invoke).not.toHaveBeenCalledWith('get_pr_mergeability', expect.anything());
    } finally {
      vi.useRealTimers();
    }
  });

  /// A background re-poll tick refetches data only: it must not collapse an
  /// expanded row or cancel a pending merge confirm. Those clear on scope
  /// changes and explicit refreshes, never on timer ticks.
  it('background re-poll preserves expanded rows and pending merge confirms', async () => {
    vi.useFakeTimers();
    try {
      mockBackend(); // PR 204 stays unknown, so a re-poll is scheduled.
      await act(async () => {
        render(<GitPullRequestsTab />);
        await vi.advanceTimersByTimeAsync(0);
      });

      // Expand PR 201's body and open its merge confirm prompt.
      const row = screen.getByText('Add widget').closest('[data-pr-row]')!;
      fireEvent.click(row.querySelector('p.line-clamp-2')!);
      expect(row.querySelector('div.max-h-48, [data-pr-body-expanded]')).toBeTruthy();
      fireEvent.click(screen.getByRole('button', { name: 'Merge pull request #201' }));
      expect(screen.getByRole('button', { name: /confirm squash merge/i })).toBeTruthy();

      // Fire the background poll: the refetch resolves with identical data.
      await act(async () => {
        await vi.advanceTimersByTimeAsync(2000);
      });
      const pulls = vi.mocked(invoke).mock.calls.filter(([c]) => c === 'get_repo_pulls');
      expect(pulls.length).toBe(2);

      // Row state survived the tick.
      const rowAfter = screen.getByText('Add widget').closest('[data-pr-row]')!;
      expect(rowAfter.querySelector('div.max-h-48, [data-pr-body-expanded]')).toBeTruthy();
      expect(screen.getByRole('button', { name: /confirm squash merge/i })).toBeTruthy();
    } finally {
      vi.useRealTimers();
    }
  });

  /// When the component unmounts with a re-poll pending, the load effect's
  /// cleanup must clear the shared timer — no refetch fires after unmount.
  it('clears the pending re-poll timer when the component unmounts', async () => {    vi.useFakeTimers();
    try {
      let pullsCalls = 0;
      vi.mocked(invoke).mockImplementation((cmd: string) => {
        if (cmd === 'get_repo_pulls') {
          pullsCalls += 1;
          return Promise.resolve(feed(OPEN_PRS));
        }
        if (cmd === 'get_github_url_for_mesh') return Promise.resolve(null);
        return Promise.resolve({});
      });

      await act(async () => {
        render(<GitPullRequestsTab />);
        await vi.advanceTimersByTimeAsync(0);
      });
      // Initial list landed with PR 204 unknown, so a re-poll is scheduled.
      expect(pullsCalls).toBe(1);

      await act(async () => {
        cleanup();
        await vi.advanceTimersByTimeAsync(5000);
      });

      expect(pullsCalls).toBe(1);
    } finally {
      vi.useRealTimers();
    }
  });

  /// Every re-poll still sees `mergeable: null`: after 1 initial + 3
  /// refetches the row leaves "Checking…" for "Unknown" with an inline
  /// retry (no false "Conflicts", no fourth auto-refetch). Clicking retry
  /// re-arms the budget and refetches the list.
  it('shows Unknown with inline retry after the re-poll budget is exhausted', async () => {
    vi.useFakeTimers();
    try {
      mockBackend(); // OPEN_PRS keeps PR 204 unknown on every load.
      await act(async () => {
        render(<GitPullRequestsTab />);
        await vi.advanceTimersByTimeAsync(0);
      });
      expect(screen.getAllByText('Checking…').length).toBeGreaterThanOrEqual(1);

      // Past the full budget in steps (1.5s + 3s + 4.5s): initial + 3
      // refetches. Stepped (not one 10s jump) so each reloadKey bump's
      // render + effect + fetch cycle flushes before the next window.
      const pullsCount = () =>
        vi.mocked(invoke).mock.calls.filter(([c]) => c === 'get_repo_pulls').length;
      await act(async () => {
        await vi.advanceTimersByTimeAsync(2000);
      });
      expect(pullsCount()).toBe(2);
      await act(async () => {
        await vi.advanceTimersByTimeAsync(4000);
      });
      expect(pullsCount()).toBe(3);
      await act(async () => {
        await vi.advanceTimersByTimeAsync(5000);
      });

      const pulls = pullsCount();
      expect(pulls).toBe(4);
      expect(screen.queryByText('Checking…')).toBeNull();
      const retryBtn = screen.getByRole('button', { name: /retry mergeability check for pull request #204/i });
      expect(retryBtn.textContent).toMatch(/Unknown/);
      // Conflict rows keep their own state — exhaustion changes nothing else.
      expect(screen.getByText('Conflicts')).toBeTruthy();

      await act(async () => {
        fireEvent.click(retryBtn);
        await vi.advanceTimersByTimeAsync(0);
      });
      const pullsAfter = vi.mocked(invoke).mock.calls.filter(([c]) => c === 'get_repo_pulls');
      expect(pullsAfter.length).toBe(5);
    } finally {
      vi.useRealTimers();
    }
  });

  it('flags a clean-tree but policy-blocked PR as Blocked (no merge button)', async () => {
    // mergeable: true answers only "the tree merges"; mergeStateStatus
    // "blocked" means required checks/approvals are missing, so the merge
    // API would reject the squash — the row must show the gate, not Merge.
    mockBackend({
      open: OPEN_PRS.map((pr) =>
        pr.number === 201 ? { ...pr, mergeable_state: 'blocked' } : pr,
      ),
    });
    render(<GitPullRequestsTab />);

    expect(await screen.findByText('Add widget')).toBeTruthy();
    expect(screen.getByText('Blocked')).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Merge pull request #201' })).toBeNull();
  });

  it('flags a behind PR as Behind even when the tree merges cleanly', async () => {
    mockBackend({
      open: OPEN_PRS.map((pr) =>
        pr.number === 201 ? { ...pr, mergeable_state: 'behind' } : pr,
      ),
    });
    render(<GitPullRequestsTab />);

    expect(await screen.findByText('Add widget')).toBeTruthy();
    expect(screen.getByText('Behind')).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Merge pull request #201' })).toBeNull();
  });

  it('ignores a stale list response when the mesh changes mid-flight (issue #1529 cancellation)', async () => {
    // The load effect gates setState on `signal.aborted`: a slow first-mesh
    // response that resolves after the mesh switched must not clobber the
    // second mesh's rows. Deferred promises control resolution order.
    let resolveFirst!: (v: GitHubPullRequest[]) => void;
    let resolveSecond!: (v: GitHubPullRequest[]) => void;
    const firstGate = new Promise<GitHubPullRequest[]>((res) => { resolveFirst = res; });
    const secondGate = new Promise<GitHubPullRequest[]>((res) => { resolveSecond = res; });
    let pullsCalls = 0;
    vi.mocked(invoke).mockImplementation((cmd: string) => {
      if (cmd === 'get_repo_pulls') {
        pullsCalls += 1;
        return (pullsCalls === 1 ? firstGate : secondGate).then(feed);
      }
      if (cmd === 'get_github_url_for_mesh') return Promise.resolve(null);
      return Promise.resolve({});
    });
    render(<GitPullRequestsTab />);

    // Switch meshes before either list resolves: the first effect's signal
    // aborts, so its late resolution must be dropped.
    const MESH2: Mesh = { ...MESH, id: 99, name: 'other', path: '/repos/other' };
    useMeshStore.setState({ meshesById: new Map([[MESH.id, MESH], [MESH2.id, MESH2]]), selectedMeshId: MESH2.id });
    const secondList: GitHubPullRequest[] = [
      { number: 901, title: 'Other mesh PR', body: '', url: 'https://github.com/acme/other/pull/901', state: 'open', draft: false, head_ref: 'feat/901-x', head_repo_owner: 'acme', head_repo_clone_url: 'https://github.com/acme/other.git', head_sha: 'f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1', mergeable: true, mergeable_state: 'clean' },
    ];
    resolveSecond(secondList);
    expect(await screen.findByText('Other mesh PR')).toBeTruthy();
    // The stale first-mesh response resolves late and must be ignored.
    resolveFirst(OPEN_PRS);
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(screen.queryByText('Add widget')).toBeNull();
    expect(screen.getByText('Other mesh PR')).toBeTruthy();
  });

  it('does not crash when the mesh is removed after mount', () => {
    useMeshStore.setState({ meshesById: new Map(), selectedMeshId: null });
    mockBackend();
    expect(() => render(<GitPullRequestsTab />)).not.toThrow();
  });

  // ----- Cohesive summary query (issue #1529) -------------------------------
  //
  // The panel consumes ONE `get_repo_pulls` call carrying inline mergeability
  // (O(pages) GraphQL on the backend). These tests pin the perf contract: N
  // visible PRs cost exactly ONE list IPC, never N per-PR or batched
  // enrichment calls. A future refactor that reintroduces enrichment breaks
  // all three tests below.

  /// With N visible PRs, the panel makes exactly ONE list call — never N
  /// per-PR or batched enrichment calls. The fixture has 4 open PRs; all
  /// mergeability rides inline. Pin the single-call contract so a future
  /// refactor that reintroduces enrichment is caught here.
  it('makes exactly one list call for all visible PRs (issue #1529)', async () => {
    mockBackend({ open: SETTLED_PRS });
    render(<GitPullRequestsTab />);

    // Wait for the list to load.
    await screen.findByText('Add widget');
    await waitFor(() => {
      const calls = vi
        .mocked(invoke)
        .mock.calls.filter(([c]) => c === 'get_repo_pulls');
      expect(calls.length).toBe(1);
    });

    const listCall = vi
      .mocked(invoke)
      .mock.calls.find(([c]) => c === 'get_repo_pulls')!;
    const args = listCall[1] as { meshId: number; state: string };
    expect(args.meshId).toBe(42);
    expect(args.state).toBe('open');

    // No enrichment commands from the desktop panel at all (issue #1529).
    expect(invoke).not.toHaveBeenCalledWith('get_prs_mergeability', expect.anything());
    expect(invoke).not.toHaveBeenCalledWith('get_pr_mergeability', expect.anything());
  });

  /// Toggling to Closed issues exactly one more list call (one per filter),
  /// still with zero enrichment. The Closed view renders from the same
  /// cohesive query — no separate mergeability round-trip.
  it('issues one list call per filter with zero enrichment (issue #1529)', async () => {
    mockBackend({ open: SETTLED_PRS });
    render(<GitPullRequestsTab />);

    await screen.findByText('Add widget');
    await userEvent.click(screen.getByRole('radio', { name: 'Closed' }));
    expect(await screen.findByText('Old change')).toBeTruthy();

    await waitFor(() => {
      const pulls = vi.mocked(invoke).mock.calls.filter(([c]) => c === 'get_repo_pulls');
      expect(pulls.length).toBe(2);
    });
    expect(invoke).not.toHaveBeenCalledWith('get_prs_mergeability', expect.anything());
    expect(invoke).not.toHaveBeenCalledWith('get_pr_mergeability', expect.anything());
  });

  /// 100 visible PRs still cost exactly ONE list IPC (issue #1529 latency
  /// budget at the seam: the old flow would have issued 1 list + 100 detail
  /// HTTP requests sequentially behind 101 IPCs; the cohesive query collapses
  /// it to a single round-trip whose backend cost is one GraphQL page).
  it('costs one list call for one hundred PRs (issue #1529)', async () => {
    const many: GitHubPullRequest[] = Array.from({ length: 100 }, (_, i) => ({
      number: 1000 + i,
      title: `Bulk PR ${i}`,
      body: '',
      url: `https://github.com/acme/demo/pull/${1000 + i}`,
      state: 'open',
      draft: false,
      head_ref: `bulk/${i}`,
      head_repo_owner: 'acme',
      head_repo_clone_url: 'https://github.com/acme/demo.git',
      head_sha: 'a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1',
      mergeable: true,
      mergeable_state: 'clean',
    }));
    mockBackend({ open: many });
    render(<GitPullRequestsTab />);

    expect(await screen.findByText('Bulk PR 0')).toBeTruthy();
    expect(await screen.findByText('Bulk PR 99')).toBeTruthy();
    await waitFor(() => {
      const pulls = vi.mocked(invoke).mock.calls.filter(([c]) => c === 'get_repo_pulls');
      expect(pulls.length).toBe(1);
    });
    expect(invoke).not.toHaveBeenCalledWith('get_prs_mergeability', expect.anything());
    expect(invoke).not.toHaveBeenCalledWith('get_pr_mergeability', expect.anything());
  });

  /// A draft-only list still costs exactly one list call (the cohesive
  /// query) with zero enrichment. Pin so a future refactor that skips the
  /// list or re-adds enrichment on degenerate lists is caught.
  it('costs one list call with zero enrichment for a draft-only list (issue #1529)', async () => {
    mockBackend({
      // One draft PR — renders from the list alone, no enrichment.
      open: [
        { number: 203, title: 'WIP spike', body: '', url: 'https://github.com/acme/demo/pull/203', state: 'open', draft: true, head_ref: 'wip/203-spike', head_repo_owner: 'acme', head_repo_clone_url: 'https://github.com/acme/demo.git', head_sha: 'c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3', mergeable: false, mergeable_state: 'draft' },
      ],
    });
    render(<GitPullRequestsTab />);

    await screen.findByText('WIP spike');
    await waitFor(() => {
      expect(invoke).toHaveBeenCalledWith('get_repo_pulls', { meshId: 42, state: 'open' });
    });

    expect(invoke).not.toHaveBeenCalledWith('get_prs_mergeability', expect.anything());
    expect(invoke).not.toHaveBeenCalledWith('get_pr_mergeability', expect.anything());
  });

  // ----- "View changes" button (issue #421) ------------------------------
  // Each row now exposes a read-only button that opens the PR's diff in the
  // Center Workspace Diff Overlay. Unlike the merge control it's available
  // for both open AND closed PRs, and regardless of mergeability — the diff
  // is useful in every state (reviewing a merged change, looking at why a
  // PR was closed, etc.).

  it('renders a "View changes" button on every PR row', async () => {
    mockBackend();
    render(<GitPullRequestsTab />);

    // One per open PR. Counts are stable regardless of mergeability / draft
    // state — only the merge control depends on those.
    const buttons = await screen.findAllByRole('button', { name: /view changes in pr #/i });
    expect(buttons).toHaveLength(OPEN_PRS.length);
  });

  it('opens the center diff overlay with a PR-source context when View changes is clicked', async () => {
    mockBackend();
    render(<GitPullRequestsTab />);

    // Wait for the list to render, then click the View changes button on
    // PR 201 ("Add widget"). We identify it by its PR-number-specific
    // accessible name.
    await screen.findByText('Add widget');
    await userEvent.click(
      screen.getByRole('button', { name: 'View changes in PR #201' }),
    );

    // The overlay's DiffContext should pin this PR via source: 'pr' and
    expect(useUIStore.getState().activeDiffFile).toEqual({
      view: 'pr-list',
      nodeId: null,
      meshId: MESH.id,
      source: 'pr',
      prNumber: 201,
    });
  });

  it('shows the View changes button for closed PRs too', async () => {
    // Same affordance on the Closed tab — reading a merged PR's diff is a
    // common postmortem / review flow, and we want the panel to feel
    // symmetric across the two filters.
    mockBackend();
    render(<GitPullRequestsTab />);

    await screen.findByText('Add widget');
    await userEvent.click(screen.getByRole('radio', { name: 'Closed' }));

    expect(
      await screen.findByRole('button', { name: 'View changes in PR #150' }),
    ).toBeTruthy();
  });

  // ----- Spawn button (issue #420, #247) ---------------------------------
  // One backend-owned call. The PR row's `+` button is on the
  // `SpawnButtonCluster`; the tab now relies on `create_pr_node` to
  // accept the row and start the intent-driven launch in the background.
  // The dock stays open after a successful spawn (mirrors the issue tab
  // UX contract — memory buildmesh-spawn-from-probe-keeps-dock-open).

  it('does the one-stage spawn on the primary Spawn button (issue #420, #247)', async () => {
    mockBackend();
    render(<GitPullRequestsTab />);

    // Every open PR row renders its own `SpawnButtonCluster` whose `+`
    // button carries `data-testid="spawn-default"` — the first row
    // (PR 201) is what the test exercises.
    const spawns = await screen.findAllByTestId('spawn-default');
    await userEvent.click(spawns[0]);

    // One accepted call carries the head ref, the SHA (issue #444) and the
    // resolved default provider. The backend owns the slow launch.
    await waitFor(() => {
      expect(invoke).toHaveBeenCalledWith('create_pr_node', {
        meshId: 42,
        prNumber: 201,
        prTitle: 'Add widget',
        headRef: 'feat/201-add-widget',
        headSha: 'a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1',
        provider: 'anthropic',
        headRepoOwner: 'acme',
        headRepoCloneUrl: 'https://github.com/acme/demo.git',
      });
    });
    expect(invoke).not.toHaveBeenCalledWith('start_node_background', expect.anything());
  });

  it('shows the mesh default on the quick-spawn button', async () => {
    // The row cluster receives the same mesh-default resolver the `+`
    // click uses, so its icon matches the action without hovering first.
    // Rows must be wire-shaped (`harness_id` etc.) — the legacy bare
    // fixtures crash `mapBackendProviders` and leave the list empty.
    mockBackend({
      providers: [
        { id: 'anthropic', label: 'Anthropic', color: '#000', icon: '', harness_id: 'anthropic', provider_id: null, is_proxied: false, group_key: 'anthropic' },
        { id: 'minimax', label: 'Minimax', color: '#000', icon: '', harness_id: 'minimax', provider_id: null, is_proxied: false, group_key: 'minimax' },
      ],
    });
    render(<GitPullRequestsTab />);

    const spawns = await screen.findAllByTestId('spawn-default');
    await waitFor(() => {
      expect(spawns[0].textContent).toContain('Anthropic');
    });
  });

  it('uses the resolved reviewer provider for the default PR spawn and quick-spawn mark', async () => {
    mockBackend({
      providers: [
        { id: 'anthropic', label: 'Anthropic', color: '#000', icon: '', harness_id: 'anthropic', provider_id: null, is_proxied: false, group_key: 'anthropic' },
        { id: 'codex', label: 'Codex', color: '#000', icon: '', harness_id: 'codex', provider_id: null, is_proxied: false, group_key: 'codex' },
      ],
    });
    vi.mocked(invoke).mockImplementation((cmd: string, args?: unknown) => {
      if (cmd === 'get_repo_pulls') return Promise.resolve(feed(OPEN_PRS));
      if (cmd === 'list_providers') {
        return Promise.resolve([
          { id: 'anthropic', label: 'Anthropic', color: '#000', icon: '', harness_id: 'anthropic', provider_id: null, is_proxied: false, group_key: 'anthropic' },
          { id: 'codex', label: 'Codex', color: '#000', icon: '', harness_id: 'codex', provider_id: null, is_proxied: false, group_key: 'codex' },
        ]);
      }
      if (cmd === 'get_default_provider') return Promise.resolve('anthropic');
      if (cmd === 'get_default_reviewer_provider') return Promise.resolve('codex');
      if (cmd === 'create_pr_node') return Promise.resolve(PR_DRAFT);
      if (cmd === 'get_github_url_for_mesh') return Promise.resolve(null);
      return Promise.resolve({});
    });
    render(<GitPullRequestsTab />);

    const spawns = await screen.findAllByTestId('spawn-default');
    await waitFor(() => expect(spawns[0].textContent).toContain('Codex'));
    await userEvent.click(spawns[0]);
    await waitFor(() => {
      expect(invoke).toHaveBeenCalledWith(
        'create_pr_node',
        expect.objectContaining({ prNumber: 201, provider: 'codex' }),
      );
    });
  });

  it('keeps the dock open after a successful spawn (mirrors issue-tab contract)', async () => {
    // The PR tab is a persistent dock like the issue tab. Closing on every
    // spawn would force the user to re-open the dock for the next PR.
    mockBackend();
    useUIStore.setState({ probeOpen: true, probeTab: 'pulls' });
    render(<GitPullRequestsTab />);

    const spawns = await screen.findAllByTestId('spawn-default');
    await userEvent.click(spawns[0]);

    await waitFor(() => {
      expect(invoke).toHaveBeenCalledWith('create_pr_node', expect.objectContaining({ prNumber: 201 }));
    });
    expect(useUIStore.getState().probeOpen).toBe(true);
  });

  // Issue #444 — exact-pinning. `create_pr_node` MUST receive the PR's head
  // commit SHA on every spawn path (primary + provider-picker) so the backend
  // can persist it as `source_pr_pinned_sha` and verify the local
  // `origin/<head_ref>` SHA matches after `git fetch`. An empty `head_sha`
  // (partial GitHub response) is passed through unchanged — the backend
  // treats it as "skip the drift check" (same fail-open semantics as the
  // existing `pr_head_unfetchable` fallback).
  it('plumbs head_sha through to create_pr_node (issue #444 exact-pinning)', async () => {
    mockBackend();
    render(<GitPullRequestsTab />);

    const spawns = await screen.findAllByTestId('spawn-default');
    await userEvent.click(spawns[0]);

    await waitFor(() => {
      // PR 201's fixture has head_sha 'a1a1...a1' (40 hex chars). The
      // matching `headSha` arg MUST be present on the create_pr_node call
      // — without it the backend can't pin the worktree to the exact commit
      // and the drift check is skipped (silent UX regression).
      expect(invoke).toHaveBeenCalledWith(
        'create_pr_node',
        expect.objectContaining({
          prNumber: 201,
          headRef: 'feat/201-add-widget',
          headSha: 'a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1',
        }),
      );
    });
  });

  it('passes an empty head_sha when the GitHub response omits it (fail-open)', async () => {
    // Real-world case: the `/pulls` list endpoint occasionally returns a
    // partial response (older caches, rate-limited retries) where `head.sha`
    // is missing. `GitHubPullRequest.head_sha` defaults to "" via
    // `#[serde(default)]` on the Rust struct (and the same default in the
    // generated TS type), so the frontend passes "" through to the backend.
    // The backend treats "" as "skip the drift check" — same fail-open
    // semantics as `pr_head_unfetchable` — and the worktree proceeds on
    // whatever `origin/<head_ref>` is currently at.
    mockBackend();
    // Override the PR list to omit head_sha for PR 201 (the first row).
    vi.mocked(invoke).mockImplementation((cmd: string, args?: unknown) => {
      if (cmd === 'get_repo_pulls') {
        return Promise.resolve(feed(OPEN_PRS.map((pr) =>
          pr.number === 201 ? { ...pr, head_sha: '' } : pr,
        )));
      }
      if (cmd === 'get_default_provider' || cmd === 'get_default_reviewer_provider') return Promise.resolve('anthropic');
      if (cmd === 'create_pr_node') return Promise.resolve(PR_DRAFT);
      if (cmd === 'get_github_url_for_mesh') return Promise.resolve(null);
      return Promise.resolve({});
    });
    render(<GitPullRequestsTab />);

    const spawns = await screen.findAllByTestId('spawn-default');
    await userEvent.click(spawns[0]);

    await waitFor(() => {
      expect(invoke).toHaveBeenCalledWith(
        'create_pr_node',
        expect.objectContaining({
          prNumber: 201,
          headRef: 'feat/201-add-widget',
          headSha: '', // empty — backend skips drift check
        }),
      );
    });
  });

  it('keeps the dock open when create_pr_node rejects (lets the user retry)', async () => {
    // Symmetric to the issue tab — a failed spawn should NOT close the
    // dock, the user needs to be able to retry (e.g. transient `gh` hiccup,
    // a fork PR that the backend refuses, etc.). The error surfaces inline
    // on the row, the spawning label clears.
    vi.mocked(invoke).mockImplementation((cmd: string, args?: unknown) => {
      if (cmd === 'get_repo_pulls') return Promise.resolve(feed(OPEN_PRS));
      if (cmd === 'list_providers') return Promise.resolve(PROVIDERS);
      if (cmd === 'get_default_provider' || cmd === 'get_default_reviewer_provider') return Promise.resolve('anthropic');
      if (cmd === 'create_pr_node') return Promise.reject(new Error("PR's fork info is incomplete (head_repo_owner and head_repo_clone_url must both be present, or both absent). Reload the PR list and retry."));
      if (cmd === 'get_github_url_for_mesh') return Promise.resolve(null);
      return Promise.resolve({});
    });
    useUIStore.setState({ probeOpen: true, probeTab: 'pulls' });
    render(<GitPullRequestsTab />);

    const spawns = await screen.findAllByTestId('spawn-default');
    await userEvent.click(spawns[0]);

    // The spawning label clears once the rejected promise resolves.
    await waitFor(() => {
      const stillSpawning = (screen.queryAllByTestId('spawn-default') as HTMLButtonElement[])
        .find((b) => b.textContent === 'Spawning...');
      expect(stillSpawning).toBeUndefined();
    });
    // The error message surfaces inline on the row.
    expect(
      await screen.findByText(/PR's fork info is incomplete/),
    ).toBeTruthy();
    // The dock stays open so the user can try a different PR.
    expect(useUIStore.getState().probeOpen).toBe(true);
  });

  it('disables the split button while a spawn is in flight to block double-clicks', async () => {
    let resolveCreate!: (v: typeof PR_DRAFT) => void;
    vi.mocked(invoke).mockImplementation((cmd: string, args?: unknown) => {
      if (cmd === 'get_repo_pulls') return Promise.resolve(feed(OPEN_PRS));
      if (cmd === 'list_providers') return Promise.resolve(PROVIDERS);
      if (cmd === 'get_default_provider' || cmd === 'get_default_reviewer_provider') return Promise.resolve('anthropic');
      if (cmd === 'create_pr_node') return new Promise((res) => { resolveCreate = res; });
      if (cmd === 'get_github_url_for_mesh') return Promise.resolve(null);
      return Promise.resolve({});
    });
    render(<GitPullRequestsTab />);

    const spawns = await screen.findAllByTestId('spawn-default');
    await userEvent.click(spawns[0]);

    // The in-flight `create_pr_node` leaves the spawning flag set, so the
    // row's `SpawnButtonCluster` rewrites the `+` label to "Spawning..." and
    // disables both halves. A second click would be a no-op even if it
    // landed — assert the guard rather than the backend idempotency.
    const spawnButtons = await screen.findAllByTestId('spawn-default');
    const spawningRow = spawnButtons.find((b) => b.textContent === 'Spawning...');
    expect(spawningRow).toBeTruthy();
    expect((spawningRow as HTMLButtonElement).disabled).toBe(true);

    // Resolve the in-flight IPC and confirm the label flips back.
    resolveCreate(PR_DRAFT);
    await waitFor(() => {
      const stillSpawning = (screen.queryAllByTestId('spawn-default') as HTMLButtonElement[])
        .find((b) => b.textContent === 'Spawning...');
      expect(stillSpawning).toBeUndefined();
    });
  });

  // ----- Expand body + title link (issue #461) --------------------------

  // Per memory feedback-probe-tab-test-and-jsdoc-gotchas §4: row's
  // bounding-box center is on the title <a> (stopPropagation), so
  // click the body / link directly, not the row.
  it('expands the body to the full text when the preview is clicked', async () => {
    mockBackend();
    render(<GitPullRequestsTab />);

    const title = await screen.findByText('Add widget');
    const row = title.closest('[data-pr-row]')!;
    expect(row).toBeTruthy();

    const clampedBody = row.querySelector('p.line-clamp-2') as HTMLElement;
    expect(clampedBody).toBeTruthy();
    expect(clampedBody.textContent).toContain('Adds the widget');

    await userEvent.click(clampedBody);
    const expandedBody = row.querySelector('div.max-h-48, [data-pr-body-expanded]');
    expect(expandedBody).toBeTruthy();
    expect(expandedBody!.textContent).toBe('Adds the widget');
    expect(row.querySelector('p.line-clamp-2')).toBeNull();

    // The expanded panel is INERT by design (it must not collapse on a
    // text-selection click-release, and Space must scroll it) — collapse
    // happens from the title column.
    const titleColumn = title.closest('[role="button"]') as HTMLElement;
    await userEvent.click(titleColumn);
    expect(row.querySelector('p.line-clamp-2')).toBeTruthy();
    expect(row.querySelector('[data-pr-body-expanded], div.max-h-48')).toBeNull();
  });

  it('renders the title as an anchor pointing at the PR URL', async () => {
    mockBackend();
    render(<GitPullRequestsTab />);

    const titleLink = (await screen.findByText('Add widget')).closest('a')!;
    expect(titleLink).toBeTruthy();
    expect(titleLink.getAttribute('href')).toBe('https://github.com/acme/demo/pull/201');
    expect(titleLink.getAttribute('target')).toBe('_blank');
    expect(titleLink.getAttribute('rel') ?? '').toContain('noopener');
    expect(titleLink.getAttribute('rel') ?? '').toContain('noreferrer');
  });

  it('renders the title as plain text (no link) when pr.url is empty', async () => {
    // Defensive: PullRequest.html_url has no #[serde(default)] today,
    // so the empty case is theoretical. The pin prevents a future
    // widening from regressing to a bare <a href="">.
    mockBackend({
      open: [
        {
          number: 999,
          title: 'Mystery PR',
          body: 'No html_url from upstream.',
          url: '',
          state: 'open',
          draft: false,
          head_ref: 'mystery/999',
          head_repo_owner: 'acme',
          head_repo_clone_url: 'https://github.com/acme/demo.git',
          head_sha: 'f9f9f9f9f9f9f9f9f9f9f9f9f9f9f9f9f9f9f9f9',
          mergeable: true,
          mergeable_state: 'clean',
        },
      ],
    });
    render(<GitPullRequestsTab />);

    const title = await screen.findByText('Mystery PR');
    expect(title.closest('a')).toBeNull();
    expect(screen.queryByLabelText(/open pull request on github/i)).toBeNull();
  });

  it('does not toggle expand when the title link is clicked', async () => {
    mockBackend();
    render(<GitPullRequestsTab />);

    const titleLink = (await screen.findByText('Add widget')).closest('a')!;
    await userEvent.click(titleLink);

    const row = titleLink.closest('[data-pr-row]')!;
    expect(row.querySelector('p.line-clamp-2')).toBeTruthy();
    expect(row.querySelector('[data-pr-body-expanded], div.max-h-48')).toBeNull();
  });

  // ----- Tauri 2 WebView external-link routing ---------------------------
  // Tauri 2's WebView is NOT a browser. `target="_blank"` is silently
  // dropped without the `core:webview:allow-create-webview-window`
  // capability (which we don't grant in `capabilities/default.json`),
  // so the link's onClick must call `openUrl` from
  // `@tauri-apps/plugin-opener` to delegate to the OS. These tests pin
  // that routing — a future port that drops the handler would regress
  // to "the URL is in the DOM but clicking does nothing".

  it('gives each pull request row a single title link and no arrow character', async () => {
    mockBackend();
    render(<GitPullRequestsTab />);

    const title = await screen.findByText('Add widget');
    const titleLink = title.closest('a')!;
    const titleLine = titleLink.parentElement!;
    expect(titleLine.querySelectorAll('a')).toHaveLength(1);
    expect(titleLine.textContent).not.toContain('\u2197');
    expect(screen.queryByLabelText(/open pull request on github/i)).toBeNull();
  });

  it('does not call openUrl when the row body is clicked', async () => {
    // The row's expand handler fires for clicks on the body / chevron /
    // padding — NOT for clicks on the link (those route through
    // openUrl). Clicking the body should toggle expand and leave
    // openUrl untouched. Guards against a future refactor that wires
    // the row's onClick to openUrl "as a convenience" — that would
    // fire openUrl on every expand click.
    mockBackend();
    render(<GitPullRequestsTab />);

    const title = await screen.findByText('Add widget');
    const row = title.closest('[data-pr-row]')!;
    const clampedBody = row.querySelector('p.line-clamp-2') as HTMLElement;
    await userEvent.click(clampedBody);

    expect(openUrlMock).not.toHaveBeenCalled();
  });

  it('does not call openUrl when View changes is clicked (separate action)', async () => {
    // View changes opens the center diff overlay (a UI action), NOT
    // the external GitHub URL. Make sure the new link-routing didn't
    // accidentally get wired into the View changes button — the
    // overlay is the user-facing affordance for reading a PR's diff.
    mockBackend();
    render(<GitPullRequestsTab />);

    // findBy* waits for the row to mount; the View changes button is
    // icon-only with an aria-label, identified by the PR number.
    const viewBtn = await screen.findByRole('button', { name: 'View changes in PR #201' });
    await userEvent.click(viewBtn);

    expect(openUrlMock).not.toHaveBeenCalled();
    // Confirm the View changes action did its real job.
    expect(useUIStore.getState().activeDiffFile?.prNumber).toBe(201);
  });

  it('does not call openUrl when the Merge button is clicked (separate action)', async () => {
    // Symmetric to View changes — Merge is a backend IPC (`merge_pr`),
    // not an external navigation. Pin the routing.
    mockBackend();
    render(<GitPullRequestsTab />);

    // The merge button renders with the list (inline mergeability).
    // See `MERGE_BTN_FIND_TIMEOUT_MS` above for why the explicit timeout.
    const mergeBtn = await screen.findByRole(
      'button',
      { name: 'Merge pull request #201' },
      { timeout: MERGE_BTN_FIND_TIMEOUT_MS },
    );
    await userEvent.click(mergeBtn);
    // First click reveals the confirm state; second click (Confirm) fires merge_pr.
    const confirmBtn = await screen.findByRole('button', { name: /confirm squash merge/i });
    await userEvent.click(confirmBtn);

    expect(openUrlMock).not.toHaveBeenCalled();
    await waitFor(() => {
      expect(invoke).toHaveBeenCalledWith('merge_pr', {
        prUrl: 'https://github.com/acme/demo/pull/201',
        mergeMethod: 'squash',
      });
    });
  });

  it('does not navigate or openUrl when a link with empty url is clicked', async () => {
    // The defensive empty-URL guard renders a <span> instead of an <a>
    // — so clicking the title (now plain text) must not invoke openUrl.
    // Pins against a future widening that re-introduces bare <a href="">.
    mockBackend({
      open: [
        {
          number: 999,
          title: 'Mystery PR',
          body: 'No html_url from upstream.',
          url: '',
          state: 'open',
          draft: false,
          head_ref: 'mystery/999',
          head_repo_owner: 'acme',
          head_repo_clone_url: 'https://github.com/acme/demo.git',
          head_sha: 'f9f9f9f9f9f9f9f9f9f9f9f9f9f9f9f9f9f9f9f9',
          mergeable: true,
          mergeable_state: 'clean',
        },
      ],
    });
    render(<GitPullRequestsTab />);

    const title = await screen.findByText('Mystery PR');
    await userEvent.click(title);

    expect(openUrlMock).not.toHaveBeenCalled();
  });

  /// Regression: the PR tab has three action groups (Merge, split Spawn,
  /// View changes) where the Issues tab only has one. Long PR titles
  /// were wrapping to multiple lines and visually colliding with the
  /// action buttons to the right. Root cause was a flexbox `truncate`
  /// trap: the nested flex (caret / # / title / â†—) had no `min-w-0`, so
  /// the title's `truncate` class could not shrink it below its
  /// intrinsic content width and the text wrapped instead. Pin the
  /// classes on the title element + its flex parent so a future
  /// refactor can't silently drop the fix.
  it('truncates a long PR title so it does not wrap into the action buttons', async () => {
    mockBackend();
    render(<GitPullRequestsTab />);

    const titleLink = (await screen.findByText('Add widget')).closest('a')!;
    expect(titleLink).toBeTruthy();
    // Title <a> needs all three: `truncate` (white-space:nowrap +
    // overflow:hidden + ellipsis), `min-w-0` (allow shrinking below
    // content width inside a flex parent), and `flex-1` (grow to fill
    // remaining space so the action buttons sit clearly to the right).
    expect(titleLink.className).toContain('truncate');
    expect(titleLink.className).toContain('min-w-0');
    expect(titleLink.className).toContain('flex-1');
    // The parent flex (caret / # / title / â†—) also needs `min-w-0` —
    // its children's `min-w-0` won't help if the flex container itself
    // can't shrink below the sum of its children's intrinsic widths.
    const parentFlex = titleLink.parentElement!;
    expect(parentFlex.className).toContain('flex');
    expect(parentFlex.className).toContain('min-w-0');
  });

  it('clears expanded state when the open/closed filter changes', async () => {
    // PR numbers don't carry across the open/closed filter (PR 201 vs
    // PR 150), so the prior Set would either no-op or re-open a
    // different row. The same `load` reset covers mesh swaps (mesh
    // change re-triggers `load` via the same effect dep list).
    mockBackend();
    render(<GitPullRequestsTab />);

    const firstTitle = await screen.findByText('Add widget');
    const firstRow = firstTitle.closest('[data-pr-row]')!;
    const firstBody = firstRow.querySelector('p.line-clamp-2') as HTMLElement;
    await userEvent.click(firstBody);
    expect(firstRow.querySelector('p.line-clamp-2')).toBeNull();

    await userEvent.click(screen.getByRole('radio', { name: 'Closed' }));
    expect(await screen.findByText('Old change')).toBeTruthy();

    await userEvent.click(screen.getByRole('radio', { name: 'Open' }));
    const resetTitle = await screen.findByText('Add widget');
    const resetRow = resetTitle.closest('[data-pr-row]')!;
    expect(resetRow.querySelector('p.line-clamp-2')).toBeTruthy();
  });

  /// Regression: the user wanted the textual "Merge" and "View changes"
  /// buttons replaced with intuitive icons so they take less of the 360px
  /// dock width. Pin the icon-only contract by asserting each action
  /// button renders exactly one inline `<svg>` and exposes the semantic
  /// name via `aria-label`/`title` (no text children). A future refactor
  /// that regresses to a text button would either lack the SVG (text-only)
  /// or expose the icon's accessible name only — both fail this test.
  it('renders the Merge and View changes buttons as icon-only with semantic labels', async () => {
    mockBackend();
    render(<GitPullRequestsTab />);

    // Wait for PR 201 to be both rendered AND mergeable so the Merge
    // button exists in its initial (non-confirm) state.
    // The merge button renders with the list (inline mergeability).
    // See `MERGE_BTN_FIND_TIMEOUT_MS` above for why the explicit timeout.
    const mergeBtn = await screen.findByRole(
      'button',
      { name: 'Merge pull request #201' },
      { timeout: MERGE_BTN_FIND_TIMEOUT_MS },
    );
    const viewBtn = await screen.findByRole('button', { name: 'View changes in PR #201' });

    // Icon-only: no visible text. Inner text of the button is empty.
    expect(mergeBtn.textContent?.trim() ?? '').toBe('');
    expect(viewBtn.textContent?.trim() ?? '').toBe('');

    // Each button has exactly one SVG (the icon). A regressed text
    // button would have 0; a regressed "icon + text" hybrid would also
    // fail the empty-textContent check above, but this one pin catches
    // the "two icons stacked" case if a future change ever adds a badge.
    expect(mergeBtn.querySelectorAll('svg')).toHaveLength(1);
    expect(viewBtn.querySelectorAll('svg')).toHaveLength(1);

    // `title` provides a hover tooltip — this is the discoverability
    // mechanism that replaces the visible text. Without it the icon
    // would be a mystery to anyone who doesn't know the convention.
    expect(mergeBtn.getAttribute('title')).toMatch(/merge/i);
    expect(viewBtn.getAttribute('title')).toMatch(/view changes|diff/i);
  });

  // ----- "View on GitHub" header link (PRs probe) -----
  //
  it('renders a "View on GitHub" header link to the repo pull requests list', async () => {
    vi.mocked(invoke).mockImplementation((cmd: string) => {
      if (cmd === 'get_repo_pulls') return Promise.resolve(feed(OPEN_PRS));
      if (cmd === 'list_providers') return Promise.resolve(PROVIDERS);
      if (cmd === 'get_default_provider' || cmd === 'get_default_reviewer_provider') return Promise.resolve('anthropic');
      if (cmd === 'get_github_url_for_mesh') {
        return Promise.resolve('https://github.com/acme/demo');
      }
      return Promise.resolve({});
    });
    render(<GitPullRequestsTab />);

    const link = await screen.findByLabelText("Open this repo's pull requests list on GitHub");
    expect(link.tagName).toBe('A');
    expect(link.getAttribute('href')).toBe('https://github.com/acme/demo/pulls');
    expect(link.getAttribute('target')).toBe('_blank');
  });

  it('clicking the "View on GitHub" header link opens the pull requests list URL', async () => {
    vi.mocked(invoke).mockImplementation((cmd: string) => {
      if (cmd === 'get_repo_pulls') return Promise.resolve(feed(OPEN_PRS));
      if (cmd === 'list_providers') return Promise.resolve(PROVIDERS);
      if (cmd === 'get_default_provider' || cmd === 'get_default_reviewer_provider') return Promise.resolve('anthropic');
      if (cmd === 'get_github_url_for_mesh') {
        return Promise.resolve('https://github.com/acme/demo');
      }
      return Promise.resolve({});
    });
    render(<GitPullRequestsTab />);

    const link = await screen.findByLabelText("Open this repo's pull requests list on GitHub");
    await userEvent.click(link);

    // The full {base}/pulls URL must be the one routed to openUrl —
    // pin the wire shape so a future "open the repo home instead"
    // regression is caught.
    expect(openUrlMock).toHaveBeenCalledWith('https://github.com/acme/demo/pulls');
  });

  it('leaves out "View on GitHub" when the mesh has no GitHub origin', async () => {
    mockBackend();
    render(<GitPullRequestsTab />);

    await screen.findByText('Add widget');
    expect(screen.queryByText(/View on GitHub/)).toBeNull();
    expect(screen.getByRole('radio', { name: 'Open' })).toBeTruthy();
    expect(screen.getByRole('radio', { name: 'Closed' })).toBeTruthy();
  });
});
