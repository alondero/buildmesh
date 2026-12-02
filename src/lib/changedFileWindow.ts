export const DEFAULT_OVERSCAN = 8;

export const DEFAULT_VIEWPORT_HEIGHT = 600;

export interface ChangedFileWindowInput {
  total: number;
  rowHeight: number;
  viewportHeight: number;
  scrollTop: number;
  overscan?: number;
}

export interface ChangedFileWindow {
  start: number;
  end: number;
  count: number;
  offsetTop: number;
  totalHeight: number;
}

export function computeChangedFileWindow(input: ChangedFileWindowInput): ChangedFileWindow {
  const total = Math.max(0, Math.floor(input.total));
  const rowHeight = Math.max(1, input.rowHeight);
  const overscan = Math.max(0, Math.floor(input.overscan ?? DEFAULT_OVERSCAN));
  const viewportHeight = Math.max(0, input.viewportHeight);
  const totalHeight = total * rowHeight;

  if (total === 0) {
    return { start: 0, end: 0, count: 0, offsetTop: 0, totalHeight: 0 };
  }

  const maxScroll = Math.max(0, totalHeight - viewportHeight);
  const scrollTop = Math.min(Math.max(0, input.scrollTop), maxScroll);

  const firstVisible = Math.floor(scrollTop / rowHeight);
  const lastVisible = Math.ceil((scrollTop + viewportHeight) / rowHeight);

  const start = Math.max(0, Math.min(firstVisible - overscan, total - 1));
  const end = Math.max(start + 1, Math.min(total, lastVisible + overscan));

  return { start, end, count: end - start, offsetTop: start * rowHeight, totalHeight };
}

export function scrollTopForIndex(
  index: number,
  rowHeight: number,
  viewportHeight: number,
  currentScrollTop: number,
  totalHeight: number,
  contentOffset = 0,
): number {
  const row = Math.max(1, rowHeight);
  const top = contentOffset + index * row;
  const bottom = top + row;

  let next = currentScrollTop;
  if (top < next + contentOffset) next = top - contentOffset;
  else if (bottom > next + viewportHeight) next = bottom - viewportHeight;

  const maxScroll = Math.max(0, contentOffset + totalHeight - viewportHeight);
  return Math.max(0, Math.min(next, maxScroll));
}
