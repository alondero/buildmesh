import { useCallback, useEffect, useState } from 'react';

export function useResizeWidth<T extends HTMLElement>(): [number, (element: T | null) => void] {
  const [width, setWidth] = useState<number>(Infinity);
  const [element, setElement] = useState<T | null>(null);

  const ref = useCallback((node: T | null) => {
    setElement(node);
    if (!node) return;
    const measured = node.getBoundingClientRect().width;
    if (measured > 0) setWidth(measured);
  }, []);

  useEffect(() => {
    if (!element) return;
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
    ro.observe(element);
    return () => {
      ro.disconnect();
    };
  }, [element]);

  return [width, ref];
}
