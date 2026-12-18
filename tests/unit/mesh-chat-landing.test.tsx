import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, renderHook, screen, waitFor, within } from '@testing-library/react';
import { MeshChat } from '../../src/components/Mesh/MeshChat';
import { reportRepositoryActivity } from '../../src/components/Mesh/chat/useRoomActivity';
import { sortRoster } from '../../src/components/Mesh/chat/ChatRoster';
import { useMeshStore } from '../../src/stores/meshStore';
import { useCompanionStore } from '../../src/stores/companionStore';
import {
  markRoomRead, postMessage, reportClosedPullRequest, reportPullRequest, unreadCount, updateComposer, useMeshRooms, useUnreadCount, watchMeshRooms,
  type RoomMessage,
} from '../../src/stores/meshRoomStore';
import { resetPathInvalidatedCacheForTests } from '../../src/lib/pathInvalidatedCache';
import { useAgentNodeStore } from '../../src/stores/agentNodeStore';
import { useUIStore } from '../../src/stores/uiStore';
import { seedAgentNodes } from './helpers/seedAgentNodes';
import { makeAgentNode } from './helpers/makeAgentNode';
import { createFakeRoomBackend, type FakeRoomBackend } from './helpers/fakeRoomBackend';
import type { Mesh } from '../../src/types/generated/Mesh';
import type { AgentNode } from '../../src/types/generated/AgentNode';
import type { CompanionTask } from '../../src/types/generated/CompanionTask';
import type { RoomRecipient } from '../../src/types/generated/RoomRecipient';

const room = vi.hoisted(() => {
  const state = {
    backend: null as FakeRoomBackend | null,
    listRoomMessages: vi.fn(),
    postRoomMessage: vi.fn(),
    sendRoomMessage: vi.fn(),
    listen: vi.fn(),
  };
  state.listRoomMessages.mockImplementation((meshId: number) =>
    state.backend ? state.backend.listRoomMessages(meshId) : Promise.resolve([]));
  state.postRoomMessage.mockImplementation((meshId: number, message: RoomMessage, replace: boolean, dropIds: string[]) =>
    state.backend ? state.backend.postRoomMessage(meshId, message, replace, dropIds) : Promise.resolve({ changed: false, dropped: [] }));
  state.sendRoomMessage.mockImplementation((meshId: number, text: string, recipients: RoomRecipient[]) =>
    state.backend ? state.backend.sendRoomMessage(meshId, text, recipients) : Promise.reject(new Error('Room backend not ready')));
  state.listen.mockImplementation((event: string, handler: (event: { payload: unknown }) => void) =>
    state.backend ? state.backend.listen(event, handler) : Promise.resolve(() => {}));
  return state;
});
vi.mock('../../src/lib/tauri/meshRoom', () => ({
  listRoomMessages: room.listRoomMessages,
  postRoomMessage: room.postRoomMessage,
  sendRoomMessage: room.sendRoomMessage,
}));
vi.mock('../../src/lib/tauri/eventListen', async importOriginal => ({
  ...(await importOriginal<typeof import('../../src/lib/tauri/eventListen')>()),
  listen: room.listen,
}));
vi.mock('../../src/lib/tauri/agentNode', async importOriginal => ({
  ...(await importOriginal<typeof import('../../src/lib/tauri/agentNode')>()),
  getNodeGlance: vi.fn(async () => ({ transcript: null, observed_at_ms: 0 })),
}));
const github = vi.hoisted(() => ({ getOpenPrForNode: vi.fn(), getRepoPulls: vi.fn(), getGitHubUrlForMesh: vi.fn() }));
vi.mock('../../src/lib/tauri/github', async importOriginal => ({
  ...(await importOriginal<typeof import('../../src/lib/tauri/github')>()),
  ...github,
}));
const listCircuitsWithRuns = vi.hoisted(() => vi.fn());
vi.mock('../../src/lib/tauri/circuit', async importOriginal => ({
  ...(await importOriginal<typeof import('../../src/lib/tauri/circuit')>()),
  listCircuitsWithRuns,
}));
vi.mock('../../src/lib/tauri/companion', () => ({
  getCompanionTask: vi.fn(async () => null),
  executeCompanionPrompt: vi.fn(),
  cancelCompanionTask: vi.fn(async () => {}),
  respondCompanionConfirmation: vi.fn(async () => {}),
}));
const files = vi.hoisted(() => ({
  openInEditor: vi.fn(async () => undefined),
  readChatImage: vi.fn(),
  readChatFilePreview: vi.fn(),
  openChatFileInEditor: vi.fn(async () => undefined),
}));
const { openInEditor } = files;
vi.mock('../../src/lib/tauri/files', async importOriginal => ({
  ...(await importOriginal<typeof import('../../src/lib/tauri/files')>()),
  ...files,
}));
const openUrl = vi.hoisted(() => vi.fn(async () => undefined));
vi.mock('@tauri-apps/plugin-opener', () => ({ openUrl }));

const { sendRoomMessage } = room;
let backend: FakeRoomBackend;
let stopWatching: (() => void) | undefined;

function watch() {
  stopWatching = watchMeshRooms();
}

afterEach(() => {
  stopWatching?.();
  stopWatching = undefined;
});

const HOUR = 60 * 60_000;
const REPO = 'https://github.com/alondero/buildmesh';
const mesh: Mesh = {
  id: 1, name: 'buildmesh', path: '/repo/buildmesh', layout: 'grid', position: 0, created_at: '2026-01-01',
  build_command: null, run_command: null, model: null, effort: null, use_worktree: false, worktree_mode: null,
  default_provider: null, base_ref: 'main', scratchpad: '', sandbox: false, pre_spawn_pool_size: 0, color: null,
  root_build_command: null, root_run_command: null, circuit_run_capacity: 2, worktree_directory: null,
};

const question = (nodeId: number, timestamp: string, choices: string[] = ['Existing parser', 'New parser']): AgentNode['lifecycle'] => ({
  session_id: nodeId, provider: 'claude', kind: 'question_requested', status: 'awaiting_input', message: 'Which parser should I use?',
  provider_event: null, provider_session_id: null, completion_reason: null, transcript_path: null, timestamp,
  signal_health: 'ok', semantic_turn: null, request: { choices },
});

const nodes = (overrides: Partial<Record<number, Partial<AgentNode>>> = {}) => [
  makeAgentNode({ id: 2, mesh_id: 1, position: 0, name: 'fix-terminal-blank', provider: 'claude', path: '/repo/buildmesh/.worktrees/fix', ...overrides[2] }),
  makeAgentNode({ id: 3, mesh_id: 1, position: 1, name: 'diff-panel-refactor', provider: 'codex', ...overrides[3] }),
  makeAgentNode({ id: 4, mesh_id: 1, position: 2, name: 'shell', provider: 'terminal', status: 'idle', ...overrides[4] }),
];

const closedPull = (number: number, mergedAt: string | null, author = 'alondero') => ({
  number, title: `PR ${number}`, body: '', url: `${REPO}/pull/${number}`, state: 'closed', draft: false, head_ref: '', head_repo_owner: '',
  head_repo_clone_url: '', head_sha: '', author, mergeable: null, mergeable_state: 'unknown', checks_state: null, review_decision: null,
  ...(mergedAt ? { merged_at: mergedAt } : {}),
});

const log = () => screen.getByRole('log', { name: 'buildmesh messages' });
const inputBox = () => screen.getByRole('textbox', { name: 'Message', exact: true }) as HTMLTextAreaElement;
const roomMessages = () => useMeshRooms.getState().rooms[1]?.messages ?? [];

beforeEach(() => {
  localStorage.clear();
  resetPathInvalidatedCacheForTests();
  backend = createFakeRoomBackend();
  room.backend = backend;
  room.listRoomMessages.mockClear();
  room.postRoomMessage.mockClear();
  room.sendRoomMessage.mockClear();
  room.listen.mockClear();
  github.getOpenPrForNode.mockReset().mockResolvedValue({ pr: null, remote_state: 'github' });
  github.getRepoPulls.mockReset().mockResolvedValue({ items: [], completeness: { complete: true, reason: null }, next_cursor: null });
  github.getGitHubUrlForMesh.mockReset().mockResolvedValue(REPO);
  listCircuitsWithRuns.mockReset().mockResolvedValue([]);
  openInEditor.mockReset().mockResolvedValue(undefined);
  files.readChatImage.mockReset().mockResolvedValue({ status: 'ok', mime: 'image/png', data: btoa('png-bytes'), size: 9 });
  files.readChatFilePreview.mockReset().mockResolvedValue({ status: 'ok', content: 'line one\nline two\nline three\n', size: 29 });
  files.openChatFileInEditor.mockReset().mockResolvedValue(undefined);
  URL.createObjectURL = vi.fn(() => 'blob:buildmesh/image');
  URL.revokeObjectURL = vi.fn();
  openUrl.mockReset().mockResolvedValue(undefined);
  useMeshStore.setState({ meshes: [mesh], meshesById: new Map([[1, mesh]]), selectedMeshId: 1 });
  useCompanionStore.setState({ task: null, visible: false, starting: false, error: null });
  useMeshRooms.setState({ rooms: {}, readAt: {}, memberReadAt: {}, openPrs: {} });
  updateComposer(1, { draft: '', sending: false, error: '' });
  useUIStore.setState({ viewMode: 'chat', lastNonSingleMode: 'mesh' });
  seedAgentNodes(nodes());
  Element.prototype.scrollIntoView = vi.fn();
});

describe('room events', () => {
  it('attributes a merged pull request to the node that opened it, at the time it merged', async () => {
    await reportPullRequest(nodes()[0], { number: 42, title: 'Fix the parser', url: `${REPO}/pull/42`, draft: false,
      head_ref: 'fix', head_sha: '', head_repo_owner: '', head_repo_clone_url: '' });
    expect(useMeshRooms.getState().openPrs[2]?.number).toBe(42);

    await reportClosedPullRequest(1, { number: 42, title: 'Fix the parser', url: `${REPO}/pull/42`, author: 'alondero', mergedAt: '2026-12-14T09:30:00Z' });
    await reportClosedPullRequest(1, { number: 42, title: 'Fix the parser', url: `${REPO}/pull/42`, author: 'alondero', mergedAt: '2026-12-14T09:30:00Z' });

    const merged = roomMessages().filter(m => m.id === 'pr-merged/42');
    expect(merged).toHaveLength(1);
    expect(merged[0]).toMatchObject({ nodeId: 2, author: 'fix-terminal-blank', kind: 'node', at: Date.parse('2026-12-14T09:30:00Z'),
      pr: { number: 42, state: 'merged' } });
    expect(useMeshRooms.getState().openPrs[2]).toBeNull();
    expect(roomMessages().some(m => m.id === 'pr/2/42')).toBe(false);

    await reportPullRequest(nodes()[0], { number: 42, title: 'Fix the parser', url: `${REPO}/pull/42`, draft: false,
      head_ref: 'fix', head_sha: '', head_repo_owner: '', head_repo_clone_url: '' });
    expect(roomMessages().some(m => m.id === 'pr/2/42')).toBe(false);
  });

  it('upgrades a pull request line saved by an earlier version and credits its node with the merge', async () => {
    await postMessage(1, { id: 'pr/2/50', at: 1000, author: 'fix-terminal-blank', nodeId: 2, kind: 'node', text: 'Pull request #50 is open: Old line' });
    await reportPullRequest(nodes()[0], { number: 50, title: 'Old line', url: `${REPO}/pull/50`, draft: true,
      head_ref: 'fix', head_sha: '', head_repo_owner: '', head_repo_clone_url: '' });
    expect(roomMessages().find(m => m.id === 'pr/2/50')).toMatchObject({ at: 1000, pr: { number: 50, state: 'open', draft: true } });

    await reportPullRequest(nodes()[0], { number: 50, title: 'Old line', url: `${REPO}/pull/50`, draft: false,
      head_ref: 'fix', head_sha: '', head_repo_owner: '', head_repo_clone_url: '' });
    expect(roomMessages().filter(m => m.id === 'pr/2/50')).toMatchObject([{ at: 1000, pr: { draft: false } }]);

    await postMessage(1, { id: 'pr/3/51', at: 1000, author: 'diff-panel-refactor', nodeId: 3, kind: 'node', text: 'Pull request #51 is open: Never upgraded' });
    await reportClosedPullRequest(1, { number: 51, title: 'Never upgraded', url: `${REPO}/pull/51`, author: 'alondero', mergedAt: '2026-12-14T09:30:00Z' });
    expect(roomMessages().find(m => m.id === 'pr-merged/51')).toMatchObject({ nodeId: 3, kind: 'node' });

    await postMessage(1, { id: 'pr/2/51', at: 1000, author: 'fix-terminal-blank', nodeId: 2, kind: 'node', text: 'Pull request #51 is open: Same branch' });
    await reportClosedPullRequest(1, { number: 51, title: 'Never upgraded', url: `${REPO}/pull/51`, author: 'alondero', mergedAt: '2026-12-14T09:30:00Z' });
    expect(roomMessages().map(m => m.id).filter(id => id.endsWith('/51'))).toEqual(['pr-merged/51']);
  });

  it('reports a merge nobody in the mesh opened under its GitHub author', async () => {
    await reportClosedPullRequest(1, { number: 7, title: 'Dependabot bump', url: `${REPO}/pull/7`, author: 'dependabot', mergedAt: '2026-12-14T09:30:00Z' });
    expect(roomMessages().find(m => m.id === 'pr-merged/7')).toMatchObject({ author: 'dependabot', kind: 'system', nodeId: undefined });
  });

  it('reports a pull request closed without merging only when one of the mesh\'s nodes raised it', async () => {
    await reportClosedPullRequest(1, { number: 8, title: 'Someone else', url: `${REPO}/pull/8`, author: 'stranger', mergedAt: null });
    expect(roomMessages()).toHaveLength(0);

    await reportPullRequest(nodes()[1], { number: 9, title: 'Abandoned', url: `${REPO}/pull/9`, draft: false,
      head_ref: 'x', head_sha: '', head_repo_owner: '', head_repo_clone_url: '' });
    await reportClosedPullRequest(1, { number: 9, title: 'Abandoned', url: `${REPO}/pull/9`, author: 'alondero', mergedAt: null }, 5000);
    expect(roomMessages().find(m => m.id === 'pr-closed/9')).toMatchObject({ nodeId: 3, at: 5000, pr: { state: 'closed' } });
  });

  it('records a question with the answers and the identity of the request', async () => {
    watch();
    act(() => seedAgentNodes(nodes({ 3: { status: 'awaiting_input', lifecycle: question(3, '2026-12-14T10:00:00Z') } })));
    await waitFor(() => {
      const asked = roomMessages().find(m => m.nodeId === 3 && m.event === 'question');
      expect(asked).toMatchObject({ status: 'awaiting_input', choices: ['Existing parser', 'New parser'],
        requestKey: 'question_requested@2026-12-14T10:00:00Z', text: 'Which parser should I use?\n- Existing parser\n- New parser' });
    });
    await waitFor(() => expect(roomMessages().find(m => m.nodeId === 2)).toMatchObject({ event: 'status', status: 'running' }));
  });

  it('counts unread news, not status lines or the user\'s own messages, and nothing before the first visit', () => {
    const messages: RoomMessage[] = [
      { id: 'a', at: 10, author: 'n', nodeId: 2, kind: 'node', event: 'transcript', text: 'old' },
      { id: 'status/2/x/running', at: 30, author: 'n', nodeId: 2, kind: 'node', event: 'status', text: 'Running' },
      { id: 'u', at: 31, author: 'You', kind: 'user', text: 'mine' },
      { id: 'b', at: 32, author: 'n', nodeId: 2, kind: 'node', event: 'transcript', text: 'new' },
      { id: 'pr-merged/1', at: 33, author: 'n', kind: 'system', event: 'pr', text: 'merged' },
    ];
    expect(unreadCount(messages, undefined)).toBe(0);
    expect(unreadCount(messages, 20)).toBe(2);
    expect(unreadCount(messages, 40)).toBe(0);
  });

  it('never moves the read marker backwards and keeps it across a restart', () => {
    markRoomRead(1, 500);
    markRoomRead(1, 200);
    expect(useMeshRooms.getState().readAt[1]).toBe(500);
    expect(JSON.parse(localStorage.getItem('buildmesh.mesh-chat.read.v1') ?? '{}')).toEqual({ 1: 500 });
  });
});

describe('repository activity', () => {
  const now = Date.parse('2026-12-14T12:00:00Z');

  it('reports recent merges and finished Circuit Runs, and leaves old or running ones out', async () => {
    github.getRepoPulls.mockResolvedValue({ items: [
      closedPull(10, '2026-12-14T11:00:00Z'), closedPull(11, '2026-12-01T11:00:00Z'), closedPull(12, null),
    ], completeness: { complete: true, reason: null }, next_cursor: null });
    const run = (id: number, state: string, updated_at: string) => ({ run: { id, state, updated_at }, steps: [] });
    listCircuitsWithRuns.mockResolvedValue([{ circuit: { name: 'Issue loop' }, runs: [
      run(1, 'completed', '2026-12-14 10:00:00'), run(2, 'failed', '2026-12-14T09:00:00Z'), run(3, 'running', '2026-12-14T11:59:00Z'),
      run(4, 'completed', '2026-11-01 10:00:00'),
    ] }]);

    await reportRepositoryActivity(1, () => true, now);

    expect(github.getRepoPulls).toHaveBeenCalledWith(1, 'closed');
    await waitFor(() => expect(roomMessages().map(m => m.id).sort()).toEqual(['circuit/1/completed', 'circuit/2/failed', 'pr-merged/10']));
    expect(roomMessages().find(m => m.id === 'circuit/1/completed')?.at).toBe(Date.parse('2026-12-14T10:00:00Z'));
  });

  it('still reports Circuit Runs for a mesh with no GitHub remote', async () => {
    github.getRepoPulls.mockRejectedValue(new Error('origin is not a GitHub repository'));
    listCircuitsWithRuns.mockResolvedValue([{ circuit: { name: 'Issue loop' }, runs: [{ run: { id: 5, state: 'completed', updated_at: '2026-12-14T11:00:00Z' }, steps: [] }] }]);
    await reportRepositoryActivity(1, () => true, now);
    await waitFor(() => expect(roomMessages().map(m => m.id)).toEqual(['circuit/5/completed']));
  });

  it('drops a result that arrives after the conversation closed', async () => {
    github.getRepoPulls.mockResolvedValue({ items: [closedPull(10, '2026-12-14T11:00:00Z')], completeness: { complete: true, reason: null }, next_cursor: null });
    await reportRepositoryActivity(1, () => false, now);
    expect(roomMessages()).toHaveLength(0);
  });
});

describe('team roster', () => {
  it('puts the node waiting on the user first, then failures, then work in progress', () => {
    const order = sortRoster([
      makeAgentNode({ id: 1, mesh_id: 1, position: 0, status: 'idle' }), makeAgentNode({ id: 2, mesh_id: 1, position: 1, status: 'running' }),
      makeAgentNode({ id: 3, mesh_id: 1, position: 2, status: 'error' }), makeAgentNode({ id: 4, mesh_id: 1, position: 3, status: 'awaiting_input' }),
    ]).map(node => node.id);
    expect(order).toEqual([4, 3, 2, 1]);
  });

  it('shows each node with what it last said and its open pull request', async () => {
    github.getOpenPrForNode.mockImplementation(async (nodeId: number) => ({ remote_state: 'github',
      pr: nodeId === 2 ? { number: 42, title: 'Fix the parser', url: `${REPO}/pull/42`, draft: false, head_ref: '', head_sha: '', head_repo_owner: '', head_repo_clone_url: '' } : null }));
    render(<MeshChat />);
    await act(async () => {
      await postMessage(1, { id: 'transcript/2/a', at: Date.now(), author: 'fix-terminal-blank', nodeId: 2, kind: 'node', event: 'transcript', text: '## Done\nRepainted the terminal.' });
    });
    const team = screen.getByRole('complementary', { name: 'Mesh team' });
    const row = within(team).getByTestId('chat-roster-node-2');
    expect(within(row).getByText('Done')).toBeTruthy();
    expect((await within(row).findByRole('link', { name: /PR #42/ })).getAttribute('href')).toBe(`${REPO}/pull/42`);
    expect(within(team).queryByRole('button', { name: 'Conversation with shell' })).toBeNull();
    const shellRow = within(team).getByTestId('chat-roster-node-4');
    expect(within(shellRow).getByText('Terminal')).toBeTruthy();
    expect(within(shellRow).getByText(', cannot receive messages.')).toBeTruthy();
    expect(within(shellRow).getByRole('button', { name: 'Open shell terminal' })).toBeTruthy();
    expect(shellRow.querySelector('[title]')?.getAttribute('title')).toContain('Terminal nodes cannot receive messages.');
  });

  it('shows unread counts per member and clears each when that member conversation is read', async () => {
    markRoomRead(1, 1000);
    render(<MeshChat />);
    const team = screen.getByRole('complementary', { name: 'Mesh team' });
    const scroller = log();
    Object.defineProperties(scroller, {
      scrollHeight: { configurable: true, value: 2000 }, clientHeight: { configurable: true, value: 400 },
      scrollTop: { configurable: true, writable: true, value: 0 },
    });
    fireEvent.scroll(scroller);
    await act(async () => {
      const at = Date.now();
      await postMessage(1, { id: 'n2-new', at, author: 'fix-terminal-blank', nodeId: 2, kind: 'node', event: 'transcript', text: 'New from node 2' });
      await postMessage(1, { id: 'n3-new', at: at + 1, author: 'diff-panel-refactor', nodeId: 3, kind: 'node', event: 'transcript', text: 'New from node 3' });
      await postMessage(1, { id: 'companion-new', at: at + 2, author: 'Companion', kind: 'assistant', text: 'Companion update' });
    });
    expect(within(team).getByTestId('chat-roster-unread-2').textContent).toBe('1');
    expect(within(team).getByTestId('chat-roster-unread-3').textContent).toBe('1');
    expect(within(team).getByTestId('chat-roster-unread-companion').textContent).toBe('1');
    expect(within(team).getByRole('button', { name: 'Conversation with fix-terminal-blank, 1 unread' })).toBeTruthy();

    fireEvent.click(within(team).getByRole('button', { name: 'Conversation with fix-terminal-blank, 1 unread' }));
    scroller.scrollTop = 1600;
    fireEvent.scroll(scroller);
    await waitFor(() => expect(within(team).queryByTestId('chat-roster-unread-2')).toBeNull());
    expect(within(team).getByTestId('chat-roster-unread-3').textContent).toBe('1');
    expect(within(team).getByTestId('chat-roster-unread-companion').textContent).toBe('1');

    fireEvent.click(within(team).getByRole('button', { name: 'Conversation with diff-panel-refactor, 1 unread' }));
    await waitFor(() => expect(within(team).queryByTestId('chat-roster-unread-3')).toBeNull());
    expect(within(team).getByTestId('chat-roster-unread-companion').textContent).toBe('1');

    fireEvent.click(within(team).getByRole('button', { name: 'Conversation with Companion, 1 unread' }));
    await waitFor(() => expect(within(team).queryByTestId('chat-roster-unread-companion')).toBeNull());
  });

  it('opens the node conversation with the sent message and reply after sending from Needs you', async () => {
    watch();
    render(<MeshChat />);
    fireEvent.click(screen.getByRole('tab', { name: /Needs you/ }));
    expect(screen.getByRole('tab', { name: /Needs you/ }).getAttribute('aria-selected')).toBe('true');
    fireEvent.change(inputBox(), { target: { value: '@diff-panel-refactor answer please' } });
    fireEvent.click(screen.getByRole('button', { name: 'Send' }));
    await waitFor(() => expect(sendRoomMessage).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(screen.getByRole('tab', { name: 'diff-panel-refactor' }).getAttribute('aria-selected')).toBe('true'));
    expect(within(log()).getByText('answer please')).toBeTruthy();
    await act(async () => {
      await postMessage(1, { id: 'node-reply', at: Date.now() + 1, author: 'diff-panel-refactor', nodeId: 3, kind: 'node', text: 'Reply in the node conversation' });
    });
    expect(within(log()).getByText('Reply in the node conversation')).toBeTruthy();
  });

  it('opens Companion with the sent message and reply after sending from Pull requests, and returns to Activity for a fan-out', async () => {
    watch();
    backend.setCompanion({ response: 'All six nodes are on track.' });
    render(<MeshChat />);
    fireEvent.click(screen.getByRole('tab', { name: 'Pull requests' }));
    fireEvent.change(inputBox(), { target: { value: 'How is the fleet?' } });
    fireEvent.click(screen.getByRole('button', { name: 'Send' }));
    await waitFor(() => expect(sendRoomMessage).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(screen.getByRole('tab', { name: 'Companion' }).getAttribute('aria-selected')).toBe('true'));
    expect(within(log()).getByText('How is the fleet?')).toBeTruthy();
    expect(await within(log()).findByText('All six nodes are on track.')).toBeTruthy();

    fireEvent.click(screen.getByRole('tab', { name: /Needs you/ }));
    fireEvent.change(inputBox(), { target: { value: '@fix-terminal-blank @diff-panel-refactor sync up' } });
    fireEvent.click(screen.getByRole('button', { name: 'Send' }));
    await waitFor(() => expect(sendRoomMessage).toHaveBeenCalledTimes(2));
    await waitFor(() => expect(screen.getByRole('tab', { name: 'Activity' }).getAttribute('aria-selected')).toBe('true'));
    expect(within(log()).getAllByText('sync up')).toHaveLength(2);
  });

  it('narrows the conversation to a member and sends untagged messages to them', async () => {
    watch();
    render(<MeshChat />);
    await act(async () => {
      await postMessage(1, { id: 'a', at: Date.now() - 2000, author: 'fix-terminal-blank', nodeId: 2, kind: 'node', text: 'From the terminal fix' });
      await postMessage(1, { id: 'b', at: Date.now() - 1000, author: 'diff-panel-refactor', nodeId: 3, kind: 'node', text: 'From the diff panel' });
    });
    fireEvent.click(screen.getByRole('button', { name: 'Conversation with fix-terminal-blank' }));

    expect(within(log()).getByText('From the terminal fix')).toBeTruthy();
    expect(within(log()).queryByText('From the diff panel')).toBeNull();
    expect(screen.getByRole('tab', { name: 'fix-terminal-blank' }).getAttribute('aria-selected')).toBe('true');

    fireEvent.change(inputBox(), { target: { value: 'Ship it.' } });
    fireEvent.click(screen.getByRole('button', { name: 'Send' }));
    await waitFor(() => expect(sendRoomMessage).toHaveBeenCalledTimes(1));
    expect(sendRoomMessage).toHaveBeenCalledWith(1, 'Ship it.', [{ kind: 'node', nodeId: 2 }]);
    expect(await within(log()).findByText('Ship it.')).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: 'Close conversation with fix-terminal-blank' }));
    expect(within(log()).getByText('From the diff panel')).toBeTruthy();
  });

  it('still routes an explicit tag away from the open member', async () => {
    render(<MeshChat />);
    fireEvent.click(screen.getByRole('button', { name: 'Conversation with fix-terminal-blank' }));
    fireEvent.change(inputBox(), { target: { value: '@diff-panel-refactor rebase please' } });
    fireEvent.click(screen.getByRole('button', { name: 'Send' }));
    await waitFor(() => expect(sendRoomMessage).toHaveBeenCalledTimes(1));
    expect(sendRoomMessage).toHaveBeenCalledWith(1, 'rebase please', [{ kind: 'node', nodeId: 3 }]);
  });

  it('returns to all activity when the open member is archived', () => {
    render(<MeshChat />);
    fireEvent.click(screen.getByRole('button', { name: 'Conversation with diff-panel-refactor' }));
    act(() => seedAgentNodes(nodes({ 3: { status: 'archived' } })));
    expect(screen.getByRole('tab', { name: 'Activity' }).getAttribute('aria-selected')).toBe('true');
    expect(screen.queryByRole('button', { name: 'Conversation with diff-panel-refactor' })).toBeNull();
  });
});

describe('questions', () => {
  function askQuestion(timestamp = '2026-12-14T10:00:00Z') {
    act(() => seedAgentNodes(nodes({ 3: { status: 'awaiting_input', lifecycle: question(3, timestamp) } })));
  }

  it('drafts a listed choice as a reply to the asking node instead of sending it', async () => {
    watch();
    render(<MeshChat />);
    askQuestion();
    const card = await within(log()).findByTestId('chat-question-3');
    expect(within(card).getByText('needs an answer')).toBeTruthy();
    fireEvent.click(within(card).getByRole('button', { name: 'New parser' }));
    const box = inputBox() as HTMLTextAreaElement;
    expect(box.value).toMatch(/^@\S+ New parser$/);
    expect(sendRoomMessage).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'Send' }));
    await waitFor(() => expect(sendRoomMessage).toHaveBeenCalledTimes(1));
    expect(sendRoomMessage).toHaveBeenCalledWith(1, 'New parser', [{ kind: 'node', nodeId: 3 }]);
  });

  it('drafts an answer containing another node tag as literal text and addresses only the asking node', async () => {
    watch();
    render(<MeshChat />);
    act(() => seedAgentNodes(nodes({ 3: { status: 'awaiting_input', lifecycle: question(3, '2026-12-14T10:00:00Z', ['Use @fix-terminal-blank']) } })));
    const card = await within(log()).findByTestId('chat-question-3');
    fireEvent.click(within(card).getByRole('button', { name: 'Use @fix-terminal-blank' }));
    const box = inputBox() as HTMLTextAreaElement;
    expect(box.value).toBe('@diff-panel-refactor Use \\@fix-terminal-blank');
    fireEvent.click(screen.getByRole('button', { name: 'Send' }));
    await waitFor(() => expect(sendRoomMessage).toHaveBeenCalledTimes(1));
    expect(sendRoomMessage).toHaveBeenCalledWith(1, 'Use @fix-terminal-blank', [{ kind: 'node', nodeId: 3 }]);
  });

  it('visibly links a reply to the question it answers', async () => {
    watch();
    render(<MeshChat />);
    askQuestion();
    const card = await within(log()).findByTestId('chat-question-3');
    fireEvent.click(within(card).getByRole('button', { name: 'New parser' }));
    fireEvent.click(screen.getByRole('button', { name: 'Send' }));
    await waitFor(() => expect(sendRoomMessage).toHaveBeenCalledTimes(1));
    const quote = await within(log()).findByTestId('chat-reply-to-question');
    expect(quote.textContent).toContain("In reply to diff-panel-refactor's question");
    expect(quote.textContent).toContain('Which parser should I use?');
    fireEvent.click(quote);
    expect(Element.prototype.scrollIntoView).toHaveBeenCalled();
  });

  it('offers no answer buttons once the node has moved on', async () => {
    watch();
    render(<MeshChat />);
    askQuestion();
    await within(log()).findByTestId('chat-question-3');
    act(() => seedAgentNodes(nodes({ 3: { status: 'running' } })));
    const card = within(log()).getByTestId('chat-question-3');
    expect(within(card).queryByRole('button', { name: 'New parser' })).toBeNull();
    expect(within(card).getByText('New parser')).toBeTruthy();
    expect(within(card).queryByRole('button', { name: 'Open terminal' })).toBeNull();
  });

  it('keeps answer buttons off an earlier question when the node asks again', async () => {
    watch();
    render(<MeshChat />);
    askQuestion('2026-12-14T10:00:00Z');
    await within(log()).findByTestId('chat-question-3');
    act(() => seedAgentNodes(nodes({ 3: { status: 'awaiting_input', lifecycle: question(3, '2026-12-14T10:05:00Z', ['Yes', 'No']) } })));
    await waitFor(() => expect(within(log()).getAllByTestId('chat-question-3')).toHaveLength(2));
    const cards = within(log()).getAllByTestId('chat-question-3');
    expect(within(cards[0]).queryByRole('button', { name: 'New parser' })).toBeNull();
    expect(within(cards[1]).getByRole('button', { name: 'Yes' })).toBeTruthy();
  });

  it('does not offer answers for a permission prompt', () => {
    render(<MeshChat />);
    act(() => seedAgentNodes(nodes({ 3: { status: 'awaiting_input',
      lifecycle: { ...question(3, '2026-12-14T10:00:00Z', []), kind: 'permission_requested', message: 'Run rm -rf build?' } as AgentNode['lifecycle'] } })));
    fireEvent.click(screen.getByRole('tab', { name: /Needs you/ }));
    const card = within(log()).getByTestId('chat-question-3');
    expect(within(card).getByText('needs permission')).toBeTruthy();
    expect(within(card).getByRole('button', { name: 'Open terminal' })).toBeTruthy();
    expect(within(card).queryByRole('group')).toBeNull();
  });

  it('lists every node waiting now in Needs you, and only those', async () => {
    render(<MeshChat />);
    await act(async () => {
      await postMessage(1, { id: 'a', at: Date.now(), author: 'fix-terminal-blank', nodeId: 2, kind: 'node', text: 'Unrelated update' });
    });
    expect(screen.queryByRole('button', { name: /needs you/ })).toBeNull();
    askQuestion();

    fireEvent.click(within(screen.getByRole('list', { name: 'Mesh at a glance' })).getByRole('button', { name: /1\s*needs you/ }));

    expect(screen.getByRole('tab', { name: /Needs you/ }).getAttribute('aria-selected')).toBe('true');
    expect(within(log()).getAllByRole('article')).toHaveLength(1);
    expect(within(log()).getByRole('button', { name: 'Existing parser' })).toBeTruthy();
    expect(within(log()).queryByText('Unrelated update')).toBeNull();
  });
});

describe('catching up', () => {
  const merged = (number: number, at: number): RoomMessage => ({ id: `pr-merged/${number}`, at, author: 'fix-terminal-blank', nodeId: 2, kind: 'node',
    event: 'pr', pr: { number, url: `${REPO}/pull/${number}`, title: `Merged work ${number}`, state: 'merged' }, text: `merged ${number}` });

  it('opens on what merged while the user was away, with links, and marks the first new message', async () => {
    const noon = new Date();
    noon.setHours(12, 0, 0, 0);
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(noon);
    try {
    const now = Date.now();
    markRoomRead(1, now - 3 * HOUR);
    await postMessage(1, { id: 'old', at: now - 4 * HOUR, author: 'fix-terminal-blank', nodeId: 2, kind: 'node', text: 'Before you left' });
    await postMessage(1, merged(40, now - 5 * HOUR));
    const startOfToday = new Date(now).setHours(0, 0, 0, 0);
    await postMessage(1, merged(41, Math.max(startOfToday + 1, now - 2 * HOUR)));
    await postMessage(1, merged(42, Math.max(startOfToday + 1, now - 1 * HOUR)));

    render(<MeshChat />);

    const digest = screen.getByTestId('mesh-chat-digest');
    expect(within(digest).getByText('While you were away · 3 hours')).toBeTruthy();
    expect(within(digest).getByText('pull requests merged').textContent).toBe('2pull requests merged');
    expect(within(digest).getByRole('link', { name: /#42\s+Merged work 42/ }).getAttribute('href')).toBe(`${REPO}/pull/42`);
    expect(within(digest).queryByRole('link', { name: /#40/ })).toBeNull();

    const separators = within(log()).getAllByRole('separator').map(s => s.textContent);
    expect(separators.filter(text => text === 'New')).toHaveLength(1);
    const articles = within(log()).getAllByRole('article');
    const firstNew = within(log()).getByText('New').closest('div')!.parentElement!;
    expect(firstNew.contains(articles.find(a => a.getAttribute('data-testid') === 'chat-pr-merged-41')!)).toBe(true);
    expect(within(screen.getByRole('list', { name: 'Mesh at a glance' })).getByText('merged today', { exact: false })).toBeTruthy();
    } finally {
      vi.useRealTimers();
    }
  });

  it('stays out of the way after a short absence or when nothing happened', async () => {
    const now = Date.now();
    markRoomRead(1, now - 3 * HOUR);
    await postMessage(1, { id: 'status/2/x/running', at: now - 1 * HOUR, author: 'fix-terminal-blank', nodeId: 2, kind: 'node', event: 'status', status: 'running', text: 'Running' });
    const first = render(<MeshChat />);
    expect(screen.queryByTestId('mesh-chat-digest')).toBeNull();
    first.unmount();

    useMeshRooms.setState({ readAt: { 1: Date.now() - 60_000 } });
    await postMessage(1, merged(50, Date.now() - 30_000));
    render(<MeshChat />);
    expect(screen.queryByTestId('mesh-chat-digest')).toBeNull();
  });

  it('recaps a chosen range on demand and closes again', async () => {
    const now = Date.now();
    await postMessage(1, merged(60, now - 30 * 60_000));
    await postMessage(1, merged(61, now - 30 * HOUR));
    render(<MeshChat />);
    expect(screen.queryByTestId('mesh-chat-digest')).toBeNull();

    fireEvent.click(screen.getByRole('button', { name: 'Recap' }));
    const digest = screen.getByTestId('mesh-chat-digest');
    fireEvent.click(within(digest).getByRole('button', { name: 'Last hour' }));
    expect(within(digest).getByRole('link', { name: /#60/ })).toBeTruthy();
    expect(within(digest).queryByRole('link', { name: /#61/ })).toBeNull();
    expect(within(digest).queryByRole('button', { name: 'Since you left' })).toBeNull();

    fireEvent.click(within(digest).getByRole('button', { name: 'Close recap' }));
    expect(screen.queryByTestId('mesh-chat-digest')).toBeNull();
  });

  it('marks the conversation read while it is open, so the sidebar badge clears', async () => {
    markRoomRead(1, 1000);
    render(<MeshChat />);
    await act(async () => {
      await postMessage(1, { id: 'n', at: Date.now(), author: 'fix-terminal-blank', nodeId: 2, kind: 'node', text: 'Fresh' });
    });
    expect(unreadCount(roomMessages(), useMeshRooms.getState().readAt[1])).toBe(0);
  });

  it('counts unread messages saved before a restart without opening the chat', async () => {
    markRoomRead(1, 1000);
    await postMessage(1, { id: 'saved', at: 2000, author: 'fix-terminal-blank', nodeId: 2, kind: 'node', text: 'While you were out' });
    useMeshRooms.setState({ rooms: {} });
    const { result } = renderHook(() => useUnreadCount(1));
    await waitFor(() => expect(result.current).toBe(1));
  });

  it('leaves a room unread when the user leaves while scrolled up', async () => {
    markRoomRead(1, 1000);
    const view = render(<MeshChat />);
    const scroller = log();
    Object.defineProperties(scroller, {
      scrollHeight: { configurable: true, value: 2000 }, clientHeight: { configurable: true, value: 400 },
      scrollTop: { configurable: true, writable: true, value: 0 },
    });
    fireEvent.scroll(scroller);
    await act(async () => {
      await postMessage(1, { id: 'below', at: Date.now(), author: 'fix-terminal-blank', nodeId: 2, kind: 'node', text: 'Below the fold' });
    });
    view.unmount();
    expect(unreadCount(roomMessages(), useMeshRooms.getState().readAt[1])).toBe(1);
  });

  it('marks the room read when a hidden window comes back to a conversation at the bottom', async () => {
    markRoomRead(1, 1000);
    render(<MeshChat />);
    const visibility = vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('hidden');
    try {
      await act(async () => {
        await postMessage(1, { id: 'hidden', at: Date.now(), author: 'fix-terminal-blank', nodeId: 2, kind: 'node', text: 'Arrived unseen' });
      });
      expect(unreadCount(roomMessages(), useMeshRooms.getState().readAt[1])).toBe(1);
      visibility.mockReturnValue('visible');
      act(() => { document.dispatchEvent(new Event('visibilitychange')); });
      expect(unreadCount(roomMessages(), useMeshRooms.getState().readAt[1])).toBe(0);
    } finally { visibility.mockRestore(); }
  });

  it('puts the New divider above the first message when everything in the room is unread', async () => {
    markRoomRead(1, 1000);
    await postMessage(1, { id: 'first', at: 2000, author: 'fix-terminal-blank', nodeId: 2, kind: 'node', text: 'First ever' });
    await postMessage(1, { id: 'second', at: 3000, author: 'diff-panel-refactor', nodeId: 3, kind: 'node', text: 'Second' });
    render(<MeshChat />);
    const divider = within(log()).getByText('New');
    expect(divider.compareDocumentPosition(within(log()).getByText('First ever')) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(within(log()).getAllByText('New')).toHaveLength(1);
  });

  it('shows a file path from a node that is gone as plain text', async () => {
    render(<MeshChat />);
    await act(async () => {
      await postMessage(1, { id: 'gone', at: Date.now(), author: 'retired-node', nodeId: 99, kind: 'node', text: 'See `src/gone.ts` and [notes](docs/notes.md).' });
    });
    await within(log()).findByText('src/gone.ts');
    expect(within(log()).queryByRole('button', { name: 'src/gone.ts' })).toBeNull();
    expect(within(log()).queryByRole('button', { name: 'notes' })).toBeNull();
  });
});

describe('conversation rendering', () => {
  it('opens links in the browser, files in the editor and issue numbers on GitHub', async () => {
    render(<MeshChat />);
    await act(async () => {
      await postMessage(1, { id: 'rich', at: Date.now(), author: 'fix-terminal-blank', nodeId: 2, kind: 'node', event: 'transcript',
        text: 'Fixed in `src/components/Terminal/TerminalManager.ts:88`, see #3141 and [the docs](https://example.com/docs). Ran `npm run verify`.\n\n![proof](https://example.com/proof.png)' });
    });

    const file = await within(log()).findByRole('button', { name: 'src/components/Terminal/TerminalManager.ts:88' });
    fireEvent.click(file);
    expect(await screen.findByRole('dialog', { name: 'src/components/Terminal/TerminalManager.ts' })).toBeTruthy();
    expect(files.readChatFilePreview).toHaveBeenCalledWith(1, 2, 'src/components/Terminal/TerminalManager.ts');
    expect(openInEditor).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'Close' }));

    expect((await within(log()).findByRole('link', { name: '#3141' })).getAttribute('href')).toBe(`${REPO}/issues/3141`);
    fireEvent.click(within(log()).getByRole('link', { name: 'the docs' }));
    expect(openUrl).toHaveBeenCalledWith('https://example.com/docs');
    expect(within(log()).queryByRole('button', { name: 'npm run verify' })).toBeNull();

    fireEvent.click(within(log()).getByRole('button', { name: 'Open image: proof' }));
    const lightbox = await screen.findByRole('dialog', { name: 'proof' });
    expect(within(lightbox).getByRole('img', { name: 'proof' }).getAttribute('src')).toBe('https://example.com/proof.png');
    expect(openUrl).not.toHaveBeenCalledWith('https://example.com/proof.png');
    fireEvent.click(within(lightbox).getByRole('button', { name: 'Open in browser' }));
    expect(openUrl).toHaveBeenCalledWith('https://example.com/proof.png');
  });

  it('does not load an image from a file URL', async () => {
    render(<MeshChat />);
    await act(async () => {
      await postMessage(1, { id: 'img', at: Date.now(), author: 'fix-terminal-blank', nodeId: 2, kind: 'node', text: 'Shot: ![local](file:///etc/passwd)' });
    });
    await within(log()).findByText(/\[local\]/);
    expect(within(log()).queryByRole('img')).toBeNull();
    expect(files.readChatImage).not.toHaveBeenCalled();
  });

  it.each([
    ['a Linux checkout', '/repo/buildmesh/.worktrees/fix'],
    ['a macOS checkout', '/Users/dev/buildmesh/.worktrees/fix'],
    ['a Windows checkout', 'C:\\src\\buildmesh\\.worktrees\\fix'],
    ['a WSL checkout', '/home/dev/buildmesh/.worktrees/fix'],
  ])('shows a linked screenshot from %s inline, served by the node\'s backend', async (_label, path) => {
    seedAgentNodes(nodes({ 2: { path } }));
    render(<MeshChat />);
    await act(async () => {
      await postMessage(1, { id: 'shot', at: Date.now(), author: 'fix-terminal-blank', nodeId: 2, kind: 'node',
        text: 'Before and after: [after](docs/pr-screenshots/x/after.png) and `docs/pr-screenshots/x/before.png`' });
    });
    const after = await within(log()).findByRole('img', { name: 'after' });
    expect(after.getAttribute('src')).toBe('blob:buildmesh/image');
    expect(await within(log()).findByRole('img', { name: 'before.png' })).toBeTruthy();
    expect(files.readChatImage).toHaveBeenCalledWith(1, 2, 'docs/pr-screenshots/x/after.png');
    expect(files.readChatImage).toHaveBeenCalledWith(1, 2, 'docs/pr-screenshots/x/before.png');
  });

  it('serves an image from a user or Companion message out of the mesh checkout', async () => {
    render(<MeshChat />);
    await act(async () => {
      await postMessage(1, { id: 'mine', at: Date.now(), author: 'You', kind: 'user', text: '![mock](docs/mock.png)' });
    });
    expect(await within(log()).findByRole('img', { name: 'mock' })).toBeTruthy();
    expect(files.readChatImage).toHaveBeenCalledWith(1, null, 'docs/mock.png');
  });

  it('opens a local image full size and offers the editor, not the OS handler', async () => {
    render(<MeshChat />);
    await act(async () => {
      await postMessage(1, { id: 'shot', at: Date.now(), author: 'fix-terminal-blank', nodeId: 2, kind: 'node', text: '![after](docs/after.png)' });
    });
    fireEvent.click(await within(log()).findByRole('button', { name: 'Open image: after' }));
    const lightbox = await screen.findByRole('dialog', { name: 'after' });
    expect(within(lightbox).getByRole('img', { name: 'after' }).getAttribute('src')).toBe('blob:buildmesh/image');
    fireEvent.click(within(lightbox).getByRole('button', { name: 'Open in editor' }));
    await waitFor(() => expect(files.openChatFileInEditor).toHaveBeenCalledWith(1, 2, 'docs/after.png'));
    expect(openInEditor).not.toHaveBeenCalled();
    expect(openUrl).not.toHaveBeenCalled();
  });

  it.each([
    [{ status: 'missing', mime: null, data: null, size: null }, '(not in this checkout)', /after\.png is not in this checkout/],
    [{ status: 'too_large', mime: null, data: null, size: 12_582_912 }, '(too large to show, 12.0 MB)', /after\.png is too large to show \(12\.0 MB\)/],
    [{ status: 'unsupported', mime: null, data: null, size: 40 }, '(not an image)', /after\.png is not an image/],
    [{ status: 'outside', mime: null, data: null, size: null }, '(outside this checkout)', /after\.png is outside this checkout/],
  ])('keeps the path and adds a short note when the backend refuses an image (%o)', async (result, note, explanation) => {
    files.readChatImage.mockResolvedValue(result);
    render(<MeshChat />);
    await act(async () => {
      await postMessage(1, { id: 'shot', at: Date.now(), author: 'fix-terminal-blank', nodeId: 2, kind: 'node', text: 'The old shot `docs/after.png` was moved.' });
    });
    const shown = await within(log()).findByText(note);
    const reference = shown.closest('[title]') as HTMLElement;
    expect(reference.getAttribute('title')).toMatch(explanation);
    expect(within(reference).getByText('docs/after.png')).toBeTruthy();
    expect(within(log()).queryByRole('img')).toBeNull();
    expect(URL.createObjectURL).not.toHaveBeenCalled();
  });

  it('names a refused linked image by its link text', async () => {
    files.readChatImage.mockResolvedValue({ status: 'missing', mime: null, data: null, size: null });
    render(<MeshChat />);
    await act(async () => {
      await postMessage(1, { id: 'shot', at: Date.now(), author: 'fix-terminal-blank', nodeId: 2, kind: 'node', text: 'See [the after shot](docs/after.png).' });
    });
    const shown = await within(log()).findByText('(not in this checkout)');
    expect(within(shown.closest('[title]') as HTMLElement).getByText('the after shot')).toBeTruthy();
  });

  it('previews a file at the referenced line and opens it in the configured editor', async () => {
    render(<MeshChat />);
    await act(async () => {
      await postMessage(1, { id: 'ref', at: Date.now(), author: 'fix-terminal-blank', nodeId: 2, kind: 'node', text: 'See `docs/guide.md:2`.' });
    });
    fireEvent.click(await within(log()).findByRole('button', { name: 'docs/guide.md:2' }));
    const preview = await screen.findByRole('dialog', { name: 'docs/guide.md' });
    const target = await within(preview).findByText('line two');
    expect(target.closest('[data-line]')?.getAttribute('data-line')).toBe('2');
    expect(target.closest('[aria-current="true"]')).toBeTruthy();
    expect(Element.prototype.scrollIntoView).toHaveBeenCalled();
    fireEvent.click(within(preview).getByRole('button', { name: 'Open in editor' }));
    await waitFor(() => expect(files.openChatFileInEditor).toHaveBeenCalledWith(1, 2, 'docs/guide.md'));
    expect(openInEditor).not.toHaveBeenCalled();
  });

  it('shows why the editor did not open inside the preview', async () => {
    files.openChatFileInEditor.mockRejectedValue('No External editor is set. Choose one in Settings → General.');
    render(<MeshChat />);
    await act(async () => {
      await postMessage(1, { id: 'ref', at: Date.now(), author: 'fix-terminal-blank', nodeId: 2, kind: 'node', text: 'Run `scripts/run.ps1`.' });
    });
    fireEvent.click(await within(log()).findByRole('button', { name: 'scripts/run.ps1' }));
    const preview = await screen.findByRole('dialog', { name: 'scripts/run.ps1' });
    fireEvent.click(within(preview).getByRole('button', { name: 'Open in editor' }));
    const alert = await within(preview).findByRole('alert');
    expect(alert.textContent).toMatch(/No External editor is set/);
    const close = within(preview).getByRole('button', { name: 'Close' });
    expect(close.parentElement?.contains(alert)).toBe(false);
    expect(openInEditor).not.toHaveBeenCalled();
  });

  it('tells the user inside the preview that a file has moved', async () => {
    files.readChatFilePreview.mockResolvedValue({ status: 'missing', content: null, size: null });
    render(<MeshChat />);
    await act(async () => {
      await postMessage(1, { id: 'ref', at: Date.now(), author: 'fix-terminal-blank', nodeId: 2, kind: 'node', text: 'See `docs/old.md`.' });
    });
    fireEvent.click(await within(log()).findByRole('button', { name: 'docs/old.md' }));
    const preview = await screen.findByRole('dialog', { name: 'docs/old.md' });
    expect(await within(preview).findByText(/docs\/old\.md is not in this checkout/)).toBeTruthy();
  });

  it('shows a path outside the checkout as plain text', async () => {
    render(<MeshChat />);
    await act(async () => {
      await postMessage(1, { id: 'out', at: Date.now(), author: 'fix-terminal-blank', nodeId: 2, kind: 'node', text: 'See `/etc/hosts.txt` and ![x](../secret.png).' });
    });
    expect(await within(log()).findByText('/etc/hosts.txt')).toBeTruthy();
    expect(within(log()).queryByRole('button', { name: '/etc/hosts.txt' })).toBeNull();
    expect(files.readChatImage).not.toHaveBeenCalled();
    expect(files.readChatFilePreview).not.toHaveBeenCalled();
  });

  it('groups a run of messages from one author under a single header', async () => {
    render(<MeshChat />);
    const at = Date.now();
    await act(async () => {
      await postMessage(1, { id: 'g1', at: at - 3000, author: 'fix-terminal-blank', nodeId: 2, kind: 'node', text: 'First thought' });
      await postMessage(1, { id: 'g2', at: at - 2000, author: 'fix-terminal-blank', nodeId: 2, kind: 'node', text: 'Second thought' });
      await postMessage(1, { id: 'g3', at: at - 1000, author: 'diff-panel-refactor', nodeId: 3, kind: 'node', text: 'Other voice' });
    });
    const second = within(log()).getByText('Second thought').closest('article') as HTMLElement;
    expect(within(second).queryByRole('button', { name: 'fix-terminal-blank', exact: true })).toBeNull();
    const other = within(log()).getByText('Other voice').closest('article') as HTMLElement;
    expect(within(other).getByRole('button', { name: 'diff-panel-refactor', exact: true })).toBeTruthy();
  });

  it('folds a run of status lines and opens it on request', async () => {
    render(<MeshChat />);
    const at = Date.now();
    await act(async () => {
      for (let i = 0; i < 5; i += 1) {
        await postMessage(1, { id: `status/2/t${i}/${i % 2 ? 'idle' : 'running'}`, at: at - 10_000 + i, author: 'fix-terminal-blank', nodeId: 2,
          kind: 'node', event: 'status', status: i % 2 ? 'idle' : 'running', text: i % 2 ? 'Idle' : 'Running' });
      }
    });
    const fold = within(log()).getByRole('button', { name: /5 status updates · fix-terminal-blank/ });
    expect(within(log()).queryByText('Idle', { exact: true })).toBeNull();
    fireEvent.click(fold);
    expect(within(log()).getAllByText('Idle', { exact: true })).toHaveLength(2);
  });
});

describe('Companion quick asks', () => {
  it('sends the question as written to Companion and shows its answer', async () => {
    watch();
    backend.setCompanion({ response: 'All six nodes are on track.' });
    render(<MeshChat />);
    await waitFor(() => expect(useMeshRooms.getState().rooms[1]).toBeDefined());
    fireEvent.click(within(screen.getByRole('group', { name: 'Ask Companion' })).getByRole('button', { name: 'Who needs me?' }));
    await waitFor(() => expect(sendRoomMessage).toHaveBeenCalledTimes(1));
    expect(sendRoomMessage).toHaveBeenCalledWith(1, 'Which nodes are waiting on me, and what is each one asking?', [{ kind: 'assistant' }]);
    expect(await within(log()).findByText('All six nodes are on track.')).toBeTruthy();
  });

  it('leaves a draft alone and steps aside while the user is typing or in a member conversation', () => {
    render(<MeshChat />);
    fireEvent.change(inputBox(), { target: { value: 'half a thought' } });
    expect(screen.queryByRole('group', { name: 'Ask Companion' })).toBeNull();
    fireEvent.change(inputBox(), { target: { value: '' } });
    expect(screen.getByRole('group', { name: 'Ask Companion' })).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Conversation with fix-terminal-blank' }));
    expect(screen.queryByRole('group', { name: 'Ask Companion' })).toBeNull();
    expect(useAgentNodeStore.getState().nodesById[2]).toBeTruthy();
  });
});
