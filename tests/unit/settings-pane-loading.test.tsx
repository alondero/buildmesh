import { act, render, renderHook, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { invoke } from '@tauri-apps/api/core';
import { emit } from '@tauri-apps/api/event';
import { AppSettingsModal } from '../../src/components/AppSettings/AppSettingsModal';
import { useSettingsResources } from '../../src/components/AppSettings/useSettingsResources';
import { __resetProviderCachesForTests } from '../../src/lib/tauri';
import type { AppPreferences, ProviderAccount, ProviderInfo } from '../../src/lib/tauri';

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

const PREFERENCES = {
  default_provider: null,
  reviewer_provider: null,
  naming_provider: null,
  circuit_agent_pool_size: null,
  worktree_directory: '',
  confirm_before_quit: true,
  harness_defaults: {},
  provider_pairings: [],
  issue_spawn_prompt: null,
  pr_spawn_prompt: null,
  subq_api_key: null,
  spawn_configurations: [],
} as unknown as AppPreferences;

function providerRow(harnessId: string): ProviderInfo {
  return {
    id: harnessId,
    label: harnessId,
    color: '',
    icon: '',
    resumable: false,
    harness_id: harnessId,
    provider_id: null,
    is_proxied: false,
    group_key: harnessId,
    capabilities: {
      harness_id: harnessId,
      supports_resume: false,
      auto_resume_on_startup: false,
      requires_attention_hook: false,
      produces_readable_transcript: false,
      supports_model_override: true,
      supports_model_effort_discovery: false,
      supports_effort_override: true,
      supports_prefill: false,
      is_plain_terminal: false,
      effort_control: { kind: 'closed', allowed: ['low', 'high'] },
      permission_modes: [],
      default_permission_mode: null,
      available_on: ['windows'],
    },
  } as ProviderInfo;
}

beforeEach(() => {
  vi.mocked(invoke).mockReset();
  __resetProviderCachesForTests();
});

describe('Settings pane startup latency', () => {
  it('issues accounts, catalog and credential-store probe together', async () => {
    const accounts = deferred<ProviderAccount[]>();
    const catalog = deferred<ProviderAccount[]>();
    const keys = deferred<string[]>();
    const called: string[] = [];
    vi.mocked(invoke).mockImplementation((cmd: string) => {
      called.push(cmd);
      switch (cmd) {
        case 'get_provider_accounts':
          return accounts.promise;
        case 'get_keyed_first_class_catalog':
          return catalog.promise;
        case 'get_provider_accounts_with_preferences_keys':
          return keys.promise;
        default:
          return Promise.resolve({});
      }
    });

    const onAccountsLoaded = vi.fn();
    const { result } = renderHook(() => useSettingsResources({ onAccountsLoaded }));
    let load!: Promise<unknown>;
    act(() => {
      load = result.current.loadAccounts();
    });

    expect(called).toEqual(
      expect.arrayContaining([
        'get_provider_accounts',
        'get_keyed_first_class_catalog',
        'get_provider_accounts_with_preferences_keys',
      ]),
    );

    await act(async () => {
      accounts.resolve([]);
      catalog.resolve([]);
      keys.resolve([]);
      await load;
    });
    expect(result.current.resources.accounts.status).toBe('loaded');
    expect(onAccountsLoaded).toHaveBeenCalledWith({
      accountList: [],
      catalog: [],
      keysInPreferences: [],
    });
  });

  it('probes preferences health alongside the preferences read', async () => {
    const prefs = deferred<AppPreferences>();
    const health = deferred<{
      status: string;
      corruption: null;
      preferences_directory: string;
    }>();
    const called: string[] = [];
    vi.mocked(invoke).mockImplementation((cmd: string) => {
      called.push(cmd);
      if (cmd === 'get_app_preferences') return prefs.promise;
      if (cmd === 'get_preferences_health') return health.promise;
      return Promise.resolve({});
    });

    const onPreferencesLoaded = vi.fn();
    const { result } = renderHook(() => useSettingsResources({ onPreferencesLoaded }));
    let load!: Promise<unknown>;
    act(() => {
      load = result.current.loadPreferences();
    });

    expect(called).toEqual(
      expect.arrayContaining(['get_app_preferences', 'get_preferences_health']),
    );
    await act(async () => {
      prefs.resolve(PREFERENCES);
      health.resolve({ status: 'healthy', corruption: null, preferences_directory: 'C:\\x' });
      await load;
    });
    expect(result.current.resources.preferences.status).toBe('loaded');
    expect(onPreferencesLoaded).toHaveBeenCalledWith(PREFERENCES);
  });

  it('does not re-read launch configurations when the provider list finishes later', async () => {
    const providers = deferred<ProviderInfo[]>();
    let launchListReads = 0;
    let launchTargetReads = 0;
    let loginReads = 0;
    vi.mocked(invoke).mockImplementation((cmd: string) => {
      switch (cmd) {
        case 'get_app_preferences':
          return Promise.resolve(PREFERENCES);
        case 'get_preferences_health':
          return Promise.resolve({
            status: 'healthy',
            corruption: null,
            preferences_directory: 'C:\\x',
          });
        case 'list_providers':
          return providers.promise;
        case 'list_spawn_configurations':
          launchListReads += 1;
          return Promise.resolve([]);
        case 'get_launch_targets':
          launchTargetReads += 1;
          return Promise.resolve([]);
        case 'list_harness_logins':
          loginReads += 1;
          return Promise.resolve([]);
        case 'get_network_status':
          return Promise.resolve({
            lan_exposure_enabled: false,
            tls_active: false,
            exposed_interfaces: [],
            port: 1992,
          });
        case 'get_probe_spawn_prompt_defaults':
          return Promise.resolve({ issue_template: 'I', pr_template: 'P', review_policy: '' });
        case 'list_device_sessions':
        case 'get_provider_accounts':
        case 'get_keyed_first_class_catalog':
        case 'get_provider_pairings':
        case 'get_pairing_verifications':
        case 'compatible_providers_by_harness':
        case 'list_routing_options':
          return Promise.resolve([]);
        case 'get_coordinator_status':
          return Promise.resolve({ enabled: false, has_token: false });
        default:
          return Promise.resolve({});
      }
    });

    render(<AppSettingsModal onClose={() => {}} />);
    await waitFor(() => expect(launchListReads).toBe(1));
    expect(launchTargetReads).toBe(1);

    await act(async () => {
      providers.resolve([providerRow('codex')]);
    });
    await waitFor(() => expect(loginReads).toBeGreaterThan(0));
    expect(launchListReads).toBe(1);
    expect(launchTargetReads).toBe(1);
  });

  it('re-reads providers and pairings when the background observation publishes', async () => {
    let providerReads = 0;
    let pairingReads = 0;
    vi.mocked(invoke).mockImplementation((cmd: string) => {
      switch (cmd) {
        case 'get_app_preferences':
          return Promise.resolve(PREFERENCES);
        case 'get_preferences_health':
          return Promise.resolve({
            status: 'healthy',
            corruption: null,
            preferences_directory: 'C:\\x',
          });
        case 'list_providers':
          providerReads += 1;
          return Promise.resolve([]);
        case 'get_provider_pairings':
          pairingReads += 1;
          return Promise.resolve([]);
        case 'get_network_status':
          return Promise.resolve({
            lan_exposure_enabled: false,
            tls_active: false,
            exposed_interfaces: [],
            port: 1992,
          });
        case 'get_probe_spawn_prompt_defaults':
          return Promise.resolve({ issue_template: 'I', pr_template: 'P', review_policy: '' });
        default:
          return Promise.resolve([]);
      }
    });

    render(<AppSettingsModal onClose={() => {}} />);
    await waitFor(() => expect(providerReads).toBe(1));
    expect(pairingReads).toBe(1);
    await act(async () => {
      await emit('provider-list-changed', null);
    });
    await waitFor(() => expect(providerReads).toBe(2));
    expect(pairingReads).toBe(2);
  });
});
