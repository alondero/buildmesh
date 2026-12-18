import { changedFilesRefetchInterval } from '../lib/changedFilesRefetch';
import { PROBE_TAB_DEFINITIONS } from '../lib/probeContext';
import { createDualKeyCache } from '../lib/pathInvalidatedCache';
import { type ChangedFileList, type GitStatus } from '../lib/tauri';
import type { ChangeSetReview } from '../types/generated/ChangeSetReview';
import { usePathInvalidatedQuery } from './usePathInvalidatedQuery';

const agentChangedFilesClient = createDualKeyCache<number, ChangedFileList>({
  fetcher: nodeId => PROBE_TAB_DEFINITIONS.review.load({ meshId: null, nodeId }, new AbortController().signal),
  name: 'agentChangedFiles',
  minRefetchIntervalMs: 2_000,
  refetchIntervalFor: changedFilesRefetchInterval,
});

export function useAgentChangedFiles(
  nodeId: number | null,
  rootPath: string | null,
): {
  files: GitStatus[];
  total: number;
  truncated: boolean;
  review: ChangeSetReview | null;
  loading: boolean;
  error: Error | null;
  refresh: () => void;
} {
  const { data, loading, error, refresh } = usePathInvalidatedQuery(
    agentChangedFilesClient,
    nodeId,
    rootPath,
  );
  const files = data?.files ?? [];
  const total = data?.total ?? files.length;
  return {
    files,
    total,
    truncated: files.length < total,
    review: data?.review ?? null,
    loading,
    error,
    refresh,
  };
}
