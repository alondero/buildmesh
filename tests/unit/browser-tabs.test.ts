import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AgentNode } from '../../src/types/generated/AgentNode';
import type { BrowserUpdate } from '../../src/types/generated/BrowserUpdate';

const api = vi.hoisted(() => ({
  showBrowser: vi.fn(async () => {}),
  hideBrowser: vi.fn(async () => {}),
  navigateBrowser: vi.fn(async () => {}),
  browserAction: vi.fn(async () => {}),
  closeBrowser: vi.fn(async () => {}),
  resolveBrowserUrl: vi.fn(async () => 'https://example.com/'),
}));
const opener = vi.hoisted(() => ({ openUrl: vi.fn(async () => {}) }));
const stream = vi.hoisted(() => ({ notify: null as ((update: unknown) => void) | null }));
vi.mock('../../src/lib/tauri/browser', () => api);
const createAgentNode = vi.hoisted(() => vi.fn(async (..._args: unknown[]) =>
  ({ id: 7, mesh_id: 1, name: 'Docs', provider: 'terminal', status: 'idle', position: 7 })));
vi.mock('../../src/lib/tauri/agentNode', async (original) => ({ ...(await original<object>()), createAgentNode }));
vi.mock('@tauri-apps/plugin-opener', () => opener);
vi.mock('../../src/lib/streams/browserStream', () => ({
  subscribeBrowserUpdates: (listener: (update: unknown) => void) => { stream.notify = listener; return () => {}; },
}));
vi.mock('../../src/lib/tauri/preferences', async (original) => ({
  ...(await original<object>()),
  getAppPreferences: vi.fn(async () => ({ link_target: 'buildmesh' })),
}));

import {
  closeBrowserTab, navigateBrowserTab, openBrowserTab, placeBrowser, pruneBrowserTabs, startBrowserTabs,
} from '../../src/lib/browserTabs';
import { isBrowserTarget, launchMeshRootAction } from '../../src/lib/meshCommands';
import { openLink } from '../../src/lib/openLink';
import { useAgentNodeStore } from '../../src/stores/agentNodeStore';
import { isPageNode, useBrowserStore } from '../../src/stores/browserStore';
import { useNodeActivityStore } from '../../src/stores/nodeActivityStore';

const node = (id: number, patch: Partial<AgentNode> = {}) =>
  ({ id, mesh_id: 1, name: `node-${id}`, provider: 'anthropic', status: 'running', position: id, ...patch }) as AgentNode;
const BOUNDS = { x: 0.1, y: 0.1, width: 0.5, height: 0.5 };
const at = (bounds: typeof BOUNDS, cutouts: (typeof BOUNDS)[] = []) => ({ bounds, cutouts });
const settle = () => new Promise(resolve => setTimeout(resolve, 0));
const update = (patch: Partial<BrowserUpdate>): BrowserUpdate =>
  ({ node_id: 1, url: null, title: null, loading: null, new_window_url: null, ...patch });

beforeEach(async () => {
  for (const id of [1, 2]) closeBrowserTab(id);
  await settle();
  vi.clearAllMocks();
  localStorage.clear();
  useBrowserStore.setState({ tabs: {}, pageNodeIds: [], linkTarget: 'system' });
  useNodeActivityStore.setState({ selections: {}, utilities: {}, groups: [] });
  useAgentNodeStore.setState({
    nodesById: { 1: node(1), 2: node(2) }, nodeIds: [1, 2], activeNodeId: 2, circuitOwnerships: {},
  });
});

describe('browser tabs', () => {
  it('selects the tab on the node and remembers its address', () => {
    expect(openBrowserTab(1, 'https://example.com/')).toBe(true);
    expect(useNodeActivityStore.getState().selections[1]).toEqual({ nodeId: 1, utility: false, browser: true });
    expect(JSON.parse(localStorage.getItem('buildmesh.node-browsers')!)).toEqual({ 1: 'https://example.com/' });
    expect(openBrowserTab(99, 'https://example.com/')).toBe(false);
  });

  it('keeps the current page when the tab is reopened without an address', () => {
    openBrowserTab(1, 'https://example.com/');
    openBrowserTab(1);
    expect(useBrowserStore.getState().tabs[1].url).toBe('https://example.com/');
  });

  it('sends only the latest placement and skips repeats', async () => {
    navigateBrowserTab(1, 'https://example.com/');
    placeBrowser(1, at(BOUNDS));
    placeBrowser(1, at({ ...BOUNDS, x: 0.2 }));
    await settle();
    placeBrowser(1, at({ ...BOUNDS, x: 0.2 }));
    await settle();
    expect(api.showBrowser.mock.calls).toEqual([[1, 'https://example.com/', { ...BOUNDS, x: 0.2 }, []]]);
    placeBrowser(1, null);
    await settle();
    expect(api.hideBrowser).toHaveBeenCalledWith(1);
  });

  it('keeps the page shown as a tooltip opens, moves and closes over it', async () => {
    const tip = { x: 0.3, y: 0.3, width: 0.1, height: 0.1 };
    const moved = { ...tip, y: 0.4 };
    navigateBrowserTab(1, 'https://example.com/');
    for (const cutouts of [[], [tip], [tip], [moved], []]) {
      placeBrowser(1, at(BOUNDS, cutouts));
      await settle();
    }
    expect(api.showBrowser.mock.calls.map((call: unknown[]) => call[3])).toEqual([[], [tip], [moved], []]);
    expect(api.hideBrowser).not.toHaveBeenCalled();
  });

  it('finishes creating a page before closing it', async () => {
    const order: string[] = [];
    let created!: () => void;
    api.showBrowser.mockImplementationOnce(() => new Promise<void>(resolve => {
      created = () => { order.push('shown'); resolve(); };
    }));
    api.closeBrowser.mockImplementationOnce(async () => { order.push('closed'); });
    navigateBrowserTab(1, 'https://example.com/');
    placeBrowser(1, at(BOUNDS));
    await settle();
    closeBrowserTab(1);
    await settle();
    expect(order).toEqual([]);
    created();
    await settle();
    expect(order).toEqual(['shown', 'closed']);
  });

  it('closes pages whose node is gone but not before nodes load', async () => {
    openBrowserTab(1, 'https://example.com/');
    pruneBrowserTabs(new Set());
    expect(useBrowserStore.getState().tabs[1]).toBeDefined();
    pruneBrowserTabs(new Set([2]));
    await settle();
    expect(useBrowserStore.getState().tabs[1]).toBeUndefined();
    expect(api.closeBrowser).toHaveBeenCalledWith(1);
    openBrowserTab(2, 'https://example.com/last');
    pruneBrowserTabs(new Set());
    await settle();
    expect(api.closeBrowser).toHaveBeenCalledWith(2);
  });

  it('places the page again when the physical window size changes', async () => {
    navigateBrowserTab(1, 'https://example.com/');
    placeBrowser(1, at(BOUNDS));
    await settle();
    vi.stubGlobal('devicePixelRatio', 1.5);
    placeBrowser(1, at(BOUNDS));
    await settle();
    vi.unstubAllGlobals();
    expect(api.showBrowser).toHaveBeenCalledTimes(2);
  });

  it('shows a tab reopened while an earlier placement was still waiting', async () => {
    const order: string[] = [];
    let release!: () => void;
    api.showBrowser.mockImplementationOnce(() => new Promise<void>(resolve => { release = resolve; }));
    navigateBrowserTab(2, 'https://example.com/slow');
    placeBrowser(2, at(BOUNDS));
    await settle();
    navigateBrowserTab(1, 'https://example.com/');
    placeBrowser(1, at(BOUNDS));
    closeBrowserTab(1);
    navigateBrowserTab(1, 'https://example.com/again');
    placeBrowser(1, at(BOUNDS));
    api.closeBrowser.mockImplementationOnce(async () => { order.push('closed'); });
    api.showBrowser.mockImplementation(async () => { order.push('shown'); });
    release();
    await settle();
    api.showBrowser.mockReset().mockResolvedValue(undefined);
    expect(order.at(-1)).toBe('shown');
  });

  it('returns to the working address when a navigation is refused', async () => {
    navigateBrowserTab(1, 'https://example.com/');
    await settle();
    useBrowserStore.getState().patch(1, { title: 'Example' });
    stream.notify = null;
    const stop = startBrowserTabs();
    stream.notify!(update({ url: 'https://example.com/', title: 'Example', loading: false }));
    api.navigateBrowser.mockRejectedValueOnce(new Error('refused'));
    navigateBrowserTab(1, 'https://broken.example/');
    await settle();
    expect(useBrowserStore.getState().tabs[1]).toMatchObject({
      url: 'https://example.com/', title: 'Example', loading: false,
    });
    expect(useBrowserStore.getState().tabs[1].error).toContain('refused');
    expect(JSON.parse(localStorage.getItem('buildmesh.node-browsers')!)).toEqual({ 1: 'https://example.com/' });
    stop();
  });

  it('still reports a refusal after a late update from the old page', async () => {
    const stop = startBrowserTabs();
    navigateBrowserTab(1, 'https://example.com/');
    await settle();
    let refuse!: (error: Error) => void;
    api.navigateBrowser.mockImplementationOnce(() => new Promise<void>((_, reject) => { refuse = reject; }));
    navigateBrowserTab(1, 'https://broken.example/');
    await settle();
    stream.notify!(update({ url: 'https://example.com/', title: 'Example' }));
    refuse(new Error('refused'));
    await settle();
    expect(useBrowserStore.getState().tabs[1]).toMatchObject({ url: 'https://example.com/', title: 'Example' });
    expect(useBrowserStore.getState().tabs[1].error).toContain('refused');
    stop();
  });

  it('returns to the last address that opened when requests overlap', async () => {
    navigateBrowserTab(1, 'https://example.com/a');
    navigateBrowserTab(1, 'https://example.com/b');
    api.navigateBrowser.mockResolvedValueOnce(undefined).mockResolvedValueOnce(undefined)
      .mockRejectedValueOnce(new Error('refused'));
    navigateBrowserTab(1, 'https://broken.example/');
    await settle();
    expect(useBrowserStore.getState().tabs[1].url).toBe('https://example.com/b');
  });

  it('ignores a refused navigation once a newer one was requested', async () => {
    navigateBrowserTab(1, 'https://example.com/');
    await settle();
    api.navigateBrowser.mockRejectedValueOnce(new Error('refused'));
    navigateBrowserTab(1, 'https://broken.example/');
    navigateBrowserTab(1, 'https://example.com/newer');
    await settle();
    expect(useBrowserStore.getState().tabs[1]).toMatchObject({ url: 'https://example.com/newer', error: null });
  });

  it('keeps a link setting chosen while preferences were loading', async () => {
    const stop = startBrowserTabs();
    useBrowserStore.getState().setLinkTarget('system');
    await settle();
    expect(useBrowserStore.getState().linkTarget).toBe('system');
    stop();
  });

  it('reports a page that could not be created', async () => {
    api.showBrowser.mockRejectedValueOnce(new Error('no webview'));
    navigateBrowserTab(1, 'https://example.com/');
    placeBrowser(1, at(BOUNDS));
    await settle();
    expect(useBrowserStore.getState().tabs[1].error).toContain('no webview');
  });

  it('starts clean, reads the link setting and follows page updates', async () => {
    startBrowserTabs();
    await settle();
    expect(api.closeBrowser).toHaveBeenCalledWith(null);
    expect(useBrowserStore.getState().linkTarget).toBe('buildmesh');
    openBrowserTab(1, 'https://example.com/');
    stream.notify!(update({ url: 'https://example.com/next', title: 'Next' }));
    expect(useBrowserStore.getState().tabs[1]).toMatchObject({ url: 'https://example.com/next', title: 'Next' });
    stream.notify!(update({ url: 'about:blank' }));
    expect(useBrowserStore.getState().tabs[1].url).toBe('https://example.com/next');
    stream.notify!(update({ new_window_url: 'https://example.com/popup' }));
    await settle();
    expect(api.navigateBrowser).toHaveBeenLastCalledWith(1, 'https://example.com/popup');
  });
});

describe('openLink', () => {
  let stop: () => void;
  beforeEach(() => { stop = startBrowserTabs(); });
  afterEach(() => stop());

  it('uses the system browser when that is the setting', () => {
    useBrowserStore.setState({ linkTarget: 'system' });
    openLink('https://example.com/', { nodeId: 1 });
    expect(opener.openUrl).toHaveBeenCalledWith('https://example.com/');
    expect(useBrowserStore.getState().tabs).toEqual({});
  });

  it('opens on the source node, or the active one, when set to Buildmesh', () => {
    useBrowserStore.setState({ linkTarget: 'buildmesh' });
    openLink('https://example.com/b');
    openLink('https://example.com/a', { nodeId: 1 });
    expect(useBrowserStore.getState().tabs[2].url).toBe('https://example.com/b');
    expect(useBrowserStore.getState().tabs[1].url).toBe('https://example.com/a');
    expect(opener.openUrl).not.toHaveBeenCalled();
  });

  it('falls back to the system browser with no node, in a dialog, or for other schemes', () => {
    useBrowserStore.setState({ linkTarget: 'buildmesh' });
    const dialog = document.createElement('div');
    dialog.setAttribute('role', 'dialog');
    const link = dialog.appendChild(document.createElement('a'));
    openLink('https://example.com/dialog', { element: link });
    openLink('mailto:a@example.com');
    useAgentNodeStore.setState({ activeNodeId: null });
    openLink('https://example.com/none');
    expect(opener.openUrl).toHaveBeenCalledTimes(3);
    expect(useBrowserStore.getState().tabs).toEqual({});
  });
});

describe('sign-in links', () => {
  it('stay in the system browser when recognised', () => {
    const stop = startBrowserTabs();
    useBrowserStore.setState({ linkTarget: 'buildmesh' });
    const signIn = [
      'https://github.com/login/device',
      'https://auth.example.com/oauth/authorize',
      'https://accounts.example.com/v2/auth?client_id=a&response_type=code',
    ];
    for (const url of signIn) openLink(url, { nodeId: 1 });
    expect(opener.openUrl.mock.calls.map(([url]) => url)).toEqual(signIn);
    openLink('https://github.com/golang/oauth2', { nodeId: 1 });
    expect(useBrowserStore.getState().tabs[1].url).toBe('https://github.com/golang/oauth2');
    stop();
  });
});

describe('URL mesh commands', () => {
  it('recognises addresses and HTML files, not shell commands', () => {
    for (const target of ['https://example.com/a', 'http://localhost:3000', 'file:///a/b.html', 'docs/index.html', 'report.htm#top']) {
      expect(isBrowserTarget(target), target).toBe(true);
    }
    for (const command of ['npm run build', 'curl https://example.com', 'start docs/index.html', 'index.html && ls', 'open.sh']) {
      expect(isBrowserTarget(command), command).toBe(false);
    }
  });

  it('opens a node on the page without starting a shell, then reuses it', async () => {
    const mesh = { id: 1, name: 'Mesh', path: '/repo' } as never;
    const action = { kind: 'custom', command: { name: 'Docs', command: 'docs/index.html' } } as const;
    const spawnAgent = vi.fn(async () => {});
    useAgentNodeStore.setState({ spawnAgent } as never);
    useAgentNodeStore.setState(s => ({ nodesById: { ...s.nodesById, 2: node(2, { name: 'Docs', provider: 'terminal' }) } }));
    openBrowserTab(2, 'https://example.com/other');
    const unmarked: unknown[] = [];
    const stop = useAgentNodeStore.subscribe(state => {
      if (state.nodesById[7] && !isPageNode(7, useBrowserStore.getState())) unmarked.push(state.nodesById[7]);
    });
    await launchMeshRootAction(mesh, action);
    stop();
    expect(unmarked).toEqual([]);
    expect(api.resolveBrowserUrl).toHaveBeenCalledWith(1, null, 'docs/index.html');
    expect(createAgentNode.mock.calls).toEqual([
      [1, 'Mesh', '/repo', 'main', 'terminal', false, undefined, undefined, undefined, 'Docs'],
    ]);
    expect(isPageNode(7, useBrowserStore.getState())).toBe(true);
    expect(JSON.parse(localStorage.getItem('buildmesh.page-nodes')!)).toEqual([7]);
    expect(useAgentNodeStore.getState().activeNodeId).toBe(7);
    await launchMeshRootAction(mesh, action);
    expect(createAgentNode).toHaveBeenCalledTimes(1);
    expect(spawnAgent).not.toHaveBeenCalled();
    closeBrowserTab(7);
    expect(JSON.parse(localStorage.getItem('buildmesh.page-nodes')!)).toEqual([]);
  });

  it('creates no node when the file is missing', async () => {
    api.resolveBrowserUrl.mockRejectedValueOnce(new Error('There is no file named x.html'));
    await expect(launchMeshRootAction({ id: 1 } as never,
      { kind: 'custom', command: { name: 'X', command: 'x.html' } })).rejects.toThrow('no file');
    expect(createAgentNode).not.toHaveBeenCalled();
  });
});
