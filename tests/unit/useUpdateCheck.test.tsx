/**
 * `useUpdateCheck` shared-store wiring (issue #1526 + #1654 review).
 *
 * The hook is a thin subscriber over `useUpdaterStore`. Two surfaces
 * (`UpdatePrompt` at App root and `<UpdateAboutSection>` in Settings)
 * read the same `phase` so a dismiss in one place is visible in the
 * other. This test exercises:
 *   - shared cross-instance state (finding 1)
 *   - phase transitions through install + retry (finding 2 + 3)
 *   - install-phase ordering (the install() promise starts AFTER the
 *     `installing` phase is set — finding 2)
 *   - exit-readiness routing through `useExitPromptStore.requestExit`
 *     (finding 4)
 *   - the cancel escape hatch (finding 5)
 *   - the failedAt union narrowed to `download | install` (finding 3)
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, renderHook, act, waitFor } from '@testing-library/react';
import type { Update } from '@tauri-apps/plugin-updater';
import type { AgentNode } from '../../src/types/generated/AgentNode';

const {
  runUpdateCheckMock,
  downloadUpdateMock,
  installUpdateMock,
  relaunchMock,
  requestExitMock,
  listProvidersMock,
  getAgentNodesMock,
  agentStore,
  fetchAgentNodesMock,
} = vi.hoisted(() => ({
  runUpdateCheckMock: vi.fn(),
  downloadUpdateMock: vi.fn(),
  installUpdateMock: vi.fn().mockResolvedValue(undefined),
  relaunchMock: vi.fn().mockResolvedValue(undefined),
  requestExitMock: vi.fn(),
  listProvidersMock: vi.fn(),
  getAgentNodesMock: vi.fn(),
  agentStore: { listeners: 0, bump: () => {} },
  fetchAgentNodesMock: vi.fn(),
}));

vi.mock('../../src/lib/updater', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/lib/updater')>();
  return {
    ...actual,
    runUpdateCheck: runUpdateCheckMock,
    downloadUpdate: downloadUpdateMock,
    installUpdate: installUpdateMock,
  };
});

vi.mock('@tauri-apps/plugin-process', () => ({
  relaunch: relaunchMock,
}));

vi.mock('../../src/stores/exitPromptStore', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/stores/exitPromptStore')>();
  // Override ONLY `requestExit`; keep the real store's `pending`,
  // `keepWorking`, `setState`, etc. so round-2 tests can exercise the
  // restart → keepWorking → assert-back-at-ready_to_restart path.
  // The previous mock replaced the whole module export, leaving
  // `pending` permanently null and `keepWorking` undefined — that
  // hid the round-2 dead-end. The impl that populates `pending` is
  // re-installed in `beforeEach` so `vi.restoreAllMocks()` doesn't
  // clear it between cases.
  const realStore = actual.useExitPromptStore;
  return {
    ...actual,
    useExitPromptStore: Object.assign({}, realStore, {
      getState: () => Object.assign({}, realStore.getState(), {
        requestExit: requestExitMock,
      }),
    }),
  };
});

vi.mock('../../src/stores/agentNodeStore', async () => {
  const { createStore, useStore } = await import('zustand');
  const store = createStore(() => ({ revision: 0, getAgentNodes: getAgentNodesMock, fetchAgentNodes: fetchAgentNodesMock }));
  agentStore.bump = () => store.setState((s) => ({ revision: s.revision + 1 }));
  const subscribe = store.subscribe;
  store.subscribe = (listener) => {
    const unsubscribe = subscribe(listener);
    agentStore.listeners += 1;
    return () => {
      agentStore.listeners -= 1;
      unsubscribe();
    };
  };
  const useAgentNodeStore = Object.assign(
    <T,>(selector: (state: ReturnType<typeof store.getState>) => T) => useStore(store, selector),
    store,
  );
  return { useAgentNodeStore };
});

vi.mock('../../src/lib/tauri', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/lib/tauri')>();
  return {
    ...actual,
    listProviders: listProvidersMock,
  };
});

import { UpdatePrompt } from '../../src/components/UpdatePrompt/UpdatePrompt';
import { useUpdateCheck } from '../../src/hooks/useUpdateCheck';
import { useUpdaterStore, resetUpdaterStateForTests } from '../../src/stores/updaterStore';
import { useExitPromptStore } from '../../src/stores/exitPromptStore';

const fakeUpdate = (): Update => ({
  version: '0.3.0',
  body: '',
} as unknown as Update);

describe('useUpdateCheck / useUpdaterStore (issue #1526 + #1654 review)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    // NB: do NOT call `vi.restoreAllMocks()` — that would clear
    // the requestExitMock implementation set below.
    resetUpdaterStateForTests();
    // Reset the real exit-prompt store's `pending` field so a
    // previous test's modal-clear state doesn't leak into this one.
    useExitPromptStore.setState({ pending: null, exiting: false });
    getAgentNodesMock.mockReturnValue([]);
    listProvidersMock.mockResolvedValue([]);
    // Default to a "modal comes up" implementation that actually
    // populates `pending` on the real exit-prompt store. The previous
    // `mockResolvedValue(true)` would have returned true without
    // touching state, which the round-2 restart-cancel test needs to
    // observe. Individual tests can still override with
    // `mockResolvedValueOnce(false)` to exercise the direct relaunch
    // path.
    requestExitMock.mockImplementation(async (mode: 'window-close' | 'update-restart') => {
      useExitPromptStore.setState({ pending: { mode, activeCount: 0, nonResumable: [] } });
      return true;
    });
  });

  it('mounts with a quiet check that surfaces only `available`', async () => {
    runUpdateCheckMock.mockResolvedValue({
      phase: 'available',
      update: fakeUpdate(),
      summary: { version: '0.3.0', notes: '', message: 'Buildmesh 0.3.0 is available.' },
    });
    const { result } = renderHook(() => useUpdateCheck());
    await waitFor(() => {
      expect(result.current.state.kind).toBe('available');
    });
  });

  it('quiet check stays in `idle` when feed reports `current`', async () => {
    runUpdateCheckMock.mockResolvedValue({ phase: 'current' });
    const { result } = renderHook(() => useUpdateCheck());
    await waitFor(() => expect(runUpdateCheckMock).toHaveBeenCalled());
    await act(async () => {
      await Promise.resolve();
    });
    expect(result.current.state.kind).toBe('idle');
  });

  it('quiet check stays in `idle` when feed is `unreachable`', async () => {
    runUpdateCheckMock.mockResolvedValue({ phase: 'unreachable', error: 'offline' });
    const { result } = renderHook(() => useUpdateCheck());
    await waitFor(() => expect(runUpdateCheckMock).toHaveBeenCalled());
    await act(async () => {
      await Promise.resolve();
    });
    expect(result.current.state.kind).toBe('idle');
  });

  it('manual check surfaces `current` (Settings > About feedback)', async () => {
    runUpdateCheckMock.mockResolvedValue({ phase: 'current' });
    const { result } = renderHook(() => useUpdateCheck());
    await act(async () => {
      await result.current.check();
    });
    expect(result.current.state.kind).toBe('current');
  });

  it('manual check surfaces `unreachable` with the sanitized error', async () => {
    runUpdateCheckMock.mockResolvedValue({ phase: 'unreachable', error: 'offline' });
    const { result } = renderHook(() => useUpdateCheck());
    await act(async () => {
      await result.current.check();
    });
    if (result.current.state.kind !== 'unreachable') throw new Error('expected unreachable');
    expect(result.current.state.error).toBe('offline');
  });

  // Finding 2 — install walks `downloading` → `installing` → `ready_to_restart`
  // and the install() promise is awaited UNDER the installing phase.
  it('install walks downloading → installing → ready_to_restart', async () => {
    let phaseAtInstallStart: string | null = null;
    installUpdateMock.mockImplementation(async () => {
      phaseAtInstallStart = useUpdaterStore.getState().phase.kind;
    });
    downloadUpdateMock.mockImplementation(
      async (
        _u: Update,
        onProgress?: (p: { downloaded: number; total: number | null }) => void,
      ) => {
        onProgress?.({ downloaded: 100, total: 100 });
      },
    );
    runUpdateCheckMock.mockResolvedValue({
      phase: 'available',
      update: fakeUpdate(),
      summary: { version: '0.3.0', notes: '', message: 'Buildmesh 0.3.0 is available.' },
    });
    const { result } = renderHook(() => useUpdateCheck());
    await waitFor(() => expect(result.current.state.kind).toBe('available'));
    await act(async () => {
      await result.current.install();
    });
    expect(phaseAtInstallStart).toBe('installing');
    expect(result.current.state.kind).toBe('ready_to_restart');
  });

  // Finding 3 — the failure phase distinguishes download-time from
  // install-time failures (the pre-review code hardcoded `install`).
  it('install failure transitions to `failed` with failedAt=install', async () => {
    installUpdateMock.mockRejectedValue(new Error('disk full'));
    downloadUpdateMock.mockResolvedValue(undefined);
    runUpdateCheckMock.mockResolvedValue({
      phase: 'available',
      update: fakeUpdate(),
      summary: { version: '0.3.0', notes: '', message: 'Buildmesh 0.3.0 is available.' },
    });
    const { result } = renderHook(() => useUpdateCheck());
    await waitFor(() => expect(result.current.state.kind).toBe('available'));
    await act(async () => {
      await result.current.install();
    });
    if (result.current.state.kind !== 'failed') throw new Error('expected failed');
    expect(result.current.state.failedAt).toBe('install');
    expect(result.current.state.error).toBe('disk full');
  });

  it('download failure transitions to `failed` with failedAt=download', async () => {
    // The pre-review code only ever produced failedAt=install. Now the
    // store reads `get().phase.kind` at catch time to distinguish
    // download-time vs install-time failures.
    downloadUpdateMock.mockRejectedValue(new Error('network down'));
    installUpdateMock.mockResolvedValue(undefined);
    runUpdateCheckMock.mockResolvedValue({
      phase: 'available',
      update: fakeUpdate(),
      summary: { version: '0.3.0', notes: '', message: 'Buildmesh 0.3.0 is available.' },
    });
    const { result } = renderHook(() => useUpdateCheck());
    await waitFor(() => expect(result.current.state.kind).toBe('available'));
    await act(async () => {
      await result.current.install();
    });
    if (result.current.state.kind !== 'failed') throw new Error('expected failed');
    expect(result.current.state.failedAt).toBe('download');
  });

  it('retry re-runs the failed install from the preserved handle', async () => {
    installUpdateMock
      .mockRejectedValueOnce(new Error('disk full'))
      .mockResolvedValueOnce(undefined);
    downloadUpdateMock.mockResolvedValue(undefined);
    runUpdateCheckMock.mockResolvedValue({
      phase: 'available',
      update: fakeUpdate(),
      summary: { version: '0.3.0', notes: '', message: 'Buildmesh 0.3.0 is available.' },
    });
    const { result } = renderHook(() => useUpdateCheck());
    await waitFor(() => expect(result.current.state.kind).toBe('available'));
    await act(async () => {
      await result.current.install();
    });
    if (result.current.state.kind !== 'failed') throw new Error('expected failed');
    await act(async () => {
      await result.current.retry();
    });
    expect(downloadUpdateMock).toHaveBeenCalledTimes(2);
    expect(result.current.state.kind).toBe('ready_to_restart');
  });

  it('dismiss resets state to idle without dropping the staged update', async () => {
    downloadUpdateMock.mockResolvedValue(undefined);
    runUpdateCheckMock.mockResolvedValue({
      phase: 'available',
      update: fakeUpdate(),
      summary: { version: '0.3.0', notes: '', message: 'Buildmesh 0.3.0 is available.' },
    });
    const { result } = renderHook(() => useUpdateCheck());
    await waitFor(() => expect(result.current.state.kind).toBe('available'));
    await act(async () => {
      await result.current.install();
    });
    expect(result.current.state.kind).toBe('ready_to_restart');
    act(() => result.current.dismiss());
    expect(result.current.state.kind).toBe('idle');
  });

  it('hideInstallProgress also hides the non-cancellable installing phase', async () => {
    let resolveInstall!: () => void;
    downloadUpdateMock.mockResolvedValue(undefined);
    installUpdateMock.mockImplementation(
      () => new Promise<void>((r) => { resolveInstall = r; }),
    );
    runUpdateCheckMock.mockResolvedValue({
      phase: 'available',
      update: fakeUpdate(),
      summary: { version: '0.3.0', notes: '', message: 'Buildmesh 0.3.0 is available.' },
    });
    const { result } = renderHook(() => useUpdateCheck());
    await waitFor(() => expect(result.current.state.kind).toBe('available'));
    let installPromise: Promise<void> = Promise.resolve();
    act(() => {
      installPromise = result.current.install();
    });
    await waitFor(() => expect(result.current.state.kind).toBe('installing'));
    act(() => result.current.hideInstallProgress());
    expect(result.current.installProgressHidden).toBe(true);
    expect(result.current.state.kind).toBe('installing');
    resolveInstall();
    await act(async () => {
      await installPromise;
    });
    expect(result.current.state.kind).toBe('ready_to_restart');
    expect(result.current.installProgressHidden).toBe(false);
  });

  it('hideInstallProgress hides the prompt without cancelling the download', async () => {
    let resolveDownload!: () => void;
    downloadUpdateMock.mockImplementation(
      async (
        _u: Update,
        onProgress?: (p: { downloaded: number; total: number | null }) => void,
      ) => {
        onProgress?.({ downloaded: 50, total: 100 });
        await new Promise<void>((r) => { resolveDownload = r; });
      },
    );
    installUpdateMock.mockResolvedValue(undefined);
    runUpdateCheckMock.mockResolvedValue({
      phase: 'available',
      update: fakeUpdate(),
      summary: { version: '0.3.0', notes: '', message: 'Buildmesh 0.3.0 is available.' },
    });
    const { result } = renderHook(() => useUpdateCheck());
    await waitFor(() => expect(result.current.state.kind).toBe('available'));
    let installPromise: Promise<void> = Promise.resolve();
    act(() => {
      installPromise = result.current.install();
    });
    await waitFor(() => expect(result.current.state.kind).toBe('downloading'));
    const seqBeforeHide = useUpdaterStore.getState().seq;
    expect(result.current.installProgressHidden).toBe(false);
    act(() => result.current.hideInstallProgress());
    expect(result.current.installProgressHidden).toBe(true);
    expect(result.current.state.kind).toBe('downloading');
    expect(useUpdaterStore.getState().seq).toBe(seqBeforeHide);
    resolveDownload();
    await act(async () => {
      await installPromise;
    });
    expect(installUpdateMock).toHaveBeenCalledTimes(1);
    expect(result.current.state.kind).toBe('ready_to_restart');
    expect(result.current.installProgressHidden).toBe(false);
  });

  // Finding 4 — restart delegates to `useExitPromptStore.requestExit`.
  it('restart delegates to useExitPromptStore.requestExit', async () => {
    downloadUpdateMock.mockResolvedValue(undefined);
    installUpdateMock.mockResolvedValue(undefined);
    runUpdateCheckMock.mockResolvedValue({
      phase: 'available',
      update: fakeUpdate(),
      summary: { version: '0.3.0', notes: '', message: 'Buildmesh 0.3.0 is available.' },
    });
    const { result } = renderHook(() => useUpdateCheck());
    await waitFor(() => expect(result.current.state.kind).toBe('available'));
    await act(async () => {
      await result.current.install();
    });
    await act(async () => {
      await result.current.restart();
    });
    expect(requestExitMock).toHaveBeenCalledWith('update-restart');
  });

  it('restart with no active agents calls relaunch() directly (no prompt needed)', async () => {
    downloadUpdateMock.mockResolvedValue(undefined);
    installUpdateMock.mockResolvedValue(undefined);
    requestExitMock.mockResolvedValue(false);
    runUpdateCheckMock.mockResolvedValue({
      phase: 'available',
      update: fakeUpdate(),
      summary: { version: '0.3.0', notes: '', message: 'Buildmesh 0.3.0 is available.' },
    });
    const { result } = renderHook(() => useUpdateCheck());
    await waitFor(() => expect(result.current.state.kind).toBe('available'));
    await act(async () => {
      await result.current.install();
    });
    await act(async () => {
      await result.current.restart();
    });
    expect(relaunchMock).toHaveBeenCalledTimes(1);
  });

  it('restart with active non-resumable agents shows the exit prompt (no direct relaunch)', async () => {
    const terminalNode = {
      id: 7,
      status: 'running',
      provider: 'terminal',
      cli_session_id: 'sess-7',
    } as unknown as AgentNode;
    downloadUpdateMock.mockResolvedValue(undefined);
    installUpdateMock.mockImplementation(async () => {
      getAgentNodesMock.mockReturnValue([terminalNode]);
    });
    runUpdateCheckMock.mockResolvedValue({
      phase: 'available',
      update: fakeUpdate(),
      summary: { version: '0.3.0', notes: '', message: 'Buildmesh 0.3.0 is available.' },
    });
    const { result } = renderHook(() => useUpdateCheck());
    await waitFor(() => expect(result.current.state.kind).toBe('available'));
    await act(async () => {
      await result.current.install();
    });
    await act(async () => {
      await result.current.restart();
    });
    expect(requestExitMock).toHaveBeenCalledWith('update-restart');
    expect(relaunchMock).not.toHaveBeenCalled();
  });

  // Round-2 BLOCKING — the pre-fix flow transitioned to a
  // `restarting` phase before awaiting `requestExit`. If the user
  // then clicked "Keep Working" on the modal, both surfaces
  // stranded in `restarting` with no Restart affordance anywhere.
  // The fix stays in `ready_to_restart` throughout the modal flow
  // and lets the modal z-50 stack on top of the ReadyPrompt.
  it('after Keep Working on the restart modal, the staged binary is still restartable', async () => {
    downloadUpdateMock.mockResolvedValue(undefined);
    installUpdateMock.mockResolvedValue(undefined);
    runUpdateCheckMock.mockResolvedValue({
      phase: 'available',
      update: fakeUpdate(),
      summary: { version: '0.3.0', notes: '', message: 'Buildmesh 0.3.0 is available.' },
    });
    const { result } = renderHook(() => useUpdateCheck());
    await waitFor(() => expect(result.current.state.kind).toBe('available'));
    await act(async () => {
      await result.current.install();
    });
    expect(result.current.state.kind).toBe('ready_to_restart');
    // First Restart click — modal comes up.
    await act(async () => {
      await result.current.restart();
    });
    expect(useExitPromptStore.getState().pending?.mode).toBe('update-restart');
    // User clicks "Keep Working" — modal clears, but state stays at
    // `ready_to_restart` with the staged binary intact.
    act(() => useExitPromptStore.getState().keepWorking());
    expect(useExitPromptStore.getState().pending).toBeNull();
    expect(result.current.state.kind).toBe('ready_to_restart');
    if (result.current.state.kind === 'ready_to_restart') {
      expect(result.current.state.update).toBeTruthy();
      expect(result.current.state.summary.version).toBe('0.3.0');
    }
    // Second Restart click — modal comes up again. No re-entry issue.
    await act(async () => {
      await result.current.restart();
    });
    expect(useExitPromptStore.getState().pending?.mode).toBe('update-restart');
  });

  // Round-2 blocking — idempotency: a Restart click while the modal
  // is already up for this restart is a no-op.
  it('restart is a no-op while the update-restart modal is already pending', async () => {
    downloadUpdateMock.mockResolvedValue(undefined);
    installUpdateMock.mockResolvedValue(undefined);
    runUpdateCheckMock.mockResolvedValue({
      phase: 'available',
      update: fakeUpdate(),
      summary: { version: '0.3.0', notes: '', message: 'Buildmesh 0.3.0 is available.' },
    });
    const { result } = renderHook(() => useUpdateCheck());
    await waitFor(() => expect(result.current.state.kind).toBe('available'));
    await act(async () => {
      await result.current.install();
    });
    await act(async () => {
      await result.current.restart();
    });
    const callCountAfterFirst = requestExitMock.mock.calls.length;
    // Second click while modal is up — no-op.
    await act(async () => {
      await result.current.restart();
    });
    expect(requestExitMock.mock.calls.length).toBe(callCountAfterFirst);
    expect(useExitPromptStore.getState().pending?.mode).toBe('update-restart');
  });

  // Round-2 minor 5 — setter-side guard in `check()`. The Settings
  // button also gates on this, but the guard here makes the class
  // impossible rather than merely unclicked.
  it('check() is a no-op while downloading/installing/ready_to_restart', async () => {
    // Quiet check resolves to `current` (suppressed) so the boot
    // probe leaves phase at `idle`. The manual `check()` below
    // returns `available` so we can install and reach
    // `ready_to_restart`.
    runUpdateCheckMock
      .mockResolvedValueOnce({ phase: 'current' })
      .mockResolvedValueOnce({
        phase: 'available',
        update: fakeUpdate(),
        summary: { version: '0.3.0', notes: '', message: 'Buildmesh 0.3.0 is available.' },
      });
    downloadUpdateMock.mockResolvedValue(undefined);
    installUpdateMock.mockResolvedValue(undefined);
    const { result } = renderHook(() => useUpdateCheck());
    await act(async () => {
      await result.current.check();
    });
    await waitFor(() => expect(result.current.state.kind).toBe('available'));
    await act(async () => {
      await result.current.install();
    });
    expect(result.current.state.kind).toBe('ready_to_restart');
    const callsBefore = runUpdateCheckMock.mock.calls.length;
    await act(async () => {
      await result.current.check();
    });
    // check() was a no-op — no extra runUpdateCheck call, no phase
    // transition.
    expect(runUpdateCheckMock.mock.calls.length).toBe(callsBefore);
    expect(result.current.state.kind).toBe('ready_to_restart');
  });

  // Finding 1 — the central cross-instance desync case. Two
  // `useUpdateCheck` calls must share a single `phase`, so a dismiss
  // in one is visible to the other.
  it('two useUpdateCheck instances share the same phase (finding 1)', async () => {
    downloadUpdateMock.mockResolvedValue(undefined);
    installUpdateMock.mockResolvedValue(undefined);
    runUpdateCheckMock.mockResolvedValue({
      phase: 'available',
      update: fakeUpdate(),
      summary: { version: '0.3.0', notes: '', message: 'Buildmesh 0.3.0 is available.' },
    });
    const { result: a } = renderHook(() => useUpdateCheck());
    const { result: b } = renderHook(() => useUpdateCheck());
    await waitFor(() => expect(a.current.state.kind).toBe('available'));
    // Both readers see the same `available` state.
    expect(b.current.state.kind).toBe('available');
    // Trigger install from B — A observes the install lifecycle.
    await act(async () => {
      await b.current.install();
    });
    expect(a.current.state.kind).toBe('ready_to_restart');
    // Dismiss from A — B observes the reset.
    act(() => a.current.dismiss());
    expect(b.current.state.kind).toBe('idle');
  });
});

describe('installing while agents are active', () => {
  const node = (over: Partial<AgentNode>): AgentNode =>
    ({ id: 1, name: 'Fixer', provider: 'anthropic', status: 'running', cli_session_id: 's', ...over }) as AgentNode;

  const setAgents = async (nodes: AgentNode[]) => {
    getAgentNodesMock.mockReturnValue(nodes);
    await act(async () => agentStore.bump());
  };

  const downloadWith = async (nodes: AgentNode[]) => {
    getAgentNodesMock.mockReturnValue(nodes);
    useUpdaterStore.setState({
      phase: {
        kind: 'available',
        update: fakeUpdate(),
        summary: { version: '0.3.0', notes: '', message: '' },
      },
    });
    await act(() => useUpdaterStore.getState().install());
  };

  beforeEach(() => {
    vi.clearAllMocks();
    resetUpdaterStateForTests();
    downloadUpdateMock.mockResolvedValue(undefined);
    installUpdateMock.mockReset().mockResolvedValue(undefined);
    listProvidersMock.mockResolvedValue([]);
    fetchAgentNodesMock.mockReset().mockResolvedValue(undefined);
    useExitPromptStore.setState({ pending: null, exiting: false, confirmBeforeQuit: true });
    useUpdaterStore.setState({ quietCheckStarted: true, enabledCheckStarted: true });
    render(<UpdatePrompt />);
  });

  it('downloads but does not start the installer until the person chooses', async () => {
    await downloadWith([node({})]);
    expect(downloadUpdateMock).toHaveBeenCalledTimes(1);
    expect(installUpdateMock).not.toHaveBeenCalled();
    expect(useUpdaterStore.getState().phase).toMatchObject({
      kind: 'ready_to_install',
      midTurn: ['Fixer'],
      activeCount: 1,
    });
    await act(() => useUpdaterStore.getState().installNow());
    expect(installUpdateMock).toHaveBeenCalledTimes(1);
  });

  it('waits through a permission request and installs when the last turn ends', async () => {
    await downloadWith([node({}), node({ id: 2, name: 'Tester' })]);
    await act(async () => useUpdaterStore.getState().installWhenIdle());
    expect(useUpdaterStore.getState().phase.kind).toBe('waiting_for_agents');

    await setAgents([node({ status: 'ready' }), node({ id: 2, status: 'awaiting_input' })]);
    expect(installUpdateMock).not.toHaveBeenCalled();

    await setAgents([node({ status: 'ready' }), node({ id: 2, status: 'ready' })]);
    expect(installUpdateMock).toHaveBeenCalledTimes(1);
    expect(relaunchMock).toHaveBeenCalledTimes(1);
    expect(agentStore.listeners).toBe(0);
  });

  it('does not relaunch over a turn that began during the install', async () => {
    await downloadWith([node({})]);
    installUpdateMock.mockImplementation(async () => {
      getAgentNodesMock.mockReturnValue([node({ status: 'running' })]);
    });
    await act(async () => useUpdaterStore.getState().installWhenIdle());
    await setAgents([node({ status: 'ready' })]);
    expect(installUpdateMock).toHaveBeenCalledTimes(1);
    expect(relaunchMock).not.toHaveBeenCalled();
    expect(useUpdaterStore.getState().phase.kind).toBe('ready_to_restart');
  });

  it('a cancelled wait never installs', async () => {
    await downloadWith([node({})]);
    await act(async () => useUpdaterStore.getState().installWhenIdle());
    expect(agentStore.listeners).toBe(1);
    act(() => useUpdaterStore.getState().dismiss());
    expect(agentStore.listeners).toBe(0);
    await setAgents([]);
    expect(installUpdateMock).not.toHaveBeenCalled();
  });

  it('a running plain terminal does not hold the update back', async () => {
    await downloadWith([node({}), node({ id: 2, provider: 'terminal' })]);
    await act(async () => useUpdaterStore.getState().installWhenIdle());
    await setAgents([node({ status: 'ready' }), node({ id: 2, provider: 'terminal' })]);
    expect(installUpdateMock).toHaveBeenCalledTimes(1);
  });

  it('with quit confirmation off, asks only when a turn would be interrupted', async () => {
    useExitPromptStore.setState({ confirmBeforeQuit: false });
    await downloadWith([node({})]);
    expect(installUpdateMock).not.toHaveBeenCalled();
    expect(useUpdaterStore.getState().phase.kind).toBe('ready_to_install');

    await downloadWith([node({ status: 'ready' })]);
    expect(installUpdateMock).toHaveBeenCalledTimes(1);
  });

  it('asks when the only agent is still being created', async () => {
    await downloadWith([node({ status: 'pending', cli_session_id: null })]);
    expect(installUpdateMock).not.toHaveBeenCalled();
    expect(useUpdaterStore.getState().phase).toMatchObject({ midTurn: ['Fixer'] });
  });

  it('keeps the question current while it is open', async () => {
    await downloadWith([node({ status: 'ready' })]);
    expect(useUpdaterStore.getState().phase).toMatchObject({ midTurn: [], activeCount: 1 });
    await setAgents([node({ status: 'running' }), node({ id: 2, name: 'Tester', status: 'ready' })]);
    expect(useUpdaterStore.getState().phase).toMatchObject({ midTurn: ['Fixer'], activeCount: 2 });
    act(() => useUpdaterStore.getState().dismiss());
    expect(agentStore.listeners).toBe(0);
  });

  it('stops watching agents as soon as the person installs', async () => {
    await downloadWith([node({})]);
    expect(agentStore.listeners).toBe(1);
    await act(() => useUpdaterStore.getState().installNow());
    expect(agentStore.listeners).toBe(0);
  });

  it('ignores agent store changes that do not touch a session', async () => {
    const nodes = [node({})];
    await downloadWith(nodes);
    const lookups = listProvidersMock.mock.calls.length;
    await setAgents([...nodes]);
    await setAgents([...nodes]);
    expect(listProvidersMock).toHaveBeenCalledTimes(lookups);
  });

  it('a late session lookup does not overwrite a newer one', async () => {
    await downloadWith([node({})]);
    const lookups: Array<(providers: never[]) => void> = [];
    listProvidersMock.mockImplementation(() => new Promise((done) => lookups.push(done)));
    await setAgents([node({ status: 'ready' })]);
    await setAgents([node({ status: 'ready' }), node({ id: 2, status: 'ready' })]);
    await act(async () => lookups[1]([]));
    await act(async () => lookups[0]([]));
    expect(useUpdaterStore.getState().phase).toMatchObject({ kind: 'ready_to_install', activeCount: 2 });
  });

  it('asks again when a session that cannot resume appeared during the wait', async () => {
    await downloadWith([node({})]);
    await act(async () => useUpdaterStore.getState().installWhenIdle());
    await setAgents([node({ status: 'ready' }), node({ id: 2, name: 'Shell', provider: 'terminal' })]);
    expect(installUpdateMock).not.toHaveBeenCalled();
    expect(useUpdaterStore.getState().phase).toMatchObject({ kind: 'ready_to_install', activeCount: 2 });
  });

  it('reads session ids saved since the last refresh before asking again', async () => {
    listProvidersMock.mockResolvedValue([
      { harness_id: 'codex', is_proxied: false, capabilities: { supports_resume: true } },
    ]);
    await downloadWith([node({ provider: 'codex' })]);
    await act(async () => useUpdaterStore.getState().installWhenIdle());
    const late = { id: 2, provider: 'codex', status: 'ready' } as const;
    fetchAgentNodesMock.mockImplementation(async () => {
      getAgentNodesMock.mockReturnValue([node({ ...late, cli_session_id: 'late' })]);
      agentStore.bump();
    });
    await setAgents([node({ ...late, cli_session_id: null })]);
    expect(installUpdateMock).toHaveBeenCalledTimes(1);
  });

  it.each(['installNow', 'installWhenIdle'] as const)('%s shows progress after the download was hidden', async (choice) => {
    downloadUpdateMock.mockImplementation(async () => useUpdaterStore.getState().hideInstallProgress());
    await downloadWith([node({})]);
    installUpdateMock.mockReturnValue(new Promise(() => {}));
    await act(async () => void useUpdaterStore.getState()[choice]());
    await setAgents([node({ status: 'ready' })]);
    expect(useUpdaterStore.getState().phase.kind).toBe('installing');
    expect(document.querySelector('[role="dialog"]')).not.toBeNull();
  });
});
