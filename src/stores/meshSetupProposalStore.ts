import { useEffect } from 'react';
import { create } from 'zustand';
import { getMeshSetupReview } from '../lib/tauri/mesh';
import { subscribeMeshSetupProposalChanges } from '../lib/streams/meshSetupProposalStream';

export interface PendingMeshSetup {
  nodeId: number | null;
  changes: number;
}

interface MeshSetupProposalState {
  pendingByMesh: Record<number, PendingMeshSetup | null>;
}

export const useMeshSetupProposalStore = create<MeshSetupProposalState>(() => ({ pendingByMesh: {} }));

const watchers = new Map<number, number>();
const tickets = new Map<number, number>();
let releaseStream: (() => void) | null = null;

function setPending(meshId: number, pending: PendingMeshSetup | null | undefined): void {
  useMeshSetupProposalStore.setState(state => {
    const pendingByMesh = { ...state.pendingByMesh };
    if (pending === undefined) delete pendingByMesh[meshId];
    else pendingByMesh[meshId] = pending;
    return { pendingByMesh };
  });
}

function refresh(meshId: number): void {
  const ticket = (tickets.get(meshId) ?? 0) + 1;
  tickets.set(meshId, ticket);
  getMeshSetupReview(meshId)
    .then(review => {
      if (tickets.get(meshId) !== ticket || !watchers.has(meshId)) return;
      const changes = review?.items.filter(item => !item.unchanged && item.problem === null).length ?? 0;
      setPending(meshId, review ? { nodeId: review.node_id, changes } : null);
    })
    .catch(cause => console.warn('[meshSetupProposalStore] review read failed:', cause));
}

function watch(meshId: number): () => void {
  const count = watchers.get(meshId) ?? 0;
  watchers.set(meshId, count + 1);
  releaseStream ??= subscribeMeshSetupProposalChanges(changed => { if (watchers.has(changed)) refresh(changed); });
  if (count === 0) refresh(meshId);
  return () => {
    const left = (watchers.get(meshId) ?? 1) - 1;
    if (left > 0) {
      watchers.set(meshId, left);
      return;
    }
    watchers.delete(meshId);
    setPending(meshId, undefined);
    if (watchers.size === 0) {
      releaseStream?.();
      releaseStream = null;
    }
  };
}

export function usePendingMeshSetupChanges(meshId: number | undefined, nodeId: number): number {
  useEffect(() => (meshId === undefined ? undefined : watch(meshId)), [meshId]);
  return useMeshSetupProposalStore(state => {
    const pending = meshId === undefined ? null : state.pendingByMesh[meshId];
    return pending && pending.nodeId === nodeId ? pending.changes : 0;
  });
}

export function __resetMeshSetupProposalStoreForTests(): void {
  watchers.clear();
  tickets.clear();
  releaseStream?.();
  releaseStream = null;
  useMeshSetupProposalStore.setState({ pendingByMesh: {} });
}
