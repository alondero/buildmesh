import { useCallback, useRef, useState } from 'react';
import { formatError } from '../lib/errorUtils';
import {
  freeBaseBranch,
  restoreMeshToBase,
  type HoldingWorktree,
} from '../lib/tauri';

export function useMeshRecovery(meshId: number | null, onMutate: () => void) {
  const [restoreInFlight, setRestoreInFlight] = useState(false);
  const [freeInFlight, setFreeInFlight] = useState(false);
  const [message, setMessage] = useState<string | null>(null);

  const inFlightRef = useRef(false);

  const restore = useCallback(async () => {
    if (meshId === null) return;
    if (inFlightRef.current) return;
    inFlightRef.current = true;
    setRestoreInFlight(true);
    setMessage(null);
    try {
      const result = await restoreMeshToBase(meshId);
      setMessage(result.message);
      onMutate();
    } catch (e) {
      setMessage(`Restore error: ${formatError(e)}`);
    } finally {
      setRestoreInFlight(false);
      inFlightRef.current = false;
    }
  }, [meshId, onMutate]);

  const free = useCallback(async (holder: HoldingWorktree) => {
    if (meshId === null) return;
    if (inFlightRef.current) return;
    inFlightRef.current = true;
    setFreeInFlight(true);
    setMessage(null);
    try {
      const result = await freeBaseBranch(meshId, holder.path);
      setMessage(`Freed base branch at ${result.detached_at_sha}`);
      onMutate();
    } catch (e) {
      setMessage(`Free error: ${formatError(e)}`);
    } finally {
      setFreeInFlight(false);
      inFlightRef.current = false;
    }
  }, [meshId, onMutate]);

  return {
    restore,
    free,
    inFlight: restoreInFlight || freeInFlight,
    message,
  };
}
