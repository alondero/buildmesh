/**
 * Tool discovery start-screen config (Option A, ADR-0031).
 *
 * Presentation-layer companion to the command palette: which probe
 * destinations appear on first open, in which task groups, with what copy.
 * This module owns no search behavior — `../../lib/omnibar/indexers.ts`
 * owns the fuzzy-search catalog (`PROBE_DESTINATION_COMMANDS`); this
 * module only reads its labels so tile copy and search-row copy share one
 * source and cannot drift.
 *
 * Static by design: groups and tiles are module constants resolved once at
 * load, so the palette render pass allocates nothing here.
 */
import {
  PROBE_TAB_DEFINITIONS,
  PROBE_TAB_ORDER,
  type ProbeTab,
} from '../../lib/probeContext';
import { PROBE_DESTINATION_COMMANDS } from '../../lib/omnibar/indexers';

export interface ToolDiscoveryTile {
  tab: ProbeTab;
  title: string;
  description: string;
}

export interface ToolDiscoveryGroup {
  /** Stable id, also used for the `command-omnibar-tool-group-<id>` test id. */
  id: string;
  /** User-facing group heading. */
  title: string;
  tiles: readonly ToolDiscoveryTile[];
}

/** DOM/test id for a tile (shared by the palette and its tests). */
export function toolTileId(tab: ProbeTab): string {
  return `command-omnibar-tool-${tab}`;
}

function tile(tab: ProbeTab): ToolDiscoveryTile {
  const cmd = PROBE_DESTINATION_COMMANDS[`probe-${tab}`];
  return {
    tab,
    title: PROBE_TAB_DEFINITIONS[tab].label,
    description: cmd.subtitle ?? '',
  };
}

/** Group headings are deliberately bare (ADR-0031 refinement, 2026-09-22):
 *  the per-group scope notes were clutter — the default scope (selected
 *  project) needs no restating, "App-wide" is named by its own heading, and
 *  the Agent Changes focus exception lives in that tile's description. */
const DISCOVERY_GROUPS = [
  { id: 'code', title: 'Code' },
  { id: 'project', title: 'Project' },
  { id: 'github', title: 'GitHub' },
  { id: 'automate', title: 'Automate' },
  { id: 'remember', title: 'Remember' },
  { id: 'app', title: 'App-wide' },
] as const;
export const TOOL_DISCOVERY_GROUPS: readonly ToolDiscoveryGroup[] = DISCOVERY_GROUPS.map(group => ({
  ...group,
  tiles: PROBE_TAB_ORDER.filter(tab => PROBE_TAB_DEFINITIONS[tab].discovery.group === group.id)
    .sort((a, b) => PROBE_TAB_DEFINITIONS[a].discovery.order - PROBE_TAB_DEFINITIONS[b].discovery.order)
    .map(tile),
}));

/** Flat tile order for DOM ids and the virtual active index. */
export const TOOL_DISCOVERY_TILES: readonly ToolDiscoveryTile[] =
  TOOL_DISCOVERY_GROUPS.flatMap((group) => group.tiles);
