import { useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import type { UtilityMode } from '../../stores/nodeActivityStore';
import { getStatusConfig } from '../../lib/status';
import { activityMemberRole } from '../../lib/nodeActivities';
import { useAriaMenu } from '../../hooks/useAriaMenu';
import { useClickOutside } from '../../hooks/useClickOutside';
import { useAnchoredPosition } from '../../hooks/useAnchoredPosition';
import { ProviderIcon } from '../Providers/ProviderIcon';
import { PinnedNodeMarker } from '../shared/PinIcon';
import type { OverviewTabStatus } from './overviewTabStatus';
import type { AgentNode } from '../../types/generated/AgentNode';
import { nodeIdentity } from '../../lib/nodeIdentity';

interface NodeActivityTabsProps {
  rootId: number;
  members: readonly AgentNode[];
  utilities: ReadonlyMap<number, UtilityMode | undefined>;
  selectedId: number;
  showingUtility: boolean;
  onSelect: (id: number, utility?: boolean, focusTerminal?: boolean) => void;
  onClose: (id: number) => void;
  browsers?: ReadonlyMap<number, string>;
  showingBrowser?: boolean;
  onSelectBrowser?: (id: number) => void;
  onCloseBrowser?: (id: number) => void;
  grouped?: boolean;
  onUngroup?: (id: number) => void;
  /** Present when the card belongs to a Circuit Run: its Overview tab leads the strip. */
  overview?: {
    selected: boolean;
    /** The run is waiting on a person; the tab carries a badge. */
    needsYou: boolean;
    /** Run state and round for the tab label; detail rides in the tooltip. */
    status?: OverviewTabStatus | null;
    onSelect: () => void;
  };
}

type ActivityTab = { key: string; member: AgentNode; utility: boolean; browser: boolean; overview: boolean; label: string };

function BrowserIcon() {
  return <svg aria-hidden="true" width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" className="shrink-0"><circle cx="12" cy="12" r="9" /><path d="M3 12h18M12 3c3 3 3 15 0 18M12 3c-3 3-3 15 0 18" /></svg>;
}

export function NodeActivityTabs({ rootId, members, utilities, selectedId, showingUtility, onSelect, onClose, browsers, showingBrowser = false, onSelectBrowser, onCloseBrowser, grouped = false, onUngroup, overview }: NodeActivityTabsProps) {
  const [open, setOpen] = useState(false);
  const [activeIndex, setActiveIndex] = useState(0);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const tabRefs = useRef<(HTMLDivElement | null)[]>([]);
  // A click event alone cannot reliably distinguish pointer activation from
  // keyboard or assistive-technology activation. Pointer events are explicit
  // for mouse and touch; keyboard activation leaves this at the safe default.
  const activationRef = useRef<'pointer' | 'keyboard'>('keyboard');
  const menuId = `activity-list-${rootId}`;
  const agentTabs: ActivityTab[] = members.flatMap(member => {
    // `activityMemberRole` is the shared vocabulary with the sidebar's cluster
    // rail, so a member is never "Review 1" in one surface and something else
    // in the other. `reviewerIndex` is the ordinal among non-root members.
    const role = activityMemberRole(member, rootId, members.length,
      members.filter(n => n.id !== rootId).findIndex(n => n.id === member.id), grouped);
    const row: ActivityTab[] = [{ key: `agent-${member.id}`, member, utility: false, browser: false, overview: false, label: role }];
    const mode = utilities.get(member.id);
    if (mode) row.push({ key: `utility-${member.id}`, member, utility: true, browser: false, overview: false,
      label: `${mode[0].toUpperCase()}${mode.slice(1)}${members.filter(n => utilities.get(n.id)).length > 1 ? ` · ${role}` : ''}` });
    const page = browsers?.get(member.id);
    if (page !== undefined) row.push({ key: `browser-${member.id}`, member, utility: false, browser: true, overview: false,
      label: page || 'Browser' });
    return row;
  });
  // The Overview tab describes the whole card, so it carries the root as its
  // member only to satisfy the shared row shape; it never targets an agent.
  const tabs: ActivityTab[] = overview && members[0]
    ? [{ key: 'overview', member: members[0], utility: false, browser: false, overview: true, label: 'Overview' }, ...agentTabs]
    : agentTabs;
  const memberIdentity = (member: AgentNode) => nodeIdentity(member);
  const tabSecondary = (tab: ActivityTab) => {
    if (tab.overview) return overview?.status?.detail ?? 'Where the circuit run is';
    if (tab.label !== tab.member.name) return tab.member.name;
    const identity = memberIdentity(tab.member);
    return identity.isWorktree ? `branch: ${identity.worktreeSlug}` : tab.member.branch || tab.member.provider;
  };
  const selectedIndex = overview?.selected
    ? 0
    : tabs.findIndex(tab => !tab.overview && tab.member.id === selectedId
      && tab.browser === showingBrowser && tab.utility === (showingUtility && !showingBrowser));
  const activate = (tab: ActivityTab, focusTerminal: boolean) => {
    if (tab.overview) overview?.onSelect();
    else if (tab.browser) onSelectBrowser?.(tab.member.id);
    else onSelect(tab.member.id, tab.utility, focusTerminal);
  };
  const closable = (tab: ActivityTab) => tab.utility || tab.browser;
  const isAgent = (tab: ActivityTab) => !tab.overview && !closable(tab);
  const close = (tab: ActivityTab) => {
    if (tab.browser) onCloseBrowser?.(tab.member.id);
    else onClose(tab.member.id);
  };
  const closeMenu = () => { setOpen(false); triggerRef.current?.focus({ preventScroll: true }); };
  useClickOutside(open ? menuId : null, () => setOpen(false));
  useAnchoredPosition(triggerRef, menuRef, open, { align: 'end' });
  // Issue #1720 follow-up — single-caret menu. Rows paint only off
  // `activeIndex` (no CSS hover paint); pointer entry focuses the
  // entered row and its focus handler syncs the index, so hover moves
  // the caret instead of lighting a second row. The hook seeds the
  // open caret at the selected session via `initialActiveIndex` (the
  // mount effect would otherwise reset it to row 0 and clobber the
  // trigger's pre-open `setActiveIndex`). The strip's committed
  // selection stays marked by the ✓ glyph / `aria-current` — data,
  // not a competing highlight.
  useAriaMenu({ rootRef: menuRef, activeIndex, setActiveIndex,
    onClose: closeMenu, enabled: open, initialActiveIndex: Math.max(0, selectedIndex) });
  useEffect(() => {
    tabRefs.current[selectedIndex]?.scrollIntoView?.({ block: 'nearest', inline: 'nearest' });
  }, [selectedIndex]);
  // The header already carries the root's pin beside its name.
  const showPin = (tab: ActivityTab) => isAgent(tab) && tab.member.id !== rootId && tab.member.is_pinned;
  const fullLabel = (tab: ActivityTab) => {
    if (tab.overview) return `Circuit run overview${overview?.status ? ` · ${overview.status.detail}` : ''}${overview?.needsYou ? ' · needs you' : ''}`;
    if (tab.browser) return `Browser · ${tab.member.name}${tab.label === 'Browser' ? '' : ` · ${tab.label}`}`;
    const name = tab.label === tab.member.name ? tab.label : `${tab.label} · ${tab.member.name}`;
    const status = !tab.utility || tab.label === tab.member.name ? ` · ${tab.member.status.replace(/_/g, ' ')}` : '';
    return `${name}${status}${showPin(tab) ? ' · Pinned' : ''}`;
  };
  const statusGlyph = (status: string) => status === 'awaiting_input' ? '!' : status === 'error' ? '×'
    : status === 'completed' || status === 'ready' ? '✓' : status === 'suspended' ? 'Ⅱ' : '●';

  return (
    <div className="flex shrink-0 min-w-0 border-b border-border-default bg-bg-base/60">
      <div role="tablist" aria-label="Node activities" className="flex min-w-0 flex-1 overflow-x-auto">
        {tabs.map((tab, index) => {
          const selected = index === selectedIndex;
          return <div key={tab.key} ref={el => { tabRefs.current[index] = el; }} role="tab"
              id={`activity-${rootId}-${tab.key}`} aria-controls={`activity-panel-${rootId}`}
              aria-label={fullLabel(tab)} title={fullLabel(tab)} aria-selected={selected} tabIndex={selected ? 0 : -1}
              onPointerDown={() => { activationRef.current = 'pointer'; }}
              onClick={event => {
                event.stopPropagation();
                const focusTerminal = activationRef.current === 'pointer';
                activationRef.current = 'keyboard';
                activate(tab, focusTerminal);
              }}
              onKeyDown={event => {
                if (event.key === 'Enter' || event.key === ' ') {
                  event.preventDefault();
                  activationRef.current = 'keyboard';
                  activate(tab, false);
                  return;
                }
                if ((event.key === 'Delete' || event.key === 'Backspace') && selected && closable(tab)) {
                  event.preventDefault();
                  close(tab);
                  return;
                }
                const target = event.key === 'ArrowRight' ? (index + 1) % tabs.length
                  : event.key === 'ArrowLeft' ? (index + tabs.length - 1) % tabs.length
                  : event.key === 'Home' ? 0 : event.key === 'End' ? tabs.length - 1 : null;
                if (target === null) return;
                event.preventDefault(); event.stopPropagation();
                activate(tabs[target], false);
                tabRefs.current[target]?.focus({ preventScroll: true });
              }}
              className={`flex h-6 shrink-0 max-w-48 items-center gap-1.5 border-b-2 px-2.5 text-label transition-colors ${selected ? 'border-accent-cyan bg-accent-cyan/5 text-text-primary' : 'border-transparent text-text-muted hover:bg-bg-card hover:text-text-primary'}`}>
              {tab.overview
                ? <svg aria-hidden="true" width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" className="shrink-0"><circle cx="6" cy="6" r="2.5" /><circle cx="6" cy="18" r="2.5" /><circle cx="18" cy="12" r="2.5" /><path d="M6 8.5v7M8.3 7.2l7.4 3.6M8.3 16.8l7.4-3.6" /></svg>
                : tab.browser
                  ? <BrowserIcon />
                  : !tab.utility && <ProviderIcon providerId={tab.member.provider} className="h-3 w-3 shrink-0" />}
              {tab.overview && overview?.status
                ? <span className={`truncate ${overview.status.className}`}>{overview.status.label}</span>
                : <span className="truncate">{tab.label}</span>}
              {showPin(tab) && <PinnedNodeMarker />}
              {tab.overview
                ? overview?.needsYou && <span aria-hidden="true" data-testid={`activity-overview-badge-${rootId}`} className="shrink-0 text-micro font-semibold text-status-warning">!</span>
                : isAgent(tab) && <span aria-hidden="true" className={`shrink-0 text-micro ${getStatusConfig(tab.member.status).color}`}>{statusGlyph(tab.member.status)}</span>}
              {closable(tab) && <button type="button" tabIndex={-1}
                aria-label={`Close ${fullLabel(tab)}`} title={`Close ${fullLabel(tab)}`}
                onClick={event => { event.stopPropagation(); close(tab); }}
                onKeyDown={event => {
                  if (event.key === 'Enter' || event.key === ' ') {
                    event.preventDefault(); event.stopPropagation(); close(tab);
                  }
                }}
                className="ml-auto flex h-5 w-5 shrink-0 items-center justify-center rounded-sm text-text-muted hover:bg-status-error-bg hover:text-status-error">&times;</button>}
            </div>;
        })}
      </div>
      {grouped && onUngroup && <button type="button" aria-label="Move selected node out of group"
        title="Move selected node out of group (includes its review and utility tabs)"
        onClick={event => { event.stopPropagation(); onUngroup(selectedId); }}
        className="flex w-8 shrink-0 items-center justify-center border-l border-border-subtle text-text-secondary hover:bg-bg-card hover:text-text-primary">
        <svg aria-hidden="true" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2"><path d="M14 3h7v7m0-7L11 13M10 5H3v16h16v-7" /></svg>
      </button>}
      <button ref={triggerRef} type="button" data-dropdown-for={menuId} aria-label={`All sessions (${tabs.length})`} title="All sessions"
        aria-haspopup="menu" aria-expanded={open} aria-controls={open ? menuId : undefined}
        // No `setActiveIndex` here — the hook's mount layout effect seeds
        // the caret at `initialActiveIndex` (= `selectedIndex`) on open;
        // setting it in the click would be clobbered immediately after.
        onClick={event => { event.stopPropagation(); setOpen(!open); }}
        className="flex w-8 shrink-0 items-center justify-center border-l border-border-subtle text-text-muted hover:bg-bg-card hover:text-text-primary">
        <svg aria-hidden="true" width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2"><path d="m6 9 6 6 6-6" /></svg>
      </button>
      {open && createPortal(<div ref={menuRef} id={menuId} data-dropdown-for={menuId} role="menu" aria-label="All sessions"
        className="fixed z-[100] w-64 max-w-[calc(100vw-16px)] max-h-80 overflow-y-auto rounded-md border border-border-default bg-bg-overlay p-1 shadow-md"
        style={{ top: 0, left: 0 }}>
        {tabs.map((tab, index) => <button key={tab.key} type="button" role="menuitem" tabIndex={index === activeIndex ? 0 : -1}
          aria-label={fullLabel(tab)} aria-current={index === selectedIndex ? 'true' : undefined}
          onPointerDown={() => { activationRef.current = 'pointer'; }}
          onKeyDown={event => {
            if (event.key === 'Enter' || event.key === ' ') activationRef.current = 'keyboard';
          }}
          onClick={event => {
            event.stopPropagation();
            setOpen(false);
            const focusTerminal = activationRef.current === 'pointer';
            activationRef.current = 'keyboard';
            activate(tab, focusTerminal);
            if (!focusTerminal) {
              requestAnimationFrame(() => tabRefs.current[index]?.focus({ preventScroll: true }));
            }
          }}
          // Pointer entry joins the keyboard's single caret: focus the
          // row under the cursor; the focus handler syncs the index.
          onMouseEnter={(e) => e.currentTarget.focus({ preventScroll: true })}
          onFocus={() => setActiveIndex(index)}
          className={`flex w-full items-center gap-2 rounded-sm px-2 py-2 text-left text-meta focus:outline-none ${
            index === activeIndex
              ? 'bg-bg-selection text-text-primary'
              : 'text-text-secondary'
          }`}>
          <span aria-hidden="true" className={!isAgent(tab) ? 'text-text-muted' : getStatusConfig(tab.member.status).color}>{index === selectedIndex ? '✓' : !isAgent(tab) ? '›' : statusGlyph(tab.member.status)}</span>
          <span className="min-w-0 flex-1"><span className="block font-medium text-text-primary">{tab.label}</span><span className="block truncate text-text-muted">{tabSecondary(tab)}</span></span>
          {showPin(tab) && <PinnedNodeMarker />}
          {tab.overview ? overview?.needsYou && <span className="text-micro text-status-warning">needs you</span>
            : isAgent(tab) && <span className="text-micro text-text-muted">{tab.member.status.replace(/_/g, ' ')}</span>}
        </button>)}
      </div>, document.body)}
    </div>
  );
}
