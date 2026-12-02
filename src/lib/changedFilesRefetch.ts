export function changedFilesRefetchInterval(lastReadMs: number): number {
  if (lastReadMs >= 10_000) return 60_000;
  if (lastReadMs >= 1_000) return 15_000;
  return 2_000;
}
