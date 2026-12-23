import type { BrowserAction } from '../types/generated/BrowserAction';
import type { BrowserBounds } from '../types/generated/BrowserBounds';
import type { BrowserUpdate } from '../types/generated/BrowserUpdate';
import { useAgentNodeStore } from '../stores/agentNodeStore';
import { useBrowserStore, type BrowserTab } from '../stores/browserStore';
import { useNodeActivityStore } from '../stores/nodeActivityStore';
import { useUIStore } from '../stores/uiStore';
import { formatError } from './errorUtils';
import { focusNode } from './navigation';
import { registerLinkOpener } from './openLink';
import { subscribeBrowserUpdates } from './streams/browserStream';
import * as api from './tauri/browser';
import { getAppPreferences } from './tauri/preferences';

const placements = new Map<number, { bounds: BrowserBounds | null; windowSize: string }>();
const settledTabs = new Map<number, Pick<BrowserTab, 'url' | 'title'>>();
const navigations = new Map<number, symbol>();
const queuedPlacements = new Set<number>();
let nodesLoaded = false;
let queue: Promise<void> = Promise.resolve();

function enqueue(nodeId: number | null, work: () => Promise<void>): Promise<void> {
  queue = queue.then(work).catch((error: unknown) => {
    if (nodeId !== null) {
      useBrowserStore.getState().patch(nodeId, { error: formatError(error), loading: false });
    }
  });
  return queue;
}

const sameBounds = (a: BrowserBounds, b: BrowserBounds) =>
  a.x === b.x && a.y === b.y && a.width === b.width && a.height === b.height;

const physicalWindowSize = () =>
  [window.innerWidth, window.innerHeight].map(size => Math.round(size * window.devicePixelRatio)).join('x');

export function placeBrowser(nodeId: number, bounds: BrowserBounds | null): void {
  const current = placements.get(nodeId);
  const windowSize = physicalWindowSize();
  if (bounds === null ? !current?.bounds
    : current?.bounds && current.windowSize === windowSize && sameBounds(current.bounds, bounds)) return;
  placements.set(nodeId, { bounds, windowSize });
  if (queuedPlacements.has(nodeId)) return;
  queuedPlacements.add(nodeId);
  void enqueue(nodeId, async () => {
    queuedPlacements.delete(nodeId);
    const wanted = placements.get(nodeId)?.bounds;
    const url = useBrowserStore.getState().tabs[nodeId]?.url;
    if (wanted === undefined || !url) return;
    if (wanted === null) await api.hideBrowser(nodeId);
    else await api.showBrowser(nodeId, url, wanted);
  });
}

export function navigateBrowserTab(nodeId: number, url: string): void {
  const previous = useBrowserStore.getState().tabs[nodeId];
  if (previous?.url && !settledTabs.has(nodeId)) settledTabs.set(nodeId, previous);
  useBrowserStore.getState().put(nodeId, url);
  if (!previous?.url) placements.delete(nodeId);
  const navigation = Symbol();
  navigations.set(nodeId, navigation);
  if (url === '') return;
  void enqueue(nodeId, async () => {
    try {
      await api.navigateBrowser(nodeId, url);
    } catch (error) {
      const settled = settledTabs.get(nodeId);
      if (navigations.get(nodeId) !== navigation) return;
      if (settled) useBrowserStore.getState().patch(nodeId, { url: settled.url, title: settled.title });
      throw error;
    }
    if (navigations.has(nodeId) && settledTabs.get(nodeId)?.url !== url) {
      settledTabs.set(nodeId, { url, title: '' });
    }
  });
}

export function runBrowserAction(nodeId: number, action: BrowserAction): void {
  useBrowserStore.getState().patch(nodeId, { error: null });
  if (action === 'reload') placements.delete(nodeId);
  void enqueue(nodeId, () => api.browserAction(nodeId, action));
}

export function openBrowserTab(nodeId: number, url?: string): boolean {
  const node = useAgentNodeStore.getState().nodesById[nodeId];
  if (!node || node.status === 'archived') return false;
  const existing = useBrowserStore.getState().tabs[nodeId];
  if (url !== undefined || !existing) navigateBrowserTab(nodeId, url ?? '');
  focusNode(nodeId, { view: useUIStore.getState().viewMode === 'chat' ? 'mesh' : 'current' });
  useNodeActivityStore.getState().showBrowser(nodeId);
  return true;
}

function release(nodeIds: readonly number[]): void {
  useBrowserStore.getState().remove(nodeIds);
  for (const id of nodeIds) {
    placements.delete(id);
    settledTabs.delete(id);
    navigations.delete(id);
    queuedPlacements.delete(id);
    void enqueue(null, () => api.closeBrowser(id));
  }
}

export function closeBrowserTab(nodeId: number): void {
  release([nodeId]);
}

export function pruneBrowserTabs(validNodeIds: ReadonlySet<number>): void {
  nodesLoaded ||= validNodeIds.size > 0;
  if (!nodesLoaded) return;
  const { tabs, pageNodeIds } = useBrowserStore.getState();
  const stale = [...new Set([...Object.keys(tabs).map(Number), ...pageNodeIds])]
    .filter(id => !validNodeIds.has(id));
  if (stale.length > 0) release(stale);
}

function applyUpdate(update: BrowserUpdate): void {
  if (update.new_window_url) {
    if (useBrowserStore.getState().tabs[update.node_id]) {
      navigateBrowserTab(update.node_id, update.new_window_url);
    }
    return;
  }
  useBrowserStore.getState().patch(update.node_id, {
    ...(update.url && /^(https?|file):/i.test(update.url) ? { url: update.url } : {}),
    ...(update.title !== null ? { title: update.title } : {}),
    ...(update.loading !== null ? { loading: update.loading } : {}),
  });
  const tab = useBrowserStore.getState().tabs[update.node_id];
  if (tab && update.url === tab.url) settledTabs.set(update.node_id, tab);
}

function openPreferredLink(url: string, sourceNodeId?: number): boolean {
  if (useBrowserStore.getState().linkTarget !== 'buildmesh') return false;
  const nodeId = sourceNodeId ?? useAgentNodeStore.getState().activeNodeId;
  return nodeId !== null && openBrowserTab(nodeId, url);
}

function clearStartedPageNodes(): void {
  const { nodesById } = useAgentNodeStore.getState();
  const { pageNodeIds, clearPageNodes } = useBrowserStore.getState();
  const started = pageNodeIds.filter(id => {
    const node = nodesById[id];
    return node && (node.provider !== 'terminal' || node.status !== 'idle');
  });
  if (started.length > 0) clearPageNodes(started);
}

export function startBrowserTabs(): () => void {
  clearStartedPageNodes();
  const stopWatchingNodes = useAgentNodeStore.subscribe((state, previous) => {
    if (state.nodesById !== previous.nodesById) clearStartedPageNodes();
  });
  void enqueue(null, () => api.closeBrowser(null));
  const { linkTargetRevision } = useBrowserStore.getState();
  void getAppPreferences().then((preferences) => {
    if (useBrowserStore.getState().linkTargetRevision !== linkTargetRevision) return;
    if (preferences?.link_target) useBrowserStore.getState().setLinkTarget(preferences.link_target);
  }).catch(() => undefined);
  const unregister = registerLinkOpener(openPreferredLink);
  const unsubscribe = subscribeBrowserUpdates(applyUpdate);
  return () => {
    stopWatchingNodes();
    unregister();
    unsubscribe();
  };
}
