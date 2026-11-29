/**
 * Where a spawn-menu flyout (the login submenu or the configuration submenu)
 * sits beside the row it was opened from.
 */
export interface FlyoutPlacement { left: number; top: number; maxHeight: number }

/**
 * Room the flyout needs below its row before it opens above the row instead.
 * Below this the panel would be a sliver, so flipping up (with the panel's
 * bottom edge on the row) reads better than a scrollbar in a strip.
 */
export const MIN_ROOM_BELOW = 120;

const MARGIN = 8;

export function flyoutAnchorRect(anchor: HTMLElement): DOMRect {
  return (anchor.closest('[data-spawn-flyout-row]') ?? anchor).getBoundingClientRect();
}

/**
 * Place a flyout of `width` × `height` (its natural content height) beside
 * `row`, inside a `viewportWidth` × `viewportHeight` window.
 */
export function placeFlyout(
  row: { left: number; right: number; top: number; bottom: number },
  width: number,
  height: number,
  viewportWidth: number,
  viewportHeight: number,
): FlyoutPlacement {
  const fitsRight = row.right + width <= viewportWidth - MARGIN;
  const fitsLeft = row.left - width >= MARGIN;
  const stacked = !fitsRight && !fitsLeft;
  const preferredLeft = fitsRight ? row.right : (fitsLeft ? row.left : row.right) - width;
  const left = Math.max(MARGIN, Math.min(preferredLeft, viewportWidth - width - MARGIN));

  const rowTop = Math.min(Math.max(row.top, MARGIN), viewportHeight - MARGIN);
  const rowBottom = Math.min(Math.max(row.bottom, MARGIN), viewportHeight - MARGIN);
  const belowEdge = stacked ? rowBottom : rowTop;
  const aboveEdge = stacked ? rowTop : rowBottom;
  const roomBelow = viewportHeight - MARGIN - belowEdge;
  const roomAbove = aboveEdge - MARGIN;
  let top = belowEdge;
  let maxHeight = roomBelow;
  if (roomBelow < MIN_ROOM_BELOW && roomAbove > roomBelow) {
    top = Math.max(MARGIN, aboveEdge - Math.min(height, roomAbove));
    maxHeight = roomAbove;
  }
  return { left, top, maxHeight };
}
