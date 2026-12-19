import { createDualKeyCache } from './pathInvalidatedCache';
import { getGitPruneInfo } from './tauri/git';
import type { GitRepoPruneInfo } from '../types/generated/GitRepoPruneInfo';
import type { ProbeLoadContext } from './probeResource';

export const gitPruneInfoClient = createDualKeyCache<number, GitRepoPruneInfo[]>({
  fetcher: getGitPruneInfo,
  name: 'gitPruneInfo',
});

/**
 * The Probe loader for the Repository destination.
 *
 * Serves from the shared cache when it can, so the destination's own read
 * and this speculative read are the same fetch. A rejection resolves to
 * `null` here — the destination reads the real error from the cache's
 * per-key error slot, so a failure is not silently reported as "no
 * repositories".
 */
export async function readGitPruneInfo({
  meshId,
}: ProbeLoadContext): Promise<GitRepoPruneInfo[] | null> {
  if (meshId == null) return null;
  const cached = gitPruneInfoClient.read(meshId);
  if (cached !== undefined) return cached;
  return gitPruneInfoClient.refresh(meshId);
}
