import { useState } from 'react';
import {
  getMeshGitStatic,
  type GitStatus,
} from '../lib/tauri';
import { usePathInvalidatedQuery } from './usePathInvalidatedQuery';
import { useAsyncEffect } from './useAsyncEffect';
import { gitStatusClient } from './useChangedFiles';

export interface MeshGitStatus {
  files: GitStatus[];
  total: number;
  truncated: boolean;
  isGitRepo: boolean;
  isAuthenticated: boolean;
  defaultBranch: string;
  loading: boolean;
  refresh: () => void;
}

export function useMeshGitStatus(meshPath: string | null): MeshGitStatus | null {
  const [isGitRepo, setIsGitRepo] = useState<boolean | null>(null);
  const [isAuthenticated, setIsAuthenticated] = useState<boolean>(false);
  const [defaultBranch, setDefaultBranch] = useState<string>('main');

  const { data: files, loading, error, refresh } = usePathInvalidatedQuery(
    gitStatusClient,
    meshPath,
    { enabled: false },
  );

  useAsyncEffect((signal) => {
    if (!meshPath) return;
    setIsGitRepo(null);
    setIsAuthenticated(false);
    setDefaultBranch('main');
    (async () => {
      try {
        const snap = await getMeshGitStatic(meshPath);
        if (signal.aborted) return;
        if (!snap.is_git_repo) {
          setIsGitRepo(false);
          return;
        }
        setIsGitRepo(true);
        setIsAuthenticated(snap.is_gh_authenticated);
        setDefaultBranch(snap.default_branch);
        refresh();
      } catch {
        if (!signal.aborted) setIsGitRepo(false);
      }
    })();
  }, [meshPath, refresh]);

  if (isGitRepo === null) return null;
  if (isGitRepo === false) return null;
  if (error !== null) return null;

  return {
    files: files?.files ?? [],
    total: files?.total ?? 0,
    truncated: (files?.files.length ?? 0) < (files?.total ?? 0),
    isGitRepo,
    isAuthenticated,
    defaultBranch,
    loading,
    refresh,
  };
}
