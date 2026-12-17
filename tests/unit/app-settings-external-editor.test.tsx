import { describe, it, expect, beforeEach, vi } from 'vitest';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';

const tauriMocks = vi.hoisted(() => ({
  getAppPreferences: vi.fn(),
  listProviders: vi.fn(),
  getProviderAccounts: vi.fn(),
  getKeyedFirstClassCatalog: vi.fn(),
  getCoordinatorStatus: vi.fn(),
  listDeviceSessions: vi.fn(),
  getNetworkStatus: vi.fn(),
  setAppExternalEditor: vi.fn(),
  getDevtoolsStatus: vi.fn(),
}));

vi.mock('../../src/lib/tauri/preferences', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/lib/tauri/preferences')>()),
  getAppPreferences: tauriMocks.getAppPreferences,
  setAppExternalEditor: tauriMocks.setAppExternalEditor,
}));

vi.mock('../../src/lib/tauri', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/lib/tauri')>()),
  getAppPreferences: tauriMocks.getAppPreferences,
  listProviders: tauriMocks.listProviders,
  getProviderAccounts: tauriMocks.getProviderAccounts,
  getKeyedFirstClassCatalog: tauriMocks.getKeyedFirstClassCatalog,
  getCoordinatorStatus: tauriMocks.getCoordinatorStatus,
  listDeviceSessions: tauriMocks.listDeviceSessions,
  getNetworkStatus: tauriMocks.getNetworkStatus,
}));

vi.mock('../../src/lib/tauri/devtools', () => ({
  getDevtoolsStatus: tauriMocks.getDevtoolsStatus,
}));

import { AppSettingsModal } from '../../src/components/AppSettings/AppSettingsModal';
import { useDevtoolsStore } from '../../src/stores/devtoolsStore';

const FIELD = 'External editor';

const preferences = (external_editor: string | null) => ({
  default_provider: null,
  naming_provider: null,
  circuit_agent_pool_size: null,
  harness_defaults: {},
  provider_pairings: [],
  confirm_before_quit: true,
  worktree_directory: null,
  diag_cdp_port: null,
  external_editor,
});

beforeEach(() => {
  useDevtoolsStore.setState({ status: { port: null, source: 'off' } });
  tauriMocks.listProviders.mockReset().mockResolvedValue([]);
  tauriMocks.getProviderAccounts.mockReset().mockResolvedValue([]);
  tauriMocks.getKeyedFirstClassCatalog.mockReset().mockResolvedValue([]);
  tauriMocks.getCoordinatorStatus.mockReset().mockResolvedValue({ enabled: false, has_token: false });
  tauriMocks.listDeviceSessions.mockReset().mockResolvedValue([]);
  tauriMocks.getNetworkStatus.mockReset().mockResolvedValue({ lan_exposure_enabled: false, tls_active: false, exposed_interfaces: [] });
  tauriMocks.setAppExternalEditor.mockReset().mockResolvedValue(undefined);
  tauriMocks.getDevtoolsStatus.mockReset().mockResolvedValue({ port: null, source: 'off' });
});

async function renderWith(editor: string | null) {
  tauriMocks.getAppPreferences.mockReset().mockResolvedValue(preferences(editor));
  render(<AppSettingsModal onClose={() => {}} />);
  const field = await screen.findByLabelText(FIELD) as HTMLInputElement;
  await waitFor(() => expect(field.disabled).toBe(false));
  return field;
}

describe('App Settings — External editor', () => {
  it('shows the saved editor', async () => {
    const field = await renderWith('code');
    await waitFor(() => expect(field.value).toBe('code'));
  });

  it('saves a trimmed editor on blur', async () => {
    const field = await renderWith(null);
    tauriMocks.getAppPreferences.mockResolvedValue(preferences('C:\\Tools\\Code.exe'));
    await act(async () => {
      fireEvent.change(field, { target: { value: '  C:\\Tools\\Code.exe  ' } });
      fireEvent.blur(field);
    });
    expect(tauriMocks.setAppExternalEditor).toHaveBeenCalledWith('C:\\Tools\\Code.exe');
    await waitFor(() => expect(field.value).toBe('C:\\Tools\\Code.exe'));
  });

  it('clears the editor when the field is emptied', async () => {
    const field = await renderWith('code');
    await waitFor(() => expect(field.value).toBe('code'));
    await act(async () => {
      fireEvent.change(field, { target: { value: '' } });
      fireEvent.keyDown(field, { key: 'Enter' });
    });
    expect(tauriMocks.setAppExternalEditor).toHaveBeenCalledWith(null);
  });
});
