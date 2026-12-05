import { describe, it, expect, beforeEach, vi } from 'vitest';
import { render, waitFor } from '@testing-library/react';
import { invoke } from '@tauri-apps/api/core';
import type { useGitBranchStatus as UseGitBranchStatus } from '../../src/hooks/useGitBranchStatus';
import type { useMeshHealth as UseMeshHealth } from '../../src/hooks/useMeshHealth';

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

const mockInvoke = invoke as ReturnType<typeof vi.fn>;

let useGitBranchStatus: typeof UseGitBranchStatus;
let useMeshHealth: typeof UseMeshHealth;

beforeEach(async () => {
  vi.resetModules();
  ({ useGitBranchStatus } = await import('../../src/hooks/useGitBranchStatus'));
  ({ useMeshHealth } = await import('../../src/hooks/useMeshHealth'));
  mockInvoke.mockReset();
  mockInvoke.mockImplementation((cmd: string, args?: { branchPaths?: string[]; meshIds?: number[] }) => {
    if (cmd !== 'get_mesh_git_state_batch') return Promise.resolve(undefined);
    return Promise.resolve({
      branch_statuses: (args?.branchPaths ?? []).map((path) => ({ path, status: STATUS, error: null })),
      mesh_healths: (args?.meshIds ?? []).map((mesh_id) => ({ mesh_id, health: HEALTH, error: null })),
    });
  });
});

function Row({ meshId, path }: { meshId: number; path: string }) {
  useGitBranchStatus(path);
  useMeshHealth(meshId, path);
  return null;
}

describe('sidebar mesh Git-state batching integration', () => {
  it('fans 36 rows of branch and health reads into one same-tick batch IPC', async () => {
    const rows = Array.from({ length: 36 }, (_, index) => ({
      meshId: index + 1,
      path: `X:/repo-${index + 1}`,
    }));

    render(
      <>
        {rows.map((row) => (
          <Row key={row.meshId} meshId={row.meshId} path={row.path} />
        ))}
      </>,
    );

    const branchPaths = rows.map((row) => row.path);
    const meshIds = rows.map((row) => row.meshId);
    await waitFor(() => expect(mockInvoke).toHaveBeenCalledWith(
      'get_mesh_git_state_batch',
      expect.objectContaining({ branchPaths, meshIds }),
    ));
    expect(mockInvoke.mock.calls.filter((call) => call[0] === 'get_mesh_git_state_batch')).toHaveLength(1);
  });
});
