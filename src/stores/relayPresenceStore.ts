import { create } from 'zustand';
import { caughtUp, onInput, returned, settleBriefing, type Briefing, type Presence } from '../lib/relayBriefing';
import { useAgentNodeStore } from './agentNodeStore';
import { refreshRollup, useRelayStore } from './relayStore';
import { useUIStore } from './uiStore';

const KEY = 'buildmesh.relay.presence.v1';
const SAVE_EVERY_MS = 5000;
const AFTER_CLICK_MS = 300;
const INPUTS = ['pointerdown', 'keydown', 'wheel', 'focus'] as const;

function isBriefing(value: unknown): value is Briefing {
  if (!value || typeof value !== 'object') return false;
  const { from, backAt, readMs, caughtUp: done, open, hadUnseen, seen } = value as Record<string, unknown>;
  return [from, backAt, readMs].every(Number.isFinite) && [done, open, hadUnseen].every(flag => typeof flag === 'boolean')
    && !!seen && typeof seen === 'object';
}

export function savedPresence(): Presence {
  try {
    const saved = JSON.parse(localStorage.getItem(KEY) ?? 'null') as Partial<Presence> | null;
    return {
      lastInputAt: typeof saved?.lastInputAt === 'number' ? saved.lastInputAt : null,
      briefing: isBriefing(saved?.briefing) ? saved.briefing : null,
    };
  } catch {
    return { lastInputAt: null, briefing: null };
  }
}

const initial = savedPresence();

export const useRelayPresence = create<{ briefing: Briefing | null }>(() => ({ briefing: initial.briefing }));

let lastInputAt = initial.lastInputAt;
let savedAt = 0;

function commit(briefing: Briefing | null, now: number): void {
  const changed = briefing !== useRelayPresence.getState().briefing;
  if (changed) useRelayPresence.setState({ briefing });
  if (!changed && now - savedAt < SAVE_EVERY_MS) return;
  savedAt = now;
  try {
    localStorage.setItem(KEY, JSON.stringify({ lastInputAt, briefing }));
  } catch {
    return;
  }
}

function change(patch: (briefing: Briefing) => Briefing): void {
  const { briefing } = useRelayPresence.getState();
  if (briefing) commit(patch(briefing), Date.now());
}

function settle(): void {
  const { rollup } = useRelayStore.getState();
  if (rollup) change(briefing => settleBriefing(briefing, rollup, Date.now()));
}

export function markNodeSeen(nodeId: number): void {
  settle();
  change(briefing => briefing.caughtUp ? briefing : { ...briefing, seen: { ...briefing.seen, [nodeId]: Date.now() } });
  settle();
}

export const foldBriefing = () => change(briefing => caughtUp(briefing, Date.now()));
export const showBriefing = () => change(briefing => ({ ...briefing, open: true }));

function nodeOnScreen(): number | null {
  const { shellMode, viewMode } = useUIStore.getState();
  return shellMode === 'workspace' && viewMode !== 'chat' ? useAgentNodeStore.getState().activeNodeId : null;
}

export function recordInput(node: number | null = null): void {
  const now = Date.now();
  const before: Presence = { lastInputAt, briefing: useRelayPresence.getState().briefing };
  const reading = useUIStore.getState().shellMode === 'relay' && useRelayStore.getState().draft === '';
  const { lastInputAt: at, briefing } = onInput(before, now, reading);
  lastInputAt = at;
  commit(briefing, now);
  if (returned(before, now)) {
    void refreshRollup();
    return;
  }
  if (node !== null && briefing && !briefing.caughtUp && now - briefing.backAt >= SAVE_EVERY_MS
    && now - (briefing.seen[node] ?? 0) >= SAVE_EVERY_MS) markNodeSeen(node);
}

export function watchPresence(): () => void {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const input = (event: Event) => {
    if (timer !== undefined || (event.type === 'focus' && event.target !== window)) return;
    const node = nodeOnScreen();
    timer = setTimeout(() => {
      timer = undefined;
      recordInput(node);
    }, AFTER_CLICK_MS);
  };
  recordInput();
  for (const type of INPUTS) window.addEventListener(type, input, { capture: true, passive: true });
  const stop = useRelayStore.subscribe((state, before) => { if (state.rollup !== before.rollup) settle(); });
  return () => {
    clearTimeout(timer);
    for (const type of INPUTS) window.removeEventListener(type, input, { capture: true });
    stop();
  };
}

export function resetPresenceForTests(presence: Presence = { lastInputAt: null, briefing: null }): void {
  lastInputAt = presence.lastInputAt;
  savedAt = 0;
  useRelayPresence.setState({ briefing: presence.briefing });
}
