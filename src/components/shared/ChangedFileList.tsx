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
import type { GitStatus } from '../../lib/tauri/git';
import { useTextScale } from '../../hooks/useTextScale';
import {
  computeChangedFileWindow,
  DEFAULT_OVERSCAN,
  DEFAULT_VIEWPORT_HEIGHT,
  scrollTopForIndex,
} from '../../lib/changedFileWindow';

export interface ChangedFileListProps {
  files: GitStatus[];
  renderRow: (file: GitStatus, index: number) => ReactNode;
  estimatedRowHeight: number;
  className?: string;
  header?: ReactNode;
  selectedPath?: string | null;
  overscan?: number;
  spacerTag?: 'div' | 'ul';
  rowTag?: 'div' | 'li';
  resetKey?: string | number;
}

export function ChangedFileList({
  files,
  renderRow,
  estimatedRowHeight,
  className,
  header,
  selectedPath,
  overscan = DEFAULT_OVERSCAN,
  spacerTag = 'div',
  rowTag = 'div',
  resetKey,
}: ChangedFileListProps) {
  const containerRef = useRef<HTMLDivElement>(null);
  const headerRef = useRef<HTMLDivElement>(null);
  const [scrollTop, setScrollTop] = useState(0);
  const [viewportHeight, setViewportHeight] = useState(0);
  const [rowHeight, setRowHeight] = useState(estimatedRowHeight);
  const [contentOffset, setContentOffset] = useState(0);
  const pendingFocusRef = useRef<number | null>(null);
  const scrolledPathRef = useRef<string | null>(null);
  const scrolledGeometryRef = useRef<string | null>(null);

  const fileCount = files.length;
  const textScale = useTextScale();
  const effectiveViewportHeight = viewportHeight > 0 ? viewportHeight : DEFAULT_VIEWPORT_HEIGHT;

  const view = useMemo(
    () =>
      computeChangedFileWindow({
        total: fileCount,
        rowHeight,
        viewportHeight: effectiveViewportHeight,
        scrollTop: scrollTop - contentOffset,
        overscan,
      }),
    [fileCount, rowHeight, effectiveViewportHeight, scrollTop, contentOffset, overscan],
  );

  const selectedIndex = useMemo(() => {
    if (!selectedPath) return -1;
    return files.findIndex((file) => file.path === selectedPath);
  }, [files, selectedPath]);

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
    const header = headerRef.current;
    if (!header) {
      setContentOffset((previous) => (previous === 0 ? previous : 0));
      return;
    }
    const measured = header.getBoundingClientRect().height;
    setContentOffset((previous) => (Math.abs(measured - previous) > 0.5 ? measured : previous));
  }, [fileCount, textScale]);

  useLayoutEffect(() => {
    const element = containerRef.current;
    if (!element || fileCount === 0) return;
    const first = element.querySelector<HTMLElement>('[data-changed-file-index]');
    const measured = first?.getBoundingClientRect().height ?? 0;
    if (measured > 0 && Math.abs(measured - rowHeight) > 0.5) {
      setRowHeight(measured);
    }
  }, [fileCount, rowHeight, textScale]);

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
        fileCount * rowHeight,
        contentOffset,
      );
      if (next === element.scrollTop) return;
      element.scrollTop = next;
      setScrollTop(next);
    },
    [fileCount, rowHeight, contentOffset],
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
    if (!selectedPath) {
      scrolledPathRef.current = null;
      scrolledGeometryRef.current = null;
      return;
    }
    if (selectedIndex < 0) return;
    const geometry = `${rowHeight}|${contentOffset}`;
    const pathChanged = scrolledPathRef.current !== selectedPath;
    const geometryChanged = scrolledGeometryRef.current !== geometry;
    if (!pathChanged && !geometryChanged) return;
    scrolledPathRef.current = selectedPath;
    scrolledGeometryRef.current = geometry;
    scrollIndexIntoView(selectedIndex);
  }, [selectedPath, selectedIndex, rowHeight, contentOffset, scrollIndexIntoView]);

  const handleKeyDown = useCallback(
    (event: ReactKeyboardEvent<HTMLDivElement>) => {
      if (fileCount === 0) return;
      const target = event.target as HTMLElement | null;
      const row = target?.closest?.('[data-changed-file-index]') as HTMLElement | null;
      const current = row ? Number(row.getAttribute('data-changed-file-index')) : -1;

      let next: number;
      switch (event.key) {
        case 'ArrowDown':
          next = current < 0 ? 0 : Math.min(current + 1, fileCount - 1);
          break;
        case 'ArrowUp':
          next = current < 0 ? fileCount - 1 : Math.max(current - 1, 0);
          break;
        case 'Home':
          next = 0;
          break;
        case 'End':
          next = fileCount - 1;
          break;
        default:
          return;
      }
      if (next === current) return;

      event.preventDefault();
      scrollIndexIntoView(next);
      if (!focusRow(next)) pendingFocusRef.current = next;
    },
    [fileCount, focusRow, scrollIndexIntoView],
  );

  const Spacer = spacerTag;
  const Row = rowTag;
  const rows = files.slice(view.start, view.end);
  const windowed = fileCount > view.count;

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
          {rows.map((file, offset) => {
            const index = view.start + offset;
            return (
              <Row
                key={file.path}
                data-changed-file-index={index}
                style={{ position: 'absolute', top: index * rowHeight, left: 0, right: 0 }}
              >
                {renderRow(file, index)}
              </Row>
            );
          })}
        </Spacer>
      </div>
      {windowed && (
        <div
          data-testid="changed-file-list-window-status"
          className="shrink-0 border-t border-border-subtle px-3 py-1 text-2xs text-text-muted"
        >
          Showing {view.start + 1}–{view.end} of {fileCount} files
        </div>
      )}
    </div>
  );
}
