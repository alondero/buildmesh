import { useEffect, useState } from 'react';
import { getWorktreeDirectoryConfig } from '../lib/tauri';
import {
  concernsMesh,
  subscribeWorktreeDirectoryChanges,
} from '../lib/streams/worktreeDirectoryStream';
import { useAsyncEffect } from './useAsyncEffect';

export function useWorktreeEffectiveDir(meshId: number | null): string | null {
  const [effective, setEffective] = useState<string | null>(null);

  useAsyncEffect(
    (signal) => {
      if (meshId === null) {
        setEffective(null);
        return;
      }
      getWorktreeDirectoryConfig(meshId)
        .then((cfg) => {
          if (!signal.aborted) setEffective(cfg.effective_directory);
        })
        .catch(() => {
          if (!signal.aborted) setEffective(null);
        });
    },
    [meshId],
  );

  useEffect(() => {
    if (meshId === null) return;
    let cancelled = false;
    const release = subscribeWorktreeDirectoryChanges((change) => {
      if (!concernsMesh(change, meshId)) return;
      getWorktreeDirectoryConfig(meshId)
        .then((cfg) => {
          if (!cancelled) setEffective(cfg.effective_directory);
        })
        .catch(() => {
          if (!cancelled) setEffective(null);
        });
    });
    return () => {
      cancelled = true;
      release();
    };
  }, [meshId]);

  return effective;
}
