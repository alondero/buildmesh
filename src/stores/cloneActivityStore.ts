import { create } from 'zustand';
import { formatError } from '../lib/errorUtils';
import { normalizeRepoInput } from '../lib/githubRepo';
import { useMeshStore } from './meshStore';
import { addToast } from './toastStore';

export type CloneOperationStatus = 'running' | 'succeeded' | 'failed';

export interface CloneTarget {
  repo: string;
  parentDir: string;
  destination: string;
  color: string | null;
}

export interface CloneOperation extends CloneTarget {
  id: string;
  repoKey: string;
  status: CloneOperationStatus;
  startedAt: number;
  finishedAt: number | null;
  meshId: number | null;
  meshName: string | null;
  error: string | null;
}

interface CloneActivityState {
  operations: CloneOperation[];
  claimedOperationCounts: Record<string, number>;
  startClone: (target: CloneTarget) => { operation: CloneOperation; joined: boolean };
  retryClone: (operationId: string) => { operation: CloneOperation; joined: boolean } | null;
  dismissOperation: (operationId: string) => void;
  claimOperation: (operationId: string) => void;
  releaseOperation: (operationId: string) => void;
}

let nextOperationId = 0;

export function selectVisibleOperations(operations: CloneOperation[]): CloneOperation[] {
  const running = operations.filter(op => op.status === 'running');
  const settled = operations.filter(op => op.status !== 'running').reverse();
  return [...running, ...settled];
}

export const useCloneActivityStore = create<CloneActivityState>((set, get) => {
  async function runClone(operation: CloneOperation): Promise<void> {
    // Issue #3051 — the Mesh actions reject on failure, so the operation's
    // outcome is derived from the rejection instead of a `{ error }` result.
    let cloned: { id: number; name: string } | null = null;
    let failure: string | null = null;
    try {
      const mesh = await useMeshStore
        .getState()
        .cloneMesh(operation.repo, operation.parentDir, operation.color);
      cloned = { id: mesh.id, name: mesh.name };
    } catch (e) {
      failure = formatError(e);
    }
    const finishedAt = Date.now();
    const succeeded = cloned !== null;
    set(state => ({
      operations: state.operations.map(op =>
        op.id === operation.id
          ? {
              ...op,
              status: succeeded ? 'succeeded' : 'failed',
              finishedAt,
              meshId: cloned?.id ?? null,
              meshName: cloned?.name ?? null,
              error: failure,
            }
          : op
      ),
    }));

    if (!get().claimedOperationCounts[operation.id]) {
      addToast(
        'Clone',
        succeeded
          ? `Cloned ${operation.repo} into ${operation.destination}`
          : failure ?? 'Clone failed',
        succeeded ? 'success' : 'error'
      );
    }
  }

  return {
    operations: [],
    claimedOperationCounts: {},

    startClone: (target) => {
      const repoKey = normalizeRepoInput(target.repo);
      const existing = get().operations.find(
        op =>
          op.status === 'running' &&
          op.repoKey === repoKey &&
          op.destination === target.destination
      );
      if (existing) return { operation: existing, joined: true };

      const operation: CloneOperation = {
        id: `clone-${++nextOperationId}`,
        repoKey,
        ...target,
        status: 'running',
        startedAt: Date.now(),
        finishedAt: null,
        meshId: null,
        meshName: null,
        error: null,
      };
      set(state => ({ operations: [...state.operations, operation] }));
      void runClone(operation);
      return { operation, joined: false };
    },

    retryClone: (operationId) => {
      const previous = get().operations.find(op => op.id === operationId);
      if (!previous) return null;
      return get().startClone({
        repo: previous.repo,
        parentDir: previous.parentDir,
        destination: previous.destination,
        color: previous.color,
      });
    },

    dismissOperation: (operationId) =>
      set(state => ({
        operations: state.operations.filter(
          op => op.id !== operationId || op.status === 'running'
        ),
        claimedOperationCounts: omitClaim(state.claimedOperationCounts, operationId),
      })),

    claimOperation: (operationId) =>
      set(state => ({
        claimedOperationCounts: {
          ...state.claimedOperationCounts,
          [operationId]: (state.claimedOperationCounts[operationId] ?? 0) + 1,
        },
      })),

    releaseOperation: (operationId) =>
      set(state => ({
        claimedOperationCounts: omitClaim(state.claimedOperationCounts, operationId),
      })),
  };
});

function omitClaim(
  counts: Record<string, number>,
  operationId: string
): Record<string, number> {
  const current = counts[operationId];
  if (current === undefined) return counts;
  const next = { ...counts };
  if (current <= 1) delete next[operationId];
  else next[operationId] = current - 1;
  return next;
}
