import { describe, it, expect, beforeEach, vi } from 'vitest';
import { useUIStore, type DiffContext } from '../../src/stores/uiStore';
import { enterMesh } from '../../src/lib/navigation';
import { useMeshStore } from '../../src/stores/meshStore';
import { useToastStore } from '../../src/stores/toastStore';

// A representative single-file diff context (issue #379). The overlay needs
// the path + root to fetch, the node/mesh to label and auto-close, and the
// source to pick the diff baseline.
const DIFF_CTX: DiffContext = {
  view: 'file',
  filePath: 'src/foo.ts',
  rootPath: '/repo/worktrees/agent-1',
  nodeId: 7,
  meshId: 1,
  source: 'base',
};

describe('useUIStore', () => {
  beforeEach(() => {
    useUIStore.setState({
      probeOpen: false,
      probeTab: 'files',
      activeDiffFile: null,
    });
  });

  describe('View Modes (wayfinder #982 / #983)', () => {
    beforeEach(() => {
      localStorage.removeItem('buildmesh.view-mode');
      useMeshStore.setState({ selectedMeshId: null });
      useUIStore.setState({ viewMode: 'all', lastNonSingleMode: 'all' });
    });

    it('switches the active mode with setViewMode', () => {
      useUIStore.getState().setViewMode('pinned');
      expect(useUIStore.getState().viewMode).toBe('pinned');
    });

    it('remembers the last non-single mode as modes change', () => {
      useUIStore.getState().setViewMode('mesh');
      expect(useUIStore.getState().lastNonSingleMode).toBe('mesh');
      useUIStore.getState().setViewMode('pinned');
      expect(useUIStore.getState().lastNonSingleMode).toBe('pinned');
    });

    it('entering Single preserves the mode it was entered from', () => {
      useUIStore.getState().setViewMode('mesh');
      useUIStore.getState().setViewMode('single');
      expect(useUIStore.getState().viewMode).toBe('single');
      expect(useUIStore.getState().lastNonSingleMode).toBe('mesh');
    });

    it('exitSingleMode returns to the mode Single was entered from (Escape path)', () => {
      useUIStore.getState().setViewMode('pinned');
      useUIStore.getState().setViewMode('single');
      useUIStore.getState().exitSingleMode();
      expect(useUIStore.getState().viewMode).toBe('pinned');
    });

    it('exitSingleMode is a no-op outside Single', () => {
      useUIStore.getState().setViewMode('mesh');
      useUIStore.getState().exitSingleMode();
      expect(useUIStore.getState().viewMode).toBe('mesh');
    });

    it('setViewMode is idempotent — no subscriber notification on a same-mode call', () => {
      useUIStore.setState({ viewMode: 'mesh' });
      let notifyCount = 0;
      const unsub = useUIStore.subscribe(() => { notifyCount += 1; });
      useUIStore.getState().setViewMode('mesh');
      unsub();
      expect(notifyCount).toBe(0);
      expect(useUIStore.getState().viewMode).toBe('mesh');
    });

    it('persists the mode to localStorage on change', () => {
      useUIStore.getState().setViewMode('pinned');
      expect(localStorage.getItem('buildmesh.view-mode')).toBe('pinned');
    });

    it('does not touch localStorage on a same-mode no-op', () => {
      useUIStore.setState({ viewMode: 'all' });
      localStorage.removeItem('buildmesh.view-mode');
      useUIStore.getState().setViewMode('all');
      expect(localStorage.getItem('buildmesh.view-mode')).toBeNull();
    });

    describe('setViewMode("all") invariant (issue #1002)', () => {
      // The All Nodes invariant — `viewMode === 'all' ⟹ selectedMeshId
      // === null` — is enforced at the transition so every caller
      // (switcher, Pinned empty state, omnibar, keyboard cycle) gets it
      // for free. The reverse is NOT true: a null selectedMeshId is
      // also valid in `pinned` and `single` modes.
      it('repairs an All Nodes selection on a same-mode request', () => {
        useMeshStore.setState({ selectedMeshId: 7 });
        useUIStore.setState({ viewMode: 'all' });
        useUIStore.getState().setViewMode('all');
        expect(useMeshStore.getState().selectedMeshId).toBeNull();
      });

      it('clears the mesh selection when switching to All Nodes', () => {
        enterMesh(7);
        expect(useUIStore.getState().viewMode).toBe('mesh');
        useUIStore.getState().setViewMode('all');
        expect(useMeshStore.getState().selectedMeshId).toBeNull();
        expect(useUIStore.getState().viewMode).toBe('all');
      });

      it('does not touch selectedMeshId for non-All transitions', () => {
        // The invariant is forward-only — a switch to Pinned/Mesh/Single
        // must leave selectedMeshId alone so the sidebar highlight and the
        // canvas stay coupled.
        enterMesh(7);
        useUIStore.setState({ viewMode: 'all' });
        useUIStore.getState().setViewMode('pinned');
        expect(useMeshStore.getState().selectedMeshId).toBe(7);
      });

      it('is enforced by the setter for every cross-Mesh mode it is entered from (#2072)', () => {
        // #2072 made All Nodes the only route out of Mesh scope, so the
        // invariant has to hold no matter which mode the user was in when
        // they switched — otherwise a caller that skips `setViewMode` would
        // leave All Nodes paired with a highlighted Mesh. Driven through the
        // setter, not through the sidebar, because the invariant lives here.
        for (const mode of ['mesh', 'pinned', 'single'] as const) {
          useMeshStore.setState({ selectedMeshId: 7 });
          useUIStore.getState().setViewMode(mode);
          expect(useMeshStore.getState().selectedMeshId).toBe(7);

          useUIStore.getState().setViewMode('all');
          expect(useUIStore.getState().viewMode).toBe('all');
          expect(useMeshStore.getState().selectedMeshId).toBeNull();
        }
      });

    });

    describe('boot derivation (ticket #983)', () => {
      // loadViewMode runs once at store-module creation, so these tests
      // re-import the store on a fresh module registry with localStorage
      // pre-seeded. The statically-imported store above is unaffected.
      it('migrates Filtered to All while preserving its active filters', async () => {
        localStorage.removeItem('buildmesh.scoped-search-migrated');
        localStorage.setItem('buildmesh.view-mode', 'filtered');
        localStorage.setItem('buildmesh.grid-controls', JSON.stringify({ searchQuery: 'runner', provider: 'claude', status: 'idle', sortBy: 'name', sortDirection: 'asc' }));
        vi.resetModules();
        const fresh = await import('../../src/stores/uiStore');
        expect(fresh.useUIStore.getState()).toMatchObject({ viewMode: 'all', gridSearchQuery: 'runner', gridProviderFilter: 'claude', gridStatusFilter: 'idle' });
        expect(localStorage.getItem('buildmesh.view-mode')).toBe('all');
      });

      it('clears formerly dormant filters once, preserving sort and subsequent searches', async () => {
        localStorage.removeItem('buildmesh.scoped-search-migrated');
        localStorage.setItem('buildmesh.view-mode', 'mesh');
        localStorage.setItem('buildmesh.grid-controls', JSON.stringify({ searchQuery: 'old', provider: 'claude', status: 'idle', sortBy: 'name', sortDirection: 'asc' }));
        vi.resetModules();
        const fresh = await import('../../src/stores/uiStore');
        expect(fresh.useUIStore.getState()).toMatchObject({ gridSearchQuery: '', gridProviderFilter: null, gridStatusFilter: null, gridSortBy: 'name' });
        vi.useFakeTimers();
        fresh.useUIStore.getState().setGridSearchQuery('new');
        vi.advanceTimersByTime(300);
        vi.useRealTimers();
        vi.resetModules();
        const reloaded = await import('../../src/stores/uiStore');
        expect(reloaded.useUIStore.getState().gridSearchQuery).toBe('new');
      });

      it('boots into a valid persisted mode', async () => {
        localStorage.setItem('buildmesh.view-mode', 'pinned');
        vi.resetModules();
        const fresh = await import('../../src/stores/uiStore');
        expect(fresh.useUIStore.getState().viewMode).toBe('pinned');
        expect(fresh.useUIStore.getState().lastNonSingleMode).toBe('pinned');
      });

      it('a boot straight into Single remembers no grid mode — return target is all', async () => {
        localStorage.setItem('buildmesh.view-mode', 'single');
        vi.resetModules();
        const fresh = await import('../../src/stores/uiStore');
        expect(fresh.useUIStore.getState().viewMode).toBe('single');
        expect(fresh.useUIStore.getState().lastNonSingleMode).toBe('all');
      });

      it('an invalid persisted value derives from the mesh selection (null → all)', async () => {
        localStorage.setItem('buildmesh.view-mode', 'bogus');
        vi.resetModules();
        const fresh = await import('../../src/stores/uiStore');
        expect(fresh.useUIStore.getState().viewMode).toBe('all');
      });

      it('an absent persisted value derives from the mesh selection (mesh selected → mesh)', async () => {
        localStorage.removeItem('buildmesh.view-mode');
        vi.resetModules();
        const freshMesh = await import('../../src/stores/meshStore');
        freshMesh.useMeshStore.setState({ selectedMeshId: 7 });
        const fresh = await import('../../src/stores/uiStore');
        expect(fresh.useUIStore.getState().viewMode).toBe('mesh');
      });
    });
  });

  describe('Grid Controls (wayfinder #988 / #995)', () => {
    const KEY = 'buildmesh.grid-controls';

    // What `loadGridControls` / `resetGridControls` fall back to: the grid as
    // it behaved before #988.
    const DEFAULTS = {
      gridSearchQuery: '',
      gridProviderFilter: null,
      gridStatusFilter: null,
      gridSortBy: 'custom',
      gridSortDirection: 'asc',
    } as const;

    const stored = () => JSON.parse(localStorage.getItem(KEY) ?? 'null');

    beforeEach(() => {
      localStorage.removeItem(KEY);
      useUIStore.setState({ ...DEFAULTS });
    });

    it('defaults to no filters and the manual (custom) ascending order', () => {
      const s = useUIStore.getState();
      expect(s.gridSearchQuery).toBe('');
      expect(s.gridProviderFilter).toBeNull();
      expect(s.gridStatusFilter).toBeNull();
      expect(s.gridSortBy).toBe('custom');
      expect(s.gridSortDirection).toBe('asc');
    });

    describe('setters', () => {
      it('sets the search query', () => {
        useUIStore.getState().setGridSearchQuery('auth');
        expect(useUIStore.getState().gridSearchQuery).toBe('auth');
      });

      it('sets and clears the provider filter', () => {
        useUIStore.getState().setGridProviderFilter('anthropic');
        expect(useUIStore.getState().gridProviderFilter).toBe('anthropic');
        useUIStore.getState().setGridProviderFilter(null);
        expect(useUIStore.getState().gridProviderFilter).toBeNull();
      });

      it('accepts a user-defined harness id as the provider filter', () => {
        // `AgentNode.provider` is an opaque harness/profile id (#535), not the
        // legacy closed `Provider` enum — a user-defined profile must filter.
        useUIStore.getState().setGridProviderFilter('my-custom-harness');
        expect(useUIStore.getState().gridProviderFilter).toBe('my-custom-harness');
      });

      it('sets and clears the status filter', () => {
        useUIStore.getState().setGridStatusFilter('awaiting_input');
        expect(useUIStore.getState().gridStatusFilter).toBe('awaiting_input');
        useUIStore.getState().setGridStatusFilter(null);
        expect(useUIStore.getState().gridStatusFilter).toBeNull();
      });

      it('sets the sort field and direction independently', () => {
        useUIStore.getState().setGridSortBy('name');
        useUIStore.getState().setGridSortDirection('desc');
        expect(useUIStore.getState().gridSortBy).toBe('name');
        expect(useUIStore.getState().gridSortDirection).toBe('desc');
      });

      it('persists and restores the last-active sort field', async () => {
        useUIStore.getState().setGridSortBy('last-active');
        expect(stored().sortBy).toBe('last-active');
        vi.resetModules();
        const fresh = await import('../../src/stores/uiStore');
        expect(fresh.useUIStore.getState().gridSortBy).toBe('last-active');
      });

      it('leaves the other controls untouched when one changes', () => {
        useUIStore.getState().setGridSearchQuery('auth');
        useUIStore.getState().setGridStatusFilter('running');
        useUIStore.getState().setGridSortBy('created');
        expect(useUIStore.getState().gridSearchQuery).toBe('auth');
        expect(useUIStore.getState().gridStatusFilter).toBe('running');
        expect(useUIStore.getState().gridProviderFilter).toBeNull();
        expect(useUIStore.getState().gridSortDirection).toBe('asc');
      });

      it('every setter is idempotent — no subscriber notification on a same-value call', () => {
        // Mirrors `setViewMode`: the search box fires a setter per keystroke,
        // and a no-op must not re-render the whole grid.
        useUIStore.setState({
          gridSearchQuery: 'auth',
          gridProviderFilter: 'anthropic',
          gridStatusFilter: 'running',
          gridSortBy: 'name',
          gridSortDirection: 'desc',
        });
        let notifyCount = 0;
        const unsub = useUIStore.subscribe(() => { notifyCount += 1; });
        useUIStore.getState().setGridSearchQuery('auth');
        useUIStore.getState().setGridProviderFilter('anthropic');
        useUIStore.getState().setGridStatusFilter('running');
        useUIStore.getState().setGridSortBy('name');
        useUIStore.getState().setGridSortDirection('desc');
        unsub();
        expect(notifyCount).toBe(0);
      });
    });

    describe('resetGridControls', () => {
      it('clears every filter and restores the default order', () => {
        useUIStore.setState({
          gridSearchQuery: 'auth',
          gridProviderFilter: 'anthropic',
          gridStatusFilter: 'error',
          gridSortBy: 'status',
          gridSortDirection: 'desc',
        });
        useUIStore.getState().resetGridControls();
        expect(useUIStore.getState().gridSearchQuery).toBe('');
        expect(useUIStore.getState().gridProviderFilter).toBeNull();
        expect(useUIStore.getState().gridStatusFilter).toBeNull();
        expect(useUIStore.getState().gridSortBy).toBe('custom');
        expect(useUIStore.getState().gridSortDirection).toBe('asc');
      });

      it('persists the cleared set so the reset survives a restart', () => {
        useUIStore.getState().setGridSearchQuery('auth');
        useUIStore.getState().resetGridControls();
        expect(stored()).toEqual({
          searchQuery: '',
          provider: null,
          status: null,
          sortBy: 'custom',
          sortDirection: 'asc',
        });
      });
    });

    describe('persistence (buildmesh.grid-controls)', () => {
      it('writes the whole control set under a single key', () => {
        useUIStore.getState().setGridSearchQuery('auth');
        useUIStore.getState().setGridProviderFilter('minimax');
        useUIStore.getState().setGridStatusFilter('running');
        useUIStore.getState().setGridSortBy('name');
        useUIStore.getState().setGridSortDirection('desc');
        expect(stored()).toEqual({
          searchQuery: 'auth',
          provider: 'minimax',
          status: 'running',
          sortBy: 'name',
          sortDirection: 'desc',
        });
      });

      it('a pending search write does not undo a filter chosen right after typing', () => {
        vi.useFakeTimers();
        try {
          useUIStore.getState().setGridSearchQuery('auth');
          useUIStore.getState().setGridProviderFilter('minimax');
          vi.advanceTimersByTime(300);
          expect(stored()).toMatchObject({ searchQuery: 'auth', provider: 'minimax' });
        } finally {
          vi.useRealTimers();
        }
      });

      it('an immediate write cancels the pending search write', () => {
        vi.useFakeTimers();
        try {
          useUIStore.getState().setGridSearchQuery('auth');
          useUIStore.getState().setGridStatusFilter('running');
          localStorage.setItem(KEY, 'written-elsewhere');
          vi.advanceTimersByTime(300);
          expect(localStorage.getItem(KEY)).toBe('written-elsewhere');
        } finally {
          vi.useRealTimers();
        }
      });

      it('does not touch localStorage on a same-value no-op', () => {
        useUIStore.setState({ gridSortBy: 'name' });
        localStorage.removeItem(KEY);
        useUIStore.getState().setGridSortBy('name');
        expect(localStorage.getItem(KEY)).toBeNull();
      });

      it('a storage failure does not block the control change', () => {
        const spy = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
          throw new Error('QuotaExceededError');
        });
        try {
          expect(() => useUIStore.getState().setGridSortBy('status')).not.toThrow();
          expect(spy).toHaveBeenCalled();
          expect(useUIStore.getState().gridSortBy).toBe('status');
        } finally {
          spy.mockRestore();
        }
      });
    });

    describe('boot (loadGridControls)', () => {
      // Like the View Mode boot tests above: the loader runs once at
      // store-module creation, so each case re-imports the store on a fresh
      // module registry with localStorage pre-seeded.
      const boot = async () => {
        vi.resetModules();
        const fresh = await import('../../src/stores/uiStore');
        return fresh.useUIStore.getState();
      };

      it('restores a persisted control set', async () => {
        localStorage.setItem(KEY, JSON.stringify({
          searchQuery: 'auth',
          provider: 'anthropic',
          status: 'awaiting_input',
          sortBy: 'created',
          sortDirection: 'desc',
        }));
        const s = await boot();
        expect(s.gridSearchQuery).toBe('auth');
        expect(s.gridProviderFilter).toBe('anthropic');
        expect(s.gridStatusFilter).toBe('awaiting_input');
        expect(s.gridSortBy).toBe('created');
        expect(s.gridSortDirection).toBe('desc');
      });

      it('falls back to the defaults when nothing is stored', async () => {
        localStorage.removeItem(KEY);
        const s = await boot();
        expect(s.gridSearchQuery).toBe('');
        expect(s.gridProviderFilter).toBeNull();
        expect(s.gridStatusFilter).toBeNull();
        expect(s.gridSortBy).toBe('custom');
        expect(s.gridSortDirection).toBe('asc');
      });

      it('falls back to the defaults when localStorage is unreadable', async () => {
        const spy = vi.spyOn(Storage.prototype, 'getItem').mockImplementation(() => {
          throw new Error('SecurityError');
        });
        try {
          const s = await boot();
          expect(spy).toHaveBeenCalled();
          expect(s.gridSearchQuery).toBe('');
          expect(s.gridSortBy).toBe('custom');
        } finally {
          spy.mockRestore();
        }
      });

      it('falls back to the defaults on malformed JSON', async () => {
        localStorage.setItem(KEY, '{not json');
        const s = await boot();
        expect(s.gridSortBy).toBe('custom');
        expect(s.gridSearchQuery).toBe('');
      });

      it('falls back to the defaults when the payload is not an object', async () => {
        localStorage.setItem(KEY, '"custom"');
        const s = await boot();
        expect(s.gridSortBy).toBe('custom');
        expect(s.gridStatusFilter).toBeNull();
      });

      it('drops an unknown status, sort field and direction', async () => {
        localStorage.setItem(KEY, JSON.stringify({
          searchQuery: 'auth',
          provider: 'anthropic',
          status: 'on_fire',
          sortBy: 'vibes',
          sortDirection: 'sideways',
        }));
        const s = await boot();
        // Per-field validation: the valid controls survive alongside the
        // rejected ones, so one drifted option can't wipe the user's filters.
        expect(s.gridSearchQuery).toBe('auth');
        expect(s.gridProviderFilter).toBe('anthropic');
        expect(s.gridStatusFilter).toBeNull();
        expect(s.gridSortBy).toBe('custom');
        expect(s.gridSortDirection).toBe('asc');
      });

      it('drops non-string search/provider values', async () => {
        localStorage.setItem(KEY, JSON.stringify({
          searchQuery: 42,
          provider: { id: 'anthropic' },
          sortBy: 'name',
        }));
        const s = await boot();
        expect(s.gridSearchQuery).toBe('');
        expect(s.gridProviderFilter).toBeNull();
        expect(s.gridSortBy).toBe('name');
      });

      it('round-trips a control set through storage', async () => {
        useUIStore.getState().setGridSearchQuery('deploy');
        useUIStore.getState().setGridStatusFilter('suspended');
        useUIStore.getState().setGridSortBy('status');
        useUIStore.getState().setGridSortDirection('desc');
        const s = await boot();
        expect(s.gridSearchQuery).toBe('deploy');
        expect(s.gridStatusFilter).toBe('suspended');
        expect(s.gridSortBy).toBe('status');
        expect(s.gridSortDirection).toBe('desc');
      });
    });
  });

  describe('Probe Panel (issue #373)', () => {
    beforeEach(() => {
      useUIStore.setState({
        probeOpen: false,
        probeTab: 'files',
        activeDiffFile: null,
        pendingProjectSettingsView: null,
      });
    });

    describe('toggleProbe', () => {
      it('opens the panel when closed', () => {
        useUIStore.getState().toggleProbe();
        expect(useUIStore.getState().probeOpen).toBe(true);
      });

      it('closes the panel when open', () => {
        useUIStore.getState().toggleProbe();
        useUIStore.getState().toggleProbe();
        expect(useUIStore.getState().probeOpen).toBe(false);
      });
    });

    describe('setProbeTab', () => {
      it('changes the active tab', () => {
        useUIStore.getState().setProbeTab('review');
        expect(useUIStore.getState().probeTab).toBe('review');
      });

      it('leaves activeDiffFile untouched when switching tabs (#379)', () => {
        // The Center Workspace Diff Overlay floats over the terminal grid and
        // is independent of the active tab, so switching tabs must NOT close
        // it — the user keeps the Probe on any tab while reviewing.
        useUIStore.getState().openDiff(DIFF_CTX);
        useUIStore.getState().setProbeTab('worktrees');
        expect(useUIStore.getState().activeDiffFile).toEqual(DIFF_CTX);
        useUIStore.getState().setProbeTab('properties');
        expect(useUIStore.getState().activeDiffFile).toEqual(DIFF_CTX);
      });
    });

    describe('openDiff (#379)', () => {
      it('sets the context and opens the panel without changing the tab', () => {
        useUIStore.setState({ probeOpen: false, probeTab: 'files' });
        useUIStore.getState().openDiff(DIFF_CTX);
        expect(useUIStore.getState().activeDiffFile).toEqual(DIFF_CTX);
        // The overlay is consumed in the center, so the Probe stays where it
        // was — the user can keep clicking files in the same tab.
        expect(useUIStore.getState().probeTab).toBe('files');
        expect(useUIStore.getState().probeOpen).toBe(true);
      });

      it('overwrites a previously-open diff', () => {
        useUIStore.getState().openDiff(DIFF_CTX);
        const next: DiffContext = { ...DIFF_CTX, filePath: 'src/new.ts' };
        useUIStore.getState().openDiff(next);
        expect(useUIStore.getState().activeDiffFile).toEqual(next);
      });
    });

    describe('closeDiff', () => {
      it('clears the active diff context', () => {
        useUIStore.getState().openDiff(DIFF_CTX);
        useUIStore.getState().closeDiff();
        expect(useUIStore.getState().activeDiffFile).toBeNull();
      });

      it('is a no-op when no diff is open', () => {
        expect(useUIStore.getState().activeDiffFile).toBeNull();
        useUIStore.getState().closeDiff();
        expect(useUIStore.getState().activeDiffFile).toBeNull();
      });
    });

    describe('openProbeTab (#376)', () => {
      // One-call helper so the sidebar "File Explorer" menu and the agent
      // node git-summary chip can both open the probe on a specific tab
      // without each one re-implementing "set tab + open if closed". The
      // "click active tab to collapse" UX is left to ProbePanel's own click
      // handler, so this stays a pure "make the tab visible" action.
      it('opens the panel on the requested tab when it is closed', () => {
        useUIStore.setState({ probeOpen: false, probeTab: 'files' });
        useUIStore.getState().openProbeTab('review');
        expect(useUIStore.getState().probeOpen).toBe(true);
        expect(useUIStore.getState().probeTab).toBe('review');
      });

      it('switches to a different tab while keeping the panel open', () => {
        useUIStore.setState({ probeOpen: true, probeTab: 'files' });
        useUIStore.getState().openProbeTab('review');
        expect(useUIStore.getState().probeOpen).toBe(true);
        expect(useUIStore.getState().probeTab).toBe('review');
      });

      it('is idempotent on the active tab (no toggle-off)', () => {
        // `openProbeTab` is "make this tab visible" — closing stays a
        // separate concern (the activity-bar's click handler does that),
        // so the second call must not collapse the panel.
        useUIStore.setState({ probeOpen: true, probeTab: 'review' });
        useUIStore.getState().openProbeTab('review');
        expect(useUIStore.getState().probeOpen).toBe(true);
        expect(useUIStore.getState().probeTab).toBe('review');
      });

      it('opens on the requested tab from a different starting tab', () => {
        useUIStore.setState({ probeOpen: false, probeTab: 'properties' });
        useUIStore.getState().openProbeTab('files');
        expect(useUIStore.getState().probeOpen).toBe(true);
        expect(useUIStore.getState().probeTab).toBe('files');
      });

      // Issue #378 — the GitHub Issues and Session History probe tabs share
      // the same openProbeTab action as the rest. Pin both values here so a
      // future union-narrowing refactor can't silently drop the GitHub
      // Issues / Session History entry points.
      it('opens the 🐙 Git Issues tab (#378)', () => {
        useUIStore.setState({ probeOpen: false, probeTab: 'files' });
        useUIStore.getState().openProbeTab('issues');
        expect(useUIStore.getState().probeOpen).toBe(true);
        expect(useUIStore.getState().probeTab).toBe('issues');
      });

      it('opens the 🕒 Session History tab (#378)', () => {
        useUIStore.setState({ probeOpen: false, probeTab: 'files' });
        useUIStore.getState().openProbeTab('sessions');
        expect(useUIStore.getState().probeOpen).toBe(true);
        expect(useUIStore.getState().probeTab).toBe('sessions');
      });
    });

    describe('openProjectSettings', () => {
      it('records the requested section, then opens Project Settings', () => {
        useUIStore.getState().openProjectSettings('commands');
        expect(useUIStore.getState()).toMatchObject({
          probeOpen: true,
          probeTab: 'properties',
          pendingProjectSettingsView: 'commands',
        });
      });

      it('replaces a pending section and re-opening is not a toggle-off', () => {
        useUIStore.getState().openProjectSettings('commands');
        useUIStore.getState().openProjectSettings('worktrees');
        expect(useUIStore.getState()).toMatchObject({
          probeOpen: true,
          probeTab: 'properties',
          pendingProjectSettingsView: 'worktrees',
        });
      });

      it('consumeProjectSettingsView clears the request once and is a no-op when empty', () => {
        useUIStore.getState().openProjectSettings('commands');
        useUIStore.getState().consumeProjectSettingsView();
        expect(useUIStore.getState().pendingProjectSettingsView).toBeNull();
        useUIStore.getState().consumeProjectSettingsView();
        expect(useUIStore.getState().pendingProjectSettingsView).toBeNull();
      });
    });
  });

  // #2076 — "scope changes announce themselves". Two channels live here:
  // the open request the Mesh Grid segment sends to the title bar's scope
  // picker, and `focusScopedSearch`, the one shared implementation of
  // the "jump to the search box" gesture the ⌘/Ctrl+F shortcut now owns.
  describe('scope-change notices (#2076)', () => {
    beforeEach(() => {
      localStorage.removeItem('buildmesh.view-mode');
      useMeshStore.setState({ selectedMeshId: null });
      useUIStore.setState({
        viewMode: 'all',
        lastNonSingleMode: 'all',
        focusGridSearchRequest: 0,
        openScopePickerRequest: 0,
      });
      useToastStore.setState({ toasts: [] });
    });

    it('requestOpenScopePicker notifies on every press — no idempotency guard', () => {
      // Same discipline as `requestFocusGridSearch`: the consumer effect
      // observes only this counter, so a same-value call would swallow the
      // second Mesh Grid press. Two presses must be two bumps.
      expect(useUIStore.getState().openScopePickerRequest).toBe(0);
      useUIStore.getState().requestOpenScopePicker();
      useUIStore.getState().requestOpenScopePicker();
      expect(useUIStore.getState().openScopePickerRequest).toBe(2);
    });

    it('keeps Mesh scope when search is requested', () => {
      useMeshStore.setState({ selectedMeshId: 4 });
      useUIStore.setState({ viewMode: 'mesh', lastNonSingleMode: 'mesh' });
      useUIStore.getState().focusScopedSearch();
      expect(useUIStore.getState().viewMode).toBe('mesh');
      expect(useMeshStore.getState().selectedMeshId).toBe(4);
      expect(useToastStore.getState().toasts).toEqual([]);
    });

    it('returns from Single to its previous scope for search', () => {
      useMeshStore.setState({ selectedMeshId: 4 });
      useUIStore.setState({ viewMode: 'single', lastNonSingleMode: 'mesh', gridSearchQuery: 'abc' });
      useUIStore.getState().focusScopedSearch();
      expect(useUIStore.getState().viewMode).toBe('mesh');
      expect(useUIStore.getState().gridSearchQuery).toBe('abc');
    });

    it('announces nothing when the search starts from a cross-Mesh view', () => {
      useMeshStore.setState({ selectedMeshId: 4 });
      useUIStore.setState({ viewMode: 'all', lastNonSingleMode: 'all' });

      useUIStore.getState().focusScopedSearch();

      expect(useToastStore.getState().toasts).toEqual([]);
    });

    it('announces nothing from Mesh Grid with no Mesh selected — there was no Mesh to leave', () => {
      useUIStore.setState({ viewMode: 'mesh', lastNonSingleMode: 'mesh' });

      useUIStore.getState().focusScopedSearch();

      expect(useToastStore.getState().toasts).toEqual([]);
    });

    it('never suppresses the live path: the mode flips and the focus request arms on every press', () => {
      useMeshStore.setState({ selectedMeshId: 4 });
      useUIStore.setState({ viewMode: 'mesh', lastNonSingleMode: 'mesh' });

      useUIStore.getState().focusScopedSearch();
      useUIStore.getState().focusScopedSearch();

      expect(useUIStore.getState().viewMode).toBe('mesh');
      expect(useUIStore.getState().focusGridSearchRequest).toBe(2);
    });
  });

  describe('enterMesh', () => {
    beforeEach(() => {
      localStorage.removeItem('buildmesh.view-mode');
      useMeshStore.setState({ selectedMeshId: null });
      useUIStore.setState({ viewMode: 'all', lastNonSingleMode: 'all', openScopePickerRequest: 0 });
    });

    it('selects a different Mesh and returns the canvas to its Mesh Grid', () => {
      useMeshStore.setState({ selectedMeshId: 1 });
      useUIStore.setState({ viewMode: 'pinned', lastNonSingleMode: 'pinned' });

      enterMesh(7);

      expect(useMeshStore.getState().selectedMeshId).toBe(7);
      expect(useUIStore.getState().viewMode).toBe('mesh');
    });

    it.each(['pinned', 'single'] as const)(
      'returns the canvas to that Mesh Grid when the already-selected Mesh is chosen from %s',
      (mode) => {
        useMeshStore.setState({ selectedMeshId: 7 });
        useUIStore.setState({ viewMode: mode, lastNonSingleMode: mode === 'single' ? 'mesh' : mode });

        enterMesh(7);

        expect(useUIStore.getState().viewMode).toBe('mesh');
        expect(useMeshStore.getState().selectedMeshId).toBe(7);
      },
    );

    it('is a no-op when the already-selected Mesh is chosen while its grid is showing', () => {
      useMeshStore.setState({ selectedMeshId: 7 });
      useUIStore.setState({ viewMode: 'mesh', lastNonSingleMode: 'mesh' });

      enterMesh(7);

      expect(useUIStore.getState().viewMode).toBe('mesh');
      expect(useMeshStore.getState().selectedMeshId).toBe(7);
    });

    // All Nodes is the only way OUT of Mesh scope, and it nulls the selection
    // inside `setViewMode` (issue #1002). Entering Mesh scope from there is a
    // real selection change, so there is nothing sticky to restore.
    it('enters Mesh Grid from All Nodes by selecting the Mesh the caller named', () => {
      enterMesh(7);

      expect(useMeshStore.getState().selectedMeshId).toBe(7);
      expect(useUIStore.getState().viewMode).toBe('mesh');
    });

    // The operation takes a Mesh id, never a mesh-or-fallback, and it never
    // asks for one: choosing what to do with "no Mesh selected" belongs to
    // the entrypoint (the omnibar's `view-mesh` asks), not to the shared
    // transition — otherwise one entrypoint's guess becomes everyone's (#2071).
    it('never requests the scope picker and never nulls a selection it was given', () => {
      useMeshStore.setState({ selectedMeshId: 7 });
      useUIStore.setState({ viewMode: 'pinned', lastNonSingleMode: 'pinned' });

      enterMesh(7);

      expect(useUIStore.getState().openScopePickerRequest).toBe(0);
      expect(useMeshStore.getState().selectedMeshId).toBe(7);
    });
  });

  describe('Omnibar (map #1371 Decision #2 / issue #1409)', () => {
    beforeEach(() => {
      useUIStore.setState({ omnibarOpen: false, omnibarMode: 'files' });
    });

    describe('openOmnibar', () => {
      it('opens the palette in files mode by default (⌘/Ctrl+K)', () => {
        useUIStore.getState().openOmnibar();
        expect(useUIStore.getState().omnibarOpen).toBe(true);
        expect(useUIStore.getState().omnibarMode).toBe('files');
      });

      it('opens the palette in the requested mode (⌘/Ctrl+P → commands)', () => {
        useUIStore.getState().openOmnibar('commands');
        expect(useUIStore.getState().omnibarOpen).toBe(true);
        expect(useUIStore.getState().omnibarMode).toBe('commands');
      });

      it('re-seeds the mode when the palette is already open (no stacking)', () => {
        useUIStore.getState().openOmnibar('files');
        useUIStore.getState().openOmnibar('commands');
        expect(useUIStore.getState().omnibarOpen).toBe(true);
        expect(useUIStore.getState().omnibarMode).toBe('commands');
      });
    });

    describe('closeOmnibar', () => {
      it('closes the palette', () => {
        useUIStore.getState().openOmnibar();
        useUIStore.getState().closeOmnibar();
        expect(useUIStore.getState().omnibarOpen).toBe(false);
      });

      it('is a no-op when the palette is already closed', () => {
        useUIStore.getState().closeOmnibar();
        expect(useUIStore.getState().omnibarOpen).toBe(false);
      });
    });

    describe('toggleOmnibar', () => {
      it('opens the palette when closed', () => {
        useUIStore.getState().toggleOmnibar();
        expect(useUIStore.getState().omnibarOpen).toBe(true);
        expect(useUIStore.getState().omnibarMode).toBe('files');
      });

      it('closes the palette when already open in the same mode (activation chord toggles)', () => {
        useUIStore.getState().openOmnibar('files');
        useUIStore.getState().toggleOmnibar('files');
        expect(useUIStore.getState().omnibarOpen).toBe(false);
      });

      it('switches mode instead of closing when open in a different mode', () => {
        useUIStore.getState().openOmnibar('files');
        useUIStore.getState().toggleOmnibar('commands');
        expect(useUIStore.getState().omnibarOpen).toBe(true);
        expect(useUIStore.getState().omnibarMode).toBe('commands');
      });

      it('leaves the mode untouched when toggling closed', () => {
        useUIStore.getState().openOmnibar('commands');
        useUIStore.getState().toggleOmnibar('commands');
        expect(useUIStore.getState().omnibarOpen).toBe(false);
        expect(useUIStore.getState().omnibarMode).toBe('commands');
      });
    });
  });
});
