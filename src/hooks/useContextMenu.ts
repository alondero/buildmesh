import { useLayoutEffect, useRef, useState, type MouseEvent, type RefObject } from 'react';
import { dropdownId } from '../lib/dropdownId';
import { useAriaMenu } from './useAriaMenu';
import { useClickOutside } from './useClickOutside';
import { focusWithoutScroll, useSubmenuArrows, type Submenu } from './useSubmenu';

const VIEWPORT_MARGIN = 4;
const MENU_ITEM_SELECTOR =
  ':scope > [role="menuitem"], :scope > [role="presentation"] > [role="menuitem"]';

export interface UseContextMenuOptions {
  surface: string;
  id: number;
  returnFocusRef: RefObject<HTMLElement | null>;
  submenu: Submenu;
  contentKey?: unknown;
}

export function useContextMenu({ surface, id, returnFocusRef, submenu, contentKey }: UseContextMenuOptions) {
  const [position, setPosition] = useState<{ x: number; y: number } | null>(null);
  const [activeIndex, setActiveIndex] = useState(0);
  const menuRef = useRef<HTMLDivElement>(null);
  const isOpen = position !== null;
  const dropdown = dropdownId(surface, id);

  const openAt = (event: MouseEvent) => {
    event.preventDefault();
    submenu.closeSubmenu();
    setPosition({ x: event.clientX, y: event.clientY });
  };

  const close = () => {
    const target = returnFocusRef.current;
    submenu.closeSubmenu();
    setPosition(null);
    requestAnimationFrame(() => focusWithoutScroll(target));
  };

  useClickOutside<string>(isOpen ? dropdown : null, close);

  useAriaMenu({
    rootRef: menuRef,
    itemSelector: MENU_ITEM_SELECTOR,
    activeIndex,
    setActiveIndex,
    onClose: close,
    enabled: isOpen,
    skipDisabled: true,
    preventScroll: true,
    submenuContainsFocus: submenu.submenuContainsFocus,
  });
  useSubmenuArrows({ enabled: isOpen, menuRef, submenu });

  useLayoutEffect(() => {
    const menu = menuRef.current;
    if (!position || !menu) return;
    const x = clampToViewport(position.x, menu.offsetWidth, window.innerWidth);
    const y = clampToViewport(position.y, menu.offsetHeight, window.innerHeight);
    if (x !== position.x || y !== position.y) setPosition({ x, y });
  }, [position, contentKey]);

  return {
    isOpen,
    position,
    menuRef,
    activeIndex,
    setActiveIndex,
    openAt,
    close,
    menuProps: {
      ref: menuRef,
      role: 'menu' as const,
      'data-dropdown-for': dropdown,
      style: { top: position?.y, left: position?.x },
      onMouseDown: (event: MouseEvent) => event.stopPropagation(),
      onContextMenu: (event: MouseEvent) => {
        event.preventDefault();
        event.stopPropagation();
      },
    },
  };
}

function clampToViewport(start: number, size: number, viewport: number): number {
  return Math.max(VIEWPORT_MARGIN, Math.min(start, viewport - size - VIEWPORT_MARGIN));
}
