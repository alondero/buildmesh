import { formatError } from '../lib/errorUtils';
import { create } from 'zustand';
import * as api from '../lib/tauri';
import type { Mesh } from '../types/generated/Mesh';

type SnapshotOutcome =
  | { status: 'applied' }
  | { status: 'superseded'; followUp: Promise<SnapshotOutcome> | null }
  | { status: 'failed'; error: unknown };

function reconcileMeshes(
  previous: Map<number, Mesh>,
  incoming: Mesh[]
): { meshes: Mesh[]; meshesById: Map<number, Mesh> } {
  const meshes: Mesh[] = [];
  const meshesById = new Map<number, Mesh>();
  for (const row of incoming) {
    const old = previous.get(row.id);
    const reconciled = old && shallowEqualMesh(old, row) ? old : row;
    meshes.push(reconciled);
    meshesById.set(row.id, reconciled);
  }
  return { meshes, meshesById };
}

function shallowEqualMesh(a: Mesh, b: Mesh): boolean {
  const keys = Object.keys(a) as (keyof Mesh)[];
  if (keys.length !== Object.keys(b).length) return false;
  return keys.every((key) => {
    if (key === 'custom_commands') {
      return a.custom_commands.length === b.custom_commands.length
        && a.custom_commands.every((command, index) =>
          command.name === b.custom_commands[index]?.name
          && command.command === b.custom_commands[index]?.command
        );
    }
    return a[key] === b[key];
  });
}

interface MeshState {
  meshes: Mesh[];
  meshesById: Map<number, Mesh>;
  selectedMeshId: number | null;
  loading: boolean;
  error: string | null;
  fetchMeshes: () => Promise<void>;
  refreshMeshes: () => Promise<void>;
  addMesh: () => Promise<void>;
  createMesh: (
    name: string,
    path: string,
    color?: string | null
  ) => Promise<Mesh>;
  cloneMesh: (
    url: string,
    parentDir: string,
    color?: string | null
  ) => Promise<Mesh>;
  createTemporaryMesh: () => Promise<Mesh>;
  keepMesh: (id: number) => Promise<void>;
  deleteMesh: (id: number) => Promise<void>;
  updateMeshColor: (id: number, color: string | null) => Promise<void>;
  selectMesh: (id: number | null) => void;
  updateMeshLayout: (id: number, layout: 'grid' | 'single') => Promise<void>;
  reorderMeshes: (meshId: number, newPosition: number) => Promise<void>;
  updateMeshName: (id: number, name: string) => Promise<void>;
  getDefaultProvider: (meshId: number) => Promise<string>;
  getDefaultReviewerProvider: (meshId: number) => Promise<string>;
}

export const useMeshStore = create<MeshState>((set, get) => {
  const MAX_TRAILING_REARMS = 1;
  let nextRequestId = 1;
  let acceptedRequestId = 0;
  let acceptedRevision = -1;
  let collectionRevision = 0;
  let pendingReorders = 0;
  let readsDroppedDuringReorder = 0;
  let readsInFlight = 0;
  let trailingRead: Promise<SnapshotOutcome> | null = null;
  let trailingOwnerId = 0;

  function stillAuthoritative(requestId: number, observedRevision: number): boolean {
    return requestId > acceptedRequestId
      && observedRevision === collectionRevision
      && pendingReorders === 0;
  }

  function scheduleTrailingRead(selfId: number | null, trailingDepth: number): Promise<SnapshotOutcome> | null {
    if (pendingReorders > 0) return null;
    if (trailingDepth > MAX_TRAILING_REARMS) return null;
    if (trailingRead && trailingOwnerId !== selfId) return trailingRead;
    const ownerId = nextRequestId++;
    trailingOwnerId = ownerId;
    trailingRead = readSnapshot(ownerId, trailingDepth + 1);
    return trailingRead;
  }

  function discardRead(requestId: number, trailingDepth: number): SnapshotOutcome {
    if (pendingReorders > 0) {
      readsDroppedDuringReorder += 1;
      return { status: 'superseded', followUp: null };
    }
    if (acceptedRevision === collectionRevision) {
      return { status: 'superseded', followUp: null };
    }
    return { status: 'superseded', followUp: scheduleTrailingRead(requestId, trailingDepth) };
  }

  async function readSnapshot(requestId: number, trailingDepth = 0): Promise<SnapshotOutcome> {
    const observedRevision = collectionRevision;
    readsInFlight += 1;
    set({ loading: true, error: null });
    try {
      const incoming = await api.listMeshes();
      if (!stillAuthoritative(requestId, observedRevision)) {
        return discardRead(requestId, trailingDepth);
      }
      acceptedRequestId = requestId;
      acceptedRevision = observedRevision;
      set({ ...reconcileMeshes(get().meshesById, incoming), error: null });
      return { status: 'applied' };
    } catch (e) {
      if (!stillAuthoritative(requestId, observedRevision)) {
        return discardRead(requestId, trailingDepth);
      }
      set({ error: formatError(e) });
      return { status: 'failed', error: e };
    } finally {
      readsInFlight -= 1;
      if (trailingOwnerId === requestId) {
        trailingRead = null;
        trailingOwnerId = 0;
      }
      if (readsInFlight === 0) set({ loading: false });
    }
  }

  function commitRowMutation(id: number): void {
    if (get().meshesById.has(id)) collectionRevision += 1;
  }

  return ({
  meshes: [],
  meshesById: new Map(),
  selectedMeshId: null,
  loading: false,
  error: null,

  fetchMeshes: async () => {
    await readSnapshot(nextRequestId++);
  },

  refreshMeshes: async () => {
    let outcome = await readSnapshot(nextRequestId++);
    while (outcome.status === 'superseded' && outcome.followUp) {
      outcome = await outcome.followUp;
    }
    if (outcome.status === 'failed') throw outcome.error;
  },

  addMesh: async () => {
    try {
      const mesh = await api.addMesh();
      collectionRevision += 1;
      set((state) => ({
        meshes: [...state.meshes, mesh],
        meshesById: new Map([...state.meshesById, [mesh.id, mesh]])
      }));
    } catch (e) {
      set({ error: formatError(e) });
      throw e;
    }
  },

  createMesh: async (name, path, color) => {
    try {
      const mesh = await api.createMesh(name, path, color);
      collectionRevision += 1;
      set((state) => ({
        meshes: [...state.meshes, mesh],
        meshesById: new Map([...state.meshesById, [mesh.id, mesh]]),
      }));
      return mesh;
    } catch (e) {
      set({ error: formatError(e) });
      throw e;
    }
  },

  cloneMesh: async (url, parentDir, color) => {
    try {
      const mesh = await api.cloneMeshRepo(url, parentDir, color);
      collectionRevision += 1;
      set((state) => ({
        meshes: [...state.meshes, mesh],
        meshesById: new Map([...state.meshesById, [mesh.id, mesh]]),
      }));
      return mesh;
    } catch (e) {
      set({ error: formatError(e) });
      throw e;
    }
  },

  createTemporaryMesh: async () => {
    try {
      const mesh = await api.createTemporaryMesh();
      collectionRevision += 1;
      set((state) => ({
        meshes: [...state.meshes, mesh],
        meshesById: new Map([...state.meshesById, [mesh.id, mesh]]),
      }));
      return mesh;
    } catch (e) {
      set({ error: formatError(e) });
      throw e;
    }
  },

  keepMesh: async (id) => {
    try {
      await api.keepMesh(id);
    } catch (e) {
      set({ error: formatError(e) });
      throw e;
    }
    commitRowMutation(id);
    set((state) => {
      const existing = state.meshesById.get(id);
      if (!existing) return state;
      const updated = { ...existing, temporary: false };
      return {
        meshes: state.meshes.map((m) => (m.id === id ? updated : m)),
        meshesById: new Map([...state.meshesById, [id, updated]]),
      };
    });
  },

  deleteMesh: async (id): Promise<void> => {
    try {
      await api.deleteMesh(id);
    } catch (e) {
      set({ error: formatError(e) });
      throw e;
    }

    collectionRevision += 1;
    await useMeshStore.getState().fetchMeshes();

  },

  selectMesh: (id) => set({ selectedMeshId: id }),

  updateMeshLayout: async (id, layout) => {
    try {
      await api.updateMeshLayout(id, layout);
      commitRowMutation(id);
      set((state) => {
        const existing = state.meshesById.get(id);
        if (!existing) return state;
        const updated = { ...existing, layout };
        return {
          meshes: state.meshes.map((p) => (p.id === id ? updated : p)),
          meshesById: new Map([...state.meshesById, [id, updated]])
        };
      });
    } catch (e) {
      set({ error: formatError(e) });
      throw e;
    }
  },

  reorderMeshes: async (meshId, newPosition) => {
    let updatedMeshes: Mesh[] | undefined;
    set((state) => {
      const meshes = [...state.meshes];
      const draggedIdx = meshes.findIndex((p) => p.id === meshId);
      if (draggedIdx === -1) return state;
      const [dragged] = meshes.splice(draggedIdx, 1);
      meshes.splice(newPosition, 0, dragged);
      updatedMeshes = meshes.map((p, idx) => ({ ...p, position: idx }));
      const meshesById = new Map(updatedMeshes.map((p) => [p.id, p]));
      return { meshes: updatedMeshes, meshesById };
    });
    if (!updatedMeshes) return;

    collectionRevision += 1;
    pendingReorders += 1;
    let failure: unknown = null;
    try {
      const currentMeshes = updatedMeshes;
      const updates = currentMeshes.map((p) => [p.id, p.position] as [number, number]);
      await api.updateMeshPositions(updates);
    } catch (e) {
      set({ error: formatError(e) });
      failure = e;
    } finally {
      pendingReorders -= 1;
    }
    if (failure !== null) {
      readsDroppedDuringReorder = 0;
      await useMeshStore.getState().fetchMeshes();
      set({ error: formatError(failure) });
      throw failure;
    }
    if (pendingReorders === 0 && readsDroppedDuringReorder > 0) {
      readsDroppedDuringReorder = 0;
      void scheduleTrailingRead(null, 0);
    }
  },

  updateMeshName: async (id, name) => {
    try {
      await api.updateMeshName(id, name);
    } catch (e) {
      set({ error: formatError(e) });
      throw e;
    }
    commitRowMutation(id);
    set((state) => {
      const existing = state.meshesById.get(id);
      if (!existing) return state;
      const updated = { ...existing, name };
      return {
        meshes: state.meshes.map((m) => (m.id === id ? updated : m)),
        meshesById: new Map([...state.meshesById, [id, updated]])
      };
    });
  },

  updateMeshColor: async (id, color) => {
    try {
      await api.updateMeshColor(id, color);
      commitRowMutation(id);
      set((state) => {
        const existing = state.meshesById.get(id);
        if (!existing) return state;
        const updated = { ...existing, color };
        return {
          meshes: state.meshes.map((m) => (m.id === id ? updated : m)),
          meshesById: new Map([...state.meshesById, [id, updated]]),
        };
      });
    } catch (e) {
      set({ error: formatError(e) });
      throw e;
    }
  },

  getDefaultProvider: async (meshId) => {
    try {
      return await api.getDefaultProvider(meshId);
    } catch (e) {
      set({ error: formatError(e) });
      throw e;
    }
  },

  getDefaultReviewerProvider: async (meshId) => {
    try {
      return await api.getDefaultReviewerProvider(meshId);
    } catch (e) {
      set({ error: formatError(e) });
      throw e;
    }
  },
  });
});
