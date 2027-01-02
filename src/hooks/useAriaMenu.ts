import { useEffect, useLayoutEffect, useRef, type RefObject } from 'react';
import { useEscapeKey } from './useEscapeKey';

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
  mountWithoutScroll?: boolean;
  itemSelector?: string;
  skipDisabled?: boolean;
  submenuContainsFocus?: () => boolean;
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
  mountWithoutScroll = false,
  itemSelector = '[role="menuitem"]',
  skipDisabled = false,
  submenuContainsFocus,
}: UseAriaMenuOptions): void {
  const itemCountRef = useRef(itemCount);
  itemCountRef.current = itemCount;
  const activeIndexRef = useRef(activeIndex);
  activeIndexRef.current = activeIndex;
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;
  const setActiveIndexRef = useRef(setActiveIndex);
  setActiveIndexRef.current = setActiveIndex;
  const initialActiveIndexRef = useRef(initialActiveIndex);
  initialActiveIndexRef.current = initialActiveIndex;
  const submenuContainsFocusRef = useRef(submenuContainsFocus);
  submenuContainsFocusRef.current = submenuContainsFocus;

  useEscapeKey(() => onCloseRef.current(), enabled && closeOnTab);

  useEffect(() => {
    if (!enabled) return;
    const handleKeyDown = (e: KeyboardEvent) => {
      const root = rootRef.current;
      if (!root) return;
      const active = document.activeElement;
      if (!(active instanceof Node) || !root.contains(active)) return;

      const total = itemCountRef.current ?? root.querySelectorAll<HTMLElement>(itemSelector).length;
      if (total === 0) return;
      const currentIndex = () => {
        if (!skipDisabled) return activeIndexRef.current;
        const focused = Array.from(root.querySelectorAll<HTMLElement>(itemSelector)).findIndex((item) => item === active);
        return focused === -1 ? activeIndexRef.current : focused;
      };

      if (!closeOnTab && e.key === 'Escape') {
        e.preventDefault();
        onCloseRef.current();
        return;
      }
      if (closeOnTab && e.key === 'Tab') {
        onCloseRef.current();
        return;
      }
      if (submenuContainsFocusRef.current?.()) return;
      if (e.key === 'ArrowDown') {
        e.preventDefault();
        const next = focusMenuItem(root, (currentIndex() + 1) % total, itemSelector, skipDisabled, 1);
        if (next !== null) setActiveIndexRef.current(next);
        return;
      }
      if (e.key === 'ArrowUp') {
        e.preventDefault();
        const next = focusMenuItem(root, (currentIndex() - 1 + total) % total, itemSelector, skipDisabled, -1);
        if (next !== null) setActiveIndexRef.current(next);
        return;
      }
      if (e.key === 'Home') {
        e.preventDefault();
        const next = focusMenuItem(root, 0, itemSelector, skipDisabled, 1);
        if (next !== null) setActiveIndexRef.current(next);
        return;
      }
      if (e.key === 'End') {
        e.preventDefault();
        const last = total - 1;
        const next = focusMenuItem(root, last, itemSelector, skipDisabled, -1);
        if (next !== null) setActiveIndexRef.current(next);
        return;
      }
    };
    document.addEventListener('keydown', handleKeyDown);
    return () => {
      document.removeEventListener('keydown', handleKeyDown);
    };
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
    const first = focusMenuItem(root, start, itemSelector, skipDisabled, 1, mountWithoutScroll);
    if (first !== null) setActiveIndex(first);
  }, [enabled, focusOnMount, mountWithoutScroll, rootRef, setActiveIndex, itemSelector, skipDisabled]);
}

function focusMenuItem(root: HTMLElement, index: number, itemSelector: string, skipDisabled: boolean, direction: 1 | -1, preventScroll = false): number | null {
  const all = root.querySelectorAll<HTMLElement>(itemSelector);
  if (all.length === 0) return null;
  for (let step = 0; step < all.length; step += 1) {
    const candidateIndex = (index + direction * step + all.length) % all.length;
    const candidate = all[candidateIndex];
    const disabled = candidate instanceof HTMLButtonElement && candidate.disabled;
    if (skipDisabled && (disabled || candidate.getAttribute('aria-disabled') === 'true')) continue;
    candidate.focus({ preventScroll });
    return candidateIndex;
  }
  return null;
}
