import { useEffect } from 'react';
import { useUpdaterStore, type UpdateCheckApi } from '../stores/updaterStore';

export type { UpdatePhase } from '../stores/updaterStore';

export function useUpdateCheck(): UpdateCheckApi {
  const state = useUpdaterStore((s) => s.phase);
  const enabled = useUpdaterStore((s) => s.enabled);
  const installProgressHidden = useUpdaterStore(
    (s) =>
      (s.phase.kind === 'downloading' || s.phase.kind === 'installing') &&
      s.hiddenInstallSeq === s.seq,
  );

  useEffect(() => {
    void useUpdaterStore.getState().startEnabledCheck();
    void useUpdaterStore.getState().startQuietCheck();
  }, []);

  const api = useUpdaterStore.getState();

  return {
    state,
    enabled,
    installProgressHidden,
    check: api.check,
    install: api.install,
    installNow: api.installNow,
    installWhenIdle: api.installWhenIdle,
    retry: api.retry,
    restart: api.restart,
    hideInstallProgress: api.hideInstallProgress,
    dismiss: api.dismiss,
  };
}