import { useEffect, type RefObject } from 'react';
import { placeBrowser } from '../../lib/browserTabs';
import { measurePlacement, TOOLTIPS } from './browserPlacement';

const RECHECK_MS = 200;

export function useBrowserPlacement(nodeId: number, viewportRef: RefObject<HTMLElement | null>, shown: boolean): void {
  useEffect(() => {
    const viewport = viewportRef.current;
    if (!viewport || !shown) return;
    let frame = 0;
    const overlays = new MutationObserver(() => measure());
    const measure = () => {
      frame = 0;
      for (const tooltip of document.querySelectorAll(TOOLTIPS)) {
        overlays.observe(tooltip, { attributes: true, attributeFilter: ['style'] });
      }
      placeBrowser(nodeId, measurePlacement(viewport));
    };
    const schedule = () => { frame ||= requestAnimationFrame(measure); };
    const resize = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(schedule);
    resize?.observe(viewport);
    overlays.observe(document.body, { childList: true });
    window.addEventListener('resize', schedule);
    window.addEventListener('scroll', schedule, true);
    window.addEventListener('animationend', schedule, true);
    const recheck = setInterval(measure, RECHECK_MS);
    measure();
    return () => {
      cancelAnimationFrame(frame);
      clearInterval(recheck);
      resize?.disconnect();
      overlays.disconnect();
      window.removeEventListener('resize', schedule);
      window.removeEventListener('scroll', schedule, true);
      window.removeEventListener('animationend', schedule, true);
      placeBrowser(nodeId, null);
    };
  }, [nodeId, shown, viewportRef]);
}
