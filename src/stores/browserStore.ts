import { create } from 'zustand';
import type { LinkTarget } from '../types/generated/LinkTarget';

const TABS_KEY = 'buildmesh.node-browsers';
const PAGES_KEY = 'buildmesh.page-nodes';

export interface BrowserTab {
  url: string;
  title: string;
  loading: boolean;
  error: string | null;
}

type BrowserTabs = Record<number, BrowserTab>;

const blankTab = (url: string): BrowserTab => ({ url, title: '', loading: false, error: null });

function loadTabs(): BrowserTabs {
  try {
    const saved: unknown = JSON.parse(localStorage.getItem(TABS_KEY) ?? '{}');
    if (typeof saved !== 'object' || saved === null) return {};
    return Object.fromEntries(Object.entries(saved)
      .filter((entry): entry is [string, string] =>
        Number.isSafeInteger(Number(entry[0])) && typeof entry[1] === 'string')
      .map(([id, url]) => [Number(id), blankTab(url)]));
  } catch { return {}; }
}

function saveTabs(tabs: BrowserTabs) {
  try {
    localStorage.setItem(TABS_KEY, JSON.stringify(
      Object.fromEntries(Object.entries(tabs).map(([id, tab]) => [id, tab.url]))));
  } catch {}
}

function loadPageNodeIds(tabs: BrowserTabs): number[] {
  try {
    const saved: unknown = JSON.parse(localStorage.getItem(PAGES_KEY) ?? '[]');
    return Array.isArray(saved) ? saved.filter((id): id is number => Number.isSafeInteger(id) && !!tabs[id]) : [];
  } catch { return []; }
}

function savePageNodeIds(ids: readonly number[]) {
  try { localStorage.setItem(PAGES_KEY, JSON.stringify(ids)); } catch {}
}

const savedTabs = loadTabs();

export const useBrowserStore = create<{
  tabs: BrowserTabs;
  pageNodeIds: readonly number[];
  clearPageNodes: (nodeIds: readonly number[]) => void;
  linkTarget: LinkTarget;
  linkTargetRevision: number;
  setLinkTarget: (target: LinkTarget) => void;
  put: (nodeId: number, url: string, page?: boolean) => void;
  patch: (nodeId: number, patch: Partial<BrowserTab>) => void;
  remove: (nodeIds: readonly number[]) => void;
}>((set, get) => ({
  tabs: savedTabs,
  pageNodeIds: loadPageNodeIds(savedTabs),
  clearPageNodes: (nodeIds) => {
    set(s => ({ pageNodeIds: s.pageNodeIds.filter(id => !nodeIds.includes(id)) }));
    savePageNodeIds(get().pageNodeIds);
  },
  linkTarget: 'system',
  linkTargetRevision: 0,
  setLinkTarget: (linkTarget) => set(s => ({ linkTarget, linkTargetRevision: s.linkTargetRevision + 1 })),
  put: (nodeId, url, page = false) => {
    const marks = page && !get().pageNodeIds.includes(nodeId);
    set(s => ({
      tabs: { ...s.tabs, [nodeId]: { ...blankTab(url), loading: url !== '' } },
      ...(marks ? { pageNodeIds: [...s.pageNodeIds, nodeId] } : {}),
    }));
    saveTabs(get().tabs);
    if (marks) savePageNodeIds(get().pageNodeIds);
  },
  patch: (nodeId, patch) => {
    const tab = get().tabs[nodeId];
    if (!tab) return;
    set(s => ({ tabs: { ...s.tabs, [nodeId]: { ...tab, ...patch } } }));
    if (patch.url !== undefined && patch.url !== tab.url) saveTabs(get().tabs);
  },
  remove: (nodeIds) => {
    if (!nodeIds.some(id => get().tabs[id] || get().pageNodeIds.includes(id))) return;
    set(s => ({
      tabs: Object.fromEntries(Object.entries(s.tabs).filter(([id]) => !nodeIds.includes(Number(id)))),
      pageNodeIds: s.pageNodeIds.filter(id => !nodeIds.includes(id)),
    }));
    saveTabs(get().tabs);
    savePageNodeIds(get().pageNodeIds);
  },
}));

export const isPageNode = (
  nodeId: number,
  { tabs, pageNodeIds }: { tabs: BrowserTabs; pageNodeIds: readonly number[] },
): boolean => pageNodeIds.includes(nodeId) && !!tabs[nodeId];
