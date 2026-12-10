import { create } from 'zustand';
import { getDevtoolsStatus } from '../lib/tauri/devtools';
import type { DevtoolsStatus } from '../types/generated/DevtoolsStatus';

interface DevtoolsState {
  status: DevtoolsStatus | null;
  initDevtoolsStatus: () => Promise<void>;
}

export const useDevtoolsStore = create<DevtoolsState>((set, get) => ({
  status: null,

  initDevtoolsStatus: async () => {
    if (get().status) return;
    try {
      const status = await getDevtoolsStatus();
      set({ status });
    } catch (e) {
      console.warn('[Devtools] Failed to read the DevTools port status:', e);
    }
  },
}));
