import { useEffect, useRef, type ReactNode, type RefObject } from 'react';

const EDGE_SLACK_PX = 2;

export function GridScrollViewport({ viewportRef, children }: {
  viewportRef: RefObject<HTMLDivElement | null>;
  children: ReactNode;
}) {
  const frameRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const viewport = viewportRef.current;
    const frame = frameRef.current;
    if (!viewport || !frame) return;
    const update = () => {
      const hiddenLeft = viewport.scrollLeft;
      const hiddenRight = viewport.scrollWidth - viewport.clientWidth - viewport.scrollLeft;
      frame.toggleAttribute('data-clip-left', hiddenLeft > EDGE_SLACK_PX);
      frame.toggleAttribute('data-clip-right', hiddenRight > EDGE_SLACK_PX);
    };
    update();
    viewport.addEventListener('scroll', update, { passive: true });
    const observer = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(update);
    observer?.observe(viewport);
    if (viewport.firstElementChild) observer?.observe(viewport.firstElementChild);
    return () => {
      viewport.removeEventListener('scroll', update);
      observer?.disconnect();
    };
  }, [viewportRef]);

  const scrollBy = (direction: -1 | 1) => {
    const viewport = viewportRef.current;
    if (!viewport) return;
    const reduce = typeof window.matchMedia === 'function'
      && window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    viewport.scrollBy({ left: direction * viewport.clientWidth * 0.8, behavior: reduce ? 'auto' : 'smooth' });
  };

  const edge = 'pointer-events-none absolute inset-y-0 z-10 hidden w-8 items-center from-bg-surface/90 to-transparent';
  const chevron = 'pointer-events-auto flex min-h-[24px] min-w-[24px] items-center justify-center rounded-md border border-border-strong bg-bg-overlay text-text-secondary shadow-sm transition-colors hover:bg-bg-card-hover hover:text-text-primary focus-visible:outline-solid focus-visible:outline-[1.5px] focus-visible:outline-accent-cyan';

  return (
    <div ref={frameRef} className="group/grid relative flex min-h-0 min-w-0 flex-1 flex-col">
      <div ref={viewportRef} className="flex-1 min-h-0 min-w-0 overflow-auto" data-testid="grid-scroll-viewport">
        {children}
      </div>
      <div data-testid="grid-clip-left" className={`${edge} left-0 justify-start bg-gradient-to-r pl-0.5 group-data-[clip-left]/grid:flex`}>
        <button type="button" aria-label="Scroll to earlier nodes" title="More nodes to the left" className={chevron} onClick={() => scrollBy(-1)}>
          <svg width="12" height="12" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="m10 3-5 5 5 5" /></svg>
        </button>
      </div>
      <div data-testid="grid-clip-right" className={`${edge} right-0 justify-end bg-gradient-to-l pr-0.5 group-data-[clip-right]/grid:flex`}>
        <button type="button" aria-label="Scroll to later nodes" title="More nodes to the right" className={chevron} onClick={() => scrollBy(1)}>
          <svg width="12" height="12" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="m6 3 5 5-5 5" /></svg>
        </button>
      </div>
    </div>
  );
}
