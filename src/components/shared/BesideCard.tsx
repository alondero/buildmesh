import { useCallback, useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import { createPortal } from 'react-dom';

const GUTTER = 8;

export function BesideCard({ anchor, id, width, testId, onPointerEnter, onPointerLeave, children }: {
  anchor: HTMLElement;
  id: string;
  width: number;
  testId?: string;
  onPointerEnter: () => void;
  onPointerLeave: () => void;
  children: ReactNode;
}) {
  const cardRef = useRef<HTMLDivElement>(null);
  const [position, setPosition] = useState<{ top: number; left: number } | null>(null);
  const place = useCallback(() => {
    const rect = anchor.getBoundingClientRect();
    const height = cardRef.current?.offsetHeight ?? 0;
    const right = rect.right + GUTTER;
    const left = right + width <= window.innerWidth - GUTTER
      ? right
      : Math.max(GUTTER, rect.left - width - GUTTER);
    const top = Math.max(GUTTER, Math.min(rect.top, window.innerHeight - height - GUTTER));
    setPosition(current => (current?.top === top && current.left === left ? current : { top, left }));
  }, [anchor, width]);
  useLayoutEffect(place);
  useLayoutEffect(() => {
    const card = cardRef.current;
    if (!card || typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(place);
    observer.observe(card);
    return () => observer.disconnect();
  }, [place]);
  return createPortal(
    <div
      ref={cardRef}
      id={id}
      role="tooltip"
      data-testid={testId}
      onPointerEnter={onPointerEnter}
      onPointerLeave={onPointerLeave}
      style={{ top: position?.top ?? 0, left: position?.left ?? 0, width, visibility: position ? 'visible' : 'hidden' }}
      className="fixed z-40 max-h-[60vh] overflow-y-auto rounded-md border border-border-subtle bg-bg-overlay p-3 shadow-md"
    >
      {children}
    </div>,
    document.body,
  );
}
