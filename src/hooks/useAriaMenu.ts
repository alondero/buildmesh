import { useEffect, useLayoutEffect, useRef, type RefObject } from 'react';

export interface UseAriaMenuOptions {
  rootRef: RefObject<HTMLElement | null>;
  itemCount?: number;
  activeIndex: number;
  setActiveIndex: (next: number) => void;
  onClose: () => void;
  initialActiveIndex?: number;
  closeOnTab?: boolean;
  enabled?: boolean;
  focusOnMount?: boolean;
  itemSelector?: string;
  skipDisabled?: boolean;
}

export function useAriaMenu({
  rootRef,
  itemCount,
  activeIndex,
  setActiveIndex,
  onClose,
  initialActiveIndex,
  closeOnTab = true,
  enabled = true,
  focusOnMount = true,
  itemSelector = '[role="menuitem"]',
  skipDisabled = false,
}: UseAriaMenuOptions): void {
  const itemCountRef = useRef(itemCount);
  itemCountRef.current = itemCount;
  const activeIndexRef = useRef(activeIndex);
  activeIndexRef.current = activeIndex;
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;
  const initialActiveIndexRef = useRef(initialActiveIndex);
  initialActiveIndexRef.current = initialActiveIndex;

  useEffect(() => {
    if (!enabled) return;
    const handleKeyDown = (e: KeyboardEvent) => {
      const root = rootRef.current;
      if (!root) return;
      const active = document.activeElement;
      if (!(active instanceof Node) || !root.contains(active)) return;

      const total = itemCountRef.current ?? root.querySelectorAll<HTMLElement>(itemSelector).length;
      if (total === 0) return;

      if (e.key === 'Escape') {
        e.preventDefault();
        onCloseRef.current();
        return;
      }
      if (closeOnTab && e.key === 'Tab') {
        onCloseRef.current();
        return;
      }
      if (e.key === 'ArrowDown') {
        e.preventDefault();
        const next = focusMenuItem(root, (activeIndexRef.current + 1) % total, itemSelector, skipDisabled, 1);
        if (next !== null) setActiveIndex(next);
        return;
      }
      if (e.key === 'ArrowUp') {
        e.preventDefault();
        const next = focusMenuItem(root, (activeIndexRef.current - 1 + total) % total, itemSelector, skipDisabled, -1);
        if (next !== null) setActiveIndex(next);
        return;
      }
      if (e.key === 'Home') {
        e.preventDefault();
        const next = focusMenuItem(root, 0, itemSelector, skipDisabled, 1);
        if (next !== null) setActiveIndex(next);
        return;
      }
      if (e.key === 'End') {
        e.preventDefault();
        const last = total - 1;
        const next = focusMenuItem(root, last, itemSelector, skipDisabled, -1);
        if (next !== null) setActiveIndex(next);
        return;
      }
    };
    document.addEventListener('keydown', handleKeyDown);
    return () => {
      document.removeEventListener('keydown', handleKeyDown);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps -- `setActiveIndex` is a Zustand setter (stable identity across renders); adding it to the deps would re-bind the listener on every store mutation for no behavioral gain.
  }, [enabled, closeOnTab, rootRef, itemSelector, skipDisabled]);

  useLayoutEffect(() => {
    if (!enabled || !focusOnMount) return;
    const root = rootRef.current;
    if (!root) return;
    const seed = initialActiveIndexRef.current;
    const start =
      seed !== undefined && seed >= 0 && seed < (itemCountRef.current ?? root.querySelectorAll<HTMLElement>(itemSelector).length)
        ? seed
        : 0;
    const first = focusMenuItem(root, start, itemSelector, skipDisabled, 1);
    if (first !== null) setActiveIndex(first);
  }, [enabled, focusOnMount, rootRef, setActiveIndex, itemSelector, skipDisabled]);
}

function focusMenuItem(root: HTMLElement, index: number, itemSelector: string, skipDisabled: boolean, direction: 1 | -1): number | null {
  const all = root.querySelectorAll<HTMLElement>(itemSelector);
  if (all.length === 0) return null;
  for (let step = 0; step < all.length; step += 1) {
    const candidateIndex = (index + direction * step + all.length) % all.length;
    const candidate = all[candidateIndex];
    const disabled = candidate instanceof HTMLButtonElement && candidate.disabled;
    if (skipDisabled && (disabled || candidate.getAttribute('aria-disabled') === 'true')) continue;
    candidate.focus();
    return candidateIndex;
  }
  return null;
}
