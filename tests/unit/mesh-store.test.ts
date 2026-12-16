import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { invoke } from '@tauri-apps/api/core';

import { useMeshStore } from '../../src/stores/meshStore';
import type { Mesh } from '../../src/types/generated/Mesh';


const DELETED_MESH: Mesh = {
  id: 1, name: 'doomed', path: '/repo/1', branch: 'main', position: 0,
  color: null, layout: 'grid', use_worktree: false, created_at: '2026-01-01',
  github_owner: null, github_repo: null, github_last_synced: null, pre_spawn_pool_size: 0,
};
const OTHER_MESH: Mesh = { ...DELETED_MESH, id: 2, name: 'survivor', path: '/repo/2', position: 1 };

const mockInvoke = invoke as ReturnType<typeof vi.fn>;




/** Issue #2326 — seed `meshes` and `meshesById` from the same rows. */
function seedMeshes(meshes: Mesh[]) {
  useMeshStore.setState({
    meshes,
    meshesById: new Map(meshes.map((m) => [m.id, m])),
  });
}

/**
 * A promise the test settles by hand, so read and mutation order is explicit.
 *
 * Every deferred is also registered so `afterEach` can settle whatever a failing
 * test left pending: `vi.clearAllMocks` does not clear the one-time queue, so an
 * unresolved promise left there would be handed to the NEXT test and hang it,
 * turning one real failure into a screen of timeouts.
 */
const pendingDeferreds: { settle: (value: unknown) => void }[] = [];

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej; });
  pendingDeferreds.push({ settle: (value) => resolve(value as T) });
  return { promise, resolve, reject };
}

function settlePendingReads() {
  while (pendingDeferreds.length > 0) pendingDeferreds.pop()!.settle([]);
}

/** Issue #2326 — `list_meshes` calls made so far, in order. */
function listMeshesCalls(): number {
  return mockInvoke.mock.calls.filter((call) => call[0] === 'list_meshes').length;
}

/**
 * Issue #2326 — wait until the store is genuinely quiet.
 *
 * "No read outstanding" is not the same as "`loading` is false right now": a
 * discarded response schedules its trailing refresh in the microtask that
 * follows, so a single check can observe the store in the gap. Requiring two
 * consecutive observations of the same read count, with no read outstanding,
 * waits out that gap instead of racing it.
 */
async function settleReads() {
  let previous = -1;
  await vi.waitFor(() => {
    const reads = listMeshesCalls();
    const stable = reads === previous;
    previous = reads;
    expect({ stable, loading: useMeshStore.getState().loading })
      .toEqual({ stable: true, loading: false });
  });
}

function mesh(overrides: Partial<Mesh> & { id: number }): Mesh {
  return {
    name: `mesh-${overrides.id}`, path: `/repo/${overrides.id}`, branch: 'main',
    position: overrides.id - 1, color: null, layout: 'grid', use_worktree: false,
    created_at: '2026-01-01', github_owner: null, github_repo: null,
    github_last_synced: null, pre_spawn_pool_size: 0,
    ...overrides,
  };
}

describe('useMeshStore', () => {
  beforeEach(() => {
    useMeshStore.setState({
      meshes: [],
      meshesById: new Map(),
      selectedMeshId: null,
      loading: false,
      error: null,
    });
    vi.clearAllMocks();
  });

  afterEach(async () => {
    settlePendingReads();
    // Let every read this test started reach a verdict before the next one
    // begins, so a trailing refresh cannot land in the next test's mock queue.
    await settleReads();
    // `vi.clearAllMocks` keeps unconsumed one-time values, and a leftover would
    // be handed to the NEXT test — one shifted mock and every later assertion
    // reports a failure it did not cause. Reset the queue, then restore the
    // permissive default the setup file installs for unmocked commands.
    mockInvoke.mockReset();
    mockInvoke.mockResolvedValue({});
  });

  describe('fetchMeshes', () => {
    it('populates meshes and meshesById on success', async () => {
      const meshes = [
        { id: 1, name: 'project-a', path: '/a', layout: 'grid', position: 0, created_at: '2026-01-01' },
        { id: 2, name: 'project-b', path: '/b', layout: 'grid', position: 1, created_at: '2026-01-02' },
      ];
      mockInvoke.mockResolvedValueOnce(meshes);

      await useMeshStore.getState().fetchMeshes();

      const state = useMeshStore.getState();
      expect(state.meshes).toEqual(meshes);
      expect(state.meshesById.get(1)?.name).toBe('project-a');
      expect(state.meshesById.get(2)?.name).toBe('project-b');
      expect(state.loading).toBe(false);
      expect(state.error).toBeNull();
    });

    it('sets error on failure', async () => {
      mockInvoke.mockRejectedValueOnce(new Error('DB connection failed'));

      await useMeshStore.getState().fetchMeshes();

      const state = useMeshStore.getState();
      expect(state.error).toContain('DB connection failed');
      expect(state.loading).toBe(false);
      expect(state.meshes).toEqual([]);
    });

    it('sets loading true during fetch', async () => {
      let resolvePromise: (value: unknown) => void;
      mockInvoke.mockReturnValueOnce(new Promise(r => { resolvePromise = r; }));

      const promise = useMeshStore.getState().fetchMeshes();
      expect(useMeshStore.getState().loading).toBe(true);

      resolvePromise!([]);
      await promise;
      expect(useMeshStore.getState().loading).toBe(false);
    });
  });

  describe('selectMesh', () => {
    it('sets selectedMeshId', () => {
      useMeshStore.getState().selectMesh(42);
      expect(useMeshStore.getState().selectedMeshId).toBe(42);
    });

    it('clears selection with null', () => {
      useMeshStore.getState().selectMesh(42);
      useMeshStore.getState().selectMesh(null);
      expect(useMeshStore.getState().selectedMeshId).toBeNull();
    });
  });

  describe('deleteMesh', () => {

    it('calls delete_mesh and refetches', async () => {
      seedMeshes([DELETED_MESH]);
      mockInvoke
        .mockResolvedValueOnce(undefined) // delete_mesh
        .mockResolvedValueOnce([]);       // list_meshes (refetch)

      await expect(useMeshStore.getState().deleteMesh(5)).resolves.toBeUndefined();
      expect(mockInvoke).toHaveBeenCalledWith('delete_mesh', { meshId: 5 });
      expect(mockInvoke).toHaveBeenCalledWith('list_meshes');
      expect(useMeshStore.getState().meshes).toEqual([]);
    });

    it('sets error and rethrows if deletion fails', async () => {
      mockInvoke.mockRejectedValueOnce(new Error('Not found'));

      await expect(useMeshStore.getState().deleteMesh(99)).rejects.toThrow('Not found');
      expect(useMeshStore.getState().error).toContain('Not found');
    });


    it('owns the collection only — it does not clear the selection', async () => {
      seedMeshes([DELETED_MESH]);

      useMeshStore.setState({ selectedMeshId: 1 });
      mockInvoke
        .mockResolvedValueOnce(undefined)
        .mockResolvedValueOnce([OTHER_MESH]);

      await useMeshStore.getState().deleteMesh(1);

      expect(useMeshStore.getState().meshes.map((m) => m.id)).toEqual([2]);

      expect(useMeshStore.getState().selectedMeshId).toBe(1);
    });
  });

  describe('reorderMeshes', () => {
    it('reorders optimistically then persists', async () => {
      const meshes = [
        { id: 1, name: 'a', path: '/a', layout: 'grid' as const, position: 0, created_at: '' },
        { id: 2, name: 'b', path: '/b', layout: 'grid' as const, position: 1, created_at: '' },
        { id: 3, name: 'c', path: '/c', layout: 'grid' as const, position: 2, created_at: '' },
      ];
      useMeshStore.setState({
        meshes,
        meshesById: new Map(meshes.map(p => [p.id, p])),
      });
      mockInvoke.mockResolvedValueOnce(undefined); // update_mesh_positions

      await useMeshStore.getState().reorderMeshes(3, 0);

      const state = useMeshStore.getState();
      expect(state.meshes[0].id).toBe(3);
      expect(state.meshes[1].id).toBe(1);
      expect(state.meshes[2].id).toBe(2);
      expect(state.meshes[0].position).toBe(0);
      expect(state.meshes[1].position).toBe(1);
      expect(state.meshes[2].position).toBe(2);
    });

    it('refetches from backend on reorder failure to restore state', async () => {
      const meshes = [
        { id: 1, name: 'a', path: '/a', layout: 'grid' as const, position: 0, created_at: '' },
        { id: 2, name: 'b', path: '/b', layout: 'grid' as const, position: 1, created_at: '' },
      ];
      useMeshStore.setState({
        meshes,
        meshesById: new Map(meshes.map(p => [p.id, p])),
      });
      mockInvoke
        .mockRejectedValueOnce(new Error('Constraint violation')) // update_mesh_positions
        .mockResolvedValueOnce(meshes); // list_meshes refetch restores original order

      await expect(useMeshStore.getState().reorderMeshes(2, 0)).rejects.toThrow('Constraint violation');

      // fetchMeshes is called as recovery, which calls list_meshes
      expect(mockInvoke).toHaveBeenCalledWith('list_meshes');
    });
  });

  describe('createMesh', () => {
    it('passes name/path/color to create_mesh and appends the returned mesh', async () => {
      const created = {
        id: 7, name: 'newmesh', path: '/new', layout: 'grid', position: 0,
        created_at: '', color: '#38bdf8',
      };
      mockInvoke.mockResolvedValueOnce(created);

      const result = await useMeshStore.getState().createMesh('newmesh', '/new', '#38bdf8');

      expect(mockInvoke).toHaveBeenCalledWith('create_mesh', {
        name: 'newmesh', path: '/new', color: '#38bdf8',
      });
      expect(result).toEqual(created);
      const state = useMeshStore.getState();
      expect(state.meshes).toHaveLength(1);
      expect(state.meshesById.get(7)?.color).toBe('#38bdf8');
    });

    it('sends null color when none is provided', async () => {
      mockInvoke.mockResolvedValueOnce({ id: 8, name: 'm', path: '/m', layout: 'grid', position: 0, created_at: '' });
      await useMeshStore.getState().createMesh('m', '/m');
      expect(mockInvoke).toHaveBeenCalledWith('create_mesh', { name: 'm', path: '/m', color: null });
    });

    it('returns the backend error text and records it in the error slot', async () => {
      // Issue #2794: the failure is returned to the caller so the dialog can
      // show the real cause, instead of a `null` that left it to read the
      // shared `state.error` slot — which another request can overwrite.
      mockInvoke.mockRejectedValueOnce(new Error('Access denied creating repository workspace'));
      await expect(useMeshStore.getState().createMesh('m', '/m', '#fff'))
        .rejects.toThrow('Access denied creating repository workspace');
      expect(useMeshStore.getState().error).toContain('Access denied creating repository workspace');
    });

    it('returns this request\'s own failure when another store failure overlaps it', async () => {
      // The failure a caller reads must be the failure of ITS request: the
      // shared error slot may already hold a different one by the time the
      // dialog renders.
      mockInvoke.mockRejectedValueOnce(new Error('Access denied creating repository workspace'));
      const call = useMeshStore.getState().createMesh('m', '/m', '#fff');
      useMeshStore.setState({ error: 'a different failure from another request' });
      await expect(call).rejects.toThrow('Access denied creating repository workspace');
    });
  });

  describe('getDefaultProvider', () => {
    it('rejects instead of answering a hard-coded provider when the lookup fails', async () => {
      mockInvoke.mockRejectedValueOnce(new Error('preferences unavailable'));

      await expect(useMeshStore.getState().getDefaultProvider(1))
        .rejects.toThrow('preferences unavailable');
      expect(useMeshStore.getState().error).toContain('preferences unavailable');
    });

    it('returns the backend provider when the lookup succeeds', async () => {
      mockInvoke.mockResolvedValueOnce('kimi');

      await expect(useMeshStore.getState().getDefaultProvider(1)).resolves.toBe('kimi');
    });
  });

  describe('updateMeshColor', () => {
    it('optimistically updates the color in meshes and meshesById', async () => {
      const meshes = [
        { id: 1, name: 'a', path: '/a', layout: 'grid' as const, position: 0, created_at: '' },
      ];
      useMeshStore.setState({ meshes, meshesById: new Map(meshes.map(p => [p.id, p])) });
      mockInvoke.mockResolvedValueOnce(undefined);

      await useMeshStore.getState().updateMeshColor(1, '#a78bfa');

      expect(mockInvoke).toHaveBeenCalledWith('update_mesh_color', { meshId: 1, color: '#a78bfa' });
      const state = useMeshStore.getState();
      expect(state.meshes[0].color).toBe('#a78bfa');
      expect(state.meshesById.get(1)?.color).toBe('#a78bfa');
    });

    it('ignores update for unknown mesh id', async () => {
      useMeshStore.setState({ meshes: [], meshesById: new Map() });
      mockInvoke.mockResolvedValueOnce(undefined);
      await useMeshStore.getState().updateMeshColor(999, '#000');
      expect(useMeshStore.getState().meshes).toEqual([]);
    });
  });

  describe('updateMeshLayout', () => {
    it('updates layout in meshes and meshesById after the backend accepts the change', async () => {
      const meshes = [
        { id: 1, name: 'a', path: '/a', layout: 'grid' as const, position: 0, created_at: '' },
      ];
      useMeshStore.setState({
        meshes,
        meshesById: new Map(meshes.map(p => [p.id, p])),
      });
      mockInvoke.mockResolvedValueOnce(undefined);

      await useMeshStore.getState().updateMeshLayout(1, 'single');

      const state = useMeshStore.getState();
      expect(state.meshes[0].layout).toBe('single');
      expect(state.meshesById.get(1)?.layout).toBe('single');
      expect(mockInvoke).toHaveBeenCalledWith('update_mesh_layout', { meshId: 1, layout: 'single' });
    });

    it('ignores update for unknown mesh id', async () => {
      useMeshStore.setState({ meshes: [], meshesById: new Map() });
      mockInvoke.mockResolvedValueOnce(undefined);

      await useMeshStore.getState().updateMeshLayout(999, 'grid');

      expect(useMeshStore.getState().meshes).toEqual([]);
    });
  });

  // ---- Issue #2326: Mesh snapshot request and mutation authority ----
  //
  // Every case drives the real store methods with hand-settled promises, so the
  // assertion is about the collection a caller would render, not about which
  // IPC calls were made. A `list_meshes` response is one of three things: the
  // newest thing the store knows (it applies), an obsolete thing (it is dropped
  // and a single trailing read converges), or an outstanding thing (it waits).
  describe('snapshot authority (#2326)', () => {
    it('does not let an older read replace a newer accepted one', async () => {
      const older = deferred<Mesh[]>();
      const newer = deferred<Mesh[]>();
      // No third value is queued: if the store opens a replacement read here it
      // would fall through to the mock default and corrupt this test.
      mockInvoke
        .mockReturnValueOnce(older.promise)  // read A, started first
        .mockReturnValueOnce(newer.promise); // read B, started second

      const readA = useMeshStore.getState().fetchMeshes();
      const readB = useMeshStore.getState().fetchMeshes();

      // Newer accepted first...
      newer.resolve([mesh({ id: 2, name: 'newer' })]);
      await readB;
      expect(useMeshStore.getState().meshesById.get(2)?.name).toBe('newer');

      // ...then the older response lands and must be dropped, with the accepted
      // snapshot left alone.
      older.resolve([mesh({ id: 1, name: 'older' })]);
      await readA;

      const state = useMeshStore.getState();
      expect(state.meshesById.has(1)).toBe(false);
      expect(state.meshesById.get(2)?.name).toBe('newer');
      expect(state.error).toBeNull();

      // Nothing mutated, so the accepted snapshot already reflects every
      // committed write: dropping A converges it without a third IPC read, and
      // without re-entering `loading`.
      await settleReads();
      expect(useMeshStore.getState().loading).toBe(false);
      expect(useMeshStore.getState().meshesById.get(2)?.name).toBe('newer');
      expect(listMeshesCalls()).toBe(2);
    });

    it('applies both reads in order when the older one answers first', async () => {
      const older = deferred<Mesh[]>();
      const newer = deferred<Mesh[]>();
      mockInvoke
        .mockReturnValueOnce(older.promise)
        .mockReturnValueOnce(newer.promise);

      const readA = useMeshStore.getState().fetchMeshes();
      const readB = useMeshStore.getState().fetchMeshes();

      older.resolve([mesh({ id: 1, name: 'older' })]);
      await readA;
      expect(useMeshStore.getState().meshesById.get(1)?.name).toBe('older');

      newer.resolve([mesh({ id: 1, name: 'newer' })]);
      await readB;

      await settleReads();
      expect(useMeshStore.getState().meshesById.get(1)?.name).toBe('newer');
      expect(useMeshStore.getState().meshes[0].name).toBe('newer');
    });

    it('keeps an acknowledged rename when the snapshot that predates it lands', async () => {
      const stale = deferred<Mesh[]>();
      const trailing = deferred<Mesh[]>();
      seedMeshes([mesh({ id: 1, name: 'old' })]);
      mockInvoke
        .mockReturnValueOnce(stale.promise)   // read started before the rename
        .mockResolvedValueOnce(undefined)     // update_mesh_name
        .mockReturnValueOnce(trailing.promise);

      const refresh = useMeshStore.getState().refreshMeshes();
      await useMeshStore.getState().updateMeshName(1, 'saved-new-name');
      expect(useMeshStore.getState().meshesById.get(1)?.name).toBe('saved-new-name');

      stale.resolve([mesh({ id: 1, name: 'old' })]);
      await vi.waitFor(() => expect(useMeshStore.getState().loading).toBe(true));

      const state = useMeshStore.getState();
      expect(state.meshesById.get(1)?.name).toBe('saved-new-name');
      expect(state.meshes[0].name).toBe('saved-new-name');

      // `refreshMeshes` waits for the trailing read it caused, so it resolves
      // on an applied snapshot rather than on the discarded one.
      trailing.resolve([mesh({ id: 1, name: 'saved-new-name' })]);
      await refresh;
      await settleReads();
      expect(useMeshStore.getState().meshesById.get(1)?.name).toBe('saved-new-name');
      expect(useMeshStore.getState().loading).toBe(false);
    });

    it('keeps acknowledged colour and layout writes against a stale snapshot', async () => {
      const stale = deferred<Mesh[]>();
      const trailing = deferred<Mesh[]>();
      seedMeshes([mesh({ id: 1, name: 'alpha' })]);
      mockInvoke
        .mockReturnValueOnce(stale.promise)
        .mockResolvedValueOnce(undefined) // update_mesh_color
        .mockResolvedValueOnce(undefined) // update_mesh_layout
        .mockReturnValueOnce(trailing.promise);

      const read = useMeshStore.getState().fetchMeshes();
      await useMeshStore.getState().updateMeshColor(1, '#a78bfa');
      await useMeshStore.getState().updateMeshLayout(1, 'single');

      stale.resolve([mesh({ id: 1, name: 'alpha' })]);
      await read;
      await vi.waitFor(() => expect(useMeshStore.getState().loading).toBe(true));

      const row = useMeshStore.getState().meshesById.get(1);
      expect(row?.color).toBe('#a78bfa');
      expect(row?.layout).toBe('single');

      trailing.resolve([mesh({ id: 1, name: 'alpha', color: '#a78bfa', layout: 'single' })]);
      await settleReads();
    });

    it('keeps a created Mesh against a snapshot that predates it', async () => {
      const stale = deferred<Mesh[]>();
      const trailing = deferred<Mesh[]>();
      const created = mesh({ id: 2, name: 'fresh' });
      seedMeshes([mesh({ id: 1, name: 'alpha' })]);
      mockInvoke
        .mockReturnValueOnce(stale.promise)
        .mockResolvedValueOnce(created)      // create_mesh
        .mockReturnValueOnce(trailing.promise);

      const read = useMeshStore.getState().fetchMeshes();
      const result = await useMeshStore.getState().createMesh('fresh', '/repo/2');
      expect(result).toEqual(created);

      stale.resolve([mesh({ id: 1, name: 'alpha' })]);
      await read;
      await vi.waitFor(() => expect(useMeshStore.getState().loading).toBe(true));
      expect(useMeshStore.getState().meshes.map((m) => m.id)).toEqual([1, 2]);
      expect(useMeshStore.getState().meshesById.has(2)).toBe(true);

      trailing.resolve([mesh({ id: 1, name: 'alpha' }), created]);
      await settleReads();
      expect(useMeshStore.getState().meshesById.has(2)).toBe(true);
    });

    it('does not let a late snapshot resurrect a deleted Mesh', async () => {
      const stale = deferred<Mesh[]>();
      seedMeshes([DELETED_MESH, OTHER_MESH]);
      // No trailing value is queued: the post-delete refetch already applied the
      // revision this drop would have converged, so a replacement read would be
      // spurious IPC (and a leak into the next test's queue).
      mockInvoke
        .mockReturnValueOnce(stale.promise)   // read started before the delete
        .mockResolvedValueOnce(undefined)     // delete_mesh
        .mockResolvedValueOnce([OTHER_MESH]); // post-delete refetch

      const read = useMeshStore.getState().fetchMeshes();
      await expect(useMeshStore.getState().deleteMesh(1)).resolves.toBeUndefined();

      stale.resolve([DELETED_MESH, OTHER_MESH]);
      await read;

      await settleReads();
      const state = useMeshStore.getState();
      expect(state.meshes.map((m) => m.id)).toEqual([2]);
      expect(state.meshesById.has(1)).toBe(false);
      expect(state.loading).toBe(false);
    });

    it('does not let an older rejection replace a newer success with an error', async () => {
      const older = deferred<Mesh[]>();
      const newer = deferred<Mesh[]>();
      mockInvoke
        .mockReturnValueOnce(older.promise)
        .mockReturnValueOnce(newer.promise);

      const readA = useMeshStore.getState().fetchMeshes();
      const readB = useMeshStore.getState().fetchMeshes();

      newer.resolve([mesh({ id: 2, name: 'newer' })]);
      await readB;
      older.reject(new Error('old read failed'));
      await readA;

      // The obsolete failure is dropped: it never reaches `error`, and the
      // accepted snapshot it was racing stays on screen. The accepted snapshot
      // already reflects every committed write, so the drop converges without a
      // replacement read.
      await settleReads();
      expect(useMeshStore.getState().error).toBeNull();
      expect(useMeshStore.getState().meshesById.get(2)?.name).toBe('newer');
      expect(useMeshStore.getState().loading).toBe(false);
      expect(listMeshesCalls()).toBe(2);
    });

    it('keeps loading true while a newer read is outstanding, then settles it', async () => {
      const older = deferred<Mesh[]>();
      const newer = deferred<Mesh[]>();
      mockInvoke
        .mockReturnValueOnce(older.promise)
        .mockReturnValueOnce(newer.promise);

      const readA = useMeshStore.getState().fetchMeshes();
      const readB = useMeshStore.getState().fetchMeshes();
      expect(useMeshStore.getState().loading).toBe(true);

      // The newer read answers while the older is still outstanding: its own
      // completion must not report loading finished for the one still running.
      newer.resolve([mesh({ id: 2, name: 'newer' })]);
      await readB;
      expect(useMeshStore.getState().loading).toBe(true);
      expect(useMeshStore.getState().meshesById.get(2)?.name).toBe('newer');

      // The older read is dropped. Nothing mutated, so the newer snapshot already
      // converged the collection: loading settles and the store stays quiet
      // rather than opening a replacement read.
      older.resolve([mesh({ id: 1, name: 'older' })]);
      await readA;

      await settleReads();
      expect(useMeshStore.getState().loading).toBe(false);
      expect(useMeshStore.getState().meshesById.has(1)).toBe(false);
      expect(useMeshStore.getState().meshesById.get(2)?.name).toBe('newer');
      expect(listMeshesCalls()).toBe(2);
    });

    it('clears an older failure when the newer snapshot applies after it', async () => {
      const older = deferred<Mesh[]>();
      const newer = deferred<Mesh[]>();
      mockInvoke
        .mockReturnValueOnce(older.promise)
        .mockReturnValueOnce(newer.promise);

      const readA = useMeshStore.getState().fetchMeshes();
      const readB = useMeshStore.getState().fetchMeshes();

      // The older read fails while the newer one is still outstanding, so at
      // that moment it is still authoritative and owns the error.
      older.reject(new Error('older read failed'));
      await readA;
      expect(useMeshStore.getState().error).toContain('older read failed');

      // The newer snapshot then applies: it must take the error with it, or the
      // store shows a failure banner over fresh data for the rest of the session.
      newer.resolve([mesh({ id: 2, name: 'newer' })]);
      await readB;

      await settleReads();
      expect(useMeshStore.getState().error).toBeNull();
      expect(useMeshStore.getState().meshesById.get(2)?.name).toBe('newer');
    });

    it('does not let a snapshot overwrite an optimistic reorder still pending', async () => {
      const stale = deferred<Mesh[]>();
      const positions = deferred<void>();
      const trailing = deferred<Mesh[]>();
      seedMeshes([mesh({ id: 1, name: 'a' }), mesh({ id: 2, name: 'b' }), mesh({ id: 3, name: 'c' })]);
      mockInvoke
        .mockReturnValueOnce(stale.promise)      // read started before the drag
        .mockReturnValueOnce(positions.promise)  // update_mesh_positions, held open
        .mockReturnValueOnce(trailing.promise);  // convergence read after the drag settles

      const read = useMeshStore.getState().fetchMeshes();
      const reorder = useMeshStore.getState().reorderMeshes(3, 0);
      expect(useMeshStore.getState().meshes.map((m) => m.id)).toEqual([3, 1, 2]);

      stale.resolve([mesh({ id: 1, name: 'a' }), mesh({ id: 2, name: 'b' }), mesh({ id: 3, name: 'c' })]);
      await read;
      await settleReads();
      expect(useMeshStore.getState().meshes.map((m) => m.id)).toEqual([3, 1, 2]);
      expect(useMeshStore.getState().meshes.map((m) => m.position)).toEqual([0, 1, 2]);
      // No trailing read during the reorder window — it would be dropped too,
      // so the drag's own acknowledgement is what converges the order.
      expect(useMeshStore.getState().loading).toBe(false);

      positions.resolve();
      await reorder;
      await vi.waitFor(() => expect(useMeshStore.getState().loading).toBe(true));

      trailing.resolve([
        mesh({ id: 3, name: 'c', position: 0 }),
        mesh({ id: 1, name: 'a', position: 1 }),
        mesh({ id: 2, name: 'b', position: 2 }),
      ]);
      await settleReads();
      expect(useMeshStore.getState().meshes.map((m) => m.id)).toEqual([3, 1, 2]);
    });

    it('converges a trailing refresh that a second write supersedes, then stops', async () => {
      const stale = deferred<Mesh[]>();
      const firstTrailing = deferred<Mesh[]>();
      const secondTrailing = deferred<Mesh[]>();
      seedMeshes([mesh({ id: 1, name: 'old' })]);
      mockInvoke
        .mockReturnValueOnce(stale.promise)            // read started before both writes
        .mockResolvedValueOnce(undefined)              // update_mesh_name
        .mockReturnValueOnce(firstTrailing.promise)    // the refresh the drop starts
        .mockResolvedValueOnce(undefined)              // update_mesh_color, while it runs
        .mockReturnValueOnce(secondTrailing.promise);  // its one replacement

      const read = useMeshStore.getState().fetchMeshes();
      await useMeshStore.getState().updateMeshName(1, 'first');

      stale.resolve([mesh({ id: 1, name: 'old' })]);
      await read;
      await vi.waitFor(() => expect(useMeshStore.getState().loading).toBe(true));
      expect(useMeshStore.getState().meshesById.get(1)?.name).toBe('first');

      // A second write lands while the trailing refresh is in flight, so that
      // refresh is dropped too — and the acknowledged colour must survive it.
      await useMeshStore.getState().updateMeshColor(1, '#a78bfa');
      firstTrailing.resolve([mesh({ id: 1, name: 'first' })]);
      await vi.waitFor(() => expect(listMeshesCalls()).toBe(3));
      expect(useMeshStore.getState().meshesById.get(1)?.color).toBe('#a78bfa');

      secondTrailing.resolve([mesh({ id: 1, name: 'first', color: '#a78bfa' })]);
      await settleReads();
      const row = useMeshStore.getState().meshesById.get(1);
      expect(row?.name).toBe('first');
      expect(row?.color).toBe('#a78bfa');

      // The chain is bounded: a settled chain starts no further refresh.
      const readsAfterConvergence = listMeshesCalls();
      await vi.waitFor(() => expect(useMeshStore.getState().loading).toBe(false));
      expect(listMeshesCalls()).toBe(readsAfterConvergence);
    });

    it('recovers the persisted order when a reorder fails', async () => {
      seedMeshes([mesh({ id: 1, name: 'a' }), mesh({ id: 2, name: 'b' })]);
      // Keyed by command rather than by call order: this case is about what the
      // recovery read is allowed to do, so it must not depend on how many reads
      // reached the IPC seam first.
      mockInvoke.mockImplementation(async (cmd: string) => {
        if (cmd === 'update_mesh_positions') throw new Error('Constraint violation');
        if (cmd === 'list_meshes') return [mesh({ id: 1, name: 'a' }), mesh({ id: 2, name: 'b' })];
        return undefined;
      });

      await expect(useMeshStore.getState().reorderMeshes(2, 0)).rejects.toThrow('Constraint violation');

      await settleReads();
      // The recovery read starts outside the reorder window, so it is
      // authoritative and applies: the failed drag does not survive.
      expect(useMeshStore.getState().meshes.map((m) => m.id)).toEqual([1, 2]);
      expect(useMeshStore.getState().meshesById.get(2)?.position).toBe(1);
      expect(useMeshStore.getState().loading).toBe(false);
    });

    it('ignores a reorder of a Mesh this store never loaded', async () => {
      seedMeshes([mesh({ id: 1, name: 'a' })]);

      await useMeshStore.getState().reorderMeshes(99, 0);

      // Nothing moved, so there is nothing to persist: the previous code read
      // `updatedMeshes.map` on `undefined` and reported the TypeError as a
      // failed drag. No invoke is queued, so a rejection here would leak into
      // the next test's one-time mock queue.
      expect(mockInvoke).not.toHaveBeenCalled();
      expect(useMeshStore.getState().error).toBeNull();
      expect(useMeshStore.getState().meshes.map((m) => m.id)).toEqual([1]);
    });

    it('rejects refreshMeshes on failure and keeps fetchMeshes non-throwing', async () => {
      mockInvoke.mockRejectedValueOnce(new Error('DB unavailable'));

      await expect(useMeshStore.getState().refreshMeshes()).rejects.toThrow('DB unavailable');
      expect(useMeshStore.getState().error).toContain('DB unavailable');
      expect(useMeshStore.getState().loading).toBe(false);

      mockInvoke.mockRejectedValueOnce(new Error('still down'));

      await expect(useMeshStore.getState().fetchMeshes()).resolves.toBeUndefined();
      expect(useMeshStore.getState().error).toContain('still down');
      expect(useMeshStore.getState().loading).toBe(false);
    });

    it('keeps the previous row reference for a Mesh a refresh did not change', async () => {
      const alpha = mesh({ id: 1, name: 'alpha' });
      const beta = mesh({ id: 2, name: 'beta' });
      seedMeshes([alpha, beta]);
      mockInvoke.mockResolvedValueOnce([
        mesh({ id: 1, name: 'alpha' }),
        mesh({ id: 2, name: 'beta', color: '#fff' }),
      ]);

      await useMeshStore.getState().fetchMeshes();

      const state = useMeshStore.getState();
      // Both views hold the same reconciled objects, so a per-id selector skips
      // the render for a Mesh nothing changed on.
      expect(state.meshesById.get(1)).toBe(alpha);
      expect(state.meshes[0]).toBe(alpha);
      expect(state.meshesById.get(2)).not.toBe(beta);
      expect(state.meshesById.get(2)?.color).toBe('#fff');
    });
  });

  describe('failure contract (#3051)', () => {
    const cases: Array<{ action: string; command: string; run: () => Promise<unknown>; recordsError?: boolean }> = [
      { action: 'addMesh', command: 'add_mesh', run: () => useMeshStore.getState().addMesh() },
      { action: 'createMesh', command: 'create_mesh', run: () => useMeshStore.getState().createMesh('m', '/m') },
      { action: 'cloneMesh', command: 'clone_mesh_repo', run: () => useMeshStore.getState().cloneMesh('owner/repo', '/parent') },
      { action: 'deleteMesh', command: 'delete_mesh', run: () => useMeshStore.getState().deleteMesh(1) },
      { action: 'updateMeshLayout', command: 'update_mesh_layout', run: () => useMeshStore.getState().updateMeshLayout(1, 'single') },
      { action: 'updateMeshName', command: 'update_mesh_name', run: () => useMeshStore.getState().updateMeshName(1, 'renamed') },
      { action: 'updateMeshColor', command: 'update_mesh_color', run: () => useMeshStore.getState().updateMeshColor(1, '#fff') },
      { action: 'reorderMeshes', command: 'update_mesh_positions', run: () => useMeshStore.getState().reorderMeshes(2, 0) },
    ];

    it.each(cases)('$action records the failure and rejects', async ({ command, run, recordsError = true }) => {
      seedMeshes([mesh({ id: 1, name: 'a' }), mesh({ id: 2, name: 'b' })]);
      mockInvoke.mockImplementation(async (cmd: string) => {
        if (cmd === command) throw new Error(`${command} failed`);
        if (cmd === 'list_meshes') return [mesh({ id: 1, name: 'a' }), mesh({ id: 2, name: 'b' })];
        return undefined;
      });

      await expect(run()).rejects.toThrow(`${command} failed`);
      if (recordsError) expect(useMeshStore.getState().error).toContain(`${command} failed`);
    });
  });
});
