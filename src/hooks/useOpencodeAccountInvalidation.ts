import { useEffect } from 'react';
import { listen } from '../lib/tauri/eventListen';

export const OPENCODE_CONSOLE_CHANGED_EVENT = 'opencode-console-changed';

export function useOpencodeAccountInvalidation(refresh: () => void): void {
  useEffect(() => {
    const unlisten = listen(OPENCODE_CONSOLE_CHANGED_EVENT, () => {
      refresh();
    });
    return () => {
      unlisten.then((fn) => fn());
    };
  }, [refresh]);
}
