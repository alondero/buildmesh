import { beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen } from '@testing-library/react';
import { CompanionPill } from '../../src/components/TitleBar/CompanionPill';
import { initializeCompanion, reportCompanionError, summarizeCompanionResponse, useCompanionStore } from '../../src/stores/companionStore';
import { useToastStore } from '../../src/stores/toastStore';
import { useUIStore } from '../../src/stores/uiStore';
import type { CompanionTask } from '../../src/types/generated/CompanionTask';

const events = vi.hoisted(() => new Map<string, (event: { payload: CompanionTask }) => void>());
const snapshot = vi.hoisted(() => ({ task: null as CompanionTask | null }));

vi.mock('@tauri-apps/api/event', () => ({
  listen: vi.fn(async (name: string, callback: (event: { payload: CompanionTask }) => void) => {
    events.set(name, callback);
    return () => {};
  }),
}));

vi.mock('../../src/lib/tauri/companion', () => ({
  getCompanionTask: vi.fn(async () => snapshot.task),
  executeCompanionPrompt: vi.fn(async () => { throw new Error('no harness configured'); }),
  cancelCompanionTask: vi.fn(async () => {}),
  respondCompanionConfirmation: vi.fn(async () => {}),
}));

const task = (overrides: Partial<CompanionTask> = {}): CompanionTask => ({
  id: 'one', generation: 1, revision: 1, prompt: 'status', status: 'running', steps: ['Read fleet'],
  confirmation: null, response: null, error: null, navigation: null, ...overrides,
});

beforeEach(() => {
  snapshot.task = null;
  useCompanionStore.setState({ task: null, visible: false, starting: false, error: null });
  useToastStore.setState({ toasts: [], notifications: [] });
});

describe('Companion title-bar pill', () => {
  it('toasts a terminal error adopted from the initial snapshot and shows no pill', async () => {
    snapshot.task = task({ status: 'error', revision: 3, error: 'no harness configured' });
    await initializeCompanion();
    expect(useCompanionStore.getState().task?.status).toBe('error');
    expect(useToastStore.getState().toasts).toMatchObject([
      { provider: 'Companion', message: 'no harness configured', severity: 'error' },
    ]);
    expect(useToastStore.getState().notifications).toMatchObject([
      { provider: 'Companion', message: 'no harness configured', severity: 'error', read: false },
    ]);
    render(<CompanionPill />);
    expect(screen.queryByText(/Companion ·/)).toBeNull();
  });

  it.each(['error', 'completed', 'cancelled'])('shows no pill for a %s task', status => {
    useCompanionStore.setState({ task: task({ status }) });
    render(<CompanionPill />);
    expect(screen.queryByText(/Companion ·/)).toBeNull();
  });

  it('shows the pill with progress and cancellation while running', async () => {
    const api = await import('../../src/lib/tauri/companion');
    useCompanionStore.setState({ task: task() });
    render(<CompanionPill />);
    expect(screen.getByText(/Companion · 1 steps/)).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Cancel Companion task' }));
    await act(async () => {});
    expect(api.cancelCompanionTask).toHaveBeenCalledWith('one');
  });

  it('reopens live progress in the Omnibar from the pill', () => {
    useCompanionStore.setState({ task: task() });
    render(<CompanionPill />);
    fireEvent.click(screen.getByText(/Companion · 1 steps/));
    expect(useCompanionStore.getState().visible).toBe(true);
    expect(useUIStore.getState().omnibarOpen).toBe(true);
    act(() => useUIStore.getState().closeOmnibar());
    expect(useCompanionStore.getState().visible).toBe(false);
  });

  it('toasts a summary of the answer when a task completes', async () => {
    await initializeCompanion();
    useCompanionStore.setState({ task: task() });
    act(() => events.get('companion://completed')!({
      payload: task({
        status: 'completed', revision: 2,
        response: '## Fleet\n\n**Two** nodes need you: [alpha](buildmesh://node/4) and `beta`.\n\n| Node | State |\n|---|---|\n| alpha | waiting |',
      }),
    }));
    const message = 'Fleet Two nodes need you: alpha and beta. Node State alpha waiting';
    expect(useToastStore.getState().toasts).toMatchObject([{ provider: 'Companion', message, severity: 'info' }]);
    expect(useToastStore.getState().notifications).toMatchObject([{ provider: 'Companion', message, read: false }]);
  });

  it('keeps identifiers and inline dashes while dropping list markers', () => {
    expect(summarizeCompanionResponse('- `fix_login_flow` - waiting on _review_\n1. __node_42__ done\n> quoted'))
      .toBe('fix_login_flow - waiting on review node_42 done quoted');
  });

  it('shortens a long answer in the toast', async () => {
    await initializeCompanion();
    useCompanionStore.setState({ task: task() });
    act(() => events.get('companion://completed')!({
      payload: task({ status: 'completed', revision: 2, response: 'word '.repeat(200) }),
    }));
    const message = useToastStore.getState().toasts[0].message;
    expect(message.length).toBeLessThanOrEqual(280);
    expect(message.endsWith('…')).toBe(true);
  });

  it.each(['confirming', 'cancelling'])('still shows the pill while %s', status => {
    useCompanionStore.setState({ task: task({ status }) });
    render(<CompanionPill />);
    expect(screen.getByText(/Companion · 1 steps/)).toBeTruthy();
  });

  it('toasts a live error event, records it in notifications, and drops the pill', async () => {
    await initializeCompanion();
    useCompanionStore.setState({ task: task() });
    render(<CompanionPill />);
    expect(screen.getByText(/Companion · 1 steps/)).toBeTruthy();

    act(() => events.get('companion://error')!({
      payload: task({ status: 'error', revision: 2, error: 'harness exploded' }),
    }));

    expect(screen.queryByText(/Companion ·/)).toBeNull();
    expect(useToastStore.getState().toasts).toMatchObject([
      { provider: 'Companion', message: 'harness exploded', severity: 'error' },
    ]);
    expect(useToastStore.getState().notifications).toMatchObject([
      { provider: 'Companion', message: 'harness exploded', severity: 'error', read: false },
    ]);
  });
});

describe('Companion local failures', () => {
  it('toasts a failed start while keeping the inline store error', async () => {
    await initializeCompanion();
    const ok = await useCompanionStore.getState().execute('hello');
    expect(ok).toBe(false);
    expect(useCompanionStore.getState().error).toBe('no harness configured');
    expect(useToastStore.getState().toasts).toMatchObject([
      { provider: 'Companion', message: 'no harness configured', severity: 'error' },
    ]);
    expect(useToastStore.getState().notifications).toMatchObject([
      { provider: 'Companion', message: 'no harness configured', severity: 'error', read: false },
    ]);
  });

  it('toasts a failed cancellation', async () => {
    const api = await import('../../src/lib/tauri/companion');
    vi.mocked(api.cancelCompanionTask).mockRejectedValueOnce(new Error('already finished'));
    useCompanionStore.setState({ task: task() });
    await useCompanionStore.getState().cancel();
    expect(useCompanionStore.getState().error).toBe('already finished');
    expect(useToastStore.getState().toasts).toMatchObject([
      { provider: 'Companion', message: 'already finished', severity: 'error' },
    ]);
  });

  it('toasts a failed confirmation response', async () => {
    const api = await import('../../src/lib/tauri/companion');
    vi.mocked(api.respondCompanionConfirmation).mockRejectedValueOnce(new Error('Confirmation is no longer current'));
    useCompanionStore.setState({ task: task({ status: 'confirming', confirmation: 'Stop node 4?' }) });
    await useCompanionStore.getState().respond(true);
    expect(useCompanionStore.getState().error).toBe('Confirmation is no longer current');
    expect(useToastStore.getState().toasts).toMatchObject([
      { provider: 'Companion', message: 'Confirmation is no longer current', severity: 'error' },
    ]);
  });

  it('reportCompanionError records the toast and the inline error together', () => {
    reportCompanionError(new Error('listen failed'));
    expect(useCompanionStore.getState().error).toBe('listen failed');
    expect(useToastStore.getState().toasts).toMatchObject([
      { provider: 'Companion', message: 'listen failed', severity: 'error' },
    ]);
    expect(useToastStore.getState().notifications).toMatchObject([
      { provider: 'Companion', message: 'listen failed', severity: 'error', read: false },
    ]);
  });

  it('yields to the Relay composer, which shows the running task itself', () => {
    useCompanionStore.setState({ task: task() });
    useUIStore.setState({ shellMode: 'workspace' });
    const { unmount } = render(<CompanionPill />);
    expect(screen.getByRole('button', { name: 'Cancel Companion task' })).toBeTruthy();
    unmount();
    useUIStore.setState({ shellMode: 'relay' });
    render(<CompanionPill />);
    expect(screen.queryByRole('button', { name: 'Cancel Companion task' })).toBeNull();
    useUIStore.setState({ shellMode: 'workspace' });
  });
});
