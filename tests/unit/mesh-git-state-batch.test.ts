import { describe, expect, it, vi } from 'vitest';
import { invoke } from '@tauri-apps/api/core';
import { createMeshGitStateBatcher } from '../../src/lib/meshGitStateBatch';
import type { MeshGitStateBatch } from '../../src/types/generated/MeshGitStateBatch';

const STATUS = { name: 'main', ahead: 0, behind: 2, short_sha: 'abc1234' };
const HEALTH = {
  base_ref: 'origin/main',
  local_base_branch: 'main',
  current_branch: 'main',
  current_short_sha: 'abc1234',
  is_detached: false,
  is_dirty: false,
  unpushed_ahead: 0,
  has_upstream: true,
  is_drifted: false,
  base_branch_holder: null,
  pool_fill_failure: null,
};

function response(branchPaths: string[], meshIds: number[]): MeshGitStateBatch {
  return {
    branch_statuses: branchPaths.map((path) => ({ path, status: STATUS, error: null })),
    mesh_healths: meshIds.map((mesh_id) => ({ mesh_id, health: HEALTH, error: null })),
  };
}

const mockInvoke = invoke as ReturnType<typeof vi.fn>;

describe('createMeshGitStateBatcher', () => {

  it('degrades to the individual commands when the backend has no batch shape', async () => {
    mockInvoke.mockReset();
    mockInvoke.mockImplementation((cmd: string) => {
      if (cmd === 'get_git_branch_status') return Promise.resolve(STATUS);
      if (cmd === 'get_mesh_health') return Promise.resolve(HEALTH);
      return Promise.resolve(undefined);
    });
    const execute = vi.fn(() => Promise.resolve({} as MeshGitStateBatch));
    const batcher = createMeshGitStateBatcher(execute);

    await expect(batcher.branchStatus('X:\\repo')).resolves.toBe(STATUS);
    await expect(batcher.meshHealth(7)).resolves.toBe(HEALTH);
    expect(mockInvoke).toHaveBeenCalledWith('get_git_branch_status', { path: 'X:\\repo' });
    expect(mockInvoke).toHaveBeenCalledWith('get_mesh_health', { meshId: 7 });
  });

  it('coalesces a multi-mesh mount into one batch IPC', async () => {
    const execute = vi.fn((branchPaths: string[], meshIds: number[]) =>
      Promise.resolve(response(branchPaths, meshIds)));
    const batcher = createMeshGitStateBatcher(execute);

    const pending = Array.from({ length: 36 }, (_, index) => [
      batcher.branchStatus(`X:\\repo-${index}`),
      batcher.meshHealth(index + 1),
    ]).flat();
    const results = await Promise.all(pending);

    expect(execute).toHaveBeenCalledTimes(1);
    expect(execute).toHaveBeenCalledWith(
      Array.from({ length: 36 }, (_, index) => `X:\\repo-${index}`),
      Array.from({ length: 36 }, (_, index) => index + 1),
      expect.any(Function),
    );
    expect(results.filter((value) => value === STATUS)).toHaveLength(36);
    expect(results.filter((value) => value === HEALTH)).toHaveLength(36);
  });

  it('shares one in-flight batch entry between duplicate keys', async () => {
    const execute = vi.fn((branchPaths: string[], meshIds: number[]) =>
      Promise.resolve(response(branchPaths, meshIds)));
    const batcher = createMeshGitStateBatcher(execute);

    const [first, second] = await Promise.all([
      batcher.branchStatus('X:\\repo'),
      batcher.branchStatus('X:\\repo'),
    ]);

    expect(first).toBe(STATUS);
    expect(second).toBe(STATUS);
    expect(execute).toHaveBeenCalledWith(['X:\\repo'], [], expect.any(Function));
  });

  it('preserves a per-mesh failure without failing sibling rows', async () => {
    const execute = vi.fn((branchPaths: string[], meshIds: number[]) => {
      const batch = response(branchPaths, meshIds);
      batch.mesh_healths[0] = { mesh_id: meshIds[0], health: null, error: 'MESH_REPOSITORY_MISSING: gone' };
      return Promise.resolve(batch);
    });
    const batcher = createMeshGitStateBatcher(execute);

    const failingHealth = batcher.meshHealth(7);
    const siblingHealth = batcher.meshHealth(8);
    const branch = batcher.branchStatus('X:\\repo');

    await expect(failingHealth).rejects.toThrow('MESH_REPOSITORY_MISSING: gone');
    await expect(siblingHealth).resolves.toBe(HEALTH);
    await expect(branch).resolves.toBe(STATUS);
  });

  it('settles streamed rows before the final batch response', async () => {
    let finish!: (batch: MeshGitStateBatch) => void;
    const execute = vi.fn((branchPaths: string[], meshIds: number[], onRows?: (batch: MeshGitStateBatch) => void) => {
      onRows?.({
        branch_statuses: [{ path: 'X:\fast', status: STATUS, error: null }],
        mesh_healths: [],
      });
      return new Promise<MeshGitStateBatch>((resolve) => {
        finish = () => resolve(response(branchPaths, meshIds));
      });
    });
    const batcher = createMeshGitStateBatcher(execute);

    const branch = batcher.branchStatus('X:\fast');
    const health = batcher.meshHealth(7);
    const early = await Promise.race([
      branch,
      new Promise((resolve) => setTimeout(() => resolve('pending'), 50)),
    ]);

    expect(early).toBe(STATUS);
    let healthSettled = false;
    void health.then(() => { healthSettled = true; });
    expect(healthSettled).toBe(false);
    finish();
    await expect(health).resolves.toBe(HEALTH);
  });

  it('preserves a transport failure for every caller in the batch', async () => {
    const failure = new Error('ipc unavailable');
    const execute = vi.fn(() => Promise.reject(failure));
    const batcher = createMeshGitStateBatcher(execute);

    await expect(batcher.branchStatus('X:\\repo')).rejects.toBe(failure);
    await expect(batcher.meshHealth(7)).rejects.toBe(failure);
  });
});
