import { create } from 'zustand';
import type { PendingPrompt } from '../lib/uplink';

export type NodeView = 'terminal' | 'uplink';

const VIEWS_KEY = 'buildmesh.node-views';

interface SavedViews { preferred: NodeView; views: Record<number, NodeView> }

function isView(value: unknown): value is NodeView {
  return value === 'terminal' || value === 'uplink';
}

function loadViews(): SavedViews {
  try {
    const saved = JSON.parse(localStorage.getItem(VIEWS_KEY) ?? '{}') as Partial<SavedViews>;
    return {
      preferred: isView(saved.preferred) ? saved.preferred : 'terminal',
      views: Object.fromEntries(Object.entries(saved.views ?? {}).filter(([id, view]) => Number(id) > 0 && isView(view))),
    };
  } catch { return { preferred: 'terminal', views: {} }; }
}

function saveViews({ preferred, views }: SavedViews) {
  try { localStorage.setItem(VIEWS_KEY, JSON.stringify({ preferred, views })); } catch {}
}

export interface UplinkComposer {
  draft: string;
  key: string | null;
  sending: boolean;
  error: string;
  pending: PendingPrompt[];
}

const EMPTY_COMPOSER: UplinkComposer = { draft: '', key: null, sending: false, error: '', pending: [] };

interface UplinkState extends SavedViews {
  composers: Record<number, UplinkComposer>;
  showView: (nodeId: number, view: NodeView) => void;
  adoptView: (nodeId: number) => void;
  updateComposer: (nodeId: number, patch: Partial<UplinkComposer>) => void;
  prune: (validNodeIds: ReadonlySet<number>) => void;
}

export const useUplinkStore = create<UplinkState>((set, get) => ({
  ...loadViews(),
  composers: {},
  showView: (nodeId, view) => {
    set(s => ({ preferred: view, views: { ...s.views, [nodeId]: view } }));
    saveViews(get());
  },
  adoptView: (nodeId) => {
    if (get().views[nodeId]) return;
    set(s => ({ views: { ...s.views, [nodeId]: s.preferred } }));
    saveViews(get());
  },
  updateComposer: (nodeId, patch) => set(s => ({
    composers: { ...s.composers, [nodeId]: { ...(s.composers[nodeId] ?? EMPTY_COMPOSER), ...patch } },
  })),
  prune: (validNodeIds) => {
    if (validNodeIds.size === 0) return;
    const live = <T>(record: Record<number, T>) =>
      Object.fromEntries(Object.entries(record).filter(([id]) => validNodeIds.has(Number(id)))) as Record<number, T>;
    const { views, composers } = get();
    const next = { views: live(views), composers: live(composers) };
    if (Object.keys(next.views).length === Object.keys(views).length
      && Object.keys(next.composers).length === Object.keys(composers).length) return;
    set(next);
    saveViews(get());
  },
}));

export function readUplinkComposer(nodeId: number): UplinkComposer {
  return useUplinkStore.getState().composers[nodeId] ?? EMPTY_COMPOSER;
}

export function useUplinkComposer(nodeId: number): UplinkComposer {
  return useUplinkStore(s => s.composers[nodeId] ?? EMPTY_COMPOSER);
}
