import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, cleanup } from '@testing-library/react';
import { invoke } from '@tauri-apps/api/core';
import { AppSettingsModal } from '../../src/components/AppSettings/AppSettingsModal';
import { AccountOrderList } from '../../src/components/AppSettings/AccountOrderList';
import { openSettingsPane } from '../utils/settings-panes';
import { __resetProviderCachesForTests } from '../../src/lib/tauri';
import type { ProviderAccount } from '../../src/lib/tauri';

function account(id: string, name: string): ProviderAccount {
  return {
    id,
    name,
    enabled: true,
    billing_mode: 'pay_as_you_go',
    claude_compatible: true,
    api_key: null,
  };
}

const accounts: ProviderAccount[] = [
  account('anthropic', 'Anthropic / Claude'),
  account('minimax', 'MiniMax'),
];

function mockBackend(rejectOrder = false) {
  const calls: Record<string, unknown[]> = {};
  vi.mocked(invoke).mockImplementation((cmd: string, args?: Record<string, unknown>) => {
    calls[cmd] = [...(calls[cmd] ?? []), args];
    switch (cmd) {
      case 'get_app_preferences':
        return Promise.resolve({ default_provider: null, minimax_api_key: null });
      case 'list_providers':
        return Promise.resolve([]);
      case 'get_provider_accounts':
        return Promise.resolve(accounts);
      case 'get_provider_accounts_with_preferences_keys':
        return Promise.resolve([]);
      case 'get_keyed_first_class_catalog':
        return Promise.resolve([]);
      case 'get_provider_pairings':
        return Promise.resolve([]);
      case 'compatible_providers_by_harness':
        return Promise.resolve({});
      case 'get_provider_meters':
        return Promise.resolve([]);
      case 'get_coordinator_status':
        return Promise.resolve({ enabled: false, has_token: false });
      case 'list_device_sessions':
        return Promise.resolve([]);
      case 'get_network_status':
        return Promise.resolve({
          lan_exposure_enabled: false,
          port: 1992,
          tls_active: false,
          exposed_interfaces: [],
        });
      case 'set_provider_account_order':
        return rejectOrder
          ? Promise.reject(new Error('preferences.json is corrupt'))
          : Promise.resolve(undefined);
      default:
        return Promise.resolve({});
    }
  });
  return calls;
}

function stubRects(ids: string[]) {
  ids.forEach((id, index) => {
    const row = document.querySelector(`[data-testid="account-order-row-${id}"]`);
    expect(row).toBeTruthy();
    const top = index * 50;
    (row as HTMLElement).getBoundingClientRect = function () {
      return {
        width: 200,
        height: 50,
        top,
        left: 0,
        right: 200,
        bottom: top + 50,
        x: 0,
        y: top,
        toJSON() {
          return {};
        },
      } as DOMRect;
    };
  });
}

async function dragFirstRowPastSecond() {
  const handle = screen.getByLabelText('Reorder Anthropic / Claude') as HTMLElement;
  handle.focus();
  expect(document.activeElement).toBe(handle);
  fireEvent.keyDown(handle, { key: ' ', code: 'Space' });
  expect(handle.getAttribute('aria-pressed')).toBe('true');
  await new Promise(resolve => setTimeout(resolve, 0));
  fireEvent.keyDown(document, { key: 'ArrowDown', code: 'ArrowDown' });
  fireEvent.keyDown(document, { key: ' ', code: 'Space' });
}

function firstAccountId(): string {
  const handles = screen.getAllByLabelText(/^Reorder /);
  const first = handles[0];
  const match = /account-order-row-(.+)$/.exec(
    first.closest('[data-testid^="account-order-row-"]')?.getAttribute('data-testid') ?? '',
  );
  return match ? match[1] : '';
}

describe('AccountOrderList', () => {
  afterEach(() => cleanup());

  it('renders a focusable sortable handle per account', () => {
    render(
      <AccountOrderList
        accounts={accounts}
        keysInPreferences={new Set()}
        onReorder={() => {}}
        onSave={async () => true}
        onRemove={async () => {}}
        onDirtyChange={() => {}}
      />,
    );
    const handle = screen.getByLabelText('Reorder Anthropic / Claude');
    expect(handle.getAttribute('tabindex')).toBe('0');
    expect(handle.getAttribute('role')).toBe('button');
    expect(handle.getAttribute('aria-roledescription')).toBe('sortable');
    expect(screen.getByLabelText('Reorder MiniMax')).toBeTruthy();
  });

  it('renders no drag handle when there is only one account', () => {
    render(
      <AccountOrderList
        accounts={[accounts[0]]}
        keysInPreferences={new Set()}
        onReorder={() => {}}
        onSave={async () => true}
        onRemove={async () => {}}
        onDirtyChange={() => {}}
      />,
    );
    expect(screen.queryByLabelText('Reorder Anthropic / Claude')).toBeNull();
    expect(screen.getByText('Anthropic / Claude')).toBeTruthy();
  });

  it('reports the new order when a handle is dragged onto the next row', async () => {
    const onReorder = vi.fn();
    render(
      <AccountOrderList
        accounts={accounts}
        keysInPreferences={new Set()}
        onReorder={onReorder}
        onSave={async () => true}
        onRemove={async () => {}}
        onDirtyChange={() => {}}
      />,
    );
    stubRects(['anthropic', 'minimax']);
    await dragFirstRowPastSecond();
    expect(onReorder).toHaveBeenCalledTimes(1);
    expect(onReorder).toHaveBeenCalledWith(['minimax', 'anthropic']);
  });
});

describe('Settings — account order', () => {
  beforeEach(() => {
    vi.mocked(invoke).mockReset();
    __resetProviderCachesForTests();
  });

  it('persists the dragged order and shows it in the list', async () => {
    const calls = mockBackend();
    render(<AppSettingsModal onClose={() => {}} />);
    await screen.findByText('Anthropic / Claude');
    await openSettingsPane('Providers');
    stubRects(['anthropic', 'minimax']);

    await dragFirstRowPastSecond();

    await vi.waitFor(() =>
      expect(calls['set_provider_account_order']).toEqual([
        { order: ['minimax', 'anthropic'] },
      ]),
    );
    expect(firstAccountId()).toBe('minimax');
  });

  it('restores the previous order when the save is rejected', async () => {
    mockBackend(true);
    render(<AppSettingsModal onClose={() => {}} />);
    await screen.findByText('Anthropic / Claude');
    await openSettingsPane('Providers');
    stubRects(['anthropic', 'minimax']);

    await dragFirstRowPastSecond();

    await vi.waitFor(() =>
      expect(screen.getByText(/preferences.json is corrupt/)).toBeTruthy(),
    );
    expect(firstAccountId()).toBe('anthropic');
  });
});
