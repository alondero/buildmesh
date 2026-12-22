import { useCallback, useEffect, useLayoutEffect, useRef, useState, type RefObject } from 'react';

export function focusWithoutScroll(el: HTMLElement | null | undefined) {
  el?.focus({ preventScroll: true });
}

const SUBMENU_ITEM_SELECTOR = 'button[role="menuitem"]';

function liveItems(container: HTMLElement | null): HTMLButtonElement[] {
  if (!container) return [];
  return Array.from(container.querySelectorAll<HTMLButtonElement>(SUBMENU_ITEM_SELECTOR));
}

export interface UseSubmenuOptions {
  disabled: boolean;
  itemCount: number;
  closeDelay?: number;
}

export function useSubmenu(opts: UseSubmenuOptions) {
  const { disabled, itemCount, closeDelay = 120 } = opts;
  const [submenuOpen, setSubmenuOpen] = useState(false);
  const submenuRef = useRef<HTMLDivElement | null>(null);
  const focusOnOpenRef = useRef(false);
  const openRef = useRef(submenuOpen);
  openRef.current = submenuOpen;
  const armRef = useRef(false);
  const closeTimerRef = useRef<number | null>(null);

  useLayoutEffect(() => {
    if (submenuOpen && focusOnOpenRef.current) {
      focusOnOpenRef.current = false;
      focusWithoutScroll(liveItems(submenuRef.current)[0]);
    }
  }, [submenuOpen]);

  const cancelPendingClose = useCallback(() => {
    if (closeTimerRef.current !== null) {
      window.clearTimeout(closeTimerRef.current);
      closeTimerRef.current = null;
    }
  }, []);

  const armCloseOnLeave = useCallback(() => {
    cancelPendingClose();
    if (closeDelay <= 0) {
      armRef.current = false;
      setSubmenuOpen(false);
      return;
    }
    closeTimerRef.current = window.setTimeout(() => {
      closeTimerRef.current = null;
      armRef.current = false;
      setSubmenuOpen(false);
    }, closeDelay);
  }, [cancelPendingClose, closeDelay]);

  const closeSubmenu = useCallback(() => {
    cancelPendingClose();
    armRef.current = false;
    setSubmenuOpen(false);
  }, [cancelPendingClose]);

  useEffect(() => cancelPendingClose, [cancelPendingClose]);

  const onPointerOver = useCallback(() => {
    armRef.current = true;
  }, []);

  const onMouseEnter = useCallback(() => {
    cancelPendingClose();
    if (armRef.current && !disabled) {
      setSubmenuOpen(true);
    }
  }, [cancelPendingClose, disabled]);

  const onMouseLeave = useCallback(() => {
    armRef.current = false;
    armCloseOnLeave();
  }, [armCloseOnLeave]);

  const openSubmenuViaKeyboard = useCallback(() => {
    if (disabled || itemCount === 0) return;
    cancelPendingClose();
    if (openRef.current) {
      focusWithoutScroll(liveItems(submenuRef.current)[0]);
      return;
    }
    focusOnOpenRef.current = true;
    setSubmenuOpen(true);
  }, [cancelPendingClose, disabled, itemCount]);

  const isSubmenuOpen = useCallback((): boolean => openRef.current, []);

  const stepSubmenuFocus = useCallback((dir: 1 | -1) => {
    const items = liveItems(submenuRef.current);
    if (items.length === 0) return;
    const current = items.findIndex((el) => el === document.activeElement);
    const next =
      current === -1
        ? dir === 1
          ? 0
          : items.length - 1
        : (current + dir + items.length) % items.length;
    focusWithoutScroll(items[next]);
  }, []);

  const submenuContainsFocus = useCallback((): boolean => {
    const container = submenuRef.current;
    const active = document.activeElement;
    return !!container && active instanceof Node && container.contains(active);
  }, []);

  return {
    submenuOpen,
    setSubmenuOpen,
    closeSubmenu,
    isSubmenuOpen,
    openSubmenuViaKeyboard,
    submenuRef,
    stepSubmenuFocus,
    submenuContainsFocus,
    onPointerOver,
    onMouseEnter,
    onMouseLeave,
  };
}

export type Submenu = ReturnType<typeof useSubmenu>;

export function useSubmenuArrows({
  enabled,
  menuRef,
  submenu,
}: {
  enabled: boolean;
  menuRef: RefObject<HTMLElement | null>;
  submenu: Submenu;
}): void {
  const { submenuContainsFocus, openSubmenuViaKeyboard, isSubmenuOpen, closeSubmenu } = submenu;

  useEffect(() => {
    if (!enabled) return;
    const onKeyDown = (event: KeyboardEvent) => {
      const menu = menuRef.current;
      const active = document.activeElement;
      if (!menu || !active || !menu.contains(active)) return;
      const trigger = menu.querySelector<HTMLElement>('[aria-haspopup]');
      if (event.key === 'ArrowRight' && active === trigger) {
        event.preventDefault();
        openSubmenuViaKeyboard();
      } else if (event.key === 'ArrowLeft' && (submenuContainsFocus() || isSubmenuOpen())) {
        event.preventDefault();
        closeSubmenu();
        focusWithoutScroll(trigger);
      }
    };
    document.addEventListener('keydown', onKeyDown);
    return () => document.removeEventListener('keydown', onKeyDown);
  }, [enabled, menuRef, submenuContainsFocus, openSubmenuViaKeyboard, isSubmenuOpen, closeSubmenu]);
}
