import { describe, it, expect, beforeEach, vi } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { openSettingsPane } from '../utils/settings-panes';
import { HARNESS_CAPABILITIES, type InspectorHarnessId } from '../../src/types/generated/HarnessCapabilitiesTable';

const tauriMocks = vi.hoisted(() => ({
  getAppPreferences: vi.fn(),
  listProviders: vi.fn(),
  getProviderAccounts: vi.fn(),
  getKeyedFirstClassCatalog: vi.fn(),
  getCoordinatorStatus: vi.fn(),
  listDeviceSessions: vi.fn(),
  getNetworkStatus: vi.fn(),
  setCircuitClassifierProvider: vi.fn(),
  setSubqApiKey: vi.fn(),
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
  setCircuitClassifierProvider: tauriMocks.setCircuitClassifierProvider,
}));

vi.mock('../../src/lib/tauri/circuit', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/lib/tauri/circuit')>()),
  setSubqApiKey: tauriMocks.setSubqApiKey,
}));

import { AppSettingsModal } from '../../src/components/AppSettings/AppSettingsModal';

function provider(id: string, label: string) {
  return {
    id,
    label,
    color: '#fff',
    icon: id,
    resumable: id !== 'terminal',
    harness_id: id,
    provider_id: null,
    is_proxied: false,
    group_key: id,
    capabilities: HARNESS_CAPABILITIES[id as InspectorHarnessId],
  };
}

describe('Circuit classifier SubQ Snap settings', () => {
  let storedClassifier: string | null;
  let storedKey: string | null;

  beforeEach(() => {
    storedClassifier = null;
    storedKey = null;
    tauriMocks.getAppPreferences.mockReset().mockImplementation(() =>
      Promise.resolve({
        default_provider: null,
        reviewer_provider: null,
        naming_provider: null,
        companion: { launch_configuration: null, spawn_limit: 3 },
        circuit_agent_pool_size: null,
        circuit_classifier_provider: storedClassifier,
        subq_api_key: storedKey,
        worktree_directory: null,
        harness_defaults: {},
        provider_pairings: [],
        confirm_before_quit: true,
      }),
    );
    tauriMocks.setCircuitClassifierProvider.mockReset().mockImplementation((value: string | null) => {
      storedClassifier = value;
      return Promise.resolve(undefined);
    });
    tauriMocks.setSubqApiKey.mockReset().mockImplementation((value: string | null) => {
      storedKey = value;
      return Promise.resolve(undefined);
    });
    tauriMocks.listProviders.mockReset().mockResolvedValue([
      provider('anthropic', 'Anthropic'),
      provider('codex', 'Codex'),
    ]);
    tauriMocks.getProviderAccounts.mockReset().mockResolvedValue([]);
    tauriMocks.getKeyedFirstClassCatalog.mockReset().mockResolvedValue([]);
    tauriMocks.getCoordinatorStatus.mockReset().mockResolvedValue({ enabled: false, has_token: false });
    tauriMocks.listDeviceSessions.mockReset().mockResolvedValue([]);
    tauriMocks.getNetworkStatus.mockReset().mockResolvedValue({
      lan_exposure_enabled: false,
      tls_active: false,
      exposed_interfaces: [],
    });
  });

  async function openProviders() {
    render(<AppSettingsModal onClose={() => {}} />);
    await openSettingsPane('Providers');
    const trigger = await screen.findByRole('button', { name: 'Circuit classifier provider' });
    await waitFor(() => expect((trigger as HTMLButtonElement).disabled).toBe(false));
    return trigger;
  }

  it('offers SubQ Snap only once a key is saved, then selects and clears it', async () => {
    const trigger = await openProviders();
    const user = userEvent.setup();
    expect(screen.getByText(/text is sent to SubQ/)).toBeTruthy();

    await user.click(trigger);
    const locked = await screen.findByRole('menuitem', { name: /SubQ Snap/ });
    expect((locked as HTMLButtonElement).disabled).toBe(true);
    expect(locked.textContent).toContain('Save a SubQ API key below to enable');
    await user.keyboard('{Escape}');

    const keyField = screen.getByLabelText('SubQ API key');
    expect(keyField.getAttribute('type')).toBe('password');
    await user.type(keyField, '  subq-key-123  ');
    await user.keyboard('{Enter}');
    await waitFor(() => expect(tauriMocks.setSubqApiKey).toHaveBeenCalledWith('subq-key-123'));

    await user.click(trigger);
    const offered = await screen.findByRole('menuitem', { name: /SubQ Snap/ });
    await waitFor(() => expect((offered as HTMLButtonElement).disabled).toBe(false));
    await user.click(offered);
    await waitFor(() => expect(tauriMocks.setCircuitClassifierProvider).toHaveBeenCalledWith('snap'));
    await waitFor(() => expect(trigger.textContent).toContain('SubQ Snap'));
    expect(screen.getByLabelText('SubQ Snap model')).toBeTruthy();

    await user.click(trigger);
    await user.click(await screen.findByRole('menuitem', { name: 'Claude Code (built-in default)' }));
    await waitFor(() => expect(tauriMocks.setCircuitClassifierProvider).toHaveBeenLastCalledWith(null));
    await waitFor(() => expect(screen.queryByLabelText('SubQ Snap model')).toBeNull());
  });

  it('saves a named Snap model as snap:<model> and the default as bare snap', async () => {
    storedClassifier = 'snap';
    storedKey = 'subq-key-123';
    const trigger = await openProviders();
    const user = userEvent.setup();
    await waitFor(() => expect(trigger.textContent).toContain('SubQ Snap'));
    const model = await screen.findByLabelText('SubQ Snap model');
    await user.type(model, 'subq-snap-2.0{Enter}');
    await waitFor(() =>
      expect(tauriMocks.setCircuitClassifierProvider).toHaveBeenCalledWith('snap:subq-snap-2.0'),
    );
    await waitFor(() => expect(trigger.textContent).toContain('SubQ Snap (subq-snap-2.0)'));
    await user.clear(screen.getByLabelText('SubQ Snap model'));
    await user.keyboard('{Enter}');
    await waitFor(() => expect(tauriMocks.setCircuitClassifierProvider).toHaveBeenLastCalledWith('snap'));
  });

  it('warns when Snap is selected without a saved key and clears the key on an empty commit', async () => {
    storedClassifier = 'snap';
    storedKey = 'subq-key-123';
    await openProviders();
    const user = userEvent.setup();
    const keyField = await screen.findByLabelText('SubQ API key');
    await waitFor(() => expect((keyField as HTMLInputElement).value).toBe('subq-key-123'));
    expect(screen.queryByRole('alert')).toBeNull();
    await user.clear(keyField);
    await user.keyboard('{Enter}');
    await waitFor(() => expect(tauriMocks.setSubqApiKey).toHaveBeenCalledWith(null));
    expect(
      (await screen.findByRole('alert')).textContent,
    ).toContain('no SubQ API key is saved');
  });
});
