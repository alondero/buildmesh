import { useCallback, useEffect, useRef, useState } from 'react';
import type { NodeUplink } from '../types/generated/NodeUplink';
import type { UplinkRequest } from '../types/generated/UplinkRequest';
import { isDocumentHidden, onDocumentVisible } from '../lib/documentVisibility';
import { mergeUplink, uplinkRequest, UPLINK_MAX_TURNS, UPLINK_TURNS, type HeldUplink } from '../lib/uplink';

const WORKING_MS = 1_500;
const QUIET_MS = 5_000;

export type UplinkReader = (nodeId: number, request: UplinkRequest, signal: AbortSignal) => Promise<NodeUplink>;

export interface NodeUplinkState {
  uplink: HeldUplink | null;
  error: unknown;
  loadingEarlier: boolean;
  loadEarlier?: () => void;
  refresh: () => void;
}

export function useNodeUplink(nodeId: number, enabled: boolean, moment: string, read: UplinkReader): NodeUplinkState {
  const [state, setState] = useState<{ nodeId: number; uplink: HeldUplink | null; error: unknown }>({ nodeId, uplink: null, error: null });
  const [turns, setTurns] = useState(UPLINK_TURNS);
  const held = useRef<{ nodeId: number; uplink: HeldUplink | null }>({ nodeId, uplink: null });
  const readNow = useRef<(whole?: boolean) => void>(() => undefined);

  useEffect(() => {
    if (held.current.nodeId === nodeId) return;
    held.current = { nodeId, uplink: null };
    setTurns(UPLINK_TURNS);
  }, [nodeId]);

  useEffect(() => {
    if (!enabled) return;
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    let reading = false;
    let again: 'no' | 'yes' | 'whole' = 'no';
    const tick = async (whole = false) => {
      clearTimeout(timer);
      if (controller.signal.aborted || isDocumentHidden()) return;
      if (reading) { again = whole || again === 'whole' ? 'whole' : 'yes'; return; }
      reading = true;
      try {
        const before = held.current.nodeId === nodeId ? held.current.uplink : null;
        const next = await read(nodeId, uplinkRequest(before, turns, whole), controller.signal);
        if (controller.signal.aborted) return;
        const uplink = mergeUplink(before, next, turns);
        held.current = { nodeId, uplink };
        setState({ nodeId, uplink, error: null });
      } catch (error) {
        if (!controller.signal.aborted) setState({ nodeId, uplink: held.current.nodeId === nodeId ? held.current.uplink : null, error });
      } finally {
        reading = false;
        if (!controller.signal.aborted) {
          const queued = again;
          again = 'no';
          if (queued !== 'no') void tick(queued === 'whole');
          else timer = setTimeout(() => void tick(), held.current.uplink?.meta.status === 'running' ? WORKING_MS : QUIET_MS);
        }
      }
    };
    readNow.current = whole => void tick(whole);
    void tick(true);
    const stop = onDocumentVisible(() => void tick());
    return () => {
      controller.abort();
      clearTimeout(timer);
      stop();
      readNow.current = () => undefined;
    };
  }, [nodeId, enabled, turns, read]);

  const lastMoment = useRef(moment);
  useEffect(() => {
    if (lastMoment.current === moment) return;
    lastMoment.current = moment;
    readNow.current(true);
  }, [moment]);

  const current = state.nodeId === nodeId ? state : { uplink: null, error: null };
  const loadEarlier = useCallback(() => setTurns(value => Math.min(value * 2, UPLINK_MAX_TURNS)), []);
  const refresh = useCallback(() => readNow.current(), []);
  return {
    uplink: current.uplink,
    error: current.error,
    loadingEarlier: !!current.uplink && current.uplink.turns !== turns && !current.error,
    loadEarlier: current.uplink?.meta.has_earlier && turns < UPLINK_MAX_TURNS ? loadEarlier : undefined,
    refresh,
  };
}
