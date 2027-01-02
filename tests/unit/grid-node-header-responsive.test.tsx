import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { act } from 'react';
import { useAgentNodeStore } from '../../src/stores/agentNodeStore';
import { useMeshStore } from '../../src/stores/meshStore';
import { useAgentWindowsStore } from '../../src/stores/agentWindowsStore';
import { useUIStore } from '../../src/stores/uiStore';

// ----- Fake ResizeObserver -------------------------------------------------
//
// Stores the most recent callback per observed element. Tests call
// `fireResize(el, width)` to push a synthetic entry through that
// callback. Mirrors the ResizeObserver constructor signature so the
// production hook can `new RO(cb)` without modification.
type ROCallback = (entries: Array<Pick<ResizeObserverEntry, 'contentRect'>>) => void;
const roCallbacks = new Map<Element, ROCallback>();

class FakeResizeObserver {
  private cb: ROCallback;
  private observed = new Set<Element>();
  constructor(cb: ROCallback) {
    this.cb = cb;
  }
  observe(el: Element) {
    roCallbacks.set(el, this.cb);
    this.observed.add(el);
  }
  unobserve(el: Element) {
    roCallbacks.delete(el);
    this.observed.delete(el);
  }
  disconnect() {
    // Real ResizeObserver's disconnect drops only this observer's
    // recorded targets, leaving other observers untouched. Iterate
    // `this.observed` rather than calling `roCallbacks.clear()` so a
    // sibling header's stored callback survives a peer's unmount.
    for (const el of this.observed) roCallbacks.delete(el);
    this.observed.clear();
  }
}

function fireResize(el: Element, width: number) {
  const cb = roCallbacks.get(el);
  if (!cb) throw new Error('No ResizeObserver registered for element');
  // Wrap in `act()` so React flushes the resulting `setWidth` update
  // synchronously. Without this, React 18+ defers the re-render past
  // our DOM reads and every test would see the `xl` (initial Infinity)
  // tier rather than the one the test asked for.
  act(() => {
    cb([{ contentRect: { width, height: 0, top: 0, left: 0, right: width, bottom: 0, x: 0, y: 0 } } as unknown as ResizeObserverEntry]);
  });
}

beforeEach(() => {
  roCallbacks.clear();
  vi.stubGlobal('ResizeObserver', FakeResizeObserver);
});

afterEach(() => {
  vi.unstubAllGlobals();
});

// ----- Module mocks -------------------------------------------------------
//
// `BuildRunDropdown` is the right-side companion of the header; we
// render a stub here so the tests don't depend on its internals (other
// tests already cover the dropdown's own behaviour). Keeping the stub
// visible in the DOM via `data-testid="build-run"` lets us assert
// acceptance criterion "BuildRunDropdown must never be the sole visible
// element" by checking the title is always co-rendered.
vi.mock('../../src/hooks/useProviderList', () => ({
  useProviderReadiness: () => ({ status: 'loaded', error: null }),
  retryProviderList: () => undefined,
  useProviderList: () => [],
  __resetSharedProviderListForTests: () => {},
}));
vi.mock('../../src/components/BuildRun/BuildRunDropdown', () => ({
  BuildRunDropdown: () => <span data-testid="build-run">Build â–¼</span>,
}));

const summaryMock = vi.fn();
vi.mock('../../src/hooks/useGitSummary', () => ({
  // Issue #2328 — the widened result carries error/stale/unavailable so the
  // details line can say 'unavailable' instead of rendering nothing.
  useGitSummary: () => ({ summary: summaryMock(), loading: false, error: null, unavailable: false, stale: false, refresh: vi.fn() }),
}));

const prMock = vi.fn();
vi.mock('../../src/hooks/useOpenPr', () => ({
  useOpenPr: () => ({ pr: prMock(), loading: false, refresh: vi.fn() }),
  invalidateOpenPrForNode: vi.fn(),
}));

const { openUrlMock } = vi.hoisted(() => ({
  openUrlMock: vi.fn().mockResolvedValue(undefined),
}));
vi.mock('@tauri-apps/plugin-opener', () => ({ openUrl: openUrlMock }));

// Mirror the lib/tauri mock from `grid-node-header.test.tsx` so the
// kebab's "Reveal in file explorer" and Pin/Unpin items don't dispatch a
// real IPC during the responsive suite.
const { openInFileManagerMock, toggleNodePinnedMock } = vi.hoisted(() => ({
  openInFileManagerMock: vi.fn().mockResolvedValue(undefined),
  toggleNodePinnedMock: vi.fn(),
}));
vi.mock('../../src/lib/tauri', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/lib/tauri')>();
  return {
    ...actual,
    openInFileManager: openInFileManagerMock,
    mergePr: vi.fn().mockResolvedValue('Merged'),
  };
});
vi.mock('../../src/lib/tauri/agentNode', async (importOriginal) => ({
  ...await importOriginal<typeof import('../../src/lib/tauri/agentNode')>(),
  toggleNodePinned: toggleNodePinnedMock,
}));

// Imported AFTER mocks so it sees the stubbed BuildRunDropdown etc.
import { seedAgentNodes } from './helpers/seedAgentNodes';
import { GridNodeHeader } from '../../src/components/AgentNodeView/GridNodeHeader';
import type { CircuitOutcome } from '../../src/lib/circuitNodePresentation';
import type { AgentNode } from '../../src/types/generated/AgentNode';
import type { Mesh } from '../../src/types/generated/Mesh';

const NODE: AgentNode = {
  id: 1,
  mesh_id: 1,
  name: 'longish-agent-name',
  path: '/repo',
  branch: 'main',
  env: 'wsl',
  provider: 'anthropic',
  status: 'running',
  use_worktree: false,
  position: 0,
  created_at: new Date(0).toISOString(),
  scratchpad: '',
  sandbox: false,
  is_pinned: false,
};

const MESH: Mesh = {
  id: 1,
  name: 'demo',
  path: '/repo',
  layout: 'single',
  position: 0,
  created_at: new Date(0).toISOString(),
};

function setupWithSummaryAndPr() {
  // Realistic input — every chip has content to show at its full tier.
  summaryMock.mockReturnValue({ total: 6, added: 3, modified: 2, deleted: 1 });
  prMock.mockReturnValue({
    number: 123,
    url: 'https://github.com/alondero/buildmesh/pull/123',
    title: 'feat: responsive header',
    draft: false,
  });
}

function setupCommonState() {
  seedAgentNodes([NODE], NODE.id);
  useMeshStore.setState({ meshesById: new Map([[MESH.id, MESH]]), selectedMeshId: MESH.id });
  // Baseline grid mode — Single (which subsumes the old maximize) flips
  // the header's solo/restore affordances, so tests opt into it explicitly.
  useUIStore.setState({ viewMode: 'mesh', lastNonSingleMode: 'mesh' });
  summaryMock.mockReset();
  prMock.mockReset();
  openUrlMock.mockClear();
  toggleNodePinnedMock.mockReset();
}

function renderHeader(width: number) {
  const { getByTestId, ...rest } = render(<GridNodeHeader nodeId={NODE.id} onBuildRun={() => {}} />);
  const root = getByTestId('grid-node-header');
  fireResize(root, width);
  return { ...rest, root, getByTestId };
}


describe('GridNodeHeader compact layout behaviour', () => {
  beforeEach(setupCommonState);
  it.each([200, 240, 300, 400, 600, 700])('keeps title, PR, maximize, close and actions accessible at %ipx without metadata rows', width => {
    setupWithSummaryAndPr();
    const { root } = renderHeader(width);
    expect(root.textContent).toContain(NODE.name);
    expect(screen.getByTestId('pr-pill-trigger')).toBeTruthy();
    expect(screen.queryByText('PR #123') !== null).toBe(width >= 380 || width < 240);
    expect(screen.queryByRole('button', { name: 'Maximize agent node' }) !== null).toBe(width >= 240);
    expect(screen.getByRole('button', { name: 'Close agent node' })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Agent node actions' })).toBeTruthy();
    expect(root.textContent).not.toContain('Repository root');
    expect(root.textContent).not.toContain('changed files');
    fireEvent.click(screen.getByRole('button', { name: 'Agent node actions' }));
    expect(screen.queryByRole('menuitem', { name: 'Maximize agent node' }) !== null).toBe(width < 240);
    expect(screen.queryByRole('menuitem', { name: /Close session/ })).toBeNull();
    expect(screen.queryByRole('menuitem', { name: 'Resume agent' })).toBeNull();
    expect(screen.getByRole('menuitem', { name: 'Agent node details' })).toBeTruthy();
  });

  it.each([[400, ''], [600, 'Review']])('names the review entry point in text only when the header is wide (%ipx)', (width, text) => {
    renderHeader(width);
    expect(screen.getByRole('button', { name: 'Start review or circuit' }).textContent).toBe(text);
  });

  it.each([400, 600])('paints the review glyph at the title bar icon size (%ipx)', width => {
    renderHeader(width);
    const glyph = screen.getByRole('button', { name: 'Start review or circuit' }).querySelector('svg');
    expect(glyph).toBeTruthy();
    const classes = (glyph?.getAttribute('class') ?? '').split(/\s+/).filter(Boolean);
    expect(classes).toContain('h-3');
    expect(classes).toContain('w-3');
    expect(classes).not.toContain('h-4');
    expect(classes).not.toContain('w-4');
    expect(glyph?.getAttribute('stroke-width')).toBe('2');
  });

  it('places overflow before maximize, with close as the trailing window control', () => {
    setupWithSummaryAndPr();
    renderHeader(700);
    const labels = [...screen.getByTestId('grid-node-header').querySelectorAll('button')]
      .map(button => button.getAttribute('aria-label'));
    expect(labels.slice(-3)).toEqual([
      'Agent node actions',
      'Maximize agent node',
      'Close agent node',
    ]);
    const close = screen.getByRole('button', { name: 'Close agent node' });
    expect(close.querySelector('svg')).toBeTruthy();
    expect(close.textContent).not.toMatch(/×|x/i);
  });

  it('keeps an open menu and its commands available when a pane changes width', () => {
    const { root } = renderHeader(700);
    fireEvent.click(screen.getByRole('button', { name: 'Agent node actions' }));
    fireResize(root, 240);
    fireEvent.click(screen.getByRole('menuitem', { name: 'Pin node' }));
    expect(toggleNodePinnedMock).toHaveBeenCalledWith(NODE.id);
    expect(screen.queryByRole('menu')).toBeNull();
  });

  it('supports keyboard navigation, disabled-item skipping and Escape focus return', async () => {
    renderHeader(240);
    const trigger = screen.getByRole('button', { name: 'Agent node actions' });
    fireEvent.click(trigger);
    expect(document.activeElement).toBe(screen.getByRole('menuitem', { name: 'Build' }));
    fireEvent.keyDown(document, { key: 'ArrowUp' });
    expect(document.activeElement).toBe(screen.getByRole('menuitem', { name: 'View changes' }));
    fireEvent.keyDown(document, { key: 'ArrowDown' });
    expect(document.activeElement).toBe(screen.getByRole('menuitem', { name: 'Build' }));
    screen.getByRole('menuitem', { name: 'Start review or circuit' }).focus();
    fireEvent.keyDown(document, { key: 'ArrowDown' });
    expect(document.activeElement).toBe(screen.getByRole('menuitem', { name: 'Open in file explorer' }));
    fireEvent.keyDown(document, { key: 'Escape' });
    expect(screen.queryByRole('menu')).toBeNull();
    await waitFor(() => expect(document.activeElement).toBe(trigger));
  });

  it('closes on an outside click', () => {
    renderHeader(240);
    fireEvent.click(screen.getByRole('button', { name: 'Agent node actions' }));
    fireEvent.mouseDown(document.body);
    expect(screen.queryByRole('menu')).toBeNull();
  });
});

describe('GridNodeHeader width contracts', () => {
  beforeEach(setupCommonState);

  it('switches the narrow warning badge at the badge label breakpoint', () => {
    seedAgentNodes([{ ...NODE, status: 'suspended', cli_session_id: null, signal_health: 'unavailable' }], NODE.id);
    const { root } = renderHeader(599);
    expect(root.querySelector('[aria-label="Missing session ID"]')).toBeTruthy();
    expect(root.querySelector('[aria-label="Status unavailable"]')).toBeTruthy();
    fireResize(root, 601);
    expect(root.textContent).toContain('No session');
    expect(root.textContent).not.toContain('Missing session ID');
    expect(root.querySelector('[aria-label="Missing session ID"]')).toBeTruthy();
  });

  it('closes the node from the always-visible title-bar control', async () => {
    const deleteAgentNode = vi.fn().mockResolvedValue(undefined);
    useAgentNodeStore.setState({ deleteAgentNode });
    renderHeader(240);
    fireEvent.click(screen.getByRole('button', { name: 'Close agent node' }));
    await waitFor(() => expect(deleteAgentNode).toHaveBeenCalledWith(NODE.id));
  });
});

describe('GridNodeHeader actions and outcome by width', () => {
  const NEEDS_INPUT: CircuitOutcome = {
    kind: 'needs_input', phase: 'waiting', tone: 'warning', label: 'Needs input',
    detail: 'This agent is waiting for your input.', nodeId: NODE.id, nodeIds: [NODE.id],
  };
  const WINDOWS = { node_id: NODE.id, windows: [{ id: 1, title: 'Space game' }], pages: [], instructed: true, took_focus: false, revision: 1 };
  const MOVED = ['Build', 'Run', 'Terminal', 'Browser', 'Start review or circuit'];

  function renderCallbacks(width: number, props: Partial<Parameters<typeof GridNodeHeader>[0]> = {}) {
    const onBuildRun = vi.fn();
    const onOpenBrowser = vi.fn();
    render(<GridNodeHeader nodeId={NODE.id} onBuildRun={onBuildRun} onOpenBrowser={onOpenBrowser} {...props} />);
    const root = screen.getByTestId('grid-node-header');
    fireResize(root, width);
    return { root, onBuildRun, onOpenBrowser };
  }
  const openMenu = () => fireEvent.click(screen.getByRole('button', { name: 'Agent node actions' }));
  const isStacked = () => screen.getByTestId('grid-node-header-status').classList.contains('basis-full');

  beforeEach(setupCommonState);
  afterEach(() => useAgentWindowsStore.setState({ byNode: {} }));

  it.each([162, 222, 300, 379, 380, 500, 700])('gives each action one route at %ipx', width => {
    renderCallbacks(width);
    const inBar = (name: string) => screen.queryByRole('button', { name }) !== null;
    expect(screen.queryByTestId('build-run') !== null).toBe(width >= 380);
    expect(inBar('Start review or circuit')).toBe(width >= 380);
    expect(inBar('Maximize agent node')).toBe(width >= 240);
    openMenu();
    const moved = screen.getAllByRole('menuitem').map(item => item.textContent).filter(name => [...MOVED, 'Maximize agent node'].includes(name ?? ''));
    expect(moved).toEqual([...(width < 380 ? MOVED : []), ...(width < 240 ? ['Maximize agent node'] : [])]);
  });

  it('runs the build actions from the menu and closes it', () => {
    const { onBuildRun, onOpenBrowser } = renderCallbacks(300);
    for (const [name, mode] of [['Build', 'build'], ['Run', 'run'], ['Terminal', 'terminal']]) {
      openMenu();
      fireEvent.click(screen.getByRole('menuitem', { name }));
      expect(onBuildRun).toHaveBeenLastCalledWith(NODE.id, mode);
      expect(screen.queryByRole('menu')).toBeNull();
    }
    openMenu();
    fireEvent.click(screen.getByRole('menuitem', { name: 'Browser' }));
    expect(onOpenBrowser).toHaveBeenCalledWith(NODE.id);
  });

  it('opens the review dialog from the menu, keeps it across a resize and returns focus to the menu button', async () => {
    const { root } = renderCallbacks(300);
    openMenu();
    fireEvent.click(screen.getByRole('menuitem', { name: 'Start review or circuit' }));
    expect(screen.getByRole('dialog', { name: 'Start review or circuit' })).toBeTruthy();
    fireResize(root, 700);
    expect(screen.getByRole('dialog', { name: 'Start review or circuit' })).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(screen.queryByRole('dialog')).toBeNull();
    await waitFor(() => expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Agent node actions' })));
  });

  it.each([162, 222, 300, 499, 500, 700])('names the outcome in text at %ipx, on a line of its own below 500px', width => {
    renderCallbacks(width, { attentionOutcome: NEEDS_INPUT });
    expect(screen.getByTestId('circuit-outcome-chip').textContent).toBe('Needs input');
    expect(isStacked()).toBe(width < 500);
  });

  it.each([
    [{ resume: true }, 600], [{ windows: true }, 600], [{ badge: true }, 600],
    [{ resume: true, windows: true }, 700], [{ resume: true, windows: true, badge: true }, 800],
  ])('keeps the outcome on its own line for longer beside %o', ({ resume, windows, badge }: { resume?: boolean; windows?: boolean; badge?: boolean }, single) => {
    seedAgentNodes([{ ...NODE, status: resume ? 'suspended' : 'running', cli_session_id: 'session', signal_health: badge ? 'degraded' : 'ok' }], NODE.id);
    if (windows) useAgentWindowsStore.setState({ byNode: { [NODE.id]: WINDOWS } });
    const { root } = renderCallbacks(single - 1, { attentionOutcome: NEEDS_INPUT });
    expect(isStacked()).toBe(true);
    fireResize(root, single);
    expect(isStacked()).toBe(false);
  });

  it('shortens the pull request and the windows to icons when a card at rest has no room for their words', () => {
    setupWithSummaryAndPr();
    useAgentWindowsStore.setState({ byNode: { [NODE.id]: WINDOWS } });
    const { root } = renderCallbacks(479);
    expect(screen.queryByText('PR #123')).toBeNull();
    expect(screen.queryByText('1 window')).toBeNull();
    fireResize(root, 480);
    expect(screen.getByText('PR #123')).toBeTruthy();
    expect(screen.getByText('1 window')).toBeTruthy();
    expect(isStacked()).toBe(false);
  });

  it('adds no line for a pull request alone', () => {
    setupWithSummaryAndPr();
    renderCallbacks(300);
    expect(isStacked()).toBe(false);
  });

  it('names Resume in text at every width, on a line of its own below 500px', () => {
    seedAgentNodes([{ ...NODE, status: 'suspended', cli_session_id: 'session' }], NODE.id);
    const { root } = renderCallbacks(499);
    expect(screen.getByTestId('grid-resume-button').textContent).toBe('Resume');
    expect(isStacked()).toBe(true);
    fireResize(root, 500);
    expect(screen.getByTestId('grid-resume-button').textContent).toBe('Resume');
    expect(isStacked()).toBe(false);
  });

  it('keeps an open pull request menu when the header changes its lines', () => {
    setupWithSummaryAndPr();
    const { root } = renderCallbacks(700, { attentionOutcome: NEEDS_INPUT });
    fireEvent.click(screen.getByTestId('pr-pill-trigger'));
    expect(screen.getByRole('menu')).toBeTruthy();
    fireResize(root, 300);
    expect(screen.getByRole('menu')).toBeTruthy();
  });

  it('drags by the empty part of the second line, not by its controls', () => {
    const onPointerDown = vi.fn();
    renderCallbacks(300, { attentionOutcome: NEEDS_INPUT, dragHandleProps: { onPointerDown } });
    fireEvent.pointerDown(screen.getByTestId('circuit-outcome-chip'));
    expect(onPointerDown).not.toHaveBeenCalled();
    fireEvent.pointerDown(screen.getByTestId('grid-node-header-status'));
    expect(onPointerDown).toHaveBeenCalledOnce();
  });
});
