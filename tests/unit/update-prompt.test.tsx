/**
 * The in-app update prompt (issue #1526 + #1654 review).
 *
 * Phase-aware rendering — the modal only appears for `available` /
 * `downloading` / `installing` / `ready_to_restart` / `failed` and
 * exposes different actions for each. Quiet check phases (`idle`,
 * `checking`, `current`, `unreachable`) render nothing — those are
 * the Settings > About section's concern. The ExitConfirmationModal
 * stacks on top of the ReadyPrompt via z-50 during the restart flow
 * (round-2 blocking fix — no separate `restarting` phase; a "Keep
 * Working" returns the user to the prompt with the staged binary
 * intact).
 *
 * The hook's pure state machine is covered by `updater.test.ts` (lib)
 * and `useUpdateCheck.test.tsx` (store); this file exercises the
 * modal wiring.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, waitFor, act } from '@testing-library/react';
import type { Update } from '@tauri-apps/plugin-updater';

const {
  runUpdateCheckMock,
  downloadUpdateMock,
  installUpdateMock,
  relaunchMock,
  requestExitMock,
  listProvidersMock,
  agents,
} = vi.hoisted(() => ({
  runUpdateCheckMock: vi.fn(),
  downloadUpdateMock: vi.fn(),
  installUpdateMock: vi.fn().mockResolvedValue(undefined),
  relaunchMock: vi.fn().mockResolvedValue(undefined),
  requestExitMock: vi.fn().mockResolvedValue(true),
  listProvidersMock: vi.fn(),
  agents: { current: [] as unknown[] },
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

vi.mock('../../src/lib/tauri', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/lib/tauri')>()),
  listProviders: listProvidersMock,
}));

vi.mock('@tauri-apps/plugin-process', () => ({
  relaunch: relaunchMock,
}));

vi.mock('../../src/stores/exitPromptStore', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/stores/exitPromptStore')>();
  return {
    ...actual,
    useExitPromptStore: {
      getState: () => ({
        requestExit: requestExitMock,
      }),
    },
  };
});

vi.mock('../../src/stores/agentNodeStore', async () => {
  const { create } = await import('zustand');
  return { useAgentNodeStore: create(() => ({ getAgentNodes: () => agents.current, fetchAgentNodes: async () => {} })) };
});

import { UpdatePrompt } from '../../src/components/UpdatePrompt/UpdatePrompt';
import { resetUpdaterStateForTests, useUpdaterStore } from '../../src/stores/updaterStore';

const fakeUpdate = (): Update => ({
  version: '0.2.0',
  body: 'Shiny new things.',
  downloadAndInstall: vi.fn().mockResolvedValue(undefined),
} as unknown as Update);

describe('UpdatePrompt (issue #1526 + #1654 review)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    resetUpdaterStateForTests();
    requestExitMock.mockResolvedValue(true);
  });

  it('renders nothing when the updater is disabled in this build', async () => {
    runUpdateCheckMock.mockResolvedValue({ phase: 'disabled' });
    const { container } = render(<UpdatePrompt />);
    await waitFor(() => expect(runUpdateCheckMock).toHaveBeenCalled());
    expect(container.firstChild).toBeNull();
  });

  it('renders nothing when quiet check says current (no nag)', async () => {
    runUpdateCheckMock.mockResolvedValue({ phase: 'current' });
    const { container } = render(<UpdatePrompt />);
    await waitFor(() => expect(runUpdateCheckMock).toHaveBeenCalled());
    expect(container.firstChild).toBeNull();
  });

  it('renders nothing when quiet check says unreachable (no nag)', async () => {
    runUpdateCheckMock.mockResolvedValue({ phase: 'unreachable', error: 'offline' });
    const { container } = render(<UpdatePrompt />);
    await waitFor(() => expect(runUpdateCheckMock).toHaveBeenCalled());
    expect(container.firstChild).toBeNull();
  });

  it('shows the available prompt with version + notes', async () => {
    runUpdateCheckMock.mockResolvedValue({
      phase: 'available',
      update: fakeUpdate(),
      summary: { version: '0.2.0', notes: 'Shiny new things.', message: 'Buildmesh 0.2.0 is available.' },
    });
    render(<UpdatePrompt />);
    expect(await screen.findByText('Buildmesh 0.2.0 is available.')).toBeTruthy();
    expect(screen.getByText('Shiny new things.')).toBeTruthy();
  });

  it('Install button triggers download + install (split functions)', async () => {
    runUpdateCheckMock.mockResolvedValue({
      phase: 'available',
      update: fakeUpdate(),
      summary: { version: '0.2.0', notes: '', message: 'Buildmesh 0.2.0 is available.' },
    });
    render(<UpdatePrompt />);
    const install = await screen.findByTestId('update-prompt-install');
    fireEvent.click(install);
    await waitFor(() => expect(downloadUpdateMock).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(installUpdateMock).toHaveBeenCalledTimes(1));
  });

  it('dismisses the available prompt on Later without installing', async () => {
    runUpdateCheckMock.mockResolvedValue({
      phase: 'available',
      update: fakeUpdate(),
      summary: { version: '0.2.0', notes: '', message: 'Buildmesh 0.2.0 is available.' },
    });
    render(<UpdatePrompt />);
    const later = await screen.findByRole('button', { name: 'Later' });
    fireEvent.click(later);
    await waitFor(() =>
      expect(screen.queryByText('Buildmesh 0.2.0 is available.')).toBeNull(),
    );
    expect(downloadUpdateMock).not.toHaveBeenCalled();
  });

  it('shows the Restart ready prompt after a successful install', async () => {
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
      summary: { version: '0.2.0', notes: '', message: 'Buildmesh 0.2.0 is available.' },
    });
    render(<UpdatePrompt />);
    const install = await screen.findByTestId('update-prompt-install');
    await act(async () => {
      fireEvent.click(install);
    });
    expect(await screen.findByTestId('update-prompt-restart')).toBeTruthy();
    expect(screen.getByText(/Restart to apply/i)).toBeTruthy();
  });

  // Renamed per review style item — the pre-review name "routes
  // through the exit-prompt store" was a naming lie. With no active
  // agents, restart calls `relaunch()` directly rather than showing
  // the exit-confirmation modal. The exit-prompt store path is
  // covered by the `restart delegates to useExitPromptStore.requestExit`
  // test in `useUpdateCheck.test.tsx`.
  it('bypasses the prompt with no active agents (calls relaunch directly)', async () => {
    requestExitMock.mockResolvedValue(false);
    downloadUpdateMock.mockResolvedValue(undefined);
    runUpdateCheckMock.mockResolvedValue({
      phase: 'available',
      update: fakeUpdate(),
      summary: { version: '0.2.0', notes: '', message: 'Buildmesh 0.2.0 is available.' },
    });
    render(<UpdatePrompt />);
    const install = await screen.findByTestId('update-prompt-install');
    await act(async () => {
      fireEvent.click(install);
    });
    const restart = await screen.findByTestId('update-prompt-restart');
    await act(async () => {
      fireEvent.click(restart);
    });
    await waitFor(() => expect(relaunchMock).toHaveBeenCalledTimes(1));
  });

  it('ProgressPrompt hides without cancelling the download', async () => {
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
    runUpdateCheckMock.mockResolvedValue({
      phase: 'available',
      update: fakeUpdate(),
      summary: { version: '0.2.0', notes: '', message: 'Buildmesh 0.2.0 is available.' },
    });
    render(<UpdatePrompt />);
    const install = await screen.findByTestId('update-prompt-install');
    act(() => fireEvent.click(install));
    const hide = await screen.findByTestId('update-prompt-hide');
    expect(hide.textContent).toBe('Hide');
    expect(screen.queryByText(/cancel/i)).toBeNull();
    expect(screen.getByText(/Hide keeps the download running/i)).toBeTruthy();
    await act(async () => {
      fireEvent.click(hide);
    });
    expect(screen.queryByTestId('update-prompt-hide')).toBeNull();
    expect(screen.queryByTestId('update-prompt-status')).toBeNull();
    resolveDownload();
    expect(await screen.findByTestId('update-prompt-restart')).toBeTruthy();
  });

  it('ProgressPrompt offers Hide rather than cancellation while installing', async () => {
    let resolveInstall!: () => void;
    downloadUpdateMock.mockResolvedValue(undefined);
    installUpdateMock.mockImplementation(
      () => new Promise<void>((r) => { resolveInstall = r; }),
    );
    runUpdateCheckMock.mockResolvedValue({
      phase: 'available',
      update: fakeUpdate(),
      summary: { version: '0.2.0', notes: '', message: 'Buildmesh 0.2.0 is available.' },
    });
    render(<UpdatePrompt />);
    const install = await screen.findByTestId('update-prompt-install');
    act(() => fireEvent.click(install));
    expect(await screen.findByText('Installing v0.2.0…')).toBeTruthy();
    const hide = await screen.findByTestId('update-prompt-hide');
    expect(hide.textContent).toBe('Hide');
    expect(screen.queryByText(/cancel/i)).toBeNull();
    expect(screen.getByText(/Hide keeps the installation running/i)).toBeTruthy();
    resolveInstall();
    expect(await screen.findByTestId('update-prompt-restart')).toBeTruthy();
  });

  it('shows the failed prompt with sanitized error + Retry', async () => {
    installUpdateMock.mockRejectedValue(new Error('install broke'));
    downloadUpdateMock.mockResolvedValue(undefined);
    runUpdateCheckMock.mockResolvedValue({
      phase: 'available',
      update: fakeUpdate(),
      summary: { version: '0.2.0', notes: '', message: 'Buildmesh 0.2.0 is available.' },
    });
    render(<UpdatePrompt />);
    const install = await screen.findByTestId('update-prompt-install');
    await act(async () => {
      fireEvent.click(install);
    });
    const retry = await screen.findByTestId('update-prompt-retry');
    expect(retry).toBeTruthy();
    expect(screen.getByRole('heading', { name: 'Update failed' })).toBeTruthy();
    expect(screen.getByTestId('update-prompt-fallback')).toBeTruthy();
  });
});

describe('UpdatePrompt with agents active', () => {
  const show = async (midTurn: string[]) => {
    agents.current = [
      ...midTurn.map((name, id) => ({ id: id + 10, name, status: 'running', provider: 'anthropic', cli_session_id: 's' })),
      { id: 2, name: 'Idle', status: 'ready', provider: 'anthropic', cli_session_id: 's' },
      { id: 3, name: 'Shell', status: 'running', provider: 'terminal', cli_session_id: null },
    ];
    useUpdaterStore.setState({
      quietCheckStarted: true,
      enabledCheckStarted: true,
      phase: {
        kind: 'ready_to_install',
        update: fakeUpdate(),
        summary: { version: '0.2.0', notes: '', message: '' },
        activeCount: 0,
        midTurn: [],
        nonResumable: [],
      },
    });
    await act(async () => void render(<UpdatePrompt />));
  };

  beforeEach(() => {
    vi.clearAllMocks();
    resetUpdaterStateForTests();
    listProvidersMock.mockResolvedValue([
      { harness_id: 'anthropic', is_proxied: false, capabilities: { supports_resume: true } },
    ]);
  });

  it('names the agents an install would interrupt and offers to wait', async () => {
    await show(['Fixer', 'Tester']);
    expect(screen.getByTestId('update-prompt-status').textContent).toContain('Fixer, Tester');
    expect(screen.getByRole('alert').textContent).toContain('Shell (');
    expect(screen.getByTestId('update-prompt-install-when-idle')).toBeTruthy();
    fireEvent.click(screen.getByTestId('update-prompt-install-now'));
    expect(installUpdateMock).toHaveBeenCalledTimes(1);
  });

  it('offers no wait when nothing is mid-turn, and gets out of the way while waiting', async () => {
    await show([]);
    expect(screen.getByTestId('update-prompt-status').textContent).toContain('1 of 2 active session(s) will be reopened');
    expect(screen.queryByTestId('update-prompt-install-when-idle')).toBeNull();
    act(() => {
      agents.current = [{ id: 10, name: 'Fixer', status: 'running', provider: 'anthropic', cli_session_id: 's' }];
      useUpdaterStore.getState().installWhenIdle();
    });
    expect(screen.queryByRole('dialog')).toBeNull();
  });
});
