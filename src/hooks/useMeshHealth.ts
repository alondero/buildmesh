import { createDualKeyCache } from '../lib/pathInvalidatedCache';
import { usePathInvalidatedQuery } from './usePathInvalidatedQuery';
import { useWorktreeEffectiveDir } from './useWorktreeEffectiveDir';
import { type MeshHealth } from '../lib/tauri';
import { meshGitStateBatcher } from '../lib/meshGitStateBatch';
import { isMeshGitUnavailable } from '../lib/meshFolder';

const healthClient = createDualKeyCache<number, MeshHealth>({
  fetcher: (meshId) => meshGitStateBatcher.meshHealth(meshId),
  name: 'useMeshHealth',
  minRefetchIntervalMs: 5_000,
  stopOnError: isMeshGitUnavailable,
});

export function useMeshHealth(
  meshId: number | null,
  meshPath: string | null,
): { health: MeshHealth | null; refresh: () => void } {
  const effectiveDir = useWorktreeEffectiveDir(meshId);
  const { data, refresh } = usePathInvalidatedQuery(healthClient, meshId, meshPath, {
    refetchOnFocus: true,
    extraPaths: effectiveDir ? [effectiveDir] : undefined,
  });

  return { health: data, refresh };
}
