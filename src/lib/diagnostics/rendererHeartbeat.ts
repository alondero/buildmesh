import { sendRendererHeartbeat } from '../tauri/app';
import { isTauriRuntime } from '../tauri/webview';
import type { CompositorLoad } from '../../types/generated/CompositorLoad';

const HEARTBEAT_INTERVAL_MS = 5_000;

export interface RendererHeartbeatOptions {
  onCompositorLoad?: (load: CompositorLoad | null) => void;
}

export function startRendererHeartbeat(options: RendererHeartbeatOptions = {}): () => void {
  if (!isTauriRuntime()) return () => {};

  let pending = false;
  let stopped = false;
  function ping() {
    if (pending || stopped) return;
    const visible = document.visibilityState === 'visible';
    pending = true;
    void sendRendererHeartbeat(visible).catch(() => null).then(load => {
      options.onCompositorLoad?.(load ?? null);
    }).finally(() => {
      pending = false;
      if ((document.visibilityState === 'visible') !== visible) ping();
    });
  }

  document.addEventListener('visibilitychange', ping);
  const interval = setInterval(ping, HEARTBEAT_INTERVAL_MS);
  ping();
  return () => {
    stopped = true;
    clearInterval(interval);
    document.removeEventListener('visibilitychange', ping);
  };
}
