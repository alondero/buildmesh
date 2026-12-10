import type { ProbeTab } from './probeContext';
import { groupedProbeTabs, probeGroupId, type ProbeGroupId } from './probeGroups';

export interface ProbeWorkingSet {
  /** Display order for the rail — insertion-ordered, spatially stable. */
  readonly tabs: readonly ProbeTab[];
  /** Recency order, most recent first. Same membership as `tabs`. */
  readonly mru: readonly ProbeTab[];
}

export const EMPTY_PROBE_WORKING_SET: ProbeWorkingSet = { tabs: [], mru: [] };

export function pushProbeWorkingSet(
  set: ProbeWorkingSet,
  tab: ProbeTab,
): ProbeWorkingSet {
  const group = probeGroupId(tab);
  const mru = [tab, ...set.mru.filter((t) => probeGroupId(t) !== group)];
  const kept = set.tabs.map((t) => (probeGroupId(t) === group ? tab : t));
  const tabs = kept.includes(tab) ? kept : [...kept, tab];
  return { tabs, mru };
}

export function visibleProbeRailTabs(
  set: ProbeWorkingSet,
  active: ProbeTab,
  capacity: number,
): ProbeTab[] {
  const activeGroup = probeGroupId(active);
  const shown = new Set<ProbeGroupId>(
    [activeGroup, ...set.mru.map(probeGroupId).filter((g) => g !== activeGroup)]
      .slice(0, Math.max(1, capacity)),
  );
  return groupedProbeTabs(set.tabs, active, set.mru).filter((t) => shown.has(probeGroupId(t)));
}

export function probeRailCapacity(width: number, tabWidth: number, gap: number): number {
  if (!Number.isFinite(width) || width <= 0 || tabWidth <= 0) return Infinity;
  return Math.max(1, Math.floor((width + gap) / (tabWidth + gap)));
}
