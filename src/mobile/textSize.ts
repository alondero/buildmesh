const mobileTypeTokens: Record<number, string> = {
  10: "--mobile-type-micro-label",
  11: "--mobile-type-metadata-small",
  12: "--mobile-type-metadata",
  13: "--mobile-type-body",
  15: "--mobile-type-card-title",
  16: "--mobile-type-text-field",
};

export function textSize(px: number): string {
  const token = mobileTypeTokens[px];
  return token
    ? `calc(var(${token}) * var(--mobile-text-scale, 1))`
    : `calc(${px}px * var(--mobile-text-scale, 1))`;
}
