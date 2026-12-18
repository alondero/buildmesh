import { describe, it, expect, vi, beforeAll, beforeEach } from 'vitest';
import { preloadProbeTabs } from './helpers/preloadProbeTabs';
import { render, screen, fireEvent, waitFor, act, within } from '@testing-library/react';
import { invoke } from '@tauri-apps/api/core';
import { ProbePanel } from '../../src/components/Probe/ProbePanel';
import { useUIStore } from '../../src/stores/uiStore';
import { useMeshStore } from '../../src/stores/meshStore';
import { useAgentNodeStore } from '../../src/stores/agentNodeStore';
import type { DiffResult, FileNode, GitStatus } from '../../src/lib/tauri';
import { seedAgentNodes } from './helpers/seedAgentNodes';
import { changedFileList } from './helpers/changedFileList';
import type { Mesh } from '../../src/types/generated/Mesh';
import type { AgentNode } from '../../src/types/generated/AgentNode';
/**
 * Issue #2024 rank 6 - the GitHub feed commands return `{ items, completeness }`
 * rather than a bare array, so a truncated read can be stated instead of
 * silently looking complete. Fixtures below stay plain arrays; this wraps them
 * at the IPC boundary. `complete: true` keeps these tests focused on the
 * behaviour they were written for.
 */
const feed = <T,>(items: T[]) => ({
  items,
  completeness: {
    returned: items.length,
    pages_fetched: items.length > 0 ? 1 : 0,
    complete: true,
    incomplete_reason: null,
    reported_total: null,
  },
});

const MESH: Mesh = {
  id: 1,
  name: 'demo',
  path: '/repo',
  layout: 'single',
  position: 0,
  created_at: new Date(0).toISOString(),
  scratchpad: '',
  sandbox: false,
};

const NODE: AgentNode = {
  id: 7,
  mesh_id: 1,
  name: 'agent-1',
  path: '/repo/worktrees/agent-1',
  branch: 'main',
  env: 'wsl',
  provider: 'anthropic',
  status: 'running',
  use_worktree: true,
  position: 0,
  created_at: new Date(0).toISOString(),
};

const FILES: GitStatus[] = [
  { path: 'src/app.ts', status: 'modified', additions: 2, deletions: 1 },
];

const TREE: FileNode = {
  name: 'repo',
  path: '/repo',
  is_dir: true,
  children: [
    { name: 'app.ts', path: '/repo/app.ts', is_dir: false, children: [] },
  ],
};

const DIFF: DiffResult = {
  files: [
    {
      path: 'src/app.ts',
      hunks: [
        { old_start: 1, old_lines: 1, new_start: 1, new_lines: 2, lines: ['-old', '+new'] },
      ],
    },
  ],
};

// Load the lazy Probe tab chunks up front so rendering a tab does not wait on disk.
beforeAll(preloadProbeTabs, 60_000);

describe('ProbePanel', () => {
  it.each(['files', 'review'] as const)('shows Mesh colour in the %s header without colouring subject text', tab => {
    const mesh = { ...MESH, color: '#ff8800' };
    useMeshStore.setState({ meshesById: new Map([[mesh.id, mesh]]) });
    useUIStore.setState({ probeOpen: true, probeTab: tab });
    render(<ProbePanel />);
    const header = screen.getByTestId('probe-context-header');
    expect(header.style.backgroundColor).toBe('rgba(255, 136, 0, 0.08)');
    const indicator = screen.getByTestId('probe-context-mesh-color');
    expect(indicator.className).toContain('self-stretch');
    expect(indicator.className).not.toContain('h-3');
    expect(indicator.getAttribute('aria-hidden')).toBe('true');
    expect(indicator.style.backgroundColor).toBe('rgb(255, 136, 0)');
    expect(screen.getByTestId('probe-context-subject-name').className).toContain('text-text-primary');
    expect(screen.getByTestId('probe-context-subject-name').style.color).toBe('');
  });

  it('keeps Host headers neutral and updates the indicator with Mesh selection', () => {
    useUIStore.setState({ probeOpen: true, probeTab: 'files' });
    render(<ProbePanel />);
    expect(screen.getByTestId('probe-context-mesh-color').style.backgroundColor).toBeTruthy();
    act(() => useUIStore.getState().openProbeTab('usage'));
    expect(screen.getByTestId('probe-context-header').style.backgroundColor).toBe('');
    expect(screen.queryByTestId('probe-context-mesh-color')).toBeNull();
    const other = { ...MESH, id: 2, color: '#123456' };
    act(() => {
      useMeshStore.setState({ meshesById: new Map([[other.id, other]]), selectedMeshId: other.id });
      useUIStore.getState().openProbeTab('files');
    });
    expect(screen.getByTestId('probe-context-mesh-color').style.backgroundColor).toBe('rgb(18, 52, 86)');
  });

  it('spends two rows on its header: the icon rail with Close, then destination and subject', () => {
    useUIStore.setState({ probeOpen: true, probeTab: 'files' });
    render(<ProbePanel />);
    const rail = screen.getByTestId('probe-tool-rail');
    const header = screen.getByTestId('probe-context-header');
    expect(within(rail).getByRole('button', { name: 'Close panel' })).toBeTruthy();
    expect(within(header).queryByRole('button', { name: 'Close panel' })).toBeNull();
    const title = within(header).getByTestId('probe-context-title');
    expect(title.className).toContain('shrink-0');
    expect(title.className).not.toContain('truncate');
    expect(within(header).getByTestId('probe-context-subject')).toBeTruthy();
    expect(rail.compareDocumentPosition(header) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  it('offers inline Mesh selection only for an empty Mesh lens', () => {
    useMeshStore.setState({ meshes: [MESH], selectedMeshId: null });
    seedAgentNodes([], null);
    useUIStore.setState({ probeOpen: true, probeTab: 'files', viewMode: 'all' });
    render(<ProbePanel />);
    expect(screen.queryByTestId('probe-context-mesh-color')).toBeNull();
    fireEvent.click(within(screen.getByLabelText('Inspect Mesh')).getByRole('button', { name: MESH.name }));
    expect(useMeshStore.getState().selectedMeshId).toBe(MESH.id);
    expect(useUIStore.getState().viewMode).toBe('mesh');
    expect(screen.queryByTestId('probe-context-empty')).toBeNull();
  });

  it('does not offer Mesh selection for an empty Agent lens even when Meshes exist', () => {
    useMeshStore.setState({ meshes: [MESH], selectedMeshId: null });
    seedAgentNodes([], null);
    useUIStore.setState({ probeOpen: true, probeTab: 'review', viewMode: 'all' });
    render(<ProbePanel />);
    expect(screen.getByText('No active agent node')).toBeTruthy();
    expect(screen.queryByLabelText('Inspect Mesh')).toBeNull();
  });

  it('does not offer Mesh selection when no Meshes exist', () => {
    useMeshStore.setState({ meshes: [], meshesById: new Map(), selectedMeshId: null });
    seedAgentNodes([], null);
    useUIStore.setState({ probeOpen: true, probeTab: 'files', viewMode: 'all' });
    render(<ProbePanel />);
    expect(screen.getByText('No project selected')).toBeTruthy();
    expect(screen.queryByLabelText('Inspect Mesh')).toBeNull();
  });

  beforeEach(() => {
    // Default to a context with both a selected mesh and a focused node so the
    // body renders content rather than an empty state. Individual tests narrow
    // this to exercise the empty-state branches.
    useMeshStore.setState({ meshes: [MESH], meshesById: new Map([[MESH.id, MESH]]), selectedMeshId: MESH.id });
    seedAgentNodes([NODE], NODE.id);
    useUIStore.setState({
      probeOpen: false,
      probeTab: 'files',
      probeWorkingSet: { tabs: [], mru: [] },
      activeDiffFile: null,
      viewMode: 'mesh',
    });
    vi.mocked(invoke).mockImplementation((cmd: string) => {
      if (cmd === 'get_provider_meters' || cmd === 'get_provider_accounts') return Promise.resolve([]);
      if (cmd === 'get_git_status') return Promise.resolve(changedFileList(FILES));
      if (cmd === 'list_directory') return Promise.resolve(TREE);
      if (cmd === 'diff_file_against_head') return Promise.resolve(DIFF);
      if (cmd === 'diff_node_against_base') return Promise.resolve(DIFF);
      if (cmd === 'node_changed_files') return Promise.resolve(changedFileList(FILES));
      if (cmd === 'get_git_branch_status') return Promise.resolve(null);
      return Promise.resolve({});
    });
  });

  it('renders nothing when closed — no rail, sidebar, or in-panel reopen control (issue #1375)', () => {
    const { container } = render(<ProbePanel />);
    expect(container.childElementCount).toBe(0);
    expect(screen.queryByRole('region', { name: 'Probe panel' })).toBeNull();
    expect(screen.queryByRole('navigation')).toBeNull();
  });

  it('opens on the requested destination via openProbeTab (palette / title-bar entries)', () => {
    render(<ProbePanel />);
    expect(screen.queryByRole('region', { name: 'Probe panel' })).toBeNull();

    act(() => {
      useUIStore.getState().openProbeTab('files');
    });
    expect(useUIStore.getState().probeOpen).toBe(true);
    expect(useUIStore.getState().probeTab).toBe('files');
    expect(screen.getByRole('region', { name: 'Probe panel' })).toBeTruthy();
  });

  it('switches destination when openProbeTab is called while open', () => {
    useUIStore.setState({ probeOpen: true, probeTab: 'files' });
    render(<ProbePanel />);

    act(() => {
      useUIStore.getState().openProbeTab('issues');
    });
    expect(useUIStore.getState().probeOpen).toBe(true);
    expect(useUIStore.getState().probeTab).toBe('issues');
  });

  it('collapses via the header close button', () => {
    useUIStore.setState({ probeOpen: true, probeTab: 'properties' });
    render(<ProbePanel />);

    fireEvent.click(screen.getByRole('button', { name: 'Close panel' }));
    expect(useUIStore.getState().probeOpen).toBe(false);
  });

  it('points the close chevron right, toward the edge the dock collapses into', () => {
    // Lucide `panel-right-close` (`m8 9 3 3-3 3`, tip at x=11 pointing
    // right); the previous `m10 9-3 3 3 3` was `panel-right-open`'s
    // left-pointing reopen chevron.
    useUIStore.setState({ probeOpen: true, probeTab: 'usage' });
    render(<ProbePanel />);

    const closeButton = screen.getByRole('button', { name: 'Close panel' });
    const chevron = closeButton.querySelector('path[d^="m8 9"]');
    expect(chevron?.getAttribute('d')).toBe('m8 9 3 3-3 3');
  });

  it('shows the active tab label in the header', () => {
    useUIStore.setState({ probeOpen: true, probeTab: 'sessions' });
    render(<ProbePanel />);

    const header = screen.getByRole('region', { name: 'Probe panel' });
    expect(header.textContent).toContain('Agent History');
  });

  it('shows the active lens and Mesh subject in the header', () => {
    // Scope stays visible; the disclosure provides selection behavior on demand.
    useUIStore.setState({ probeOpen: true, probeTab: 'files' });
    render(<ProbePanel />);

    const header = screen.getByRole('region', { name: 'Probe panel' });
    expect(screen.getByTestId('probe-context-subject').textContent).toContain('Mesh: demo');
    expect(screen.queryByTestId('probe-context-mode')).toBeNull();
    expect(screen.getByTestId('probe-context-subject').title).toContain('Following selection');
    expect(header.textContent).toContain('demo');
  });

  it('keeps Usage Host-lens instead of inheriting the selected Mesh name', () => {
    useUIStore.setState({ probeOpen: true, probeTab: 'usage' });
    render(<ProbePanel />);

    expect(screen.getByTestId('probe-context-subject').textContent).toBe('Host-wide');
    expect(screen.queryByTestId('probe-context-mode')).toBeNull();
    expect(screen.getByRole('region', { name: 'Probe panel' }).textContent).not.toContain('demo');
  });

  it('offers no pin control — the header subject always follows selection (issue #2073)', () => {
    // Probe Context Pins are removed: a destination can no longer be pinned to
    // a subject that disagrees with the sidebar selection, so the header has no
    // pin/unpin affordance at all.
    for (const tab of ['properties', 'files', 'review'] as const) {
      useUIStore.setState({ probeOpen: true, probeTab: tab });
      const { unmount } = render(<ProbePanel />);

      expect(screen.queryByTestId('probe-context-pin')).toBeNull();
      expect(screen.queryByRole('button', { name: 'Pin context' })).toBeNull();
      expect(screen.queryByRole('button', { name: 'Unpin context' })).toBeNull();
      expect(screen.getByTestId('probe-context-subject').title).toContain('Following selection');
      unmount();
    }
  });

  it('omits the mesh-name subheading when no project is active', () => {
    // Empty-state header: the title is still there, but with no mesh
    // there is no name to render so the subheading line is omitted
    // (not blank-padded) — keeps the no-project empty state tidy.
    useMeshStore.setState({ meshes: [], meshesById: new Map(), selectedMeshId: null });
    seedAgentNodes([]);
    useUIStore.setState({ probeOpen: true, probeTab: 'files' });
    render(<ProbePanel />);

    const header = screen.getByRole('region', { name: 'Probe panel' });
    expect(header.textContent).not.toContain('demo');
  });

  it('renders a friendly empty state when no project is active', () => {
    useMeshStore.setState({ meshes: [], meshesById: new Map(), selectedMeshId: null });
    seedAgentNodes([]);
    useUIStore.setState({ probeOpen: true, probeTab: 'files' });
    render(<ProbePanel />);

    expect(screen.getByText('No project selected')).toBeTruthy();
    expect(screen.getByTestId('probe-context-subject').textContent).toBe('Mesh');
    expect(screen.getByTestId('probe-context-empty').textContent).toContain('Mesh lens');
  });

  it('renders a node-specific empty state on the review tab when no node is focused', () => {
    // A mesh is selected but no agent node is focused: files/properties can
    // still anchor on the mesh root, but "Agent Changes" has nothing to review.
    seedAgentNodes([]);
    useUIStore.setState({ probeOpen: true, probeTab: 'review' });
    render(<ProbePanel />);

    expect(screen.getByText('No active agent node')).toBeTruthy();
    expect(screen.getByTestId('probe-context-subject').textContent).toContain('Agent');
    expect(screen.getByTestId('probe-context-subject').textContent).toContain('Mesh: demo');
    expect(screen.getByTestId('probe-context-empty').textContent).toContain('Agent lens');
  });

  it('renders the Project Files tab body (Changed Files + File Tree) when the ðŸ“ tab is active', async () => {
    // Issue #376 — the ðŸ“ tab no longer shows a "coming soon" placeholder,
    // it shows the same ChangedFilesSection + collapsible FileTree that
    // FileExplorerPanel used to render for a mesh context.
    useUIStore.setState({ probeOpen: true, probeTab: 'files' });
    render(<ProbePanel />);

    // This body loads asynchronously through the full Probe panel. Keep the
    // assertion unchanged while allowing the full-suite worker load more than
    // Testing Library's 1s default query window.
    expect(await screen.findByText('Changed Files', {}, { timeout: 10_000 })).toBeTruthy();
    expect(screen.getByText('File Tree')).toBeTruthy();
  });

  it('renders the Agent Changes tab body for the focused node when the ðŸ” tab is active', async () => {
    // Issue #376 — the ðŸ” tab loads the focused node's lightweight
    // base-relative file list. The file title is the canary that the
    // nodeChangedFiles call landed without loading a full diff.
    useUIStore.setState({ probeOpen: true, probeTab: 'review' });
    render(<ProbePanel />);

    await waitFor(() => {
      expect(screen.getByText('src/app.ts')).toBeTruthy();
    });
    await waitFor(() => {
      expect(invoke).toHaveBeenCalledWith('node_changed_files', { nodeId: NODE.id });
    });
    expect(invoke).not.toHaveBeenCalledWith('diff_node_against_base', { nodeId: NODE.id });
  });

  it('renders the Mesh Properties form when the properties tab is open', async () => {
    vi.mocked(invoke).mockImplementation((cmd: string) => {
      if (cmd === 'get_mesh_properties') {
        return Promise.resolve({
          name: 'demo', build_command: null, run_command: null, model: null, effort: null,
          base_ref: 'origin/main', use_worktree: true, worktree_mode: 'branched', default_provider: null,
          sandbox: false, pre_spawn_pool_size: 0, root_build_command: null, root_run_command: null,
          circuit_run_capacity: 2, worktree_directory: null, custom_commands: [],
        });
      }
      if (cmd === 'detect_mesh_project') return Promise.resolve({ preset_id: null, label: null, node_scripts: null });
      if (cmd === 'get_worktree_directory_config') return Promise.resolve({ mesh_directory: null, app_directory: null, effective_directory: '/repo/.worktrees', source: 'default' });
      if (cmd === 'get_app_preferences') return Promise.resolve({ worktree_directory: null });
      if (cmd === 'get_mesh_scratchpad') return Promise.resolve('');
      if (cmd === 'get_mesh_setup_review') return Promise.resolve(null);
      if (cmd === 'check_gh_auth') return Promise.resolve(false);
      if (cmd === 'get_default_branch') return Promise.resolve('main');
      if (cmd === 'list_providers') return Promise.resolve([]);
      if (cmd === 'list_directory') return Promise.resolve(TREE);
      if (cmd === 'get_git_status') return Promise.resolve(changedFileList(FILES));
      if (cmd === 'node_changed_files') return Promise.resolve(changedFileList(FILES));
      return Promise.resolve({});
    });
    useUIStore.setState({ probeOpen: true, probeTab: 'properties' });
    render(<ProbePanel />);
    expect(await screen.findByLabelText('Name')).toBeTruthy();
    expect(screen.queryByText("This tab's content is coming soon.")).toBeNull();
  });

  it('renders the Git Issues tab body (issue #378) when the ðŸ™ tab is open', async () => {
    // Issue #378 — the ðŸ™ tab hosts the new `<GitIssuesTab>` (ported
    // from `GitHubIssuesModal`), not the legacy placeholder. The
    // "Loading issues..." canary is enough to prove the tab mounted
    // before the mocked `get_repo_issues` resolves.
    vi.mocked(invoke).mockImplementation((cmd: string) => {
      if (cmd === 'get_repo_issues') return Promise.resolve(feed([]));
      if (cmd === 'list_providers') return Promise.resolve([]);
      return Promise.resolve({});
    });
    useUIStore.setState({ probeOpen: true, probeTab: 'issues' });
    render(<ProbePanel />);

    expect(screen.getByText('Loading issues...')).toBeTruthy();
    expect(await screen.findByText('No open issues')).toBeTruthy();
    expect(screen.queryByText('This tab\'s content is coming soon.')).toBeNull();
  });

  it('renders the Session History tab body (issue #378) when the ðŸ•’ tab is open', async () => {
    // Issue #378 — the ðŸ•’ tab hosts the new `<ArchivedNodesTab>`
    // (ported from `SessionBrowserModal`). The "Scanning sessions…"
    // canary is enough to prove the tab mounted before the mocked
    // `discover_agent_nodes` resolves.
    vi.mocked(invoke).mockImplementation((cmd: string) => {
      if (cmd === 'list_agent_history') return Promise.resolve([]);
      if (cmd === 'discover_agent_nodes') return Promise.resolve([]);
      if (cmd === 'list_providers') return Promise.resolve([]);
      return Promise.resolve({});
    });
    useUIStore.setState({ probeOpen: true, probeTab: 'sessions' });
    render(<ProbePanel />);

    expect(await screen.findByLabelText('Search agent history')).toBeTruthy();
    expect(screen.queryByText('This tab\'s content is coming soon.')).toBeNull();
  });

  it('promotes the subject label to a legible weight (issue #2075)', () => {
    // Disclosure replaced capture in #2073, so the header's subject line is
    // now the guarantee that a destination's subject does not drift unnoticed
    // while the user reads a diff or a file tree. The old treatment was a
    // inherited from the row container — legible on its own, but the quietest
    // thing in the header.
    useUIStore.setState({ probeOpen: true, probeTab: 'files' });
    render(<ProbePanel />);

    const subjectRow = screen.getByTestId('probe-context-subject');
    const subjectName = screen.getByTestId('probe-context-subject-name');

    expect(subjectName.textContent).toBe('Mesh: demo');
    // The `text-label` role (#2739) — a functional label is drawn at the
    // 13px interface size, never treated as microcopy.
    expect(subjectName.className).toContain('text-label');
    expect(subjectName.className).toContain('font-medium');
    expect(subjectName.className).toContain('text-text-primary');
    // The row must no longer carry the muted/secondary run the old treatment
    // inherited — that inheritance is the specific regression this pins.
    expect(subjectRow.className).not.toContain('text-text-secondary');
    expect(subjectRow.className).not.toContain('text-text-muted');
  });

  it('keeps the destination name heavier than the promoted subject (issue #2075)', () => {
    // The subject grew to a `text-label font-medium` line. Without a heavier
    // title the two header lines would render identically and the header
    // would stop saying which one is the destination.
    useUIStore.setState({ probeOpen: true, probeTab: 'files' });
    render(<ProbePanel />);

    const title = screen.getByTestId('probe-context-title');
    expect(title.textContent).toBe('Project Files');
    expect(title.className).toContain('text-label');
    expect(title.className).toContain('font-semibold');

    const subjectName = screen.getByTestId('probe-context-subject-name');
    expect(subjectName.className).not.toContain('font-semibold');
  });

  it('keeps the mixed-ownership detail legible but subordinate (issue #2075)', () => {
    // Project Files is the one Mesh-owned destination that follows a focused
    // Agent Node's Node Working Directory, so this detail is the half of the
    // disclosure that says WHICH tree is on screen. One step below the subject
    // it qualifies, and off muted (the #732 load-bearing-label contract).
    useUIStore.setState({ probeOpen: true, probeTab: 'files' });
    render(<ProbePanel />);

    const detail = screen.getByTestId('probe-context-subject-detail');
    expect(detail.textContent).toBe('· Working tree: agent-1');
    // The `text-meta` role (#2739): supporting metadata, one step below the
    // label it qualifies.
    expect(detail.className).toContain('text-meta');
    expect(detail.className).toContain('text-text-secondary');
    expect(detail.className).not.toContain('text-text-muted');
  });

  it('reports the repository root when no Agent Node in the Mesh is focused (issue #2075)', () => {
    seedAgentNodes([], null);
    useUIStore.setState({ probeOpen: true, probeTab: 'files' });
    render(<ProbePanel />);

    expect(screen.getByTestId('probe-context-subject-name').textContent).toBe('Mesh: demo');
    expect(screen.getByTestId('probe-context-subject-detail').textContent).toBe('· Repository root');
  });

  it('shows only destination and scope lines for every destination kind', () => {
    const cases = [
      // Mesh lens: names the Mesh, and only Project Files carries a detail.
      { tab: 'files', subject: 'Mesh: demo', detail: '· Working tree: agent-1', mode: 'Following selection' },
      { tab: 'properties', subject: 'Mesh: demo', detail: null, mode: 'Following selection' },
      // Agent lens: names the focused node, with its parent Mesh as detail.
      { tab: 'review', subject: 'Agent: agent-1', detail: '· Mesh: demo', mode: 'Following selection' },
      // Host lens: no selection, no Mesh name leaking in.
      { tab: 'usage', subject: 'Host-wide', detail: null, mode: 'Host-wide' },
    ] as const;

    for (const { tab, subject, detail, mode } of cases) {
      useUIStore.setState({ probeOpen: true, probeTab: tab });
      const { unmount } = render(<ProbePanel />);

      expect(screen.getByTestId('probe-context-subject-name').textContent).toBe(subject);
      const scope = screen.getByTestId('probe-context-subject');
      expect(scope.title).toContain(mode);
      expect(screen.queryByTestId('probe-context-mode')).toBeNull();
      const header = screen.getByTestId('probe-context-title').parentElement;
      expect(header?.children.length).toBe(2);
      expect(header?.lastElementChild?.contains(scope)).toBe(true);
      const detailEl = screen.queryByTestId('probe-context-subject-detail');
      if (detail === null) {
        expect(detailEl).toBeNull();
      } else {
        expect(detailEl?.textContent).toBe(detail);
      }
      unmount();
    }
  });

  it('long-forms the whole disclosure in the tooltip, so a truncated label cannot hide it (issue #2075)', () => {
    // The header is legible down to the dock's 240px floor, where the subject
    // row truncates. Per probe-ui-checklist.md §2 a truncating label must carry
    // a tooltip that spells the long form — including the mixed-ownership
    // detail, which is the part a truncated tail would eat first.
    useUIStore.setState({ probeOpen: true, probeTab: 'files' });
    const { unmount } = render(<ProbePanel />);
    expect(screen.getByTestId('probe-context-subject').getAttribute('title'))
      .toBe('Mesh: demo · Working tree: agent-1 · Following selection');
    unmount();

    useUIStore.setState({ probeOpen: true, probeTab: 'usage' });
    render(<ProbePanel />);
    expect(screen.getByTestId('probe-context-subject').getAttribute('title')).toBe('Host-wide');
  });

  it('exposes complete scope and mode through a keyboard-focusable native disclosure', () => {
    useUIStore.setState({ probeOpen: true, probeTab: 'files' });
    render(<ProbePanel />);

    const summary = screen.getByTestId('probe-context-subject');
    expect(summary.tagName).toBe('SUMMARY');
    expect(summary.getAttribute('aria-label')).toBe('Mesh: demo · Working tree: agent-1 · Following selection');
    fireEvent.click(summary);
    expect(summary.parentElement?.hasAttribute('open')).toBe(true);
    expect(screen.getByTestId('probe-context-details').textContent).toBe(summary.getAttribute('aria-label'));

    fireEvent.keyDown(summary, { key: 'Escape' });
    expect(summary.parentElement?.hasAttribute('open')).toBe(false);
    expect(document.activeElement).toBe(summary);
    expect(useUIStore.getState().probeOpen).toBe(true);
  });

  it.each(['mouse', 'touch'])('dismisses scope details on an outside %s pointer-down', async (pointerType) => {
    useUIStore.setState({ probeOpen: true, probeTab: 'files' });
    render(<ProbePanel />);
    await screen.findByText('File Tree');
    const summary = screen.getByTestId('probe-context-subject');
    fireEvent.click(summary);
    fireEvent.pointerDown(screen.getByTestId('probe-context-details'), { pointerType });
    expect(summary.parentElement?.hasAttribute('open')).toBe(true);

    fireEvent.pointerDown(screen.getByTestId('probe-context-title'), { pointerType });
    expect(summary.parentElement?.hasAttribute('open')).toBe(false);
    expect(useUIStore.getState().probeOpen).toBe(true);
  });

  it.each(['outside control', 'page body'])('dismisses scope details when focus moves to %s without stealing focus back', async (target) => {
    useUIStore.setState({ probeOpen: true, probeTab: 'files' });
    render(<ProbePanel />);
    await screen.findByText('File Tree');
    const summary = screen.getByTestId('probe-context-subject');
    summary.focus();
    fireEvent.click(summary);
    const closeButton = screen.getByRole('button', { name: 'Close panel' });

    act(() => target === 'outside control' ? closeButton.focus() : summary.blur());

    expect(summary.parentElement?.hasAttribute('open')).toBe(false);
    expect(document.activeElement).toBe(target === 'outside control' ? closeButton : document.body);
    expect(useUIStore.getState().probeOpen).toBe(true);
  });

  it('closes stale scope details and preserves summary focus when the working tree changes', async () => {
    useUIStore.setState({ probeOpen: true, probeTab: 'files' });
    render(<ProbePanel />);
    await screen.findByText('File Tree');
    const originalSummary = screen.getByTestId('probe-context-subject');
    originalSummary.focus();
    fireEvent.click(originalSummary);
    expect(originalSummary.parentElement?.hasAttribute('open')).toBe(true);

    act(() => seedAgentNodes([{ ...NODE, id: 8, name: 'agent-2' }], 8));

    const summary = screen.getByTestId('probe-context-subject');
    expect(summary).toBe(originalSummary);
    expect(document.activeElement).toBe(summary);
    expect(summary.parentElement?.hasAttribute('open')).toBe(false);
    expect(summary.getAttribute('aria-label')).toBe('Mesh: demo · Working tree: agent-2 · Following selection');
    expect(screen.getByTestId('probe-context-subject-detail').textContent).toContain('agent-2');
  });

  it('reaches the unavailable-subject empty state through ordinary selection loss (issue #2075)', () => {
    // #2073 deleted the pins, so there is no stale pin to unpin: losing the
    // subject through ordinary selection loss is what lands here, and the
    // empty state names the lens plus its recovery action.
    useUIStore.setState({ probeOpen: true, probeTab: 'review' });
    render(<ProbePanel />);
    expect(screen.queryByTestId('probe-context-empty')).toBeNull();

    act(() => {
      seedAgentNodes([], null); // focus lost while the panel stays open
    });

    const empty = screen.getByTestId('probe-context-empty');
    expect(empty.textContent).toContain('No active agent node');
    expect(empty.textContent).toContain('Agent lens');
    expect(empty.textContent).toContain('focus an agent terminal');
    expect(screen.getByTestId('probe-context-subject-name').textContent).toBe('Agent');
  });
});

describe('useUIStore.openProbeTab (issue #375, the next 5 tabs rely on this)', () => {
  beforeEach(() => {
    useUIStore.setState({
      probeOpen: false,
      probeTab: 'files',
      probeWorkingSet: { tabs: [], mru: [] },
      activeDiffFile: null,
    });
  });

  it('is idempotent: second call with the same tab does not toggle', () => {
    // `openProbeTab` is pure "make visible" so call sites stay one-liners;
    // a toggle semantic here would silently no-op repeated triggers (e.g.
    // right-clicking a different mesh).
    useUIStore.getState().openProbeTab('properties');
    expect(useUIStore.getState().probeOpen).toBe(true);
    expect(useUIStore.getState().probeTab).toBe('properties');

    useUIStore.getState().openProbeTab('properties');
    expect(useUIStore.getState().probeOpen).toBe(true);
    expect(useUIStore.getState().probeTab).toBe('properties');
  });

  it('switches tab on a different argument while staying open', () => {
    useUIStore.getState().openProbeTab('properties');
    useUIStore.getState().openProbeTab('issues');
    expect(useUIStore.getState().probeOpen).toBe(true);
    expect(useUIStore.getState().probeTab).toBe('issues');
  });

  it('does not touch activeDiffFile when switching tabs (#379)', () => {
    // The Center Workspace Diff Overlay floats over the terminal grid and is
    // independent of the active tab, so opening a probe tab (even right-
    // clicking Properties) leaves the open diff alone — it closes only via
    // Esc / "Back to Terminals" or the overlay's own auto-close.
    const ctx = {
      filePath: 'src/foo.ts',
      rootPath: '/repo',
      nodeId: 7,
      meshId: 1,
      source: 'base' as const,
    };
    useUIStore.setState({ probeTab: 'review', activeDiffFile: ctx });
    useUIStore.getState().openProbeTab('properties');
    expect(useUIStore.getState().probeTab).toBe('properties');
    expect(useUIStore.getState().probeOpen).toBe(true);
    expect(useUIStore.getState().activeDiffFile).toEqual(ctx);
  });
});
