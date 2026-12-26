import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import SettingsScreen from '../../src/mobile/screens/SettingsScreen';
import { setDisplayPreferences } from '../../src/mobile/displayPreferences';
import { setNotificationPreference } from '../../src/mobile/notifications';

class FakeNotification {
  static permission: NotificationPermission = 'default';
  static requestPermission = vi.fn(async () => FakeNotification.permission);
  onclick: (() => void) | null = null;
  close = vi.fn();
  constructor(public title: string, public options?: NotificationOptions) {}
}

function response(data: unknown, status = 200) {
  return new Response(status === 204 ? null : JSON.stringify(data), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

describe('browser Settings surface', () => {
  beforeEach(() => {
    localStorage.clear();
    setDisplayPreferences({ theme: 'system', textScalePercent: 100, reducedMotion: false });
    setNotificationPreference(false);
    FakeNotification.permission = 'default';
    FakeNotification.requestPermission = vi.fn(async () => FakeNotification.permission);
    Reflect.set(window, 'Notification', FakeNotification);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    Reflect.deleteProperty(window, 'Notification');
  });

  it('shows the paired desktop and changes display preferences entirely on the phone', () => {
    render(<SettingsScreen onBack={vi.fn()} onDisconnected={vi.fn()} onAuthFailed={vi.fn()} />);
    expect(screen.getByTestId('settings-desktop-origin').textContent).toBe(window.location.origin);
    fireEvent.change(screen.getByLabelText('Theme'), { target: { value: 'light' } });
    expect(document.documentElement.getAttribute('data-theme')).toBe('light');
    fireEvent.change(screen.getByLabelText('Text size'), { target: { value: '130' } });
    expect(screen.getByTestId('settings-text-size-value').textContent).toBe('130%');
    expect(document.documentElement.style.getPropertyValue('--mobile-text-scale')).toBe('1.3');
    fireEvent.click(screen.getByLabelText('Reduce motion'));
    expect(document.documentElement.getAttribute('data-reduced-motion')).toBe('true');
    expect(JSON.parse(localStorage.getItem('buildmesh.mobile.display')!)).toEqual({
      theme: 'light',
      textScalePercent: 130,
      reducedMotion: true,
    });
  });

  it('toggles a switch from its note and names it by its title alone', () => {
    render(<SettingsScreen onBack={vi.fn()} onDisconnected={vi.fn()} onAuthFailed={vi.fn()} />);
    const toggle = screen.getByRole('switch', { name: 'Reduce motion' });
    fireEvent.click(screen.getByText(/^Stops pulses/));
    expect(toggle).toHaveProperty('checked', true);
    fireEvent.click(toggle);
    expect(toggle).toHaveProperty('checked', false);
  });

  it('revokes this browser after confirmation and reports the disconnect', async () => {
    const fetchMock = vi.fn().mockResolvedValue(response(null, 204));
    vi.stubGlobal('fetch', fetchMock);
    const onDisconnected = vi.fn();
    render(<SettingsScreen onBack={vi.fn()} onDisconnected={onDisconnected} onAuthFailed={vi.fn()} />);
    fireEvent.click(screen.getByTestId('settings-revoke'));
    expect(screen.getByRole('alertdialog')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Revoke this device' }));
    await waitFor(() => expect(onDisconnected).toHaveBeenCalledWith(expect.stringMatching(/revoked/i)));
    expect(fetchMock).toHaveBeenCalledWith('/api/session/revoke', expect.objectContaining({ method: 'POST' }));
  });

  it('forgets this desktop after confirmation without calling revoke', async () => {
    const fetchMock = vi.fn().mockResolvedValue(response(null, 204));
    vi.stubGlobal('fetch', fetchMock);
    const onDisconnected = vi.fn();
    render(<SettingsScreen onBack={vi.fn()} onDisconnected={onDisconnected} onAuthFailed={vi.fn()} />);
    fireEvent.click(screen.getByTestId('settings-forget'));
    fireEvent.click(screen.getByRole('button', { name: 'Forget this desktop' }));
    await waitFor(() => expect(onDisconnected).toHaveBeenCalledWith(expect.stringMatching(/forgot/i)));
    expect(fetchMock).toHaveBeenCalledWith('/api/session/forget', expect.objectContaining({ method: 'POST' }));
    expect(fetchMock.mock.calls.some(([url]) => url === '/api/session/revoke')).toBe(false);
  });

  it('surfaces a failed revoke and keeps the user on Settings', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(response({ error: 'Desktop refused' }, 500)));
    const onDisconnected = vi.fn();
    render(<SettingsScreen onBack={vi.fn()} onDisconnected={onDisconnected} onAuthFailed={vi.fn()} />);
    fireEvent.click(screen.getByTestId('settings-revoke'));
    fireEvent.click(screen.getByRole('button', { name: 'Revoke this device' }));
    expect(await screen.findByText('Desktop refused')).toBeTruthy();
    expect(onDisconnected).not.toHaveBeenCalled();
  });

  it('switches to another desktop address without clearing local site data', () => {
    localStorage.setItem('buildmesh.mobile.display', '{"theme":"light","textScalePercent":120,"reducedMotion":true}');
    window.localStorage.setItem('unrelated', 'keep');
    const navigate = vi.fn();
    render(
      <SettingsScreen
        onBack={vi.fn()}
        onDisconnected={vi.fn()}
        onAuthFailed={vi.fn()}
        navigateToDesktop={navigate}
      />,
    );
    const input = screen.getByLabelText('Switch desktop');
    fireEvent.change(input, { target: { value: 'https://other-desktop.example:2992/#pair=abc' } });
    fireEvent.click(screen.getByTestId('settings-switch-desktop'));
    expect(navigate).toHaveBeenCalledWith('https://other-desktop.example:2992/#pair=abc');
    expect(localStorage.getItem('unrelated')).toBe('keep');
    expect(JSON.parse(localStorage.getItem('buildmesh.mobile.display')!).theme).toBe('light');
  });

  it('rejects an unusable desktop address without navigating', () => {
    const navigate = vi.fn();
    render(
      <SettingsScreen
        onBack={vi.fn()}
        onDisconnected={vi.fn()}
        onAuthFailed={vi.fn()}
        navigateToDesktop={navigate}
      />,
    );
    fireEvent.change(screen.getByLabelText('Switch desktop'), { target: { value: 'ftp://invalid' } });
    fireEvent.click(screen.getByTestId('settings-switch-desktop'));
    expect(navigate).not.toHaveBeenCalled();
    expect(screen.getByRole('alert').textContent).toMatch(/desktop address/i);
  });

  it('returns to the node list through the app bar back button', () => {
    const onBack = vi.fn();
    render(<SettingsScreen onBack={onBack} onDisconnected={vi.fn()} onAuthFailed={vi.fn()} />);
    fireEvent.click(screen.getByLabelText('Back'));
    expect(onBack).toHaveBeenCalledTimes(1);
  });
  it('requests notification permission and stores the browser preference', async () => {
    FakeNotification.permission = 'default';
    FakeNotification.requestPermission = vi.fn(async () => {
      FakeNotification.permission = 'granted';
      return 'granted';
    });
    render(<SettingsScreen onBack={vi.fn()} onDisconnected={vi.fn()} onAuthFailed={vi.fn()} />);
    const toggle = screen.getByLabelText('Agent needs you');
    await act(async () => {
      fireEvent.click(toggle);
    });
    expect(FakeNotification.requestPermission).toHaveBeenCalledTimes(1);
    expect(toggle).toHaveProperty('checked', true);
    expect(localStorage.getItem('buildmesh.mobile.notifications')).toBe('on');
  });

  it('keeps notifications off and explains when permission is denied', async () => {
    FakeNotification.permission = 'denied';
    render(<SettingsScreen onBack={vi.fn()} onDisconnected={vi.fn()} onAuthFailed={vi.fn()} />);
    const toggle = screen.getByLabelText('Agent needs you');
    expect(toggle).toHaveProperty('disabled', true);
    expect(screen.getByText(/blocked for this site/i)).toBeTruthy();
    fireEvent.click(screen.getByText(/^Show a browser notification/));
    expect(toggle).toHaveProperty('checked', false);
  });
});
