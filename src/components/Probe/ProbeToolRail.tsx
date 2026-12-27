
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import type { KeyboardEvent as ReactKeyboardEvent, FocusEvent as ReactFocusEvent, ReactNode } from 'react';
import { useUIStore } from '../../stores/uiStore';
import type { ProbeTab } from '../../lib/probeContext';
import { PROBE_TAB_DEFINITIONS } from '../../lib/probeContext';
import { probeGroup, probeGroupId } from '../../lib/probeGroups';
import { probeRailCapacity, visibleProbeRailTabs } from '../../lib/probeWorkingSet';
import { useResizeWidth } from '../../hooks/useResizeWidth';
import {
  TOOL_DISCOVERY_GROUPS,
  TOOL_DISCOVERY_TILES,
  toolDiscoveryArrowTarget,
} from '../CommandOmnibar/toolDiscovery';
import { DestinationRow } from '../DestinationRow';
import { LayoutGridIcon } from './probeIcons';

export const LABEL_COLLAPSE_WIDTH = 320;

const tabId = (tab: ProbeTab) => `probe-rail-tab-${probeGroupId(tab)}`;
const menuTileId = (tab: ProbeTab) => `probe-rail-menu-${tab}`;

type ArrowDir = 'up' | 'down' | 'left' | 'right';

const MENU_KEYS: Record<string, ArrowDir | 'start' | 'end'> = {
  ArrowDown: 'down',
  ArrowUp: 'up',
  ArrowLeft: 'left',
  ArrowRight: 'right',
  Home: 'start',
  End: 'end',
};

export function ProbeToolRail({ narrow, trailing }: { narrow: boolean; trailing?: ReactNode }) {
  const probeTab = useUIStore((s) => s.probeTab);
  const workingSet = useUIStore((s) => s.probeWorkingSet);
  const openProbeTab = useUIStore((s) => s.openProbeTab);
  const tablistRef = useRef<HTMLDivElement | null>(null);
  const hasTabs = workingSet.tabs.length > 0;
  const [tabGeometry, setTabGeometry] = useState({ tab: 0, gap: 0 });
  useLayoutEffect(() => {
    const list = tablistRef.current;
    const tab = list?.querySelector<HTMLElement>('[role="tab"]');
    if (!list || !tab) return;
    const width = tab.getBoundingClientRect().width;
    const gap = parseFloat(getComputedStyle(list).columnGap) || 0;
    if (width <= 0) return;
    setTabGeometry((prev) => (prev.tab === width && prev.gap === gap ? prev : { tab: width, gap }));
  }, [hasTabs]);
  const [tablistWidth, measureTablist] = useResizeWidth<HTMLDivElement>();
  const setTablistRef = useCallback((element: HTMLDivElement | null) => {
    tablistRef.current = element;
    measureTablist(element);
  }, [measureTablist]);
  const capacity = probeRailCapacity(tablistWidth, tabGeometry.tab, tabGeometry.gap);
  const tabs = visibleProbeRailTabs(workingSet, probeTab, capacity);
  const [menuOpen, setMenuOpen] = useState(false);
  const [menuFocusTab, setMenuFocusTab] = useState<ProbeTab>(
    TOOL_DISCOVERY_TILES[0].tab,
  );
  const triggerRef = useRef<HTMLButtonElement | null>(null);
  const menuRef = useRef<HTMLDivElement | null>(null);

  // Menu dismissal. Escape is handled on the menu itself; focusout closing
  // covers Tab away from the menu (the WAI-ARIA menu-button contract — an
  // orphaned floating menu must not outlive its trigger's focus scope), and
  // mousedown-outside covers clicks on non-focusable surfaces, which move
  // no focus at all.
  useEffect(() => {
    if (!menuOpen) return;
    const onDocMouseDown = (e: MouseEvent) => {
      const target = e.target as Node;
      if (menuRef.current?.contains(target)) return;
      if (triggerRef.current?.contains(target)) return;
      setMenuOpen(false);
    };
    document.addEventListener('mousedown', onDocMouseDown, true);
    return () => document.removeEventListener('mousedown', onDocMouseDown, true);
  }, [menuOpen]);

  // On open, move DOM focus to the tile `openMenu` chose (active tile on
  // click/ArrowDown, last tile on ArrowUp) — resolved through a ref so the
  // effect needs no reactive dependencies beyond the open flag itself.
  const initialMenuFocusRef = useRef<ProbeTab>(TOOL_DISCOVERY_TILES[0].tab);
  useEffect(() => {
    if (!menuOpen) return;
    menuRef.current
      ?.querySelector<HTMLElement>(`[id="probe-rail-menu-${initialMenuFocusRef.current}"]`)
      ?.focus();
  }, [menuOpen]);

  const onRailBlur = (e: ReactFocusEvent<HTMLDivElement>) => {
    if (!menuOpen) return;
    // Focus left the rail entirely (Tab, focus() call elsewhere): close the
    // floating menu so it can't outlive its trigger. `relatedTarget` is null
    // when focus moves to non-node targets — treat that as outside too.
    if (e.currentTarget.contains(e.relatedTarget as Node | null)) return;
    setMenuOpen(false);
  };

  const focusMenuTile = (tab: ProbeTab) => {
    menuRef.current
      ?.querySelector<HTMLElement>(`[id="${menuTileId(tab)}"]`)
      ?.focus();
  };

  const openMenu = (initial: 'first' | 'last') => {
    const initialTab = initial === 'last'
      ? TOOL_DISCOVERY_TILES[TOOL_DISCOVERY_TILES.length - 1].tab
      : TOOL_DISCOVERY_TILES.some((t) => t.tab === probeTab)
        ? probeTab
        : TOOL_DISCOVERY_TILES[0].tab;
    initialMenuFocusRef.current = initialTab;
    setMenuFocusTab(initialTab);
    setMenuOpen(true);
  };

  // WAI-ARIA menu button: ArrowDown opens (first item), ArrowUp opens
  // (last item). While open, they hand focus straight to the end tiles.
  const onTriggerKeyDown = (e: ReactKeyboardEvent<HTMLButtonElement>) => {
    if (e.key !== 'ArrowDown' && e.key !== 'ArrowUp') return;
    e.preventDefault();
    const end = e.key === 'ArrowUp' ? 'last' : 'first';
    if (menuOpen) {
      focusMenuTile(end === 'last'
        ? TOOL_DISCOVERY_TILES[TOOL_DISCOVERY_TILES.length - 1].tab
        : TOOL_DISCOVERY_TILES[0].tab);
      return;
    }
    openMenu(end);
  };

  // Tabs pattern with automatic activation over the strip's stable display
  // order: arrows move focus AND switch the destination in one step, so all
  // working-set entries are reachable in both directions.
  const onTablistKeyDown = (e: ReactKeyboardEvent<HTMLDivElement>) => {
    if (tabs.length === 0) return;
    const current = Math.max(0, tabs.indexOf(probeTab));
    let next = -1;
    if (e.key === 'ArrowRight') next = Math.min(tabs.length - 1, current + 1);
    else if (e.key === 'ArrowLeft') next = Math.max(0, current - 1);
    else if (e.key === 'Home') next = 0;
    else if (e.key === 'End') next = tabs.length - 1;
    if (next === -1) return;
    e.preventDefault();
    const nextTab = tabs[next];
    if (nextTab !== probeTab) openProbeTab(nextTab);
    // Activation reorders nothing — the focused element is stable, so a
    // scoped lookup (never a global document query) is enough.
    e.currentTarget
      .querySelector<HTMLElement>(`[id="${tabId(nextTab)}"]`)
      ?.focus();
  };

  const onMenuKeyDown = (e: ReactKeyboardEvent<HTMLDivElement>) => {
    if (e.key === 'Escape') {
      e.preventDefault();
      setMenuOpen(false);
      triggerRef.current?.focus();
      return;
    }
    const action = MENU_KEYS[e.key];
    if (!action) return;
    e.preventDefault();
    const currentIndex = Math.max(
      0,
      TOOL_DISCOVERY_TILES.findIndex((t) => t.tab === menuFocusTab),
    );
    let nextTab: ProbeTab;
    if (action === 'start') {
      nextTab = TOOL_DISCOVERY_TILES[0].tab;
    } else if (action === 'end') {
      nextTab = TOOL_DISCOVERY_TILES[TOOL_DISCOVERY_TILES.length - 1].tab;
    } else if (narrow) {
      // The menu renders as a single vertical column when the rail is
      // narrow — the keyboard model must match the visual model, so the
      // 2-column virtual grid (`toolDiscoveryArrowTarget`) is replaced by
      // a linear walk and horizontal arrows are inert (there is no second
      // column to reach).
      if (action === 'left' || action === 'right') return;
      if (action === 'down') {
        nextTab = TOOL_DISCOVERY_TILES[
          (currentIndex + 1) % TOOL_DISCOVERY_TILES.length
        ].tab;
      } else {
        nextTab = TOOL_DISCOVERY_TILES[
          (currentIndex - 1 + TOOL_DISCOVERY_TILES.length) % TOOL_DISCOVERY_TILES.length
        ].tab;
      }
    } else {
      nextTab = TOOL_DISCOVERY_TILES[
        toolDiscoveryArrowTarget(currentIndex, action)
      ].tab;
    }
    // Menus use manual activation: arrows move focus only, Enter/click
    // switches — same contract as the omnibar's tool grid.
    setMenuFocusTab(nextTab);
    focusMenuTile(nextTab);
  };

  const selectFromMenu = (tab: ProbeTab) => {
    openProbeTab(tab);
    setMenuOpen(false);
    triggerRef.current?.focus();
  };

  return (
    <div
      className="relative shrink-0 border-b border-border-subtle"
      data-testid="probe-tool-rail"
      onBlur={onRailBlur}
    >
      <div className="flex items-center gap-1 px-1.5 py-1">
        <div
          ref={setTablistRef}
          role="tablist"
          aria-label="Probe destinations"
          className="flex items-center gap-1 min-w-0 flex-1"
          onKeyDown={onTablistKeyDown}
        >
          {tabs.map((tab) => {
            const def = { ...PROBE_TAB_DEFINITIONS[tab], label: probeGroup(tab)?.label ?? PROBE_TAB_DEFINITIONS[tab].label };
            const Icon = PROBE_TAB_DEFINITIONS[tab].icon;
            const active = tab === probeTab;
            return (
              <button
                key={probeGroupId(tab)}
                type="button"
                id={tabId(tab)}
                role="tab"
                aria-selected={active}
                aria-controls="probe-tab-panel"
                aria-label={def.label}
                tabIndex={active ? 0 : -1}
                title={def.label}
                data-testid={`probe-rail-tab-${tab}`}
                onClick={() => openProbeTab(tab)}
                className={`relative flex h-7 w-7 flex-none items-center justify-center rounded-md transition-colors ${
                  active
                    ? 'bg-bg-card-hover text-text-primary after:absolute after:inset-x-1.5 after:bottom-0 after:h-0.5 after:rounded-full after:bg-accent-cyan'
                    : 'text-text-secondary hover:text-text-primary hover:bg-bg-card-hover'
                }`}
              >
                <Icon className="w-4 h-4 shrink-0" />
              </button>
            );
          })}
        </div>
        <button
          ref={triggerRef}
          type="button"
          aria-haspopup="menu"
          aria-expanded={menuOpen}
          aria-controls="probe-tool-menu"
          aria-label="All tools"
          title="All tools"
          data-testid="probe-rail-all-tools"
          onClick={() => (menuOpen ? setMenuOpen(false) : openMenu('first'))}
          onKeyDown={onTriggerKeyDown}
          className={`p-1.5 rounded-md transition-colors shrink-0 ${
            menuOpen
              ? 'text-text-primary bg-bg-card-hover'
              : 'text-text-muted hover:text-text-primary hover:bg-bg-card-hover'
          }`}
        >
          <LayoutGridIcon className="w-4 h-4" />
        </button>
        {trailing}
      </div>

      {menuOpen && (
        <div
          ref={menuRef}
          id="probe-tool-menu"
          role="menu"
          aria-label="All tools"
          data-testid="probe-tool-menu"
          onKeyDown={onMenuKeyDown}
          className="absolute left-2 right-2 top-full mt-1 z-20 max-h-72 overflow-y-auto overflow-x-hidden rounded-lg border border-border-default bg-bg-overlay shadow-md p-2 animate-scale-in"
        >
          {TOOL_DISCOVERY_GROUPS.map((group, groupIndex) => (
            <div
              key={group.id}
              role="group"
              aria-label={group.title}
              className={groupIndex === TOOL_DISCOVERY_GROUPS.length - 1 ? '' : 'mb-1.5'}
            >
              <span className="block mt-1 mb-1 text-micro font-semibold uppercase tracking-[0.14em] text-text-muted">
                {group.title}
              </span>
              {/* Single column at narrow widths: a 2-column grid truncates
                  tile names to ~4 characters at the dock's 240px minimum. */}
              <div className={`grid gap-1 ${narrow ? 'grid-cols-1' : 'grid-cols-2'}`}>
                {group.tiles.map((tile) => {
                  const Icon = PROBE_TAB_DEFINITIONS[tile.tab].icon;
                  const active = tile.tab === probeTab;
                  return (
                    <DestinationRow
                      key={tile.tab}
                      id={menuTileId(tile.tab)}
                      role="menuitemradio"
                      aria-checked={active}
                      tabIndex={tile.tab === menuFocusTab ? 0 : -1}
                      data-menu-tab={tile.tab}
                      data-testid={`probe-tool-menu-${tile.tab}`}
                      onClick={() => selectFromMenu(tile.tab)}
                      icon={Icon}
                      label={tile.title}
                      description={tile.description}
                      active={active}
                    />
                  );
                })}
              </div>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}
