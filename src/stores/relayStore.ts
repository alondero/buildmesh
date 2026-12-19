import { create } from 'zustand';
import { formatError } from '../lib/errorUtils';
import { listen } from '../lib/tauri/eventListen';
import * as api from '../lib/tauri/relay';
import type { FleetRollup } from '../types/generated/FleetRollup';
import type { RelayDigest } from '../types/generated/RelayDigest';
import type { RelayMessage } from '../types/generated/RelayMessage';
import type { RelayMessageEvent } from '../types/generated/RelayMessageEvent';
import type { RelayReadEvent } from '../types/generated/RelayReadEvent';

export type RelayFilter = 'all' | 'needs_you' | 'outcomes' | 'companion';

export const RELAY_FILTERS: { id: RelayFilter; label: string }[] = [
  { id: 'all', label: 'All' },
  { id: 'needs_you', label: 'Needs You' },
  { id: 'outcomes', label: 'Outcomes' },
  { id: 'companion', label: 'Companion' },
];

const RELAY_KEEP = 5000;
const REFRESH_DELAY_MS = 150;

export interface ChannelUnread {
  unread: number;
  readAt: number;
}

interface DigestEntry {
  digest?: RelayDigest;
  loading: boolean;
  error?: string;
}

interface RelayState {
  messages: RelayMessage[];
  latestSeq: number;
  loaded: boolean;
  streamError: string;
  rollup: FleetRollup | null;
  rollupError: string;
  channelUnread: Record<number, ChannelUnread>;
  relayUnread: number;
  digests: Record<number, DigestEntry>;
  filter: RelayFilter;
  draft: string;
  sending: boolean;
  composerError: string;
  composerNotice: string;
}

const initialState: RelayState = {
  messages: [],
  latestSeq: 0,
  loaded: false,
  streamError: '',
  rollup: null,
  rollupError: '',
  channelUnread: {},
  relayUnread: 0,
  digests: {},
  filter: 'all',
  draft: '',
  sending: false,
  composerError: '',
  composerNotice: '',
};

export const useRelayStore = create<RelayState>(() => initialState);

export function matchesFilter(message: RelayMessage, filter: RelayFilter): boolean {
  switch (filter) {
    case 'all': return true;
    case 'needs_you': return message.category === 'needs_you' || message.category === 'blocked';
    case 'outcomes': return ['failed', 'pr_merged', 'circuit_outcome', 'check_in'].includes(message.category);
    case 'companion': return ['companion', 'action', 'directive', 'reply'].includes(message.category);
  }
}

export function mergeRelayMessages(current: RelayMessage[], incoming: RelayMessage[]): RelayMessage[] {
  if (incoming.length === 0) return current;
  const byId = new Map(current.map(message => [message.message.id, message]));
  for (const message of incoming) {
    const known = byId.get(message.message.id);
    if (!known || known.seq <= message.seq) byId.set(message.message.id, message);
  }
  return [...byId.values()]
    .sort((a, b) => a.message.at - b.message.at || a.seq - b.seq)
    .slice(-RELAY_KEEP);
}

function adopt(messages: RelayMessage[], latestSeq: number) {
  useRelayStore.setState(state => ({
    messages: mergeRelayMessages(state.messages, messages),
    latestSeq: Math.max(state.latestSeq, latestSeq, ...messages.map(message => message.seq)),
    loaded: true,
    streamError: '',
  }));
}

let streamRequest: Promise<void> | undefined;
let streamStale = false;

export function refreshStream(): Promise<void> {
  if (streamRequest) {
    streamStale = true;
    return streamRequest;
  }
  streamRequest = (async () => {
    try {
      do {
        streamStale = false;
        const page = await api.relayStream(useRelayStore.getState().latestSeq || undefined);
        adopt(page.messages, page.latestSeq);
      } while (streamStale);
    } catch (error) {
      useRelayStore.setState({ streamError: formatError(error), loaded: true });
    } finally {
      streamRequest = undefined;
    }
  })();
  return streamRequest;
}

export async function refreshRollup(): Promise<void> {
  try {
    const rollup = await api.relayRollup();
    const current = useRelayStore.getState().rollup;
    if (current && current.generatedAt > rollup.generatedAt) return;
    useRelayStore.setState({ rollup, rollupError: '', relayUnread: rollup.relayUnread });
  } catch (error) {
    useRelayStore.setState({ rollupError: formatError(error) });
  }
}

export async function refreshUnread(): Promise<void> {
  try {
    const unread = await api.relayUnread();
    const channelUnread: Record<number, ChannelUnread> = {};
    for (const mesh of unread.meshes) channelUnread[mesh.meshId] = { unread: mesh.unread, readAt: mesh.readAt };
    useRelayStore.setState({ channelUnread, relayUnread: unread.relay });
  } catch {
    return;
  }
}

function coalesced(run: () => Promise<void>): () => void {
  let timer: ReturnType<typeof setTimeout> | undefined;
  return () => {
    if (timer !== undefined) return;
    timer = setTimeout(() => {
      timer = undefined;
      void run();
    }, REFRESH_DELAY_MS);
  };
}

export const scheduleRollupRefresh = coalesced(refreshRollup);
export const scheduleUnreadRefresh = coalesced(refreshUnread);

export function loadRelay(): Promise<void> {
  return Promise.all([refreshStream(), refreshRollup(), refreshUnread()]).then(() => undefined);
}

export function reloadRelay(): Promise<void> {
  useRelayStore.setState({ messages: [], latestSeq: 0, digests: {} });
  return loadRelay();
}

export function markChannelRead(meshId: number, at: number): Promise<boolean> {
  const current = useRelayStore.getState().channelUnread[meshId];
  if (current && current.readAt >= at) return Promise.resolve(true);
  useRelayStore.setState(state => ({
    channelUnread: { ...state.channelUnread, [meshId]: { unread: current?.unread ?? 0, readAt: at } },
  }));
  return api.relayMarkRead(at, meshId).then(
    () => {
      scheduleUnreadRefresh();
      return true;
    },
    () => false,
  );
}

export function markRelayRead(at: number = Date.now()): void {
  if (useRelayStore.getState().relayUnread !== 0) useRelayStore.setState({ relayUnread: 0 });
  void api.relayMarkRead(at).catch(() => undefined);
}

export function loadDigest(meshId: number): void {
  if (useRelayStore.getState().digests[meshId]?.loading) return;
  const set = (entry: DigestEntry) =>
    useRelayStore.setState(state => ({ digests: { ...state.digests, [meshId]: entry } }));
  set({ digest: useRelayStore.getState().digests[meshId]?.digest, loading: true });
  api.relayDigest(meshId).then(
    digest => set({ digest, loading: false }),
    error => set({ loading: false, error: formatError(error) }),
  );
}

export function updateRelayComposer(patch: Partial<Pick<RelayState, 'draft' | 'sending' | 'composerError' | 'composerNotice'>>): void {
  useRelayStore.setState(patch);
}

export function setRelayFilter(filter: RelayFilter): void {
  useRelayStore.setState({ filter });
}

export function needsYouCount(rollup: FleetRollup | null): number {
  return rollup?.needsYou.length ?? 0;
}

let watching: Promise<() => void> | undefined;

export function watchRelay(): () => void {
  let disposed = false;
  const cleanups: (() => void)[] = [];
  const started = (async () => {
    const add = async <T>(event: string, handler: (payload: T) => void) => {
      const stop = await listen<T>(event, ({ payload }) => handler(payload));
      if (disposed) stop(); else cleanups.push(stop);
    };
    try {
      await add<RelayMessageEvent>('relay-message', ({ message }) => {
        const gap = message.seq > useRelayStore.getState().latestSeq + 1 && useRelayStore.getState().loaded;
        adopt([message], message.seq);
        if (gap) void refreshStream();
        scheduleRollupRefresh();
      });
      await add<null>('relay-rollup-changed', () => scheduleRollupRefresh());
      await add<RelayReadEvent>('relay-read', ({ scope, readAt }) => {
        if (scope.startsWith('mesh/')) {
          const meshId = Number(scope.slice(5));
          const current = useRelayStore.getState().channelUnread[meshId];
          if (Number.isInteger(meshId) && (!current || current.readAt < readAt)) {
            useRelayStore.setState(state => ({
              channelUnread: { ...state.channelUnread, [meshId]: { unread: current?.unread ?? 0, readAt } },
            }));
          }
        }
        scheduleUnreadRefresh();
      });
      await add<null>('relay-reset', () => { void reloadRelay(); });
      await add<unknown>('mesh-room-message', () => scheduleUnreadRefresh());
    } catch {
      cleanups.forEach(cleanup => cleanup());
      cleanups.length = 0;
    }
    if (!disposed) await loadRelay();
    return () => undefined;
  })();
  watching = started;
  return () => {
    disposed = true;
    cleanups.forEach(cleanup => cleanup());
    if (watching === started) watching = undefined;
  };
}

export function resetRelayStoreForTests(): void {
  useRelayStore.setState(initialState);
  streamRequest = undefined;
  streamStale = false;
}
