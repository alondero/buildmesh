import { useCallback, useMemo, useState } from 'react';

export interface ToggleSet<T> {
  isExpanded: (key: T) => boolean;
  toggle: (key: T) => void;
  clear: () => void;
  size: number;
}

export function useToggleSet<T = number>(): ToggleSet<T> {
  const [set, setSet] = useState<Set<T>>(() => new Set<T>());

  const isExpanded = useCallback((key: T) => set.has(key), [set]);

  const toggle = useCallback((key: T) => {
    setSet((prev) => {
      const next = new Set(prev);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
  }, []);

  const clear = useCallback(() => {
    setSet(() => new Set<T>());
  }, []);

  return useMemo(
    () => ({
      isExpanded,
      toggle,
      clear,
      size: set.size,
    }),
    [isExpanded, toggle, clear, set],
  );
}