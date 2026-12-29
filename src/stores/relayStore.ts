import { create } from 'zustand';
import { formatError } from '../lib/errorUtils';
import { listen } from '../lib/tauri/eventListen';
import * as api from '../lib/tauri/relay';
import type { FleetRollup } from '../types/generated/FleetRollup';
import type { RelayMessage } from '../types/generated/RelayMessage';
import type { RelayMessageEvent } from '../types/generated/RelayMessageEvent';
import type { RelayReadEvent } from '../types/generated/RelayReadEvent';

export type RelayKind = 'needs_you' | 'updates' | 'merged' | 'github' | 'circuits' | 'failed' | 'messages';

export const RELAY_KINDS: { id: RelayKind; label: string }[] = [
  { id: 'needs_you', label: 'Needs you' },
  { id: 'updates', label: 'Updates' },
  { id: 'merged', label: 'Merged' },
  { id: 'github', label: 'GitHub' },
  { id: 'circuits', label: 'Circuits' },
  { id: 'failed', label: 'Failed' },
  { id: 'messages', label: 'Messages' },
];

const VIEW_KEY = 'buildmesh.relay.view.v1';
const RELAY_KEEP = 7000;
const REFRESH_DELAY_MS = 150;

export interface ChannelUnread {
  unread: number;
  readAt: number;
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
  kinds: RelayKind[];
  meshFilter: number | null;
  fullMessages: boolean;
  draft: string;
  composerFocus: boolean;
  sending: boolean;
  composerError: string;
  composerNotice: string;
}

type RelayView = Pick<RelayState, 'kinds' | 'meshFilter' | 'fullMessages'>;

const DEFAULT_VIEW: RelayView = { kinds: [], meshFilter: null, fullMessages: false };

export function savedRelayView(): RelayView {
  try {
    const saved: unknown = JSON.parse(localStorage.getItem(VIEW_KEY) ?? 'null');
    if (!saved || typeof saved !== 'object') return DEFAULT_VIEW;
    const { kinds, meshFilter, fullMessages } = saved as Record<string, unknown>;
    return {
      kinds: Array.isArray(kinds) ? RELAY_KINDS.map(kind => kind.id).filter(id => kinds.includes(id)) : [],
      meshFilter: Number.isInteger(meshFilter) ? meshFilter as number : null,
      fullMessages: fullMessages === true,
    };
  } catch {
    return DEFAULT_VIEW;
  }
}

function setView(patch: Partial<RelayView>): void {
  useRelayStore.setState(patch);
  const { kinds, meshFilter, fullMessages } = useRelayStore.getState();
  try {
    localStorage.setItem(VIEW_KEY, JSON.stringify({ kinds, meshFilter, fullMessages }));
  } catch {
    return;
  }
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
  ...DEFAULT_VIEW,
  draft: '',
  composerFocus: false,
  sending: false,
  composerError: '',
  composerNotice: '',
};

export const useRelayStore = create<RelayState>(() => ({ ...initialState, ...savedRelayView() }));

export function kindsOf(entry: RelayMessage): RelayKind[] {
  switch (entry.category) {
    case 'needs_you':
    case 'blocked': return ['needs_you'];
    case 'progress':
    case 'check_in': return ['updates'];
    case 'pr_merged': return ['merged', 'github'];
    case 'pr_opened':
    case 'pr_closed':
    case 'issue_opened':
    case 'issue_closed': return ['github'];
    case 'circuit_outcome': return entry.message.circuit?.state === 'failed' ? ['circuits', 'failed'] : ['circuits'];
    case 'failed': return ['failed'];
    case 'reply': return ['messages', 'updates'];
    case 'directive':
    case 'companion':
    case 'action': return ['messages'];
  }
}

export function matchesKinds(entry: RelayMessage, kinds: RelayKind[]): boolean {
  return kinds.length === 0 || kindsOf(entry).some(kind => kinds.includes(kind));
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
  useRelayStore.setState({ messages: [], latestSeq: 0 });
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

export function updateRelayComposer(patch: Partial<Pick<RelayState, 'draft' | 'composerFocus' | 'sending' | 'composerError' | 'composerNotice'>>): void {
  useRelayStore.setState(patch);
}

export function toggleRelayKind(kind: RelayKind): void {
  const { kinds } = useRelayStore.getState();
  const next = RELAY_KINDS.map(option => option.id).filter(id => id === kind ? !kinds.includes(id) : kinds.includes(id));
  setView({ kinds: next.length === RELAY_KINDS.length ? [] : next });
}

export function showAllRelayKinds(): void {
  setView({ kinds: [] });
}

export function setRelayMeshFilter(meshFilter: number | null): void {
  setView({ meshFilter });
}

export function setRelayFullMessages(fullMessages: boolean): void {
  setView({ fullMessages });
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
      await add<unknown>('mesh-room-message', () => {
        scheduleUnreadRefresh();
        scheduleRollupRefresh();
      });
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
