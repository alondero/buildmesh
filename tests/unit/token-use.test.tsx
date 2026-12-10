import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { invoke } from '@tauri-apps/api/core';
import { buildDefaultFixtures } from '../../scripts/ui-mock/default-fixtures';
import {
  contextLabel,
  formatTokenCount,
  nodeDisplayName,
  subagentLabel,
  unavailableReason,
} from '../../src/lib/tokenUse';
import { TokenUseTab } from '../../src/components/Probe/TokenUseTab';
import { NodeTokenUseSummary } from '../../src/components/AgentNodeView/NodeTokenUseSummary';
import { useMeshStore } from '../../src/stores/meshStore';
import { useUIStore } from '../../src/stores/uiStore';
import type {
  MeshTokenUseReport,
  NodeTokenUse,
  NodeTokenUseReport,
} from '../../src/types/generated/ObservedTokenUse';

function meshFixture(): MeshTokenUseReport {
  return structuredClone(buildDefaultFixtures().get_mesh_token_use);
}

function nodeFixture(): NodeTokenUseReport {
  return structuredClone(buildDefaultFixtures().get_node_token_use);
}

function unsupportedNode(): NodeTokenUse {
  const zero = { requests: 0, input_tokens: 0, output_tokens: 0, cache_read_tokens: 0, cache_write_tokens: 0, reasoning_tokens: 0, total_tokens: 0 };
  return {
    kind: 'observed_token_use', node_id: 9, mesh_id: 1, node_name: 'cursor-agent', removed: false, harness: 'cursor',
    availability: 'unsupported', totals: zero, subagent: zero, context: null, model: null,
    sessions: 1, last_observed_at: null,
  };
}

describe('token use presentation rules', () => {
  it('formats counts compactly', () => {
    expect(formatTokenCount(950)).toBe('950');
    expect(formatTokenCount(12_340)).toBe('12.3k');
    expect(formatTokenCount(4_000_000)).toBe('4M');
    expect(formatTokenCount(4_310_000)).toBe('4.3M');
    expect(formatTokenCount(123_400_000)).toBe('123M');
    expect(formatTokenCount(1_200_000_000)).toBe('1.2B');
  });

  it('names why a node has no figures instead of reporting zero', () => {
    expect(unavailableReason('observed')).toBeNull();
    expect(unavailableReason('unsupported')).toMatch(/does not record token use/);
    expect(unavailableReason('no_session')).toMatch(/No session/);
    expect(unavailableReason('transcript_missing')).toMatch(/Transcript not found/);
    expect(unavailableReason('transcript_unreadable')).toMatch(/could not be read/);
  });

  it('marks a removed node by its last name', () => {
    expect(nodeDisplayName({ node_id: 4, node_name: 'gone', removed: true })).toBe('gone (removed)');
    expect(nodeDisplayName({ node_id: 4, node_name: null, removed: true })).toBe('Removed node #4');
    expect(nodeDisplayName({ node_id: 4, node_name: 'live', removed: false })).toBe('live');
  });

  it('shows a context window only when the transcript recorded one', () => {
    expect(contextLabel({ used_tokens: 61_200, window_tokens: 272_000, observed_at: null })).toBe('61.2k / 272k (23%)');
    expect(contextLabel({ used_tokens: 84_300, window_tokens: null, observed_at: null })).toBe('84.3k in context');
  });

  it('reports the subagent share only when subagents spent something', () => {
    const [claude, codex] = meshFixture().nodes;
    expect(subagentLabel(claude)).toMatch(/by subagents \(15%\)$/);
    expect(subagentLabel(codex)).toBeNull();
  });
});

describe('TokenUseTab', () => {
  beforeEach(() => {
    vi.mocked(invoke).mockReset();
    const fixtures = buildDefaultFixtures();
    useMeshStore.setState({
      meshes: fixtures.list_meshes,
      meshesById: new Map(fixtures.list_meshes.map(mesh => [mesh.id, mesh])),
      selectedMeshId: 1,
    });
    useUIStore.setState({ probeTab: 'tokens' });
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  function mockBackend(report = meshFixture()) {
    const reads: Array<Record<string, unknown> | undefined> = [];
    vi.mocked(invoke).mockImplementation((cmd: string, args?: Record<string, unknown>) => {
      if (cmd === 'get_mesh_token_use') {
        reads.push(args);
        return Promise.resolve(report);
      }
      return Promise.resolve(null);
    });
    return reads;
  }

  it('reads the selected Mesh and lists each agent with its own figures', async () => {
    const report = meshFixture();
    report.nodes.push(unsupportedNode());
    const reads = mockBackend(report);
    render(<TokenUseTab />);

    const summary = await screen.findByTestId('token-use-mesh');
    expect(reads[0]).toEqual({ meshId: 1, periodDays: 7 });
    expect(summary.textContent).toContain(`${formatTokenCount(report.totals.total_tokens)} tokens`);
    expect(summary.textContent).toContain('not account quota or spend');

    const claude = document.querySelector('[data-token-use-node="1"]') as HTMLElement;
    expect(claude.dataset.availability).toBe('observed');
    expect(within(claude).getByText('fix-terminal-blank')).toBeTruthy();
    expect(claude.textContent).toContain('Claude Code');
    expect(claude.textContent).toContain('2 sessions');
    expect(claude.textContent).toContain('84.3k in context');

    const unsupported = document.querySelector('[data-token-use-node="9"]') as HTMLElement;
    expect(unsupported.dataset.availability).toBe('unsupported');
    expect(unsupported.textContent).toMatch(/does not record token use/);
    expect(unsupported.textContent).not.toMatch(/\b0\b/);
    expect(screen.getByTestId('token-use-unavailable-count').textContent).toMatch(/^1 agent has no token figures/);
  });

  it('reads the chosen period', async () => {
    const reads = mockBackend();
    render(<TokenUseTab />);
    await screen.findByTestId('token-use-mesh');
    await userEvent.click(screen.getByRole('radio', { name: '30 days' }));
    await waitFor(() => expect(reads.at(-1)).toEqual({ meshId: 1, periodDays: 30 }));
  });

  it('shows the read failure instead of figures', async () => {
    vi.mocked(invoke).mockImplementation((cmd: string) =>
      cmd === 'get_mesh_token_use' ? Promise.reject(new Error('database is locked')) : Promise.resolve(null));
    render(<TokenUseTab />);
    expect(await screen.findByText('Failed to read token use')).toBeTruthy();
  });
  it('lists each Circuit run with the tokens its agents used while it ran', async () => {
    const report = meshFixture();
    report.circuit_runs[0] = { ...report.circuit_runs[0], circuit_name: 'x'.repeat(160) };
    mockBackend(report);
    render(<TokenUseTab />);
    const runs = await screen.findByTestId('token-use-runs');
    const rows = runs.querySelectorAll('[data-token-use-run]');
    expect(rows).toHaveLength(2);
    expect(rows[1].textContent).toContain('Fix triaged issues · run #38');
    expect(rows[1].textContent).toContain('Completed · 41 requests · 1 agent');
    expect(rows[0].textContent).toContain('Running');
    expect(runs.textContent).not.toContain('running ·');
    const title = within(rows[0] as HTMLElement).getByText(/^x+ · run #41$/);
    expect(title.className).toMatch(/\bbreak-words\b/);
    expect(title.className).not.toMatch(/\btruncate\b/);
  });

  it('leaves the run list out when no run counted a request', async () => {
    const report = meshFixture();
    report.circuit_runs = [];
    mockBackend(report);
    render(<TokenUseTab />);
    await screen.findByTestId('token-use-mesh');
    expect(screen.queryByTestId('token-use-runs')).toBeNull();
  });

  it('keeps the figures on screen while the window is hidden and shown again', async () => {
    mockBackend();
    let visibility: DocumentVisibilityState = 'visible';
    vi.spyOn(document, 'visibilityState', 'get').mockImplementation(() => visibility);
    render(<TokenUseTab />);
    await screen.findByTestId('token-use-mesh');

    let resolveRead: (report: MeshTokenUseReport) => void = () => {};
    vi.mocked(invoke).mockImplementation((cmd: string) => (cmd === 'get_mesh_token_use'
      ? new Promise(resolve => { resolveRead = resolve; })
      : Promise.resolve(null)));
    for (const next of ['hidden', 'visible'] as const) {
      visibility = next;
      act(() => { document.dispatchEvent(new Event('visibilitychange')); });
      expect(screen.getByTestId('token-use-mesh')).toBeTruthy();
      expect(screen.queryByText('Reading transcripts…')).toBeNull();
    }
    await act(async () => { resolveRead(meshFixture()); });
    expect(screen.getByTestId('token-use-mesh')).toBeTruthy();
  });

  it('shows an empty state, and reads nothing, when no Mesh is selected', async () => {
    const reads = mockBackend();
    useMeshStore.setState({ selectedMeshId: null });
    render(<TokenUseTab />);
    expect(await screen.findByText('No mesh selected')).toBeTruthy();
    expect(reads).toHaveLength(0);
    expect(document.querySelector('[role="status"][aria-busy="true"]')).toBeNull();
  });

  it('keeps one scroller and wraps long names, reasons and errors at narrow width', async () => {
    const longName = `feature/${'very-long-branch-segment-'.repeat(8)}end`;
    const report = meshFixture();
    report.nodes[0] = { ...report.nodes[0], node_name: longName, model: 'claude-'.repeat(20) };
    report.nodes.push({ ...unsupportedNode(), node_id: 10, availability: 'transcript_unreadable', harness: 'anthropic' });
    mockBackend(report);
    render(<div style={{ width: 240 }}><TokenUseTab /></div>);
    await screen.findByTestId('token-use-mesh');

    const root = screen.getByTestId('token-use');
    expect(root.className).not.toMatch(/overflow-/);
    const scrollers = [...root.querySelectorAll<HTMLElement>('*')]
      .filter(element => /\boverflow-(y-)?(auto|scroll)\b/.test(element.className));
    expect(scrollers).toHaveLength(1);
    expect(scrollers[0].className).toMatch(/\boverflow-y-auto\b/);
    expect(scrollers[0].className).toMatch(/\boverflow-x-hidden\b/);

    const name = within(root).getByText(longName);
    expect(name.className).toMatch(/\bbreak-(words|all)\b/);
    expect(name.className).not.toMatch(/\btruncate\b/);
    const unreadable = root.querySelector('[data-token-use-node="10"]') as HTMLElement;
    const reason = within(unreadable).getByText(/could not be read/);
    expect(reason.className).toMatch(/\bbreak-words\b/);
    expect(root.textContent).not.toContain('transcript_unreadable');
    expect(root.textContent).not.toContain('observed_token_use');
  });

  it('wraps a long read error instead of clipping it', async () => {
    const longError = `transcript read failed at ${'C:/Users/dev/.claude/projects/'.repeat(6)}session.jsonl`;
    vi.mocked(invoke).mockImplementation((cmd: string) =>
      cmd === 'get_mesh_token_use' ? Promise.reject(new Error(longError)) : Promise.resolve(null));
    render(<div style={{ width: 240 }}><TokenUseTab /></div>);
    const detail = await screen.findByText(longError);
    expect(detail.className).toMatch(/overflow-wrap:anywhere|\bbreak-(words|all)\b/);
    expect(detail.className).not.toMatch(/\btruncate\b/);
  });
});

describe('NodeTokenUseSummary', () => {
  beforeEach(() => {
    vi.mocked(invoke).mockReset();
  });

  it('reads the node over seven days and opens the Mesh view on request', async () => {
    const reads: Array<Record<string, unknown> | undefined> = [];
    vi.mocked(invoke).mockImplementation((cmd: string, args?: Record<string, unknown>) => {
      if (cmd === 'get_node_token_use') {
        reads.push(args);
        return Promise.resolve(nodeFixture());
      }
      return Promise.resolve(null);
    });
    const onOpenMesh = vi.fn();
    render(<NodeTokenUseSummary nodeId={1} onOpenMesh={onOpenMesh} />);
    const section = await screen.findByTestId('node-token-use');
    await waitFor(() => expect(section.querySelector('[data-availability="observed"]')).toBeTruthy());
    expect(reads).toEqual([{ nodeId: 1, periodDays: 7 }]);
    expect(section.textContent).toContain('4.6M tokens');
    expect(section.textContent).toContain('342 requests');
    expect(section.textContent).toContain('not account quota or spend');
    await userEvent.click(within(section).getByRole('button', { name: 'Mesh' }));
    expect(onOpenMesh).toHaveBeenCalledOnce();
  });

  it('says when the harness records no counters', async () => {
    vi.mocked(invoke).mockImplementation((cmd: string) =>
      cmd === 'get_node_token_use'
        ? Promise.resolve({ period_days: 7, since: 0, node: unsupportedNode() } satisfies NodeTokenUseReport)
        : Promise.resolve(null));
    render(<NodeTokenUseSummary nodeId={9} onOpenMesh={() => {}} />);
    const reason = await screen.findByText(/does not record token use/);
    expect(reason.getAttribute('data-availability')).toBe('unsupported');
  });

});
