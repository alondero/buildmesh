import { useCallback, useRef, useState } from 'react';
import { formatError } from '../lib/errorUtils';
import { spawnRepositoryRecoveryAgent, type RecoveryAgentChoice } from '../lib/meshSyncRecovery';
import {
  freeBaseBranch,
  restoreMeshToBase,
  type HoldingWorktree,
  type MeshHealth,
} from '../lib/tauri';

export function useMeshRecovery(meshId: number | null, onMutate: () => void) {
  const [restoreInFlight, setRestoreInFlight] = useState(false);
  const [freeInFlight, setFreeInFlight] = useState(false);
  const [spawnInFlight, setSpawnInFlight] = useState(false);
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

  const spawnAgent = useCallback(async (health: MeshHealth, choice?: RecoveryAgentChoice) => {
    if (meshId === null) return;
    if (inFlightRef.current) return;
    inFlightRef.current = true;
    setSpawnInFlight(true);
    setMessage(null);
    try {
      await spawnRepositoryRecoveryAgent(meshId, health, choice);
    } catch (e) {
      setMessage(`Could not start the agent. ${formatError(e)}`);
    } finally {
      setSpawnInFlight(false);
      inFlightRef.current = false;
    }
  }, [meshId]);

  return {
    restore,
    free,
    spawnAgent,
    spawning: spawnInFlight,
    inFlight: restoreInFlight || freeInFlight || spawnInFlight,
    message,
  };
}
