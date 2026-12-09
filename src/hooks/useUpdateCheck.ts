import { useEffect } from 'react';
import { useUpdaterStore, type UpdateCheckApi } from '../stores/updaterStore';

export type { UpdatePhase } from '../stores/updaterStore';

export function useUpdateCheck(): UpdateCheckApi {
  const state = useUpdaterStore((s) => s.phase);
  const enabled = useUpdaterStore((s) => s.enabled);

  useEffect(() => {
    void useUpdaterStore.getState().startEnabledCheck();
    void useUpdaterStore.getState().startQuietCheck();
  }, []);

  const api = useUpdaterStore.getState();

  return {
    state,
    enabled,
    check: api.check,
    install: api.install,
    retry: api.retry,
    restart: api.restart,
    cancelInstall: api.cancelInstall,
    dismiss: api.dismiss,
  };
}