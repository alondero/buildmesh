import { getCurrentWebview } from '@tauri-apps/api/webview';
import { terminalManager } from '../components/Terminal/Terminal';
import { useUIStore } from '../stores/uiStore';
import { dropTargetFor, nodeIdFromPoint, pasteDropPaths } from '../lib/fileDropPaste';
import { useAsyncEffect } from './useAsyncEffect';

export function useFileDropToTerminal(): void {
  useAsyncEffect((signal) => {
    let unlisten: (() => void) | null = null;
    const setDragTargetNodeId = useUIStore.getState().setDragTargetNodeId;

    const toNodeId = (pos: { x: number; y: number }): number | null => {
      const ratio = window.devicePixelRatio || 1;
      return nodeIdFromPoint(pos.x / ratio, pos.y / ratio);
    };

    getCurrentWebview()
      .onDragDropEvent((event) => {
        const payload = event.payload;

        if (payload.type === 'leave') {
          setDragTargetNodeId(null);
          return;
        }

        if (payload.type === 'enter' || payload.type === 'over') {
          setDragTargetNodeId(toNodeId(payload.position));
          return;
        }

        setDragTargetNodeId(null);
        const nodeId = toNodeId(payload.position);
        if (nodeId === null || payload.paths.length === 0) return;
        const target = dropTargetFor(nodeId) ?? terminalManager.getInstance(nodeId)?.term;
        if (!target) return;
        pasteDropPaths(target, payload.paths).catch((err) =>
          console.error('[useFileDropToTerminal] paste failed:', err),
        );
      })
      .then((fn) => {
        if (signal.aborted) fn();
        else unlisten = fn;
      })
      .catch((err) => console.error('[useFileDropToTerminal] listener setup failed:', err));

    return () => {
      unlisten?.();
      setDragTargetNodeId(null);
    };
  }, []);
}
