import { useRef } from 'react';
import {
  subscribeGitPathInvalidation,
  type SubscribeGitPathInvalidationOptions,
} from '../lib/pathInvalidatedCache';
import { useAsyncEffect } from './useAsyncEffect';

export function useGitPathInvalidation(
  path: string | null | undefined,
  cb: () => void,
  options?: SubscribeGitPathInvalidationOptions,
): void {
  const cbRef = useRef(cb);
  cbRef.current = cb;
  const optionsRef = useRef(options);
  optionsRef.current = options;

  const extraKey = (options?.extraPaths ?? []).join('\0');
  useAsyncEffect((signal) => {
    if (!path) return;
    const unsubscribe = subscribeGitPathInvalidation(
      path,
      () => {
        if (signal.aborted) return;
        cbRef.current();
      },
      optionsRef.current,
    );
    return () => {
      unsubscribe();
    };
  }, [path, extraKey]);
}
