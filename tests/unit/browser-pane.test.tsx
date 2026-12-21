import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const api = vi.hoisted(() => ({
  showBrowser: vi.fn(async () => {}),
  hideBrowser: vi.fn(async () => {}),
  navigateBrowser: vi.fn(async () => {}),
  browserAction: vi.fn(async () => {}),
  closeBrowser: vi.fn(async () => {}),
  openBrowserExternally: vi.fn(async () => {}),
  resolveBrowserUrl: vi.fn(async (_mesh: number, _node: number, target: string) => `http://${target}/`),
}));
const setAppLinkTarget = vi.hoisted(() => vi.fn(async () => {}));
const settings = vi.hoisted(() => ({
  prefsLoaded: true, preferences: { link_target: 'system' }, loadPreferences: vi.fn(async () => {}), setError: vi.fn(),
}));
vi.mock('../../src/lib/tauri/browser', () => api);
vi.mock('../../src/lib/tauri/preferences', async (original) => ({ ...(await original<object>()), setAppLinkTarget }));
vi.mock('../../src/components/AppSettings/SettingsDataContext', () => ({ useSettingsData: () => settings }));

import { BrowserPane } from '../../src/components/Browser/BrowserPane';
import { LinkTargetRow } from '../../src/components/AppSettings/LinkTargetRow';
import { useBrowserStore } from '../../src/stores/browserStore';

beforeEach(() => {
  vi.clearAllMocks();
  useBrowserStore.setState({ tabs: {}, linkTarget: 'system' });
});

describe('BrowserPane', () => {
  it('focuses a blank address, resolves what is typed and navigates', async () => {
    useBrowserStore.getState().put(1, '');
    render(<BrowserPane nodeId={1} meshId={7} visible />);
    const address = screen.getByLabelText('Address');
    expect(document.activeElement).toBe(address);
    fireEvent.change(address, { target: { value: 'localhost:3000' } });
    fireEvent.submit(address.closest('form')!);
    await waitFor(() => expect(api.navigateBrowser).toHaveBeenCalledWith(1, 'http://localhost:3000/'));
    expect(api.resolveBrowserUrl).toHaveBeenCalledWith(7, 1, 'localhost:3000');
  });

  it('keeps the page and explains an address that cannot be opened', async () => {
    api.resolveBrowserUrl.mockRejectedValueOnce(new Error('No such file'));
    useBrowserStore.getState().put(1, 'https://example.com/');
    render(<BrowserPane nodeId={1} meshId={7} visible={false} />);
    const address = screen.getByLabelText('Address');
    fireEvent.change(address, { target: { value: 'missing.html' } });
    fireEvent.submit(address.closest('form')!);
    expect((await screen.findByRole('alert')).textContent).toContain('No such file');
    expect(useBrowserStore.getState().tabs[1].url).toBe('https://example.com/');
  });

  it('sends Back and Open in system browser for its own node', async () => {
    useBrowserStore.getState().put(1, 'https://example.com/');
    render(<BrowserPane nodeId={1} meshId={7} visible={false} />);
    fireEvent.click(screen.getByRole('button', { name: 'Back' }));
    fireEvent.click(screen.getByRole('button', { name: 'Open in system browser' }));
    await waitFor(() => expect(api.browserAction).toHaveBeenCalledWith(1, 'back'));
    expect(api.openBrowserExternally).toHaveBeenCalledWith(1, 'https://example.com/');
  });
});

describe('LinkTargetRow', () => {
  it('saves the choice and applies it to later links', async () => {
    render(<LinkTargetRow />);
    fireEvent.click(screen.getByTestId('link-target-buildmesh'));
    await waitFor(() => expect(useBrowserStore.getState().linkTarget).toBe('buildmesh'));
    expect(setAppLinkTarget).toHaveBeenCalledWith('buildmesh');
  });

  it('leaves routing unchanged when saving fails', async () => {
    setAppLinkTarget.mockRejectedValueOnce(new Error('disk full'));
    render(<LinkTargetRow />);
    fireEvent.click(screen.getByTestId('link-target-buildmesh'));
    await waitFor(() => expect(settings.setError).toHaveBeenCalledWith(expect.stringContaining('disk full')));
    expect(useBrowserStore.getState().linkTarget).toBe('system');
  });
});
