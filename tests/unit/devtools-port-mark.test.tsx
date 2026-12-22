import { describe, it, expect, vi, beforeEach } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';

const mocks = vi.hoisted(() => ({
  getDevtoolsStatus: vi.fn(),
}));

vi.mock('../../src/lib/tauri/devtools', () => ({
  getDevtoolsStatus: mocks.getDevtoolsStatus,
}));

import { DevtoolsPortMark } from '../../src/components/Devtools/DevtoolsPortMark';
import { useDevtoolsStore } from '../../src/stores/devtoolsStore';
import { useUIStore } from '../../src/stores/uiStore';

beforeEach(() => {
  useDevtoolsStore.setState({ status: null });
  useUIStore.setState({ appSettingsOpen: false, appSettingsTab: 'general' });
  mocks.getDevtoolsStatus.mockReset();
});

describe('DevTools port mark (issue #2836)', () => {
  it('renders nothing when no port is open', async () => {
    mocks.getDevtoolsStatus.mockResolvedValue({ port: null, source: 'off' });
    render(<DevtoolsPortMark />);
    await waitFor(() => expect(mocks.getDevtoolsStatus).toHaveBeenCalled());
    expect(screen.queryByTestId('devtools-port-mark')).toBeNull();
  });

  it('stays away when the status fails to read', async () => {
    mocks.getDevtoolsStatus.mockRejectedValue(new Error('command not found'));
    render(<DevtoolsPortMark />);
    await waitFor(() => expect(mocks.getDevtoolsStatus).toHaveBeenCalled());
    expect(screen.queryByTestId('devtools-port-mark')).toBeNull();
  });

  it('is a labelled button that names the open port and carries the full warning as its tooltip', async () => {
    mocks.getDevtoolsStatus.mockResolvedValue({ port: 9222, source: 'preference' });
    render(<DevtoolsPortMark />);
    const mark = await screen.findByTestId('devtools-port-mark');
    expect(mark.tagName).toBe('BUTTON');
    expect(mark.getAttribute('type')).toBe('button');
    expect(screen.getByRole('button', { name: 'DevTools port 9222 is open' })).toBe(mark);
    expect(mark.getAttribute('title')).toBe(
      'DevTools port 9222 is open on 127.0.0.1 — any program on this computer can drive this window. Close it in Settings → General → Diagnostics and restart Buildmesh.',
    );
  });

  it('draws no visible text, only an icon', async () => {
    mocks.getDevtoolsStatus.mockResolvedValue({ port: 9222, source: 'preference' });
    render(<DevtoolsPortMark />);
    const mark = await screen.findByTestId('devtools-port-mark');
    expect(mark.textContent).toBe('');
    expect(mark.querySelector('svg')?.getAttribute('aria-hidden')).toBe('true');
  });

  it('opens Settings on the General pane when clicked', async () => {
    mocks.getDevtoolsStatus.mockResolvedValue({ port: 9222, source: 'preference' });
    useUIStore.setState({ appSettingsTab: 'providers' });
    render(<DevtoolsPortMark />);
    fireEvent.click(await screen.findByTestId('devtools-port-mark'));
    expect(useUIStore.getState()).toMatchObject({ appSettingsOpen: true, appSettingsTab: 'general' });
  });
});
