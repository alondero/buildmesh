export function getGridRows(nodeCount: number): number[] {
  if (nodeCount <= 0) return [];
  const rows = nodeCount <= 2 ? 1 : Math.ceil(nodeCount / 3);
  const base = Math.floor(nodeCount / rows);
  const extra = nodeCount % rows;
  return Array.from({ length: rows }, (_, i) => base + (i < extra ? 1 : 0));
}

export function equalSizes(n: number): number[] {
  return Array.from({ length: n }, () => 100 / n);
}

export function minimumGridSize(shares: number[], handleWidth: number): number {
  if (shares.length === 0) return 0;
  const gutterPerPane = (shares.length - 1) * handleWidth / shares.length;
  return Math.max(...shares.map(share =>
    (300 + gutterPerPane) * 100 / (Number.isFinite(share) && share > 0 ? share : 100 / shares.length)));
}
