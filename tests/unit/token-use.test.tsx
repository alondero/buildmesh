import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { render, screen, waitFor, within } from '@testing-library/react';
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
