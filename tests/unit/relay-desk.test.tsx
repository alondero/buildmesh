import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import RelayDesk from '../../src/components/Relay/RelayDesk';
import { ShellModeSwitch } from '../../src/components/TitleBar/ShellModeSwitch';
import { useCompanionStore } from '../../src/stores/companionStore';
import { useMeshStore } from '../../src/stores/meshStore';
import { refreshRollup, refreshStream, resetRelayStoreForTests, setRelayFilter, useRelayStore } from '../../src/stores/relayStore';
import { useUIStore } from '../../src/stores/uiStore';
import { seedAgentNodes } from './helpers/seedAgentNodes';
import { makeAgentNode } from './helpers/makeAgentNode';
import type { CompanionTask } from '../../src/types/generated/CompanionTask';
import type { FleetRollup } from '../../src/types/generated/FleetRollup';
import type { Mesh } from '../../src/types/generated/Mesh';
import type { RelayMessage } from '../../src/types/generated/RelayMessage';
import type { RelaySendOutcome } from '../../src/types/generated/RelaySendOutcome';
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
    expect(within(needsYou).getByText('api / fix-login')).toBeTruthy();
    const stalled = screen.getByTestId('rollup-card-stalled/20');
    expect(within(stalled).getByText('web / fix-nav')).toBeTruthy();
    expect(within(stalled).getByText('Quiet')).toBeTruthy();

    const stream = screen.getByRole('log', { name: 'Relay messages' });
    expect(within(stream).getAllByRole('listitem').map(row => row.dataset.category)).toEqual(['needs_you', 'pr_merged']);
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

  it('clears a resolved question from the queue at once while the stream keeps it without live answers', async () => {
    await desk();
    const row = screen.getByTestId(`relay-row-${asked.message.id}`);
    expect(within(row).getByRole('button', { name: 'Existing parser' })).toHaveProperty('disabled', false);

    backend.rollup = rollup({ needsYou: [], stalled: [], generatedAt: NOW + 1 });
    backend.messages = [{ ...asked, seq: 3, resolvedAt: NOW }];
    await act(async () => { await Promise.all([refreshRollup(), refreshStream()]); });

    expect(screen.queryByTestId('rollup-card-needs-you/10')).toBeNull();
    expect(screen.queryByTestId('relay-attention')).toBeNull();
    const settled = screen.getByTestId(`relay-row-${asked.message.id}`);
    expect(settled.dataset.resolved).toBe('true');
    expect(within(settled).getByText('asked')).toBeTruthy();
    expect(within(settled).queryByRole('button', { name: 'Existing parser' })).toBeNull();
    expect(within(settled).getByText('Existing parser')).toBeTruthy();
    expect(within(settled).queryByRole('button', { name: /^Reply/ })).toBeNull();
  });

  it('shows what is being worked on, for how long, and what merged in the last day, with no model call', async () => {
    backend.messages = [asked, merged, mergedPr(13, 'feat(ui): add dark mode', NOW - 2 * 3_600_000),
      mergedPr(14, 'fix: nav overflow', NOW - 3 * 3_600_000), mergedPr(15, 'feat: stale work', NOW - 30 * 3_600_000)];
    await desk();

    const overview = screen.getByTestId('relay-overview');
    const working = within(overview).getByRole('list', { name: 'Working now' }).querySelectorAll(':scope > li');
    expect(working).toHaveLength(2);
    expect(working[0].textContent).toContain('web / Implementation');
    expect(working[0].textContent).toContain('Fix the login parser, at step agent review');
    expect(working[0].textContent).toContain('for 42 min');
    expect(working[1].textContent).toContain('web / fix-nav');
    expect(working[1].textContent).toContain('Rewriting the nav tests');
    expect(working[1].textContent).toContain('for 5 min');

    const titles = (name: string) => [...within(overview).getByRole('list', { name }).querySelectorAll(':scope > li')].map(item => item.textContent);
    expect(titles('Features merged in the last 24 hours')).toEqual([expect.stringContaining('#13 feat(ui): add dark mode')]);
    expect(titles('Fixes merged in the last 24 hours')).toEqual([expect.stringContaining('#14 fix: nav overflow')]);
    expect(titles('Also merged in the last 24 hours')).toEqual([expect.stringContaining('#12 Fix nav')]);
    expect(overview.textContent).not.toContain('stale work');
    expect(screen.getByTestId('relay-overview-summary').textContent).toBe('2 working · 3 merged');

    expect(backend.relaySend).not.toHaveBeenCalled();
    expect(backend.executeCompanionPrompt).not.toHaveBeenCalled();
    expect(backend.relayDigest).not.toHaveBeenCalled();
  });

  it('folds the overview to its summary and remembers that', async () => {
    const first = await desk();
    const toggle = screen.getByRole('button', { name: 'Overview' });
    expect(toggle.getAttribute('aria-expanded')).toBe('true');
    fireEvent.click(toggle);
    expect(screen.queryByRole('list', { name: 'Working now' })).toBeNull();
    expect(screen.getByTestId('relay-overview-summary').textContent).toBe('2 working · 1 merged');
    first.unmount();

    resetRelayStoreForTests();
    await desk();
    expect(screen.getByRole('button', { name: 'Overview' }).getAttribute('aria-expanded')).toBe('false');
  });

  it('spends no space on parts that are empty, and has no section headers', async () => {
    backend.rollup = rollup({ needsYou: [], stalled: [], working: [] });
    backend.messages = [asked];
    await desk();
    const pane = screen.getByTestId('relay-desk');
    expect(screen.queryByTestId('relay-attention')).toBeNull();
    expect(screen.queryByTestId('relay-overview')).toBeNull();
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
    expect(screen.getByTestId('relay-stream-empty').textContent).toContain('Nothing has been promoted yet');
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
    act(() => { setRelayFilter('outcomes'); useRelayStore.setState({ meshFilter: 2 }); });
    type('Catch me up');
    send();
    await waitFor(() => expect(backend.relaySend).toHaveBeenCalled());
    await waitFor(() => expect(useRelayStore.getState().filter).toBe('all'));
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
  it('filters without losing rows and shows human messages apart from incoming ones', async () => {
    backend.messages = [asked, merged, {
      seq: 3, category: 'directive', meshId: 1,
      message: { id: 'd1', at: NOW - 30_000, author: 'You', kind: 'user', text: 'rebase on main', recipient: 'fix-login', recipientNodeId: 10 },
    }, {
      seq: 4, category: 'reply', meshId: 1,
      message: { id: 'm/1/transcript/10/5', at: NOW - 10_000, author: 'fix-login', nodeId: 10, kind: 'node', text: 'Rebased and green.', event: 'transcript' },
    }];
    await desk();
    const categories = () => within(screen.getByRole('log', { name: 'Relay messages' })).getAllByRole('listitem').map(row => row.dataset.category);
    expect(categories()).toEqual(['needs_you', 'pr_merged', 'directive', 'reply']);
    expect(within(screen.getByTestId('relay-row-d1')).getAllByText('You').length).toBeGreaterThan(0);
    expect(within(screen.getByTestId('relay-row-d1')).getByText('to api / fix-login')).toBeTruthy();
    expect(within(screen.getByTestId('relay-row-m/1/transcript/10/5')).getByText('api / fix-login')).toBeTruthy();

    fireEvent.click(screen.getByTestId('relay-filter-needs_you'));
    expect(categories()).toEqual(['needs_you']);
    fireEvent.click(screen.getByTestId('relay-filter-outcomes'));
    expect(categories()).toEqual(['pr_merged']);
    fireEvent.click(screen.getByTestId('relay-filter-companion'));
    expect(categories()).toEqual(['directive', 'reply']);
    fireEvent.click(screen.getByTestId('relay-filter-all'));
    expect(categories()).toHaveLength(4);
  });

  it('draws each row with the Channel row for its kind, labelled mesh / node', async () => {
    backend.messages = [asked, merged, {
      seq: 3, category: 'circuit_outcome', meshId: 2,
      message: {
        id: 'm/2/circuit/1465/cancelled', at: NOW - 20_000, author: 'Circuits', kind: 'system', event: 'circuit',
        text: 'Circuit run #1465 cancelled: Implementation — Fix the login parser',
        circuit: { runId: 1465, name: 'Implementation', state: 'cancelled', subject: 'Fix the login parser', lastStep: 'agent_review', durationMs: 42 * 60_000 },
      },
    }, {
      seq: 4, category: 'failed', meshId: 2,
      message: { id: 'm/2/status/20/t/error', at: NOW - 10_000, author: 'fix-nav', nodeId: 20, kind: 'node', text: 'The session ended with an error', event: 'status', status: 'error' },
    }];
    await desk();

    const mergedRow = screen.getByTestId(`relay-row-${merged.message.id}`);
    const card = within(mergedRow).getByTestId('chat-pr-merged-12');
    expect(within(card).getByText('Merged')).toBeTruthy();
    expect(within(card).getByRole('link', { name: /#12 Fix nav/ })).toBeTruthy();
    expect(within(card).getByText('web / fix-nav')).toBeTruthy();

    const questionRow = screen.getByTestId(`relay-row-${asked.message.id}`);
    const questionCard = within(questionRow).getByTestId('chat-question-10');
    expect(questionCard.firstElementChild?.className).toContain('border-accent-amber/30');
    expect(within(questionCard).getByText('api / fix-login')).toBeTruthy();
    expect(within(questionCard).getByText('needs an answer')).toBeTruthy();

    const run = screen.getByTestId('relay-row-m/2/circuit/1465/cancelled');
    expect(run.textContent).toContain('web / Circuits');
    expect(run.textContent).toContain('Run #1465 cancelled · Implementation · Fix the login parser · stopped at agent review · ran 42 min');
    expect(run.querySelector('svg')).toBeTruthy();

    const failed = screen.getByTestId('relay-row-m/2/status/20/t/error');
    expect(within(failed).getByText('web / fix-nav')).toBeTruthy();
    expect(failed.querySelector('svg')).toBeTruthy();
  });

  it('drafts an answer offered on a stream question into the composer', async () => {
    await desk();
    fireEvent.click(within(screen.getByTestId(`relay-row-${asked.message.id}`)).getByRole('button', { name: 'Use @types/node' }));
    expect(composer().value).toBe('@api/fix-login Use \\@types/node');
    expect(backend.relaySend).not.toHaveBeenCalled();
  });

  it('narrows the stream to one Mesh and back', async () => {
    await desk();
    const categories = () => within(screen.getByRole('log', { name: 'Relay messages' })).getAllByRole('listitem').map(row => row.dataset.category);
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
