import { create } from 'zustand';
import { equalSizes } from '../hooks/useGridLayout';

export interface GridLayout {
  colWidths: number[][];
  rowHeights: number[];
}

interface GridLayoutState {
  byMesh: Record<number, GridLayout>;
  setLayout: (meshId: number, layout: GridLayout) => void;
}

export const useGridLayoutStore = create<GridLayoutState>((set) => ({
  byMesh: {},
  setLayout: (meshId, layout) =>
    set((s) => ({ byMesh: { ...s.byMesh, [meshId]: layout } })),
}));

export function resolveLayout(stored: GridLayout | undefined, rowCounts: number[]): GridLayout {
  const valid =
    !!stored &&
    stored.rowHeights.length === rowCounts.length &&
    stored.colWidths.length === rowCounts.length &&
    stored.colWidths.every((row, i) => row.length === rowCounts[i]);

  return valid
    ? stored
    : { colWidths: rowCounts.map(equalSizes), rowHeights: equalSizes(rowCounts.length) };
}
