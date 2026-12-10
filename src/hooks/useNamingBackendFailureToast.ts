import { useEffect } from 'react';
import { listen } from '../lib/tauri/eventListen';
import type { NamingBackendFailedPayload } from '../types/generated/NamingBackendFailedPayload';

export type { NamingBackendFailedPayload };

export const NAMING_BACKEND_FAILED_EVENT = 'naming-backend-failed';

export function useNamingBackendFailureToast(
  onFailure: (payload: NamingBackendFailedPayload) => void,
): void {
  useEffect(() => {
    const unlisten = listen<NamingBackendFailedPayload>(
      NAMING_BACKEND_FAILED_EVENT,
      (event) => {
        onFailure(event.payload);
      },
    );
    return () => {
      unlisten.then((fn) => fn());
    };
  }, [onFailure]);
}
