import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { seedAgentNodes } from './helpers/seedAgentNodes';

const listeners: Array<(meshId: number) => void> = [];

vi.mock('@dnd-kit/core', () => ({
  useDraggable: () => ({ setNodeRef: vi.fn(), listeners: {}, attributes: {}, isDragging: false }),
  useDroppable: () => ({ setNodeRef: vi.fn() }),
}));
vi.mock('../../src/components/Terminal/Terminal', () => ({
  AgentTerminal: () => <div data-testid="agent-terminal" />,
}));
vi.mock('../../src/components/Terminal/BuildRunTerminal', () => ({
  BuildRunTerminal: () => <div data-testid="build-run-terminal" />,
}));
vi.mock('../../src/components/AgentNodeView/GridNodeHeader', () => ({
  GridNodeHeader: () => <div data-testid="grid-node-header" />,
}));
vi.mock('../../src/components/AgentNodeView/nodeDrag', () => ({
  NodeDropCue: () => null,
}));
vi.mock('../../src/lib/tauri/mesh', async original => ({
  ...await original<typeof import('../../src/lib/tauri/mesh')>(),
  getMeshSetupReview: vi.fn(),
}));
vi.mock('../../src/lib/streams/meshSetupProposalStream', () => ({
  subscribeMeshSetupProposalChanges: (listener: (meshId: number) => void) => {
    listeners.push(listener);
    return () => { listeners.splice(listeners.indexOf(listener), 1); };
  },
}));

import { NodeCard } from '../../src/components/AgentNodeView/NodeCard';
import { getMeshSetupReview } from '../../src/lib/tauri/mesh';
import { __resetMeshSetupProposalStoreForTests } from '../../src/stores/meshSetupProposalStore';
import { useAgentNodeStore } from '../../src/stores/agentNodeStore';
import { useMeshStore } from '../../src/stores/meshStore';
import { useUIStore } from '../../src/stores/uiStore';
import type { AgentNode } from '../../src/types/generated/AgentNode';
import type { MeshSetupReview } from '../../src/types/generated/MeshSetupReview';

const SETUP_NODE = 5;
const OTHER_NODE = 6;
const MESH = 3;

function makeNode(id: number): AgentNode {
  return {
    id, mesh_id: MESH, name: `node-${id}`, path: '/a', branch: 'main', env: 'windows',
    provider: 'anthropic', status: 'idle', created_at: '', use_worktree: true, position: id,
  } as AgentNode;
}

function review(settings: string[]): MeshSetupReview {
  return {
    mesh_id: MESH,
    summary: 'A Python project.',
    proposed_at: '2026-12-19T22:50:05Z',
    node_id: SETUP_NODE,
    items: settings.map(setting => ({
      setting, label: setting, current: null, proposed: 'x', reason: 'because', unchanged: false, problem: null,
    })),
  };
}

function reviewWithUnappliableRows(): MeshSetupReview {
  const base = review(['build_command', 'run_command', 'worktree_directory']);
  return {
    ...base,
    items: [
      base.items[0],
      { ...base.items[1], unchanged: true },
      { ...base.items[2], problem: 'the directory is in another environment' },
    ],
  };
}

function banner(nodeId: number): HTMLElement | null {
  return document.querySelector<HTMLElement>(`[data-node-card-id="${nodeId}"] [data-mesh-setup-proposal-banner]`);
}

function renderCards(activeNodeId = SETUP_NODE) {
  seedAgentNodes([makeNode(SETUP_NODE), makeNode(OTHER_NODE)], activeNodeId);
  render(<>
    <NodeCard nodeId={SETUP_NODE} isActive onActivate={vi.fn()} />
    <NodeCard nodeId={OTHER_NODE} isActive={false} onActivate={vi.fn()} />
  </>);
}

function proposalChanged(meshId: number) {
  act(() => { [...listeners].forEach(listener => listener(meshId)); });
}

describe('NodeCard Mesh Setup proposal banner', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    listeners.length = 0;
    __resetMeshSetupProposalStoreForTests();
    useAgentNodeStore.setState({ nodesById: {}, nodeIds: [], activeNodeId: null, semanticTurns: {} });
    useUIStore.setState({ probeOpen: false, probeTab: 'files', pendingProjectSettingsView: null, viewMode: 'mesh' });
    useMeshStore.setState({ selectedMeshId: MESH });
  });

  it('shows the pending change count on the proposing node only, with one review read for the Mesh', async () => {
    vi.mocked(getMeshSetupReview).mockResolvedValue(review(['worktree_environment', 'custom_commands']));
    renderCards();

    await waitFor(() => expect(banner(SETUP_NODE)).not.toBeNull());
    expect(banner(SETUP_NODE)!.textContent).toContain('2 proposed settings changes are waiting for your review');
    expect(banner(OTHER_NODE)).toBeNull();
    expect(getMeshSetupReview).toHaveBeenCalledTimes(1);
    expect(getMeshSetupReview).toHaveBeenCalledWith(MESH);
  });

  it('words a single change in the singular', async () => {
    vi.mocked(getMeshSetupReview).mockResolvedValue(review(['build_command']));
    renderCards();

    await waitFor(() => expect(banner(SETUP_NODE)).not.toBeNull());
    expect(banner(SETUP_NODE)!.textContent).toContain('1 proposed settings change is waiting for your review');
  });

  it('counts only the changes that can still be applied', async () => {
    vi.mocked(getMeshSetupReview).mockResolvedValue(reviewWithUnappliableRows());
    renderCards();

    await waitFor(() => expect(banner(SETUP_NODE)).not.toBeNull());
    expect(banner(SETUP_NODE)!.textContent).toContain('1 proposed settings change is waiting for your review');
  });

  it('opens the settings of the node\'s Mesh from the Pinned grid when another Mesh is selected', async () => {
    vi.mocked(getMeshSetupReview).mockResolvedValue(review(['build_command']));
    useUIStore.setState({ viewMode: 'pinned' });
    useMeshStore.setState({ selectedMeshId: 9 });
    renderCards();
    await waitFor(() => expect(banner(SETUP_NODE)).not.toBeNull());

    fireEvent.click(screen.getByRole('button', { name: 'Review changes' }));

    expect(useMeshStore.getState().selectedMeshId).toBe(MESH);
    expect(useUIStore.getState().viewMode).toBe('pinned');
    expect(useUIStore.getState().pendingProjectSettingsView).toBe('general');
  });

  it('opens Project settings on General and focuses the proposing node', async () => {
    vi.mocked(getMeshSetupReview).mockResolvedValue(review(['build_command']));
    renderCards(OTHER_NODE);
    await waitFor(() => expect(banner(SETUP_NODE)).not.toBeNull());

    fireEvent.click(screen.getByRole('button', { name: 'Review changes' }));

    const ui = useUIStore.getState();
    expect(ui.probeOpen).toBe(true);
    expect(ui.probeTab).toBe('properties');
    expect(ui.pendingProjectSettingsView).toBe('general');
    expect(useAgentNodeStore.getState().activeNodeId).toBe(SETUP_NODE);
  });

  it('appears when a proposal is saved and leaves when it is applied or dismissed', async () => {
    vi.mocked(getMeshSetupReview).mockResolvedValue(null);
    renderCards();
    await waitFor(() => expect(getMeshSetupReview).toHaveBeenCalledTimes(1));
    expect(banner(SETUP_NODE)).toBeNull();

    proposalChanged(99);
    expect(getMeshSetupReview).toHaveBeenCalledTimes(1);

    vi.mocked(getMeshSetupReview).mockResolvedValue(review(['build_command', 'run_command']));
    proposalChanged(MESH);
    await waitFor(() => expect(banner(SETUP_NODE)).not.toBeNull());

    vi.mocked(getMeshSetupReview).mockResolvedValue(null);
    proposalChanged(MESH);
    await waitFor(() => expect(banner(SETUP_NODE)).toBeNull());
  });
});
