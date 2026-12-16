import type { GridControls } from '../../stores/uiStore';
import type { DerivedScope } from '../../lib/viewModes';
import { groupActivityNodes, indexAgentNodes, type NodeOwnerships, type NodeGroups } from '../../lib/nodeActivities';
import { parseSqliteTimestamp } from '../../lib/time';
import type { AgentNode } from '../../types/generated/AgentNode';

type GridControlValues = Pick<
  GridControls,
  'gridSearchQuery' | 'gridProviderFilter' | 'gridStatusFilter' | 'gridSortBy' | 'gridSortDirection'
>;

function compareText(left: string, right: string): number {
  const a = left.toLowerCase();
  const b = right.toLowerCase();
  return a < b ? -1 : a > b ? 1 : 0;
}

function compareTimestamp(left: string, right: string): number {
  const a = parseSqliteTimestamp(left)?.getTime();
  const b = parseSqliteTimestamp(right)?.getTime();
  return a === undefined || b === undefined ? compareText(left, right) : a - b;
}

function compareBySort(a: AgentNode, b: AgentNode, sortBy: GridControls['gridSortBy']): number {
  switch (sortBy) {
    case 'name':
      return compareText(a.name, b.name);
    case 'status':
      return compareText(a.status, b.status);
    case 'created':
      return compareText(a.created_at, b.created_at);
    case 'last-active':
      return compareTimestamp(a.status_changed_at ?? a.created_at, b.status_changed_at ?? b.created_at);
    case 'custom':
      return 0;
  }
}

function compareStableOrder(a: AgentNode, b: AgentNode): number {
  return a.position - b.position || a.id - b.id;
}

/**
 * Derive the ordered grid sequence from the derived scope and the
 * persisted Grid Controls state.
 *
 * This function only orders nodes. deriveScope owns scope and filtering;
 * sorting runs on the resulting candidates in every grid mode.
 */
export function deriveVisibleNodes(
  scope: DerivedScope,
  agentNodes: readonly AgentNode[],
  controls: GridControlValues,
  ownerships: NodeOwnerships = {},
  groups: NodeGroups = [],
): AgentNode[] {
  if (scope.viewMode === 'single') return [];

  const nodes = groupActivityNodes(scope.visibleNodes, indexAgentNodes(agentNodes), ownerships, groups);

  if (controls.gridSortBy === 'custom') return nodes;

  const direction = controls.gridSortDirection === 'desc' ? -1 : 1;
  return [...nodes].sort((a, b) => {
    const primary = compareBySort(a, b, controls.gridSortBy);
    return primary === 0 ? compareStableOrder(a, b) : primary * direction;
  });
}
