import { useLayoutEffect, useMemo, useRef, useState, type ReactNode, type RefObject } from 'react';
import type { SpawnOption } from '../../lib/groups';
import { ProviderIcon } from './ProviderIcon';
import { groupByHarness } from '../../lib/groups';
import { SpawnConfigurationMenu } from './SpawnConfigurationMenu';
import { useAriaMenu } from '../../hooks/useAriaMenu';
import { useHarnessLogins } from '../../hooks/useHarnessLogins';
import { HarnessLoginMenu } from './HarnessLoginMenu';
import { SpawnChoiceSearch } from './SpawnChoiceSearch';
import { useUIStore } from '../../stores/uiStore';
import { hasLimitedLiveStatus } from '../../lib/status';

export interface GroupedProviderMenuProps {
  /** Frontend view of the Spawn Menu (ADR-0016). Already in harness
   *  order; rows with the same `group_key` cluster under their harness
   *  header. `SpawnOption` (issue #583) is the post-`mapBackendProviders`
   *  shape — same fields `ProviderDropdown`/`SpawnButtonCluster` pass in. */
  providers: SpawnOption[];
  /** Called with `(providerId, altKey)` when the user picks a row; a pick
   *  from the login submenu also carries the Harness Login id. */
  onSelect: (providerId: string, altKey: boolean, configurationId?: string, loginId?: string) => void;
  /** Optional filter (e.g. the archived-resume picker filters to
   *  `resumable: true`). Applied before grouping so the harness header
   *  is hidden when *all* its rows are filtered out. */
  filter?: (provider: SpawnOption) => boolean;
  decorate?: (provider: SpawnOption) => SpawnOption;
  /** Optional CSS class merged onto the root container. */
  className?: string;
  /**
   * Issue #814 — Escape closes the menu. The parent (e.g. `ProviderDropdown`)
   * owns the "is the menu open" boolean and the click-outside wiring, so it
   * provides a callback to flip that back to false on Escape. We can't
   * repurpose `onSelect` because Escape is a dismiss, not a row pick.
   */
  onClose?: () => void;
  /** Inline dialog pickers let Tab move to the surrounding dialog controls. */
  closeOnTab?: boolean;
  /** Lets an enclosing dialog put its initial focus on the search field. */
  searchRef?: RefObject<HTMLInputElement | null>;
  /** Settings can navigate within its existing dialog. */
  onManageConfigurations?: () => void;
  /** Spawn selects a login; saved settings pin logins through configurations;
   * resume keeps the node's frozen login and offers resumable routes. */
  mode?: 'spawn' | 'settings' | 'resume';
  /** Continue a harness choice made by another adapter, such as the palette. */
  initialProviderId?: string;
  initialConfigurationId?: string;
  /** Optional footer rendered below the rows (e.g. a worktree-gated
   *  modifier hint). Omitted when undefined. */
  footer?: ReactNode;
  /** Context-owned action before the shared harness choices (e.g. Current). */
  leadingAction?: LeadingAction | LeadingAction[];
}

export interface LeadingAction {
  id: string;
  option?: SpawnOption;
  current?: boolean;
  label: string;
  title?: string;
  testId?: string;
  unavailableReason?: string;
  onSelect: () => void;
}

/** Harness-grouped Spawn Menu. Parent rows launch defaults; their disclosure
 * opens capability-driven saved configurations. Pointer and keyboard share
 * the same active parent row. */
export function GroupedProviderMenu({
  providers, onSelect, filter, decorate, className, onClose, closeOnTab = true,
  mode = 'spawn', footer, leadingAction, initialProviderId, initialConfigurationId, searchRef, onManageConfigurations,
}: GroupedProviderMenuProps) {
  const [submenu, setSubmenu] = useState<{ option: SpawnOption; anchor: HTMLElement; keyboard: boolean } | null>(null);
  const leadingActions = useMemo(
    () => (leadingAction === undefined ? [] : Array.isArray(leadingAction) ? leadingAction : [leadingAction]),
    [leadingAction],
  );
  const initialConfigurationRow = initialConfigurationId
    ? providers.find((row) => row.configuration?.id === initialConfigurationId)
    : undefined;
  const initialConfiguration = initialConfigurationRow?.configuration;
  const initialHarnessLabel = initialConfigurationRow
    ? providers.find((row) => !row.configuration && !row.is_proxied && row.harness_id === initialConfigurationRow.harness_id)?.label
    : undefined;
  const initialQuery = initialConfiguration
    ? [initialHarnessLabel, initialConfiguration.name].filter(Boolean).join(' ')
    : '';
  const [query, setQuery] = useState(initialQuery);
  const localInputRef = useRef<HTMLInputElement>(null);
  const inputRef = searchRef ?? localInputRef;
  const editing = useRef(false);
  const configurationsEnabled = mode !== 'resume';
  const logins = useHarnessLogins(mode === 'spawn');
  // The login submenu replaces the configuration submenu on the native Codex
  // row; a single login keeps the menu exactly as it was.
  const choosesLogin = (option: SpawnOption) => logins.length > 1 && !option.is_proxied
    && logins.some((login) => login.harness_id === option.harness_id);
  const configurable = (option: SpawnOption) => choosesLogin(option) || Boolean(configurationsEnabled && (
    providers.some((row) => row.configuration && row.harness_id === option.harness_id)
    || (option.capabilities && (option.capabilities.supports_model_override
      || option.capabilities.supports_effort_override || option.capabilities.supports_extra_args))
  ));
  // Launch configurations live in the submenu even when the user has
  // deleted every recipe. Route rows remain available to direct provider
  // selectors; resume pickers keep them but omit configuration rows.
  // Group by `group_key`, preserving the backend's harness order. The filter
  // is applied per-row before bucketing so a filtered header can collapse.
  // The bucketing is shared with `ProjectSettingsTab` and the mobile
  // `ProviderPicker` via `groupByHarness` (issue #583 cleanup).
  const groups = useMemo(
    () => groupByHarness(providers, { filter: (option) =>
      (configurationsEnabled ? !option.is_proxied && !option.configuration : !option.configuration)
      && (!filter || filter(option)) }),
    [providers, filter, configurationsEnabled],
  );

  // Issue #814 — visible parent rows in render order (native harnesses
  // for spawn, native and proxied routes for resume). The roving tabindex + the
  // keyboard-nav handler walk this list; we precompute it once per
  // render rather than re-querying the DOM on every keydown.
  const flatItems = useMemo(() => {
    const out: SpawnOption[] = [];
    for (const [, options] of groups) out.push(...options);
    return out;
  }, [groups]);

  // Roving tabindex state — only `flatItems[activeIndex]` gets
  // `tabIndex=0`, every other row stays at `-1` so Tab leaves the menu
  // (handled at the parent container).
  const [activeIndex, setActiveIndex] = useState(0);
  const menuRef = useRef<HTMLDivElement>(null);

  // Issue #837 — keyboard handler + auto-focus on mount are now
  // subsumed by the shared `useAriaMenu` hook. The hook reads
  // `flatItems.length` as `itemCount`, so a filter change that drops a
  // row (re-render) is picked up live via the hook's ref-mirrored
  // state. `onClose` is the parent's Escape callback — the hook
  // forwards `onClose?.()` directly. Inline dialog pickers leave Tab to
  // the surrounding dialog.
  //
  // Issue #1720 follow-up — single-caret menu. Rows paint ONLY off
  // `activeIndex` (no CSS `hover:` paint), so exactly one row is
  // highlighted at any time. The hook's keyboard walk already moves
  // real focus AND the index together; hover joins that same channel
  // by focusing the entered row, and the row's focus handler syncs the
  // index — pointer and keyboard share ONE caret and can never light
  // two rows.
  useAriaMenu({
    rootRef: menuRef,
    itemCount: flatItems.length + leadingActions.length,
    itemSelector: '[data-spawn-id]',
    activeIndex,
    setActiveIndex,
    onClose: () => onClose?.(),
    closeOnTab,
    focusOnMount: searchRef === undefined && initialQuery === '',
  });

  const appliedInitialConfigurationRef = useRef<string | undefined>(undefined);
  useLayoutEffect(() => {
    const active = document.activeElement;
    const focusUnclaimed = !active || active === document.body || active === inputRef.current
      || (active instanceof HTMLElement && active.getAttribute('role') === 'dialog');
    const handoff = initialConfigurationId && initialConfiguration;
    if (handoff && appliedInitialConfigurationRef.current !== initialConfigurationId) {
      if (query === '') setQuery(initialQuery);
      appliedInitialConfigurationRef.current = initialConfigurationId;
    }
    if (focusUnclaimed && (handoff || (searchRef !== undefined && !initialProviderId))) inputRef.current?.focus();
  }, [initialConfigurationId, initialConfiguration, initialQuery, query, inputRef, searchRef, initialProviderId]);

  // Sync the roving index to the row that holds focus. Arrow keys
  // already set the index before focus lands, so for them this is an
  // idempotent echo; hover entry (below) relies on it entirely.
  const syncCaretToFocus = (id: string) => {
    const idx = flatIndexById.get(id);
    if (idx !== undefined) setActiveIndex(idx);
  };

  // Build a lookup so each render's `tabIndex` resolves the flat index
  // in O(1). The map is keyed by `SpawnOption.id` (unique per backend
  // row, since the wire contract pairs `id = harness_id[:provider_id]`).
  const flatIndexById = useMemo(() => {
    const map = new Map<string, number>();
    flatItems.forEach((it, i) => map.set(it.id, i + leadingActions.length));
    return map;
  }, [flatItems, leadingActions.length]);
  const submenuHarnessId = submenu?.option.harness_id;
  const recipes = useMemo(
    () => configurationsEnabled ? providers.filter(row => row.configuration && (!filter || filter(row))) : [],
    [providers, filter, configurationsEnabled],
  );
  const configurationRows = useMemo(
    () => submenuHarnessId ? providers.filter(row => row.configuration && row.harness_id === submenuHarnessId) : [],
    [providers, submenuHarnessId],
  );
  const initialOption = flatItems.find(option => option.id === initialProviderId);
  const canOpenInitial = initialOption ? configurable(initialOption) : false;
  const openedInitial = useRef(false);
  useLayoutEffect(() => {
    if (openedInitial.current || !initialOption || initialConfigurationId) return;
    const anchor = Array.from(menuRef.current?.querySelectorAll<HTMLElement>('[data-spawn-id]') ?? [])
      .find(row => row.dataset.spawnId === initialOption.id && !row.dataset.isCurrent);
    if (!anchor) return;
    openedInitial.current = true;
    anchor.focus({ preventScroll: true });
    if (canOpenInitial) setSubmenu({ option: initialOption, anchor, keyboard: true });
  }, [initialOption, canOpenInitial, initialConfigurationId]);

  const focusBrowse = (last: boolean) => {
    const items = menuRef.current?.querySelectorAll<HTMLElement>('[data-spawn-id]:not(:disabled)');
    const item = items?.[last ? items.length - 1 : 0];
    item?.focus();
    return Boolean(item);
  };
  const dismissSubmenu = () => {
    setSubmenu(null);
    if (closeOnTab) onClose?.();
    else submenu?.anchor.focus({ preventScroll: true });
  };
  // A pick is a commitment, so the flyout it came from goes away. The browse
  // list itself stays: it is the picker on inline surfaces, and dropdown
  // consumers close it through `onClose`. Focus returns to the harness row so
  // it does not fall to the document when the flyout unmounts.
  const pick = (...args: Parameters<GroupedProviderMenuProps['onSelect']>) => {
    const anchor = submenu?.anchor;
    setSubmenu(null);
    anchor?.focus({ preventScroll: true });
    onSelect(...args);
  };

  const browseMenu = (
    <div ref={menuRef} role="menu" aria-label="Select a provider" hidden={query.trim().length > 0}
      onKeyDown={event => {
        if (!menuRef.current?.contains(event.target as Node) || event.nativeEvent.isComposing) return;
        if (event.key === 'Tab' && event.shiftKey) {
          event.preventDefault();
          event.stopPropagation();
          inputRef.current?.focus();
        } else if (event.key.length === 1 && event.key !== ' ' && !event.ctrlKey && !event.metaKey && !event.altKey) {
          event.preventDefault();
          event.stopPropagation();
          inputRef.current?.focus();
          setQuery(event.key);
        }
      }}
    >
      {leadingActions.length > 0 && <div role="presentation" data-regenerate-section={leadingActions.some(action => action.current) ? 'current' : undefined} className="border-b border-border-subtle">
        {leadingActions.map((action, index) => {
          const unavailable = action.unavailableReason ?? action.option?.unavailable_reason;
          return (
            <button key={action.id} type="button" role="menuitem" tabIndex={activeIndex === index ? 0 : -1}
              data-spawn-id={action.id} data-spawn-harness={action.option?.harness_id}
              data-is-current={action.current ? 'true' : undefined} data-testid={action.testId}
              disabled={Boolean(unavailable)} title={action.title ?? action.unavailableReason}
              onClick={action.onSelect}
              onMouseEnter={(event) => {
                if (editing.current) return;
                setSubmenu(null);
                event.currentTarget.focus({ preventScroll: true });
              }}
              onFocus={() => setActiveIndex(index)}
              className={`w-full text-left px-3 py-1.5 text-micro text-text-primary font-medium focus:outline-none flex items-center gap-2 ${activeIndex === index ? 'bg-bg-selection' : ''}`}
            >
              {action.option && <ProviderIcon providerId={action.option.provider_id ?? action.option.harness_id} brandId={action.option.brand_id} className="h-3.5 w-3.5 shrink-0" />}
              <span className="min-w-0 flex-1"><span className="block truncate">{action.label}</span>{action.unavailableReason && <span className="block whitespace-normal font-normal text-text-secondary">{action.unavailableReason}</span>}</span>
              {action.current && <span className="text-micro uppercase tracking-wider text-text-secondary">current</span>}
            </button>
          );
        })}
      </div>}
      {groups.map(([groupKey, options]) => (
        <div key={groupKey} role="presentation" data-spawn-group={groupKey} className="border-b border-border-subtle last:border-b-0">
          {options.map((option) => (
            <div key={option.id} role="presentation" data-spawn-flyout-row className="flex"
              onMouseEnter={(e) => {
                if (editing.current) return;
                const anchor = e.currentTarget.querySelector<HTMLElement>('[data-spawn-id]');
                anchor?.focus({ preventScroll: true });
                setSubmenu(anchor && configurable(option) && !option.configuration ? { option, anchor, keyboard: false } : null);
              }}
            >
              <button type="button" role="menuitem"
                tabIndex={flatIndexById.get(option.id) === activeIndex ? 0 : -1}
                data-spawn-id={option.id} data-spawn-harness={option.harness_id}
                aria-label={option.unavailable_reason ? option.label : [option.label, option.verification_warning].filter(Boolean).join(' — ')}
                aria-description={!option.is_proxied && !option.configuration && hasLimitedLiveStatus(option.capabilities) ? 'Limited live status' : undefined}
                aria-haspopup={configurable(option) ? 'menu' : undefined}
                aria-expanded={configurable(option) ? submenu?.option.id === option.id : undefined}
                aria-disabled={Boolean(option.unavailable_reason)}
                title={option.unavailable_reason ?? option.verification_warning ?? (!option.is_proxied && !option.configuration && hasLimitedLiveStatus(option.capabilities) ? 'Live status is limited for this harness' : undefined)}
                onClick={(e) => { e.stopPropagation(); if (!option.unavailable_reason) pick(option.id, e.altKey); }}
                onMouseEnter={(e) => { if (!editing.current) e.currentTarget.focus({ preventScroll: true }); }}
                onFocus={() => syncCaretToFocus(option.id)}
                onKeyDown={(e) => {
                  if (e.key === 'ArrowRight' && configurable(option)) {
                    e.preventDefault(); e.stopPropagation();
                    setSubmenu({ option, anchor: e.currentTarget, keyboard: true });
                  } else if (e.key === 'ArrowUp' || e.key === 'ArrowDown') {
                    setSubmenu(null);
                  } else if (e.key === 'Escape' && submenu?.option.id === option.id) {
                    e.preventDefault();
                    e.stopPropagation();
                    setSubmenu(null);
                  }
                }}
                className={`min-w-0 flex-1 text-left py-1.5 pr-3 text-micro focus:outline-none flex items-center gap-2 ${option.is_proxied ? 'pl-7' : 'pl-3'} ${
                  flatIndexById.get(option.id) === activeIndex ? 'bg-bg-selection text-text-primary' : option.is_proxied ? 'text-text-secondary' : 'text-text-primary'
                }`}
              >
                <ProviderIcon providerId={option.provider_id ?? option.harness_id} brandId={option.brand_id} className="h-3.5 w-3.5 shrink-0" />
                <span className="min-w-0 flex-1"><span className="block truncate">{option.label}</span>{option.unavailable_reason && <span className="block whitespace-normal text-text-secondary">{option.unavailable_reason}</span>}{option.verification_warning && <span className="block whitespace-normal text-status-warning">{option.verification_warning}</span>}</span>
                {!option.is_proxied && !option.configuration && hasLimitedLiveStatus(option.capabilities) && <span aria-hidden="true" className="shrink-0 text-micro text-text-muted">Limited status</span>}
              </button>
              {configurable(option) && <button type="button" tabIndex={-1} aria-label={choosesLogin(option) ? `${option.label} logins` : `${option.label} configurations`}
                aria-haspopup="menu" aria-expanded={submenu?.option.id === option.id}
                className="px-2 text-micro text-text-secondary hover:bg-bg-selection"
                onClick={(e) => {
                  e.stopPropagation();
                  const anchor = e.currentTarget.previousElementSibling as HTMLElement;
                  setSubmenu({ option, anchor, keyboard: true });
                }}
              >›</button>}
            </div>
          ))}
        </div>
      ))}
      {submenu && choosesLogin(submenu.option) && <HarnessLoginMenu key={submenu.option.id} {...submenu}
        logins={logins.filter((login) => login.harness_id === submenu.option.harness_id)}
        decorate={decorate}
        configurationRows={configurationRows}
        onEditingChange={(value) => { editing.current = value; }} onSelect={pick} onClose={() => setSubmenu(null)} onDismiss={dismissSubmenu} />}
      {submenu && !choosesLogin(submenu.option) && <SpawnConfigurationMenu key={submenu.option.id} {...submenu}
        decorate={decorate}
        configurationRows={configurationRows}
        onEditingChange={(value) => { editing.current = value; }} onSelect={pick} onClose={() => setSubmenu(null)} onDismiss={dismissSubmenu} />}
    </div>
  );

  return (
    <div className={className}>
      <SpawnChoiceSearch inputRef={inputRef} query={query} setQuery={setQuery} parents={flatItems}
        recipes={recipes} logins={logins} decorate={decorate} mode={mode} onSelect={pick}
        preferredConfigurationId={query === initialQuery ? initialConfigurationId : undefined}
        onFocus={() => { if (!editing.current) setSubmenu(null); }} onBrowse={focusBrowse} onClose={onClose} closeOnTab={closeOnTab}
        onManage={() => {
          onClose?.();
          if (onManageConfigurations) onManageConfigurations();
          else useUIStore.getState().openAppSettings('harnesses');
        }}
      />
      {browseMenu}
      {footer !== undefined && <div className="border-t border-border-subtle px-3 py-1.5 text-micro text-text-muted">{footer}</div>}
    </div>
  );
}
