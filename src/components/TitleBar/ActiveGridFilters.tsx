import { useEffect, useRef, useState } from 'react';
import { useUIStore, type GridSortBy } from '../../stores/uiStore';
import { useAllAgentNodes } from '../../stores/agentNodeStore';
import { useProviderList } from '../../hooks/useProviderList';
import { useScope } from '../../hooks/useScope';
import { STATUS_CONFIG } from '../../lib/status';
import type { SpawnOption } from '../../lib/groups';
import type { SpawnConfiguration } from '../../types/generated/SpawnConfiguration';

export function providerFilterLabel(
  providerId: string,
  providers: readonly (Pick<SpawnOption, 'id' | 'label' | 'harness_id'> & {
    configuration?: unknown;
    is_proxied?: boolean;
  })[],
  configurations: readonly (Pick<SpawnConfiguration, 'id' | 'name'> | null | undefined)[] = [],
): string {
  const exact = providers.find(p => p.id === providerId && p.label);
  if (exact) return exact.label;
  const configuration = configurations.find(c => c?.id === providerId && c.name);
  if (configuration) return configuration.name;
  if (!providerId.includes(':') && !providerId.includes('/')) {
    const native = providers.find(p => p.harness_id === providerId && !p.configuration && !p.is_proxied && p.label);
    if (native) return native.label;
    const anyRow = providers.find(p => p.harness_id === providerId && p.label);
    if (anyRow) return anyRow.label;
  }
  return providerId;
}

const SORT_LABELS: Record<GridSortBy, string> = {
  custom: 'Manual order',
  name: 'Name',
  status: 'Status',
  created: 'Created',
  'last-active': 'Last active',
};

type ChipKind = 'search' | 'provider' | 'status' | 'sort';

interface FilterChip {
  kind: ChipKind;
  ariaLabel: string;
  title: string;
  visibleLabel: string;
  remove: () => void;
}

const chipClass = 'flex min-h-[24px] min-w-0 max-w-full items-center rounded-md bg-bg-card px-2 py-1 text-text-primary transition-colors hover:bg-bg-card-hover active:bg-bg-card-hover';

export function ActiveGridFilters() {
  const viewMode = useUIStore(s => s.viewMode);
  const query = useUIStore(s => s.gridSearchQuery);
  const provider = useUIStore(s => s.gridProviderFilter);
  const status = useUIStore(s => s.gridStatusFilter);
  const sort = useUIStore(s => s.gridSortBy);
  const direction = useUIStore(s => s.gridSortDirection);
  const scope = useScope();
  const nodes = useAllAgentNodes();
  const providers = useProviderList();
  const actions = useUIStore.getState();

  const chipRefs = useRef(new Map<ChipKind, HTMLButtonElement | null>());
  const [pendingFocus, setPendingFocus] = useState<ChipKind | 'trigger' | null>(null);

  const trimmedQuery = query.trim();
  const sortChanged = sort !== 'custom' || direction !== 'asc';
  const hasActiveFilter = trimmedQuery !== '' || provider !== null || status !== null;
  const visible = viewMode !== 'single' && viewMode !== 'chat' && (hasActiveFilter || sortChanged);

  useEffect(() => {
    if (pendingFocus === null) return;
    setPendingFocus(null);
    if (pendingFocus === 'trigger') {
      document.querySelector<HTMLButtonElement>('[data-testid="grid-filter-trigger"]')?.focus();
      return;
    }
    chipRefs.current.get(pendingFocus)?.focus();
  }, [pendingFocus]);

  if (!visible) return null;

  const providerLabel = provider !== null
    ? providerFilterLabel(provider, providers, nodes.map(n => n.launch_configuration))
    : null;
  const sortText = sortChanged
    ? `Sort: ${SORT_LABELS[sort]}${sort !== 'custom' ? ` (${direction === 'asc' ? 'Ascending' : 'Descending'})` : ''}`
    : null;

  const chips: FilterChip[] = [];
  if (trimmedQuery !== '') {
    chips.push({
      kind: 'search',
      ariaLabel: `Remove search filter: ${query}`,
      title: `Search: ${query}`,
      visibleLabel: `Search: ${query}`,
      remove: () => actions.setGridSearchQuery(''),
    });
  }
  if (provider !== null && providerLabel !== null) {
    chips.push({
      kind: 'provider',
      ariaLabel: `Remove provider filter: ${providerLabel}`,
      title: providerLabel !== provider ? `Provider: ${providerLabel} (${provider})` : `Provider: ${providerLabel}`,
      visibleLabel: `Provider: ${providerLabel}`,
      remove: () => actions.setGridProviderFilter(null),
    });
  }
  if (status !== null) {
    chips.push({
      kind: 'status',
      ariaLabel: `Remove status filter: ${STATUS_CONFIG[status].label}`,
      title: `Status: ${STATUS_CONFIG[status].label}`,
      visibleLabel: `Status: ${STATUS_CONFIG[status].label}`,
      remove: () => actions.setGridStatusFilter(null),
    });
  }
  if (sortText !== null) {
    chips.push({
      kind: 'sort',
      ariaLabel: `Remove sorting: ${sortText.slice('Sort: '.length)}`,
      title: sortText,
      visibleLabel: sortText,
      remove: () => {
        actions.setGridSortBy('custom');
        actions.setGridSortDirection('asc');
      },
    });
  }

  const removeChip = (chip: FilterChip) => {
    const index = chips.findIndex(c => c.kind === chip.kind);
    const remaining = chips.filter(c => c.kind !== chip.kind);
    const next = remaining.length > 0 ? remaining[Math.min(index, remaining.length - 1)] : null;
    setPendingFocus(next ? next.kind : 'trigger');
    chip.remove();
  };

  const resetAll = () => {
    setPendingFocus('trigger');
    actions.resetGridControls();
  };

  return (
    <div
      data-testid="active-grid-filters"
      role="group"
      aria-label="Active grid filters"
      className="flex shrink-0 flex-wrap items-center gap-1 border-b border-border-subtle bg-bg-surface px-2 py-1 text-micro text-text-secondary"
    >
      <span className="shrink-0 font-medium">Active filters</span>
      {chips.map(chip => (
        <button
          key={chip.kind}
          type="button"
          ref={el => {
            if (el) chipRefs.current.set(chip.kind, el);
            else chipRefs.current.delete(chip.kind);
          }}
          aria-label={chip.ariaLabel}
          title={chip.title}
          className={chipClass}
          onClick={() => removeChip(chip)}
        >
          <span className="min-w-0 truncate">{chip.visibleLabel}</span>
          <span aria-hidden="true" className="ml-1 shrink-0">×</span>
        </button>
      ))}
      <span className="shrink-0" aria-label={`${scope.visibleNodeCount} of ${scope.scopedNodeCount} nodes`}>
        {scope.visibleNodeCount} of {scope.scopedNodeCount} nodes
      </span>
      <button
        type="button"
        aria-label="Reset all filters and sorting"
        title="Reset all filters and sorting"
        onClick={resetAll}
        className="ml-auto min-h-[24px] shrink-0 rounded-md px-2 py-1 text-text-secondary transition-colors hover:bg-bg-card-hover hover:text-text-primary active:bg-bg-card-hover"
      >
        Reset all
      </button>
    </div>
  );
}
