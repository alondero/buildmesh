import type { BrowserBounds } from '../../types/generated/BrowserBounds';

type Region = { left: number; top: number; right: number; bottom: number };

const OVERLAYS = '[role="menu"],[role="listbox"],[role="dialog"],[role="alertdialog"],[role="tooltip"],[data-native-occluder]';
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

export function measurePlacement(element: Element): BrowserBounds | null {
  const clipped = clippedRegion(element);
  if (clipped.right - clipped.left < MIN_SIZE || clipped.bottom - clipped.top < MIN_SIZE) return null;
  const overlays = [...document.querySelectorAll(OVERLAYS)]
    .filter(overlay => !overlay.contains(element) && getComputedStyle(overlay).visibility !== 'hidden')
    .map(overlay => overlay.getBoundingClientRect())
    .filter(rect => rect.width > 0 && rect.height > 0);
  const region = clearOfOverlays(clipped, overlays);
  if (!region || region.bottom - region.top < MIN_SIZE || coveredByOther(element, region)) return null;
  return {
    x: region.left / window.innerWidth,
    y: region.top / window.innerHeight,
    width: (region.right - region.left) / window.innerWidth,
    height: (region.bottom - region.top) / window.innerHeight,
  };
}
