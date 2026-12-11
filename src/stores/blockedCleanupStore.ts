import { create } from 'zustand';
import * as api from '../lib/tauri';
import { addToast, useToastStore } from './toastStore';
import { readWorktreeNotifications, worktreeNotices } from '../lib/worktreeNotifications';
import type { PendingWorktreeRemoval } from '../types/generated/PendingWorktreeRemoval';
import type { BlockingProcess } from '../types/generated/BlockingProcess';
import type { WorktreeCleanupRetry } from '../types/generated/WorktreeCleanupRetry';
import { recommendedHolderAction, type HolderAction } from '../lib/worktreeCleanupDiagnostics';

export interface HolderStep {
  process: BlockingProcess;
  action: HolderAction;
}

export interface PendingHolderAction {
  path: string;
  steps: HolderStep[];
  force: boolean;
}

interface BlockedCleanupState {
  entries: PendingWorktreeRemoval[];
  isOpen: boolean;
  loading: boolean;
  blockers: Record<string, BlockingProcess[]>;
  actionStatus: Record<string, string>;
  pendingAction: PendingHolderAction | null;
  open: (selectedPath?: string) => Promise<void>;
  close: () => void;
  retry: (path: string) => Promise<void>;
  dismiss: (path: string) => Promise<void>;
  diagnose: (path: string) => Promise<void>;
  requestAction: (path: string, process: BlockingProcess, action: HolderAction) => void;
  requestForceRemove: (path: string) => Promise<void>;
  cancelAction: () => void;
  confirmAction: () => Promise<void>;
}

let dialogRequest = 0;

export const useBlockedCleanupStore = create<BlockedCleanupState>((set, get) => ({
  entries: [],
  isOpen: false,
  loading: false,
  blockers: {},
  actionStatus: {},
  pendingAction: null,

  open: async (selectedPath) => {
    const owner = ++dialogRequest;
    set({ isOpen: true, loading: true });
    try {
      const entries = [...await readWorktreeNotifications()];
      if (owner !== dialogRequest) return;
      if (selectedPath) entries.sort((a, b) => Number(b.worktree_path === selectedPath) - Number(a.worktree_path === selectedPath));
      set({ entries, loading: false });
      if (entries.length === 0) set({ isOpen: false });
    } catch (error) {
      if (owner !== dialogRequest) return;
      set({ loading: false });
      addToast('Worktree', `Couldn't read the blocked worktree cleanups: ${String(error)}`, 'error');
    }
  },

  close: () => { ++dialogRequest; set({ isOpen: false, loading: false, pendingAction: null }); },

  retry: async (path) => {
    set((state) => ({ actionStatus: { ...state.actionStatus, [path]: 'Retrying…' } }));
    let result;
    try {
      result = await api.retryWorktreeCleanup(path);
    } catch (error) {
      set((state) => ({
        actionStatus: { ...state.actionStatus, [path]: `Retry failed: ${String(error)}` },
      }));
      return;
    }
    const status: WorktreeCleanupRetry = result.status;
    if (status === 'removed') {
      useToastStore.getState().resolveWorktreeNotification(path, 'Removed.');
      const remaining = get().entries.filter((entry) => entry.worktree_path !== path);
      set((state) => ({
        entries: remaining,
        blockers: withoutKey(state.blockers, path),
        actionStatus: { ...state.actionStatus, [path]: 'Removed.' },
        isOpen: remaining.length > 0,
      }));
      addToast('Worktree', `Worktree removed: ${path}`, 'success');
      return;
    }
    if (status === 'still-blocked' && result.record) {
      const record = result.record;
      const notice = worktreeNotices([record])[0];
      if (notice) addToast('Worktree', notice.message, 'warning', {
        kind: 'worktree-cleanup', path: notice.path, nodeName: notice.nodeName, detail: notice.detail,
      });
      set((state) => ({
        entries: state.entries.map((entry) => (entry.worktree_path === path ? record : entry)),
        blockers: withoutKey(state.blockers, path),
        actionStatus: { ...state.actionStatus, [path]: 'Still blocked.' },
      }));
      return;
    }
    if (status === 'gone') {
      useToastStore.getState().resolveWorktreeNotification(path, 'No longer awaiting cleanup.');
      const remaining = get().entries.filter((entry) => entry.worktree_path !== path);
      set((state) => ({
        entries: remaining,
        blockers: withoutKey(state.blockers, path),
        actionStatus: { ...state.actionStatus, [path]: 'No longer queued.' },
        isOpen: remaining.length > 0,
      }));
      addToast('Worktree', `Nothing left to retry at ${path} — cleanup is no longer queued.`, 'info');
      return;
    }
    if (status === 'claimed') {
      useToastStore.getState().resolveWorktreeNotification(path, 'Left alone: a live agent now owns this worktree.');
      const remaining = get().entries.filter((entry) => entry.worktree_path !== path);
      set((state) => ({
        entries: remaining,
        blockers: withoutKey(state.blockers, path),
        actionStatus: {
          ...state.actionStatus,
          [path]: 'Left alone: a live agent now owns this worktree.',
        },
        isOpen: remaining.length > 0,
      }));
      addToast('Worktree', `Worktree left alone: a live agent now owns ${path}`, 'info');
      return;
    }
    set((state) => ({
      actionStatus: {
        ...state.actionStatus,
        [path]: "Couldn't read the cleanup queue; nothing was retried.",
      },
    }));
    addToast(
      'Worktree',
      `Couldn't read the cleanup queue for ${path}; nothing was retried.`,
      'error',
    );
  },

  dismiss: async (path) => {
    try {
      const result = await api.dismissWorktreeCleanup(path);
      if (result.cancelled) {
        useToastStore.getState().resolveWorktreeNotification(path, result.message);
        const remaining = get().entries.filter((entry) => entry.worktree_path !== path);
        set((state) => ({
          entries: remaining,
          blockers: withoutKey(state.blockers, path),
          isOpen: remaining.length > 0,
        }));
      }
      addToast('Worktree', result.message, 'info');
    } catch (error) {
      set((state) => ({
        actionStatus: {
          ...state.actionStatus,
          [path]: `Couldn't keep the worktree: ${String(error)}`,
        },
      }));
    }
  },

  diagnose: async (path) => {
    try {
      const processes = await api.diagnoseWorktreeCleanupBlockers(path);
      set((state) => ({
        blockers: { ...state.blockers, [path]: processes },
        actionStatus: {
          ...state.actionStatus,
          [path]:
            processes.length === 0
              ? 'No process was found holding the folder — the blocker may already be gone.'
              : `${processes.length} process(es) may be holding the folder.`,
        },
      }));
    } catch (error) {
      set((state) => ({
        actionStatus: { ...state.actionStatus, [path]: `Diagnosis failed: ${String(error)}` },
      }));
    }
  },

  requestAction: (path, process, action) =>
    set({ pendingAction: { path, steps: [{ process, action }], force: false } }),

  requestForceRemove: async (path) => {
    set((state) => ({ actionStatus: { ...state.actionStatus, [path]: 'Checking what is holding the folder…' } }));
    const owner = dialogRequest;
    let processes: BlockingProcess[];
    try {
      processes = await api.diagnoseWorktreeCleanupBlockers(path);
    } catch (error) {
      if (owner !== dialogRequest) return;
      set((state) => ({
        actionStatus: { ...state.actionStatus, [path]: `Diagnosis failed: ${String(error)}` },
      }));
      return;
    }
    if (owner !== dialogRequest) return;
    const steps: HolderStep[] = [];
    for (const process of processes) {
      const action = recommendedHolderAction(process);
      if (action) steps.push({ process, action });
    }
    set((state) => ({ blockers: { ...state.blockers, [path]: processes } }));
    if (steps.length === 0) {
      await get().retry(path);
      return;
    }
    set((state) => ({
      pendingAction: { path, steps, force: true },
      actionStatus: withoutKey(state.actionStatus, path),
    }));
  },

  cancelAction: () => set({ pendingAction: null }),

  confirmAction: async () => {
    const pending = get().pendingAction;
    if (!pending) return;
    const { path, steps } = pending;
    set({ pendingAction: null });
    const failures: string[] = [];
    let applied = 0;
    for (const { process, action } of steps) {
      const ending = action === 'end-process';
      set((state) => ({
        actionStatus: {
          ...state.actionStatus,
          [path]: ending
            ? `Ending process ${process.pid}…`
            : `Releasing the handles of process ${process.pid}…`,
        },
      }));
      try {
        if (ending) await api.releaseWorktreeCleanupBlocker(path, process.pid);
        else await api.releaseWorktreeCleanupHandles(path, process.pid);
        applied += 1;
      } catch (error) {
        failures.push(
          ending
            ? `Couldn't end process ${process.pid}: ${String(error)}`
            : `Couldn't release the handles of process ${process.pid}: ${String(error)}`,
        );
      }
    }
    if (applied === 0) {
      set((state) => ({ actionStatus: { ...state.actionStatus, [path]: failures.join(' ') } }));
      return;
    }
    set((state) => ({ blockers: withoutKey(state.blockers, path) }));
    await get().retry(path);
    if (failures.length > 0 && get().entries.some((entry) => entry.worktree_path === path)) {
      set((state) => ({
        actionStatus: {
          ...state.actionStatus,
          [path]: [state.actionStatus[path], ...failures].filter(Boolean).join(' '),
        },
      }));
    }
  },
}));

function withoutKey<T>(map: Record<string, T>, key: string): Record<string, T> {
  const next = { ...map };
  delete next[key];
  return next;
}

export function openBlockedCleanups(selectedPath?: string): void {
  void useBlockedCleanupStore.getState().open(selectedPath);
}
