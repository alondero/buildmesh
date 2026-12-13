import { useEffect } from 'react';
import { createDualKeyCache } from '../lib/pathInvalidatedCache';
import { isDocumentHidden, onDocumentVisible } from '../lib/documentVisibility';
import { usePathInvalidatedQuery } from './usePathInvalidatedQuery';
import {
  getOpenPrForNode,
  getOpenPrRemoteStateForNode,
  type OpenPr,
  type OpenPrLookup,
  type OpenPrRemoteState,
} from '../lib/tauri';

const NORMAL_REFETCH_INTERVAL_MS = 60_000;
const PERMANENT_NEGATIVE_REFETCH_INTERVAL_MS = 24 * 60 * 60_000;
const REMOTE_REPROBE_INTERVAL_MS = 60_000;

const isPermanentNegativeRemote = (state: OpenPrRemoteState | undefined) =>
  state === 'missing' || state === 'non_github';

const prClient = createDualKeyCache<number, OpenPrLookup>({
  fetcher: getOpenPrForNode,
  name: 'useOpenPr',
  refetchIntervalFor: (_lastReadMs, lookup) =>
    isPermanentNegativeRemote(lookup?.remote_state)
      ? PERMANENT_NEGATIVE_REFETCH_INTERVAL_MS
      : NORMAL_REFETCH_INTERVAL_MS,
});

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
      if (cancelled || isDocumentHidden()) return;
      getOpenPrRemoteStateForNode(nodeId)
        .then((state) => {
          if (!cancelled && state === 'github') refresh();
        })
        .catch(() => undefined);
    };
    const timer = setInterval(probe, REMOTE_REPROBE_INTERVAL_MS);
    const resumeVisible = onDocumentVisible(probe);
    return () => {
      cancelled = true;
      clearInterval(timer);
      resumeVisible();
    };
  }, [nodeId, remoteState, refresh]);

  return { pr: data?.pr ?? null, loading, refresh };
}

export function refreshOpenPrByPath(gitPath: string): void {
  prClient.notifyByPath(gitPath);
}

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

export function invalidateOpenPrForNode(nodeId: number, gitPath: string): void {
  prClient.invalidate(nodeId);
  prClient.notifyByPath(gitPath);
}
