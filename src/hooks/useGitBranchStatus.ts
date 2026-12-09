import { createPathKeyedCache } from '../lib/pathInvalidatedCache';
import { usePathInvalidatedQuery } from './usePathInvalidatedQuery';
import { type GitBranchStatus } from '../lib/tauri';
import { meshGitStateBatcher } from '../lib/meshGitStateBatch';

const branchStatusClient = createPathKeyedCache<GitBranchStatus>({
  fetcher: (path) => meshGitStateBatcher.branchStatus(path),
  name: 'gitBranchStatus',
  minRefetchIntervalMs: 3_000,
});

export function useGitBranchStatus(gitPath: string | null): {
  branchStatus: GitBranchStatus | null;
  refresh: () => void;
} {
  const { data, refresh } = usePathInvalidatedQuery(
    branchStatusClient,
    gitPath,
    { refetchOnFocus: true },
  );
  return { branchStatus: data, refresh };
}
