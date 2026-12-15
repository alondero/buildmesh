import { create } from 'zustand';
import { listen } from '../lib/tauri/eventListen';
import type { CompanionTask } from '../types/generated/CompanionTask';
import * as api from '../lib/tauri/companion';
import { formatError } from '../lib/errorUtils';
import { enterMesh, focusNode } from '../lib/navigation';
import { useUIStore } from './uiStore';
import { addToast, useToastStore } from './toastStore';

interface CompanionStore {
  task: CompanionTask | null;
  starting: boolean;
  error: string | null;
  visible: boolean;
  adopt: (task: CompanionTask) => boolean;
  execute: (prompt: string, meshId?: number, roomContext?: string) => Promise<boolean>;
  cancel: () => Promise<void>;
  respond: (approved: boolean) => Promise<void>;
}

export const companionRunning = (task: CompanionTask | null) =>
  !!task && ['running', 'confirming', 'cancelling'].includes(task.status);

export const useCompanionStore = create<CompanionStore>((set, get) => ({
  task: null, starting: false, error: null, visible: false,
  adopt: task => {
    const current = get().task;
    if (current?.id === task.id && current.revision >= task.revision) return false;
    if (current && task.generation < current.generation) return false;
    set({ task });
    const nav = task.navigation;
    if (nav && (current?.id !== task.id || current.navigation?.sequence !== nav.sequence)) {
      if (nav.mesh_id !== null) enterMesh(nav.mesh_id, { view: 'mesh' });
      else useUIStore.getState().setViewMode('mesh');
      if (nav.node_id !== null && !focusNode(nav.node_id, { view: 'mesh' })) {
        addToast('Companion', 'The requested node is not available in the current view yet. Reopen it from the task link.', 'info');
      }
    }
    return true;
  },
  execute: async (prompt, meshId, roomContext) => {
    if (get().starting || companionRunning(get().task)) return false;
    set({ starting: true, error: null });
    try {
      await initializeCompanion();
      get().adopt(await api.executeCompanionPrompt(prompt, meshId, roomContext));
      return true;
    } catch (error) { reportCompanionError(error); return false; }
    finally { set({ starting: false }); }
  },
  cancel: async () => {
    const task = get().task;
    if (!task) return;
    try { await api.cancelCompanionTask(task.id); }
    catch (error) { reportCompanionError(error); }
  },
  respond: async approved => {
    const task = get().task;
    if (!task?.confirmation) return;
    try { await api.respondCompanionConfirmation(task.id, task.revision, approved); }
    catch (error) { reportCompanionError(error); }
  },
}));

useUIStore.subscribe((state, previous) => {
  if (previous.omnibarOpen && !state.omnibarOpen && useCompanionStore.getState().visible) {
    useCompanionStore.setState({ visible: false });
  }
});

const TOAST_SUMMARY_LIMIT = 280;

export function summarizeCompanionResponse(markdown: string): string {
  const text = markdown
    .replace(/```[\s\S]*?```/g, ' ')
    .split('\n')
    .filter(line => !/^\s*\|?\s*:?-{3,}/.test(line))
    .map(line => line.replace(/^\s*(?:#{1,6}|>|[-*+]|\d+\.)\s+/, ''))
    .join(' ')
    .replace(/!?\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/[*`~]+/g, '')
    .replace(/(^|[^\w])_{1,2}(?=\w)|(?<=\w)_{1,2}(?=[^\w]|$)/g, '$1')
    .replace(/\|/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  return text.length <= TOAST_SUMMARY_LIMIT ? text : `${text.slice(0, TOAST_SUMMARY_LIMIT - 1).trimEnd()}…`;
}

function outcomeMessage(task: CompanionTask): string {
  if (task.error) return task.error;
  const summary = task.response ? summarizeCompanionResponse(task.response) : '';
  return summary || `Companion task ${task.status}`;
}

export function reportCompanionError(error: unknown): void {
  const message = formatError(error);
  useCompanionStore.setState({ error: message });
  addToast('Companion', message, 'error');
}

let initialization: Promise<void> | undefined;
export function initializeCompanion(): Promise<void> {
  if (initialization) return initialization;
  initialization = (async () => {
    const cleanups: (() => void)[] = [];
    try {
      for (const event of ['companion://step', 'companion://confirmation-needed', 'companion://completed', 'companion://error']) {
        cleanups.push(await listen<CompanionTask>(event, ({ payload }) => {
          const previous = useCompanionStore.getState().task;
          const accepted = useCompanionStore.getState().adopt(payload);
          if (accepted && (event === 'companion://completed' || event === 'companion://error') && previous?.status !== payload.status) {
            addToast('Companion', outcomeMessage(payload), payload.error ? 'error' : 'info');
          }
        }));
      }
      const before = useCompanionStore.getState().task;
      const task = await api.getCompanionTask();
      if (task && useCompanionStore.getState().task === before) {
        const adopted = useCompanionStore.getState().adopt(task);
        if (adopted && task.status === 'error') {
          const message = task.error ?? `Companion task ${task.status}`;
          const alreadyNotified = useToastStore.getState().notifications
            .some(notice => notice.provider === 'Companion' && notice.message === message);
          if (!alreadyNotified) addToast('Companion', message, 'error');
        }
      }
    } catch (error) {
      cleanups.forEach(cleanup => cleanup());
      initialization = undefined;
      throw error;
    }
  })();
  return initialization;
}
