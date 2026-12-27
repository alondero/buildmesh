import { useEffect, useRef } from 'react';

export function useClickOutside<T>(
  open: T | null,
  onClose: () => void,
  attributeName: string = 'data-dropdown-for',
): void {
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;

  useEffect(() => {
    if (open === null) return;
    const selector = `[${attributeName}="${String(open)}"]`;
    const handler = (event: MouseEvent) => {
      const target = event.target as HTMLElement | null;
      if (target?.closest(selector)) return;
      onCloseRef.current();
    };
    document.addEventListener('mousedown', handler, true);
    return () => document.removeEventListener('mousedown', handler, true);
  }, [open, attributeName]);
}