import { create } from 'zustand';
import { relaunch } from '@tauri-apps/plugin-process';
import * as api from '../lib/tauri';
import { addToast } from './toastStore';
import {
  buildSupportsResumeMap,
  exitNodeProviderDisplay,
  getActiveExitNodes,
  partitionExitNodes,
  type ExitNonResumableEntry,
} from '../lib/exitGuard';
import type { ProviderInfo } from '../types/generated/ProviderInfo';
import { useAgentNodeStore } from './agentNodeStore';

export type ExitPromptMode = 'window-close' | 'update-restart';

interface ExitPendingPrompt {
  mode: ExitPromptMode;
  activeCount: number;
  nonResumable: ExitNonResumableEntry[];
}

interface ExitPromptState {
  confirmBeforeQuit: boolean;
  setConfirmBeforeQuit: (value: boolean) => void;
  initConfirmBeforeQuit: () => Promise<void>;
  pending: ExitPendingPrompt | null;
  exiting: boolean;
  requestExit: (mode: ExitPromptMode) => Promise<boolean>;
  keepWorking: () => void;
  confirmExit: () => Promise<void>;
}

export async function describeActiveSessions(): Promise<{
  activeCount: number;
  nonResumable: ExitNonResumableEntry[];
}> {
  const active = getActiveExitNodes(useAgentNodeStore.getState().getAgentNodes());
  if (active.length === 0) return { activeCount: 0, nonResumable: [] };
  let providers: ProviderInfo[] = [];
  try {
    providers = await api.listProviders();
  } catch {
    providers = [];
  }
  const { nonResumable } = partitionExitNodes(active, buildSupportsResumeMap(providers));
  return {
    activeCount: active.length,
    nonResumable: nonResumable.map((n) => ({
      id: n.id,
      name: n.name,
      providerDisplay: exitNodeProviderDisplay(n, providers),
    })),
  };
}

export const useExitPromptStore = create<ExitPromptState>((set, get) => ({
  confirmBeforeQuit: true,

  setConfirmBeforeQuit: (value) => set({ confirmBeforeQuit: value }),

  initConfirmBeforeQuit: async () => {
    try {
      const prefs = await api.getAppPreferences();
      get().setConfirmBeforeQuit(prefs.confirm_before_quit ?? true);
    } catch (e) {
      console.warn('[ExitPrompt] Failed to load confirm_before_quit, keeping default (prompt):', e);
    }
  },

  pending: null,
  exiting: false,

  requestExit: async (mode) => {
    if (!get().confirmBeforeQuit) return false;
    const sessions = await describeActiveSessions();
    if (sessions.activeCount === 0) return false;
    set({ pending: { mode, ...sessions } });
    return true;
  },

  keepWorking: () => {
    if (!get().pending) return;
    set({ pending: null });
    void api.cancelWindowClose().catch((e) => {
      console.warn('[ExitPrompt] Failed to retract expected-exit marking:', e);
    });
  },

  confirmExit: async () => {
    const prompt = get().pending;
    if (!prompt) return;
    set({ exiting: true });
    try {
      if (prompt.mode === 'update-restart') {
        await relaunch();
        return;
      }
      await api.exitApplication();
    } catch (e) {
      console.warn('[ExitPrompt] shutdown failed:', e);
      void api.cancelWindowClose().catch((retractError) => {
        console.warn('[ExitPrompt] Failed to retract expected-exit marking:', retractError);
      });
      if (prompt.mode === 'update-restart') {
        addToast(
          'Restart failed',
          'Restart failed — the app is still running. Check buildmesh.log and try again.',
          'error',
        );
      } else {
        addToast(
          'Exit Buildmesh',
          'Exit failed — the app is still running. Check buildmesh.log and try again.',
          'error',
        );
      }
      set({ exiting: false });
    }
  },
}));