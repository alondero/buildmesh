
export type TypeDensity = 'comfortable' | 'compact';

/** The shipped ladder. A user who never touches the setting gets this. */
export const TYPE_DENSITY_DEFAULT: TypeDensity = 'comfortable';

const STORAGE_KEY = 'buildmesh.type-density';
const HTML_ATTRIBUTE = 'data-type-density';

function loadTypeDensity(): TypeDensity {
  try {
    const stored = localStorage.getItem(STORAGE_KEY);
    if (stored === 'compact') return 'compact';
  } catch {
    // localStorage unavailable (test env, private-mode Safari before user
    // interaction) — fall through to the default.
  }
  return TYPE_DENSITY_DEFAULT;
}

let _currentTypeDensity: TypeDensity = loadTypeDensity();

type TypeDensityListener = (density: TypeDensity) => void;
const listeners = new Set<TypeDensityListener>();

/** The active density. Read-only; mutate via setTypeDensity(). */
export function currentTypeDensity(): TypeDensity {
  return _currentTypeDensity;
}

/**
 * Write the density to `<html>` and localStorage.
 *
 * The default removes both — the same convention `theme.ts` follows for
 * dark, so a user who tried Compact once and went back leaves no trace
 * behind.
 *
 * Listeners fire only when the in-memory value actually changes; the DOM and
 * storage are always synced, because a caller re-applying the active density
 * should not be able to skip the write that got lost with a previous failed
 * boot.
 */
export function setTypeDensity(next: TypeDensity): void {
  const changed = next !== _currentTypeDensity;
  _currentTypeDensity = next;
  writeDensity(next);
  if (changed) listeners.forEach((cb) => cb(next));
}

/**
 * Subscribe to density changes. The subscriber is NOT called on registration
 * — read `currentTypeDensity()` for the starting value.
 */
export function onTypeDensityChange(cb: TypeDensityListener): () => void {
  listeners.add(cb);
  return () => {
    listeners.delete(cb);
  };
}

/**
 * Apply the active density to `<html>`. Called once at boot from main.tsx,
 * before React mounts, so the first paint is already at the user's density.
 * Safe to call repeatedly.
 */
export function applyTypeDensity(): void {
  writeDensity(_currentTypeDensity);
}

function writeDensity(density: TypeDensity): void {
  try {
    if (density === TYPE_DENSITY_DEFAULT) {
      document.documentElement.removeAttribute(HTML_ATTRIBUTE);
      localStorage.removeItem(STORAGE_KEY);
    } else {
      document.documentElement.setAttribute(HTML_ATTRIBUTE, density);
      localStorage.setItem(STORAGE_KEY, density);
    }
  } catch {
    // document / localStorage unavailable — the in-memory density (and any
    // listener that re-reads it) stays correct even when the DOM write cannot
    // land.
  }
}
