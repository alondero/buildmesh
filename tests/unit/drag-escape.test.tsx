import type { ReactElement } from 'react';
import { act, fireEvent, render, screen } from '@testing-library/react';
import { invoke } from '@tauri-apps/api/core';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AccountOrderList } from '../../src/components/AppSettings/AccountOrderList';
import { HarnessConfigList } from '../../src/components/AppSettings/HarnessConfigList';
import { HarnessOrderList } from '../../src/components/AppSettings/HarnessOrderList';
import { CircuitsProbeTab } from '../../src/components/Probe/CircuitsProbeTab';
import { GroupedProviderMenu } from '../../src/components/Providers/GroupedProviderMenu';
import { LaunchConfigurations } from '../../src/components/Providers/LaunchConfigurations';
import { SpawnOptionPicker } from '../../src/components/Providers/SpawnOptionPicker';
import { Modal } from '../../src/components/shared/Modal';
import { Sidebar } from '../../src/components/Sidebar/Sidebar';
import { useEscapeKey } from '../../src/hooks/useEscapeKey';
import { __resetHarnessLoginsForTests } from '../../src/hooks/useHarnessLogins';
import type { ProviderAccount, ProviderInfo, ProviderPairing } from '../../src/lib/tauri';
import type { HarnessLoginStatus } from '../../src/types/generated/HarnessLoginStatus';
import { HARNESS_CAPABILITIES } from '../../src/types/generated/HarnessCapabilitiesTable';
import { Sheet } from '../../src/mobile/ui';
import { useMeshStore } from '../../src/stores/meshStore';
import type { Mesh } from '../../src/types/generated/Mesh';
import { seedAgentNodes } from './helpers/seedAgentNodes';

const provider = (id: string, label: string): ProviderInfo => ({
  id, label, color: '#fff', icon: id, resumable: false,
  harness_id: id, provider_id: null, is_proxied: false, group_key: id,
});

const account = (id: string, name: string): ProviderAccount => ({
  id, name, enabled: true, billing_mode: 'pay_as_you_go', claude_compatible: true, api_key: null,
});

const pairing = (provider_id: string): ProviderPairing => ({
  harness_id: 'claude', provider_id, surface: 'anthropic', base_url: 'https://api.example.com/anthropic',
  model_tiers: { default: null, small_fast: null, sonnet: null, opus: null, fable: null, haiku: null },
});

const accounts = [account('minimax', 'MiniMax'), account('kimi', 'Kimi')];

const harnessOrder = (onReorder: () => void) => (
  <HarnessOrderList providers={[provider('claude', 'Claude Code'), provider('codex', 'Codex')]} onReorder={onReorder} />
);

const accountOrder = (onReorder: () => void) => (
  <AccountOrderList
    accounts={accounts}
    keysInPreferences={new Set()}
    onReorder={onReorder}
    onSave={vi.fn()}
    onRemove={vi.fn()}
    onDirtyChange={vi.fn()}
  />
);

const pairingOrder = (onReorder: () => void) => (
  <HarnessConfigList
    harnesses={[{ id: 'claude', label: 'Claude Code' }]}
    compatibleByHarness={{ claude: accounts }}
    pairings={[pairing('minimax'), pairing('kimi')]}
    storedKeys={new Set(['claude:minimax', 'claude:kimi'])}
    accounts={accounts}
    onAttach={vi.fn()}
    onDetach={vi.fn()}
    onReorderProxied={onReorder}
  />
);

const configurationOrder = (onReorder: () => void) => (
  <LaunchConfigurations
    api={{
      list: async () => ['Fast', 'Deep'].map((name) => ({
        id: name, name, spawn_option_id: 'agy', harness_id: 'agy', model: null, effort: null, extra_args: null,
      })),
      targets: async () => [],
      save: vi.fn(),
      remove: vi.fn(),
      reorder: async () => onReorder(),
    }}
    onChanged={vi.fn()}
  />
);

const inModal = (list: ReactElement, onClose: () => void) => <Modal ariaLabel="Settings" onClose={onClose}>{list}</Modal>;
const inSheet = (list: ReactElement, onClose: () => void) => <Sheet label="New Agent Node" onClose={onClose}>{list}</Sheet>;

describe('Escape while an entry is moved with the keyboard (issue #3494)', () => {
  it.each([
    ['harnesses in Settings', harnessOrder, inModal],
    ['accounts in Settings', accountOrder, inModal],
    ['proxied providers in Settings', pairingOrder, inModal],
    ['launch configurations in Settings', configurationOrder, inModal],
    ['launch configurations in the phone sheet', configurationOrder, inSheet],
  ])('cancels only the move: %s', async (_, list, surround) => {
    const onClose = vi.fn();
    const onReorder = vi.fn();
    render(surround(list(onReorder), onClose));
    const [handle] = await screen.findAllByRole('button', { name: /^Reorder / });

    handle.focus();
    fireEvent.keyDown(handle, { key: ' ', code: 'Space' });
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect(handle.getAttribute('aria-pressed')).toBe('true');

    fireEvent.keyDown(handle, { key: 'Escape', code: 'Escape' });
    expect(onClose).not.toHaveBeenCalled();
    expect(handle.getAttribute('aria-pressed')).not.toBe('true');
    expect(onReorder).not.toHaveBeenCalled();

    fireEvent.keyDown(handle, { key: 'Escape', code: 'Escape' });
    expect(onClose).toHaveBeenCalledTimes(1);
  });
});

describe('Escape while an entry is moved in the Single view (issue #3506)', () => {
  const mesh = (id: number, name: string): Mesh => ({
    id, name, path: `/${id}`, layout: 'single', position: id, created_at: '2026-01-01', scratchpad: '', sandbox: false,
    circuit_run_capacity: 1,
  });
  const meshes = [mesh(1, 'API'), mesh(2, 'Web')];
  const run = (id: number) => ({
    run: {
      id, circuit_id: 7, mesh_id: 1, trigger_identity: `issue:${id}:run`, state: 'pending', context_json: '{}',
      source_agent_node_id: null, created_at: '2026-01-01 10:00:00', updated_at: '2026-01-01 10:00:00', attention_dismissed_at: null,
    },
    circuit_name: 'nightly-sweep',
    queue_rank: id,
  });
  const harness = (id: 'agy' | 'codex', label: string) => ({ ...provider(id, label), capabilities: HARNESS_CAPABILITIES[id] });
  const configurations = ['agy', 'codex'].flatMap((id) => ['Fast', 'Deep'].map((name) => ({
    id: `${id}/${name}`, name, spawn_option_id: id, harness_id: id, model: null, effort: null, extra_args: null,
  })));
  const login = (id: string, is_default: boolean): HarnessLoginStatus => ({
    id, harness_id: 'codex', label: id, home: `/${id}`, is_default, signed_in: true, email: null, plan: null, same_account_as: null, sign_in: null,
  });

  beforeEach(() => {
    vi.mocked(invoke).mockImplementation(async (command: string) => {
      if (command === 'list_circuit_probe') return { circuits: [], queue: [run(21), run(22)] };
      if (command === 'list_spawn_configurations') return configurations;
      if (command === 'list_harness_logins') return [login('Main', true), login('Work', false)];
      return [];
    });
    __resetHarnessLoginsForTests();
    useMeshStore.setState({ meshes, meshesById: new Map(meshes.map((m) => [m.id, m])), selectedMeshId: 1 });
    seedAgentNodes([]);
  });
  afterEach(() => { vi.mocked(invoke).mockReset(); });

  function SingleView({ onExit }: { onExit: () => void }) {
    useEscapeKey(onExit);
    return null;
  }

  const launchMenu = (option: ProviderInfo) => (onClose: () => void) => (
    <GroupedProviderMenu providers={[option]} onSelect={vi.fn()} onClose={onClose} />
  );
  const settingsPicker = () => (
    <SpawnOptionPicker ariaLabel="Default agent" providers={[harness('agy', 'Antigravity')]} value={null} unsetLabel="None" unsetValue={null} onSelect={vi.fn()} />
  );

  it.each([
    ['meshes in the sidebar', () => <Sidebar />, [], 'button', /^Change mesh colour for API/],
    ['queued runs in the Circuits probe', () => <CircuitsProbeTab />, [['tab', /^Queue/]], 'button', /^Reorder run 21/],
    ['configurations in the launch menu', launchMenu(harness('agy', 'Antigravity')), [['button', 'Antigravity configurations']], 'menuitem', 'Reorder Fast'],
    ['configurations of a login in the launch menu', launchMenu(harness('codex', 'Codex')), [['button', 'Codex logins'], ['button', 'Work configurations']], 'menuitem', 'Reorder Fast'],
    ['configurations in a picker in Settings', settingsPicker, [['button', 'Default agent'], ['button', 'Antigravity configurations']], 'menuitem', 'Reorder Fast'],
  ])('cancels only the move: %s', async (_, surface, path, role, name) => {
    const onExit = vi.fn();
    render(<><SingleView onExit={onExit} />{surface(onExit)}</>);
    for (const [stepRole, stepName] of path) fireEvent.click(await screen.findByRole(stepRole as string, { name: stepName }));
    const handle = await screen.findByRole(role, { name });

    handle.focus();
    fireEvent.keyDown(handle, { key: ' ', code: 'Space' });
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect(handle.getAttribute('aria-pressed')).toBe('true');

    fireEvent.keyDown(handle, { key: 'Escape', code: 'Escape' });
    expect(onExit).not.toHaveBeenCalled();
    expect(handle.isConnected).toBe(true);
    expect(handle.getAttribute('aria-pressed')).not.toBe('true');
  });
});
