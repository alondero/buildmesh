import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MeshChat } from '../../src/components/Mesh/MeshChat';
import { useMeshStore } from '../../src/stores/meshStore';
import { useCompanionStore } from '../../src/stores/companionStore';
import { postMessage, updateComposer, useMeshRooms, watchMeshRooms } from '../../src/stores/meshRoomStore';
import { respondCompanionConfirmation } from '../../src/lib/tauri/companion';
import { useUIStore } from '../../src/stores/uiStore';
import { seedAgentNodes } from './helpers/seedAgentNodes';
import { makeAgentNode } from './helpers/makeAgentNode';
import { createFakeRoomBackend, type FakeRoomBackend } from './helpers/fakeRoomBackend';
import type { Mesh } from '../../src/types/generated/Mesh';
import type { CompanionTask } from '../../src/types/generated/CompanionTask';
import type { RoomAction } from '../../src/types/generated/RoomAction';
import type { RoomMessage } from '../../src/types/generated/RoomMessage';
import type { RoomRecipient } from '../../src/types/generated/RoomRecipient';

const room = vi.hoisted(() => ({ backend: null as FakeRoomBackend | null }));
vi.mock('../../src/lib/tauri/meshRoom', () => ({
  listRoomMessages: (meshId: number) => room.backend!.listRoomMessages(meshId),
  postRoomMessage: (meshId: number, message: RoomMessage, replace: boolean, dropIds: string[]) =>
    room.backend!.postRoomMessage(meshId, message, replace, dropIds),
  sendRoomMessage: (meshId: number, text: string, recipients: RoomRecipient[]) => room.backend!.sendRoomMessage(meshId, text, recipients),
}));
vi.mock('../../src/lib/tauri/eventListen', async importOriginal => ({
  ...(await importOriginal<typeof import('../../src/lib/tauri/eventListen')>()),
  listen: (event: string, handler: (event: { payload: unknown }) => void) =>
    room.backend ? room.backend.listen(event, handler) : Promise.resolve(() => {}),
}));
vi.mock('../../src/lib/tauri/agentNode', async importOriginal => ({
  ...(await importOriginal<typeof import('../../src/lib/tauri/agentNode')>()),
  getNodeGlance: vi.fn(async () => ({ transcript: null, observed_at_ms: 0 })),
}));
vi.mock('../../src/lib/tauri/github', async importOriginal => ({
  ...(await importOriginal<typeof import('../../src/lib/tauri/github')>()),
  getOpenPrForNode: vi.fn(async () => ({ pr: null, remote_state: 'github' })),
}));
vi.mock('../../src/lib/tauri/companion', () => ({
  getCompanionTask: vi.fn(async () => null),
  executeCompanionPrompt: vi.fn(),
  cancelCompanionTask: vi.fn(async () => {}),
  respondCompanionConfirmation: vi.fn(async () => {}),
}));

const mesh: Mesh = {
  id: 1, name: 'buildmesh', path: '/repo/buildmesh', layout: 'grid', position: 0, created_at: '2026-01-01',
  build_command: null, run_command: null, model: null, effort: null, use_worktree: false, worktree_mode: null,
  default_provider: null, base_ref: 'main', scratchpad: '', sandbox: false, pre_spawn_pool_size: 0, color: null,
  root_build_command: null, root_run_command: null, circuit_run_capacity: 2, worktree_directory: null,
};

let stopWatching: () => void = () => {};

const confirming = (overrides: Partial<CompanionTask> = {}): CompanionTask => ({
  id: 'task-1', generation: 1, revision: 4, prompt: 'create an issue for the flaky retention test', status: 'confirming', steps: [],
  confirmation: 'Create a GitHub issue in octo/repo', response: null, error: null, navigation: null, mesh_id: 1, ...overrides,
});

const issue = (overrides: Partial<RoomAction> = {}): RoomAction => ({
  kind: 'create_issue', state: 'proposed', taskId: 'task-1', summary: 'Create a GitHub issue in octo/repo',
  fields: [{ label: 'Title', value: 'Retention test is flaky' }, { label: 'Body', value: 'It fails under load.\nSeen three times today.' }],
  results: [], ...overrides,
});

const card = (action: RoomAction, id = 'action/task-1/2'): RoomMessage => ({
  id, at: 1_000, author: 'Companion', kind: 'assistant', text: action.summary, action,
});

async function show(action: RoomAction, task: CompanionTask | null, id?: string) {
  await room.backend!.postRoomMessage(1, card(action, id), true, []);
  useCompanionStore.setState({ task });
  render(<MeshChat />);
  return screen.findByTestId(`chat-action-${id ?? 'action/task-1/2'}`);
}

beforeEach(() => {
  localStorage.clear();
  room.backend = createFakeRoomBackend();
  vi.mocked(respondCompanionConfirmation).mockClear();
  useMeshStore.setState({ meshes: [mesh], meshesById: new Map([[1, mesh]]), selectedMeshId: 1 });
  useCompanionStore.setState({ task: null, visible: false, starting: false, error: null });
  useMeshRooms.setState({ rooms: {}, readAt: {}, openPrs: {} });
  updateComposer(1, { draft: '', sending: false, error: '' });
  useUIStore.setState({ viewMode: 'chat', lastNonSingleMode: 'mesh' });
  seedAgentNodes([
    makeAgentNode({ id: 2, mesh_id: 1, position: 0, name: 'fix-login', provider: 'claude' }),
    makeAgentNode({ id: 3, mesh_id: 1, position: 1, name: 'release', provider: 'codex' }),
  ]);
  Element.prototype.scrollIntoView = vi.fn();
  stopWatching = watchMeshRooms();
});

afterEach(() => { stopWatching(); });

describe('Companion action cards', () => {
  it('shows the drafted issue and sends the decision the user picks', async () => {
    const shown = await show(issue(), confirming());

    expect(shown.dataset.state).toBe('awaiting');
    expect(within(shown).getByText('Create a GitHub issue in octo/repo')).toBeTruthy();
    expect(within(shown).getByText('Retention test is flaky')).toBeTruthy();
    expect(within(shown).getByText(/It fails under load\.\s+Seen three times today\./)).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Confirm action' })).toBeNull();
    expect(screen.getByRole('status').textContent).toContain('Waiting for you to confirm or cancel');

    fireEvent.click(within(shown).getByRole('button', { name: 'Confirm: Create a GitHub issue in octo/repo' }));
    await waitFor(() => expect(respondCompanionConfirmation).toHaveBeenCalledWith('task-1', 4, true));

    fireEvent.click(within(shown).getByRole('button', { name: 'Cancel: Create a GitHub issue in octo/repo' }));
    await waitFor(() => expect(respondCompanionConfirmation).toHaveBeenLastCalledWith('task-1', 4, false));
  });

  it('replaces the proposal with a link to the issue once it is created', async () => {
    const shown = await show(issue(), confirming());
    expect(shown.dataset.state).toBe('awaiting');
    const created = issue({
      state: 'succeeded',
      results: [{ label: 'Issue #12: Retention test is flaky', url: 'https://github.com/octo/repo/issues/12' }],
    });

    await act(async () => {
      useCompanionStore.setState({ task: confirming({ status: 'running', confirmation: null, revision: 6 }) });
      await room.backend!.postRoomMessage(1, card(created), true, []);
    });

    await waitFor(() => expect(screen.getByTestId('chat-action-action/task-1/2').dataset.state).toBe('succeeded'));
    const settled = screen.getByTestId('chat-action-action/task-1/2');
    expect(screen.getAllByTestId('chat-action-action/task-1/2')).toHaveLength(1);
    expect(within(settled).getByText('Done')).toBeTruthy();
    const link = within(settled).getByRole('link', { name: 'Issue #12: Retention test is flaky' });
    expect(link.getAttribute('href')).toBe('https://github.com/octo/repo/issues/12');
    expect(within(settled).queryByRole('button', { name: /^Confirm/ })).toBeNull();
  });

  it('tells a cancelled action apart from a failed one', async () => {
    const cancelled = await show(issue({ state: 'cancelled' }), null);
    expect(cancelled.dataset.state).toBe('cancelled');
    expect(within(cancelled).getByText('Cancelled')).toBeTruthy();
    expect(within(cancelled).getByText('Nothing was changed.')).toBeTruthy();
    expect(within(cancelled).queryByRole('link')).toBeNull();

    await act(async () => {
      await postMessage(1, card(issue({ state: 'failed', error: 'GitHub API error 403: Resource not accessible' }), 'action/task-1/3'), { replace: true });
    });
    const failed = await screen.findByTestId('chat-action-action/task-1/3');
    expect(failed.dataset.state).toBe('failed');
    expect(within(failed).getByText('Failed')).toBeTruthy();
    expect(within(failed).getByRole('alert').textContent).toBe('GitHub API error 403: Resource not accessible');
    expect(within(failed).queryByText('Nothing was changed.')).toBeNull();
  });

  it('lists each node a message reached and the one it did not', async () => {
    const shown = await show({
      kind: 'message_nodes', state: 'partial', taskId: 'task-1', summary: 'Send a message to 2 nodes',
      fields: [{ label: 'Recipients', value: 'fix-login, release' }, { label: 'Message', value: 'Rebase and re-run.' }],
      results: [{ label: 'fix-login', nodeId: 2 }, { label: 'release', nodeId: 3, error: 'The agent is not running.' }],
    }, null);

    expect(shown.dataset.state).toBe('partial');
    const results = within(shown).getByRole('list', { name: 'Result' });
    expect(within(results).getByRole('button', { name: 'fix-login' })).toBeTruthy();
    expect(within(results).getByText('Failed: The agent is not running.')).toBeTruthy();
  });

  it('offers no decision for a proposal whose task is gone', async () => {
    const shown = await show(issue(), null);

    expect(shown.dataset.state).toBe('unanswered');
    expect(within(shown).getByText('Not run')).toBeTruthy();
    expect(within(shown).queryByRole('button', { name: /^Confirm/ })).toBeNull();
  });

  it('keeps the decision with the task that asked', async () => {
    const shown = await show(issue({ taskId: 'earlier-task' }), confirming(), 'action/earlier-task/1');

    expect(shown.dataset.state).toBe('unanswered');
    expect(within(shown).queryByRole('button', { name: /^Confirm/ })).toBeNull();
    expect(screen.getByRole('button', { name: 'Confirm action' })).toBeTruthy();
  });

  it('offers the decision only on the newest proposal of a task', async () => {
    await room.backend!.postRoomMessage(1, card(issue({ summary: 'Stop 1 node', kind: 'stop_nodes' }), 'action/task-1/1'), true, []);
    const newest = await show(issue(), confirming());
    const stale = screen.getByTestId('chat-action-action/task-1/1');

    expect(stale.dataset.state).toBe('unrecorded');
    expect(within(stale).getByText('Outcome not recorded')).toBeTruthy();
    expect(within(stale).queryByRole('button', { name: /^Confirm/ })).toBeNull();
    expect(newest.dataset.state).toBe('awaiting');
    expect(screen.getAllByRole('button', { name: /^Confirm/ })).toHaveLength(1);
  });
});
