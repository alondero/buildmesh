import { changedFilesRefetchInterval } from '../lib/changedFilesRefetch';
import { PROBE_TAB_DEFINITIONS } from '../lib/probeContext';
import { createDualKeyCache } from '../lib/pathInvalidatedCache';
import { type ChangedFileList, type GitStatus } from '../lib/tauri';
import { usePathInvalidatedQuery } from './usePathInvalidatedQuery';

// Agent Changes is keyed by node id, but GIT_CHANGED events arrive with the
// node's working-directory path. The dual-key cache keeps the list shared
// across consumers while subscribing to the correct path for invalidation.
const agentChangedFilesClient = createDualKeyCache<number, ChangedFileList>({
  fetcher: nodeId => PROBE_TAB_DEFINITIONS.review.load({ meshId: null, nodeId }, new AbortController().signal),
  name: 'agentChangedFiles',
  // A busy agent can emit several file events per second. The list is cheap
  // compared with a rendered diff, but it still only needs to converge once
  // per edit burst rather than start one git walk per event.
  minRefetchIntervalMs: 2_000,
  refetchIntervalFor: changedFilesRefetchInterval,
});

/**
 * Files changed by an Agent Node since its Base Ref. This deliberately does
 * not fetch diff hunks; those are loaded lazily by the centre diff overlay
 * after a row is clicked.
 */
export function useAgentChangedFiles(
  nodeId: number | null,
  rootPath: string | null,
): {
  files: GitStatus[];
  total: number;
  truncated: boolean;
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
    loading,
    error,
    refresh,
  };
}
