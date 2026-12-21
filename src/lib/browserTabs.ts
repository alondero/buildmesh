import type { BrowserAction } from '../types/generated/BrowserAction';
import type { BrowserBounds } from '../types/generated/BrowserBounds';
import type { BrowserUpdate } from '../types/generated/BrowserUpdate';
import { useAgentNodeStore } from '../stores/agentNodeStore';
import { useBrowserStore } from '../stores/browserStore';
import { useNodeActivityStore } from '../stores/nodeActivityStore';
import { useUIStore } from '../stores/uiStore';
import { formatError } from './errorUtils';
import { focusNode } from './navigation';
import { registerLinkOpener } from './openLink';
import { subscribeBrowserUpdates } from './streams/browserStream';
import * as api from './tauri/browser';
import { getAppPreferences } from './tauri/preferences';

const placements = new Map<number, { bounds: BrowserBounds | null; windowSize: string }>();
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
  const wasBlank = !useBrowserStore.getState().tabs[nodeId]?.url;
  useBrowserStore.getState().put(nodeId, url);
  if (wasBlank) placements.delete(nodeId);
  if (url !== '') void enqueue(nodeId, () => api.navigateBrowser(nodeId, url));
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
  const stale = Object.keys(useBrowserStore.getState().tabs).map(Number)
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
}

function openPreferredLink(url: string, sourceNodeId?: number): boolean {
  if (useBrowserStore.getState().linkTarget !== 'buildmesh') return false;
  const nodeId = sourceNodeId ?? useAgentNodeStore.getState().activeNodeId;
  return nodeId !== null && openBrowserTab(nodeId, url);
}

export function startBrowserTabs(): () => void {
  void enqueue(null, () => api.closeBrowser(null));
  void getAppPreferences().then((preferences) => {
    if (preferences?.link_target) useBrowserStore.getState().setLinkTarget(preferences.link_target);
  }).catch(() => undefined);
  const unregister = registerLinkOpener(openPreferredLink);
  const unsubscribe = subscribeBrowserUpdates(applyUpdate);
  return () => {
    unregister();
    unsubscribe();
  };
}
