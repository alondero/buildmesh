import { useCallback, useRef, useState } from 'react';
import { getCurrentWindow } from '@tauri-apps/api/window';
import type { DualKeyClient, PathKeyedClient } from '../lib/pathInvalidatedCache';
import { useAsyncEffect } from './useAsyncEffect';

export interface UsePathInvalidatedQueryResult<V> {
  data: V | null;
  loading: boolean;
  error: Error | null;
  refresh: () => void;
}

export interface UsePathInvalidatedQueryOptions {
  enabled?: boolean;
  refetchOnFocus?: boolean;
  extraPaths?: Array<string | null | undefined>;
}

export function usePathInvalidatedQuery<V>(
  client: PathKeyedClient<V>,
  key: string | null | undefined,
  options?: UsePathInvalidatedQueryOptions,
): UsePathInvalidatedQueryResult<V>;

export function usePathInvalidatedQuery<K, V>(
  client: DualKeyClient<K, V>,
  key: K | null | undefined,
  path: string | null,
  options?: UsePathInvalidatedQueryOptions,
): UsePathInvalidatedQueryResult<V>;

export function usePathInvalidatedQuery(
  client: PathKeyedClient<unknown> | DualKeyClient<unknown, unknown>,
  key: unknown,
  pathOrOptions?: string | null | UsePathInvalidatedQueryOptions,
  options: UsePathInvalidatedQueryOptions = {},
): UsePathInvalidatedQueryResult<unknown> {
  const isDualKey = typeof pathOrOptions === 'string' || pathOrOptions === null;
  const path = (isDualKey ? pathOrOptions : undefined) as string | null | undefined;
  const opts: UsePathInvalidatedQueryOptions = isDualKey
    ? options
    : (pathOrOptions ?? options ?? {});

  const { enabled = true, refetchOnFocus = false, extraPaths } = opts;
  const extraKey = (extraPaths ?? []).join('\0');
  const [data, setData] = useState<unknown>(() => {
    if (key == null) return null;
    const cached = client.read(key as never);
    return cached === undefined ? null : cached;
  });
  const [loading, setLoading] = useState<boolean>(() => {
    if (key == null) return false;
    return client.read(key as never) === undefined;
  });
  const [error, setError] = useState<Error | null>(null);

  const settle = useCallback(
    (pending: Promise<unknown>, fetchKey: unknown, isCurrent: () => boolean) => {
      pending.then((result) => {
        if (!isCurrent()) return;
        const failure = client.lastError(fetchKey as never);
        if (failure === null) setData(result);
        setLoading(false);
        setError(failure);
      });
    },
    [client],
  );

  useAsyncEffect((signal) => {
    if (key == null) {
      setData(null);
      setLoading(false);
      setError(null);
      return;
    }

    if (!enabled) {
      if (signal.aborted) return;
      const cached = client.read(key as never);
      if (signal.aborted) return;
      setData(cached === undefined ? null : cached);
      setLoading(false);
      setError(null);
      return;
    }

    const cached = client.read(key as never);
    if (cached !== undefined) {
      setData(cached);
      setLoading(false);
      setError(null);
      return;
    }

    setLoading(true);
    setError(null);
    setData(null);
    settle(client.refresh(key as never), key, () => !signal.aborted);
  }, [key, client, enabled, settle]);

  useAsyncEffect((signal) => {
    if (key == null) return;
    if (isDualKey && !path) return;
    const onInvalidate = () => {
      if (signal.aborted) return;
      setLoading(true);
      setError(null);
      settle(client.refresh(key as never), key, () => !signal.aborted);
    };
    const unsubscribe = isDualKey
      ? (client as DualKeyClient<unknown, unknown>).subscribeByPath(key, path as string, onInvalidate, extraPaths)
      : (client as PathKeyedClient<unknown>).subscribe(key as string, onInvalidate, extraPaths);
    return () => {
      unsubscribe();
    };
  }, [key, path, client, isDualKey, extraKey, settle]);

  useAsyncEffect((signal) => {
    if (key == null || !refetchOnFocus) return;
    let unlisten: (() => void) | null = null;
    getCurrentWindow()
      .onFocusChanged(({ payload: focused }) => {
        if (!focused || signal.aborted) return;
        const floorMs = client.refetchIntervalMs?.(key as never) ?? 0;
        if (floorMs > 0) {
          const fetchedAt = client.fetchedAt(key as never);
          if (fetchedAt !== undefined && Date.now() - fetchedAt < floorMs) return;
        }
        setLoading(true);
        setError(null);
        settle(client.refresh(key as never), key, () => !signal.aborted);
      })
      .then((fn) => {
        if (signal.aborted) fn();
        else unlisten = fn;
      });
    return () => {
      if (unlisten) unlisten();
    };
  }, [key, client, refetchOnFocus, settle]);

  const keyRef = useRef(key);
  keyRef.current = key;

  const refresh = useCallback(() => {
    if (key == null) return;
    const refreshKey = key;
    client.invalidate(refreshKey as never);
    setLoading(true);
    setError(null);
    settle(client.refresh(refreshKey as never), refreshKey, () => keyRef.current === refreshKey);
  }, [key, client, settle]);

  return { data, loading, error, refresh };
}
