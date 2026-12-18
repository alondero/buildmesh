import { describe, it, expect, vi, beforeAll, beforeEach, afterEach } from 'vitest';
import { preloadProbeTabs } from './helpers/preloadProbeTabs';
import { render, screen, fireEvent, act } from '@testing-library/react';
import { invoke } from '@tauri-apps/api/core';
import { ProbePanel } from '../../src/components/Probe/ProbePanel';
import { useUIStore } from '../../src/stores/uiStore';
import { useMeshStore } from '../../src/stores/meshStore';
import { seedAgentNodes } from './helpers/seedAgentNodes';
import {
  pushProbeWorkingSet,
  EMPTY_PROBE_WORKING_SET,
  probeRailCapacity,
  visibleProbeRailTabs,
  type ProbeWorkingSet,
} from '../../src/lib/probeWorkingSet';
import { PROBE_PANEL_STORAGE_KEY } from '../../src/components/Probe/useProbeResize';
import { TOOL_DISCOVERY_GROUPS } from '../../src/components/CommandOmnibar/toolDiscovery';
import type { ProbeTab } from '../../src/lib/probeContext';
import type { Mesh } from '../../src/types/generated/Mesh';
import type { AgentNode } from '../../src/types/generated/AgentNode';

/**
 * ADR-0032 — the Probe tool rail: a working-set tab strip (capped) inside
 * the open panel plus the grouped "All tools" menu. The pure reducer is
 * tested directly; the component is tested through the full ProbePanel so
 * the tablist/tabpanel wiring is exercised for real.
 *
 * Navigation contract under test (the review-found defect this pins):
 * display order is insertion-ordered and spatially stable — arrows walk
 * real positions, so every working-set entry is reachable in BOTH
 * directions even though activation updates the recency list.
 */

const MESH: Mesh = {
  id: 1,
  name: 'demo',
  path: '/repo',
  layout: 'single',
  position: 0,
  created_at: new Date(0).toISOString(),
  scratchpad: '',
  sandbox: false,
};

const NODE: AgentNode = {
  id: 7,
  mesh_id: 1,
  name: 'agent-1',
  path: '/repo/worktrees/agent-1',
  branch: 'main',
  env: 'wsl',
  provider: 'anthropic',
  status: 'running',
  use_worktree: true,
  position: 0,
  created_at: new Date(0).toISOString(),
};

function openPanel(tab: ProbeTab): void {
  act(() => {
    useUIStore.getState().openProbeTab(tab);
  });
  render(<ProbePanel />);
}

function railTabIds(): string[] {
  return [...screen.getByRole('tablist', { name: 'Probe destinations' })
    .querySelectorAll('[role="tab"]')].map((t) => t.getAttribute('data-testid'));
}

// Load the lazy Probe tab chunks up front so rendering a tab does not wait on disk.
beforeAll(preloadProbeTabs, 60_000);

describe('pushProbeWorkingSet (ADR-0032 reducer)', () => {
  it('appends a new destination at the end of the display order', () => {
    const afterFiles = pushProbeWorkingSet(EMPTY_PROBE_WORKING_SET, 'files');
    expect(afterFiles).toEqual({ tabs: ['files'], mru: ['files'] });

    const afterIssues = pushProbeWorkingSet(afterFiles, 'issues');
    expect(afterIssues.tabs).toEqual(['files', 'issues']);
    expect(afterIssues.mru).toEqual(['issues', 'files']);
  });

  it('re-activation updates recency but keeps the display position', () => {
    const start: ProbeWorkingSet = {
      tabs: ['files', 'usage', 'issues'],
      mru: ['issues', 'usage', 'files'],
    };
    const next = pushProbeWorkingSet(start, 'files');
    // 'files' stays at position 0 — arrows walk stable positions.
    expect(next.tabs).toEqual(['files', 'usage', 'issues']);
    expect(next.mru).toEqual(['files', 'issues', 'usage']);
  });

  it('keeps every visited group — nothing is evicted from the session history', () => {
    let set: ProbeWorkingSet = EMPTY_PROBE_WORKING_SET;
    for (const tab of ['files', 'issues', 'usage', 'sessions', 'circuits', 'machine'] as const) set = pushProbeWorkingSet(set, tab);
    set = pushProbeWorkingSet(set, 'pulls');
    expect(set.tabs).toEqual(['files', 'pulls', 'usage', 'sessions', 'circuits', 'machine']);
    expect(set.mru).toEqual(['pulls', 'machine', 'circuits', 'sessions', 'usage', 'files']);
  });
});

describe('visibleProbeRailTabs / probeRailCapacity', () => {
  const set: ProbeWorkingSet = {
    tabs: ['files', 'issues', 'usage', 'sessions', 'circuits'],
    mru: ['usage', 'circuits', 'files', 'sessions', 'issues'],
  };

  it('shows the most recently visited groups that fit, in display order', () => {
    expect(visibleProbeRailTabs(set, 'usage', 3)).toEqual(['files', 'usage', 'circuits']);
    expect(visibleProbeRailTabs(set, 'usage', Infinity)).toEqual(set.tabs);
  });

  it('always shows the active destination, even when it is not the most recent', () => {
    expect(visibleProbeRailTabs(set, 'issues', 2)).toEqual(['issues', 'usage']);
    expect(visibleProbeRailTabs(set, 'issues', 0)).toEqual(['issues']);
  });

  it('renders a group by its active or remembered subview', () => {
    const grouped: ProbeWorkingSet = { tabs: ['files', 'pulls'], mru: ['pulls', 'files'] };
    expect(visibleProbeRailTabs(grouped, 'review', 2)).toEqual(['review', 'pulls']);
  });

  it('derives capacity from the strip width, never below one', () => {
    expect(probeRailCapacity(124, 28, 4)).toBe(4);
    expect(probeRailCapacity(155, 28, 4)).toBe(4);
    expect(probeRailCapacity(156, 28, 4)).toBe(5);
    expect(probeRailCapacity(10, 28, 4)).toBe(1);
    expect(probeRailCapacity(0, 28, 4)).toBe(Infinity);
    expect(probeRailCapacity(Infinity, 28, 4)).toBe(Infinity);
    expect(probeRailCapacity(200, 0, 4)).toBe(Infinity);
    expect(probeRailCapacity(171.75, 22.75, 4)).toBe(6);
  });
});

describe('ProbeToolRail (ADR-0032)', () => {
  beforeEach(() => {
    // The resize hook persists the settled width on mount; a 240px write
    // from the narrow-width case would leak into the next test's mount and
    // silently collapse every tab to icons.
    window.localStorage.removeItem(PROBE_PANEL_STORAGE_KEY);
    useMeshStore.setState({ meshesById: new Map([[MESH.id, MESH]]), selectedMeshId: MESH.id });
    seedAgentNodes([NODE], NODE.id);
    useUIStore.setState({
      probeOpen: false,
      probeTab: 'files',
      probeWorkingSet: EMPTY_PROBE_WORKING_SET,
      activeDiffFile: null,
    });
    vi.mocked(invoke).mockImplementation(() => Promise.resolve({}));
  });

  it('renders only while the panel is open — closed still means GONE (ADR-0030 discipline)', () => {
    render(<ProbePanel />);
    expect(screen.queryByTestId('probe-tool-rail')).toBeNull();
  });

  it('shows tabs in insertion order with the active one selected', () => {
    openPanel('files');
    act(() => {
      useUIStore.getState().openProbeTab('issues');
    });

    // Display order is insertion order — NOT recency order.
    expect(railTabIds()).toEqual(['probe-rail-tab-files', 'probe-rail-tab-issues']);
    expect(screen.getByRole('tab', { name: 'GitHub' }).getAttribute('aria-selected')).toBe('true');
    expect(screen.getByRole('tab', { name: 'Files & changes' }).getAttribute('aria-selected')).toBe('false');
  });

  it('switches destination when a rail tab is clicked', () => {
    openPanel('files');
    act(() => {
      useUIStore.getState().openProbeTab('issues');
    });

    fireEvent.click(screen.getByRole('tab', { name: 'Files & changes' }));
    expect(useUIStore.getState().probeTab).toBe('files');
    expect(screen.getByTestId('probe-rail-tab-files').getAttribute('aria-selected')).toBe('true');
  });

  it('shows every visited destination when the strip has room for them', () => {
    openPanel('files');
    for (const tab of ['review', 'issues', 'pulls', 'usage', 'sessions', 'circuits'] as const) {
      act(() => {
        useUIStore.getState().openProbeTab(tab);
      });
    }

    expect(railTabIds()).toEqual([
      'probe-rail-tab-review',
      'probe-rail-tab-pulls',
      'probe-rail-tab-usage',
      'probe-rail-tab-sessions',
      'probe-rail-tab-circuits',
    ]);
  });

  describe('fitting the strip width', () => {
    let stripWidth = 0;
    let resize: (() => void) | null = null;

    beforeEach(() => {
      stripWidth = 0;
      resize = null;
      const original = HTMLElement.prototype.getBoundingClientRect;
      const rect = (width: number) => ({ width, height: 28, top: 0, left: 0, right: width, bottom: 28, x: 0, y: 0, toJSON: () => ({}) }) as DOMRect;
      vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
        if (this.getAttribute('aria-label') === 'Probe destinations') return rect(stripWidth);
        if (this.getAttribute('role') === 'tab') return rect(28);
        return original.call(this);
      });
      const computed = window.getComputedStyle.bind(window);
      vi.spyOn(window, 'getComputedStyle').mockImplementation((el, pseudo) => {
        const style = computed(el, pseudo);
        if (el.getAttribute('aria-label') !== 'Probe destinations') return style;
        Object.defineProperty(style, 'columnGap', { value: '4px' });
        return style;
      });
      vi.stubGlobal('ResizeObserver', class {
        constructor(private readonly cb: ResizeObserverCallback) {}
        observe(target: Element) {
          if (target.getAttribute('aria-label') !== 'Probe destinations') return;
          resize = () => this.cb([{ contentRect: { width: stripWidth } } as ResizeObserverEntry], this as unknown as ResizeObserver);
        }
        unobserve() {}
        disconnect() {}
      });
    });

    afterEach(() => {
      vi.restoreAllMocks();
      vi.unstubAllGlobals();
    });

    function visit(...tabs: ProbeTab[]) {
      for (const tab of tabs) act(() => useUIStore.getState().openProbeTab(tab));
    }

    it('hides the least recently visited destinations first and keeps the active one', () => {
      stripWidth = 92;
      openPanel('files');
      visit('issues', 'usage', 'sessions', 'circuits');

      expect(railTabIds()).toEqual(['probe-rail-tab-usage', 'probe-rail-tab-sessions', 'probe-rail-tab-circuits']);
      expect(useUIStore.getState().probeWorkingSet.tabs).toEqual(['files', 'issues', 'usage', 'sessions', 'circuits']);

      visit('files');
      expect(railTabIds()).toEqual(['probe-rail-tab-files', 'probe-rail-tab-sessions', 'probe-rail-tab-circuits']);
    });

    it('reveals hidden destinations when the strip widens and hides them again when it narrows', () => {
      stripWidth = 60;
      openPanel('files');
      visit('issues', 'usage', 'sessions');
      expect(railTabIds()).toEqual(['probe-rail-tab-usage', 'probe-rail-tab-sessions']);

      stripWidth = 200;
      act(() => resize?.());
      expect(railTabIds()).toEqual([
        'probe-rail-tab-files',
        'probe-rail-tab-issues',
        'probe-rail-tab-usage',
        'probe-rail-tab-sessions',
      ]);

      stripWidth = 10;
      act(() => resize?.());
      expect(railTabIds()).toEqual(['probe-rail-tab-sessions']);
    });

    it('walks only the visible tabs with the arrow keys', () => {
      stripWidth = 60;
      openPanel('files');
      visit('issues', 'usage', 'sessions');
      const tablist = screen.getByRole('tablist', { name: 'Probe destinations' });

      fireEvent.keyDown(tablist, { key: 'Home' });
      expect(useUIStore.getState().probeTab).toBe('usage');
      fireEvent.keyDown(tablist, { key: 'End' });
      expect(useUIStore.getState().probeTab).toBe('sessions');
    });
  });

  it('walks ALL working-set entries with ArrowRight and ArrowLeft (no ping-pong)', () => {
    openPanel('files');
    for (const tab of ['review', 'issues', 'usage'] as const) {
      act(() => {
        useUIStore.getState().openProbeTab(tab);
      });
    }
    // Display order [files, review, issues, usage]; move back to the front
    // entry to start the walk. Activation must not reorder the strip.
    act(() => {
      useUIStore.getState().openProbeTab('files');
    });
    const tablist = screen.getByRole('tablist', { name: 'Probe destinations' });
    const walk = (key: string) => {
      fireEvent.keyDown(tablist, { key });
      return useUIStore.getState().probeTab;
    };

    expect(walk('ArrowRight')).toBe('issues');
    expect(walk('ArrowRight')).toBe('usage');
    expect(walk('ArrowRight')).toBe('usage'); // clamped at the end

    expect(walk('ArrowLeft')).toBe('issues');
    expect(walk('ArrowLeft')).toBe('files');
    expect(walk('ArrowLeft')).toBe('files'); // clamped at the front
  });

  it('keeps a related subview in its group slot', () => {
    openPanel('files');
    act(() => {
      for (const tab of ['issues', 'usage', 'sessions'] as const) useUIStore.getState().openProbeTab(tab);
      useUIStore.getState().openProbeTab('review');
    });
    expect(railTabIds()).toEqual(['probe-rail-tab-review', 'probe-rail-tab-issues', 'probe-rail-tab-usage', 'probe-rail-tab-sessions']);
    expect(useUIStore.getState().probeWorkingSet.tabs).toEqual(['review', 'issues', 'usage', 'sessions']);
    act(() => useUIStore.getState().openProbeTab('circuits'));
    expect(useUIStore.getState().probeWorkingSet.tabs).toEqual(['review', 'issues', 'usage', 'sessions', 'circuits']);
  });

  it('keeps tab positions spatially stable across activations', () => {
    openPanel('files');
    act(() => {
      useUIStore.getState().openProbeTab('issues');
    });
    expect(railTabIds()).toEqual(['probe-rail-tab-files', 'probe-rail-tab-issues']);

    act(() => {
      useUIStore.getState().openProbeTab('files');
    });
    expect(railTabIds()).toEqual(['probe-rail-tab-files', 'probe-rail-tab-issues']);
  });

  it('records a visit when the panel opens via toggleProbe, so the rail is never empty', () => {
    // Review-found defect: a fresh session + toggleProbe() used to open the
    // dock on an empty working set, rendering an empty bar and leaving the
    // body's aria-labelledby pointing at a non-existent tab.
    useUIStore.setState({
      probeOpen: false,
      probeTab: 'files',
      probeWorkingSet: { tabs: ['files'], mru: ['files'] },
    });
    render(<ProbePanel />);

    act(() => {
      useUIStore.getState().toggleProbe();
    });
    expect(railTabIds()).toEqual(['probe-rail-tab-files']);
    // aria-labelledby resolves to a mounted element.
    expect(document.getElementById('probe-rail-tab-files')).not.toBeNull();
  });

  it('opens the grouped tool menu from the ⊞ affordance with every destination', () => {
    openPanel('files');

    fireEvent.click(screen.getByTestId('probe-rail-all-tools'));

    expect(screen.getByTestId('probe-rail-all-tools').getAttribute('aria-expanded')).toBe('true');
    expect(screen.getAllByRole('menuitemradio')).toHaveLength(16);
    expect(screen.getByTestId('probe-tool-menu-files').getAttribute('aria-checked')).toBe('true');
    expect(screen.getByText('Code')).toBeTruthy();
    expect(screen.getByText('App-wide')).toBeTruthy();
  });

  it('shares bare group headings and the Agent Changes help with the palette', () => {
    openPanel('files');

    fireEvent.click(screen.getByTestId('probe-rail-all-tools'));

    // ADR-0031 scope-note refinement (2026-09-22): the menu shares tiles and
    // labels with the palette — each group renders its bare heading plus its
    // tiles, and the Agent Changes tile carries the focus exception the
    // headings dropped.
    expect(screen.getByTestId('probe-tool-menu').textContent).toBe(
      'CodeProject FilesAgent ChangesAgent Run RecordMesh Overlaps'
      + 'ProjectProject SettingsRepository'
      + 'GitHubGitHub IssuesGitHub Pull Requests'
      + 'AutomateCircuitsPrompts'
      + 'RememberAgent HistoryNotes'
      + 'App-wideUsageNotificationsMachine LoadToken Use',
    );
    // PR #2686 — rows are a single line; the description is contextual help
    // (hover tooltip plus accessible description), not permanent copy.
    const review = screen.getByTestId('probe-tool-menu-review');
    expect(review.textContent).toBe('Agent Changes');
    expect(review.getAttribute('title')).toBe(
      'Agent Changes: Review what the focused agent changed',
    );
    expect(review.getAttribute('aria-description')).toBe(
      'Review what the focused agent changed',
    );
  });

  it('selecting a cold destination from the menu switches to it and appends it to the working set', () => {
    openPanel('files');

    fireEvent.click(screen.getByTestId('probe-rail-all-tools'));
    fireEvent.click(screen.getByTestId('probe-tool-menu-pulls'));

    expect(useUIStore.getState().probeTab).toBe('pulls');
    expect(useUIStore.getState().probeWorkingSet.tabs).toEqual(['files', 'pulls']);
    expect(useUIStore.getState().probeWorkingSet.mru).toEqual(['pulls', 'files']);
    expect(screen.queryByRole('menu', { name: 'All tools' })).toBeNull();
    // Focus returns to the trigger after menu selection.
    expect(document.activeElement).toBe(screen.getByTestId('probe-rail-all-tools'));
  });

  it('closes the menu on Escape and restores focus to the ⊞ trigger', () => {
    openPanel('files');

    fireEvent.click(screen.getByTestId('probe-rail-all-tools'));
    fireEvent.keyDown(screen.getByRole('menu', { name: 'All tools' }), { key: 'Escape' });

    expect(screen.queryByRole('menu', { name: 'All tools' })).toBeNull();
    expect(screen.getByTestId('probe-rail-all-tools').getAttribute('aria-expanded')).toBe('false');
    expect(document.activeElement).toBe(screen.getByTestId('probe-rail-all-tools'));
  });

  it('closes the menu when a mousedown lands outside it', () => {
    openPanel('files');

    fireEvent.click(screen.getByTestId('probe-rail-all-tools'));
    expect(screen.getByRole('menu', { name: 'All tools' })).toBeTruthy();

    fireEvent.mouseDown(screen.getByRole('button', { name: 'Close panel' }));
    expect(screen.queryByRole('menu', { name: 'All tools' })).toBeNull();
  });

  it('closes the menu when focus leaves the rail (Tab away)', () => {
    openPanel('files');

    fireEvent.click(screen.getByTestId('probe-rail-all-tools'));
    expect(screen.getByRole('menu', { name: 'All tools' })).toBeTruthy();

    // Focusout to an element outside the rail — the menu-button contract
    // forbids an orphaned floating menu.
    fireEvent.focusOut(screen.getByTestId('probe-rail-all-tools'), {
      relatedTarget: document.body,
    });
    expect(screen.queryByRole('menu', { name: 'All tools' })).toBeNull();
  });

  it('opens the menu from the trigger with ArrowDown (first tile) and ArrowUp (last tile)', () => {
    openPanel('files');
    const trigger = screen.getByTestId('probe-rail-all-tools');

    fireEvent.keyDown(trigger, { key: 'ArrowDown' });
    expect(screen.getByRole('menu', { name: 'All tools' })).toBeTruthy();
    expect(document.activeElement?.id).toBe('probe-rail-menu-files');

    fireEvent.keyDown(screen.getByRole('menu', { name: 'All tools' }), { key: 'Escape' });
    fireEvent.keyDown(trigger, { key: 'ArrowUp' });
    expect(screen.getByRole('menu', { name: 'All tools' })).toBeTruthy();
    expect(document.activeElement?.id).toBe('probe-rail-menu-tokens');
  });

  it('moves menu focus with Arrow keys without switching destination (manual activation)', () => {
    openPanel('files');

    fireEvent.click(screen.getByTestId('probe-rail-all-tools'));
    const menu = screen.getByRole('menu', { name: 'All tools' });
    // Wide widths keep the 2-column virtual grid: right moves one column,
    // down crosses group headings two tiles at a time.
    fireEvent.keyDown(menu, { key: 'ArrowRight' });
    // Code group grid: files (active, focused) → ArrowRight → review.
    expect(screen.getByTestId('probe-tool-menu-review').getAttribute('tabindex')).toBe('0');
    expect(useUIStore.getState().probeTab).toBe('files');

    fireEvent.keyDown(menu, { key: 'ArrowDown' });
    expect(screen.getByTestId('probe-tool-menu-overlaps').getAttribute('tabindex')).toBe('0');
    expect(useUIStore.getState().probeTab).toBe('files');

    fireEvent.keyDown(menu, { key: 'ArrowDown' });
    expect(screen.getByTestId('probe-tool-menu-worktrees').getAttribute('tabindex')).toBe('0');
  });

  it('walks the narrow menu as a 1D list — ArrowDown reaches the adjacent tile, horizontal arrows are inert', () => {
    // Review-found defect: the menu stacks to one column when narrow, but
    // the keyboard model kept the 2-column virtual grid — ArrowDown skipped
    // every other tile and ArrowRight/Left jumped across phantom columns.
    window.localStorage.setItem(PROBE_PANEL_STORAGE_KEY, '240');
    openPanel('files');

    fireEvent.click(screen.getByTestId('probe-rail-all-tools'));
    expect(document.activeElement?.id).toBe('probe-rail-menu-files');
    const menu = screen.getByRole('menu', { name: 'All tools' });

    // Under the old model this landed on the third tile (a full virtual row down).
    fireEvent.keyDown(menu, { key: 'ArrowDown' });
    expect(document.activeElement?.id).toBe('probe-rail-menu-review');

    fireEvent.keyDown(menu, { key: 'ArrowDown' });
    expect(document.activeElement?.id).toBe('probe-rail-menu-runRecord');
    fireEvent.keyDown(menu, { key: 'ArrowDown' });
    expect(document.activeElement?.id).toBe('probe-rail-menu-overlaps');

    // No second column exists — horizontal arrows do not move focus.
    fireEvent.keyDown(menu, { key: 'ArrowRight' });
    expect(document.activeElement?.id).toBe('probe-rail-menu-overlaps');
    fireEvent.keyDown(menu, { key: 'ArrowLeft' });
    expect(document.activeElement?.id).toBe('probe-rail-menu-overlaps');
    expect(useUIStore.getState().probeTab).toBe('files');

    // ArrowUp walks back and the column wraps at both ends.
    fireEvent.keyDown(menu, { key: 'ArrowUp' });
    expect(document.activeElement?.id).toBe('probe-rail-menu-runRecord');
    fireEvent.keyDown(menu, { key: 'ArrowUp' });
    expect(document.activeElement?.id).toBe('probe-rail-menu-review');
    fireEvent.keyDown(menu, { key: 'ArrowUp' });
    expect(document.activeElement?.id).toBe('probe-rail-menu-files');
    fireEvent.keyDown(menu, { key: 'ArrowUp' });
    expect(document.activeElement?.id).toBe('probe-rail-menu-tokens');
  });

  it('collapses tab labels to icons and stacks the menu in one column at the narrow-width breakpoint', () => {
    // The narrow prop derives from the persisted panel body width; seed the
    // same storage key the resize hook reads so the mount boots narrow.
    window.localStorage.setItem(PROBE_PANEL_STORAGE_KEY, '240');
    openPanel('files');
    act(() => {
      useUIStore.getState().openProbeTab('issues');
    });

    const tab = screen.getByRole('tab', { name: 'GitHub' });
    // Icon-only: the visible label is gone but the accessible name remains
    // via aria-label (probe-ui-checklist.md §4 — icon-only buttons name
    // their object).
    expect(tab.textContent).not.toContain('GitHub');
    expect(tab.getAttribute('aria-label')).toBe('GitHub');

    // The menu must drop to one column — a 2-column grid truncates tile
    // names to noise at the dock's 240px minimum (probe-ui-checklist.md §2).
    fireEvent.click(screen.getByTestId('probe-rail-all-tools'));
    const menu = screen.getByRole('menu', { name: 'All tools' });
    expect(menu.querySelector('.grid-cols-1')).not.toBeNull();
    expect(menu.querySelector('.grid-cols-2')).toBeNull();
  });

  it('names icon tabs by tooltip and keeps the two-column menu at the default width', () => {
    openPanel('files');
    act(() => {
      useUIStore.getState().openProbeTab('issues');
    });

    const tab = screen.getByRole('tab', { name: 'GitHub' });
    expect(tab.textContent).toBe('');
    expect(tab.getAttribute('aria-label')).toBe('GitHub');
    expect(tab.getAttribute('title')).toBe('GitHub');

    fireEvent.click(screen.getByTestId('probe-rail-all-tools'));
    const menu = screen.getByRole('menu', { name: 'All tools' });
    expect(menu.querySelector('.grid-cols-2')).not.toBeNull();
  });
});
