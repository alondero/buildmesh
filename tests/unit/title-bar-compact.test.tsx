/**
 * Title-bar navigation hierarchy (#2421) — the width tiers that decide which
 * controls the bar renders, pinned through a stubbed `matchMedia` because the
 * tiers are chosen in JS (jsdom applies no media queries).
 *
 *   < 1700px     one labelled View selector (view + scope + Mesh picker);
 *                Usage, Zoom, Settings and Mobile live in the More panel.
 *   >= 1700px    the four labelled segments and the Scope picker return, and
 *                the utilities are back in the bar as labelled pills.
 *   >= 2000px    the scope indicator shows its label, not just its glyph.
 *
 * The tiers are re-derived against the CENTRED header grid (#2683), whose
 * side tracks are capped at half of what the command field leaves — so a
 * width that fit the old content-sized grid no longer fits the capped one.
 * They are derived from the WORST left cluster across both window chrome
 * layouts, because the macOS traffic lights live in the left cluster and
 * make it wider than the Windows one at every tier.
 *
 * The modals and window API are stubbed as in `title-bar.test.tsx`; this file
 * pins which surface owns each destination at each tier, and that every one
 * stays keyboard-reachable with the right pressed/expanded state.
 */
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';

import { preloadLazySurfaces } from '../../src/components/lazySurfaces';

// The two modals are lazy surfaces, so they arrive after their chunk does.
// This file stubs the two modal modules, so the preload resolves the stubs:
// it settles the loader seam before the suite runs, and the `findByRole`
// waits below are what actually carry the focus assertions. The real
// loader-to-component binding is pinned by `tests/unit/lazy-surfaces.test.ts`,
// which mocks nothing. See `docs/agents/engineering-reference.md` ("Async
// UI, refresh, polling").
beforeAll(() => preloadLazySurfaces('appSettings', 'remoteAccess'), 60_000);

const windowApi = vi.hoisted(() => ({
  minimize: vi.fn(),
  toggleMaximize: vi.fn(),
  close: vi.fn(),
  isMaximized: vi.fn().mockResolvedValue(false),
  onResized: vi.fn().mockResolvedValue(() => {}),
  isFocused: vi.fn().mockResolvedValue(true),
  onFocusChanged: vi.fn().mockResolvedValue(() => {}),
}));

vi.mock('@tauri-apps/api/window', () => ({
  getCurrentWindow: () => windowApi,
}));

/** What each modal saw focused when it mounted. The shared Modal records
    `document.activeElement` at mount and restores it on close, so this is the
    element focus would return to (#2421 review). */
const modalFocusAtMount = vi.hoisted(() => ({ settings: null as Element | null, remote: null as Element | null }));

vi.mock('../../src/components/AppSettings/AppSettingsModal', async () => {
  const { useLayoutEffect } = await import('react');
  return {
    AppSettingsModal: () => {
      useLayoutEffect(() => { modalFocusAtMount.settings = document.activeElement; }, []);
      return <div role="dialog" aria-label="App settings" />;
    },
  };
});

vi.mock('../../src/components/RemoteAccess/RemoteAccessModal', async () => {
  const { useLayoutEffect } = await import('react');
  return {
    RemoteAccessModal: () => {
      useLayoutEffect(() => { modalFocusAtMount.remote = document.activeElement; }, []);
      return <div role="dialog" aria-label="Remote access" />;
    },
  };
});

import { TitleBar } from '../../src/components/TitleBar/TitleBar';
import { useUIStore } from '../../src/stores/uiStore';
import { useMeshStore } from '../../src/stores/meshStore';
import { useToastStore } from '../../src/stores/toastStore';
import { enterMesh } from '../../src/lib/navigation';
import { seedAgentNodes } from './helpers/seedAgentNodes';
import {
  TERMINAL_FONT_SIZE_DEFAULT,
  setTerminalFontSize,
  terminalFontSize,
} from '../../src/components/Terminal/terminalConfig';
import { TEXT_SCALE_DEFAULT, setTextScale } from '../../src/lib/textScale';
import type { Mesh } from '../../src/types/generated/Mesh';
import type { AgentNode } from '../../src/types/generated/AgentNode';

const MESH_1: Mesh = {
  id: 1, name: 'demo-1', path: '/repo/1', branch: 'main', position: 0,
  color: null, layout: 'grid', use_worktree: false, created_at: '2026-01-01',
  github_owner: null, github_repo: null, github_last_synced: null, pre_spawn_pool_size: 0,
};
const MESH_2: Mesh = { ...MESH_1, id: 2, name: 'demo-2', path: '/repo/2', position: 1 };

const NODE_A: AgentNode = {
  id: 1, mesh_id: 1, name: 'agent-a', path: '/repo/1', branch: 'main',
  env: 'wsl', provider: 'claude', status: 'running', cli_session_id: null,
  use_worktree: false, source_issue: null, worktree_name: null,
  created_at: '2026-01-01', position: 0, scratchpad: '', sandbox: false,
  source_pr: null, head_repo_owner: null, head_repo_clone_url: null,
  source_pr_pinned_sha: null, is_pinned: false, archived: false,
};
const NODE_B: AgentNode = { ...NODE_A, id: 2, mesh_id: 2, name: 'agent-b' };

/** A `matchMedia` that answers `(min-width: Npx)` against a fixed viewport. */
function stubViewport(width: number) {
  vi.stubGlobal('matchMedia', (query: string) => {
    const min = /\(min-width:\s*(\d+)px\)/.exec(query);
    return {
      matches: min ? width >= Number(min[1]) : false,
      media: query,
      onchange: null,
      addEventListener: () => {},
      removeEventListener: () => {},
      addListener: () => {},
      removeListener: () => {},
      dispatchEvent: () => false,
    };
  });
}

async function renderAt(width: number) {
  stubViewport(width);
  const utils = render(<TitleBar />);
  await act(async () => {});
  return utils;
}

function selector() {
  return screen.getByTestId('view-selector');
}

function openSelector() {
  fireEvent.click(selector());
  return screen.getByRole('dialog', { name: 'View and scope' });
}

function openMore() {
  fireEvent.click(screen.getByRole('button', { name: 'More' }));
  return screen.getByTestId('titlebar-overflow-panel');
}

beforeEach(() => {
  modalFocusAtMount.settings = null;
  modalFocusAtMount.remote = null;
  useMeshStore.setState({
    meshes: [MESH_1, MESH_2],
    meshesById: new Map([[1, MESH_1], [2, MESH_2]]),
    selectedMeshId: null,
    loading: false,
    error: null,
  });
  seedAgentNodes([NODE_A, NODE_B]);
  useUIStore.setState({
    viewMode: 'all',
    lastNonSingleMode: 'all',
    focusGridSearchRequest: 0,
    openScopePickerRequest: 0,
    probeOpen: false,
    probeTab: 'files',
    appSettingsOpen: false,
    remoteAccessOpen: false,
    helpSupportOpen: false,
    helpSupportFocus: 'general',
    gridSearchQuery: '',
    gridProviderFilter: null,
    gridStatusFilter: null,
  });
  useToastStore.setState({ toasts: [], notifications: [] });
  setTerminalFontSize(TERMINAL_FONT_SIZE_DEFAULT);
  // The tier thresholds multiply by the interface text scale, and the store is
  // a module singleton — start every tier test at the shipped size.
  setTextScale(TEXT_SCALE_DEFAULT);
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('below 1700px: one labelled View selector', () => {
  it('names the active view and its scope without hover, in place of the segments and scope icon', async () => {
    await renderAt(1280);
    act(() => { enterMesh(MESH_1.id); });
    expect(useUIStore.getState().viewMode).toBe('mesh');

    // The visible text — not a tooltip — names both the view and the Mesh.
    expect(selector().textContent).toContain('Mesh Grid');
    expect(selector().textContent).toContain('demo-1');
    expect(selector().getAttribute('aria-expanded')).toBe('false');
    expect(selector().getAttribute('aria-haspopup')).toBe('dialog');
    // The four-segment group and the separate scope icon are gone, so no
    // unlabelled glyph can read as a fifth view mode.
    expect(screen.queryByRole('group', { name: /view mode/i })).toBeNull();
    expect(screen.queryByTestId('scope-indicator')).toBeNull();
  });

  it('keeps cross-Mesh scope explicit in the selector label', async () => {
    await renderAt(900);
    expect(selector().textContent).toContain('All Nodes');
    expect(selector().textContent).toContain('all meshes');
  });

  it('lists every view mode with the active one pressed, and switching closes and returns focus', async () => {
    await renderAt(1280);
    const panel = openSelector();
    expect(selector().getAttribute('aria-expanded')).toBe('true');
    const views = within(panel).getByRole('group', { name: 'View' });
    const rows = within(views).getAllByRole('button');
    expect(rows.map(row => row.textContent)).toEqual(['Single', 'Mesh Grid', 'Mesh Chat', 'Pinned', 'All Nodes']);
    expect(within(views).getByRole('button', { name: 'All Nodes' }).getAttribute('aria-pressed')).toBe('true');
    expect(within(views).getByRole('button', { name: 'Pinned' }).getAttribute('aria-pressed')).toBe('false');
    // Colour is never the only signal: the active row carries a check glyph
    // beside its mode glyph; the others carry the mode glyph alone.
    expect(within(views).getByRole('button', { name: 'All Nodes' }).querySelectorAll('svg')).toHaveLength(2);
    expect(within(views).getByRole('button', { name: 'Pinned' }).querySelectorAll('svg')).toHaveLength(1);

    vi.useFakeTimers({ toFake: ['requestAnimationFrame'] });
    try {
      fireEvent.click(within(views).getByRole('button', { name: 'Pinned' }));
      expect(useUIStore.getState().viewMode).toBe('pinned');
      expect(screen.queryByRole('dialog', { name: 'View and scope' })).toBeNull();
      act(() => { vi.advanceTimersToNextFrame(); });
      expect(document.activeElement).toBe(selector());
    } finally {
      vi.useRealTimers();
    }
    expect(selector().textContent).toContain('Pinned');
  });

  it('asks for a Mesh when Mesh Grid has none, then enters the picked Mesh', async () => {
    await renderAt(1280);
    const panel = openSelector();
    fireEvent.click(within(panel).getByRole('button', { name: 'Mesh Grid' }));
    expect(useUIStore.getState().viewMode).toBe('mesh');
    expect(useMeshStore.getState().selectedMeshId).toBeNull();
    // The panel stays open on the Mesh list — choosing is the user's act.
    const reopened = screen.getByRole('dialog', { name: 'View and scope' });
    const meshes = within(reopened).getByRole('group', { name: 'Mesh' });
    fireEvent.click(within(meshes).getByRole('button', { name: 'demo-2' }));
    expect(useMeshStore.getState().selectedMeshId).toBe(MESH_2.id);
    expect(screen.queryByRole('dialog', { name: 'View and scope' })).toBeNull();
    expect(selector().textContent).toContain('demo-2');
  });

  it('marks the current Mesh in the picker', async () => {
    await renderAt(1280);
    act(() => { enterMesh(MESH_2.id); });
    const panel = openSelector();
    const meshes = within(panel).getByRole('group', { name: 'Mesh' });
    expect(within(meshes).getByRole('button', { name: 'demo-2' }).getAttribute('aria-current')).toBe('true');
    expect(within(meshes).getByRole('button', { name: 'demo-1' }).getAttribute('aria-current')).toBeNull();
  });

  it('closes on an outside click without taking focus back from what the user clicked (#2421 review)', async () => {
    await renderAt(1280);
    openSelector();
    vi.useFakeTimers({ toFake: ['requestAnimationFrame'] });
    try {
      // Outside clicks dispatch mousedown on the target; focus moves there first.
      const other = document.createElement('button');
      document.body.appendChild(other);
      other.focus();
      fireEvent.mouseDown(other);
      act(() => { vi.advanceTimersToNextFrame(); });
      expect(screen.queryByRole('dialog', { name: 'View and scope' })).toBeNull();
      expect(document.activeElement).toBe(other);
      other.remove();
    } finally {
      vi.useRealTimers();
    }
  });

  it('closes on Escape without changing the view and returns focus to the selector', async () => {
    await renderAt(1280);
    openSelector();
    vi.useFakeTimers({ toFake: ['requestAnimationFrame'] });
    try {
      fireEvent.keyDown(document, { key: 'Escape' });
      act(() => { vi.advanceTimersToNextFrame(); });
    } finally {
      vi.useRealTimers();
    }
    expect(screen.queryByRole('dialog', { name: 'View and scope' })).toBeNull();
    expect(useUIStore.getState().viewMode).toBe('all');
    expect(document.activeElement).toBe(selector());
  });
});

describe('folded utilities return focus to More when their modal closes (#2421 review)', () => {
  it('names overflow destinations without permanent descriptions and keeps useful help', async () => {
    await renderAt(900);
    const panel = openMore();
    expect(within(panel).getByRole('button', { name: 'Settings', exact: true }).textContent).toBe('Settings');
    expect(within(panel).getByRole('button', { name: 'Mobile remote access', exact: true }).textContent).toBe('Mobile remote access');
    const usage = within(panel).getByTestId('titlebar-overflow-usage');
    expect(usage.textContent).toBe('Usage');
    expect(usage.getAttribute('aria-description')).toBeTruthy();
    expect(panel.textContent).not.toContain('Buildmesh-wide defaults');
    expect(panel.textContent).not.toContain('Connect your phone to this workspace');
  });

  it('records the More trigger as the focus target when Settings opens from the panel', async () => {
    await renderAt(1280);
    const more = screen.getByRole('button', { name: 'More' });
    fireEvent.click(more);
    fireEvent.click(within(screen.getByTestId('titlebar-overflow-panel')).getByTestId('titlebar-overflow-settings'));
    expect(useUIStore.getState().appSettingsOpen).toBe(true);
    // The settings modal is a lazy surface, so it mounts once its chunk
    // lands; the focus it records at mount is what the assertion is about.
    await screen.findByRole('dialog', { name: 'App settings' });
    expect(modalFocusAtMount.settings).toBe(more);
  });

  it('records the More trigger as the focus target when Mobile remote access opens from the panel', async () => {
    await renderAt(1280);
    const more = screen.getByRole('button', { name: 'More' });
    fireEvent.click(more);
    fireEvent.click(within(screen.getByTestId('titlebar-overflow-panel')).getByTestId('titlebar-overflow-remote-access'));
    expect(useUIStore.getState().remoteAccessOpen).toBe(true);
    await screen.findByRole('dialog', { name: 'Remote access' });
    expect(modalFocusAtMount.remote).toBe(more);
  });
});

describe('crossing a tier remounts the picker without reopening it', () => {
  // The tiers MOUNT a different picker, so a picker can mount long after the
  // last Mesh Grid request (#2076) was answered. Only a request made while it
  // is mounted may open it — a stale counter must not pop a panel on resize.
  it('does not open the compact selector for a request made before it mounted', async () => {
    useUIStore.setState({ openScopePickerRequest: 3 });
    await renderAt(1280);
    expect(screen.queryByRole('dialog', { name: 'View and scope' })).toBeNull();
    act(() => useUIStore.getState().requestOpenScopePicker());
    expect(screen.getByRole('dialog', { name: 'View and scope' })).toBeTruthy();
  });

  it('does not open the scope picker for a request made before it mounted', async () => {
    useUIStore.setState({ openScopePickerRequest: 3 });
    await renderAt(1700);
    expect(screen.queryByTestId('scope-picker')).toBeNull();
    act(() => useUIStore.getState().requestOpenScopePicker());
    expect(screen.getByTestId('scope-picker')).toBeTruthy();
  });
});

describe('utilities fold into More below 1700px', () => {
  it('keeps search, notifications and More in the bar and moves the four utilities into the panel', async () => {
    await renderAt(1280);
    expect(screen.getByRole('button', { name: 'Search or open' })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Open Notifications' })).toBeTruthy();
    for (const testId of ['titlebar-usage', 'titlebar-zoom']) {
      expect(screen.queryByTestId(testId)).toBeNull();
    }
    expect(screen.queryByRole('button', { name: 'Open settings' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Open mobile remote access' })).toBeNull();
    expect(screen.queryByTestId('grid-search-input')).toBeNull();
    expect(screen.getByTestId('grid-filter-trigger')).toBeTruthy();
    // More keeps its visible label at compact widths: it is now the only
    // route to four destinations, so it must not collapse to a bare glyph.
    expect(screen.getByRole('button', { name: 'More' }).textContent).toContain('More');

    const panel = openMore();
    expect(within(panel).getByRole('button', { name: /Usage/ })).toBeTruthy();
    expect(within(panel).getByRole('button', { name: /^Settings/ })).toBeTruthy();
    expect(within(panel).getByRole('button', { name: /Mobile remote access/ })).toBeTruthy();
    expect(within(panel).getByRole('button', { name: 'Help & Support' })).toBeTruthy();
    expect(within(panel).getByRole('slider', { name: 'Terminal text size' })).toBeTruthy();
  });

  it('opens each folded utility from the More panel', async () => {
    await renderAt(1280);
    fireEvent.click(within(openMore()).getByRole('button', { name: /Usage/ }));
    expect(useUIStore.getState()).toMatchObject({ probeOpen: true, probeTab: 'usage' });
    expect(screen.queryByTestId('titlebar-overflow-panel')).toBeNull();

    fireEvent.click(within(openMore()).getByRole('button', { name: /^Settings/ }));
    expect(useUIStore.getState().appSettingsOpen).toBe(true);

    fireEvent.click(within(openMore()).getByRole('button', { name: /Mobile remote access/ }));
    expect(useUIStore.getState().remoteAccessOpen).toBe(true);

    const more = screen.getByRole('button', { name: 'More' });
    fireEvent.click(within(openMore()).getByTestId('titlebar-overflow-help-support'));
    expect(useUIStore.getState()).toMatchObject({ helpSupportOpen: true, helpSupportFocus: 'general' });
    expect(document.activeElement).toBe(more);
    expect(screen.queryByTestId('titlebar-overflow-panel')).toBeNull();
  });

  it('records the More trigger as the focus target when Help & Support opens from the panel', async () => {
    await renderAt(900);
    const more = screen.getByRole('button', { name: 'More' });
    fireEvent.click(more);
    const help = within(screen.getByTestId('titlebar-overflow-panel')).getByTestId('titlebar-overflow-help-support');
    expect(help.getAttribute('aria-description')).toBe('Guides, shortcuts and bug reports');
    fireEvent.click(help);
    expect(useUIStore.getState().helpSupportOpen).toBe(true);
    expect(document.activeElement).toBe(more);
  });

  it('drives the shared terminal text size from the folded zoom slider', async () => {
    await renderAt(1280);
    const panel = openMore();
    fireEvent.change(within(panel).getByRole('slider', { name: 'Terminal text size' }), {
      target: { value: String(TERMINAL_FONT_SIZE_DEFAULT + 2) },
    });
    expect(terminalFontSize()).toBe(TERMINAL_FONT_SIZE_DEFAULT + 2);
    // The panel stays open: adjusting a slider is not a navigation.
    expect(screen.getByTestId('titlebar-overflow-panel')).toBeTruthy();
  });

  it('names an open folded Usage in the More tooltip (#2421 round 4)', async () => {
    await renderAt(1280);
    act(() => useUIStore.getState().openProbeTab('usage'));
    expect(screen.getByRole('button', { name: 'More' }).title).toBe('Usage is open in the inspector');
  });

  it('lists only the folded utilities: no Probe destination rows', async () => {
    await renderAt(1280);
    act(() => useUIStore.getState().openProbeTab('review'));
    expect(screen.getByRole('button', { name: 'More' }).title).toBe('Usage, terminal text size, settings, mobile access and help');
    const panel = openMore();
    expect(Array.from(panel.querySelectorAll('[data-testid]'), el => el.getAttribute('data-testid'))
      .filter(id => id?.startsWith('titlebar-overflow-'))).toEqual([
      'titlebar-overflow-usage',
      'titlebar-overflow-zoom',
      'titlebar-overflow-settings',
      'titlebar-overflow-remote-access',
      'titlebar-overflow-help-support',
    ]);
    expect(within(panel).getAllByRole('button').filter(button => button.dataset.testid?.startsWith('titlebar-overflow-'))
      .map(button => button.textContent)).toEqual(['Usage', 'Settings', 'Mobile remote access', 'Help & Support']);
    for (const tab of ['files', 'review', 'properties', 'worktrees', 'issues', 'pulls', 'circuits', 'sessions', 'scratchpad']) {
      expect(within(panel).queryByTestId(`titlebar-overflow-${tab}`)).toBeNull();
    }
    expect(within(panel).queryByRole('button', { name: 'Agent Changes' })).toBeNull();
  });

  it('marks Usage as current in the More panel while it is open in the inspector', async () => {
    await renderAt(1280);
    act(() => useUIStore.getState().openProbeTab('usage'));
    const panel = openMore();
    expect(within(panel).getByRole('button', { name: /Usage/ }).getAttribute('aria-current')).toBe('true');
  });
});

describe('1700–1999px: labelled segments and labelled utility pills', () => {
  it('renders the view segments, the scope picker and the utilities in the bar', async () => {
    await renderAt(1700);
    expect(screen.getByRole('group', { name: /view mode/i })).toBeTruthy();
    expect(screen.getByTestId('scope-indicator')).toBeTruthy();
    expect(screen.queryByTestId('view-selector')).toBeNull();
    expect(screen.getByTestId('titlebar-usage')).toBeTruthy();
    expect(screen.queryByTestId('titlebar-overflow')).toBeNull();
  });

  it('marks the scope control as a dropdown to distinguish it from the view modes', async () => {
    await renderAt(1700);
    const scope = screen.getByTestId('scope-indicator');
    expect(scope.querySelector('[data-testid="scope-indicator-chevron"]')).toBeTruthy();
  });
});

describe('scope picker and tier edges (#2421 round 3)', () => {
  it('closes the scope picker on an outside click without taking focus back from what was clicked', async () => {
    await renderAt(1700);
    fireEvent.click(screen.getByTestId('scope-indicator'));
    expect(screen.getByTestId('scope-picker')).toBeTruthy();
    vi.useFakeTimers({ toFake: ['requestAnimationFrame'] });
    try {
      const other = document.createElement('button');
      document.body.appendChild(other);
      other.focus();
      fireEvent.mouseDown(other);
      act(() => { vi.advanceTimersToNextFrame(); });
      expect(screen.queryByTestId('scope-picker')).toBeNull();
      expect(document.activeElement).toBe(other);
      other.remove();
    } finally {
      vi.useRealTimers();
    }
  });

  it('shows the compact View selector at 1699px and the labelled segments at 1700px', async () => {
    await renderAt(1699);
    expect(screen.getByTestId('view-selector')).toBeTruthy();
    expect(screen.queryByRole('group', { name: /view mode/i })).toBeNull();
    cleanup();
    await renderAt(1700);
    expect(screen.getByRole('group', { name: /view mode/i })).toBeTruthy();
    expect(screen.queryByTestId('view-selector')).toBeNull();
  });

  it('shows the scope label only from 2000px, keeping the glyph below it', async () => {
    await renderAt(1999);
    expect(screen.getByTestId('scope-indicator')).toBeTruthy();
    expect(screen.queryByTestId('scope-label')).toBeNull();
    cleanup();
    await renderAt(2000);
    expect(screen.getByTestId('scope-label')).toBeTruthy();
  });

  it('folds the utilities at 1699px and returns them at 1700px', async () => {
    await renderAt(1699);
    expect(screen.queryByTestId('titlebar-usage')).toBeNull();
    expect(within(openMore()).getByTestId('titlebar-overflow-usage')).toBeTruthy();
    cleanup();
    await renderAt(1700);
    expect(screen.getByTestId('titlebar-usage')).toBeTruthy();
    expect(screen.queryByTestId('titlebar-overflow')).toBeNull();
  });
});

describe('a larger interface text size folds the tiers earlier', () => {
  it('at 150% a 1440px bar takes the compact View selector, as 960px would at 100%', async () => {
    setTextScale(1.5);
    await renderAt(1440);
    expect(screen.getByTestId('view-selector')).toBeTruthy();
    expect(screen.queryByRole('group', { name: /view mode/i })).toBeNull();
    // The tiers scale with the type: the labelled tier's 1700px is 2550px at
    // 150%, so the bar needs that before it can show the segments again.
    cleanup();
    await renderAt(2550);
    expect(screen.getByRole('group', { name: /view mode/i })).toBeTruthy();
    expect(screen.queryByTestId('view-selector')).toBeNull();
  });

  it('at 150% the utilities stay folded until the bar can afford them', async () => {
    setTextScale(1.5);
    await renderAt(1920);
    expect(screen.queryByTestId('titlebar-usage')).toBeNull();
    expect(within(openMore()).getByTestId('titlebar-overflow-usage')).toBeTruthy();
    cleanup();
    await renderAt(2550);
    expect(screen.getByTestId('titlebar-usage')).toBeTruthy();
    expect(screen.queryByTestId('titlebar-overflow')).toBeNull();
  });
});

describe('>= 1700px: utilities return to the bar', () => {
  it('renders the labelled utility pills and no More control', async () => {
    await renderAt(1920);
    expect(screen.getByTestId('titlebar-usage')).toBeTruthy();
    expect(screen.getByTestId('titlebar-zoom')).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Open settings' })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Open mobile remote access' })).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'More' })).toBeNull();
    expect(screen.queryByTestId('titlebar-overflow')).toBeNull();
  });
});
