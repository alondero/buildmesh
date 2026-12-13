import { createPathKeyedCache } from '../lib/pathInvalidatedCache';
import { usePathInvalidatedQuery } from './usePathInvalidatedQuery';
import { getGitSummary, type GitSummary } from '../lib/tauri';
import { isMeshGitUnavailable } from '../lib/meshFolder';

const summaryClient = createPathKeyedCache<GitSummary>({
  fetcher: getGitSummary,
  name: 'useGitSummary',
  minRefetchIntervalMs: 2_000,
  stopOnError: isMeshGitUnavailable,
});

export interface GitSummaryResult {
  summary: GitSummary | null;
  loading: boolean;
  error: Error | null;
  unavailable: boolean;
  stale: boolean;
  refresh: () => void;
}

export interface UseGitSummaryOptions {
  starting?: boolean;
}

export function useGitSummary(gitPath: string | null, options?: UseGitSummaryOptions): GitSummaryResult {
  const effectivePath = options?.starting ? null : gitPath;
  const { data, loading, error, refresh } = usePathInvalidatedQuery(
    summaryClient,
    effectivePath,
  );
  const summary = data && data.total > 0 ? data : null;
  const broken = error !== null;
  return {
    summary,
    loading,
    error,
    unavailable: broken && summary === null,
    stale: broken && summary !== null,
    refresh,
  };
}

export function invalidateGitSummaryForPath(gitPath: string): void {
  summaryClient.invalidate(gitPath);
  summaryClient.notifyByPath(gitPath);
}
