import { create } from 'zustand';
import { createJSONStorage, persist } from 'zustand/middleware';
import {
  applyToastCap, createToastKey, dedupToasts, TOAST_DEDUP_TTL_MS, TOAST_MAX, TOAST_TTL_MS,
  type Toast, type ToastSeverity,
} from '../lib/toastUtils';
import {
  agentInputSubject, isAgentInput, isMeshSyncFailure, isWorktreeCleanup, limitNotifications, needsAttention, restoreNotifications,
  type Notification, type NotificationAction, type WorktreeNotice,
} from '../lib/notifications';
import { bumpRendererActivity } from '../lib/diagnostics/rendererHealthCounters';
import { structuralEqual } from '../lib/structuralEqual';

export interface AddToastOptions {
  silent?: boolean;
}

interface ToastState {
  toasts: Toast[];
  notifications: Notification[];
  cleanupLoading: boolean;
  cleanupError: string | null;
  worktreeRevision: number;
  addToast: (provider: string, message: string, severity?: ToastSeverity, action?: NotificationAction, options?: AddToastOptions) => void;
  dismissToast: (id: number) => void;
  dismissExpired: (now: number) => void;
  markNotificationRead: (id: number) => void;
  markAllNotificationsRead: () => void;
  clearReadNotifications: () => void;
  resolveWorktreeNotification: (path: string, resolution: string) => void;
  resolveMeshSyncNotification: (path: string, resolution: string) => void;
  resolveAgentInputNotification: (nodeId: number, resolution: string) => void;
  refreshAgentInputIdentity: (nodeId: number, agentName: string, meshName: string) => void;
  reconcileWorktrees: (entries: WorktreeNotice[], expectedRevision: number) => void;
}

let nextToastId = 0;

function previousFor(notices: Notification[], action: NotificationAction): Notification | undefined {
  return notices.find(n => needsAttention(n) && (isAgentInput(action)
    ? isAgentInput(n.action) && n.action.nodeId === action.nodeId
    : n.action?.kind === action.kind && n.action.path === action.path));
}

let savedHistory: string | null = null;
const storage = createJSONStorage(() => ({
  getItem: (name: string) => { try { savedHistory = localStorage.getItem(name); return savedHistory; } catch { return null; } },
  setItem: (name: string, value: string) => {
    if (value === savedHistory) return;
    try { localStorage.setItem(name, value); savedHistory = value; } catch {}
  },
  removeItem: (name: string) => { try { localStorage.removeItem(name); savedHistory = null; } catch {} },
}));

export const useToastStore = create<ToastState>()(persist((set) => ({
  toasts: [], notifications: [], cleanupLoading: false, cleanupError: null, worktreeRevision: 0,
  addToast: (provider, message, severity = 'error', action, options) => {
    const now = Date.now();
    const silent = options?.silent === true && action !== undefined;
    if (!silent) bumpRendererActivity('toast');
    set(state => {
      const incoming = { id: ++nextToastId, provider, message, createdAt: now, severity, action };
      const merged = silent ? state.toasts : dedupToasts(state.toasts, incoming, now, TOAST_DEDUP_TTL_MS);
      const toast = silent
        ? incoming
        : merged.find(t => t.createdAt === now && createToastKey(t) === createToastKey(incoming))!;
      const previous = action
        ? previousFor(state.notifications, action)
        : state.notifications.find(n => !n.action && n.id === toast.id);
      const id = previous?.id ?? (state.notifications.some(n => n.id === toast.id) ? ++nextToastId : toast.id);
      const notice: Notification = { ...toast, id, message, read: false, action };
      return {
        toasts: silent ? state.toasts : applyToastCap(merged, TOAST_MAX),
        notifications: limitNotifications([notice, ...state.notifications.filter(n => n.id !== id)]),
        worktreeRevision: state.worktreeRevision + (isWorktreeCleanup(action) ? 1 : 0),
      };
    });
  },
  dismissToast: id => set(state => ({ toasts: state.toasts.filter(t => t.id !== id) })),
  dismissExpired: now => set(state => ({ toasts: state.toasts.filter(t => now - t.createdAt < TOAST_TTL_MS) })),
  markNotificationRead: id => set(state => ({ notifications: state.notifications.map(n => n.id === id ? { ...n, read: true } : n) })),
  markAllNotificationsRead: () => set(state => ({ notifications: state.notifications.map(n => ({ ...n, read: true })) })),
  clearReadNotifications: () => set(state => ({ notifications: state.notifications.filter(n => !n.read || needsAttention(n)) })),
  resolveWorktreeNotification: (path, resolution) => set(state => ({
    worktreeRevision: state.worktreeRevision + 1,
    notifications: limitNotifications(state.notifications.map(n => isWorktreeCleanup(n.action) && needsAttention(n)
      && n.action.path === path
      ? { ...n, action: { ...n.action, resolution } } : n)),
  })),
  resolveMeshSyncNotification: (path, resolution) => set(state => ({
    notifications: limitNotifications(state.notifications.map(n => isMeshSyncFailure(n.action) && needsAttention(n)
      && n.action.path === path
      ? { ...n, action: { ...n.action, resolution } } : n)),
  })),
  resolveAgentInputNotification: (nodeId, resolution) => set(state => ({
    toasts: state.toasts.filter(t => !isAgentInput(t.action) || t.action.nodeId !== nodeId),
    notifications: limitNotifications(state.notifications.map(n => isAgentInput(n.action) && needsAttention(n)
      && n.action.nodeId === nodeId ? { ...n, action: { ...n.action, resolution } } : n)),
  })),
  refreshAgentInputIdentity: (nodeId, agentName, meshName) => set(state => {
    let changed = false;
    const refresh = <T extends Toast>(notice: T): T => {
      const action = notice.action;
      if (!isAgentInput(action) || action.nodeId !== nodeId || action.resolution
        || (action.agentName === agentName && action.meshName === meshName)) return notice;
      const previousSubject = agentInputSubject(action);
      const updated = { ...action, agentName, meshName };
      changed = true;
      return { ...notice, action: updated,
        message: notice.message.startsWith(`${previousSubject} needs your input`)
          ? agentInputSubject(updated) + notice.message.slice(previousSubject.length) : notice.message };
    };
    const toasts = state.toasts.map(refresh);
    const notifications = state.notifications.map(refresh);
    return changed ? { toasts, notifications } : state;
  }),
  reconcileWorktrees: (entries, expectedRevision) => set(state => {
    if (state.worktreeRevision !== expectedRevision) return state;
    let notifications = state.notifications.map(n => {
      const existing = n.action;
      return isWorktreeCleanup(existing) && needsAttention(n)
        && !entries.some(e => e.path === existing.path)
        ? { ...n, action: { ...existing, resolution: 'No longer awaiting cleanup.' } } : n;
    });
    for (const entry of entries) {
      const previous = notifications.find(n => isWorktreeCleanup(n.action) && needsAttention(n) && n.action.path === entry.path);
      const action: NotificationAction = { kind: 'worktree-cleanup', path: entry.path, nodeName: entry.nodeName, detail: entry.detail };
      const notice: Notification = {
        id: previous?.id ?? ++nextToastId, provider: 'Worktree', severity: 'warning', message: entry.message,
        createdAt: entry.createdAt, action,
        read: previous?.message === entry.message ? previous.read : false,
      };
      notifications = [notice, ...notifications.filter(n => n.id !== notice.id)];
    }
    const limited = limitNotifications(notifications);
    const unchanged = limited.length === state.notifications.length
      && limited.every((notice, index) => structuralEqual(notice, state.notifications[index]));
    if (unchanged) return state;
    return { notifications: limited, worktreeRevision: state.worktreeRevision + 1 };
  }),
}), {
  name: 'buildmesh-notifications', version: 1, storage,
  partialize: state => ({ notifications: state.notifications }),
  merge: (persisted, current) => {
    const notifications = restoreNotifications((persisted as { notifications?: unknown } | undefined)?.notifications);
    nextToastId = Math.max(nextToastId, ...notifications.map(n => n.id));
    return { ...current, notifications };
  },
}));

export function addToast(provider: string, message: string, severity?: ToastSeverity, action?: NotificationAction, options?: AddToastOptions): void {
  useToastStore.getState().addToast(provider, message, severity, action, options);
}

export function dismissToast(id: number): void {
  useToastStore.getState().dismissToast(id);
}
