import { changedFilesRefetchInterval } from '../lib/changedFilesRefetch';
import { PROBE_TAB_DEFINITIONS } from '../lib/probeContext';
import { createPathKeyedCache } from '../lib/pathInvalidatedCache';
import { usePathInvalidatedQuery } from './usePathInvalidatedQuery';
import { type ChangedFileList, type GitStatus } from '../lib/tauri';

export const gitStatusClient = createPathKeyedCache<ChangedFileList>({
  fetcher: activePath => PROBE_TAB_DEFINITIONS.files.load({ meshId: null, activePath }, new AbortController().signal),
  name: 'gitStatus',
  minRefetchIntervalMs: 2_000,
  refetchIntervalFor: changedFilesRefetchInterval,
});

export interface ChangedFilesResult {
  files: GitStatus[] | null;
  total: number;
  truncated: boolean;
  loading: boolean;
  error: Error | null;
  stale: boolean;
  refresh: () => void;
}

export function useChangedFiles(rootPath: string | null): ChangedFilesResult {
  const { data, loading, error, refresh } = usePathInvalidatedQuery(
    gitStatusClient,
    rootPath,
  );
  const files = data?.files ?? null;
  const total = data?.total ?? 0;
  return {
    files,
    total,
    truncated: files !== null && files.length < total,
    loading,
    error,
    stale: error !== null && data !== null,
    refresh,
  };
}
