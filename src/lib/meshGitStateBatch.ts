import type { GitBranchStatus } from '../types/generated/GitBranchStatus';
import type { MeshGitStateBatch } from '../types/generated/MeshGitStateBatch';
import type { MeshHealth } from '../types/generated/MeshHealth';
import { getGitBranchStatus, getMeshGitStateBatch, getMeshHealth } from './tauri/git';

type BatchExecutor = (
  branchPaths: string[],
  meshIds: number[],
  onRows?: (batch: MeshGitStateBatch) => void,
) => Promise<MeshGitStateBatch>;

type PendingRow =
  | {
      kind: 'branch';
      path: string;
      resolve: (value: GitBranchStatus | null) => void;
      reject: (error: unknown) => void;
      promise: Promise<unknown>;
    }
  | {
      kind: 'health';
      meshId: number;
      resolve: (value: MeshHealth) => void;
      reject: (error: unknown) => void;
      promise: Promise<unknown>;
    };

export interface MeshGitStateBatcher {
  branchStatus(path: string): Promise<GitBranchStatus | null>;
  meshHealth(meshId: number): Promise<MeshHealth>;
}

function rowError(message: string): Error {
  return new Error(message);
}


async function settleRowsIndividually(rows: PendingRow[]): Promise<void> {
  await Promise.all(rows.map(async (row) => {
    try {
      if (row.kind === 'branch') {
        row.resolve(await getGitBranchStatus(row.path));
      } else {
        row.resolve(await getMeshHealth(row.meshId));
      }
    } catch (error) {
      row.reject(error);
    }
  }));
}

export function createMeshGitStateBatcher(
  executeBatch: BatchExecutor = getMeshGitStateBatch,
): MeshGitStateBatcher {
  let pending = new Map<string, PendingRow>();
  let scheduled = false;

  function enqueue<T>(
    key: string,
    row: () => Omit<PendingRow, 'resolve' | 'reject' | 'promise'>,
  ): Promise<T> {
    const existing = pending.get(key);
    if (existing) return existing.promise as Promise<T>;

    let resolveRow!: (value: never) => void;
    let rejectRow!: (error: unknown) => void;
    const promise = new Promise<T>((resolve, reject) => {
      resolveRow = resolve as (value: never) => void;
      rejectRow = reject;
    });
    pending.set(key, {
      ...row(),
      resolve: resolveRow,
      reject: rejectRow,
      promise,
    } as PendingRow);
    if (!scheduled) {
      scheduled = true;
      queueMicrotask(flush);
    }
    return promise;
  }

  async function flush(): Promise<void> {
    scheduled = false;
    const rows = Array.from(pending.values());
    pending = new Map();
    if (rows.length === 0) return;

    const branchPaths = rows.flatMap((row) => (row.kind === 'branch' ? [row.path] : []));
    const meshIds = rows.flatMap((row) => (row.kind === 'health' ? [row.meshId] : []));
    const settleRows = (batch: MeshGitStateBatch): boolean => {
      if (!Array.isArray(batch?.branch_statuses) || !Array.isArray(batch?.mesh_healths)) return false;
      const branches = new Map(batch.branch_statuses.map((entry) => [entry.path, entry]));
      const healths = new Map(batch.mesh_healths.map((entry) => [entry.mesh_id, entry]));
      for (const row of rows) {
        if (row.kind === 'branch') {
          const entry = branches.get(row.path);
          if (!entry) continue;
          if (entry.error) row.reject(rowError(entry.error));
          else row.resolve(entry.status);
        } else {
          const entry = healths.get(row.meshId);
          if (!entry) continue;
          if (entry.error) row.reject(rowError(entry.error));
          else if (entry.health) row.resolve(entry.health);
          else row.reject(rowError(`empty mesh-health row for mesh ${row.meshId}`));
        }
      }
      return true;
    };
    try {
      const batch = await executeBatch(branchPaths, meshIds, settleRows);
      if (!settleRows(batch)) {
        await settleRowsIndividually(rows);
        return;
      }
      for (const row of rows) {
        if (row.kind === 'branch') {
          const entry = batch.branch_statuses.find((candidate) => candidate.path === row.path);
          if (!entry) row.reject(rowError(`missing branch-status row for ${row.path}`));
        } else {
          const entry = batch.mesh_healths.find((candidate) => candidate.mesh_id === row.meshId);
          if (!entry) row.reject(rowError(`missing mesh-health row for mesh ${row.meshId}`));
        }
      }
    } catch (error) {
      for (const row of rows) row.reject(error);
    }
  }

  return {
    branchStatus(path) {
      return enqueue<GitBranchStatus | null>(`branch:${path}`, () => ({ kind: 'branch', path }));
    },
    meshHealth(meshId) {
      return enqueue<MeshHealth>(`health:${meshId}`, () => ({ kind: 'health', meshId }));
    },
  };
}

export const meshGitStateBatcher = createMeshGitStateBatcher();
