import { create } from 'zustand';
import type { NodeIdentity } from '../lib/nodeIdentity';
import type { WorktreeCloseAction, WorktreeCloseSafety } from '../lib/worktreeClose';

type ClosePromptReason = 'active-session' | 'temporary-clone';

interface WorktreeClosePrompt {
  reason?: ClosePromptReason;
  nodeName: string;
  identity?: NodeIdentity;
  safety: WorktreeCloseSafety;
  resolve: (action: WorktreeCloseAction) => void;
}

interface WorktreeClosePromptState {
  pending: WorktreeClosePrompt | null;
  request: (
    nodeName: string,
    safety: WorktreeCloseSafety,
    reason?: ClosePromptReason,
    identity?: NodeIdentity,
  ) => Promise<WorktreeCloseAction>;
  choose: (action: WorktreeCloseAction) => void;
}

export const useWorktreeClosePromptStore = create<WorktreeClosePromptState>((set, get) => ({
  pending: null,

  request: (nodeName, safety, reason, identity) => new Promise<WorktreeCloseAction>((resolve) => {
    get().choose('cancel');
    set({ pending: { nodeName, identity, safety, resolve, reason } });
  }),

  choose: (action) => {
    const pending = get().pending;
    if (!pending) return;
    set({ pending: null });
    pending.resolve(action);
  },
}));

export function requestWorktreeCloseAction(
  nodeName: string,
  safety: WorktreeCloseSafety,
  identity?: NodeIdentity,
): Promise<WorktreeCloseAction> {
  return useWorktreeClosePromptStore.getState().request(nodeName, safety, undefined, identity);
}
