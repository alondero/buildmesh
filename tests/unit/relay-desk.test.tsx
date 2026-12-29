import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import RelayDesk from '../../src/components/Relay/RelayDesk';
import { headlineOf, splitLead } from '../../src/components/Relay/relayText';
import { ShellModeSwitch } from '../../src/components/TitleBar/ShellModeSwitch';
import { useCompanionStore } from '../../src/stores/companionStore';
import { useMeshStore } from '../../src/stores/meshStore';
import { refreshRollup, refreshStream, resetRelayStoreForTests, savedRelayView, toggleRelayKind, useRelayStore } from '../../src/stores/relayStore';
import { resetPresenceForTests, useRelayPresence } from '../../src/stores/relayPresenceStore';
import { useUIStore } from '../../src/stores/uiStore';
import { seedAgentNodes } from './helpers/seedAgentNodes';
import { makeAgentNode } from './helpers/makeAgentNode';
import type { CompanionTask } from '../../src/types/generated/CompanionTask';
import type { FleetRollup } from '../../src/types/generated/FleetRollup';
import type { Mesh } from '../../src/types/generated/Mesh';
import type { RelayMessage } from '../../src/types/generated/RelayMessage';
import type { RelaySendOutcome } from '../../src/types/generated/RelaySendOutcome';
import type { RollupFinish } from '../../src/types/generated/RollupFinish';
import type { RollupCard } from '../../src/types/generated/RollupCard';
import type { RollupWork } from '../../src/types/generated/RollupWork';

const backend = vi.hoisted(() => ({
  rollup: null as unknown,
  messages: [] as unknown[],
  relayStream: vi.fn(),
  relayRollup: vi.fn(),
  relayUnread: vi.fn(async () => ({ relay: 0, meshes: [] })),
  relayMarkRead: vi.fn(async () => undefined),
  relayDigest: vi.fn(),
  relaySend: vi.fn(),
  openCompanionTaskInRelay: vi.fn(async () => undefined),
  cancelCompanionTask: vi.fn(async () => undefined),
  executeCompanionPrompt: vi.fn(),
}));
vi.mock('../../src/lib/tauri/relay', () => ({
  relayStream: backend.relayStream,
  relayRollup: backend.relayRollup,
  relayUnread: backend.relayUnread,
  relayMarkRead: backend.relayMarkRead,
  relayDigest: backend.relayDigest,
  relaySend: backend.relaySend,
  openCompanionTaskInRelay: backend.openCompanionTaskInRelay,
}));
vi.mock('../../src/lib/tauri/companion', () => ({
  getCompanionTask: vi.fn(async () => null),
  executeCompanionPrompt: backend.executeCompanionPrompt,
  cancelCompanionTask: backend.cancelCompanionTask,
  respondCompanionConfirmation: vi.fn(async () => undefined),
}));
vi.mock('../../src/lib/tauri/eventListen', async importOriginal => ({
  ...(await importOriginal<typeof import('../../src/lib/tauri/eventListen')>()),
  listen: vi.fn(async () => () => undefined),
}));

const NOW = Date.now();

const mesh = (id: number, name: string): Mesh => ({
  id, name, path: `/repo/${name}`, layout: 'grid', position: id, created_at: '2026-01-01',
  build_command: null, run_command: null, model: null, effort: null, use_worktree: false, worktree_mode: null,
  default_provider: null, base_ref: 'main', scratchpad: '', sandbox: false, pre_spawn_pool_size: 0, color: null,
  root_build_command: null, root_run_command: null, circuit_run_capacity: 2, worktree_directory: null,
});

const question: RollupCard = {
  key: 'needs-you/10', meshId: 1, meshName: 'api', nodeId: 10, nodeName: 'fix-login', signal: 'question',
  text: 'Which parser should I use?', choices: ['Existing parser', 'Use @types/node'], sinceMs: NOW - 5 * 60_000,
};
const quiet: RollupCard = {
  key: 'stalled/20', meshId: 2, meshName: 'web', nodeId: 20, nodeName: 'fix-nav', signal: 'quiet',
  text: 'Running with no turn, transcript or status change for 24 min', sinceMs: NOW - 24 * 60_000,
};

const working: RollupWork[] = [
  { key: 'run/7', kind: 'circuit_run', meshId: 2, meshName: 'web', runId: 7, name: 'Implementation', status: 'running',
    text: 'Fix the login parser, at step agent review', sinceMs: NOW - 42 * 60_000 },
  { key: 'node/20', kind: 'node', meshId: 2, meshName: 'web', nodeId: 20, name: 'fix-nav', status: 'running',
    text: 'Rewriting the nav tests', sinceMs: NOW - 5 * 60_000 },
];

const rollup = (overrides: Partial<FleetRollup> = {}): FleetRollup => ({
  generatedAt: NOW,
  needsYou: [question],
  stalled: [quiet],
  working,
  finished: [],
  active: [
    { meshId: 1, name: 'api', nodes: [{ nodeId: 10, name: 'fix-login', status: 'awaiting_input' }], unread: 0 },
    { meshId: 2, name: 'web', nodes: [{ nodeId: 20, name: 'fix-nav', status: 'running' }], unread: 3 },
  ],
  idle: [{ meshId: 3, name: 'docs', nodes: [], unread: 0 }],
  relayUnread: 0,
  ...overrides,
});

const asked: RelayMessage = {
  seq: 1, category: 'needs_you', meshId: 1, sourceMessageId: 'status/10/t/awaiting_input',
  message: {
    id: 'm/1/status/10/t/awaiting_input', at: NOW - 5 * 60_000, author: 'fix-login', nodeId: 10, kind: 'node',
    text: 'Which parser should I use?', event: 'question', status: 'awaiting_input', choices: ['Existing parser', 'Use @types/node'],
  },
};
const merged: RelayMessage = {
  seq: 2, category: 'pr_merged', meshId: 2,
  message: {
    id: 'm/2/pr-merged/12', at: NOW - 60_000, author: 'fix-nav', nodeId: 20, kind: 'node', text: 'Merged', event: 'pr',
    pr: { number: 12, url: 'https://github.com/octo/web/pull/12', title: 'Fix nav', state: 'merged' },
  },
};

const mergedPr = (number: number, title: string, at: number): RelayMessage => ({
  seq: number, category: 'pr_merged', meshId: 2,
  message: {
    id: `m/2/pr-merged/${number}`, at, author: 'fix-nav', nodeId: 20, kind: 'node', text: 'Merged', event: 'pr',
    pr: { number, url: `https://github.com/octo/web/pull/${number}`, title, state: 'merged' },
  },
});

const progress = (seq: number, nodeId: number, meshId: number, text: string, at: number): RelayMessage => ({
  seq, category: 'progress', meshId,
  message: { id: `m/${meshId}/transcript/${nodeId}/${at}`, at, author: nodeId === 10 ? 'fix-login' : 'fix-nav', nodeId, kind: 'node', text, event: 'transcript' },
});

const run = (seq: number, state: string, circuit: Partial<NonNullable<RelayMessage['message']['circuit']>> = {}): RelayMessage => ({
  seq, category: 'circuit_outcome', meshId: 2,
  message: {
    id: `m/2/circuit/${seq}/${state}`, at: NOW - 20_000, author: 'Circuits', kind: 'system', event: 'circuit', text: 'Agent review',
    circuit: { runId: 5008, name: 'Agent review', state, ...circuit },
  },
});

const rows = () => [...screen.getByRole('log', { name: 'Relay messages' }).querySelectorAll<HTMLElement>('[data-category]')];
const categories = () => rows().map(row => row.dataset.category);
const row = (id: string) => screen.getByTestId(`relay-row-${id}`);
const icon = (element: HTMLElement) => element.querySelector('[data-icon]')?.getAttribute('data-icon');

const sent = (outcome: Partial<RelaySendOutcome> = {}): RelaySendOutcome => ({ failures: [], ...outcome });

const task = (overrides: Partial<CompanionTask> = {}): CompanionTask => ({
  id: 'task-1', revision: 1, generation: 1, prompt: 'Catch me up', mesh_id: null, relay: true, status: 'running',
  steps: ['Reading the fleet'], confirmation: null, response: null, error: null, navigation: null, ...overrides,
});

const composer = () => screen.getByRole('textbox', { name: 'Message Relay' }) as HTMLTextAreaElement;
const type = (text: string) => fireEvent.change(composer(), { target: { value: text, selectionStart: text.length } });
const send = () => fireEvent.click(screen.getByRole('button', { name: 'Send' }));

async function desk() {
  const view = render(<RelayDesk />);
  await screen.findByTestId('relay-desk');
  await waitFor(() => expect(useRelayStore.getState().rollup).not.toBeNull());
  await waitFor(() => expect(useRelayStore.getState().loaded).toBe(true));
  return view;
}

beforeEach(() => {
  localStorage.clear();
  resetRelayStoreForTests();
  resetPresenceForTests();
  for (const mock of Object.values(backend)) if (typeof mock === 'function') mock.mockClear();
  backend.rollup = rollup();
  backend.messages = [asked, merged];
  backend.relayRollup.mockImplementation(async () => backend.rollup);
  backend.relayStream.mockImplementation(async () => ({ messages: backend.messages, latestSeq: 2 }));
  backend.relaySend.mockImplementation(async () => sent());
  const meshes = [mesh(1, 'api'), mesh(2, 'web'), mesh(3, 'docs')];
  useMeshStore.setState({ meshes, meshesById: new Map(meshes.map(m => [m.id, m])), selectedMeshId: null });
  seedAgentNodes([
    makeAgentNode({
      id: 10, mesh_id: 1, position: 0, name: 'fix-login', provider: 'claude', status: 'awaiting_input',
      lifecycle: { kind: 'question_requested', status: 'awaiting_input', request: { choices: ['Existing parser', 'Use @types/node'] } } as never,
    }),
    makeAgentNode({ id: 20, mesh_id: 2, position: 0, name: 'fix-nav', provider: 'codex', status: 'running' }),
  ]);
  useCompanionStore.setState({ task: null, visible: false, starting: false, error: null });
  useUIStore.setState({ shellMode: 'relay', cameFromRelay: false, viewMode: 'all', lastNonSingleMode: 'all' });
  Element.prototype.scrollIntoView = vi.fn();
});

afterEach(() => {
  vi.useRealTimers();
});

describe('Relay desk', () => {
  it('has no Fleet Rollup pane or Mesh list of its own and pins what needs you above the stream', async () => {
    await desk();

    expect(screen.queryByTestId('relay-rollup')).toBeNull();
    expect(screen.queryByRole('heading', { name: 'Fleet Rollup' })).toBeNull();
    expect(screen.queryByRole('list', { name: 'Active Meshes' })).toBeNull();
    expect(screen.queryByRole('button', { name: /Mesh list/ })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Digest' })).toBeNull();
    expect(screen.queryByText(/\d+ new/)).toBeNull();

    const attention = screen.getByTestId('relay-attention');
    expect(within(attention).getByRole('list', { name: 'Needs You' })).toBeTruthy();
    expect(within(attention).getByRole('list', { name: 'Stalled or at risk' })).toBeTruthy();
    const stream = screen.getByRole('log', { name: 'Relay messages' });
    expect(attention.compareDocumentPosition(stream) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();

    expect(backend.relayStream).toHaveBeenCalledTimes(1);
    expect(backend.relayRollup).toHaveBeenCalledTimes(1);
    expect(backend.relaySend).not.toHaveBeenCalled();
    expect(backend.executeCompanionPrompt).not.toHaveBeenCalled();
  });

  it('labels every urgent card mesh / node and keeps Stalled out of the stream', async () => {
    await desk();
    const needsYou = screen.getByTestId('rollup-card-needs-you/10');
    expect(needsYou.dataset.tone).toBe('needs-you');
    expect(needsYou.textContent).toContain('api/fix-login');
    const stalled = screen.getByTestId('rollup-card-stalled/20');
    expect(stalled.textContent).toContain('web/fix-nav');
    expect(within(stalled).getByText('Quiet')).toBeTruthy();

    const stream = screen.getByRole('log', { name: 'Relay messages' });
    expect(categories()).toEqual(['needs_you', 'pr_merged']);
    expect(within(stream).queryByText(/no turn, transcript or status change/)).toBeNull();
  });

  it('drafts an offered answer into the composer instead of sending it, escaping any @', async () => {
    await desk();
    fireEvent.click(within(screen.getByTestId('rollup-card-needs-you/10')).getByRole('button', { name: 'Use @types/node' }));

    expect(composer().value).toBe('@api/fix-login Use \\@types/node');
    expect(screen.getByTestId('relay-composer-hint').textContent).toBe('Sends directly to api / fix-login');
    expect(backend.relaySend).not.toHaveBeenCalled();

    send();
    await waitFor(() => expect(backend.relaySend).toHaveBeenCalledWith('Use @types/node', [{ kind: 'node', meshId: 1, nodeId: 10 }]));
  });

  it('drafts a Companion diagnosis for a stalled node and sends nothing by itself', async () => {
    await desk();
    fireEvent.click(within(screen.getByTestId('rollup-card-stalled/20')).getByRole('button', { name: /Ask Companion to diagnose/ }));
    expect(composer().value).toBe('@web Diagnose why web / fix-nav has stalled and say what you would do next.');
    expect(screen.getByTestId('relay-composer-hint').textContent).toBe('Asks Companion in web');
    expect(backend.relaySend).not.toHaveBeenCalled();
  });

  it('clears a resolved question from the queue at once while the timeline keeps it as answered', async () => {
    await desk();
    expect(icon(row(asked.message.id))).toBe('waiting');

    backend.rollup = rollup({ needsYou: [], stalled: [], generatedAt: NOW + 1 });
    backend.messages = [{ ...asked, seq: 3, resolvedAt: NOW }];
    await act(async () => { await Promise.all([refreshRollup(), refreshStream()]); });

    expect(screen.queryByTestId('relay-attention')).toBeNull();
    const settled = row(asked.message.id);
    expect(settled.dataset.resolved).toBe('true');
    expect(icon(settled)).toBe('asked');
    expect(settled.textContent).toContain('Asked: Which parser should I use?');
    expect(settled.className).not.toContain('amber');
  });

  it('folds the working list by default, opens it to what each node last said, and remembers that', async () => {
    backend.messages = [progress(5, 20, 2, 'Found the cause: the nav tests share one server. Splitting them now.', NOW - 30_000)];
    const first = await desk();
    const toggle = screen.getByRole('button', { name: /2 working/ });
    expect(toggle.getAttribute('aria-expanded')).toBe('false');
    expect(screen.queryByRole('list', { name: 'Working now' })).toBeNull();

    fireEvent.click(toggle);
    const working = [...screen.getByRole('list', { name: 'Working now' }).children];
    expect(working).toHaveLength(2);
    expect(working[0].textContent).toContain('web/Implementation');
    expect(working[0].textContent).toContain('Fix the login parser, at step agent review');
    expect(working[0].textContent).toContain('for 42 min');
    expect(working[1].textContent).toContain('Found the cause: the nav tests share one server.');
    expect(working[1].textContent).not.toContain('Rewriting the nav tests');
    first.unmount();

    resetRelayStoreForTests();
    await desk();
    expect(screen.getByRole('button', { name: /2 working/ }).getAttribute('aria-expanded')).toBe('true');
  });

  it('shows merged pull requests only in the timeline', async () => {
    backend.messages = [mergedPr(13, 'feat(ui): add dark mode', NOW - 2 * 3_600_000), mergedPr(14, 'fix: nav overflow', NOW - 3 * 3_600_000)];
    await desk();
    fireEvent.click(screen.getByRole('button', { name: /2 working/ }));

    expect(screen.queryByText(/merged in the last 24 hours/)).toBeNull();
    expect(screen.getAllByText(/feat\(ui\): add dark mode/)).toHaveLength(1);
    expect(within(screen.getByRole('log', { name: 'Relay messages' })).getByRole('link', { name: /#13 feat\(ui\): add dark mode/ })).toBeTruthy();
  });

  it('opens a paused Circuit Run by name, with no run number on screen', async () => {
    backend.rollup = rollup({ stalled: [], needsYou: [{
      key: 'blocked/run/5008', meshId: 2, meshName: 'web', runId: 5008, nodeName: 'Agent review', signal: 'blocked',
      text: 'Paused and waiting for you: Fix the login parser', sinceMs: NOW - 60_000,
    }] });
    await desk();
    const card = screen.getByTestId('rollup-card-blocked/run/5008');
    expect(card.textContent).toContain('web/Agent review');
    expect(card.textContent).not.toContain('5008');
    fireEvent.click(within(card).getByRole('button', { name: 'Open run' }));
    expect(useUIStore.getState()).toMatchObject({ pendingCircuitRunFocus: 5008, probeTab: 'circuits', cameFromRelay: true });
  });

  it('opens the node from its name on a Needs You line', async () => {
    await desk();
    fireEvent.click(within(screen.getByTestId('rollup-card-needs-you/10')).getByRole('button', { name: 'fix-login' }));
    expect(useUIStore.getState()).toMatchObject({ shellMode: 'workspace', viewMode: 'single', cameFromRelay: true });
    expect(useMeshStore.getState().selectedMeshId).toBe(1);
  });

  it('spends no space on parts that are empty, and has no section headers', async () => {
    backend.rollup = rollup({ needsYou: [], stalled: [], working: [] });
    backend.messages = [asked];
    await desk();
    const pane = screen.getByTestId('relay-desk');
    expect(screen.queryByTestId('relay-attention')).toBeNull();
    expect(screen.queryByTestId('relay-working')).toBeNull();
    expect(within(pane).queryAllByRole('heading', { level: 3 })).toHaveLength(0);
    expect(pane.querySelector('.uppercase')).toBeNull();
    expect(screen.queryByTestId('relay-composer-hint')).toBeNull();
  });

  it('points the composer at its hint only while the hint is drawn', async () => {
    backend.rollup = rollup({ needsYou: [], stalled: [] });
    await desk();
    expect(screen.queryByTestId('relay-composer-hint')).toBeNull();
    expect(composer().getAttribute('aria-describedby')).toBeNull();

    fireEvent.change(composer(), { target: { value: '@web Are you there?' } });
    expect(screen.getByTestId('relay-composer-hint')).toBeTruthy();
    expect(composer().getAttribute('aria-describedby')).toBe('relay-composer-hint');
  });

  it('explains an empty stream in plain words', async () => {
    backend.rollup = rollup({ needsYou: [], stalled: [], working: [], active: [], idle: [] });
    backend.messages = [];
    await desk();
    expect(screen.getByTestId('relay-stream-empty').textContent).toContain('Nothing has happened yet');
  });

  it('says the live state could not be read and recovers on Retry', async () => {
    backend.relayRollup.mockRejectedValueOnce(new Error('database is locked'));
    backend.relayStream.mockRejectedValueOnce(new Error('database is locked'));
    render(<RelayDesk />);

    const rollupAlert = await screen.findByTestId('rollup-error');
    expect(rollupAlert.textContent).toContain('Live fleet state is unavailable: ');
    expect(rollupAlert.textContent).toContain('database is locked');
    expect((await screen.findByTestId('relay-stream-error')).textContent).toContain('database is locked');

    fireEvent.click(within(rollupAlert).getByRole('button', { name: 'Retry' }));

    expect(await screen.findByTestId('rollup-card-needs-you/10')).toBeTruthy();
    await waitFor(() => expect(screen.queryByTestId('relay-stream-error')).toBeNull());
    expect(screen.getByTestId(`relay-row-${asked.message.id}`)).toBeTruthy();
  });
});

describe('Relay composer', () => {
  it('sends plain text to Companion across every Mesh and adopts the task it starts', async () => {
    backend.relaySend.mockResolvedValueOnce(sent({ companionTask: task() }));
    await desk();
    type('What needs me today?');
    expect(screen.getByTestId('relay-composer-hint').textContent).toBe('Asks Companion across every Mesh');
    send();

    await waitFor(() => expect(backend.relaySend).toHaveBeenCalledWith('What needs me today?', []));
    await waitFor(() => expect(composer().value).toBe(''));
    expect(useCompanionStore.getState().task?.id).toBe('task-1');
    expect((await screen.findByTestId('relay-companion-busy')).textContent).toContain('Reading the fleet');
  });

  it('scopes Companion to the one Mesh that is named', async () => {
    await desk();
    type('@web what is left?');
    send();
    await waitFor(() => expect(backend.relaySend).toHaveBeenCalledWith('what is left?', [{ kind: 'mesh', meshId: 2 }]));
  });

  it('runs a direct command without Companion, dives into Workspace and offers one way back', async () => {
    render(<ShellModeSwitch />);
    await desk();
    type('/channel @web');
    expect(screen.getByTestId('relay-composer-hint').dataset.route).toBe('command');
    send();

    expect(backend.relaySend).not.toHaveBeenCalled();
    expect(useUIStore.getState()).toMatchObject({ shellMode: 'workspace', viewMode: 'chat', cameFromRelay: true });
    expect(useMeshStore.getState().selectedMeshId).toBe(2);

    fireEvent.click(await screen.findByTestId('back-to-relay'));
    expect(useUIStore.getState()).toMatchObject({ shellMode: 'relay', cameFromRelay: false, viewMode: 'chat' });
    expect(useMeshStore.getState().selectedMeshId).toBe(2);
  });

  it('refuses an unknown mention before anything is sent', async () => {
    await desk();
    type('@nowhere do it');
    expect(screen.getByTestId('relay-composer-hint').dataset.route).toBe('error');
    send();
    expect((await screen.findByRole('alert')).textContent).toContain('@nowhere');
    expect(backend.relaySend).not.toHaveBeenCalled();
    expect(composer().value).toBe('@nowhere do it');
  });

  it('says Companion is busy, sends nothing, and offers Cancel & send', async () => {
    useCompanionStore.setState({ task: task() });
    await desk();
    type('And the docs Mesh?');
    send();

    const prompt = await screen.findByTestId('relay-busy-prompt');
    expect(prompt.textContent).toContain('Companion is busy');
    expect(backend.relaySend).not.toHaveBeenCalled();
    expect(composer().value).toBe('And the docs Mesh?');

    backend.cancelCompanionTask.mockImplementationOnce(async () => {
      useCompanionStore.setState({ task: task({ status: 'cancelled' }) });
    });
    fireEvent.click(within(prompt).getByRole('button', { name: 'Cancel & send' }));
    await waitFor(() => expect(backend.relaySend).toHaveBeenCalledWith('And the docs Mesh?', []));
    expect(backend.cancelCompanionTask).toHaveBeenCalledWith('task-1');
  });

  it('still messages a node directly while Companion is busy', async () => {
    useCompanionStore.setState({ task: task() });
    await desk();
    type('@api/fix-login rebase on main');
    send();
    await waitFor(() => expect(backend.relaySend).toHaveBeenCalledWith('rebase on main', [{ kind: 'node', meshId: 1, nodeId: 10 }]));
    expect(screen.queryByTestId('relay-busy-prompt')).toBeNull();
  });

  it('fails loudly and keeps the draft when Companion cannot start', async () => {
    backend.relaySend.mockResolvedValueOnce(sent({ failures: [{ target: 'Companion', message: 'Rate limit reached. Try again in 4 minutes.' }] }));
    await desk();
    type('Catch me up');
    send();
    expect((await screen.findByRole('alert')).textContent).toBe('Companion: Rate limit reached. Try again in 4 minutes.');
    expect(composer().value).toBe('Catch me up');
    expect(backend.relaySend).toHaveBeenCalledTimes(1);
  });

  it('never hides what was just sent behind the active filter', async () => {
    await desk();
    act(() => { toggleRelayKind('merged'); useRelayStore.setState({ meshFilter: 2 }); });
    type('Catch me up');
    send();
    await waitFor(() => expect(backend.relaySend).toHaveBeenCalled());
    await waitFor(() => expect(useRelayStore.getState().kinds).toEqual([]));
    expect(useRelayStore.getState().meshFilter).toBeNull();
  });

  it('suggests Meshes and nodes for an @ and inserts the chosen mention', async () => {
    await desk();
    type('@we');
    const options = within(screen.getByRole('listbox', { name: 'Meshes and nodes' })).getAllByRole('option');
    expect(options.map(option => option.textContent)).toEqual(['webMesh']);
    fireEvent.keyDown(composer(), { key: 'Enter' });
    expect(composer().value).toBe('@web ');
    expect(backend.relaySend).not.toHaveBeenCalled();
  });
});

describe('Relay stream', () => {
  it('narrows to any combination of event types and back without losing rows', async () => {
    backend.messages = [asked, merged, progress(3, 20, 2, 'Rebased and rerunning the suite.', NOW - 50_000), run(4, 'completed'), {
      seq: 5, category: 'directive', meshId: 1,
      message: { id: 'd1', at: NOW - 15_000, author: 'You', kind: 'user', text: 'rebase on main', recipient: 'fix-login', recipientNodeId: 10 },
    }, run(6, 'failed')];
    await desk();
    const kind = (id: string) => screen.getByTestId(`relay-kind-${id}`);
    expect(categories()).toHaveLength(6);
    expect(kind('all').getAttribute('aria-pressed')).toBe('true');

    fireEvent.click(kind('merged'));
    expect(categories()).toEqual(['pr_merged']);
    fireEvent.click(kind('updates'));
    expect(categories()).toEqual(['pr_merged', 'progress']);
    expect(kind('all').getAttribute('aria-pressed')).toBe('false');
    fireEvent.click(kind('merged'));
    expect(categories()).toEqual(['progress']);
    fireEvent.click(kind('updates'));
    expect(categories()).toHaveLength(6);

    fireEvent.click(kind('failed'));
    expect(rows().map(entry => entry.dataset.testid)).toEqual(['relay-row-m/2/circuit/6/failed']);
    fireEvent.click(kind('all'));
    expect(categories()).toHaveLength(6);
  });

  it('restores the chosen types, Mesh and message length, and drops a saved Mesh that is gone', async () => {
    const first = await desk();
    fireEvent.click(screen.getByTestId('relay-kind-merged'));
    fireEvent.click(screen.getByRole('button', { name: 'Full messages' }));
    fireEvent.change(screen.getByRole('combobox', { name: 'Show one Mesh' }), { target: { value: '2' } });
    expect(savedRelayView()).toEqual({ kinds: ['merged'], meshFilter: 2, fullMessages: true });
    first.unmount();

    resetRelayStoreForTests();
    useRelayStore.setState({ ...savedRelayView(), kinds: [], meshFilter: 99 });
    await desk();
    expect(categories()).toEqual(['needs_you', 'pr_merged']);
    expect((screen.getByRole('combobox', { name: 'Show one Mesh' }) as HTMLSelectElement).value).toBe('');

    localStorage.setItem('buildmesh.relay.view.v1', '{"kinds":["nonsense","merged"],"meshFilter":"2"}');
    expect(savedRelayView()).toEqual({ kinds: ['merged'], meshFilter: null, fullMessages: false });
  });

  it('gives each event its own icon and the waiting glyph only to what waits on the person', async () => {
    backend.messages = [asked, merged, run(3, 'completed'), run(4, 'failed'), run(5, 'cancelled'),
      progress(6, 20, 2, 'Rebased.', NOW - 5_000), {
        seq: 7, category: 'failed', meshId: 2,
        message: { id: 'm/2/status/20/t/error', at: NOW, author: 'fix-nav', nodeId: 20, kind: 'node', text: 'The session ended with an error', event: 'status', status: 'error' },
      }];
    await desk();
    expect(rows().map(entry => [entry.dataset.category, icon(entry)])).toEqual([
      ['needs_you', 'waiting'], ['pr_merged', 'merged'], ['circuit_outcome', 'circuit'], ['circuit_outcome', 'failed'],
      ['circuit_outcome', 'circuit'], ['progress', 'update'], ['failed', 'failed'],
    ]);
    const waiting = within(row(asked.message.id)).getByRole('img', { name: 'Needs you' });
    expect(waiting.getAttribute('class')).toContain('status-waiting');
    expect(waiting.querySelectorAll('circle')).toHaveLength(2);
    expect(within(screen.getByTestId('rollup-card-needs-you/10')).getByRole('img', { name: 'Needs you' }).innerHTML).toBe(waiting.innerHTML);
  });

  it('shows issues and pull requests opened and closed on GitHub, linked, under one filter', async () => {
    const issue = (seq: number, category: 'issue_opened' | 'issue_closed', stateReason?: string): RelayMessage => ({
      seq, category, meshId: 2,
      issue: { number: seq, url: `https://github.com/octo/web/issues/${seq}`, title: `Issue ${seq}`, stateReason },
      message: { id: `github/2/${seq}`, at: NOW - 60_000 + seq, author: 'octocat', kind: 'system', text: 'raw text' },
    });
    const pull = (seq: number, category: 'pr_opened' | 'pr_closed', draft?: boolean): RelayMessage => ({
      seq, category, meshId: 2,
      message: {
        id: `github/2/${seq}`, at: NOW - 60_000 + seq, author: 'octocat', kind: 'system', text: 'raw text', event: 'pr',
        pr: { number: seq, url: `https://github.com/octo/web/pull/${seq}`, title: `PR ${seq}`, state: category === 'pr_opened' ? 'open' : 'closed', draft },
      },
    });
    backend.messages = [asked, issue(3, 'issue_opened'), issue(4, 'issue_closed', 'completed'), issue(5, 'issue_closed', 'not_planned'),
      pull(6, 'pr_opened'), pull(7, 'pr_opened', true), pull(8, 'pr_closed')];
    await desk();
    fireEvent.click(screen.getByTestId('relay-kind-github'));
    expect(rows().map(entry => [icon(entry), entry.querySelector('p')?.textContent])).toEqual([
      ['issue_opened', 'Opened issue#3 Issue 3'], ['issue_closed', 'Closed issue#4 Issue 4'], ['issue_closed', 'Closed as not planned#5 Issue 5'],
      ['pr_opened', 'Opened PR#6 PR 6'], ['pr_opened', 'Opened draft PR#7 PR 7'], ['pr_closed', 'Closed without merging#8 PR 8'],
    ]);
    expect(within(row('github/2/3')).getByTitle('Open issue #3 on GitHub')).toBeTruthy();
    expect(within(row('github/2/8')).getByTitle('Open pull request #8 on GitHub')).toBeTruthy();
    expect(within(row('github/2/3')).getByRole('button', { name: 'web' })).toBeTruthy();
  });

  it('says what a Circuit Run did without its number, and opens the run and its node', async () => {
    backend.messages = [
      run(3, 'cancelled', { subject: 'Fix the login parser', lastStep: 'agent_review', durationMs: 42 * 60_000, nodeId: 20, nodeName: 'fix-nav' }),
      run(4, 'completed', { subject: 'removed-node', nodeId: 77, nodeName: 'removed-node' }),
    ];
    await desk();
    const cancelled = row('m/2/circuit/3/cancelled');
    expect(cancelled.textContent).toContain('Agent review was cancelled · Fix the login parser · stopped at agent review · ran 42 min');
    expect(cancelled.textContent).not.toContain('5008');
    const finished = row('m/2/circuit/4/completed');
    expect(within(finished).getAllByText('removed-node')).toHaveLength(1);
    expect(within(finished).queryByRole('button', { name: 'removed-node' })).toBeNull();

    fireEvent.click(within(cancelled).getByRole('button', { name: /Agent review was cancelled/ }));
    expect(useUIStore.getState().pendingCircuitRunFocus).toBe(5008);
    fireEvent.click(within(cancelled).getByRole('button', { name: 'fix-nav' }));
    expect(useUIStore.getState()).toMatchObject({ viewMode: 'single', shellMode: 'workspace' });
  });

  it('names the Mesh and node on every row and opens each from its name', async () => {
    await desk();
    const entry = row(merged.message.id);
    expect(within(entry).getByRole('button', { name: 'fix-nav' }).className).toContain('font-semibold');
    fireEvent.click(within(entry).getByRole('button', { name: 'web' }));
    expect(useUIStore.getState()).toMatchObject({ viewMode: 'chat', cameFromRelay: true });
    expect(useMeshStore.getState().selectedMeshId).toBe(2);
    fireEvent.click(within(entry).getByRole('button', { name: 'fix-nav' }));
    expect(useUIStore.getState().viewMode).toBe('single');
  });

  it('names a source once for a run of its rows, and again for a new source, after ten minutes, or when it needs the person', async () => {
    const at = new Date(NOW).setHours(12, 0, 0, 0);
    const minute = 60_000;
    const failedRun = { ...run(7, 'failed', { nodeId: 10, nodeName: 'fix-login' }), meshId: 1 };
    backend.messages = [
      progress(1, 20, 2, 'First.', at), progress(2, 20, 2, 'Second.', at + 4 * minute), progress(3, 20, 2, 'Third.', at + 11 * minute),
      progress(4, 10, 1, 'Other node.', at + 12 * minute),
      { ...asked, seq: 5, message: { ...asked.message, at: at + 13 * minute } },
      progress(6, 10, 1, 'Carrying on.', at + 14 * minute),
      { ...failedRun, message: { ...failedRun.message, at: at + 15 * minute } },
    ];
    await desk();
    expect(rows().map(entry => entry.dataset.continued === 'true')).toEqual([false, true, false, false, false, true, false]);
    expect(rows().map(entry => within(entry).queryAllByRole('button', { name: /^fix-/ }).length)).toEqual([1, 0, 1, 1, 1, 0, 1]);
    expect(rows()[1].textContent).toContain('Same source as above');

    fireEvent.change(screen.getByRole('combobox', { name: 'Show one Mesh' }), { target: { value: '2' } });
    expect(rows().map(entry => entry.dataset.continued === 'true')).toEqual([false, true, false]);
  });

  it('addresses the node of a row from Reply, keeps the draft, takes the focus and sends nothing', async () => {
    await desk();
    type('rebase on main');
    composer().blur();
    const reply = within(row(asked.message.id)).getByRole('button', { name: 'Reply to fix-login' });
    fireEvent.click(reply);
    expect(composer().value).toBe('@api/fix-login rebase on main');
    expect(document.activeElement).toBe(composer());
    composer().blur();
    fireEvent.click(reply);
    expect(composer().value).toBe('@api/fix-login rebase on main');
    expect(document.activeElement).toBe(composer());
    expect(backend.relaySend).not.toHaveBeenCalled();
  });

  it('offers Reply for the recipient of your message and the node of a run, and never for a node that cannot answer', async () => {
    const directive: RelayMessage = { seq: 3, category: 'directive', meshId: 1,
      message: { id: 'directive', at: NOW - 30_000, author: 'You', kind: 'user', text: 'Rebase', recipient: 'fix-login', recipientNodeId: 10 } };
    backend.messages = [directive, run(4, 'completed', { nodeId: 20, nodeName: 'fix-nav' }), run(5, 'failed'), progress(6, 99, 2, 'Closed since', NOW)];
    await desk();
    const replies = () => rows().map(element => within(element).queryByRole('button', { name: /^Reply to/ })?.getAttribute('aria-label') ?? null);
    expect(replies()).toEqual(['Reply to fix-login', 'Reply to fix-nav', null, null]);
    act(() => seedAgentNodes([
      makeAgentNode({ id: 10, mesh_id: 1, position: 0, name: 'fix-login', provider: 'terminal', status: 'running' }),
      makeAgentNode({ id: 20, mesh_id: 2, position: 0, name: 'fix-nav', provider: 'codex', status: 'lost' }),
    ]));
    expect(replies()).toEqual([null, null, null, null]);
  });

  it('dims what follows the first sentence of an update, but never part of an open question', async () => {
    const text = 'The cookie is set in two places. Which one should own expiry?';
    backend.messages = [progress(1, 20, 2, text, NOW - 2_000), { ...asked, seq: 2, message: { ...asked.message, text, at: NOW - 1_000 } }];
    await desk();
    const bright = (element: HTMLElement) => element.querySelector('p > .text-text-primary:not(.font-semibold)')?.textContent;
    expect(bright(rows()[0])).toBe('The cookie is set in two places.');
    expect(bright(rows()[1])).toBe(text);
  });

  it('keeps the rail unbroken when it names the same source again, and breaks it for a new source or day', async () => {
    const noon = new Date(NOW).setHours(12, 0, 0, 0);
    const minute = 60_000;
    const midnight = new Date(noon + 24 * 60 * minute).setHours(0, 0, 0, 0);
    backend.messages = [
      progress(1, 10, 1, 'Working.', noon),
      { ...asked, seq: 2, message: { ...asked.message, at: noon + minute } },
      progress(3, 10, 1, 'Carrying on.', noon + 2 * minute),
      progress(4, 10, 1, 'Still going.', noon + 12 * minute),
      progress(5, 20, 2, 'Other node.', noon + 13 * minute),
      progress(6, 20, 2, 'Late.', midnight - minute),
      progress(7, 20, 2, 'Early.', midnight + minute),
    ];
    await desk();
    const flags = (name: string) => rows().map(entry => entry.dataset[name] === 'true');
    expect(flags('continued')).toEqual([false, false, true, false, false, false, false]);
    expect(flags('runStart')).toEqual([true, false, false, false, true, false, true]);
    expect(rows().map(entry => entry.classList.contains('mt-2'))).toEqual(flags('runStart'));
    expect(within(rows()[6]).getByRole('button', { name: 'fix-nav' })).toBeTruthy();
    expect(rows()[6].closest('li')?.querySelector('[role="separator"]')).toBeTruthy();
  });

  it('names a node again after the user writes to it', async () => {
    backend.messages = [progress(1, 10, 1, 'Before.', NOW - 3_000), {
      seq: 2, category: 'directive', meshId: 1,
      message: { id: 'd1', at: NOW - 2_000, author: 'You', kind: 'user', text: 'rebase', recipient: 'fix-login', recipientNodeId: 10 },
    }, progress(3, 10, 1, 'After.', NOW - 1_000)];
    await desk();
    expect(rows().map(entry => entry.dataset.continued)).toEqual([undefined, undefined, undefined]);
    fireEvent.click(within(rows()[1]).getByRole('button', { name: 'fix-login' }));
    expect(useUIStore.getState().viewMode).toBe('single');
  });

  it('reads a table as phrases and leads with the first sentence', () => {
    const text = 'Both jobs run.\n\n| Job | State |\n|---|:--:|\n| Scan | due at 19:20 |\n| Pair | playing | early |\n\nMore later.';
    expect(headlineOf(text)).toBe('Both jobs run. Scan: due at 19:20 · Pair: playing, early · More later.');
    expect(headlineOf('Run `a | b` first.\nThen stop.')).toBe('Run a | b first. Then stop.');
    expect(headlineOf('| Job | State |\n|---|---|')).toContain('Job | State');
    expect(splitLead('Fixed v1.2.3, e.g. the parser. Next is the suite.')).toEqual(['Fixed v1.2.3, e.g. the parser.', ' Next is the suite.']);
    for (const [lead, rest] of [
      ['Done.', ' Next step is bigger.'],
      ['All green.', ' Waiting on two approvals. Then ship.'],
      ['Fixed the parser, e.g. The tests pass.', ' Next.'],
      ['Compared it with the old one, i.e. The slow path!', ' Next.'],
      ['See Fig. 2 and No. 7.', ' Next.'],
      ['No.', ' That path is unused.'],
      ['He said "stop."', ' Then it stopped.'],
      ['Scan: due', ' · Pair: playing'],
      ['1. Rebase the branch.', ' Then test.'],
      ['Done.', ' npm test passes. All good.'],
      ['Moved the parser, lexer etc. into one file.', ' Next.'],
      ['Hold on... still running.', ' Next.'],
    ]) expect(splitLead(lead + rest)).toEqual([lead, rest]);
    expect(splitLead('One sentence only')).toEqual(['One sentence only', '']);
  });

  it('shows a long update as its first lines, opens it in place, and opens all with Full messages', async () => {
    const text = `## Root cause\n**The cookie** is set in \`auth.ts\` and again in the gateway.\n\n- Moved expiry\n  to the gateway\n- Added a test for both`;
    backend.messages = [progress(3, 20, 2, text, NOW - 5_000), progress(4, 10, 1, 'Rebased on main.', NOW)];
    await desk();
    const long = rows()[0];
    const closed = within(long).getByRole('button', { name: /Root cause/ });
    expect(closed.textContent).toBe('Root cause · The cookie is set in auth.ts and again in the gateway. Moved expiry to the gateway · Added a test for both');
    expect(closed.getAttribute('aria-expanded')).toBe('false');
    fireEvent.click(closed);
    expect(await within(long).findByRole('heading', { name: 'Root cause' })).toBeTruthy();
    fireEvent.click(within(long).getByRole('button', { name: 'Show less' }));
    expect(within(long).queryByRole('heading', { name: 'Root cause' })).toBeNull();
    expect(rows()[1].querySelector('[aria-expanded]')).toBeNull();

    fireEvent.click(screen.getByRole('button', { name: 'Full messages' }));
    expect(await within(long).findByRole('heading', { name: 'Root cause' })).toBeTruthy();
    expect(within(long).queryByRole('button', { name: 'Show less' })).toBeNull();
  });

  it('draws the latest 200 rows and adds earlier ones on request', async () => {
    backend.messages = Array.from({ length: 230 }, (_, index) => progress(index + 1, 20, 2, `Step ${index + 1} done.`, NOW - (230 - index) * 1_000));
    await desk();
    expect(rows()).toHaveLength(200);
    expect(rows()[0].textContent).toContain('Step 31 done.');
    fireEvent.click(screen.getByRole('button', { name: 'Show earlier' }));
    expect(rows()).toHaveLength(230);
    expect(screen.queryByRole('button', { name: 'Show earlier' })).toBeNull();
  });

  it('narrows the timeline to one Mesh and back', async () => {
    await desk();
    const picker = screen.getByRole('combobox', { name: 'Show one Mesh' }) as HTMLSelectElement;
    expect([...picker.options].map(option => option.textContent)).toEqual(['All Meshes', 'api', 'web']);
    fireEvent.change(picker, { target: { value: '2' } });
    expect(categories()).toEqual(['pr_merged']);
    fireEvent.change(picker, { target: { value: '' } });
    expect(categories()).toEqual(['needs_you', 'pr_merged']);
  });

  it('shows a cross-Mesh action card with every target and lets the user confirm it', async () => {
    const respond = vi.fn(async () => undefined);
    useCompanionStore.setState({ task: task({ status: 'confirming', confirmation: 'Send a message to 2 nodes?' }), respond });
    backend.messages = [{
      seq: 5, category: 'action',
      message: {
        id: 'action/task-1/0', at: NOW, author: 'Companion', kind: 'assistant', text: 'Send a message to 2 nodes',
        action: {
          kind: 'message_nodes', state: 'proposed', taskId: 'task-1', summary: 'Send a message to 2 nodes',
          fields: [{ label: 'Recipients', value: 'api / fix-login, web / fix-nav' }, { label: 'Message', value: 'Rebase' }], results: [],
        },
      },
    }];
    await desk();
    const card = screen.getByTestId('chat-action-action/task-1/0');
    expect(card.dataset.state).toBe('awaiting');
    expect(within(card).getByText('api / fix-login, web / fix-nav')).toBeTruthy();
    fireEvent.click(within(card).getByRole('button', { name: 'Confirm: Send a message to 2 nodes' }));
    expect(respond).toHaveBeenCalledWith(true);
  });

  it('names each skipped target on a partly done card', async () => {
    backend.messages = [{
      seq: 6, category: 'action',
      message: {
        id: 'action/task-9/0', at: NOW, author: 'Companion', kind: 'assistant', text: 'Partly done',
        action: {
          kind: 'message_nodes', state: 'partial', taskId: 'task-9', summary: 'Send a message to 2 nodes', fields: [],
          results: [{ label: 'api / fix-login', nodeId: 10 }, { label: 'web / gone', error: 'Skipped: this node no longer exists' }],
        },
      },
    }];
    await desk();
    const card = screen.getByTestId('chat-action-action/task-9/0');
    expect(within(card).getByText('Partly done')).toBeTruthy();
    expect(within(card).getByText('Failed: Skipped: this node no longer exists')).toBeTruthy();
    expect(within(card).getByRole('button', { name: 'api / fix-login' }).title).toBe('Open api / fix-login');
    expect(within(card).queryByRole('button', { name: 'web / gone' })).toBeNull();
  });
});

describe('Shell Mode switch', () => {
  it('is quiet when no node needs the user', () => {
    useUIStore.setState({ shellMode: 'workspace' });
    useRelayStore.setState({ rollup: rollup({ needsYou: [] }) });
    render(<ShellModeSwitch />);
    expect(screen.queryByTestId('shell-mode-needs-you')).toBeNull();
    expect(screen.getByRole('button', { name: 'Relay' }).getAttribute('aria-pressed')).toBe('false');
    expect(screen.queryByRole('radiogroup')).toBeNull();
    expect(screen.queryByRole('button', { name: 'Workspace' })).toBeNull();
    expect(screen.queryByTestId('back-to-relay')).toBeNull();
  });

  it('shows only an amber count when nodes need the user, and switches on click', () => {
    useUIStore.setState({ shellMode: 'workspace' });
    useRelayStore.setState({ rollup: rollup({ needsYou: [question, { ...question, key: 'needs-you/11' }], stalled: [quiet] }) });
    render(<ShellModeSwitch />);
    const badge = screen.getByTestId('shell-mode-needs-you');
    expect(badge.textContent).toBe('2');
    expect(badge.className).toContain('text-status-warning-strong');
    const relay = screen.getByRole('button', { name: 'Relay, 2 nodes need you' });
    expect(relay.className).not.toMatch(/cyan|red|violet/);

    fireEvent.click(relay);
    expect(useUIStore.getState().shellMode).toBe('relay');
  });
});

describe('Shell Mode switch at narrower title bars', () => {
  it('folds to one labelled toggle that still shows the amber count', () => {
    useUIStore.setState({ shellMode: 'workspace' });
    useRelayStore.setState({ rollup: rollup({ needsYou: [question] }) });
    render(<ShellModeSwitch size="toggle" />);
    expect(screen.queryByRole('radiogroup')).toBeNull();
    const toggle = screen.getByRole('button', { name: 'Relay, 1 node needs you' });
    expect(toggle.getAttribute('aria-pressed')).toBe('false');
    expect(toggle.textContent).toContain('Relay');
    expect(screen.getByTestId('shell-mode-needs-you').textContent).toBe('1');

    fireEvent.click(toggle);
    expect(useUIStore.getState().shellMode).toBe('relay');
    expect(screen.getByRole('button', { name: 'Relay, 1 node needs you' }).getAttribute('aria-pressed')).toBe('true');
    fireEvent.click(screen.getByRole('button', { name: 'Relay, 1 node needs you' }));
    expect(useUIStore.getState().shellMode).toBe('workspace');
  });

  it('folds to an icon that keeps its name, and Back to Relay becomes an arrow', () => {
    useUIStore.setState({ shellMode: 'workspace', cameFromRelay: true });
    useRelayStore.setState({ rollup: rollup({ needsYou: [] }) });
    render(<ShellModeSwitch size="icon" />);
    const toggle = screen.getByRole('button', { name: 'Relay' });
    expect(toggle.textContent).toBe('');
    expect(screen.queryByTestId('shell-mode-needs-you')).toBeNull();
    const back = screen.getByRole('button', { name: 'Back to Relay' });
    expect(back.textContent).toBe('←');
    fireEvent.click(back);
    expect(useUIStore.getState().shellMode).toBe('relay');
  });
});

describe('Relay briefing', () => {
  const HOUR = 60 * 60_000;
  const LEFT = NOW - 3 * HOUR;
  const finish = (nodeId: number, name: string, agoMs: number, text: string, overrides: Partial<RollupFinish> = {}): RollupFinish => ({
    key: `finished/${nodeId}`, meshId: 1, meshName: 'api', nodeId, name, status: 'ready', text, sinceMs: NOW - agoMs, ...overrides,
  });
  const away = () => resetPresenceForTests({
    lastInputAt: NOW,
    briefing: { from: LEFT, backAt: NOW - 1000, readMs: 0, caughtUp: false, open: true, hadUnseen: false, seen: {} },
  });
  const finishes = [
    finish(10, 'fix-login', HOUR, 'Login is fixed. Shall I do logout too?', { messageId: 'm/1/done' }),
    finish(30, 'waits-a-week', 7 * 24 * HOUR, 'Ready for the next step once the key arrives.'),
  ];
  const said = progress(4, 10, 1, 'Login is fixed. Shall I do logout too?', NOW - HOUR);
  const done: RelayMessage = { ...said, message: { ...said.message, id: 'm/1/done' } };

  beforeEach(() => {
    backend.rollup = rollup({ needsYou: [], stalled: [], finished: finishes });
    backend.messages = [progress(3, 20, 2, 'Before you left', LEFT - 60_000), done, progress(5, 20, 2, 'Nav tests rewritten', NOW - 60_000)];
  });

  it('is not there while the person has not been away', async () => {
    await desk();
    expect(screen.queryByTestId('relay-briefing')).toBeNull();
    expect(screen.queryByTestId('relay-left')).toBeNull();
    expect(screen.getByTestId('relay-working')).toBeTruthy();
    expect(rows()).toHaveLength(3);
    expect(row('m/1/done').textContent).toContain('Finished:');
  });

  it('says who finished, who is still going, and folds what is old', async () => {
    away();
    await desk();
    const briefing = screen.getByTestId('relay-briefing');
    const finished = within(briefing).getByRole('region', { name: '1 finished' });
    expect(finished.textContent).toContain('Login is fixed. Shall I do logout too?');
    expect(briefing.textContent).not.toContain('waits-a-week');
    const going = within(briefing).getByRole('region', { name: '2 still going' });
    expect(going.textContent).toContain('Nav tests rewritten');
    fireEvent.click(within(going).getByRole('button', { name: '1 update from fix-nav' }));
    expect(within(going).getByRole('list', { name: 'Latest updates from fix-nav' }).textContent).not.toContain('Before you left');
    fireEvent.click(within(briefing).getByRole('button', { name: /1 older node, nothing new/ }));
    expect(within(briefing).getByRole('list', { name: 'Older nodes' }).textContent).toContain('waits-a-week');
    expect(screen.queryByTestId('relay-working')).toBeNull();
  });

  it('keeps every timeline row and marks where the person left', async () => {
    away();
    await desk();
    expect(rows()).toHaveLength(3);
    const line = screen.getByTestId('relay-left');
    expect(rows()[0].compareDocumentPosition(line)).toBe(Node.DOCUMENT_POSITION_FOLLOWING);
    expect(row('m/1/done').compareDocumentPosition(line)).toBe(Node.DOCUMENT_POSITION_PRECEDING);
  });

  it('opens the timeline at that line', async () => {
    const box = Element.prototype.getBoundingClientRect;
    const spy = vi.spyOn(Element.prototype, 'getBoundingClientRect').mockImplementation(function (this: Element) {
      return this.getAttribute('data-testid') === 'relay-left' ? new DOMRect(0, 300, 10, 10) : box.call(this);
    });
    away();
    await desk();
    expect(screen.getByRole('log', { name: 'Relay messages' }).closest<HTMLElement>('.overflow-y-auto')?.scrollTop).toBe(300);
    spy.mockRestore();
  });

  it.each([[29, true], [31, false]])('drops that line with the briefing, half an hour after catching up (%i min)', async (minutes, shown) => {
    away();
    useRelayPresence.setState(({ briefing }) => ({ briefing: { ...briefing!, caughtUp: true, open: false, caughtUpAt: Date.now() - minutes * 60_000 } }));
    await desk();
    expect(screen.queryByTestId('relay-left') !== null).toBe(shown);
    expect(screen.queryByTestId('relay-briefing') !== null).toBe(shown);
    expect(rows()).toHaveLength(3);
  });

  it('counts opening a finished node by its name as having looked', async () => {
    away();
    await desk();
    fireEvent.click(within(screen.getByTestId('briefing-finished/10')).getByRole('button', { name: 'fix-login' }));
    expect(useUIStore.getState().shellMode).toBe('workspace');
    expect(useRelayPresence.getState().briefing).toMatchObject({ caughtUp: true, open: false });
  });

  it('drafts a reply to the node and sends nothing', async () => {
    away();
    await desk();
    fireEvent.click(within(screen.getByTestId('briefing-finished/10')).getByRole('button', { name: 'Reply to fix-login' }));
    expect(composer().value).toBe('@api/fix-login ');
    expect(backend.relaySend).not.toHaveBeenCalled();
  });

  it('holds every Reply while a message is being sent, so the tag is not cleared with the sent draft', async () => {
    const waiting: RollupCard = { ...question, signal: 'input', choices: undefined };
    backend.rollup = rollup({ needsYou: [waiting], finished: [finish(10, 'fix-login', HOUR, 'The login is fixed')] });
    away();
    await desk();
    let deliver = (_: RelaySendOutcome) => {};
    backend.relaySend.mockImplementation(() => new Promise(resolve => { deliver = resolve; }));
    const replies = () => screen.getAllByRole('button', { name: /^(Reply to|Draft a reply)/ }) as HTMLButtonElement[];
    expect(within(screen.getByTestId('relay-briefing')).getByRole('button', { name: 'Reply to fix-login' })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Draft a reply' })).toBeTruthy();
    expect(replies().some(button => button.disabled)).toBe(false);
    type('@web/fix-nav rebase');
    send();
    await waitFor(() => expect(replies().every(button => button.disabled)).toBe(true));
    await act(async () => { deliver(sent()); });
    await waitFor(() => expect(replies().some(button => button.disabled)).toBe(false));
  });

  it('is caught up once the last finished node is opened, and can be shown again', async () => {
    away();
    await desk();
    fireEvent.click(within(screen.getByTestId('relay-briefing')).getByRole('button', { name: 'Open node fix-login' }));
    expect(useRelayPresence.getState().briefing?.caughtUp).toBe(true);
    expect(useUIStore.getState().shellMode).toBe('workspace');
    expect(screen.getByTestId('relay-briefing').textContent).toContain('Caught up');
    fireEvent.click(screen.getByRole('button', { name: 'Show briefing' }));
    expect(screen.getByTestId('briefing-finished/10').dataset.seen).toBe('true');
    fireEvent.click(screen.getByRole('button', { name: 'Fold' }));
    expect(screen.queryByRole('region', { name: '1 finished' })).toBeNull();
  });

  it('lists a failure apart, without a reply to a dead session', async () => {
    backend.rollup = rollup({ needsYou: [], stalled: [], finished: [finish(10, 'fix-login', HOUR, 'The login expired', { status: 'error' })] });
    away();
    await desk();
    const failed = screen.getByRole('region', { name: '1 stopped with an error' });
    expect(failed.textContent).toContain('Stopped: The login expired');
    expect(within(failed).queryByRole('button', { name: /Reply/ })).toBeNull();
  });
});
