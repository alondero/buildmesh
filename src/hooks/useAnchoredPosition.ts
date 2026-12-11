import { useLayoutEffect, type RefObject } from 'react';
import { fitPanelToBounds } from '../lib/overlayLayout';

export interface UseAnchoredPositionOptions {
  align?: 'start' | 'end';
  gap?: number;
  margin?: number;
  constrainToViewport?: boolean;
}

export function useAnchoredPosition(
  triggerRef: RefObject<HTMLElement | null>,
  menuRef: RefObject<HTMLElement | null>,
  open: boolean,
  { align = 'start', gap = 4, margin = 4, constrainToViewport = false }: UseAnchoredPositionOptions = {},
): void {
  useLayoutEffect(() => {
    if (!open) return;
    const trigger = triggerRef.current;
    const menu = menuRef.current;
    if (!trigger || !menu) return;

    let frame: number | null = null;

    const position = () => {
      frame = null;
      const triggerRect = trigger.getBoundingClientRect();
      const menuRect = menu.getBoundingClientRect();
      const triggerHasLayout = triggerRect.width > 0 && triggerRect.height > 0;
      const offscreen = triggerHasLayout && (
        triggerRect.bottom <= 0 ||
        triggerRect.top >= window.innerHeight ||
        triggerRect.right <= 0 ||
        triggerRect.left >= window.innerWidth
      );

      if (offscreen) {
        menu.style.visibility = 'hidden';
        return;
      }

      if (constrainToViewport) {
        const computed = window.getComputedStyle(menu);
        const border = (parseFloat(computed.borderTopWidth) || 0) + (parseFloat(computed.borderBottomWidth) || 0);
        const naturalHeight = menu.scrollHeight + border;

        const preferredLeft = align === 'end' ? triggerRect.right - menuRect.width : triggerRect.left;
        const alternateLeft = align === 'end' ? triggerRect.left : triggerRect.right - menuRect.width;
        const fit = fitPanelToBounds({
          size: { width: menuRect.width, height: naturalHeight },
          preferred: { left: preferredLeft, top: triggerRect.bottom + gap },
          alternate: { left: alternateLeft, bottom: triggerRect.top - gap },
          bounds: { width: window.innerWidth, height: window.innerHeight },
          margin,
        });

        menu.style.visibility = '';
        menu.style.left = `${fit.left}px`;
        menu.style.top = `${fit.top}px`;
        menu.style.maxHeight = `${fit.maxHeight}px`;
        return;
      }

      const maxLeft = Math.max(margin, window.innerWidth - menuRect.width - margin);
      const anchoredLeft = align === 'end'
        ? triggerRect.right - menuRect.width
        : triggerRect.left;
      const left = Math.max(margin, Math.min(anchoredLeft, maxLeft));

      const belowTop = triggerRect.bottom + gap;
      const aboveTop = triggerRect.top - menuRect.height - gap;
      const fitsBelow = belowTop + menuRect.height <= window.innerHeight - margin;
      const fitsAbove = aboveTop >= margin;
      const maxTop = Math.max(margin, window.innerHeight - menuRect.height - margin);
      const top = fitsBelow
        ? belowTop
        : fitsAbove
          ? aboveTop
          : Math.max(margin, Math.min(belowTop, maxTop));

      menu.style.visibility = '';
      menu.style.left = `${left}px`;
      menu.style.top = `${top}px`;
    };

    const schedulePosition = () => {
      if (frame !== null) return;
      frame = window.requestAnimationFrame(position);
    };

    position();
    window.addEventListener('resize', schedulePosition);
    window.addEventListener('scroll', schedulePosition, true);

    const Observer = typeof ResizeObserver === 'undefined' ? null : ResizeObserver;
    const observer = Observer ? new Observer(schedulePosition) : null;
    observer?.observe(trigger);
    observer?.observe(menu);

    return () => {
      window.removeEventListener('resize', schedulePosition);
      window.removeEventListener('scroll', schedulePosition, true);
      if (frame !== null) window.cancelAnimationFrame(frame);
      observer?.disconnect();
      menu.style.visibility = '';
      if (constrainToViewport) {
        menu.style.maxHeight = '';
      }
    };
  }, [align, constrainToViewport, gap, margin, menuRef, open, triggerRef]);
}
