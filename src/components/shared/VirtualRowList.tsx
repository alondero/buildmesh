import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type ReactNode,
  type UIEvent as ReactUIEvent,
} from 'react';
import { useTextScale } from '../../hooks/useTextScale';
import {
  computeChangedFileWindow,
  DEFAULT_OVERSCAN,
  DEFAULT_VIEWPORT_HEIGHT,
  scrollTopForIndex,
} from '../../lib/changedFileWindow';

export interface VirtualRowListProps<T> {
  items: T[];
  rowKey: (item: T, index: number) => string;
  renderRow: (item: T, index: number) => ReactNode;
  estimatedRowHeight: number;
  className?: string;
  header?: ReactNode;
  selectedIndex?: number;
  selectedKey?: string | null;
  overscan?: number;
  spacerTag?: 'div' | 'ul';
  rowTag?: 'div' | 'li';
  resetKey?: string | number;
  windowStatusTotal?: number;
  windowStatusNoun?: string;
}

export function VirtualRowList<T>({
  items,
  rowKey,
  renderRow,
  estimatedRowHeight,
  className,
  header,
  selectedIndex = -1,
  selectedKey = null,
  overscan = DEFAULT_OVERSCAN,
  spacerTag = 'div',
  rowTag = 'div',
  resetKey,
  windowStatusTotal,
  windowStatusNoun = 'files',
}: VirtualRowListProps<T>) {
  const containerRef = useRef<HTMLDivElement>(null);
  const headerRef = useRef<HTMLDivElement>(null);
  const [scrollTop, setScrollTop] = useState(0);
  const [viewportHeight, setViewportHeight] = useState(0);
  const [rowHeight, setRowHeight] = useState(estimatedRowHeight);
  const [contentOffset, setContentOffset] = useState(0);
  const pendingFocusRef = useRef<number | null>(null);
  const scrolledKeyRef = useRef<string | null>(null);

  const itemCount = items.length;
  const textScale = useTextScale();
  const effectiveViewportHeight = viewportHeight > 0 ? viewportHeight : DEFAULT_VIEWPORT_HEIGHT;

  const view = useMemo(
    () =>
      computeChangedFileWindow({
        total: itemCount,
        rowHeight,
        viewportHeight: effectiveViewportHeight,
        scrollTop: scrollTop - contentOffset,
        overscan,
      }),
    [itemCount, rowHeight, effectiveViewportHeight, scrollTop, contentOffset, overscan],
  );

  const handleScroll = useCallback((event: ReactUIEvent<HTMLDivElement>) => {
    const next = event.currentTarget.scrollTop;
    setScrollTop((previous) => (previous === next ? previous : next));
  }, []);

  useLayoutEffect(() => {
    const element = containerRef.current;
    if (!element) return;
    const measure = () => setViewportHeight(element.clientHeight);
    measure();
    if (typeof ResizeObserver === 'undefined') {
      window.addEventListener('resize', measure);
      return () => window.removeEventListener('resize', measure);
    }
    const observer = new ResizeObserver(() => measure());
    observer.observe(element);
    return () => observer.disconnect();
  }, []);

  useLayoutEffect(() => {
    const headerElement = headerRef.current;
    if (!headerElement) {
      setContentOffset((previous) => (previous === 0 ? previous : 0));
      return;
    }
    const measured = headerElement.getBoundingClientRect().height;
    setContentOffset((previous) => (Math.abs(measured - previous) > 0.5 ? measured : previous));
  }, [itemCount, textScale]);

  useLayoutEffect(() => {
    const element = containerRef.current;
    if (!element || itemCount === 0) return;
    const first = element.querySelector<HTMLElement>('[data-changed-file-index]');
    const measured = first?.getBoundingClientRect().height ?? 0;
    if (measured > 0 && Math.abs(measured - rowHeight) > 0.5) {
      setRowHeight(measured);
    }
  }, [itemCount, rowHeight, textScale]);

  const scrollIndexIntoView = useCallback(
    (index: number) => {
      const element = containerRef.current;
      if (!element) return;
      const viewport = element.clientHeight > 0 ? element.clientHeight : DEFAULT_VIEWPORT_HEIGHT;
      const next = scrollTopForIndex(
        index,
        rowHeight,
        viewport,
        element.scrollTop,
        itemCount * rowHeight,
        contentOffset,
      );
      if (next === element.scrollTop) return;
      element.scrollTop = next;
      setScrollTop(next);
    },
    [itemCount, rowHeight, contentOffset],
  );

  const focusRow = useCallback((index: number) => {
    const element = containerRef.current?.querySelector<HTMLElement>(
      `[data-changed-file-index="${index}"]`,
    );
    if (!element) return false;
    const focusable = element.matches('button, [href], input, select, textarea, [tabindex]')
      ? element
      : element.querySelector<HTMLElement>('button, [href], input, select, textarea, [tabindex]');
    (focusable ?? element).focus();
    return true;
  }, []);

  useEffect(() => {
    const pending = pendingFocusRef.current;
    if (pending === null) return;
    if (focusRow(pending)) pendingFocusRef.current = null;
  });

  useLayoutEffect(() => {
    setScrollTop(0);
    if (containerRef.current) containerRef.current.scrollTop = 0;
  }, [resetKey]);

  useLayoutEffect(() => {
    if (selectedIndex < 0) {
      scrolledKeyRef.current = null;
      return;
    }
    const key = `${resetKey ?? ''}|${selectedKey ?? ''}|${rowHeight}|${contentOffset}`;
    if (scrolledKeyRef.current === key) return;
    scrolledKeyRef.current = key;
    scrollIndexIntoView(selectedIndex);
  }, [selectedKey, selectedIndex, rowHeight, contentOffset, resetKey, scrollIndexIntoView]);

  const handleKeyDown = useCallback(
    (event: ReactKeyboardEvent<HTMLDivElement>) => {
      if (itemCount === 0) return;
      const target = event.target as HTMLElement | null;
      const row = target?.closest?.('[data-changed-file-index]') as HTMLElement | null;
      const current = row ? Number(row.getAttribute('data-changed-file-index')) : -1;

      let next: number;
      switch (event.key) {
        case 'ArrowDown':
          next = current < 0 ? 0 : Math.min(current + 1, itemCount - 1);
          break;
        case 'ArrowUp':
          next = current < 0 ? itemCount - 1 : Math.max(current - 1, 0);
          break;
        case 'Home':
          next = 0;
          break;
        case 'End':
          next = itemCount - 1;
          break;
        default:
          return;
      }
      if (next === current) return;

      event.preventDefault();
      scrollIndexIntoView(next);
      if (!focusRow(next)) pendingFocusRef.current = next;
    },
    [itemCount, focusRow, scrollIndexIntoView],
  );

  const Spacer = spacerTag;
  const Row = rowTag;
  const rows = items.slice(view.start, view.end);
  const windowed = itemCount > view.count;
  const statusTotal = windowStatusTotal ?? itemCount;
  const statusEnd = Math.min(view.end, statusTotal);

  return (
    <div className="flex min-h-0 min-w-0 flex-1 flex-col" data-testid="changed-file-list">
      <div
        ref={containerRef}
        onScroll={handleScroll}
        onKeyDown={handleKeyDown}
        className={className}
        data-testid="changed-file-list-scroller"
      >
        {header !== undefined && header !== null && (
          <div ref={headerRef} data-testid="changed-file-list-header" className="sticky top-0 z-10">
            {header}
          </div>
        )}
        <Spacer
          data-testid="changed-file-list-spacer"
          style={{ height: view.totalHeight, position: 'relative' }}
        >
          {rows.map((item, offset) => {
            const index = view.start + offset;
            return (
              <Row
                key={rowKey(item, index)}
                data-changed-file-index={index}
                style={{ position: 'absolute', top: index * rowHeight, left: 0, right: 0 }}
              >
                {renderRow(item, index)}
              </Row>
            );
          })}
        </Spacer>
      </div>
      {windowed && (
        <div
          data-testid="changed-file-list-window-status"
          className="shrink-0 border-t border-border-subtle px-3 py-1 text-micro text-text-muted"
        >
          Showing {view.start + 1}–{statusEnd} of {statusTotal} {windowStatusNoun}
        </div>
      )}
    </div>
  );
}
