import { useEffect } from 'react';
import { listen } from '../lib/tauri/eventListen';

export const POOL_COUNT_CHANGED_EVENT = 'pool-count-changed';

export function usePoolChanged(refresh: (meshId: number) => void): void {
  useEffect(() => {
    const unlisten = listen<number>(POOL_COUNT_CHANGED_EVENT, (event) => {
      refresh(event.payload);
    });
    return () => {
      unlisten.then((fn) => fn());
    };
  }, [refresh]);
}
