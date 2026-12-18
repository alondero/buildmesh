import { createDualKeyCache } from '../lib/pathInvalidatedCache';
import { usePathInvalidatedQuery } from './usePathInvalidatedQuery';
import { useWorktreeEffectiveDir } from './useWorktreeEffectiveDir';
import { getMeshOverlapReport, type MeshOverlapReport } from '../lib/tauri/git';
import { isMeshOverlapReport } from '../lib/meshOverlap';
import { isMeshGitUnavailable } from '../lib/meshFolder';

const overlapClient = createDualKeyCache<number, MeshOverlapReport>({
  fetcher: getMeshOverlapReport,
  name: 'useMeshOverlapReport',
  minRefetchIntervalMs: 5_000,
  stopOnError: isMeshGitUnavailable,
});

export function useMeshOverlapReport(
  meshId: number | null,
  meshPath: string | null,
): {
  report: MeshOverlapReport | null;
  loading: boolean;
  error: Error | null;
  refresh: () => void;
} {
  const effectiveDir = useWorktreeEffectiveDir(meshId);
  const { data, loading, error, refresh } = usePathInvalidatedQuery(
    overlapClient,
    meshId,
    meshPath,
    {
      refetchOnFocus: true,
      extraPaths: effectiveDir ? [effectiveDir] : undefined,
    },
  );
  return {
    report: isMeshOverlapReport(data) ? data : null,
    loading,
    error,
    refresh,
  };
}
