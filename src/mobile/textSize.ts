export function textSize(px: number): string {
  return `calc(${px}px * var(--mobile-text-scale, 1))`;
}
