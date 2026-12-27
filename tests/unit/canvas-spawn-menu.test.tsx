/**
 * Issue #1536 — CanvasSpawnMenu lifecycle tests.
 *
 * Senior review caught a UI lockout trap in the modal's mount logic:
 * an earlier iteration unconditionally mounted a Modal that fell
 * back to the sidebar's selection / first mesh whenever the store
 * id was `null`, so closing the modal via Escape or backdrop would
 * set the id back to `null`, the fallback would re-resolve to a real
 * mesh, the modal would re-render, and the user would be unable to
 * dismiss it.
 *
 * The fix moves the resolution to the CALLER (AgentNodeView's
 * `onOpenSpawnMenu` callback always sets a concrete mesh id) and
 * makes the modal a pure prop-driven renderer that closes the
 * store flag if the requested mesh disappears. These tests pin the
 * lifecycle contract so a future "convenience" refactor doesn't
 * reintroduce the trap.
 *
 * Reactivity hygiene (senior-review round 4):
 *   - `useProviderList` is mocked to a static list so the IPC-backed
 *     cache doesn't run an unmocked background fetch and trigger
 *     `publish()` during/after the test (the source of the four
 *     `act(...)` warnings).
 *   - `fireEvent.click` is used throughout instead of raw DOM
 *     `.click()` so React's batching is preserved.
 */
import { describe, it, expect, beforeEach, vi } from 'vitest';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { CanvasSpawnMenu } from '../../src/components/AgentNodeView/CanvasSpawnMenu';
import { useUIStore } from '../../src/stores/uiStore';
import { useMeshStore } from '../../src/stores/meshStore';
import { useAgentNodeStore } from '../../src/stores/agentNodeStore';
import type { Mesh } from '../../src/types/generated/Mesh';
import type { AgentNode } from '../../src/types/generated/AgentNode';

// Mock the shared provider cache (issue #1502) so the test doesn't
// run an unmocked background IPC fetch. Without this, `useSyncExternalStore`
// would publish mid-test, generating the four `act(...)` stderr warnings
// that senior review caught.
const { providerList, providerReadiness, retryProviderListMock } = vi.hoisted(() => ({
  providerReadiness: { current: { status: 'loaded', error: null } },
  retryProviderListMock: vi.fn(),
  providerList: {
    current: [{
      id: 'claude',
      label: 'Claude Code',
      icon: '',
      harness_id: 'claude',
      provider_id: 'claude',
      is_proxied: false,
      group_key: 'claude',
      resumable: true,
    }],
  },
}));

vi.mock('../../src/hooks/useProviderList', () => ({
  useProviderList: () => providerList.current,
  useProviderReadiness: () => providerReadiness.current,
  retryProviderList: retryProviderListMock,
  __resetSharedProviderListForTests: () => undefined,
}));

// `GroupedProviderMenu` is the real spawn surface; mock it so the
// tests don't drag the IPC layer into a render that only exercises
// mount/unmount. The mock exposes BOTH a plain click and an
// alt-click so the worktree-toggle path can be exercised.
vi.mock('../../src/components/Providers/GroupedProviderMenu', () => ({
  GroupedProviderMenu: ({ onSelect, initialConfigurationId }: {
    onSelect: (id: string, alt: boolean, configurationId?: string, loginId?: string) => void;
    initialConfigurationId?: string;
  }) => (
    <div data-testid="fake-grouped-provider-menu" data-initial-configuration-id={initialConfigurationId ?? ''}>
      <button type="button" data-testid="fake-spawn-login-pick" onClick={() => onSelect('codex', false, 'launch/fast', 'work')}>Pick Work configuration</button>
      <button
        type="button"
        data-testid="fake-spawn-pick"
        onClick={() => onSelect('claude', false)}
      >
        Pick Claude
      </button>
      <button
        type="button"
        data-testid="fake-spawn-pick-alt"
        onClick={() => onSelect('claude', true)}
      >
        Alt+Pick Claude
      </button>
    </div>
  ),
}));

const MESH: Mesh = {
  id: 7,
  name: 'Repo Seven',
  path: '/r7',
  layout: 'grid',
  position: 0,
  created_at: '2026-01-01T00:00:00Z',
  build_command: null,
  run_command: null,
  model: null,
  effort: null,
  // use_worktree=true so the alt-toggle test has something to invert
  // against (the inverting behavior is only meaningful when the mesh
  // has a non-default worktree setting).
  use_worktree: true,
  worktree_mode: null,
  default_provider: null,
  base_ref: 'main',
  scratchpad: '',
  sandbox: false,
  pre_spawn_pool_size: 1,
  color: null,

  root_build_command: null,
  root_run_command: null,

  circuit_run_capacity: 2,
  worktree_directory: null,
};

const ROOT_MESH: Mesh = { ...MESH, use_worktree: false };

const CLAUDE_PROVIDER = {
  id: 'claude',
  label: 'Claude Code',
  icon: '',
  harness_id: 'claude',
  provider_id: 'claude',
  is_proxied: false,
  group_key: 'claude',
  resumable: true,
};

type SelectSpy = ReturnType<typeof vi.fn>;

function mockSelect(selectSpy: SelectSpy, spawnSpy?: SelectSpy): void {
  useAgentNodeStore.setState({
    selectProviderForMesh: selectSpy as unknown as ReturnType<typeof useAgentNodeStore.getState>['selectProviderForMesh'],
    ...(spawnSpy
      ? { spawnAgent: spawnSpy as unknown as ReturnType<typeof useAgentNodeStore.getState>['spawnAgent'] }
      : {}),
  });
}

beforeEach(() => {
  providerList.current = [CLAUDE_PROVIDER];
  providerReadiness.current = { status: 'loaded', error: null };
  retryProviderListMock.mockReset();
  useUIStore.setState({ canvasSpawnMenuMeshId: null, canvasSpawnMenuOptions: null });
  useMeshStore.setState({ meshes: [], meshesById: new Map(), selectedMeshId: null });
  // Restore the real (non-mocked) `selectProviderForMesh` between tests
  // — `useAgentNodeStore.setState` patches are scoped to each test.
  useAgentNodeStore.setState({});
  useAgentNodeStore.setState({ nodesById: {}, nodeIds: [], nodeErrors: {}, taskRequests: {} });
});

describe('CanvasSpawnMenu mount lifecycle (issue #1536)', () => {
  it('carries the palette prompt together with the shared menu configuration and login pick', async () => {
    useMeshStore.setState({ meshes: [MESH], meshesById: new Map([[MESH.id, MESH]]) });
    useUIStore.getState().openCanvasSpawnMenu(MESH.id, { providerId: 'codex', initialPrompt: 'Fix the issue' });
    const selectSpy = vi.fn().mockResolvedValue(undefined);
    useAgentNodeStore.setState({ selectProviderForMesh: selectSpy });
    render(<CanvasSpawnMenu meshId={MESH.id} />);
    fireEvent.click(screen.getByTestId('fake-spawn-login-pick'));
    await waitFor(() => expect(selectSpy).toHaveBeenCalledWith(MESH.id, MESH.name, MESH.path,
      'codex', true, 'Fix the issue', 'launch/fast', 'work', expect.any(Function)));
    await waitFor(() => expect(useUIStore.getState().canvasSpawnMenuOptions).toBeNull());
  });
  it('hands the requested launch configuration to the shared picker', () => {
    useMeshStore.setState({ meshes: [MESH], meshesById: new Map([[MESH.id, MESH]]) });
    useUIStore.getState().openCanvasSpawnMenu(MESH.id, { providerId: 'codex', configurationId: 'launch/fast' });

    render(<CanvasSpawnMenu meshId={MESH.id} />);

    expect(screen.getByTestId('fake-grouped-provider-menu').dataset.initialConfigurationId).toBe('launch/fast');
  });

  it('shows provider loading instead of claiming no agent CLIs are installed', () => {
    providerList.current = [];
    providerReadiness.current = { status: 'loading', error: null };
    useMeshStore.setState({ meshes: [MESH], meshesById: new Map([[MESH.id, MESH]]) });
    useUIStore.setState({ canvasSpawnMenuMeshId: MESH.id });

    render(<CanvasSpawnMenu meshId={MESH.id} />);

    expect(screen.getByTestId('canvas-spawn-menu-provider-loading').textContent).toContain('Loading launch choices');
    expect(screen.queryByTestId('canvas-spawn-menu-empty-state')).toBeNull();
    expect(screen.queryByTestId('fake-grouped-provider-menu')).toBeNull();
  });

  it('shows provider catalogue failure and offers retry instead of the no-agent empty state', () => {
    providerList.current = [];
    providerReadiness.current = { status: 'failed', error: 'backend unavailable' };
    useMeshStore.setState({ meshes: [MESH], meshesById: new Map([[MESH.id, MESH]]) });
    useUIStore.setState({ canvasSpawnMenuMeshId: MESH.id });

    render(<CanvasSpawnMenu meshId={MESH.id} />);

    expect(screen.getByTestId('canvas-spawn-menu-provider-error').textContent).toContain('backend unavailable');
    expect(screen.queryByTestId('canvas-spawn-menu-empty-state')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    expect(retryProviderListMock).toHaveBeenCalledOnce();
  });

  it('renders the spawn dialog for the requested mesh', () => {
    useMeshStore.setState({ meshes: [MESH], meshesById: new Map([[MESH.id, MESH]]) });
    useUIStore.setState({ canvasSpawnMenuMeshId: MESH.id });

    render(<CanvasSpawnMenu meshId={MESH.id} />);

    const dialog = screen.getByRole('dialog', { name: 'Spawn agent' });
    expect(dialog.textContent).toContain(MESH.name);
  });

  it('closes the store flag and bails when the requested mesh disappears between open and render', () => {
    // App.tsx stores `canvasSpawnMenuMeshId = 7` (e.g. from a click),
    // but the mesh was deleted between the click and the next render
    // (e.g. `deleteMesh` resolved between frames). The modal must NOT
    // fall back to the first mesh — it must reset the store flag so
    // the next open call re-resolves.
    useMeshStore.setState({ meshes: [], meshesById: new Map() });
    useUIStore.setState({ canvasSpawnMenuMeshId: 7 });

    render(<CanvasSpawnMenu meshId={7} />);

    expect(useUIStore.getState().canvasSpawnMenuMeshId).toBeNull();
    expect(screen.queryByRole('dialog', { name: 'Spawn agent' })).toBeNull();
  });

  it('selecting a provider keeps the dialog open and delegates to selectProviderForMesh', async () => {
    useMeshStore.setState({ meshes: [MESH], meshesById: new Map([[MESH.id, MESH]]) });
    useUIStore.setState({ canvasSpawnMenuMeshId: MESH.id });
    const selectSpy = vi.fn(async (...args: unknown[]) => {
      const onCreated = args[8] as ((node: { id: number }) => void) | undefined;
      onCreated?.({ id: 42 });
      return undefined;
    });
    useAgentNodeStore.setState({
      selectProviderForMesh: selectSpy as unknown as ReturnType<typeof useAgentNodeStore.getState>['selectProviderForMesh'],
    });

    render(<CanvasSpawnMenu meshId={MESH.id} />);

    // fireEvent.click — raw .click() bypasses React's batching and
    // causes `act(...)` warnings (senior-review round 4).
    fireEvent.click(screen.getByTestId('fake-spawn-pick'));

    await waitFor(() => {
      expect(selectSpy).toHaveBeenCalledWith(7, 'Repo Seven', '/r7', 'claude', true, undefined, undefined, undefined, expect.any(Function));
    });
    await screen.findByTestId('canvas-spawn-menu-busy');
    expect(useUIStore.getState().canvasSpawnMenuMeshId).toBe(MESH.id);
  });

  it('alt+click toggles the worktree override against the mesh default', async () => {
    // Senior-review finding: altKey must TOGGLE the mesh's configured
    // `use_worktree`, not be passed through as the literal flag.
    useMeshStore.setState({ meshes: [MESH], meshesById: new Map([[MESH.id, MESH]]) });
    useUIStore.setState({ canvasSpawnMenuMeshId: MESH.id });
    const selectSpy = vi.fn().mockResolvedValue(undefined);
    useAgentNodeStore.setState({
      selectProviderForMesh: selectSpy as unknown as ReturnType<typeof useAgentNodeStore.getState>['selectProviderForMesh'],
    });

    render(<CanvasSpawnMenu meshId={MESH.id} />);

    fireEvent.click(screen.getByTestId('fake-spawn-pick-alt'));
    // MESH.use_worktree = true; altKey = true → invert → false
    await waitFor(() => {
      expect(selectSpy).toHaveBeenCalledWith(7, 'Repo Seven', '/r7', 'claude', false, undefined, undefined, undefined, expect.any(Function));
    });
  });

  it('marks setup instructions with the external icon when no agent CLI is installed', () => {
    providerList.current = [{
      id: 'terminal',
      label: 'Terminal',
      icon: 'T',
      harness_id: 'terminal',
      provider_id: null,
      is_proxied: false,
      group_key: 'terminal',
      resumable: false,
    }];
    useMeshStore.setState({ meshes: [MESH], meshesById: new Map([[MESH.id, MESH]]) });
    useUIStore.setState({ canvasSpawnMenuMeshId: MESH.id });

    render(<CanvasSpawnMenu meshId={MESH.id} />);

    const link = screen.getByRole('link', { name: /View setup instructions/ });
    expect(link.textContent).not.toContain('↗');
    expect(link.querySelector('svg')).not.toBeNull();
  });
});

describe('CanvasSpawnMenu spawn location (issue #2960)', () => {
  it('shows the mesh default as the spawn location', () => {
    useMeshStore.setState({ meshes: [MESH], meshesById: new Map([[MESH.id, MESH]]) });
    useUIStore.setState({ canvasSpawnMenuMeshId: MESH.id });

    render(<CanvasSpawnMenu meshId={MESH.id} />);

    expect((screen.getByTestId('canvas-spawn-location-worktree') as HTMLInputElement).checked).toBe(true);
    expect((screen.getByTestId('canvas-spawn-location-mesh-root') as HTMLInputElement).checked).toBe(false);
  });

  it('shows the mesh root as the spawn location when the mesh does not use worktrees', () => {
    useMeshStore.setState({ meshes: [ROOT_MESH], meshesById: new Map([[ROOT_MESH.id, ROOT_MESH]]) });
    useUIStore.setState({ canvasSpawnMenuMeshId: ROOT_MESH.id });

    render(<CanvasSpawnMenu meshId={ROOT_MESH.id} />);

    expect((screen.getByTestId('canvas-spawn-location-mesh-root') as HTMLInputElement).checked).toBe(true);
    expect((screen.getByTestId('canvas-spawn-location-worktree') as HTMLInputElement).checked).toBe(false);
  });

  it('spawns in the mesh root once the location radio is changed', async () => {
    useMeshStore.setState({ meshes: [MESH], meshesById: new Map([[MESH.id, MESH]]) });
    useUIStore.setState({ canvasSpawnMenuMeshId: MESH.id });
    const selectSpy = vi.fn().mockResolvedValue(undefined);
    mockSelect(selectSpy);

    render(<CanvasSpawnMenu meshId={MESH.id} />);

    fireEvent.click(screen.getByTestId('canvas-spawn-location-mesh-root'));
    expect((screen.getByTestId('canvas-spawn-location-mesh-root') as HTMLInputElement).checked).toBe(true);

    fireEvent.click(screen.getByTestId('fake-spawn-pick'));

    await waitFor(() => expect(selectSpy).toHaveBeenCalled());
    expect(selectSpy.mock.calls[0][4]).toBe(false);
  });

  it('moves the visible location with an alt+click so the radio matches the spawn', async () => {
    useMeshStore.setState({ meshes: [MESH], meshesById: new Map([[MESH.id, MESH]]) });
    useUIStore.setState({ canvasSpawnMenuMeshId: MESH.id });
    const selectSpy = vi.fn().mockResolvedValue(undefined);
    mockSelect(selectSpy);

    render(<CanvasSpawnMenu meshId={MESH.id} />);

    fireEvent.click(screen.getByTestId('fake-spawn-pick-alt'));

    await waitFor(() => expect(selectSpy).toHaveBeenCalled());
    expect((screen.getByTestId('canvas-spawn-location-mesh-root') as HTMLInputElement).checked).toBe(true);
    expect((screen.getByTestId('canvas-spawn-location-worktree') as HTMLInputElement).checked).toBe(false);
    expect(screen.getByTestId('canvas-spawn-location').textContent).toContain('Overriding the mesh default for this spawn.');
  });
});

describe('CanvasSpawnMenu spawn failure recovery (issue #2960)', () => {
  it('keeps the dialog open and shows the failure inline instead of dropping to an empty canvas', async () => {
    useMeshStore.setState({ meshes: [MESH], meshesById: new Map([[MESH.id, MESH]]) });
    useUIStore.setState({ canvasSpawnMenuMeshId: MESH.id });
    const selectSpy = vi.fn().mockRejectedValue(new Error('worktree provisioning failed'));
    mockSelect(selectSpy);

    render(<CanvasSpawnMenu meshId={MESH.id} />);

    fireEvent.click(screen.getByTestId('fake-spawn-pick'));

    const banner = await screen.findByTestId('canvas-spawn-menu-error');
    expect(banner.textContent).toContain('worktree provisioning failed');
    expect(banner.textContent).toContain('Retrying starts a fresh spawn in a worktree.');
    expect(useUIStore.getState().canvasSpawnMenuMeshId).toBe(MESH.id);
    expect(screen.getByRole('dialog', { name: 'Spawn agent' })).not.toBeNull();
    expect(screen.getByTestId('canvas-spawn-menu-retry')).not.toBeNull();
  });

  it('names the mesh root in the failure detail when the mesh does not use worktrees', async () => {
    useMeshStore.setState({ meshes: [ROOT_MESH], meshesById: new Map([[ROOT_MESH.id, ROOT_MESH]]) });
    useUIStore.setState({ canvasSpawnMenuMeshId: ROOT_MESH.id });
    const selectSpy = vi.fn().mockRejectedValue(new Error('project folder unavailable'));
    mockSelect(selectSpy);

    render(<CanvasSpawnMenu meshId={ROOT_MESH.id} />);

    fireEvent.click(screen.getByTestId('fake-spawn-pick'));

    const banner = await screen.findByTestId('canvas-spawn-menu-error');
    expect(banner.textContent).toContain('Retrying starts a fresh spawn in the mesh root.');
  });


  it('keeps the dialog open until the created node launches and reports a launch failure inline', async () => {
    useMeshStore.setState({ meshes: [MESH], meshesById: new Map([[MESH.id, MESH]]) });
    useUIStore.setState({ canvasSpawnMenuMeshId: MESH.id });
    const selectSpy = vi.fn(async (...args: unknown[]) => {
      const onCreated = args[8] as ((node: { id: number }) => void) | undefined;
      onCreated?.({ id: 42 });
      return undefined;
    });
    mockSelect(selectSpy);
    const idleNode = { id: 42, status: 'idle' } as unknown as AgentNode;
    useAgentNodeStore.setState({ nodesById: { 42: idleNode }, nodeIds: [42] });

    render(<CanvasSpawnMenu meshId={MESH.id} />);

    fireEvent.click(screen.getByTestId('fake-spawn-pick'));

    await screen.findByTestId('canvas-spawn-menu-busy');
    expect(useUIStore.getState().canvasSpawnMenuMeshId).toBe(MESH.id);

    act(() => {
      useAgentNodeStore.setState({
        nodesById: { 42: { ...idleNode, status: 'error' } },
        nodeIds: [42],
        nodeErrors: { 42: 'git worktree add failed' },
      });
    });

    const banner = await screen.findByTestId('canvas-spawn-menu-error');
    expect(banner.textContent).toContain('git worktree add failed');
    expect(screen.getByTestId('canvas-spawn-menu-retry').textContent).toBe('Retry launch');
  });

  it('retries the failed spawn with the same provider', async () => {
    useMeshStore.setState({ meshes: [MESH], meshesById: new Map([[MESH.id, MESH]]) });
    useUIStore.setState({ canvasSpawnMenuMeshId: MESH.id });
    const selectSpy = vi.fn()
      .mockRejectedValueOnce(new Error('worktree provisioning failed'))
      .mockResolvedValue(undefined);
    mockSelect(selectSpy);

    render(<CanvasSpawnMenu meshId={MESH.id} />);

    fireEvent.click(screen.getByTestId('fake-spawn-pick'));
    await screen.findByTestId('canvas-spawn-menu-error');

    fireEvent.click(screen.getByTestId('canvas-spawn-menu-retry'));

    await waitFor(() => expect(selectSpy).toHaveBeenCalledTimes(2));
    expect(selectSpy.mock.calls[1].slice(0, 8)).toEqual(selectSpy.mock.calls[0].slice(0, 8));
    await waitFor(() => expect(useUIStore.getState().canvasSpawnMenuMeshId).toBeNull());
  });

  it('offers a one-click mesh-root retry for a failed worktree spawn', async () => {
    useMeshStore.setState({ meshes: [MESH], meshesById: new Map([[MESH.id, MESH]]) });
    useUIStore.setState({ canvasSpawnMenuMeshId: MESH.id });
    const selectSpy = vi.fn()
      .mockRejectedValueOnce(new Error('worktree provisioning failed'))
      .mockResolvedValue(undefined);
    mockSelect(selectSpy);

    render(<CanvasSpawnMenu meshId={MESH.id} />);

    fireEvent.click(screen.getByTestId('fake-spawn-pick'));
    await screen.findByTestId('canvas-spawn-menu-error');

    fireEvent.click(screen.getByTestId('canvas-spawn-menu-root-retry'));

    await waitFor(() => expect(selectSpy).toHaveBeenCalledTimes(2));
    expect(selectSpy.mock.calls[1][4]).toBe(false);
    expect((screen.getByTestId('canvas-spawn-location-mesh-root') as HTMLInputElement).checked).toBe(true);
  });

  it('retries the node it already created instead of creating a second one', async () => {
    useMeshStore.setState({ meshes: [MESH], meshesById: new Map([[MESH.id, MESH]]) });
    useUIStore.getState().openCanvasSpawnMenu(MESH.id, { initialPrompt: 'Fix the issue' });
    const selectSpy = vi.fn(async (...args: unknown[]) => {
      const onCreated = args[8] as ((node: { id: number }) => void) | undefined;
      onCreated?.({ id: 42 });
      throw new Error('harness exited immediately');
    });
    const spawnSpy = vi.fn().mockResolvedValue(undefined);
    mockSelect(selectSpy, spawnSpy);

    render(<CanvasSpawnMenu meshId={MESH.id} />);

    fireEvent.click(screen.getByTestId('fake-spawn-pick'));
    await screen.findByTestId('canvas-spawn-menu-error');

    expect(screen.getByTestId('canvas-spawn-menu-retry').textContent).toBe('Retry launch');
    expect(screen.getByTestId('canvas-spawn-menu-root-retry')).not.toBeNull();
    expect((screen.getByTestId('canvas-spawn-location') as HTMLFieldSetElement).disabled).toBe(true);

    fireEvent.click(screen.getByTestId('canvas-spawn-menu-retry'));

    await waitFor(() => expect(spawnSpy).toHaveBeenCalled());
    expect(selectSpy).toHaveBeenCalledTimes(1);
    expect(spawnSpy.mock.calls[0][0]).toBe(42);
    expect(spawnSpy.mock.calls[0][1]).toBe('claude');
    expect(spawnSpy.mock.calls[0][2]).toEqual({ prefill: 'Fix the issue' });
  });

  it('reports a failed relaunch inline instead of closing the dialog', async () => {
    useMeshStore.setState({ meshes: [MESH], meshesById: new Map([[MESH.id, MESH]]) });
    useUIStore.setState({ canvasSpawnMenuMeshId: MESH.id });
    const selectSpy = vi.fn(async (...args: unknown[]) => {
      const onCreated = args[8] as ((node: { id: number }) => void) | undefined;
      onCreated?.({ id: 42 });
      throw new Error('harness exited immediately');
    });
    const failedNode = { id: 42, status: 'error', use_worktree: true } as unknown as AgentNode;
    const spawnSpy = vi.fn(async () => {
      act(() => {
        useAgentNodeStore.setState({
          nodesById: { 42: { ...failedNode, status: 'spawning' } },
          nodeIds: [42],
          nodeErrors: {},
        });
      });
      return undefined;
    });
    mockSelect(selectSpy, spawnSpy);
    useAgentNodeStore.setState({ nodesById: { 42: failedNode }, nodeIds: [42], nodeErrors: { 42: 'git worktree add failed' } });

    render(<CanvasSpawnMenu meshId={MESH.id} />);

    fireEvent.click(screen.getByTestId('fake-spawn-pick'));
    await screen.findByTestId('canvas-spawn-menu-error');

    fireEvent.click(screen.getByTestId('canvas-spawn-menu-retry'));

    await waitFor(() => expect(spawnSpy).toHaveBeenCalled());
    expect(screen.queryByTestId('canvas-spawn-menu-error')).toBeNull();

    await act(async () => {
      useAgentNodeStore.setState({
        nodesById: { 42: { ...failedNode, status: 'error' } },
        nodeIds: [42],
        nodeErrors: { 42: 'git worktree add failed again' },
      });
      await new Promise(resolve => setTimeout(resolve, 0));
    });

    const banner = await screen.findByTestId('canvas-spawn-menu-error');
    expect(banner.textContent).toContain('git worktree add failed again');
    expect(useUIStore.getState().canvasSpawnMenuMeshId).toBe(MESH.id);

    fireEvent.click(screen.getByTestId('canvas-spawn-menu-retry'));

    await waitFor(() => expect(spawnSpy).toHaveBeenCalledTimes(2));
    expect(selectSpy).toHaveBeenCalledTimes(1);
  });

  it('closes the dialog when the relaunched node starts running', async () => {
    useMeshStore.setState({ meshes: [MESH], meshesById: new Map([[MESH.id, MESH]]) });
    useUIStore.setState({ canvasSpawnMenuMeshId: MESH.id });
    const selectSpy = vi.fn(async (...args: unknown[]) => {
      const onCreated = args[8] as ((node: { id: number }) => void) | undefined;
      onCreated?.({ id: 42 });
      throw new Error('harness exited immediately');
    });
    const failedNode = { id: 42, status: 'error', use_worktree: true } as unknown as AgentNode;
    const spawnSpy = vi.fn(async () => {
      act(() => {
        useAgentNodeStore.setState({
          nodesById: { 42: { ...failedNode, status: 'spawning' } },
          nodeIds: [42],
          nodeErrors: {},
        });
      });
      return undefined;
    });
    mockSelect(selectSpy, spawnSpy);
    useAgentNodeStore.setState({ nodesById: { 42: failedNode }, nodeIds: [42], nodeErrors: { 42: 'git worktree add failed' } });

    render(<CanvasSpawnMenu meshId={MESH.id} />);

    fireEvent.click(screen.getByTestId('fake-spawn-pick'));
    await screen.findByTestId('canvas-spawn-menu-error');

    fireEvent.click(screen.getByTestId('canvas-spawn-menu-retry'));

    await waitFor(() => expect(spawnSpy).toHaveBeenCalled());

    await act(async () => {
      useAgentNodeStore.setState({
        nodesById: { 42: { ...failedNode, status: 'running' } },
        nodeIds: [42],
        nodeErrors: {},
      });
      await new Promise(resolve => setTimeout(resolve, 0));
    });

    await waitFor(() => expect(useUIStore.getState().canvasSpawnMenuMeshId).toBeNull());
  });

  it('reports the spawn in flight and ignores a second pick while it runs', async () => {
    useMeshStore.setState({ meshes: [MESH], meshesById: new Map([[MESH.id, MESH]]) });
    useUIStore.setState({ canvasSpawnMenuMeshId: MESH.id });
    const selectSpy = vi.fn(() => new Promise<never>(() => {}));
    mockSelect(selectSpy);

    render(<CanvasSpawnMenu meshId={MESH.id} />);

    fireEvent.click(screen.getByTestId('fake-spawn-pick'));

    await screen.findByTestId('canvas-spawn-menu-busy');
    expect(screen.getByRole('dialog', { name: 'Spawn agent' })).not.toBeNull();

    fireEvent.click(screen.getByTestId('fake-spawn-pick'));

    expect(selectSpy).toHaveBeenCalledTimes(1);
  });

  it('clears the failure when another provider is picked', async () => {
    useMeshStore.setState({ meshes: [MESH], meshesById: new Map([[MESH.id, MESH]]) });
    useUIStore.setState({ canvasSpawnMenuMeshId: MESH.id });
    const selectSpy = vi.fn()
      .mockRejectedValueOnce(new Error('worktree provisioning failed'))
      .mockResolvedValue(undefined);
    mockSelect(selectSpy);

    render(<CanvasSpawnMenu meshId={MESH.id} />);

    fireEvent.click(screen.getByTestId('fake-spawn-pick'));
    await screen.findByTestId('canvas-spawn-menu-error');

    fireEvent.click(screen.getByTestId('fake-spawn-login-pick'));

    await waitFor(() => expect(screen.queryByTestId('canvas-spawn-menu-error')).toBeNull());
    expect(selectSpy).toHaveBeenCalledTimes(2);
    expect(selectSpy.mock.calls[1][3]).toBe('codex');
  });

  it('closes the dialog once the created node reports that the agent is running', async () => {
    useMeshStore.setState({ meshes: [MESH], meshesById: new Map([[MESH.id, MESH]]) });
    useUIStore.setState({ canvasSpawnMenuMeshId: MESH.id });
    const selectSpy = vi.fn(async (...args: unknown[]) => {
      const onCreated = args[8] as ((node: { id: number }) => void) | undefined;
      onCreated?.({ id: 42 });
      return undefined;
    });
    mockSelect(selectSpy);
    const idleNode = { id: 42, status: 'idle', use_worktree: true } as unknown as AgentNode;
    useAgentNodeStore.setState({ nodesById: { 42: idleNode }, nodeIds: [42] });

    render(<CanvasSpawnMenu meshId={MESH.id} />);

    fireEvent.click(screen.getByTestId('fake-spawn-pick'));

    await waitFor(() => expect(screen.getByTestId('canvas-spawn-menu-busy').textContent).toContain('Starting agent'));
    expect(useUIStore.getState().canvasSpawnMenuMeshId).toBe(MESH.id);
    expect(screen.getByTestId('canvas-spawn-location').closest('[inert]')).not.toBeNull();

    await act(async () => {
      useAgentNodeStore.setState({
        nodesById: { 42: { ...idleNode, status: 'spawning' } },
        nodeIds: [42],
      });
      await new Promise(resolve => setTimeout(resolve, 0));
    });

    expect(useUIStore.getState().canvasSpawnMenuMeshId).toBe(MESH.id);
    expect(screen.getByTestId('canvas-spawn-menu-busy')).not.toBeNull();

    act(() => {
      useAgentNodeStore.setState({
        nodesById: { 42: { ...idleNode, status: 'running' } },
        nodeIds: [42],
      });
    });

    await waitFor(() => expect(useUIStore.getState().canvasSpawnMenuMeshId).toBeNull());
    expect(screen.queryByTestId('canvas-spawn-menu-busy')).toBeNull();
    expect(screen.getByTestId('canvas-spawn-location').closest('[inert]')).toBeNull();
  });

  it('closes the dialog when the created node asks for its task', async () => {
    useMeshStore.setState({ meshes: [MESH], meshesById: new Map([[MESH.id, MESH]]) });
    useUIStore.setState({ canvasSpawnMenuMeshId: MESH.id });
    mockSelect(vi.fn(async (...args: unknown[]) => {
      (args[8] as (node: { id: number }) => void)({ id: 42 });
    }));
    const idleNode = { id: 42, status: 'idle', use_worktree: false, provider: 'claude-cloud' } as unknown as AgentNode;
    useAgentNodeStore.setState({ nodesById: { 42: idleNode }, nodeIds: [42] });
    render(<CanvasSpawnMenu meshId={MESH.id} />);
    fireEvent.click(screen.getByTestId('fake-spawn-pick'));
    await waitFor(() => expect(screen.getByTestId('canvas-spawn-menu-busy').textContent).toContain('Starting agent'));

    act(() => { useAgentNodeStore.setState({ taskRequests: { 42: true } }); });

    await waitFor(() => expect(useUIStore.getState().canvasSpawnMenuMeshId).toBeNull());
  });

  it('starts a second node in the mesh root when the launch of the first one failed', async () => {
    useMeshStore.setState({ meshes: [MESH], meshesById: new Map([[MESH.id, MESH]]) });
    useUIStore.setState({ canvasSpawnMenuMeshId: MESH.id });
    const selectSpy = vi.fn(async (...args: unknown[]) => {
      const onCreated = args[8] as ((node: { id: number }) => void) | undefined;
      if (selectSpy.mock.calls.length === 1) {
        onCreated?.({ id: 42 });
        throw new Error('harness exited immediately');
      }
      return undefined;
    });
    const spawnSpy = vi.fn().mockResolvedValue(undefined);
    mockSelect(selectSpy, spawnSpy);

    render(<CanvasSpawnMenu meshId={MESH.id} />);

    fireEvent.click(screen.getByTestId('fake-spawn-pick'));
    await screen.findByTestId('canvas-spawn-menu-error');

    fireEvent.click(screen.getByTestId('canvas-spawn-menu-root-retry'));

    await waitFor(() => expect(selectSpy).toHaveBeenCalledTimes(2));
    expect(selectSpy.mock.calls[1][4]).toBe(false);
    expect(spawnSpy).not.toHaveBeenCalled();
  });

  it('shows the location of the failed node rather than the mesh default', async () => {
    useMeshStore.setState({ meshes: [MESH], meshesById: new Map([[MESH.id, MESH]]) });
    useUIStore.setState({ canvasSpawnMenuMeshId: MESH.id });
    const selectSpy = vi.fn(async (...args: unknown[]) => {
      const onCreated = args[8] as ((node: { id: number }) => void) | undefined;
      onCreated?.({ id: 42 });
      throw new Error('harness exited immediately');
    });
    mockSelect(selectSpy);
    const meshRootNode = { id: 42, status: 'error', use_worktree: false } as unknown as AgentNode;
    useAgentNodeStore.setState({ nodesById: { 42: meshRootNode }, nodeIds: [42] });

    render(<CanvasSpawnMenu meshId={MESH.id} />);

    fireEvent.click(screen.getByTestId('fake-spawn-pick'));
    await screen.findByTestId('canvas-spawn-menu-error');

    expect((screen.getByTestId('canvas-spawn-location-mesh-root') as HTMLInputElement).checked).toBe(true);
    expect((screen.getByTestId('canvas-spawn-location-worktree') as HTMLInputElement).checked).toBe(false);
    expect((screen.getByTestId('canvas-spawn-location') as HTMLFieldSetElement).disabled).toBe(true);
    expect(screen.getByTestId('canvas-spawn-location').textContent).toContain('This node keeps its location.');
  });

  it('closes the dialog when the launch reports no result within the timeout', async () => {
    vi.useFakeTimers();
    try {
      useMeshStore.setState({ meshes: [MESH], meshesById: new Map([[MESH.id, MESH]]) });
      useUIStore.setState({ canvasSpawnMenuMeshId: MESH.id });
      const selectSpy = vi.fn(async (...args: unknown[]) => {
        const onCreated = args[8] as ((node: { id: number }) => void) | undefined;
        onCreated?.({ id: 42 });
        return undefined;
      });
      mockSelect(selectSpy);
      const idleNode = { id: 42, status: 'idle', use_worktree: true } as unknown as AgentNode;
      useAgentNodeStore.setState({ nodesById: { 42: idleNode }, nodeIds: [42] });

      render(<CanvasSpawnMenu meshId={MESH.id} />);

      fireEvent.click(screen.getByTestId('fake-spawn-pick'));
      for (let attempt = 0; attempt < 10; attempt += 1) {
        await act(async () => { await vi.advanceTimersByTimeAsync(0); });
        if (screen.getByTestId('canvas-spawn-menu-busy').textContent?.includes('Starting agent')) break;
      }

      expect(screen.getByTestId('canvas-spawn-menu-busy').textContent).toContain('Starting agent');

      await act(async () => { await vi.advanceTimersByTimeAsync(29_999); });
      expect(useUIStore.getState().canvasSpawnMenuMeshId).toBe(MESH.id);

      await act(async () => { await vi.advanceTimersByTimeAsync(1); });
      expect(useUIStore.getState().canvasSpawnMenuMeshId).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });
});
