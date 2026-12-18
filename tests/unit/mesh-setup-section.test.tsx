import { beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MeshSetupSection } from '../../src/components/Probe/MeshSetupSection';
import { formatSetupValue } from '../../src/lib/meshSetupFormat';
import { startMeshSetup } from '../../src/components/Prompts/startMeshSetup';
import { BUILT_IN_PROMPTS, MESH_SETUP_PROMPT_ID } from '../../src/lib/promptLibrary';
import { getDefaultProvider } from '../../src/lib/tauri/provider';
import { useAgentNodeStore } from '../../src/stores/agentNodeStore';
import type { AgentNode } from '../../src/types/generated/AgentNode';
import * as meshApi from '../../src/lib/tauri/mesh';
import { useMeshStore } from '../../src/stores/meshStore';
import { useMeshSettingsStore } from '../../src/stores/meshSettingsStore';
import type { Mesh } from '../../src/types/generated/Mesh';
import type { MeshSetupReview } from '../../src/types/generated/MeshSetupReview';
import type { SpawnOption } from '../../src/lib/groups';

const listeners: Array<(meshId: number) => void> = [];

vi.mock('../../src/lib/tauri/mesh', async original => ({
  ...await original<typeof import('../../src/lib/tauri/mesh')>(),
  getMeshSetupReview: vi.fn(),
  applyMeshSetupProposal: vi.fn(),
  discardMeshSetupProposal: vi.fn(),
  armMeshSetupNode: vi.fn(),
}));
vi.mock('../../src/lib/tauri/provider', async original => ({
  ...await original<typeof import('../../src/lib/tauri/provider')>(),
  getDefaultProvider: vi.fn(),
}));
vi.mock('../../src/lib/streams/meshSetupProposalStream', () => ({
  subscribeMeshSetupProposalChanges: (listener: (meshId: number) => void) => {
    listeners.push(listener);
    return () => { listeners.splice(listeners.indexOf(listener), 1); };
  },
}));
vi.mock('../../src/components/Prompts/PromptSpawnButton', () => ({
  PromptSpawnButton: ({ name }: { name: string }) => <button type="button">Spawn {name}</button>,
}));

const MESH = { id: 3, name: 'shop', path: 'C:/src/shop', use_worktree: true } as Mesh;
const PROVIDERS = [{ id: 'claude', harness_id: 'claude' }] as SpawnOption[];

const REVIEW: MeshSetupReview = {
  mesh_id: 3,
  summary: 'A Vite app with a Compose database.',
  proposed_at: '2026-12-17T00:00:00Z',
  node_id: null,
  items: [
    { setting: 'build_command', label: 'Build command', current: null, proposed: 'npm run build', reason: 'package.json build script', unchanged: false, problem: null },
    { setting: 'run_command', label: 'Run command', current: 'npm start', proposed: 'npm run dev', reason: 'dev script serves the app', unchanged: false, problem: null },
    { setting: 'worktree_directory', label: 'Worktree directory', current: null, proposed: '/home/me/wt', reason: 'outside the repo', unchanged: false, problem: 'the directory is in another environment' },
  ],
};

beforeEach(() => {
  vi.clearAllMocks();
  listeners.length = 0;
  useMeshStore.setState({ meshes: [MESH], meshesById: new Map([[MESH.id, MESH]]), refreshMeshes: vi.fn().mockResolvedValue(undefined) });
  useMeshSettingsStore.setState({ load: vi.fn().mockResolvedValue(undefined) });
  vi.mocked(meshApi.getMeshSetupReview).mockResolvedValue(REVIEW);
});

function item(setting: string) {
  return document.querySelector<HTMLElement>(`[data-setting="${setting}"]`)!;
}

describe('Mesh Setup review in Project settings', () => {
  it('shows each change with its current value, proposal and reason, preselecting only the applicable ones', async () => {
    render(<MeshSetupSection mesh={MESH} providers={PROVIDERS} />);
    await screen.findByTestId('mesh-setup-proposal');
    expect(screen.getByText('A Vite app with a Compose database.')).toBeTruthy();
    const run = within(item('run_command'));
    expect(run.getByText('npm start')).toBeTruthy();
    expect(run.getByText('npm run dev')).toBeTruthy();
    expect(run.getByText('dev script serves the app')).toBeTruthy();
    expect((run.getByRole('checkbox') as HTMLInputElement).checked).toBe(true);
    const directory = within(item('worktree_directory'));
    const blocked = directory.getByRole('checkbox') as HTMLInputElement;
    expect(blocked.checked).toBe(false);
    expect(blocked.disabled).toBe(true);
    expect(directory.getByText(/Cannot apply: the directory is in another environment/)).toBeTruthy();
  });

  it('applies the selected changes, reports a failure and refreshes the settings', async () => {
    vi.mocked(meshApi.applyMeshSetupProposal).mockResolvedValue({
      applied: ['build_command'],
      failed: [{ setting: 'run_command', error: 'the disk is full' }],
      review: { ...REVIEW, items: REVIEW.items.slice(1) },
    });
    render(<MeshSetupSection mesh={MESH} providers={PROVIDERS} />);
    await screen.findByTestId('mesh-setup-proposal');
    fireEvent.click(screen.getByRole('button', { name: 'Apply 2 selected' }));
    await waitFor(() => expect(meshApi.applyMeshSetupProposal).toHaveBeenCalledWith(3, REVIEW.proposed_at, ['build_command', 'run_command']));
    expect(await screen.findByText('Applied 1 change.')).toBeTruthy();
    expect(screen.getByRole('alert').textContent).toBe('run_command: the disk is full');
    await waitFor(() => expect(useMeshSettingsStore.getState().load).toHaveBeenCalledWith({ meshId: 3, meshPath: MESH.path, fallbackName: MESH.name }));
    expect(useMeshStore.getState().refreshMeshes).toHaveBeenCalled();
    expect(item('build_command')).toBeNull();
  });

  it('applies only what stays selected and dismisses the rest', async () => {
    vi.mocked(meshApi.applyMeshSetupProposal).mockResolvedValue({ applied: ['run_command'], failed: [], review: null });
    vi.mocked(meshApi.discardMeshSetupProposal).mockResolvedValue(null);
    render(<MeshSetupSection mesh={MESH} providers={PROVIDERS} />);
    await screen.findByTestId('mesh-setup-proposal');
    fireEvent.click(within(item('build_command')).getByRole('checkbox'));
    fireEvent.click(screen.getByRole('button', { name: 'Apply 1 selected' }));
    await waitFor(() => expect(meshApi.applyMeshSetupProposal).toHaveBeenCalledWith(3, REVIEW.proposed_at, ['run_command']));
    await waitFor(() => expect(screen.queryByTestId('mesh-setup-proposal')).toBeNull());
  });

  it('dismisses the whole proposal', async () => {
    vi.mocked(meshApi.discardMeshSetupProposal).mockResolvedValue(null);
    render(<MeshSetupSection mesh={MESH} providers={PROVIDERS} />);
    await screen.findByTestId('mesh-setup-proposal');
    fireEvent.click(screen.getByRole('button', { name: 'Dismiss proposal' }));
    await waitFor(() => expect(meshApi.discardMeshSetupProposal).toHaveBeenCalledWith(3, REVIEW.proposed_at, null));
    await waitFor(() => expect(screen.queryByTestId('mesh-setup-proposal')).toBeNull());
  });

  it('shows the newest proposal when an older load answers last', async () => {
    const older = { resolve: (_: MeshSetupReview | null) => undefined as void };
    const NEWER: MeshSetupReview = { ...REVIEW, proposed_at: '2026-12-17T01:00:00Z', summary: 'Newer proposal' };
    vi.mocked(meshApi.getMeshSetupReview)
      .mockImplementationOnce(() => new Promise(resolve => { older.resolve = resolve; }))
      .mockResolvedValueOnce(NEWER);
    render(<MeshSetupSection mesh={MESH} providers={PROVIDERS} />);
    act(() => { listeners.forEach(listener => listener(3)); });
    await screen.findByText('Newer proposal');
    await act(async () => { older.resolve(REVIEW); });
    expect(screen.getByText('Newer proposal')).toBeTruthy();
    expect(screen.queryByText(REVIEW.summary)).toBeNull();
  });

  it('shows the newer proposal when the one on screen was replaced before Apply', async () => {
    const NEWER: MeshSetupReview = { ...REVIEW, proposed_at: '2026-12-17T01:00:00Z', summary: 'Newer proposal' };
    vi.mocked(meshApi.getMeshSetupReview).mockResolvedValueOnce(REVIEW).mockResolvedValue(NEWER);
    vi.mocked(meshApi.applyMeshSetupProposal).mockRejectedValue(
      'The setup proposal changed after you opened it. Review the new proposal, then apply or dismiss it.');
    render(<MeshSetupSection mesh={MESH} providers={PROVIDERS} />);
    await screen.findByTestId('mesh-setup-proposal');
    fireEvent.click(screen.getByRole('button', { name: 'Apply 2 selected' }));
    expect(await screen.findByText('Newer proposal')).toBeTruthy();
    expect(screen.getByRole('alert').textContent).toMatch(/changed after you opened it/);
    expect(useMeshSettingsStore.getState().load).not.toHaveBeenCalled();
  });

  it('reloads when the setup agent saves a proposal for this Mesh only', async () => {
    vi.mocked(meshApi.getMeshSetupReview).mockResolvedValueOnce(null).mockResolvedValue(REVIEW);
    render(<MeshSetupSection mesh={MESH} providers={PROVIDERS} />);
    await waitFor(() => expect(meshApi.getMeshSetupReview).toHaveBeenCalledTimes(1));
    expect(screen.queryByTestId('mesh-setup-proposal')).toBeNull();
    act(() => { listeners.forEach(listener => listener(99)); });
    expect(meshApi.getMeshSetupReview).toHaveBeenCalledTimes(1);
    act(() => { listeners.forEach(listener => listener(3)); });
    await screen.findByTestId('mesh-setup-proposal');
  });
});

describe('formatSetupValue', () => {
  it('renders each setting kind as readable lines', () => {
    expect(formatSetupValue('build_command', null)).toEqual(['Not set']);
    expect(formatSetupValue('build_command', '')).toEqual(['Not set']);
    expect(formatSetupValue('use_worktree', false)).toEqual(['Off']);
    expect(formatSetupValue('pre_spawn_pool_size', 0)).toEqual(['0']);
    expect(formatSetupValue('custom_commands', [])).toEqual(['None']);
    expect(formatSetupValue('custom_commands', [{ name: 'Test', command: 'npm test' }])).toEqual(['Test: npm test']);
    expect(formatSetupValue('worktree_environment', { setup_command: 'npm ci', variables: [{ name: 'PORT', value: '{port}' }] }))
      .toEqual(['Setup command: npm ci', 'PORT={port}']);
    expect(formatSetupValue('worktree_environment', { setup_command: null, variables: [] })).toEqual(['Setup command: Not set']);
  });
});

describe('startMeshSetup', () => {
  it('creates the node with the setup prompt, grants it setup access, then starts it', async () => {
    const order: string[] = [];
    const node = { id: 51, mesh_id: 3, name: 'setup', provider: 'claude', status: 'idle' } as AgentNode;
    const body = BUILT_IN_PROMPTS.find(prompt => prompt.id === MESH_SETUP_PROMPT_ID)!.body;
    const createAgentNode = vi.fn(async () => { order.push('create'); return node; });
    const spawnAgent = vi.fn(async () => { order.push('spawn'); });
    useAgentNodeStore.setState({ createAgentNode, spawnAgent } as never);
    vi.mocked(getDefaultProvider).mockResolvedValue('claude');
    vi.mocked(meshApi.armMeshSetupNode).mockImplementation(async () => { order.push('arm'); });

    await startMeshSetup(MESH);

    expect(getDefaultProvider).toHaveBeenCalledWith(3);
    expect(createAgentNode).toHaveBeenCalledWith(3, MESH.name, MESH.path, 'main', 'claude', true, undefined, body, undefined);
    expect(meshApi.armMeshSetupNode).toHaveBeenCalledWith(51);
    expect(spawnAgent).toHaveBeenCalledWith(51, 'claude', { prefill: body });
    expect(order).toEqual(['create', 'arm', 'spawn']);
  });

  it('removes the new node instead of starting it when setup access cannot be granted', async () => {
    const node = { id: 52, mesh_id: 3, name: 'setup', provider: 'codex', status: 'idle' } as AgentNode;
    const spawnAgent = vi.fn();
    const deleteAgentNode = vi.fn(async () => undefined);
    useAgentNodeStore.setState({ createAgentNode: vi.fn(async () => node), spawnAgent, deleteAgentNode } as never);
    vi.mocked(meshApi.armMeshSetupNode).mockRejectedValue(new Error('Agent node 52 not found'));

    await expect(startMeshSetup(MESH, { providerId: 'codex' })).rejects.toThrow('Agent node 52 not found');
    expect(getDefaultProvider).not.toHaveBeenCalled();
    expect(spawnAgent).not.toHaveBeenCalled();
    expect(deleteAgentNode).toHaveBeenCalledWith(52);
  });
});
