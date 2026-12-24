import { formatError } from '../lib/errorUtils';
import { create } from 'zustand';
import * as api from '../lib/tauri';
import { DEFAULT_WORKTREE_MODE } from '../types/generated/WorktreeModeDefaults';
import { getEffectiveWorktreeDir } from '../lib/paths';
import { useMeshStore } from './meshStore';
import type { AppPreferences, MeshCommand, MeshRow, WorktreeDirectoryConfig } from '../lib/tauri';
import type { DetectedProject, ProjectPreset } from '../lib/projectPresets';

export type BaseRefForm = 'fresh' | 'head';

export type WorktreeModeForm = 'branched' | 'detached';

export const wireToFormBaseRef = (wire: string | null): BaseRefForm =>
  wire === 'HEAD' ? 'head' : 'fresh';
export const wireToFormMode = (wire: string | null): WorktreeModeForm =>
  wire === 'detached' || wire === 'branched' ? wire : DEFAULT_WORKTREE_MODE;
export const formToWireBaseRef = (form: BaseRefForm): 'origin/main' | 'HEAD' =>
  form === 'head' ? 'HEAD' : 'origin/main';

export type SaveStatus = 'idle' | 'saving' | 'saved' | 'error';

const SAVED_CLEAR_MS = 1500;

const SCRATCHPAD_DEBOUNCE_MS = 500;

export interface MeshSettingsForm {
  name: string;
  buildCommand: string;
  runCommand: string;
  rootBuildCommand: string;
  rootRunCommand: string;
  defaultProvider: string;
  reviewerProvider: string;
  sandbox: boolean;
  customCommands: MeshCommand[];
}

export interface WorktreeStrategyDraft {
  useWorktree: boolean;
  baseRef: BaseRefForm;
  worktreeMode: WorktreeModeForm;
  preSpawnPoolSize: number;
  worktreeDirectory: string;
  worktreeDirEffective: string;
  worktreeDirAppDefault: string | null;
}

export type SettingsField =
  | 'name'
  | 'buildCommand'
  | 'runCommand'
  | 'rootBuildCommand'
  | 'rootRunCommand'
  | 'defaultProvider'
  | 'reviewerProvider'
  | 'sandbox'
  | 'useWorktree'
  | 'baseRef'
  | 'worktreeMode'
  | 'poolSize'
  | 'worktreeDirectory';

const STRATEGY_FIELDS: ReadonlySet<SettingsField> = new Set<SettingsField>([
  'useWorktree',
  'baseRef',
  'worktreeMode',
  'poolSize',
  'worktreeDirectory',
]);

export interface MeshSettingsLoad {
  meshId: number;
  meshPath: string;
  fallbackName: string | undefined;
}

interface MeshSettingsState {
  meshId: number | null;
  loadedMeshId: number | null;
  meshPath: string | null;
  loading: boolean;
  loadError: string | null;
  detected: DetectedProject | null;
  form: MeshSettingsForm;
  strategy: WorktreeStrategyDraft;
  strategyError: string | null;
  status: SaveStatus;
  statusError: string | null;
  poolCount: number | null;
  scratchpad: {
    meshId: number | null;
    text: string;
    loadError: string | null;
    loaded: boolean;
  };

  load: (request: MeshSettingsLoad) => Promise<void>;
  editForm: (patch: Partial<MeshSettingsForm>) => void;
  save: (field: SettingsField, value: string | number | boolean) => Promise<void>;
  applyPreset: (preset: ProjectPreset) => Promise<void>;
  saveCustomCommands: (commands: MeshCommand[]) => Promise<void>;
  refreshWorktreeDirectory: () => Promise<void>;
  refreshPoolCount: (meshId: number | null) => void;
  resetSaveStatus: () => void;

  loadScratchpad: (meshId: number | null) => void;
  editScratchpad: (text: string) => void;
  flushScratchpad: () => void;
}

const INITIAL_FORM: MeshSettingsForm = {
  name: '',
  buildCommand: '',
  runCommand: '',
  rootBuildCommand: '',
  rootRunCommand: '',
  defaultProvider: '',
  reviewerProvider: '',
  sandbox: false,
  customCommands: [],
};

const INITIAL_STRATEGY: WorktreeStrategyDraft = {
  useWorktree: true,
  baseRef: 'fresh',
  worktreeMode: DEFAULT_WORKTREE_MODE,
  preSpawnPoolSize: 0,
  worktreeDirectory: '',
  worktreeDirEffective: '',
  worktreeDirAppDefault: null,
};

let scratchpadTimer: ReturnType<typeof setTimeout> | null = null;
let scratchpadPending: { meshId: number; text: string } | null = null;
let scratchpadRevision = 0;

let loadToken = 0;

function clearScratchpadTimer() {
  if (scratchpadTimer !== null) {
    clearTimeout(scratchpadTimer);
    scratchpadTimer = null;
  }
}

export const useMeshSettingsStore = create<MeshSettingsState>((set, get) => {
  let savedTimer: ReturnType<typeof setTimeout> | null = null;
  const cancelSavedTimer = () => {
    if (savedTimer !== null) {
      clearTimeout(savedTimer);
      savedTimer = null;
    }
  };
  const startSave = () => {
    cancelSavedTimer();
    set({ status: 'saving', statusError: null });
  };
  const saveSucceeded = () => {
    cancelSavedTimer();
    set({ status: 'saved', statusError: null });
    savedTimer = setTimeout(() => {
      savedTimer = null;
      if (get().status === 'saved') set({ status: 'idle' });
    }, SAVED_CLEAR_MS);
  };
  const saveFailed = (e: unknown) => {
    cancelSavedTimer();
    set({ status: 'error', statusError: formatError(e) });
  };
  const resetSaveStatus = () => {
    cancelSavedTimer();
    set({ status: 'idle', statusError: null });
  };

  const ownsForm = (saveMeshId: number) => get().meshId === saveMeshId;

  const runFormSave = async (saveMeshId: number, op: () => Promise<void>): Promise<boolean> => {
    if (get().loadedMeshId !== saveMeshId || get().loading || get().loadError !== null) return false;
    startSave();
    try {
      await op();
      if (!ownsForm(saveMeshId)) return false;
      saveSucceeded();
      return true;
    } catch (e) {
      console.error('Project setting save failed:', e);
      if (!ownsForm(saveMeshId)) return false;
      saveFailed(e);
      return false;
    }
  };

  const refreshMeshSnapshot = () => useMeshStore.getState().refreshMeshes();

  const runStrategySave = async (
    saveMeshId: number,
    op: () => Promise<unknown>,
    failurePrefix: string,
  ): Promise<boolean> => {
    try {
      await op();
      return true;
    } catch (e) {
      console.error('Worktree strategy save failed:', e);
      if (!ownsForm(saveMeshId)) return false;
      set({ strategyError: `${failurePrefix}: ${formatError(e)}` });
      return false;
    }
  };

  const applyWorktreeDirConfig = (
    config: Pick<MeshRow, 'worktree_directory'>,
    prefs: AppPreferences | null,
    dirConfig: WorktreeDirectoryConfig | null,
  ) => {
    const meshDir = config.worktree_directory?.trim() ?? '';
    const appDir = (prefs?.worktree_directory?.trim() ?? '') || null;
    set((state) => ({
      strategy: {
        ...state.strategy,
        worktreeDirectory: meshDir,
        worktreeDirAppDefault: appDir,
        worktreeDirEffective:
          dirConfig?.effective_directory ??
          getEffectiveWorktreeDir(state.meshPath ?? '', meshDir, appDir),
      },
    }));
  };

  const ownsScratchpadWrite = (meshId: number, revision: number) =>
    get().scratchpad.meshId === meshId && scratchpadRevision === revision;

  return {
    meshId: null,
    loadedMeshId: null,
    meshPath: null,
    loading: false,
    loadError: null,
    detected: null,
    form: INITIAL_FORM,
    strategy: INITIAL_STRATEGY,
    strategyError: null,
    status: 'idle',
    statusError: null,
    poolCount: null,
    scratchpad: { meshId: null, text: '', loadError: null, loaded: false },

    load: async ({ meshId, meshPath, fallbackName }) => {
      const token = (loadToken += 1);
      set({
        meshId,
        meshPath,
        loadedMeshId: null,
        loading: true,
        loadError: null,
        detected: null,
        form: INITIAL_FORM,
        strategy: INITIAL_STRATEGY,
        strategyError: null,
      });
      resetSaveStatus();
      const requestMeshId = meshId;
      try {
        const [config, detected, prefs, dirConfig] = await Promise.all([
          api.getMeshProperties(meshId),
          api.detectMeshProject(meshPath).catch(() => null),
          api.getAppPreferences().catch(() => null),
          api.getWorktreeDirectoryConfig(meshId).catch(() => null),
        ]);
        if (loadToken !== token) return;
        const folderName = meshPath.split(/[/\\]/).pop() ?? '';
        set({
          loadedMeshId: requestMeshId,
          loading: false,
          detected,
          form: {
            name: config.name || fallbackName || folderName,
            buildCommand: config.build_command ?? '',
            runCommand: config.run_command ?? '',
            rootBuildCommand: config.root_build_command ?? '',
            rootRunCommand: config.root_run_command ?? '',
            defaultProvider: config.default_provider ?? '',
            reviewerProvider: config.reviewer_provider ?? '',
            sandbox: config.sandbox,
            customCommands: config.custom_commands ?? [],
          },
          strategy: {
            useWorktree: config.use_worktree,
            baseRef: wireToFormBaseRef(config.base_ref),
            worktreeMode: wireToFormMode(config.worktree_mode),
            preSpawnPoolSize: config.pre_spawn_pool_size,
            worktreeDirectory: '',
            worktreeDirEffective: '',
            worktreeDirAppDefault: null,
          },
        });
        applyWorktreeDirConfig(config, prefs, dirConfig);
      } catch (e) {
        if (loadToken !== token) return;
        set({ loadError: formatError(e), loading: false });
      }
    },

    editForm: (patch) => set((state) => ({ form: { ...state.form, ...patch } })),

    save: async (field, value) => {
      const saveMeshId = get().meshId;
      if (saveMeshId === null) return;
      if (STRATEGY_FIELDS.has(field)) {
        set({ strategyError: null });
      }
      const text = String(value);
      switch (field) {
        case 'name': {
          if (text === useMeshStore.getState().meshesById.get(saveMeshId)?.name) return;
          set((state) => ({ form: { ...state.form, name: text } }));
          await runFormSave(saveMeshId, () =>
            useMeshStore.getState().updateMeshName(saveMeshId, text),
          );
          return;
        }
        case 'buildCommand': {
          set((state) => ({ form: { ...state.form, buildCommand: text } }));
          await runFormSave(saveMeshId, async () => {
            await api.updateMeshColumn(saveMeshId, 'build_command', text);
            await refreshMeshSnapshot();
          });
          return;
        }
        case 'runCommand': {
          set((state) => ({ form: { ...state.form, runCommand: text } }));
          await runFormSave(saveMeshId, async () => {
            await api.updateMeshColumn(saveMeshId, 'run_command', text);
            await refreshMeshSnapshot();
          });
          return;
        }
        case 'rootBuildCommand': {
          set((state) => ({ form: { ...state.form, rootBuildCommand: text } }));
          await runFormSave(saveMeshId, async () => {
            await api.updateMeshColumn(saveMeshId, 'root_build_command', text);
            await refreshMeshSnapshot();
          });
          return;
        }
        case 'rootRunCommand': {
          set((state) => ({ form: { ...state.form, rootRunCommand: text } }));
          await runFormSave(saveMeshId, async () => {
            await api.updateMeshColumn(saveMeshId, 'root_run_command', text);
            await refreshMeshSnapshot();
          });
          return;
        }
        case 'defaultProvider':
          set((state) => ({ form: { ...state.form, defaultProvider: text } }));
          await runFormSave(saveMeshId, () =>
            api.updateMeshColumn(saveMeshId, 'default_provider', text),
          );
          return;
        case 'reviewerProvider':
          set((state) => ({ form: { ...state.form, reviewerProvider: text } }));
          await runFormSave(saveMeshId, () =>
            api.updateMeshColumn(saveMeshId, 'reviewer_provider', text),
          );
          return;
        case 'sandbox':
          set((state) => ({ form: { ...state.form, sandbox: Boolean(value) } }));
          await runFormSave(saveMeshId, () =>
            api.updateMeshSandbox(saveMeshId, Boolean(value)),
          );
          return;
        case 'useWorktree':
          set((state) => ({ strategy: { ...state.strategy, useWorktree: Boolean(value) } }));
          await runStrategySave(
            saveMeshId,
            () => api.updateMeshUseWorktree(saveMeshId, Boolean(value)),
            'Failed to update use_worktree',
          );
          return;
        case 'baseRef':
          set((state) => ({ strategy: { ...state.strategy, baseRef: value as BaseRefForm } }));
          await runStrategySave(
            saveMeshId,
            () => api.updateWorktreeBaseRef(saveMeshId, formToWireBaseRef(value as BaseRefForm)),
            'Failed to update base_ref',
          );
          return;
        case 'worktreeMode':
          set((state) => ({ strategy: { ...state.strategy, worktreeMode: value as WorktreeModeForm } }));
          await runStrategySave(
            saveMeshId,
            () => api.updateMeshColumn(saveMeshId, 'worktree_mode', String(value)),
            'Failed to update worktree_mode',
          );
          return;
        case 'poolSize': {
          const clamped = Math.max(0, Math.min(5, Math.trunc(Number(value)) || 0));
          set((state) => ({ strategy: { ...state.strategy, preSpawnPoolSize: clamped } }));
          await runStrategySave(
            saveMeshId,
            () => api.updateMeshPoolSize(saveMeshId, clamped),
            'Failed to update pool size',
          );
          return;
        }
        case 'worktreeDirectory': {
          const trimmed = text.trim();
          set((state) => ({ strategy: { ...state.strategy, worktreeDirectory: text } }));
          const saved = await runStrategySave(
            saveMeshId,
            () => api.updateMeshWorktreeDirectory(saveMeshId, trimmed === '' ? null : trimmed),
            'Failed to update worktree directory',
          );
          if (!saved || !ownsForm(saveMeshId)) return;
          try {
            const cfg = await api.getWorktreeDirectoryConfig(saveMeshId);
            if (!ownsForm(saveMeshId)) return;
            set((state) => ({
              strategy: {
                ...state.strategy,
                worktreeDirEffective: cfg.effective_directory,
                worktreeDirAppDefault: cfg.app_directory,
                worktreeDirectory: cfg.mesh_directory?.trim() ?? '',
              },
            }));
          } catch {
            if (!ownsForm(saveMeshId)) return;
            set((state) => ({
              strategy: {
                ...state.strategy,
                worktreeDirEffective: getEffectiveWorktreeDir(
                  get().meshPath ?? '',
                  trimmed,
                  state.strategy.worktreeDirAppDefault,
                ),
              },
            }));
          }
          return;
        }
      }
    },

    applyPreset: async (preset) => {
      const saveMeshId = get().meshId;
      if (saveMeshId === null) return;
      set((state) => ({
        form: { ...state.form, buildCommand: preset.build, runCommand: preset.run },
      }));
      await runFormSave(saveMeshId, async () => {
        await Promise.all([
          api.updateMeshColumn(saveMeshId, 'build_command', preset.build),
          api.updateMeshColumn(saveMeshId, 'run_command', preset.run),
        ]);
        await refreshMeshSnapshot();
      });
    },

    saveCustomCommands: async (commands) => {
      const saveMeshId = get().meshId;
      if (saveMeshId === null) return;
      set((state) => ({ form: { ...state.form, customCommands: commands } }));
      const persistable = commands.filter((row) => row.name.trim() !== '' || row.command.trim() !== '');
      await runFormSave(saveMeshId, async () => {
        await api.updateMeshCustomCommands(saveMeshId, persistable);
        await refreshMeshSnapshot();
      });
    },

    refreshWorktreeDirectory: async () => {
      const saveMeshId = get().meshId;
      if (saveMeshId === null) return;
      try {
        const [config, prefs, dirConfig] = await Promise.all([
          api.getMeshProperties(saveMeshId),
          api.getAppPreferences().catch(() => null),
          api.getWorktreeDirectoryConfig(saveMeshId).catch(() => null),
        ]);
        if (!ownsForm(saveMeshId)) return;
        applyWorktreeDirConfig(config, prefs, dirConfig);
        const currentError = get().strategyError;
        if (currentError === null || currentError.startsWith('Failed to refresh worktree directory:')) {
          set({ strategyError: null });
        }
      } catch (e) {
        console.error('Worktree directory refresh failed:', e);
        if (!ownsForm(saveMeshId)) return;
        set({ strategyError: `Failed to refresh worktree directory: ${formatError(e)}` });
      }
    },

    refreshPoolCount: (meshId) => {
      if (meshId === null) {
        set({ poolCount: null });
        return;
      }
      const requestMeshId = meshId;
      api.getWarmPoolCount(requestMeshId)
        .then((n) => {
          if (get().meshId === requestMeshId) set({ poolCount: n });
        })
        .catch(() => {
        });
    },

    resetSaveStatus,

    loadScratchpad: (meshId) => {
      get().flushScratchpad();
      const requestRevision = (scratchpadRevision += 1);
      resetSaveStatus();
      if (meshId === null) {
        set({ scratchpad: { meshId: null, text: '', loadError: null, loaded: false } });
        return;
      }
      const requestMeshId = meshId;
      set({ scratchpad: { meshId, text: '', loadError: null, loaded: false } });
      api.getMeshScratchpad(meshId)
        .then((content) => {
          if (!ownsScratchpadWrite(requestMeshId, requestRevision)) return;
          set((state) => ({ scratchpad: { ...state.scratchpad, text: content, loaded: true } }));
        })
        .catch((e) => {
          if (!ownsScratchpadWrite(requestMeshId, requestRevision)) return;
          console.error('Failed to load scratch pad:', e);
          set((state) => ({
            scratchpad: { ...state.scratchpad, loadError: formatError(e) },
          }));
        });
    },

    editScratchpad: (text) => {
      const { scratchpad } = get();
      if (!scratchpad.loaded || scratchpad.meshId === null) return;
      const meshId = scratchpad.meshId;
      set((state) => ({ scratchpad: { ...state.scratchpad, text } }));
      const revision = (scratchpadRevision += 1);
      startSave();
      clearScratchpadTimer();
      scratchpadPending = { meshId, text };
      scratchpadTimer = setTimeout(() => {
        scratchpadTimer = null;
        const pending = scratchpadPending;
        if (!pending) return;
        scratchpadPending = null;
        api
          .setMeshScratchpad(pending.meshId, pending.text)
          .then(() => {
            if (ownsScratchpadWrite(pending.meshId, revision)) saveSucceeded();
          })
          .catch((e) => {
            if (ownsScratchpadWrite(pending.meshId, revision)) {
              console.error('Failed to save scratch pad:', e);
              saveFailed(e);
            } else {
              console.error('Scratch pad save failed after mesh switch:', e);
            }
          });
      }, SCRATCHPAD_DEBOUNCE_MS);
    },

    flushScratchpad: () => {
      clearScratchpadTimer();
      const pending = scratchpadPending;
      if (!pending) return;
      scratchpadPending = null;
      api.setMeshScratchpad(pending.meshId, pending.text).catch((e) => {
        console.error('Failed to flush scratch pad on mesh switch:', e);
      });
    },
  };
});
export function meshSettingsReady(state: MeshSettingsState, meshId: number | null): boolean {
  return state.loadedMeshId === meshId;
}
