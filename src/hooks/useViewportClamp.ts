import { useLayoutEffect, type RefObject } from 'react';

export interface UseViewportClampOptions {
  margin?: number;
}

export function useViewportClamp(
  ref: RefObject<HTMLElement | null>,
  deps: ReadonlyArray<unknown>,
  options: UseViewportClampOptions = {},
): void {
  const { margin = 4 } = options;

  useLayoutEffect(() => {
    const menu = ref.current;
    if (!menu) return;
    const rect = menu.getBoundingClientRect();
    const vh = window.innerHeight;
    const overflow = rect.bottom - (vh - margin);
    if (overflow <= 0) return;
    const maxShift = Math.max(0, rect.top - margin);
    const shift = Math.min(overflow, maxShift);
    if (shift <= 0) return;
    menu.style.transform = `translateY(-${shift}px)`;
    return () => {
      menu.style.transform = '';
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, deps);
}
