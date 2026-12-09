export const LABELLED_SWITCHER_MIN_WIDTH = 1700;
export const SCOPE_LABEL_MIN_WIDTH = 2000;
export const UTILITIES_IN_BAR_MIN_WIDTH = 1700;

/**
 * A tier threshold at the active interface text size.
 *
 * The numbers above were measured at the shipped 13px type scale — the
 * overflow table above is a 100% measurement. A user reading the app at 150%
 * needs about 150% of that width for the same controls to fit (the labelled
 * switcher's step moves from 1700px to 2550px, and the scope label's from
 * 2000px to 3000px), so the thresholds move with the setting (Settings →
 * General → Appearance). At the default scale this returns the measured
 * numbers unchanged — the tiers existing screenshots and tests pin.
 */
export function tierWidthAtTextScale(px: number, textScale: number): number {
  return Math.round(px * textScale);
}
