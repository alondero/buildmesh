import { useLayoutEffect, type RefObject } from 'react';

export interface UseViewportClampOptions {
  margin?: number;
}

export function useViewportClamp(
  ref: RefObject<HTMLElement | null>,
  options: UseViewportClampOptions = {},
): void {
  const { margin = 4 } = options;

  useLayoutEffect(() => {
    const menu = ref.current;
    if (!menu) return;

    const clamp = () => {
      menu.style.translate = '';
      const rect = menu.getBoundingClientRect();
      const vh = window.innerHeight;
      const overflow = rect.bottom - (vh - margin);
      if (overflow <= 0) return;
      const maxShift = Math.max(0, rect.top - margin);
      const shift = Math.min(overflow, maxShift);
      if (shift <= 0) return;
      menu.style.translate = `0px -${shift}px`;
    };

    clamp();
    window.addEventListener('resize', clamp);
    const Observer = typeof ResizeObserver === 'undefined' ? null : ResizeObserver;
    const observer = Observer ? new Observer(clamp) : null;
    observer?.observe(menu);

    return () => {
      window.removeEventListener('resize', clamp);
      observer?.disconnect();
      menu.style.translate = '';
    };
  }, [margin, ref]);
}
