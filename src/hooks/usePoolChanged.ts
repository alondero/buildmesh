import { useEffect } from 'react';
import { listen } from '../lib/tauri/eventListen';

export const POOL_COUNT_CHANGED_EVENT = 'pool-count-changed';

export function usePoolChanged(refresh: () => void): void {
  useEffect(() => {
    const unlisten = listen(POOL_COUNT_CHANGED_EVENT, () => {
      refresh();
    });
    return () => {
      unlisten.then((fn) => fn());
    };
  }, [refresh]);
}
