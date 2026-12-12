import { PREFIX_FILTERS } from '../../lib/omnibar';

export interface OmnibarTab {
  id: string;
  label: string;
  prefix: string;
  prefixes: readonly string[];
}

const TAB_LABELS: Record<string, { id: string; label: string }> = {
  '>': { id: 'commands', label: 'Commands' },
  '@': { id: 'nodes', label: 'Nodes' },
  '/': { id: 'spawn', label: 'Spawn' },
  '#': { id: 'github', label: 'GitHub' },
};

const scopedTabs: OmnibarTab[] = PREFIX_FILTERS
  .filter((filter, i, all) => all.findIndex((o) => o.description === filter.description) === i)
  .map((filter) => {
    const prefixes = PREFIX_FILTERS.filter((o) => o.description === filter.description).map((o) => o.prefix);
    const named = TAB_LABELS[filter.prefix] ?? { id: filter.prefix, label: filter.description };
    return { ...named, prefix: filter.prefix, prefixes };
  });

export const OMNIBAR_TABS: readonly OmnibarTab[] = [
  { id: 'all', label: 'All', prefix: '', prefixes: [] },
  ...scopedTabs,
];

export const omnibarTabId = (id: string) => `command-omnibar-tab-${id}`;

export function tabForQuery(query: string): OmnibarTab {
  const first = query[0];
  return OMNIBAR_TABS.find((tab) => first !== undefined && tab.prefixes.includes(first)) ?? OMNIBAR_TABS[0];
}

export function queryForTab(query: string, tab: OmnibarTab): string {
  const current = tabForQuery(query);
  const text = current.prefix === '' ? query : query.slice(1);
  return tab.prefix + text;
}

export function adjacentTab(query: string, step: 1 | -1): OmnibarTab {
  const index = OMNIBAR_TABS.indexOf(tabForQuery(query));
  return OMNIBAR_TABS[(index + step + OMNIBAR_TABS.length) % OMNIBAR_TABS.length];
}
