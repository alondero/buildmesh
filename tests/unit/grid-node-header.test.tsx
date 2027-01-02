// Header identity, selected-session actions, recovery, and PR interactions.
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { useAgentNodeStore } from '../../src/stores/agentNodeStore';
import { useMeshStore } from '../../src/stores/meshStore';
import { useUIStore } from '../../src/stores/uiStore';

// Irrelevant to chip styling — stub it.
const { providerListMock } = vi.hoisted(() => ({ providerListMock: vi.fn(() => []) }));
vi.mock('../../src/hooks/useProviderList', () => ({
  useProviderReadiness: () => ({ status: 'loaded', error: null }),
  retryProviderList: () => undefined,
  useProviderList: providerListMock,
  __resetSharedProviderListForTests: () => {},
}));
vi.mock('../../src/components/BuildRun/BuildRunDropdown', () => ({
  BuildRunDropdown: () => null,
}));

// Each test sets what the chip will see by calling summaryMock.mockReturnValue(...).
const summaryMock = vi.fn();
// Issue #2328 — the widened result carries error/stale/unavailable so the
// details line can say 'unavailable' instead of rendering nothing. Driven
// separately so the many existing tests that only care about the counts stay
// untouched; the default is the observed-and-current state.
const summaryStateMock = vi.fn((): { error: Error | null; unavailable: boolean; stale: boolean } => ({
  error: null,
  unavailable: false,
  stale: false,
}));
vi.mock('../../src/hooks/useGitSummary', () => ({
  useGitSummary: () => ({ summary: summaryMock(), loading: false, ...summaryStateMock(), refresh: vi.fn() }),
}));

// Each test sets what the PR chip will see by calling prMock.mockReturnValue(...)
// (or .mockReturnValue(null) to hide the chip). Mirrors the summaryMock pattern.
const prMock = vi.fn();
const invalidateOpenPrForNodeMock = vi.fn();
vi.mock('../../src/hooks/useOpenPr', () => ({
  useOpenPr: () => ({ pr: prMock(), loading: false, refresh: vi.fn() }),
  invalidateOpenPrForNode: (...args: unknown[]) => invalidateOpenPrForNodeMock(...args),
}));

const telemetryMock = vi.fn(() => null);
vi.mock('../../src/hooks/useMuseSessionTelemetry', () => ({
  useMuseSessionTelemetry: (...args: unknown[]) => telemetryMock(...args),
}));

// Stub the opener plugin so the chip's onClick doesn't try to launch a real browser.
// `vi.hoisted` is required because `vi.mock` factories are hoisted to the top of
// the file, before any `const` declarations at module scope.
const { openUrlMock } = vi.hoisted(() => ({
  openUrlMock: vi.fn().mockResolvedValue(undefined),
}));
vi.mock('@tauri-apps/plugin-opener', () => ({
  openUrl: openUrlMock,
}));

// Stub the openInFileManager IPC wrapper. Spread the real module via
// `importOriginal` so any other named export added to lib/tauri in the
// future (none used by GridNodeHeader today) keeps working — we only
// pin this one call. The IPC failure modes the command returns (path
// missing / not a directory) are exercised in src-tauri's own tests;
// here we just assert wiring: the click resolves the path through
// `getNodeGitPath` and hands it to the IPC layer.
const { openInFileManagerMock, toggleNodePinnedMock, mergePrMock } = vi.hoisted(() => ({
  openInFileManagerMock: vi.fn().mockResolvedValue(undefined),
  toggleNodePinnedMock: vi.fn(),
  mergePrMock: vi.fn().mockResolvedValue('Merged'),
}));
vi.mock('../../src/lib/tauri', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/lib/tauri')>();
  return {
    ...actual,
    openInFileManager: openInFileManagerMock,
    mergePr: mergePrMock,
  };
});
vi.mock('../../src/lib/tauri/agentNode', async (importOriginal) => ({
  ...await importOriginal<typeof import('../../src/lib/tauri/agentNode')>(),
  toggleNodePinned: toggleNodePinnedMock,
}));

import { GridNodeHeader } from '../../src/components/AgentNodeView/GridNodeHeader';
import { stubMeasuredWidth } from './helpers/measuredGeometry';
import { resolveCircuitOutcome } from '../../src/lib/circuitNodePresentation';
import { seedAgentNodes } from './helpers/seedAgentNodes';
import { bareLaunchSnapshot, namedLaunchConfiguration } from './helpers/launchConfiguration';
import type { AgentNode } from '../../src/types/generated/AgentNode';
import type { Mesh } from '../../src/types/generated/Mesh';

const NODE: AgentNode = {
  id: 1,
  mesh_id: 1,
  name: 'agent-1',
  path: '/repo',
  branch: 'main',
  env: 'wsl',
  provider: 'anthropic',
  status: 'running',
  use_worktree: false,
  position: 0,
  created_at: new Date(0).toISOString(),
  scratchpad: '',
  sandbox: false,
  is_pinned: false,
};

const MESH: Mesh = {
  id: 1,
  name: 'demo',
  path: '/repo',
  layout: 'single',
  position: 0,
  created_at: new Date(0).toISOString(),
};


beforeEach(() => {
  stubMeasuredWidth((element) => (element.dataset.testid === 'grid-node-header' ? 900 : 0));
});

describe('GridNodeHeader contextual information and actions', () => {
  beforeEach(() => {
    seedAgentNodes([NODE], NODE.id);
    useAgentNodeStore.setState({ circuitOwnerships: {} });
    useMeshStore.setState({ meshesById: new Map([[MESH.id, MESH]]), selectedMeshId: MESH.id });
    useUIStore.setState({ viewMode: 'mesh', probeOpen: false, probeTab: 'files', pendingCircuitRunFocus: null });
    summaryMock.mockReturnValue({ total: 6, added: 3, modified: 2, deleted: 1 });
    providerListMock.mockReturnValue([]);
    prMock.mockReturnValue(null);
    telemetryMock.mockReturnValue(null);
    openInFileManagerMock.mockClear();
  });

  it('surfaces an unproven signal in the status-dot tooltip, not as a badge', () => {
    // The dot's tooltip is the only place `unverified` can surface now that it
    // earns no badge (DESIGN.md principle 6)  a regression here silently
    // removes the information entirely.
    seedAgentNodes([{ ...NODE, signal_health: 'unverified' }], NODE.id);
    render(<GridNodeHeader nodeId={NODE.id} onBuildRun={() => {}} />);
    const dot = screen.getByRole('img', { name: 'Running' });
    expect(dot.getAttribute('title')).toContain('not confirmed yet');
    expect(screen.queryByRole('img', { name: /Status unavailable/ })).toBeNull();
  });

  it('keeps a broken signal badged and its own fault in the tooltip', () => {
    seedAgentNodes([{ ...NODE, signal_health: 'unavailable' }], NODE.id);
    render(<GridNodeHeader nodeId={NODE.id} onBuildRun={() => {}} />);
    expect(screen.getByRole('img', { name: 'Status unavailable' })).toBeTruthy();
    expect(screen.getByRole('img', { name: 'Running' }).getAttribute('title')).toContain('Live status is not reaching Buildmesh');
  });

  it('does not badge unavailable live status when the harness has no observer', () => {
    providerListMock.mockReturnValue([{
      id: 'anthropic',
      harness_id: 'anthropic',
      capabilities: { requires_attention_hook: false, supports_passive_turn_watcher: false, is_plain_terminal: false },
    }]);
    seedAgentNodes([{ ...NODE, signal_health: 'unavailable' }], NODE.id);
    render(<GridNodeHeader nodeId={NODE.id} onBuildRun={() => {}} />);
    expect(screen.queryByRole('img', { name: 'Status unavailable' })).toBeNull();
    expect(screen.getByRole('img', { name: 'Running' }).getAttribute('title')).toContain('Live status is limited for this harness');
    expect(document.querySelector('svg title')?.textContent?.trim()).toBe('anthropic: limited live status');
  });

  it('includes the frozen launch configuration in the provider icon tooltip', () => {
    seedAgentNodes([{ ...NODE, provider: 'opencode', launch_configuration: namedLaunchConfiguration() }], NODE.id);
    render(<GridNodeHeader nodeId={NODE.id} onBuildRun={() => {}} />);
    expect(screen.getByTitle('opencode | [GO] Iceman Contributor Free')).toBeTruthy();
  });

  it('keeps an automatic bare-launch snapshot provider-only in the provider icon tooltip', () => {
    seedAgentNodes([{ ...NODE, provider: 'opencode', launch_configuration: bareLaunchSnapshot() }], NODE.id);
    render(<GridNodeHeader nodeId={NODE.id} onBuildRun={() => {}} />);
    expect(screen.getByTitle('opencode')).toBeTruthy();
    expect(screen.queryByTitle('opencode | OpenCode')).toBeNull();
  });

  it('keeps the limited live status suffix after the launch configuration', () => {
    providerListMock.mockReturnValue([{
      id: 'opencode',
      harness_id: 'opencode',
      capabilities: { requires_attention_hook: false, supports_passive_turn_watcher: false, is_plain_terminal: false },
    }]);
    seedAgentNodes([{ ...NODE, provider: 'opencode', launch_configuration: namedLaunchConfiguration() }], NODE.id);
    render(<GridNodeHeader nodeId={NODE.id} onBuildRun={() => {}} />);
    expect(screen.getByTitle('opencode | [GO] Iceman Contributor Free: limited live status')).toBeTruthy();
  });

  it('keeps metadata available on demand without repeating it in the title', () => {
    render(<GridNodeHeader nodeId={NODE.id} onBuildRun={() => {}} />);
    const header = screen.getByTestId('grid-node-header');
    expect(header.textContent).not.toContain('Repository root');
    fireEvent.click(screen.getByRole('button', { name: 'Agent node actions' }));
    const menu = screen.getByRole('menu', { name: 'Agent node actions' });
    expect(menu).toBeTruthy();
    const details = screen.getByTestId('grid-node-details');
    expect(details.textContent).toContain('demo');
    expect(details.textContent).toContain('Repository root');
    expect(details.textContent).toContain('6 changed files');
    fireEvent.click(screen.getByRole('menuitem', { name: 'Agent node details' }));
    expect(useUIStore.getState().probeTab).toBe('properties');
    expect(useUIStore.getState().probeOpen).toBe(true);
  });

  it('keeps the task title stable while actions and details target the selected reviewer', async () => {
    const reviewer = { ...NODE, id: 2, name: 'Security reviewer', path: '/review-worktree' };
    seedAgentNodes([NODE, reviewer], NODE.id);
    const deleteAgentNode = vi.fn().mockResolvedValue(undefined);
    useAgentNodeStore.setState({ deleteAgentNode });
    render(<GridNodeHeader nodeId={2} titleNodeId={1} onBuildRun={() => {}} />);
    expect(screen.getByTestId('grid-node-header').textContent).toContain('agent-1');
    expect(screen.getByTestId('grid-node-header').textContent).not.toContain('Security reviewer');
    fireEvent.click(screen.getByRole('button', { name: 'Close agent node' }));
    await waitFor(() => expect(deleteAgentNode).toHaveBeenCalledWith(2));
    fireEvent.click(screen.getByRole('button', { name: 'Agent node actions' }));
    fireEvent.click(screen.getByRole('menuitem', { name: 'Open in file explorer' }));
    expect(openInFileManagerMock).toHaveBeenCalledWith('/review-worktree');
    fireEvent.click(screen.getByRole('button', { name: 'Agent node actions' }));
    fireEvent.click(screen.getByRole('menuitem', { name: 'View changes' }));
    expect(useAgentNodeStore.getState().activeNodeId).toBe(2);
    expect(useUIStore.getState().probeTab).toBe('review');
  });

  it('pins the selected session through the existing store action', async () => {
    toggleNodePinnedMock.mockResolvedValue({ ...NODE, is_pinned: true });
    render(<GridNodeHeader nodeId={NODE.id} onBuildRun={() => {}} />);
    fireEvent.click(screen.getByRole('button', { name: 'Agent node actions' }));
    fireEvent.click(screen.getByRole('menuitem', { name: 'Pin node' }));
    await waitFor(() => expect(toggleNodePinnedMock).toHaveBeenCalledWith(NODE.id));
    expect(useAgentNodeStore.getState().nodesById[NODE.id].is_pinned).toBe(true);
  });

  it('exposes circuit ownership in session details', () => {
    useAgentNodeStore.setState({ circuitOwnerships: { 1: { node_id: 1, run_id: 2, circuit_id: 9,
      circuit_name: 'Review workflow', state: 'running', parent_node_id: null } } });
    render(<GridNodeHeader nodeId={NODE.id} onBuildRun={() => {}} />);
    expect(screen.queryByTestId('circuit-run-pill')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Agent node actions' }));
    const pill = screen.getByTestId('circuit-run-pill');
    expect(pill.textContent).toBe('Review workflow · #2');
    expect(pill.className).toContain('text-accent-violet-strong');
    expect(pill.getAttribute('title')).toContain('Circuit is driving');
  });

  it('links circuit ownership to the run in the Circuits Probe', () => {
    useAgentNodeStore.setState({ circuitOwnerships: { 1: { node_id: 1, run_id: 2, circuit_id: 9,
      circuit_name: 'Review workflow', state: 'running', parent_node_id: null } } });
    render(<GridNodeHeader nodeId={NODE.id} onBuildRun={() => {}} />);
    fireEvent.click(screen.getByRole('button', { name: 'Agent node actions' }));
    fireEvent.click(screen.getByTestId('circuit-run-pill'));
    expect(useUIStore.getState().probeTab).toBe('circuits');
    expect(useUIStore.getState().probeOpen).toBe(true);
    expect(useUIStore.getState().pendingCircuitRunFocus).toBe(2);
  });

  it.each([
    ['failed', 'text-status-error'],
    ['cancelled', 'text-accent-amber'],
  ] as const)('keeps Circuit %s history richly styled in session details', (state, toneClass) => {
    useAgentNodeStore.setState({ circuitOwnerships: { 1: { node_id: 1, run_id: 2, circuit_id: 9,
      circuit_name: 'Review workflow', state, parent_node_id: null } } });
    render(<GridNodeHeader nodeId={NODE.id} onBuildRun={() => {}} />);
    fireEvent.click(screen.getByRole('button', { name: 'Agent node actions' }));
    const pill = screen.getByTestId('circuit-run-pill');
    expect(pill.className).toContain(toneClass);
    expect(pill.getAttribute('title')).toContain(state);
  });

  it('keeps session and signal health warnings distinct at compact widths', () => {
    seedAgentNodes([{ ...NODE, status: 'suspended', cli_session_id: null, signal_health: 'unavailable' }], NODE.id);
    render(<GridNodeHeader nodeId={NODE.id} onBuildRun={() => {}} />);

    expect(screen.getByText('No session')).toBeTruthy();
    expect(screen.getByRole('img', { name: 'Status unavailable' })).toBeTruthy();
  });

  it('keeps git summary additions, modifications, and deletions semantically coloured in details', () => {
    render(<GridNodeHeader nodeId={NODE.id} onBuildRun={() => {}} />);
    fireEvent.click(screen.getByRole('button', { name: 'Agent node actions' }));
    expect(screen.getByText('+3').className).toContain('text-accent-green');
    expect(screen.getByText('~2').className).toContain('text-accent-amber');
    expect(screen.getByText('-1').className).toContain('text-accent-red');
  });

  it('renders the resolver outcome for the focused attention session', () => {
    const awaiting = { ...NODE, id: 2, status: 'awaiting_input' as const };
    const attentionOutcome = resolveCircuitOutcome(
      [awaiting],
      {
        circuitOwnerships: {2: { node_id: 2, run_id: 2, circuit_id: 3, circuit_name: 'Review', state: 'running', parent_node_id: null }},
        semanticTurns: { 2: { node_id: 2, kind: 'permission_request', description: 'approve the deploy' } },
      },
      2,
    );
    const onReveal = vi.fn();
    render(<GridNodeHeader nodeId={NODE.id} activity={{ label: 'Needs input', tone: 'warning' }}
      attentionOutcome={attentionOutcome} onReveal={onReveal} onBuildRun={() => {}} />);
    expect(screen.getByRole('img', { name: 'Needs input' })).toBeTruthy();
    const chip = screen.getByTestId('circuit-outcome-chip');
    expect(chip.dataset.outcome).toBe('needs_input');
    expect(chip.getAttribute('title')).toBe('Circuit is waiting for you: approve the deploy.');
    expect(chip.getAttribute('aria-label'))
      .toBe('Needs input. Circuit is waiting for you: approve the deploy. Show this session.');
    fireEvent.click(chip);
    expect(onReveal).toHaveBeenCalledOnce();
  });

  it('renders a failure chip from the resolver', () => {
    const attentionOutcome = resolveCircuitOutcome(
      [{ ...NODE, status: 'error' as const }],
      { circuitOwnerships: {1: { node_id: 1, run_id: 2, circuit_id: 3, circuit_name: 'Review', state: 'failed', parent_node_id: null }}, semanticTurns: {} },
    );
    render(<GridNodeHeader nodeId={NODE.id} attentionOutcome={attentionOutcome} onBuildRun={() => {}} />);
    const chip = screen.getByTestId('circuit-outcome-chip');
    expect(chip.dataset.outcome).toBe('failed');
    expect(chip.textContent).toContain('Circuit failed');
    expect(chip.getAttribute('aria-label'))
      .toBe('Circuit failed. Circuit failed and needs a human. Show this session.');
    expect(chip.className).toContain('ring-1');
  });

  it('summarizes every attention session and advertises cycling', () => {
    const awaiting = { ...NODE, id: 2, status: 'awaiting_input' as const };
    const failed = { ...NODE, id: 3, status: 'error' as const };
    const attentionOutcome = resolveCircuitOutcome(
      [awaiting, failed],
      {
        circuitOwnerships: {2: { node_id: 2, run_id: 2, circuit_id: 3, circuit_name: 'Review', state: 'running', parent_node_id: null }, 3: { node_id: 3, run_id: 2, circuit_id: 3, circuit_name: 'Review', state: 'failed', parent_node_id: null }},
        semanticTurns: { 2: { node_id: 2, kind: 'permission_request', description: 'approve the deploy' } },
      },
      2,
    );
    render(<GridNodeHeader nodeId={NODE.id} attentionOutcome={attentionOutcome} onBuildRun={() => {}} />);
    const chip = screen.getByTestId('circuit-outcome-chip');
    // The focused session wins the copy; the count covers every session needing attention.
    expect(chip.dataset.outcome).toBe('needs_input');
    expect(chip.textContent).toContain('2');
    expect(chip.getAttribute('aria-label'))
      .toBe('Needs input (2 sessions). Circuit is waiting for you: approve the deploy. Show next session.');
  });

  it('renders no outcome chip when the card has nothing actionable', () => {
    render(<GridNodeHeader nodeId={NODE.id} onBuildRun={() => {}} />);
    expect(screen.queryByTestId('circuit-outcome-chip')).toBeNull();
  });

  // Issue #2774 — the chip's HEIGHT was already 24px (`h-6` is one of the
  // fixed pixel steps in this spacing scale), but its WIDTH was only ~21.75px:
  // a 12px glyph plus `px-1.5`, which falls back to the rem-based 4.875px a
  // side because `--spacing-1.5` is not part of the fixed 1-6 / 8 scale. A
  // 24px height therefore left the 24x24 minimum target unmet on its
  // own, so the chip now carries an explicit minimum width too.
  it('gives the attention chip a 24px minimum width as well as its 24px height (#2774)', () => {
    const attentionOutcome = resolveCircuitOutcome(
      [{ ...NODE, status: 'error' as const }],
      { circuitOwnerships: {1: { node_id: 1, run_id: 2, circuit_id: 3, circuit_name: 'Review', state: 'failed', parent_node_id: null }}, semanticTurns: {} },
    );
    render(<GridNodeHeader nodeId={NODE.id} attentionOutcome={attentionOutcome} onBuildRun={() => {}} />);
    const classes = screen.getByTestId('circuit-outcome-chip').className.split(/\s+/);
    expect(classes).toContain('h-6');
    expect(classes).toContain('min-w-[24px]');
  });

  it('draws one glyph for the node and no orbit while it is unpiloted', () => {
    render(<GridNodeHeader nodeId={NODE.id} onBuildRun={() => {}} />);
    expect(screen.getAllByTestId('node-status-glyph')).toHaveLength(1);
    expect(screen.getByTestId('node-status-glyph').querySelector('[data-orbit]')).toBeNull();
  });

  it('lets the card activity tone recolour the glyph and keeps the title-node shape unless the activity label would disagree', () => {
    // The override exists to keep the card's visible label consistent with
    // its shape: only a tone whose label would lie under the title-node shape
    // (needs attention, needs input) is allowed to replace the shape. 'active'
    // tones (Running, Starting, Waiting for background work, etc.) and the
    // idle tone keep the title-node shape so a pending member on a grouped
    // card still draws the dashed pulsing circle that DESIGN.md documents.
    seedAgentNodes([{ ...NODE, status: 'pending' }], NODE.id);
    const { rerender } = render(<GridNodeHeader nodeId={NODE.id} activity={{ label: 'Needs attention', tone: 'error' }} onBuildRun={() => {}} />);
    // 'Needs attention' overrides the title-node's dashed circle to solid;
    // otherwise the card label would say "Needs attention" while the circle
    // looked like it was still starting.
    expect(screen.getByRole('img', { name: 'Needs attention' }).getAttribute('data-shape')).toBe('solid');
    expect(screen.getByRole('img', { name: 'Needs attention' }).querySelector('.text-status-error')).toBeTruthy();

    seedAgentNodes([{ ...NODE, status: 'idle' }], NODE.id);
    rerender(<GridNodeHeader nodeId={NODE.id} activity={{ label: 'Needs attention', tone: 'error' }} onBuildRun={() => {}} />);
    // 'idle' ring under a 'Needs attention' label would contradict itself.
    expect(screen.getByRole('img', { name: 'Needs attention' }).getAttribute('data-shape')).toBe('solid');

    rerender(<GridNodeHeader nodeId={NODE.id} activity={{ label: 'Needs input', tone: 'warning' }} onBuildRun={() => {}} />);
    expect(screen.getByRole('img', { name: 'Needs input' }).querySelector('.text-status-warning')).toBeTruthy();

    rerender(<GridNodeHeader nodeId={NODE.id} activity={{ label: 'Implementing', tone: 'active' }} onBuildRun={() => {}} />);
    expect(screen.getByRole('img', { name: 'Implementing' }).querySelector('.text-accent-cyan')).toBeTruthy();

    // An idle activity adds no tone, so the circle is the node's own status.
    rerender(<GridNodeHeader nodeId={NODE.id} activity={{ label: 'Waiting', tone: 'idle' }} onBuildRun={() => {}} />);
    expect(screen.getByRole('img', { name: 'Waiting' }).getAttribute('data-shape')).toBe('ring');

    // A grouped card with a pending member keeps the dashed pulsing circle under 'Starting'.
    seedAgentNodes([{ ...NODE, status: 'pending' }], NODE.id);
    rerender(<GridNodeHeader nodeId={NODE.id} activity={{ label: 'Starting', tone: 'active' }} onBuildRun={() => {}} />);
    expect(screen.getByRole('img', { name: 'Starting' }).getAttribute('data-shape')).toBe('dashed');
  });

  it('renders Circuit terminal ownership as the closed Done ring', () => {
    useAgentNodeStore.setState({ circuitOwnerships: { 1: { node_id: 1, run_id: 2, circuit_id: 9,
      circuit_name: 'Review workflow', state: 'completed', parent_node_id: null } } });
    render(<GridNodeHeader nodeId={NODE.id} onBuildRun={() => {}} />);
    const glyph = screen.getByRole('button', { name: /Circuit done/ });
    expect(glyph.querySelector('[data-orbit="closed"]')).toBeTruthy();
  });

  it('opens the run in the Circuits Probe from the title-bar glyph', () => {
    useAgentNodeStore.setState({ circuitOwnerships: { 1: { node_id: 1, run_id: 2, circuit_id: 9,
      circuit_name: 'Review workflow', state: 'running', parent_node_id: null } } });
    render(<GridNodeHeader nodeId={NODE.id} onBuildRun={() => {}} />);
    const indicator = screen.getByRole('button', { name: /Circuit active/ });
    expect(indicator.getAttribute('aria-label'))
      .toBe('Running. Circuit active. Open this Circuit run in the Circuits Probe.');
    expect(indicator.querySelector('[data-orbit="comet"]')).toBeTruthy();
    fireEvent.click(indicator);
    expect(useUIStore.getState().probeTab).toBe('circuits');
    expect(useUIStore.getState().probeOpen).toBe(true);
    expect(useUIStore.getState().pendingCircuitRunFocus).toBe(2);
  });


  it('draws waiting as a half ring and a Circuit failure as a dashed ring', () => {
    seedAgentNodes([{ ...NODE, status: 'awaiting_input' }], NODE.id);
    useAgentNodeStore.setState({ circuitOwnerships: {1: { node_id: 1, run_id: 2, circuit_id: 3, circuit_name: 'Review', state: 'running', parent_node_id: null }} });
    const { rerender } = render(<GridNodeHeader nodeId={NODE.id} onBuildRun={() => {}} />);
    expect(screen.getByRole('button', { name: /Circuit waiting/ }).querySelector('[data-orbit="half"]')).toBeTruthy();

    useAgentNodeStore.setState({ circuitOwnerships: {1: { node_id: 1, run_id: 2, circuit_id: 3, circuit_name: 'Review', state: 'failed', parent_node_id: null }} });
    rerender(<GridNodeHeader nodeId={NODE.id} onBuildRun={() => {}} />);
    expect(screen.getByRole('button', { name: /Circuit needs attention/ }).querySelector('[data-orbit="dashed"]')).toBeTruthy();
  });

  it('keeps cancelled Circuit history out of the glyph', () => {
    useAgentNodeStore.setState({ circuitOwnerships: { 1: { node_id: 1, run_id: 2, circuit_id: 9,
      circuit_name: 'Review workflow', state: 'cancelled', parent_node_id: null } } });
    render(<GridNodeHeader nodeId={NODE.id} onBuildRun={() => {}} />);
    expect(screen.getByTestId('node-status-glyph').querySelector('[data-orbit]')).toBeNull();
    expect(screen.queryByRole('button', { name: /Circuit/ })).toBeNull();
  });
});
describe('GridNodeHeader solo view (#65; View Modes wayfinder #982)', () => {
  beforeEach(() => {
    seedAgentNodes([NODE], NODE.id);
    useMeshStore.setState({ meshesById: new Map([[MESH.id, MESH]]), selectedMeshId: MESH.id });
    // Single subsumes the old per-node maximize: "this header is the solo
    // view's" is now "the canvas is in Single mode". Baseline is a grid mode.
    useUIStore.setState({ viewMode: 'mesh', lastNonSingleMode: 'mesh' });
    summaryMock.mockReturnValue(null);
    prMock.mockReturnValue(null);
  });

  it('double-clicking the header enters Single on this node', () => {
    const { container } = render(<GridNodeHeader nodeId={NODE.id} onBuildRun={() => {}} />);
    // The header root carries the double-click handler.
    fireEvent.doubleClick(container.firstChild as Element);
    expect(useUIStore.getState().viewMode).toBe('single');
    expect(useAgentNodeStore.getState().activeNodeId).toBe(NODE.id);
  });

  it('double-clicking again restores the grid mode Single came from', () => {
    const { container } = render(<GridNodeHeader nodeId={NODE.id} onBuildRun={() => {}} />);
    fireEvent.doubleClick(container.firstChild as Element);
    fireEvent.doubleClick(container.firstChild as Element);
    expect(useUIStore.getState().viewMode).toBe('mesh');
  });

  it('soloing a cross-mesh card preserves the selected mesh and return grid', () => {
    useMeshStore.setState({ selectedMeshId: 999 });
    useUIStore.setState({ viewMode: 'pinned', lastNonSingleMode: 'pinned' });
    const { container } = render(<GridNodeHeader nodeId={NODE.id} onBuildRun={() => {}} />);
    fireEvent.doubleClick(container.firstChild as Element);
    expect(useMeshStore.getState().selectedMeshId).toBe(999);
    expect(useUIStore.getState().viewMode).toBe('single');
    expect(useAgentNodeStore.getState().activeNodeId).toBe(NODE.id);
    fireEvent.doubleClick(container.firstChild as Element);
    expect(useUIStore.getState().viewMode).toBe('pinned');
    expect(useMeshStore.getState().selectedMeshId).toBe(999);
  });

  it('the explicit button toggles Single and flips its label', () => {
    const { getByLabelText } = render(<GridNodeHeader nodeId={NODE.id} onBuildRun={() => {}} />);
    fireEvent.click(getByLabelText('Maximize agent node'));
    expect(useUIStore.getState().viewMode).toBe('single');
    // Once soloed, the same control offers "restore".
    fireEvent.click(getByLabelText('Restore grid layout'));
    expect(useUIStore.getState().viewMode).toBe('mesh');
  });

  // Issue #668 — Alt+G (Win/Linux) / Cmd+G (macOS) is the keyboard
  // counterpart to the double-click and the explicit button. The header
  // tooltip must surface it so users discover the shortcut without
  // hunting through the empty-state splash.
  it('mentions the platform-specific Alt+G / ⌥+G shortcut in the maximize tooltip', () => {
    const { container } = render(<GridNodeHeader nodeId={NODE.id} onBuildRun={() => {}} />);
    const title = (container.firstChild as Element).getAttribute('title') ?? '';
    // Canonical sentence — substring-only asserts would accept broken
    // strings like "Alt+G to do something unrelated maximize".
    const isMac = navigator.platform.toUpperCase().includes('MAC');
    const expected = isMac
      ? 'Double-click or press ⌥+G to maximize'
      : 'Double-click or press Alt+G to maximize';
    expect(title).toBe(expected);
  });

  it('mentions the shortcut in the restore tooltip when the node is soloed', () => {
    useUIStore.setState({ viewMode: 'single', lastNonSingleMode: 'mesh' });
    const { container } = render(<GridNodeHeader nodeId={NODE.id} onBuildRun={() => {}} />);
    const title = (container.firstChild as Element).getAttribute('title') ?? '';
    const isMac = navigator.platform.toUpperCase().includes('MAC');
    const expected = isMac
      ? 'Double-click or press ⌥+G to restore grid'
      : 'Double-click or press Alt+G to restore grid';
    expect(title).toBe(expected);
  });

  // Issue #668 — the explicit maximize button (visible on hover) must
  // advertise the same shortcut so discoverability isn't gated on the
  // header-bar double-click affordance.
  it('the maximize button tooltip mentions the Alt+G / ⌥+G shortcut', () => {
    const { getByLabelText } = render(<GridNodeHeader nodeId={NODE.id} onBuildRun={() => {}} />);
    const button = getByLabelText('Maximize agent node');
    const title = button.getAttribute('title') ?? '';
    const isMac = navigator.platform.toUpperCase().includes('MAC');
    expect(title).toMatch(isMac ? /⌥\+G/ : /Alt\+G/);
    expect(title.toLowerCase()).toContain('maximize');
  });

  it('the restore button tooltip mentions the shortcut when soloed', () => {
    useUIStore.setState({ viewMode: 'single', lastNonSingleMode: 'mesh' });
    const { getByLabelText } = render(<GridNodeHeader nodeId={NODE.id} onBuildRun={() => {}} />);
    const button = getByLabelText('Restore grid layout');
    const title = button.getAttribute('title') ?? '';
    const isMac = navigator.platform.toUpperCase().includes('MAC');
    expect(title).toMatch(isMac ? /⌥\+G/ : /Alt\+G/);
    expect(title.toLowerCase()).toContain('restore');
  });
});

describe('GridNodeHeader PR chip', () => {
  beforeEach(() => {
    seedAgentNodes([NODE], NODE.id);
    useMeshStore.setState({ meshesById: new Map([[MESH.id, MESH]]), selectedMeshId: MESH.id });
    summaryMock.mockReset();
    prMock.mockReset();
    openUrlMock.mockClear();
  });

  it('renders "PR #123" when an open PR exists for the branch', () => {
    summaryMock.mockReturnValue(null);
    prMock.mockReturnValue({
      number: 123,
      url: 'https://github.com/alondero/buildmesh/pull/123',
      title: 'Add PR chip',
      draft: false,
    });
    const { getByText } = render(<GridNodeHeader nodeId={NODE.id} onBuildRun={() => {}} />);
    const chip = getByText('PR #123');

    // Green "open" semantic (matches the rest of the chip family)
    expect(chip.className).toContain('text-accent-green');
    expect(chip.className).toContain('cursor-pointer');
    // Titlebar chip pattern
    expect(chip.className).toContain('rounded-full');
    expect(chip.className).toContain('ring-1');
  });

  it('hides the chip when no open PR exists', () => {
    summaryMock.mockReturnValue(null);
    prMock.mockReturnValue(null);
    const { queryByText } = render(<GridNodeHeader nodeId={NODE.id} onBuildRun={() => {}} />);
    expect(queryByText(/^PR #/)).toBeNull();
  });

  it('clicking the pill opens a menu instead of the browser directly', () => {
    summaryMock.mockReturnValue(null);
    prMock.mockReturnValue({
      number: 123,
      url: 'https://github.com/alondero/buildmesh/pull/123',
      title: 'Add PR chip',
      draft: false,
    });
    const { getByText, getByRole } = render(<GridNodeHeader nodeId={NODE.id} onBuildRun={() => {}} />);

    fireEvent.click(getByText('PR #123'));
    // Menu replaces the direct open — browser stays shut until the user
    // picks "Open on GitHub" inside the menu.
    expect(openUrlMock).not.toHaveBeenCalled();
    expect(getByRole('menu')).toBeTruthy();
    expect(getByText(/Open on GitHub/)).toBeTruthy();
    expect(getByText(/Merge \(squash/)).toBeTruthy();
  });

  it('menu "Open on GitHub" opens the PR in the default browser', () => {
    summaryMock.mockReturnValue(null);
    const url = 'https://github.com/alondero/buildmesh/pull/123';
    prMock.mockReturnValue({ number: 123, url, title: 'Add PR chip', draft: false });
    const { getByText } = render(<GridNodeHeader nodeId={NODE.id} onBuildRun={() => {}} />);

    fireEvent.click(getByText('PR #123'));
    fireEvent.click(getByText(/Open on GitHub/));
    expect(openUrlMock).toHaveBeenCalledWith(url);
  });

  it('menu Merge requires confirm then calls mergePr', async () => {
    summaryMock.mockReturnValue(null);
    const url = 'https://github.com/alondero/buildmesh/pull/123';
    prMock.mockReturnValue({ number: 123, url, title: 'Add PR chip', draft: false, head_sha: 'listed-head' });
    mergePrMock.mockClear();
    const { getByText, getByLabelText } = render(<GridNodeHeader nodeId={NODE.id} onBuildRun={() => {}} />);

    fireEvent.click(getByText('PR #123'));
    fireEvent.click(getByText(/Merge \(squash/));
    // First click arms confirm — must NOT merge yet.
    expect(mergePrMock).not.toHaveBeenCalled();

    fireEvent.click(getByLabelText('Confirm squash merge of pull request #123'));
    const { waitFor } = await import('@testing-library/react');
    await waitFor(() => {
      expect(mergePrMock).toHaveBeenCalledWith(url, undefined, 'listed-head');
    });
  });

  it('opens the probe panel on the review tab when the git-summary chip is clicked (#376)', () => {
    // Issue #376 — clicking the +/~/- chip opens the unified Probe Panel
    // on the ðŸ” tab so the user lands on the active agent's
    // Agent Changes list.
    summaryMock.mockReturnValue({ total: 6, added: 3, modified: 2, deleted: 1 });
    prMock.mockReturnValue(null);
    useUIStore.setState({
      probeOpen: false,
      probeTab: 'files',
    });
    const { getByText } = render(<GridNodeHeader nodeId={NODE.id} onBuildRun={() => {}} />);

    fireEvent.click(screen.getByRole('button', { name: 'Agent node actions' }));
    fireEvent.click(screen.getByRole('menuitem', { name: 'View changes' }));

    const state = useUIStore.getState();
    expect(state.probeOpen).toBe(true);
    expect(state.probeTab).toBe('review');
  });

  it('focuses this node when the chip is clicked, so the review tab shows THIS node\'s diff', () => {
    // Regression guard: the new flow routes through `AgentChangesTab`
    // which reads `useProbeContext().activeNodeId`. If the chip click
    // doesn't also focus this node, the user lands on whichever node
    // was last focused — a different terminal's review.
    summaryMock.mockReturnValue({ total: 6, added: 3, modified: 2, deleted: 1 });
    prMock.mockReturnValue(null);
    useUIStore.setState({
      probeOpen: false,
      probeTab: 'files',
    });
    // Pre-focus a DIFFERENT node (not NODE) — if the chip click doesn't
    // also set activeNodeId, the probe would render that other node's
    // review instead of NODE's.
    useAgentNodeStore.setState({ activeNodeId: 999 });
    const { getByText } = render(<GridNodeHeader nodeId={NODE.id} onBuildRun={() => {}} />);

    fireEvent.click(screen.getByRole('button', { name: 'Agent node actions' }));
    fireEvent.click(screen.getByRole('menuitem', { name: 'View changes' }));

    expect(useAgentNodeStore.getState().activeNodeId).toBe(NODE.id);
  });

  it('prefixes the title with "Draft" when the PR is a draft', () => {
    summaryMock.mockReturnValue(null);
    prMock.mockReturnValue({
      number: 124,
      url: 'https://github.com/alondero/buildmesh/pull/124',
      title: 'WIP PR chip',
      draft: true,
    });
    const { container } = render(<GridNodeHeader nodeId={NODE.id} onBuildRun={() => {}} />);
    const chip = container.querySelector('[title^="Draft"]');
    expect(chip).toBeTruthy();
    expect(chip!.getAttribute('title')).toBe('Draft · WIP PR chip');
  });
});

/**
 * Reveal-in-explorer (issue: agent node header â†’ file manager).
 *
 * The header exposes a folder-icon button between `BuildRunDropdown` and
 * maximise that calls `open_in_file_manager` (Tauri command) for the
 * agent's canonical working directory. The IPC does its own WSLâ†’host
 * translation in `src-tauri/src/commands/file_tree.rs`, so the React
 * side just hands it the same `getNodeGitPath(node)` it already uses
 * for git-summary subscriptions.
 *
 * Tests cover three concerns:
 *   1. The button is always rendered (the trio is one control group,
 *      gated by `showInlineActions`, never conditionally hidden).
 *   2. The click resolves the path through `getNodeGitPath` — the
 *      working-tree node resolves to the worktree subdir, the root-mode
 *      node resolves to the mesh root.
 *   3. Errors from the IPC are swallowed (`console.error`, no reject),
 *      matching the precedent in `RepositoryTab.openInExplorer`
 *      and avoiding a toast storm when a worktree row is stale.
 */
describe('GridNodeHeader resume affordance', () => {
  beforeEach(() => {
    seedAgentNodes([NODE], NODE.id);
    useAgentNodeStore.setState({ circuitOwnerships: {} });
    useMeshStore.setState({
      meshesById: new Map([[MESH.id, MESH]]),
      selectedMeshId: MESH.id,
    });
    summaryMock.mockReset();
    prMock.mockReset();
    openUrlMock.mockClear();
  });

  it('shows a lost-conversation badge for missing identity outside Circuit', () => {
    const node = { ...NODE, status: 'suspended' as const, cli_session_id: '' };
    seedAgentNodes([node], node.id);
    useAgentNodeStore.setState({ circuitOwnerships: {} });
    const { getByText, queryByTestId } = render(<GridNodeHeader nodeId={node.id} onBuildRun={vi.fn()} />);
    expect(getByText('No session')).toBeTruthy();
    expect(queryByTestId('grid-resume-button')).toBeNull();
  });

  it('shows no lost-conversation badge on a suspended Terminal', () => {
    const node = { ...NODE, status: 'suspended' as const, cli_session_id: null, provider: 'terminal' };
    seedAgentNodes([node], node.id);
    render(<GridNodeHeader nodeId={node.id} onBuildRun={vi.fn()} />);
    expect(screen.queryByRole('img', { name: 'Missing session ID' })).toBeNull();
  });

  it('does not suppress lost-conversation recovery for terminal Circuit history', () => {
    const node = { ...NODE, status: 'suspended' as const, cli_session_id: '' };
    seedAgentNodes([node], node.id);
    useAgentNodeStore.setState({ circuitOwnerships: {
      1: { node_id: 1, run_id: 2, circuit_id: 9, circuit_name: 'Review workflow', state: 'completed', parent_node_id: null },
    } });
    expect(render(<GridNodeHeader nodeId={node.id} onBuildRun={vi.fn()} />).getByText('No session')).toBeTruthy();
  });

  it('renders an inline Resume button when Suspended AND cli_session_id is set', () => {
    const node = {
      ...NODE,
      status: 'suspended' as const,
      cli_session_id: 'a53dd36f-e703-4f27-9356-8e523472d94e',
    };
    seedAgentNodes([node], node.id);
    const { getByTestId } = render(<GridNodeHeader nodeId={node.id} onBuildRun={vi.fn()} />);
    expect(getByTestId('grid-resume-button')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Agent node actions' }));
    expect(screen.queryByRole('menuitem', { name: 'Resume agent' })).toBeNull();
    expect(screen.getAllByTestId('grid-resume-button')).toHaveLength(1);
  });

  it('paints the Resume control with the title bar icon family, not a text glyph', () => {
    const node = {
      ...NODE,
      status: 'suspended' as const,
      cli_session_id: 'a53dd36f-e703-4f27-9356-8e523472d94e',
    };
    seedAgentNodes([node], node.id);
    const { getByTestId } = render(<GridNodeHeader nodeId={node.id} onBuildRun={vi.fn()} />);
    const control = getByTestId('grid-resume-button');
    const glyph = control.querySelector('svg');
    expect(glyph).toBeTruthy();
    expect(glyph?.getAttribute('width')).toBe('12');
    expect(glyph?.getAttribute('height')).toBe('12');
    expect(glyph?.getAttribute('aria-hidden')).toBe('true');
    expect(control.textContent).toBe('Resume');
    expect(screen.getByRole('button', { name: 'Resume agent' })).toBeTruthy();
  });

  it('does NOT render a Resume button when Suspended but cli_session_id is null (Circuit gate)', () => {
    // Circuit-gate Suspended rows are parked at creation with no
    // session id — the Circuit's "Approve Sandbox Run" action
    // is the recovery surface there. Same gate as the sidebar
    // NodeItem's `showResume` (see its docblock).
    const node = { ...NODE, status: 'suspended' as const, cli_session_id: null };
    seedAgentNodes([node], node.id);
    const { queryByTestId } = render(<GridNodeHeader nodeId={node.id} onBuildRun={vi.fn()} />);
    expect(queryByTestId('grid-resume-button')).toBeNull();
  });

  it('clicking the inline Resume button invokes spawn_agent via the store', async () => {
    // Mirrors the sidebar NodeItem's Resume click test
    // (`node-item-restart-button.test.tsx`) — the inline Resume button
    // re-attempts the same `--resume` the failed auto-resume tried.
    // The store's `spawnAgent` reads `cli_session_id` from the row and
    // passes it as the `resume` arg.
    const node = {
      ...NODE,
      status: 'suspended' as const,
      cli_session_id: 'a53dd36f-e703-4f27-9356-8e523472d94e',
    };
    const spawnAgentMock = vi.fn().mockResolvedValue(undefined);
    useAgentNodeStore.setState({
      nodesById: { [node.id]: node }, nodeIds: [node.id], activeNodeId: node.id,
      spawnAgent: spawnAgentMock,
    });
    const { getByTestId } = render(<GridNodeHeader nodeId={node.id} onBuildRun={vi.fn()} />);
    fireEvent.click(getByTestId('grid-resume-button'));
    await Promise.resolve();
    expect(spawnAgentMock).toHaveBeenCalledWith(node.id, node.provider);
  });

  it('does NOT render a Resume button for non-Suspended statuses regardless of cli_session_id', () => {
    // Sanity: the gate is status-specific. A running / error / idle
    // node with a stored session id must not show the affordance —
    // the existing Restart / Regenerate flows cover those statuses.
    for (const status of ['running', 'idle', 'awaiting_input', 'error', 'archived'] as const) {
      const node = {
        ...NODE,
        status,
        cli_session_id: 'a53dd36f-e703-4f27-9356-8e523472d94e',
      };
      seedAgentNodes([node], node.id);
      const { queryByTestId, unmount } = render(<GridNodeHeader nodeId={node.id} onBuildRun={vi.fn()} />);
      expect(
        queryByTestId('grid-resume-button'),
        `Resume must not render for status=${status}`,
      ).toBeNull();
      unmount();
    }
  });
});

describe('GridNodeHeader observed Muse session telemetry (issue #1680)', () => {
  beforeEach(() => {
    seedAgentNodes([{ ...NODE, provider: 'muse' }], NODE.id);
    useAgentNodeStore.setState({ circuitOwnerships: {} });
    useMeshStore.setState({ meshesById: new Map([[MESH.id, MESH]]), selectedMeshId: MESH.id });
    summaryMock.mockReturnValue(null);
    prMock.mockReturnValue(null);
    telemetryMock.mockReturnValue({
      kind: 'observed_session_telemetry',
      node_id: NODE.id,
      session_id: 'sess-aaaa-1111',
      model_id: 'muse-spark-1.3-contributor',
      last_turn: {
        turn_id: 'turn-2',
        prompt_tokens: 25,
        output_tokens: 15,
        total_tokens: 40,
        input_tokens: 40,
        reasoning_tokens: 6,
        cached_tokens: 15,
        cache_read_tokens: 15,
        cache_write_tokens: 10,
      },
      cumulative: { prompt_tokens: 45, output_tokens: 25, total_tokens: 70 },
      context: {
        used_tokens: 96000,
        window_tokens: 128000,
        pressure: 0.75,
        pressure_level: 'warning',
      },
    });
  });

  afterEach(() => {
    telemetryMock.mockReturnValue(null);
  });

  it('surfaces observed session telemetry in node details, not as quota', () => {
    render(<GridNodeHeader nodeId={NODE.id} onBuildRun={() => {}} />);
    fireEvent.click(screen.getByRole('button', { name: 'Agent node actions' }));
    const panel = screen.getByTestId('observed-session-telemetry');
    expect(panel.textContent).toContain('Observed Session Telemetry');
    expect(panel.textContent).toContain('Session observations — not account quota');
    expect(panel.textContent).toContain('Last turn');
    expect(panel.textContent).toContain('Prompt (counted once) 25');
    expect(panel.textContent).toContain('Session total');
    expect(panel.textContent).toContain('Total 70');
    expect(panel.textContent).toContain('96,000 / 128,000 (75%)');
    expect(panel.textContent).not.toContain('remaining');
    expect(panel.textContent).not.toContain('allowance');
    expect(panel.textContent).not.toContain('$');
  });
});

// Issue #2328 — `useGitSummary` collapsed "observed clean", "never
// observed" and "the fetch failed" into `summary: null`, so a broken git
// status looked identical to a clean repo. The kebab details panel is this
// header's only summary surface, so it is where the distinction has to land.
describe('GridNodeHeader git-summary outcomes (issue #2328)', () => {
  beforeEach(() => {
    seedAgentNodes([NODE], NODE.id);
    useAgentNodeStore.setState({ circuitOwnerships: {} });
    useMeshStore.setState({ meshesById: new Map([[MESH.id, MESH]]), selectedMeshId: MESH.id });
    summaryMock.mockReturnValue(null);
    summaryStateMock.mockReturnValue({ error: null, unavailable: false, stale: false });
    prMock.mockReturnValue(null);
  });

  const openDetails = () => {
    render(<GridNodeHeader nodeId={NODE.id} onBuildRun={() => {}} />);
    fireEvent.click(screen.getByRole('button', { name: 'Agent node actions' }));
    return screen.getByTestId('grid-node-details');
  };

  it('says the status is unavailable instead of rendering nothing', () => {
    summaryMock.mockReturnValue(null);
    summaryStateMock.mockReturnValue({
      error: new Error('index.lock'),
      unavailable: true,
      stale: false,
    });

    const details = openDetails();
    const notice = screen.getByTestId('git-summary-unavailable');
    expect(notice.textContent).toContain('Change status unavailable');
    // No confident zero anywhere in the panel.
    expect(details.textContent).not.toContain('changed files');
    // The reason stays reachable without widening the 240px popover.
    expect(notice.getAttribute('title')).toContain('index.lock');
  });

  it('shows the unavailable message for a clean repo whose refresh then failed', () => {
    // The state review of #2389 missed: the cache still holds a zero-total
    // summary, so `summary` is null while `error` is set. `useGitSummary` now
    // reports `unavailable` (not `stale`) for this, and the header must render
    // the failure rather than nothing. Distinct from the never-observed case
    // above even though the output matches: a regression that flips which flag
    // fires would leave `summary` null with both flags false and silence.
    summaryMock.mockReturnValue(null);
    summaryStateMock.mockReturnValue({
      error: new Error('index.lock'),
      unavailable: true,
      stale: false,
    });

    const details = openDetails();
    expect(screen.getByTestId('git-summary-unavailable').textContent)
      .toContain('Change status unavailable');
    // No counts, and specifically no "last known" claim — nothing is shown.
    expect(details.textContent).not.toContain('changed files');
    expect(details.textContent).not.toContain('last known');
  });

  it('marks preserved counts as last known after a failed refresh', () => {
    summaryMock.mockReturnValue({ total: 6, added: 3, modified: 2, deleted: 1 });
    summaryStateMock.mockReturnValue({
      error: new Error('index.lock'),
      unavailable: false,
      stale: true,
    });

    const details = openDetails();
    expect(details.textContent).toContain('6 changed files (last known)');
    expect(screen.queryByTestId('git-summary-unavailable')).toBeNull();
    expect(screen.getByTestId('git-summary-details').getAttribute('title'))
      .toContain('last known');
  });

  it('renders the plain counts when the summary is current', () => {
    summaryMock.mockReturnValue({ total: 6, added: 3, modified: 2, deleted: 1 });

    const details = openDetails();
    expect(details.textContent).toContain('6 changed files ·');
    expect(details.textContent).not.toContain('last known');
    expect(screen.queryByTestId('git-summary-unavailable')).toBeNull();
  });

  it('says nothing when the repo was observed clean', () => {
    // `summary` is null for a clean repo and for a pending first fetch. Both
    // are honest silences — the unavailable notice is reserved for a failure.
    summaryMock.mockReturnValue(null);
    const details = openDetails();
    expect(details.textContent).not.toContain('unavailable');
    expect(details.textContent).not.toContain('changed files');
  });
});

describe('GridNodeHeader durable node identity (issue #2987)', () => {
  const writeText = vi.fn();
  const WORKTREE_NODE: AgentNode = {
    ...NODE,
    id: 31,
    name: 'lanky-knotty-bank',
    path: '/repos/demo',
    branch: 'origin/main',
    use_worktree: true,
    worktree_name: 'upgraded-nipping-buzzard',
    worktree_path: '/repos/demo/.worktrees/upgraded-nipping-buzzard',
  };

  beforeEach(() => {
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText } });
    writeText.mockReset().mockResolvedValue(undefined);
    seedAgentNodes([WORKTREE_NODE], WORKTREE_NODE.id);
    useAgentNodeStore.setState({ circuitOwnerships: {} });
    useMeshStore.setState({ meshesById: new Map([[MESH.id, MESH]]), selectedMeshId: MESH.id });
    useUIStore.setState({ viewMode: 'mesh', probeOpen: false, probeTab: 'files', pendingCircuitRunFocus: null });
    summaryMock.mockReturnValue(null);
    prMock.mockReturnValue(null);
    telemetryMock.mockReturnValue(null);
  });

  it('shows the semantic display name in the title bar without a branch chip', async () => {
    render(<GridNodeHeader nodeId={WORKTREE_NODE.id} onBuildRun={() => {}} />);

    expect(screen.getByText('lanky-knotty-bank')).toBeTruthy();
    expect(screen.queryByTestId('grid-node-identity')).toBeNull();
    expect(screen.queryByTestId('grid-node-identity-copy-branch')).toBeNull();
    expect(screen.getByTestId('grid-node-header').textContent).not.toContain('branch:');
  });

  it('puts the immutable branch slug in the node name tooltip', () => {
    render(<GridNodeHeader nodeId={WORKTREE_NODE.id} onBuildRun={() => {}} />);

    expect(screen.getByTitle('lanky-knotty-bank — branch upgraded-nipping-buzzard')).toBeTruthy();
  });

  it('keeps the plain name tooltip when the display name already matches the branch slug', () => {
    const matching = {
      ...WORKTREE_NODE,
      id: 33,
      name: 'bold-keen-brook',
      worktree_name: 'bold-keen-brook',
      worktree_path: '/repos/demo/.worktrees/bold-keen-brook',
    };
    seedAgentNodes([matching], matching.id);
    render(<GridNodeHeader nodeId={matching.id} onBuildRun={() => {}} />);

    expect(screen.getByTitle('bold-keen-brook')).toBeTruthy();
    expect(screen.queryByTitle(/ — branch /)).toBeNull();
  });

  it('keeps the branch slug copyable from the details popover', async () => {
    render(<GridNodeHeader nodeId={WORKTREE_NODE.id} onBuildRun={() => {}} />);

    fireEvent.click(screen.getByRole('button', { name: 'Agent node actions' }));
    expect(screen.getByTestId('grid-node-details-identity').textContent).toContain('branch: upgraded-nipping-buzzard');
    fireEvent.click(screen.getByTestId('grid-node-details-identity-copy-branch'));
    await waitFor(() => expect(writeText).toHaveBeenCalledWith('upgraded-nipping-buzzard'));
  });

  it('keeps a manual rename paired with the slug and exposes copyable identity in details', async () => {
    const manual = {
      ...WORKTREE_NODE,
      id: 32,
      name: 'Auth refresh follow-up',
      worktree_name: 'bold-keen-brook',
      worktree_path: '/custom/worktrees/bold-keen-brook',
    };
    seedAgentNodes([manual], manual.id);
    render(<GridNodeHeader nodeId={manual.id} onBuildRun={() => {}} />);

    expect(screen.getByText('Auth refresh follow-up')).toBeTruthy();
    expect(screen.queryByTestId('grid-node-identity')).toBeNull();
    expect(screen.getByTitle('Auth refresh follow-up — branch bold-keen-brook')).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: 'Agent node actions' }));
    const details = screen.getByTestId('grid-node-details-identity');
    expect(details.textContent).toContain('branch: bold-keen-brook');
    expect(details.textContent).toContain('/custom/worktrees/bold-keen-brook');
    expect(details.textContent).toContain('base ref: origin/main');

    fireEvent.click(screen.getByTestId('grid-node-details-identity-copy-branch'));
    await waitFor(() => expect(writeText).toHaveBeenCalledWith('bold-keen-brook'));
    fireEvent.click(screen.getByTestId('grid-node-details-identity-copy-path'));
    await waitFor(() => expect(writeText).toHaveBeenCalledWith('/custom/worktrees/bold-keen-brook'));
  });

  it('root nodes keep branch metadata out of the title bar and expose a copyable repository root in details', async () => {
    seedAgentNodes([NODE], NODE.id);
    render(<GridNodeHeader nodeId={NODE.id} onBuildRun={() => {}} />);

    const header = screen.getByTestId('grid-node-header');
    expect(header.textContent).toContain(NODE.name);
    expect(header.textContent).not.toContain('branch:');
    expect(header.textContent).not.toContain('Repository root');
    expect(screen.queryByTestId('grid-node-identity')).toBeNull();

    fireEvent.click(screen.getByRole('button', { name: 'Agent node actions' }));
    const details = screen.getByTestId('grid-node-details-identity');
    expect(details.textContent).toContain('Repository root');
    expect(details.textContent).toContain(NODE.path);
    expect(details.textContent).toContain('base ref: main');
    expect(details.textContent).not.toContain('branch:');

    fireEvent.click(screen.getByTestId('grid-node-details-identity-copy-path'));
    await waitFor(() => expect(writeText).toHaveBeenCalledWith(NODE.path));
  });
});
