import { create } from 'zustand';
import { useMeshStore } from './meshStore';
import { STATUS_CONFIG } from '../lib/status';
import { bumpRendererActivity } from '../lib/diagnostics/rendererHealthCounters';
import type { SessionStatus } from '../types/generated/SessionStatus';
import type { ProbeTab } from '../lib/probeContext';
import { rememberProbeSubview, restoredProbeSubview } from '../lib/probeGroups';
import { pushProbeWorkingSet, EMPTY_PROBE_WORKING_SET, type ProbeWorkingSet } from '../lib/probeWorkingSet';
import type { HelpSupportFocus } from '../lib/helpSupport';
import { readNavigationSnapshot } from '../lib/navigationSnapshot';

export type AppSettingsTab = 'general' | 'providers' | 'harnesses' | 'autopilot' | 'prompts' | 'remote';

export type ProjectSettingsView = 'general' | 'agents' | 'commands' | 'worktrees';

export type ViewMode = 'single' | 'mesh' | 'chat' | 'pinned' | 'all';

export type ShellMode = 'workspace' | 'relay';

export type OmnibarMode = 'files' | 'commands';

export type GridViewMode = Exclude<ViewMode, 'single' | 'chat'>;

const VIEW_MODE_STORAGE_KEY = 'buildmesh.view-mode';
const VIEW_MODES: readonly ViewMode[] = ['single', 'mesh', 'chat', 'pinned', 'all'];

function loadViewMode(selectedMeshId: number | null): ViewMode {
  try {
    const stored = localStorage.getItem(VIEW_MODE_STORAGE_KEY);
    if (stored === 'filtered') return 'all';
    if (stored !== null && (VIEW_MODES as readonly string[]).includes(stored)) {
      return stored as ViewMode;
    }
  } catch {
  }
  return selectedMeshId === null ? 'all' : 'mesh';
}

function persistViewMode(mode: ViewMode): void {
  try {
    localStorage.setItem(VIEW_MODE_STORAGE_KEY, mode);
  } catch {
  }
}

export type GridSortBy = 'custom' | 'name' | 'status' | 'created' | 'last-active';

export type GridSortDirection = 'asc' | 'desc';

export interface GridControls {
  gridSearchQuery: string;
  gridProviderFilter: string | null;
  gridStatusFilter: SessionStatus | null;
  gridSortBy: GridSortBy;
  gridSortDirection: GridSortDirection;
}

const GRID_CONTROLS_STORAGE_KEY = 'buildmesh.grid-controls';

const DEFAULT_GRID_CONTROLS: GridControls = {
  gridSearchQuery: '',
  gridProviderFilter: null,
  gridStatusFilter: null,
  gridSortBy: 'custom',
  gridSortDirection: 'asc',
};

const GRID_SORT_BY: readonly GridSortBy[] = ['custom', 'name', 'status', 'created', 'last-active'];
const GRID_SORT_DIRECTIONS: readonly GridSortDirection[] = ['asc', 'desc'];

const STATUS_VOCABULARY: Record<SessionStatus, unknown> = STATUS_CONFIG;

function isSessionStatus(value: unknown): value is SessionStatus {
  return typeof value === 'string'
    && Object.prototype.hasOwnProperty.call(STATUS_VOCABULARY, value);
}

interface PersistedGridControls {
  searchQuery: string;
  provider: string | null;
  status: SessionStatus | null;
  sortBy: GridSortBy;
  sortDirection: GridSortDirection;
}

function loadGridControls(): GridControls {
  let raw: string | null = null;
  try {
    raw = localStorage.getItem(GRID_CONTROLS_STORAGE_KEY);
  } catch {
    return { ...DEFAULT_GRID_CONTROLS };
  }
  if (raw === null) return { ...DEFAULT_GRID_CONTROLS };

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return { ...DEFAULT_GRID_CONTROLS };
  }
  if (typeof parsed !== 'object' || parsed === null) return { ...DEFAULT_GRID_CONTROLS };

  const stored = parsed as Partial<PersistedGridControls>;
  return {
    gridSearchQuery:
      typeof stored.searchQuery === 'string'
        ? stored.searchQuery
        : DEFAULT_GRID_CONTROLS.gridSearchQuery,
    gridProviderFilter:
      typeof stored.provider === 'string'
        ? stored.provider
        : DEFAULT_GRID_CONTROLS.gridProviderFilter,
    gridStatusFilter:
      isSessionStatus(stored.status)
        ? stored.status
        : DEFAULT_GRID_CONTROLS.gridStatusFilter,
    gridSortBy:
      (GRID_SORT_BY as readonly unknown[]).includes(stored.sortBy)
        ? stored.sortBy as GridSortBy
        : DEFAULT_GRID_CONTROLS.gridSortBy,
    gridSortDirection:
      (GRID_SORT_DIRECTIONS as readonly unknown[]).includes(stored.sortDirection)
        ? stored.sortDirection as GridSortDirection
        : DEFAULT_GRID_CONTROLS.gridSortDirection,
  };
}

function persistGridControls(controls: GridControls): void {
  cancelPendingSearchPersist();
  const payload: PersistedGridControls = {
    searchQuery: controls.gridSearchQuery,
    provider: controls.gridProviderFilter,
    status: controls.gridStatusFilter,
    sortBy: controls.gridSortBy,
    sortDirection: controls.gridSortDirection,
  };
  try {
    localStorage.setItem(GRID_CONTROLS_STORAGE_KEY, JSON.stringify(payload));
  } catch {
  }
}

const GRID_SEARCH_PERSIST_DEBOUNCE_MS = 300;
let pendingSearchPersistTimer: ReturnType<typeof setTimeout> | null = null;
function cancelPendingSearchPersist(): void {
  if (pendingSearchPersistTimer !== null) {
    clearTimeout(pendingSearchPersistTimer);
    pendingSearchPersistTimer = null;
  }
}
function scheduleDebouncedSearchPersist(current: () => GridControls): void {
  cancelPendingSearchPersist();
  pendingSearchPersistTimer = setTimeout(() => {
    pendingSearchPersistTimer = null;
    persistGridControls(current());
  }, GRID_SEARCH_PERSIST_DEBOUNCE_MS);
}
export type DiffSource = 'head' | 'base' | 'pr';

interface DiffLens {
  nodeId: number | null;
  meshId: number;
}

export interface FileDiffContext extends DiffLens {
  view: 'file';
  source: 'head' | 'base';
  rootPath: string;
  filePath: string;
}

export interface PrFileDiffContext extends DiffLens {
  view: 'pr-file';
  source: 'pr';
  prNumber?: number;
  filePath: string;
}

export interface PrFileListContext extends DiffLens {
  view: 'pr-list';
  source: 'pr';
  prNumber?: number;
}

export type PrDiffContext = PrFileDiffContext | PrFileListContext;

export type DiffContext = FileDiffContext | PrDiffContext;

interface UIState extends GridControls {
  probeOpen: boolean;
  probeTab: ProbeTab;
  probeWorkingSet: ProbeWorkingSet;
  activeDiffFile: DiffContext | null;
  toggleProbe: () => void;
  setProbeTab: (tab: ProbeTab) => void;
  openProbeTab: (tab: ProbeTab) => void;
  openDiff: (ctx: DiffContext) => void;
  closeDiff: () => void;

  activeCircuitEditorId: number | null;
  openCircuitEditor: (circuitId: number) => void;
  closeCircuitEditor: () => void;

  pendingCircuitRunFocus: number | null;
  focusCircuitRun: (runId: number) => void;
  consumeCircuitRunFocus: () => void;

  pendingProjectSettingsView: ProjectSettingsView | null;
  openProjectSettings: (view: ProjectSettingsView) => void;
  consumeProjectSettingsView: () => void;

  omnibarOpen: boolean;
  omnibarMode: OmnibarMode;
  openOmnibar: (mode?: OmnibarMode) => void;
  closeOmnibar: () => void;
  toggleOmnibar: (mode?: OmnibarMode) => void;

  cheatsheetOpen: boolean;
  openCheatsheet: () => void;
  closeCheatsheet: () => void;
  toggleCheatsheet: () => void;

  helpSupportOpen: boolean;
  helpSupportFocus: HelpSupportFocus;
  openHelpSupport: (focus?: HelpSupportFocus) => void;
  closeHelpSupport: () => void;

  appSettingsOpen: boolean;
  appSettingsTab: AppSettingsTab;
  openAppSettings: (tab?: AppSettingsTab) => void;
  closeAppSettings: () => void;
  remoteAccessOpen: boolean;
  openRemoteAccess: () => void;
  closeRemoteAccess: () => void;

  createMeshOpen: boolean;
  openCreateMesh: () => void;
  closeCreateMesh: () => void;
  cloneProgressOperationId: string | null;
  openCloneProgress: (operationId: string) => void;
  closeCloneProgress: () => void;
  canvasSpawnMenuMeshId: number | null;
  canvasSpawnMenuOptions: { providerId?: string; configurationId?: string; initialPrompt?: string } | null;
  canvasSpawnMenuRequestId: number;
  openCanvasSpawnMenu: (meshId: number, options?: { providerId?: string; configurationId?: string; initialPrompt?: string }) => void;
  closeCanvasSpawnMenu: () => void;

  dragTargetNodeId: number | null;
  setDragTargetNodeId: (nodeId: number | null) => void;

  viewMode: ViewMode;
  shellMode: ShellMode;
  cameFromRelay: boolean;
  relaySidebarOpen: boolean;
  setShellMode: (mode: ShellMode) => void;
  diveFromRelay: () => void;
  toggleRelaySidebar: () => void;
  lastNonSingleMode: GridViewMode;
  setViewMode: (mode: ViewMode) => void;
  exitSingleMode: () => void;

  setGridSearchQuery: (query: string) => void;
  setGridProviderFilter: (provider: string | null) => void;
  setGridStatusFilter: (status: SessionStatus | null) => void;
  setGridSortBy: (sortBy: GridSortBy) => void;
  setGridSortDirection: (direction: GridSortDirection) => void;
  resetGridControls: () => void;

  focusGridSearchRequest: number;
  requestFocusGridSearch: () => void;

  openScopePickerRequest: number;
  requestOpenScopePicker: () => void;

  focusScopedSearch: () => void;
}

export const useUIStore = create<UIState>((set, get) => {
  const initialViewMode = loadViewMode(useMeshStore.getState().selectedMeshId);
  const initialGridControls = loadGridControls();
  try {
    if (localStorage.getItem('buildmesh.scoped-search-migrated') !== '1') {
      const oldMode = localStorage.getItem(VIEW_MODE_STORAGE_KEY);
      if (oldMode !== 'filtered') {
        initialGridControls.gridSearchQuery = '';
        initialGridControls.gridProviderFilter = null;
        initialGridControls.gridStatusFilter = null;
        persistGridControls(initialGridControls);
      } else {
        persistViewMode('all');
        useMeshStore.getState().selectMesh(null);
      }
      localStorage.setItem('buildmesh.scoped-search-migrated', '1');
    }
  } catch {
  }
  const initialProbeTab = restoredProbeSubview('files');
  return {
    probeOpen: false,
    probeTab: initialProbeTab,
    probeWorkingSet: pushProbeWorkingSet(EMPTY_PROBE_WORKING_SET, initialProbeTab),
    activeDiffFile: null,

    toggleProbe: () => {
      if (get().probeOpen) {
        set({ probeOpen: false });
        return;
      }
      get().setProbeTab(get().probeTab);
      set({ probeOpen: true });
    },

    setProbeTab: (tab: ProbeTab) => {
      rememberProbeSubview(tab);
      set((state) => ({
        probeTab: tab,
        probeWorkingSet: pushProbeWorkingSet(state.probeWorkingSet, tab),
      }));
    },

    openDiff: (ctx: DiffContext) => {
      set({ activeDiffFile: ctx, probeOpen: true });
    },

    closeDiff: () => {
      set({ activeDiffFile: null });
    },

    activeCircuitEditorId: null,
    openCircuitEditor: (circuitId) => {
      set({ activeCircuitEditorId: circuitId });
    },
    closeCircuitEditor: () => {
      set({ activeCircuitEditorId: null });
    },

    pendingCircuitRunFocus: null,
    focusCircuitRun: (runId) => {
      set({ pendingCircuitRunFocus: runId });
      get().openProbeTab('circuits');
    },
    consumeCircuitRunFocus: () => {
      if (get().pendingCircuitRunFocus === null) return;
      set({ pendingCircuitRunFocus: null });
    },

    pendingProjectSettingsView: null,

    openProjectSettings: (view) => {
      set({ pendingProjectSettingsView: view });
      get().openProbeTab('properties');
    },

    consumeProjectSettingsView: () => {
      if (get().pendingProjectSettingsView === null) return;
      set({ pendingProjectSettingsView: null });
    },

    omnibarOpen: false,
    omnibarMode: 'files',
    openOmnibar: (mode = 'files') => {
      set({ omnibarOpen: true, omnibarMode: mode });
    },
    closeOmnibar: () => {
      if (!get().omnibarOpen) return;
      set({ omnibarOpen: false });
    },
    toggleOmnibar: (mode = 'files') => {
      const { omnibarOpen, omnibarMode } = get();
      if (omnibarOpen && omnibarMode === mode) {
        set({ omnibarOpen: false });
      } else {
        set({ omnibarOpen: true, omnibarMode: mode });
      }
    },

    cheatsheetOpen: false,
    openCheatsheet: () => {
      set({ cheatsheetOpen: true });
    },
    closeCheatsheet: () => {
      set({ cheatsheetOpen: false });
    },
    toggleCheatsheet: () => {
      set({ cheatsheetOpen: !get().cheatsheetOpen });
    },

    helpSupportOpen: false,
    helpSupportFocus: 'general',
    openHelpSupport: (focus = 'general') => {
      set({ helpSupportOpen: true, helpSupportFocus: focus });
    },
    closeHelpSupport: () => {
      set({ helpSupportOpen: false });
    },

    appSettingsOpen: false,
    appSettingsTab: 'general',
    openAppSettings: (tab = 'general') => {
      set({ appSettingsOpen: true, appSettingsTab: tab });
    },
    closeAppSettings: () => {
      set({ appSettingsOpen: false });
    },

    remoteAccessOpen: false,
    openRemoteAccess: () => {
      set({ remoteAccessOpen: true });
    },
    closeRemoteAccess: () => {
      set({ remoteAccessOpen: false });
    },

    canvasSpawnMenuMeshId: null,
    canvasSpawnMenuOptions: null,
    canvasSpawnMenuRequestId: 0,
    openCanvasSpawnMenu: (meshId, options) => set(state => ({ canvasSpawnMenuMeshId: meshId, canvasSpawnMenuOptions: options ?? null, canvasSpawnMenuRequestId: state.canvasSpawnMenuRequestId + 1 })),
    closeCanvasSpawnMenu: () => set({ canvasSpawnMenuMeshId: null, canvasSpawnMenuOptions: null }),

    createMeshOpen: false,
    openCreateMesh: () => set({ createMeshOpen: true }),
    closeCreateMesh: () => set({ createMeshOpen: false }),

    cloneProgressOperationId: null,
    openCloneProgress: (operationId) => set({ cloneProgressOperationId: operationId }),
    closeCloneProgress: () => set({ cloneProgressOperationId: null }),

    openProbeTab: (tab) => {
      get().setProbeTab(tab);
      set({ probeOpen: true });
    },

    dragTargetNodeId: null,

    setDragTargetNodeId: (nodeId: number | null) => {
      if (get().dragTargetNodeId !== nodeId) {
        set({ dragTargetNodeId: nodeId });
      }
    },

    viewMode: initialViewMode,
    shellMode: readNavigationSnapshot()?.shellMode ?? 'workspace',
    cameFromRelay: false,
    relaySidebarOpen: false,

    setShellMode: (mode) => {
      if (get().shellMode === mode) {
        if (get().cameFromRelay) set({ cameFromRelay: false });
        return;
      }
      set({ shellMode: mode, cameFromRelay: false, relaySidebarOpen: false });
      bumpRendererActivity('view_switch');
    },

    diveFromRelay: () => {
      if (get().shellMode !== 'relay') return;
      set({ shellMode: 'workspace', cameFromRelay: true, relaySidebarOpen: false });
      bumpRendererActivity('view_switch');
    },

    toggleRelaySidebar: () => set(state => ({ relaySidebarOpen: !state.relaySidebarOpen })),
    lastNonSingleMode: initialViewMode === 'single' ? 'all' : initialViewMode === 'chat' ? 'mesh' : initialViewMode,

    setViewMode: (mode) => {
      if (mode === 'all' && useMeshStore.getState().selectedMeshId !== null) {
        useMeshStore.getState().selectMesh(null);
      }
      if (get().viewMode === mode) return;
      set({
        viewMode: mode,
        lastNonSingleMode: mode === 'single' ? get().lastNonSingleMode : mode === 'chat' ? 'mesh' : mode,
      });
      persistViewMode(mode);
      bumpRendererActivity('view_switch');
    },

    exitSingleMode: () => {
      get().setViewMode(get().lastNonSingleMode);
    },

    ...initialGridControls,

    setGridSearchQuery: (query) => {
      if (get().gridSearchQuery === query) return;
      set({ gridSearchQuery: query });
      scheduleDebouncedSearchPersist(get);
    },

    setGridProviderFilter: (provider) => {
      if (get().gridProviderFilter === provider) return;
      set({ gridProviderFilter: provider });
      persistGridControls(get());
    },

    setGridStatusFilter: (status) => {
      if (get().gridStatusFilter === status) return;
      set({ gridStatusFilter: status });
      persistGridControls(get());
    },

    setGridSortBy: (sortBy) => {
      if (get().gridSortBy === sortBy) return;
      set({ gridSortBy: sortBy });
      persistGridControls(get());
    },

    setGridSortDirection: (direction) => {
      if (get().gridSortDirection === direction) return;
      set({ gridSortDirection: direction });
      persistGridControls(get());
    },

    resetGridControls: () => {
      set({ ...DEFAULT_GRID_CONTROLS });
      persistGridControls(DEFAULT_GRID_CONTROLS);
    },

    focusGridSearchRequest: 0,
    requestFocusGridSearch: () => {
      set({ focusGridSearchRequest: get().focusGridSearchRequest + 1 });
    },

    openScopePickerRequest: 0,
    requestOpenScopePicker: () => {
      set({ openScopePickerRequest: get().openScopePickerRequest + 1 });
    },

    focusScopedSearch: () => {
      const mode = get().viewMode;
      if (mode === 'single') get().exitSingleMode();
      if (mode === 'chat') get().setViewMode('mesh');
      get().requestFocusGridSearch();
    },
  };
});
