import { useEffect, type RefObject } from 'react';
import { placeBrowser } from '../../lib/browserTabs';
import { measurePlacement } from './browserPlacement';

const RECHECK_MS = 200;

export function useBrowserPlacement(nodeId: number, viewportRef: RefObject<HTMLElement | null>, shown: boolean): void {
  useEffect(() => {
    const viewport = viewportRef.current;
    if (!viewport || !shown) return;
    let frame = 0;
    const measure = () => {
      frame = 0;
      placeBrowser(nodeId, measurePlacement(viewport));
    };
    const schedule = () => { frame ||= requestAnimationFrame(measure); };
    const resize = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(schedule);
    resize?.observe(viewport);
    const overlays = new MutationObserver(measure);
    overlays.observe(document.body, { childList: true });
    window.addEventListener('resize', schedule);
    window.addEventListener('scroll', schedule, true);
    const recheck = setInterval(measure, RECHECK_MS);
    measure();
    return () => {
      cancelAnimationFrame(frame);
      clearInterval(recheck);
      resize?.disconnect();
      overlays.disconnect();
      window.removeEventListener('resize', schedule);
      window.removeEventListener('scroll', schedule, true);
      placeBrowser(nodeId, null);
    };
  }, [nodeId, shown, viewportRef]);
}
