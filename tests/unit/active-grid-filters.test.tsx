import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';

const LONG_CONFIG_ID = 'launch/careful-reviewer-for-the-long-running-payment-migration-2026';
const LONG_CONFIG_LABEL = 'Careful reviewer for the long-running payment migration';

vi.mock('../../src/hooks/useProviderList', () => ({
  useProviderList: () => [
    {
      id: 'claude', label: 'Claude Code', icon: '', harness_id: 'claude', provider_id: null,
      is_proxied: false, group_key: 'claude', runtime: 'native', color: 'bg-gray-500',
    },
    {
      id: LONG_CONFIG_ID, label: LONG_CONFIG_LABEL, icon: '', harness_id: 'codex', provider_id: null,
      is_proxied: false, group_key: 'codex', runtime: 'native', color: 'bg-gray-500',
      configuration: { id: LONG_CONFIG_ID, name: LONG_CONFIG_LABEL, spawn_option_id: 'codex' },
    },
  ],
  useProviderReadiness: () => ({ status: 'loaded', error: null }),
  retryProviderList: () => undefined,
  __resetSharedProviderListForTests: () => undefined,
}));

import { ActiveGridFilters, providerFilterLabel } from '../../src/components/TitleBar/ActiveGridFilters';
import { GridFilterPopover } from '../../src/components/TitleBar/GridFilterPopover';
import { useUIStore } from '../../src/stores/uiStore';
import { useMeshStore } from '../../src/stores/meshStore';
import { seedAgentNodes } from './helpers/seedAgentNodes';
import type { AgentNode } from '../../src/types/generated/AgentNode';

function node(id: number, name: string, provider = 'claude', status: AgentNode['status'] = 'running'): AgentNode {
  return {
    id, mesh_id: 1, name, status, path: '/repo/1', branch: 'main', env: 'windows',
    provider, use_worktree: false, created_at: '2026-10-02', cli_session_id: null,
    is_pinned: false, position: id - 1,
  } as AgentNode;
}

function setControls(overrides: Parameters<typeof useUIStore.setState>[0] = {}) {
  useUIStore.setState({
    viewMode: 'all',
    lastNonSingleMode: 'all',
    gridSearchQuery: '',
    gridProviderFilter: null,
    gridStatusFilter: null,
    gridSortBy: 'custom',
    gridSortDirection: 'asc',
    focusGridSearchRequest: 0,
    ...overrides,
  });
}

beforeEach(() => {
  localStorage.clear();
  useUIStore.getState().resetGridControls();
  useMeshStore.setState({ selectedMeshId: null });
  seedAgentNodes([node(1, 'alpha runner'), node(2, 'beta runner', 'codex', 'idle')]);
  setControls();
});

afterEach(() => {
  cleanup();
});

describe('providerFilterLabel', () => {
  const providers = [
    { id: 'anthropic', label: 'Claude', harness_id: 'claude', is_proxied: false },
    { id: 'claude:minimax', label: 'MiniMax', harness_id: 'claude', provider_id: 'minimax', is_proxied: true },
    { id: LONG_CONFIG_ID, label: LONG_CONFIG_LABEL, harness_id: 'codex', configuration: { id: LONG_CONFIG_ID }, is_proxied: false },
  ];

  it('prefers the exact catalog row, including a composite spawn-option id', () => {
    expect(providerFilterLabel('claude:minimax', providers)).toBe('MiniMax');
    expect(providerFilterLabel(LONG_CONFIG_ID, providers)).toBe(LONG_CONFIG_LABEL);
  });

  it('falls back to the native harness row for a plain harness id', () => {
    expect(providerFilterLabel('claude', providers)).toBe('Claude');
  });

  it('uses a launch-configuration name snapshotted on a node when the catalog has no row', () => {
    expect(providerFilterLabel(LONG_CONFIG_ID, [], [{ id: LONG_CONFIG_ID, name: LONG_CONFIG_LABEL }]))
      .toBe(LONG_CONFIG_LABEL);
  });

  it('keeps the raw id when no label is available, rather than inventing one', () => {
    expect(providerFilterLabel('launch/deleted-config', providers)).toBe('launch/deleted-config');
    expect(providerFilterLabel('claude:unknown-route', providers)).toBe('claude:unknown-route');
  });
});

describe('ActiveGridFilters', () => {
  it('renders nothing at rest and nothing for a whitespace-only search', () => {
    const { container } = render(<ActiveGridFilters />);
    expect(container.textContent).toBe('');

    cleanup();
    setControls({ gridSearchQuery: '   ' });
    const { container: whitespace } = render(<ActiveGridFilters />);
    expect(whitespace.textContent).toBe('');
  });

  it('shows each persisted filter as a removable chip without opening the popover', () => {
    setControls({
      gridSearchQuery: 'alpha',
      gridProviderFilter: LONG_CONFIG_ID,
      gridStatusFilter: 'running',
      gridSortBy: 'name',
      gridSortDirection: 'desc',
    });
    render(<ActiveGridFilters />);

    expect(screen.getByRole('button', { name: 'Remove search filter: alpha' })).toBeTruthy();
    expect(screen.getByRole('button', { name: `Remove provider filter: ${LONG_CONFIG_LABEL}` })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Remove status filter: Running' })).toBeTruthy();
    expect(screen.getByRole('button', { name: /Remove sorting: Name.*Descending/ })).toBeTruthy();
    expect(screen.getByTestId('active-grid-filters').textContent).toContain('Provider:');
    expect(screen.getByTestId('active-grid-filters').textContent).toContain(LONG_CONFIG_LABEL);
    expect(screen.getByRole('button', { name: `Remove provider filter: ${LONG_CONFIG_LABEL}` }).getAttribute('title'))
      .toContain(LONG_CONFIG_ID);
    expect(screen.queryByRole('region', { name: 'Filters and sort' })).toBeNull();
  });

  it('truncates a long label inside a capped chip instead of stretching the bar', () => {
    setControls({ gridProviderFilter: LONG_CONFIG_ID });
    render(<ActiveGridFilters />);

    const chip = screen.getByRole('button', { name: `Remove provider filter: ${LONG_CONFIG_LABEL}` });
    expect(chip.className).toContain('max-w-full');
    const label = chip.querySelector('span');
    expect(label?.className).toContain('truncate');
    expect(label?.className).toContain('min-w-0');
  });

  it('reports the match count for partial and zero matches', () => {
    setControls({ gridSearchQuery: 'alpha' });
    const { rerender } = render(<ActiveGridFilters />);
    expect(screen.getByTestId('active-grid-filters').textContent).toContain('1 of 2 nodes');

    setControls({ gridSearchQuery: 'no-such-node' });
    rerender(<ActiveGridFilters />);
    expect(screen.getByTestId('active-grid-filters').textContent).toContain('0 of 2 nodes');
    expect(screen.getByRole('button', { name: 'Remove search filter: no-such-node' })).toBeTruthy();
  });

  it('removes only the pressed chip and preserves every other control', () => {
    setControls({
      gridSearchQuery: 'alpha',
      gridProviderFilter: LONG_CONFIG_ID,
      gridStatusFilter: 'running',
      gridSortBy: 'name',
      gridSortDirection: 'desc',
    });
    render(<ActiveGridFilters />);

    fireEvent.click(screen.getByRole('button', { name: `Remove provider filter: ${LONG_CONFIG_LABEL}` }));

    const state = useUIStore.getState();
    expect(state.gridProviderFilter).toBeNull();
    expect(state.gridSearchQuery).toBe('alpha');
    expect(state.gridStatusFilter).toBe('running');
    expect(state.gridSortBy).toBe('name');
    expect(state.gridSortDirection).toBe('desc');
  });

  it('keeps the search chip scoped to the search text alone', () => {
    setControls({ gridSearchQuery: 'alpha', gridProviderFilter: 'claude', gridStatusFilter: 'running' });
    render(<ActiveGridFilters />);

    fireEvent.click(screen.getByRole('button', { name: 'Remove search filter: alpha' }));

    const state = useUIStore.getState();
    expect(state.gridSearchQuery).toBe('');
    expect(state.gridProviderFilter).toBe('claude');
    expect(state.gridStatusFilter).toBe('running');
  });

  it('removes sorting alone, restoring the default sort without touching filters', () => {
    setControls({ gridProviderFilter: 'claude', gridSortBy: 'created', gridSortDirection: 'desc' });
    render(<ActiveGridFilters />);

    fireEvent.click(screen.getByRole('button', { name: /Remove sorting:/ }));

    const state = useUIStore.getState();
    expect(state.gridSortBy).toBe('custom');
    expect(state.gridSortDirection).toBe('asc');
    expect(state.gridProviderFilter).toBe('claude');
  });

  it('resets search, provider, status and sort together from the explicit reset action', () => {
    setControls({
      gridSearchQuery: 'alpha',
      gridProviderFilter: 'claude',
      gridStatusFilter: 'running',
      gridSortBy: 'status',
      gridSortDirection: 'desc',
    });
    render(<ActiveGridFilters />);

    fireEvent.click(screen.getByRole('button', { name: 'Reset all filters and sorting' }));

    const state = useUIStore.getState();
    expect(state.gridSearchQuery).toBe('');
    expect(state.gridProviderFilter).toBeNull();
    expect(state.gridStatusFilter).toBeNull();
    expect(state.gridSortBy).toBe('custom');
    expect(state.gridSortDirection).toBe('asc');
    expect(screen.queryByTestId('active-grid-filters')).toBeNull();
  });

  it('moves keyboard focus to the next chip after a removal, and to the filter trigger after the last one', () => {
    setControls({ gridProviderFilter: 'claude', gridStatusFilter: 'running' });
    render(
      <>
        <button type="button" data-testid="grid-filter-trigger">Filters</button>
        <ActiveGridFilters />
      </>,
    );

    const providerChip = screen.getByRole('button', { name: 'Remove provider filter: Claude Code' });
    providerChip.focus();
    fireEvent.click(providerChip);
    expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Remove status filter: Running' }));

    fireEvent.click(screen.getByRole('button', { name: 'Remove status filter: Running' }));
    expect(document.activeElement).toBe(screen.getByTestId('grid-filter-trigger'));
  });

  it('stays hidden in Single and Chat, matching the filter trigger', () => {
    setControls({ gridProviderFilter: 'claude', viewMode: 'single' });
    const { container, rerender } = render(<ActiveGridFilters />);
    expect(container.textContent).toBe('');

    setControls({ viewMode: 'chat' });
    rerender(<ActiveGridFilters />);
    expect(container.textContent).toBe('');
  });
});

describe('GridFilterPopover provider labels', () => {
  it('shows the catalog label in the dropdown and chip, keeping the stored id as the value', () => {
    setControls({ gridProviderFilter: LONG_CONFIG_ID });
    seedAgentNodes([node(1, 'alpha runner', LONG_CONFIG_ID)]);
    render(<GridFilterPopover />);
    fireEvent.click(screen.getByTestId('grid-filter-trigger'));

    const select = screen.getByLabelText('Filter provider') as HTMLSelectElement;
    expect(select.value).toBe(LONG_CONFIG_ID);
    expect(Array.from(select.options).map((o) => o.textContent)).toContain(LONG_CONFIG_LABEL);
    expect(screen.getByRole('button', { name: `Remove provider filter: ${LONG_CONFIG_LABEL}` })).toBeTruthy();
  });
});
