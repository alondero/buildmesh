import { CLIPPED_AWAY_SELECTOR } from '../../lib/topLayer';
import type { BrowserPlacement } from '../../lib/browserTabs';
import type { BrowserBounds } from '../../types/generated/BrowserBounds';

type Region = { left: number; top: number; right: number; bottom: number };

export const TOOLTIPS = '[role="tooltip"]';
const YIELD_TO = '[role="menu"],[role="listbox"],[role="dialog"],[role="alertdialog"],[data-native-occluder]';
const OVERLAYS = `${YIELD_TO},${TOOLTIPS}`;
const MIN_SIZE = 24;
const SAMPLES = [0.1, 0.5, 0.9];

const intersects = (a: Region, b: Region) =>
  a.left < b.right && b.left < a.right && a.top < b.bottom && b.top < a.bottom;

function clippedRegion(element: Element): Region {
  const { left, top, right, bottom } = element.getBoundingClientRect();
  const region = {
    left: Math.max(left, 0), top: Math.max(top, 0),
    right: Math.min(right, window.innerWidth), bottom: Math.min(bottom, window.innerHeight),
  };
  for (let parent = element.parentElement; parent && parent !== document.body; parent = parent.parentElement) {
    if (getComputedStyle(parent).overflow === 'visible') continue;
    const clip = parent.getBoundingClientRect();
    region.left = Math.max(region.left, clip.left);
    region.top = Math.max(region.top, clip.top);
    region.right = Math.min(region.right, clip.right);
    region.bottom = Math.min(region.bottom, clip.bottom);
  }
  return region;
}

export function clearOfOverlays(region: Region, overlays: readonly Region[]): Region | null {
  let bottom = region.bottom;
  for (const overlay of overlays) {
    if (!intersects({ ...region, bottom }, overlay)) continue;
    if (overlay.top - region.top < (region.bottom - region.top) / 2) return null;
    bottom = overlay.top;
  }
  return { ...region, bottom };
}

function coveredByOther(element: Element, region: Region): boolean {
  return SAMPLES.some(x => SAMPLES.some(y => {
    const hit = document.elementFromPoint?.(
      region.left + (region.right - region.left) * x,
      region.top + (region.bottom - region.top) * y);
    return !!hit && !element.contains(hit) && !hit.closest(OVERLAYS);
  }));
}

function settledRect(overlay: Element): DOMRect {
  const rect = overlay.getBoundingClientRect();
  if (!(overlay instanceof HTMLElement) || !overlay.getAnimations?.().length) return rect;
  return new DOMRect(rect.left, rect.top, overlay.offsetWidth, overlay.offsetHeight);
}

function visibleRects(selector: string, element: Element, measure = (overlay: Element) => overlay.getBoundingClientRect()): DOMRect[] {
  return [...document.querySelectorAll(selector)]
    .filter(overlay => !overlay.contains(element) && !overlay.closest(CLIPPED_AWAY_SELECTOR) && getComputedStyle(overlay).visibility !== 'hidden')
    .map(measure)
    .filter(rect => rect.width > 0 && rect.height > 0);
}

const windowFractions = ({ left, top, right, bottom }: Region): BrowserBounds => ({
  x: left / window.innerWidth,
  y: top / window.innerHeight,
  width: (right - left) / window.innerWidth,
  height: (bottom - top) / window.innerHeight,
});

export function measurePlacement(element: Element): BrowserPlacement | null {
  const clipped = clippedRegion(element);
  if (clipped.right - clipped.left < MIN_SIZE || clipped.bottom - clipped.top < MIN_SIZE) return null;
  const region = clearOfOverlays(clipped, visibleRects(YIELD_TO, element));
  if (!region || region.bottom - region.top < MIN_SIZE || coveredByOther(element, region)) return null;
  return {
    bounds: windowFractions(region),
    cutouts: visibleRects(TOOLTIPS, element, settledRect).filter(rect => intersects(region, rect)).map(rect => windowFractions({
      left: Math.max(rect.left, region.left), top: Math.max(rect.top, region.top),
      right: Math.min(rect.right, region.right), bottom: Math.min(rect.bottom, region.bottom),
    })),
  };
}
