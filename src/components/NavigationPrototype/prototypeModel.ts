import { useCallback, useState } from 'react';

export const PROTOTYPE_QUESTION = 'Five variants of Buildmesh navigation after Mesh Chat, switchable via ?variant=, on a backend-free prototype of the existing shell.';

export type PrototypeViewMode = 'single' | 'mesh' | 'chat' | 'pinned' | 'all';
export type PrototypeProbeTab = 'files' | 'changes' | 'circuits' | 'usage';

export interface PrototypeMesh {
  id: number;
  name: string;
  path: string;
  color: string;
}

export interface PrototypeNode {
  id: number;
  meshId: number;
  name: string;
  status: 'running' | 'awaiting' | 'idle';
  branch: string;
  pinned: boolean;
  lines: string[];
}

export interface NavigationLocation {
  viewMode: PrototypeViewMode;
  meshId: number | null;
  nodeId: number | null;
  probeTab: PrototypeProbeTab;
}

export interface PrototypePosition extends NavigationLocation {
  reason: string;
}

export interface NavigationController {
  entries: PrototypePosition[];
  index: number;
  current: PrototypePosition;
  canBack: boolean;
  canForward: boolean;
  navigate: (patch: Partial<NavigationLocation>, reason: string) => void;
  back: () => void;
  forward: () => void;
  jumpTo: (index: number) => void;
  reset: () => void;
}

export const MESHES: PrototypeMesh[] = [
  { id: 1, name: 'buildmesh', path: 'F:/src/buildmesh', color: '#00d4ff' },
  { id: 2, name: 'playground', path: 'F:/src/playground', color: '#8b5cf6' },
  { id: 3, name: 'docs-site', path: 'F:/src/docs-site', color: '#f59e0b' },
];

export const NODES: PrototypeNode[] = [
  {
    id: 11,
    meshId: 1,
    name: 'fix-terminal-blank',
    status: 'running',
    branch: 'fix/terminal-blank',
    pinned: true,
    lines: [
      '$ npm run test:unit terminal',
      '✓ terminal container reuse retains buffer',
      '✓ resize scheduler coalesces frames',
      'running focused checks…',
    ],
  },
  {
    id: 12,
    meshId: 1,
    name: 'diff-panel-refactor',
    status: 'awaiting',
    branch: 'diff-panel-refactor',
    pinned: false,
    lines: [
      '$ git diff --stat',
      'src/components/Diff/Diff.tsx  +84 -41',
      'Which parser should I use?',
      'waiting for input…',
    ],
  },
  {
    id: 13,
    meshId: 1,
    name: 'review-circuit',
    status: 'idle',
    branch: 'circuits/review',
    pinned: false,
    lines: [
      '$ npm run harness -- check',
      'review round complete',
      '2 optional suggestions',
      'idle',
    ],
  },
  {
    id: 21,
    meshId: 2,
    name: 'scratch',
    status: 'idle',
    branch: 'scratch',
    pinned: true,
    lines: [
      '$ ls',
      'prototype/  notes.md  spikes/',
      'ready',
    ],
  },
  {
    id: 22,
    meshId: 2,
    name: 'spike-wsl-paths',
    status: 'running',
    branch: 'spike/wsl-paths',
    pinned: false,
    lines: [
      '$ cargo test host_path',
      'running 18 tests',
      'test result: ok. 18 passed',
      'watching for changes…',
    ],
  },
];

export const INITIAL_POSITION: PrototypePosition = {
  viewMode: 'all',
  meshId: null,
  nodeId: null,
  probeTab: 'files',
  reason: 'Started in All Nodes',
};

export const VIEW_MODE_LABELS: Record<PrototypeViewMode, string> = {
  single: 'Single',
  mesh: 'Mesh Grid',
  chat: 'Mesh Chat',
  pinned: 'Pinned',
  all: 'All Nodes',
};

export const PROBE_TAB_LABELS: Record<PrototypeProbeTab, string> = {
  files: 'Project Files',
  changes: 'Agent Changes',
  circuits: 'Circuits',
  usage: 'Usage',
};

export function meshById(id: number | null): PrototypeMesh | undefined {
  return id === null ? undefined : MESHES.find(mesh => mesh.id === id);
}

export function nodeById(id: number | null): PrototypeNode | undefined {
  return id === null ? undefined : NODES.find(node => node.id === id);
}

export function nodesForMesh(meshId: number | null): PrototypeNode[] {
  return meshId === null ? NODES : NODES.filter(node => node.meshId === meshId);
}

export function nodesForPosition(position: NavigationLocation): PrototypeNode[] {
  if (position.viewMode === 'pinned') return NODES.filter(node => node.pinned);
  if (position.viewMode === 'mesh' || position.viewMode === 'chat') return nodesForMesh(position.meshId);
  return NODES;
}

export function positionBaseLabel(position: NavigationLocation): string {
  const mesh = meshById(position.meshId);
  const node = nodeById(position.nodeId);
  if (position.viewMode === 'single') {
    if (node) return mesh ? `Single · ${node.name} · ${mesh.name}` : `Single · ${node.name}`;
    return 'Single · no agent node';
  }
  if (position.viewMode === 'chat') {
    return mesh ? `Mesh Chat · ${mesh.name}` : 'Mesh Chat · no mesh';
  }
  if (position.viewMode === 'mesh') {
    return mesh ? `Mesh Grid · ${mesh.name}` : 'Mesh Grid · no mesh';
  }
  if (position.viewMode === 'pinned') return 'Pinned across meshes';
  return 'All Nodes';
}

export function positionLabel(position: NavigationLocation): string {
  return `${positionBaseLabel(position)} · ${PROBE_TAB_LABELS[position.probeTab]}`;
}

function sameLocation(a: NavigationLocation, b: NavigationLocation): boolean {
  return a.viewMode === b.viewMode
    && a.meshId === b.meshId
    && a.nodeId === b.nodeId
    && a.probeTab === b.probeTab;
}

export function useNavigationHistory(): NavigationController {
  const [history, setHistory] = useState<{ entries: PrototypePosition[]; index: number }>({
    entries: [INITIAL_POSITION],
    index: 0,
  });

  const navigate = useCallback((patch: Partial<NavigationLocation>, reason: string) => {
    setHistory(currentHistory => {
      const current = currentHistory.entries[currentHistory.index];
      const next: PrototypePosition = { ...current, ...patch, reason };
      if (sameLocation(current, next)) return currentHistory;
      const entries = [...currentHistory.entries.slice(0, currentHistory.index + 1), next];
      return { entries, index: entries.length - 1 };
    });
  }, []);

  const back = useCallback(() => {
    setHistory(currentHistory => currentHistory.index === 0
      ? currentHistory
      : { ...currentHistory, index: currentHistory.index - 1 });
  }, []);

  const forward = useCallback(() => {
    setHistory(currentHistory => currentHistory.index >= currentHistory.entries.length - 1
      ? currentHistory
      : { ...currentHistory, index: currentHistory.index + 1 });
  }, []);

  const jumpTo = useCallback((index: number) => {
    setHistory(currentHistory => {
      const nextIndex = Math.max(0, Math.min(index, currentHistory.entries.length - 1));
      return nextIndex === currentHistory.index ? currentHistory : { ...currentHistory, index: nextIndex };
    });
  }, []);

  const reset = useCallback(() => {
    setHistory({ entries: [INITIAL_POSITION], index: 0 });
  }, []);

  const current = history.entries[history.index];
  return {
    entries: history.entries,
    index: history.index,
    current,
    canBack: history.index > 0,
    canForward: history.index < history.entries.length - 1,
    navigate,
    back,
    forward,
    jumpTo,
    reset,
  };
}
