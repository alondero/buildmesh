import { useEffect, useLayoutEffect, useState, type RefObject } from 'react';

export function useResizeWidth(ref: RefObject<HTMLElement | null>): number {
  const [width, setWidth] = useState<number>(Infinity);

  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    const measured = el.getBoundingClientRect().width;
    if (measured > 0) setWidth(measured);
  }, [ref]);

  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    const RO = (globalThis as unknown as { ResizeObserver?: typeof ResizeObserver }).ResizeObserver;
    if (!RO) return;

    const ro = new RO((entries) => {
      const entry = entries[entries.length - 1];
      if (!entry) return;
      setWidth((prev) => {
        const next = entry.contentRect.width;
        return Object.is(prev, next) ? prev : next;
      });
    });
    ro.observe(el);
    return () => {
      ro.disconnect();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps -- `ref` is a `RefObject` whose `.current` is the actual mutable target; we deliberately key on `.current` (above comment) so the ResizeObserver re-attaches if the host swaps the ref. Listing `ref` itself wouldn't work either because the `RefObject` identity is stable.
  }, [ref.current]);

  return width;
}
