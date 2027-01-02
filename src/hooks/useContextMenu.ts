import { useEffect, useLayoutEffect, useRef, useState, type MouseEvent, type RefObject } from 'react';
import { dropdownId } from '../lib/dropdownId';
import { useAriaMenu } from './useAriaMenu';
import { useClickOutside } from './useClickOutside';
import { focusWithoutScroll, useSubmenu, useSubmenuArrows, type Submenu } from './useSubmenu';

const VIEWPORT_MARGIN = 4;
const MENU_ITEM_SELECTOR =
  ':scope > [role="menuitem"], :scope > [role="presentation"] > [role="menuitem"]';

export interface UseContextMenuOptions {
  surface: string;
  id: number;
  returnFocusRef: RefObject<HTMLElement | null>;
  submenu?: Submenu;
  contentKey?: unknown;
}

export function useContextMenu({ surface, id, returnFocusRef, submenu: ownSubmenu, contentKey }: UseContextMenuOptions) {
  const noSubmenu = useSubmenu({ disabled: true, itemCount: 0 });
  const submenu = ownSubmenu ?? noSubmenu;
  const [pointer, setPointer] = useState<{ x: number; y: number } | null>(null);
  const [activeIndex, setActiveIndex] = useState(0);
  const menuRef = useRef<HTMLDivElement>(null);
  const isOpen = pointer !== null;
  const dropdown = dropdownId(surface, id);

  const openAt = (event: Pick<MouseEvent, 'preventDefault' | 'clientX' | 'clientY'>) => {
    event.preventDefault();
    submenu.closeSubmenu();
    setPointer({ x: event.clientX, y: event.clientY });
  };

  const close = ({ returnFocus = true }: { returnFocus?: boolean } = {}) => {
    const target = returnFocusRef.current;
    submenu.closeSubmenu();
    setPointer(null);
    if (returnFocus) requestAnimationFrame(() => focusWithoutScroll(target));
  };

  const dismiss = () => {
    const target = returnFocusRef.current;
    submenu.closeSubmenu();
    setPointer(null);
    requestAnimationFrame(() => {
      if (!document.activeElement || document.activeElement === document.body) focusWithoutScroll(target);
    });
  };
  const dismissRef = useRef(dismiss);
  dismissRef.current = dismiss;

  useClickOutside<string>(isOpen ? dropdown : null, dismiss);

  useEffect(() => {
    if (!isOpen) return;
    const onDismiss = () => dismissRef.current();
    const onWheel = (event: WheelEvent) => {
      if (event.target instanceof Element && event.target.closest(`[data-dropdown-for="${dropdown}"]`)) return;
      onDismiss();
    };
    window.addEventListener('blur', onDismiss);
    window.addEventListener('resize', onDismiss);
    window.addEventListener('wheel', onWheel, { capture: true, passive: true });
    return () => {
      window.removeEventListener('blur', onDismiss);
      window.removeEventListener('resize', onDismiss);
      window.removeEventListener('wheel', onWheel, { capture: true });
    };
  }, [isOpen, dropdown]);

  useAriaMenu({
    rootRef: menuRef,
    itemSelector: MENU_ITEM_SELECTOR,
    activeIndex,
    setActiveIndex,
    onClose: close,
    enabled: isOpen,
    skipDisabled: true,
    submenuContainsFocus: submenu.submenuContainsFocus,
  });
  useSubmenuArrows({ enabled: isOpen, menuRef, submenu });

  useLayoutEffect(() => {
    const menu = menuRef.current;
    if (!pointer || !menu) return;
    menu.style.left = `${placeFromPointer(pointer.x, menu.offsetWidth, window.innerWidth)}px`;
    menu.style.top = `${placeFromPointer(pointer.y, menu.offsetHeight, window.innerHeight)}px`;
  }, [pointer, contentKey]);

  return {
    isOpen,
    menuRef,
    activeIndex,
    setActiveIndex,
    openAt,
    close,
    menuProps: {
      ref: menuRef,
      role: 'menu' as const,
      'data-dropdown-for': dropdown,
      style: {
        top: pointer?.y,
        left: pointer?.x,
        maxHeight: `calc(100vh - ${2 * VIEWPORT_MARGIN}px)`,
        overflowY: 'auto' as const,
      },
      onMouseDown: (event: MouseEvent) => event.stopPropagation(),
      onMouseMove: (event: MouseEvent) => {
        if (submenu.isSubmenuOpen()) return;
        const row = event.target instanceof Element ? event.target.closest<HTMLElement>('[role="menuitem"]') : null;
        const isOwnRow = row !== null && Array.from(menuRef.current?.querySelectorAll(MENU_ITEM_SELECTOR) ?? []).includes(row);
        if (isOwnRow && document.activeElement !== row) focusWithoutScroll(row);
      },
      onContextMenu: (event: MouseEvent) => {
        event.preventDefault();
        event.stopPropagation();
      },
    },
  };
}

function placeFromPointer(pointer: number, size: number, viewport: number): number {
  const last = viewport - size - VIEWPORT_MARGIN;
  if (pointer <= last) return Math.max(VIEWPORT_MARGIN, pointer);
  const flipped = pointer - size;
  return Math.max(VIEWPORT_MARGIN, flipped >= VIEWPORT_MARGIN ? Math.min(flipped, last) : last);
}
