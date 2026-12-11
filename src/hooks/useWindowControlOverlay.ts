import { useEffect, useRef, useState } from 'react';
import { listen } from '../lib/tauri/eventListen';
import { isWindows } from '../lib/platform';
import { setTitlebarMaximizeMetrics } from '../lib/tauri';

export const WINDOW_CONTROL_OVERLAY_EVENTS = {
  hover: 'titlebar-overlay:hover',
  leave: 'titlebar-overlay:leave',
  press: 'titlebar-overlay:press',
  release: 'titlebar-overlay:release',
  click: 'titlebar-overlay:click',
} as const;

export function useWindowControlOverlay(
  maximizeButtonRef: React.RefObject<HTMLButtonElement | null>,
  onToggleMaximize: () => void,
) {
  const [hovered, setHovered] = useState(false);
  const [pressed, setPressed] = useState(false);

  const toggle = useRef(onToggleMaximize);
  useEffect(() => {
    toggle.current = onToggleMaximize;
  }, [onToggleMaximize]);

  useEffect(() => {
    if (!isWindows) return;

    let disposed = false;
    let frame = 0;
    const unlisteners: Array<() => void> = [];

    const reportMetrics = () => {
      const button = maximizeButtonRef.current;
      if (!button) return;
      const rect = button.getBoundingClientRect();
      if (rect.width <= 0 || rect.height <= 0) return;
      const viewportRight = document.documentElement.getBoundingClientRect().right;
      if (viewportRight <= 0) return;
      setTitlebarMaximizeMetrics({
        rightInset: viewportRight - rect.right,
        top: rect.top,
        width: rect.width,
        height: rect.height,
      }).catch(() => {
      });
    };

    const onResize = () => {
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(reportMetrics);
    };

    const setup = async () => {
      try {
        const handlers: Array<[string, () => void]> = [
          [WINDOW_CONTROL_OVERLAY_EVENTS.hover, () => setHovered(true)],
          [
            WINDOW_CONTROL_OVERLAY_EVENTS.leave,
            () => {
              setHovered(false);
              setPressed(false);
            },
          ],
          [WINDOW_CONTROL_OVERLAY_EVENTS.press, () => setPressed(true)],
          [WINDOW_CONTROL_OVERLAY_EVENTS.release, () => setPressed(false)],
          [WINDOW_CONTROL_OVERLAY_EVENTS.click, () => toggle.current()],
        ];

        for (const [event, handler] of handlers) {
          const unlisten = await listen(event, handler);
          if (disposed) {
            unlisten();
            return;
          }
          unlisteners.push(unlisten);
        }

        window.addEventListener('resize', onResize);
        frame = requestAnimationFrame(reportMetrics);
      } catch (e) {
        console.warn('Failed to set up the window-control snap overlay:', e);
      }
    };

    void setup();

    return () => {
      disposed = true;
      cancelAnimationFrame(frame);
      window.removeEventListener('resize', onResize);
      for (const unlisten of unlisteners) unlisten();
    };
  }, [maximizeButtonRef]);

  return { hovered, pressed };
}
