import { useMemo } from 'react';
import { gitPruneInfoClient } from '../lib/gitPruneInfo';
import { usePathInvalidatedQuery } from './usePathInvalidatedQuery';
import type { GitRepoPruneInfo } from '../types/generated/GitRepoPruneInfo';

export interface UseGitPruneInfoResult {
  repos: GitRepoPruneInfo[];
  loading: boolean;
  error: Error | null;
  refresh: () => void;
  mergeScanTruncated: boolean;
}

export function useGitPruneInfo(
  meshId: number | null,
  meshPath: string | null,
): UseGitPruneInfoResult {
  const { data, loading, error, refresh } = usePathInvalidatedQuery(
    gitPruneInfoClient,
    meshId,
    meshPath,
  );
  const repos = useMemo(() => data ?? [], [data]);
  const mergeScanTruncated = useMemo(
    () => repos.some(repo => repo.merge_scan_truncated),
    [repos],
  );
  return { repos, loading, error, refresh, mergeScanTruncated };
}
