import { useEffect } from 'react';
import { createDualKeyCache } from '../lib/pathInvalidatedCache';
import { usePathInvalidatedQuery } from './usePathInvalidatedQuery';
import {
  getOpenPrForNode,
  getOpenPrRemoteStateForNode,
  type OpenPr,
  type OpenPrLookup,
  type OpenPrRemoteState,
} from '../lib/tauri';

// Module-level shared client (keyed by nodeId, with a separate git path
// the GIT_CHANGED subscription matches). Multiple `useOpenPr` instances
// for the same nodeId dedup their fetches via the primitive's pending
// map; instances for different nodeIds each have their own cache entry,
// sharing the bus-level GIT_CHANGED subscription.
const NORMAL_REFETCH_INTERVAL_MS = 60_000;
const PERMANENT_NEGATIVE_REFETCH_INTERVAL_MS = 24 * 60 * 60_000;
const REMOTE_REPROBE_INTERVAL_MS = 60_000;

const isPermanentNegativeRemote = (state: OpenPrRemoteState | undefined) =>
  state === 'missing' || state === 'non_github';

const prClient = createDualKeyCache<number, OpenPrLookup>({
  fetcher: getOpenPrForNode,
  name: 'useOpenPr',
  // Every agent file-write fires GIT_CHANGED, but the fetcher is a live
  // GitHub API call — without a freshness window a busy agent burns
  // thousands of requests/hour into the rate limit re-fetching a PR state
  // that changes rarely. 60s caps that at one request per node per minute.
  // Manual `refresh()`/`invalidate()` are not gated, so buildmesh's own
  // spawn / create / merge flows force an immediate re-fetch (issues #780,
  // #1004).
  refetchIntervalFor: (_lastReadMs, lookup) =>
    isPermanentNegativeRemote(lookup?.remote_state)
      ? PERMANENT_NEGATIVE_REFETCH_INTERVAL_MS
      : NORMAL_REFETCH_INTERVAL_MS,
});

/**
 * Hook that fetches the open PR for an agent node's branch, if any.
 *
 * Returns `null` for the common cases (no PR, no auth, not a git repo,
 * branch unborn, non-GitHub origin) — the chip is hidden whenever
 * `pr === null`.
 *
 * Cached per nodeId; auto-refetched on `GIT_CHANGED` for the node's git
 * path. The `refresh()` handle is exposed for manual invalidation, and
 * buildmesh's own PR-state write-paths force a refetch without a mounted
 * hook via `refreshOpenPrByPath` (merge, issue #780) /
 * `invalidateOpenPrForNode` (spawn + Circuit OpenPr completion, issue #1004).
 */
export function useOpenPr(nodeId: number, gitPath: string | null): {
  pr: OpenPr | null;
  loading: boolean;
  refresh: () => void;
} {
  const { data, loading, refresh } = usePathInvalidatedQuery(
    prClient,
    nodeId,
    gitPath,
  );
  const remoteState = data?.remote_state;

  useEffect(() => {
    if (!isPermanentNegativeRemote(remoteState)) return;
    let cancelled = false;
    const probe = () => {
      getOpenPrRemoteStateForNode(nodeId)
        .then((state) => {
          if (!cancelled && state === 'github') refresh();
        })
        .catch(() => undefined);
    };
    const timer = setInterval(probe, REMOTE_REPROBE_INTERVAL_MS);
    return () => {
      cancelled = true;
      clearInterval(timer);
    };
  }, [nodeId, remoteState, refresh]);

  return { pr: data?.pr ?? null, loading, refresh };
}

export function refreshOpenPrByPath(gitPath: string): void {
  prClient.notifyByPath(gitPath);
}

/**
 * One open-PR lookup for a node, through the shared `useOpenPr` cache.
 *
 * Mesh Chat has no PR pill of its own, so its poll calls this to announce a
 * newly created pull request in the mesh room. The lookup reads the shared
 * cache entry first and only refreshes once the freshness window that applies
 * to it has elapsed — one minute normally, one day after a permanent-negative
 * remote (`missing` / `non_github`) — so the room costs no GitHub request
 * while a mounted `useOpenPr` pill is keeping the same entry warm, and the
 * cadence survives a chat remount because the stamp lives on the cache, not
 * in the caller. Concurrent refreshes still dedupe.
 *
 * Resolves `null` when there is no open PR and when the lookup fails; a
 * transient GitHub failure is not a PR state.
 */
export async function lookupOpenPrForNode(nodeId: number): Promise<OpenPr | null> {
  const cached = prClient.read(nodeId);
  const fetchedAt = prClient.fetchedAt(nodeId);
  if (cached !== undefined && fetchedAt !== undefined) {
    const interval = isPermanentNegativeRemote(cached?.remote_state)
      ? PERMANENT_NEGATIVE_REFETCH_INTERVAL_MS
      : NORMAL_REFETCH_INTERVAL_MS;
    if (Date.now() - fetchedAt < interval) return cached?.pr ?? null;
  }
  const lookup = await prClient.refresh(nodeId);
  return lookup?.pr ?? null;
}

/**
 * Same as `refreshOpenPrByPath`, plus an explicit `invalidate(nodeId)` so
 * the node's cache entry is dropped even when no `useOpenPr` instance for
 * it is currently mounted (`notifyByPath` only reaches live subscribers, so
 * on its own it would leave a stale entry to be served — freshness stamp
 * intact — the next time the header mounts).
 *
 * Callers go through `invalidateNodeCaches` — see that module for why a
 * fresh spawn and a completed Circuit OpenPr action both need this.
 */
export function invalidateOpenPrForNode(nodeId: number, gitPath: string): void {
  prClient.invalidate(nodeId);
  prClient.notifyByPath(gitPath);
}
