import { create } from 'zustand';
import { PANEL_WARNING, lastPromptKey, unsettledPrompts, type PendingPrompt } from '../lib/uplink';
import type { HarnessCommands } from '../types/generated/HarnessCommands';
import type { UplinkEntry } from '../types/generated/UplinkEntry';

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

export interface UplinkPanel {
  command: string | null;
  after: string | null | undefined;
  waiting: number;
  warned: boolean;
}

interface UplinkState extends SavedViews {
  composers: Record<number, UplinkComposer>;
  panels: Record<number, UplinkPanel>;
  commands: Record<number, HarnessCommands>;
  showPanel: (nodeId: number, panel: UplinkPanel) => void;
  anchorPanel: (nodeId: number, after: string | null) => void;
  warnPanel: (nodeId: number) => void;
  hidePanel: (nodeId: number) => void;
  holdCommands: (nodeId: number, commands: HarnessCommands) => void;
  showView: (nodeId: number, view: NodeView) => void;
  adoptView: (nodeId: number) => void;
  updateComposer: (nodeId: number, patch: Partial<UplinkComposer>) => void;
  prune: (validNodeIds: ReadonlySet<number>) => void;
}

export const useUplinkStore = create<UplinkState>((set, get) => ({
  ...loadViews(),
  composers: {},
  panels: {},
  commands: {},
  showPanel: (nodeId, panel) => set(s => ({ panels: { ...s.panels, [nodeId]: panel } })),
  anchorPanel: (nodeId, after) => set(s => s.panels[nodeId] ? { panels: { ...s.panels, [nodeId]: { ...s.panels[nodeId], after } } } : s),
  warnPanel: nodeId => set(s => s.panels[nodeId] ? { panels: { ...s.panels, [nodeId]: { ...s.panels[nodeId], warned: true } } } : s),
  hidePanel: nodeId => set(s => {
    if (!s.panels[nodeId]) return s;
    const { [nodeId]: _closed, ...panels } = s.panels;
    const composer = s.composers[nodeId];
    if (composer?.error !== PANEL_WARNING) return { panels };
    return { panels, composers: { ...s.composers, [nodeId]: { ...composer, error: '' } } };
  }),
  holdCommands: (nodeId, commands) => set(s => ({ commands: { ...s.commands, [nodeId]: commands } })),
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
    const { views, composers, panels, commands } = get();
    const held = { views, composers, panels, commands };
    const next = { views: live(views), composers: live(composers), panels: live(panels), commands: live(commands) };
    const size = (state: typeof held) => Object.values(state).reduce((total, record) => total + Object.keys(record).length, 0);
    if (size(next) === size(held)) return;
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

export function newPanel(nodeId: number, command: string | null, entries: readonly UplinkEntry[]): UplinkPanel {
  return {
    command, warned: false,
    after: entries.length === 0 ? undefined : lastPromptKey(entries),
    waiting: unsettledPrompts(readUplinkComposer(nodeId).pending, entries, true, Date.now()).length,
  };
}
