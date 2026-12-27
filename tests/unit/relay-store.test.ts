import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { FleetRollup } from '../../src/types/generated/FleetRollup';
import type { RelayCategory } from '../../src/types/generated/RelayCategory';
import type { RelayMessage } from '../../src/types/generated/RelayMessage';

const ipc = vi.hoisted(() => {
  const handlers = new Map<string, (event: { payload: unknown }) => void>();
  return {
    handlers,
    emit: (event: string, payload: unknown = null) => handlers.get(event)?.({ payload }),
    listen: vi.fn(async (event: string, handler: (event: { payload: unknown }) => void) => {
      handlers.set(event, handler);
      return () => { handlers.delete(event); };
    }),
    relayStream: vi.fn(),
    relayRollup: vi.fn(),
    relayUnread: vi.fn(),
    relayMarkRead: vi.fn(async () => undefined),
    relayDigest: vi.fn(),
  };
});
vi.mock('../../src/lib/tauri/eventListen', async importOriginal => ({
  ...(await importOriginal<typeof import('../../src/lib/tauri/eventListen')>()),
  listen: ipc.listen,
}));
vi.mock('../../src/lib/tauri/relay', () => ({
  relayStream: ipc.relayStream,
  relayRollup: ipc.relayRollup,
  relayUnread: ipc.relayUnread,
  relayMarkRead: ipc.relayMarkRead,
  relayDigest: ipc.relayDigest,
}));

import {
  RELAY_KINDS, markChannelRead, markRelayRead, matchesKinds, mergeRelayMessages, needsYouCount, refreshStream,
  resetRelayStoreForTests, useRelayStore, watchRelay,
} from '../../src/stores/relayStore';

const entry = (id: string, seq: number, at: number, category: RelayCategory = 'pr_merged', extra: Partial<RelayMessage> = {}): RelayMessage => ({
  seq, category, meshId: 1,
  message: { id, at, author: 'fix-login', kind: 'node', text: `Report ${id}` },
  ...extra,
});

const rollup = (overrides: Partial<FleetRollup> = {}): FleetRollup => ({
  generatedAt: 1, needsYou: [], stalled: [], working: [], finished: [], active: [], idle: [], relayUnread: 0, ...overrides,
});

let stop: (() => void) | undefined;

async function start() {
  stop = watchRelay();
  await vi.waitFor(() => expect(useRelayStore.getState().loaded).toBe(true));
  await vi.waitFor(() => expect(useRelayStore.getState().rollup).not.toBeNull());
}

beforeEach(() => {
  resetRelayStoreForTests();
  ipc.handlers.clear();
  for (const mock of [ipc.listen, ipc.relayStream, ipc.relayRollup, ipc.relayUnread, ipc.relayMarkRead, ipc.relayDigest]) mock.mockClear();
  ipc.relayStream.mockImplementation(async () => ({ messages: [], latestSeq: 0 }));
  ipc.relayRollup.mockImplementation(async () => rollup());
  ipc.relayUnread.mockImplementation(async () => ({ relay: 0, meshes: [] }));
});

afterEach(() => {
  stop?.();
  stop = undefined;
  vi.useRealTimers();
});

describe('Relay stream state', () => {
  it('keeps the newest version of a row and orders the stream by time', () => {
    const merged = mergeRelayMessages(
      [entry('q', 1, 100, 'needs_you'), entry('pr', 2, 200)],
      [entry('q', 3, 100, 'needs_you', { resolvedAt: 300 }), entry('early', 4, 50)],
    );
    expect(merged.map(message => message.message.id)).toEqual(['early', 'q', 'pr']);
    expect(merged[1].resolvedAt).toBe(300);
    expect(mergeRelayMessages(merged, [entry('q', 1, 100, 'needs_you')])[1].resolvedAt).toBe(300);
  });

  it('files each category under its event types and everything under no choice', () => {
    const filed = (category: RelayCategory) => RELAY_KINDS.map(kind => kind.id).filter(kind => matchesKinds(entry('x', 1, 1, category), [kind]));
    expect(filed('needs_you')).toEqual(['needs_you']);
    expect(filed('blocked')).toEqual(['needs_you']);
    expect(filed('progress')).toEqual(['updates']);
    expect(filed('check_in')).toEqual(['updates']);
    expect(filed('pr_merged')).toEqual(['merged', 'github']);
    for (const category of ['pr_opened', 'pr_closed', 'issue_opened', 'issue_closed'] as const) expect(filed(category)).toEqual(['github']);
    expect(filed('circuit_outcome')).toEqual(['circuits']);
    expect(filed('failed')).toEqual(['failed']);
    expect(filed('reply')).toEqual(['updates', 'messages']);
    for (const category of ['companion', 'action', 'directive'] as const) expect(filed(category)).toEqual(['messages']);
    expect(matchesKinds(entry('x', 1, 1, 'failed'), [])).toBe(true);
  });

  it('asks only for rows after the last sequence it holds', async () => {
    ipc.relayStream.mockResolvedValueOnce({ messages: [entry('a', 1, 100), entry('b', 2, 200)], latestSeq: 2 });
    await refreshStream();
    expect(ipc.relayStream).toHaveBeenLastCalledWith(undefined);

    ipc.relayStream.mockResolvedValueOnce({ messages: [entry('c', 5, 300)], latestSeq: 5 });
    await refreshStream();
    expect(ipc.relayStream).toHaveBeenLastCalledWith(2);
    expect(useRelayStore.getState().messages.map(message => message.message.id)).toEqual(['a', 'b', 'c']);
    expect(useRelayStore.getState().latestSeq).toBe(5);
  });

  it('reports a failed load and keeps what it already had', async () => {
    ipc.relayStream.mockResolvedValueOnce({ messages: [entry('a', 1, 100)], latestSeq: 1 });
    await refreshStream();
    ipc.relayStream.mockRejectedValueOnce(new Error('desktop is busy'));
    await refreshStream();
    expect(useRelayStore.getState().streamError).toContain('desktop is busy');
    expect(useRelayStore.getState().messages).toHaveLength(1);
  });
});

describe('Relay sync', () => {
  it('starts with three requests however many Meshes there are', async () => {
    ipc.relayRollup.mockImplementation(async () => rollup({
      idle: Array.from({ length: 50 }, (_, index) => ({ meshId: index + 1, name: `mesh-${index}`, nodes: [], unread: 0 })),
    }));
    await start();
    expect(ipc.relayStream).toHaveBeenCalledTimes(1);
    expect(ipc.relayRollup).toHaveBeenCalledTimes(1);
    expect(ipc.relayUnread).toHaveBeenCalledTimes(1);
    expect(useRelayStore.getState().rollup?.idle).toHaveLength(50);
  });

  it('adds a pushed row without a fetch and fetches when a sequence was skipped', async () => {
    await start();
    ipc.relayStream.mockClear();

    ipc.emit('relay-message', { message: entry('a', 1, 100) });
    expect(useRelayStore.getState().messages.map(message => message.message.id)).toEqual(['a']);
    expect(ipc.relayStream).not.toHaveBeenCalled();

    ipc.relayStream.mockResolvedValueOnce({ messages: [entry('b', 2, 150), entry('c', 3, 160)], latestSeq: 4 });
    ipc.emit('relay-message', { message: entry('d', 4, 200) });
    await vi.waitFor(() => expect(useRelayStore.getState().messages).toHaveLength(4));
    expect(ipc.relayStream).toHaveBeenCalledTimes(1);
  });

  it('settles a card in place when its resolved version arrives', async () => {
    await start();
    ipc.emit('relay-message', { message: entry('q', 1, 100, 'needs_you') });
    ipc.emit('relay-message', { message: entry('q', 2, 100, 'needs_you', { resolvedAt: 500 }) });
    const { messages } = useRelayStore.getState();
    expect(messages).toHaveLength(1);
    expect(messages[0].resolvedAt).toBe(500);
  });

  it('reloads everything from scratch after a reset', async () => {
    ipc.relayStream.mockResolvedValueOnce({ messages: [entry('gone', 7, 100)], latestSeq: 7 });
    await start();
    expect(useRelayStore.getState().messages).toHaveLength(1);

    ipc.relayStream.mockResolvedValueOnce({ messages: [entry('kept', 9, 200)], latestSeq: 9 });
    ipc.emit('relay-reset');
    await vi.waitFor(() => expect(useRelayStore.getState().messages.map(message => message.message.id)).toEqual(['kept']));
    expect(ipc.relayStream).toHaveBeenLastCalledWith(undefined);
  });

  it('refreshes the rollup once for a burst of changes', async () => {
    await start();
    ipc.relayRollup.mockClear();
    vi.useFakeTimers();
    for (let index = 0; index < 25; index += 1) ipc.emit('relay-rollup-changed');
    await vi.advanceTimersByTimeAsync(500);
    expect(ipc.relayRollup).toHaveBeenCalledTimes(1);
  });

  it('counts Channel unread with one request for a burst of Channel messages, never one per Mesh', async () => {
    await start();
    ipc.relayUnread.mockClear();
    ipc.relayRollup.mockClear();
    ipc.relayRollup.mockImplementation(async () => rollup({ relayUnread: 2 }));
    ipc.relayUnread.mockImplementation(async () => ({ relay: 2, meshes: [{ meshId: 4, unread: 3, readAt: 100 }] }));
    vi.useFakeTimers();
    for (let meshId = 1; meshId <= 50; meshId += 1) ipc.emit('mesh-room-message', { meshId, message: {}, dropped: [] });
    await vi.advanceTimersByTimeAsync(500);
    expect(ipc.relayUnread).toHaveBeenCalledTimes(1);
    expect(ipc.relayRollup, 'a node\'s last message is in the rollup').toHaveBeenCalledTimes(1);
    expect(useRelayStore.getState().channelUnread).toEqual({ 4: { unread: 3, readAt: 100 } });
    expect(useRelayStore.getState().relayUnread).toBe(2);
  });

  it('adopts a cursor another device advanced and ignores an older one', async () => {
    await start();
    ipc.emit('relay-read', { scope: 'mesh/4', readAt: 900 });
    expect(useRelayStore.getState().channelUnread[4]).toEqual({ unread: 0, readAt: 900 });
    ipc.emit('relay-read', { scope: 'mesh/4', readAt: 100 });
    expect(useRelayStore.getState().channelUnread[4].readAt).toBe(900);
  });
});

describe('read cursors', () => {
  it('sends a Channel cursor forward once and never backwards', () => {
    markChannelRead(4, 500);
    markChannelRead(4, 500);
    markChannelRead(4, 200);
    expect(ipc.relayMarkRead.mock.calls).toEqual([[500, 4]]);
    expect(useRelayStore.getState().channelUnread[4].readAt).toBe(500);
  });

  it('clears the Relay unread count when Relay is read', () => {
    useRelayStore.setState({ relayUnread: 7 });
    markRelayRead(1234);
    expect(useRelayStore.getState().relayUnread).toBe(0);
    expect(ipc.relayMarkRead).toHaveBeenCalledWith(1234);
  });
});

describe('rollup helpers', () => {
  it('counts the nodes that need the user', () => {
    expect(needsYouCount(null)).toBe(0);
    const card = { key: 'k', meshId: 1, meshName: 'api', nodeName: 'n', signal: 'question' as const, text: 't', sinceMs: 1 };
    expect(needsYouCount(rollup({ needsYou: [card, { ...card, key: 'k2' }] }))).toBe(2);
  });
});
