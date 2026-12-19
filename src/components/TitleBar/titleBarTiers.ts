export const LABELLED_SWITCHER_MIN_WIDTH = 1700;
export const SCOPE_LABEL_MIN_WIDTH = 2000;
export const UTILITIES_IN_BAR_MIN_WIDTH = 1700;
export const SHELL_TOGGLE_LABEL_MIN_WIDTH = 1200;

export function tierWidthAtTextScale(px: number, textScale: number): number {
  return Math.round(px * textScale);
}
