/**
 * <CommandOmnibar> — the Universal Command Omnibar palette (wayfinder #1371,
 * task #1411).
 *
 * A WAI-ARIA 1.2 combobox overlay: a text input (role="combobox") driving a
 * floating result list (role="listbox" / role="option") fed by the #1410
 * search engine, with full keyboard interaction — ArrowUp/Down with wrap
 * around, Enter to execute the active option, Escape or a backdrop click to
 * dismiss, and Tab to drill into the active result's domain (apply its
 * prefix filter) or complete its primary text once the query is already
 * scoped. Tab on a spawn recipe enters a secondary Prompt mode (issue
 * #1413) whose input is the new node's first-turn prefill.
 *
 * Mount/unmount discipline (same as <Modal>): the palette renders only while
 * `omnibarOpen` is true, so arming the window-level Escape listener is the
 * mount itself. Opening and closing never touches the terminal grid — the
 * palette is a sibling overlay, and <TerminalManager>'s xterm instances are
 * keyed on node id, so nothing is disposed or remounted underneath it. Focus
 * is captured on mount and restored on unmount, so closing the palette
 * drops the user straight back into the terminal (or input) they came from.
 */
import {
  useEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type MouseEvent as ReactMouseEvent,
  type ReactNode,
} from 'react';
import { useEscapeKey } from '../../hooks/useEscapeKey';
import { DestinationRow } from '../DestinationRow';
import { CompanionMode } from './CompanionMode';
import { useCompanionStore } from '../../stores/companionStore';
import { useUIStore, type OmnibarMode, type ProbeTab } from '../../stores/uiStore';
import { useAllAgentNodes } from '../../stores/agentNodeStore';
import { useMeshStore } from '../../stores/meshStore';
import {
  APP_COMMANDS,
  CATEGORY,
  CATEGORY_PREFIX,
  PREFIX_FILTERS,
  buildOmnibarIndex,
  searchOmnibar,
  type Category,
  type IndexedItem,
  type OmnibarIndex,
} from '../../lib/omnibar';
import { PROBE_TAB_DEFINITIONS } from '../../lib/probeContext';
import {
  TOOL_DISCOVERY_GROUPS,
  TOOL_DISCOVERY_TILES,
  toolTileId,
} from './toolDiscovery';
import type { FuzzyResult } from '../../lib/omnibar';
import type { SpawnOption } from '../../lib/groups';
import {
  executeOmnibarItem,
  loadSpawnOptions,
  type OmnibarActionContext,
} from './omnibarActions';
import {
  OMNIBAR_TABS,
  adjacentTab,
  omnibarTabId,
  queryForTab,
  tabForQuery,
  type OmnibarTab,
} from './omnibarTabs';
import {
  RECENT_SHOWN_LIMIT,
  loadRecentItems,
  recordRecentItem,
  type RecentEntry,
} from './recentItems';
import { formatRelativeAge } from '../../lib/time';

/** Cap on rendered results — the engine ranks, the palette pages by query. */
const RESULT_LIMIT = 30;

const LISTBOX_ID = 'command-omnibar-listbox';
const GROUPS_ID = 'command-omnibar-tool-groups';
const optionId = (index: number) => `command-omnibar-option-${index}`;
const recentRowId = (index: number) => `command-omnibar-recent-${index}`;
const TABLIST_ID = 'command-omnibar-tabs';
const isKnownPrefix = (query: string): boolean =>
  PREFIX_FILTERS.some((f) => f.prefix === query[0]);

export function CommandOmnibar() {
  const omnibarOpen = useUIStore((s) => s.omnibarOpen);
  const omnibarMode = useUIStore((s) => s.omnibarMode);
  const closeOmnibar = useUIStore((s) => s.closeOmnibar);

  // Nothing renders (and no listeners arm) while the palette is closed —
  // the mount IS the open.
  if (!omnibarOpen) return null;
  return <OmnibarPalette mode={omnibarMode} onClose={closeOmnibar} />;
}

function OmnibarPalette({ mode, onClose }: { mode: OmnibarMode; onClose: () => void }) {
  const companionVisible = useCompanionStore(s => s.visible);
  const inputRef = useRef<HTMLInputElement>(null);
  const previouslyFocusedRef = useRef<HTMLElement | null>(null);
  const isExecutingRef = useRef(false);
  // Query to restore when Esc backs out of prompt mode (issue #1413).
  const promptReturnQueryRef = useRef('');

  // `omnibarMode` seeds the search box at mount AND re-seeds when the mode
  // changes while the palette is open (the editors' quick-open convention):
  // pressing the other chord (e.g. ⌘/Ctrl+P while the files palette is up)
  // re-seeds to that mode per the `openOmnibar` contract in uiStore. Mode
  // switching inside the palette happens via the prefix characters, not the
  // store.
  const [query, setQuery] = useState(() => (mode === 'commands' ? '>' : ''));
  const [activeIndex, setActiveIndex] = useState(0);
  const [activeEntry, setActiveEntry] = useState(0);
  const [recents] = useState<RecentEntry[]>(loadRecentItems);
  const [spawnOptions, setSpawnOptions] = useState<SpawnOption[]>([]);
  const [spawnCatalogueState, setSpawnCatalogueState] = useState<'loading' | 'loaded' | 'failed'>('loading');
  // Issue #1413 — Tab on a spawn result enters this secondary "Prompt"
  // mode. The selected recipe is the chip; `query` becomes the first-turn
  // text forwarded to `selectProviderForMesh`.
  const [promptTarget, setPromptTarget] = useState<IndexedItem | null>(null);
  useEffect(() => {
    setQuery(mode === 'commands' ? '>' : '');
    setActiveIndex(0);
    setPromptTarget(null);
  }, [mode]);

  // Issue #1384 — `useAllAgentNodes` is the canonical derived selector.
  // The omnibar indexes every node by name/provider; useShallow on the
  // underlying selector keeps unrelated writes (Circuit indicator, closing
  // flag) from churning the index builder below.
  const agentNodes = useAllAgentNodes();
  const meshesById = useMeshStore((s) => s.meshesById);
  const meshes = useMemo(
    () => [...meshesById.values()].sort((a, b) => a.position - b.position),
    [meshesById],
  );
  // GitHub lists are owned and loaded by the Probe tabs; the palette does not
  // initiate network requests while the user is searching.
  const index: OmnibarIndex = useMemo(
    () =>
      buildOmnibarIndex({
        nodes: agentNodes,
        meshes,
        commands: [...APP_COMMANDS],
        spawnOptions,
        issues: [],
        pullRequests: [],
      }),
    [agentNodes, meshes, spawnOptions],
  );

  const recentItems = useMemo(() => {
    const byId = new Map(index.map((item) => [item.id, item]));
    return recents.flatMap((entry) => {
      const item = byId.get(entry.id);
      return item ? [{ item, at: entry.at }] : [];
    });
  }, [index, recents]);
  const recentAtById = useMemo(
    () => new Map(recentItems.map(({ item, at }) => [item.id, at])),
    [recentItems],
  );

  // Prompt mode holds a free-form first-turn draft in `query`. Scoring
  // that text against the entity index is wasted work — the listbox is
  // hidden for the duration — so skip search until we leave this mode.
  const isBarePrefix = isKnownPrefix(query) && query.slice(1).trim() === '';
  const results = useMemo(() => {
    if (!index || promptTarget) return [];
    const matches = searchOmnibar(index, query, { limit: RESULT_LIMIT });
    if (isBarePrefix) {
      const recentRank = new Map(recentItems.map(({ item }, rank) => [item.id, rank]));
      const scopedRecent = recentItems.flatMap(({ item }) => {
        const match = matches.find((result) => result.item.id === item.id);
        return match ? [match] : [];
      });
      return [...scopedRecent, ...matches.filter((result) => !recentRank.has(result.item.id))];
    }
    if (!query.trim() || isKnownPrefix(query)) return matches;
    const ask: FuzzyResult = { item: { id: 'companion:ask', category: 'companion', label: `Ask Companion: "${query}"`, fields: [] }, score: 0, fieldMatches: [], bestFieldText: query };
    const exact = matches.some(result => result.item.fields.some(field => field.text.toLowerCase().includes(query.trim().toLowerCase())));
    return exact ? [...matches, ask] : [ask, ...matches];
  }, [index, query, promptTarget, isBarePrefix, recentItems]);

  // Focus: capture the element the user came from, move into the search box,
  // restore on unmount (the palette's version of the <Modal> contract). This
  // is also what drops the user back into a focused xterm terminal without
  // touching TerminalManager — the terminal was never unmounted.
  useEffect(() => {
    previouslyFocusedRef.current = document.activeElement as HTMLElement | null;
    inputRef.current?.focus();
    return () => {
      if (!isExecutingRef.current) previouslyFocusedRef.current?.focus?.();
    };
  }, []);

  useEffect(() => {
    if (!companionVisible) inputRef.current?.focus();
  }, [companionVisible]);

  // Refresh the spawn menu on every open (one IPC per open — see
  // `loadSpawnOptions`; no module cache, so providers added in Settings
  // appear without a restart). Guarded against unmount: state writes after
  // the palette closed are dropped.
  useEffect(() => {
    let cancelled = false;
    loadSpawnOptions().then((options) => {
      if (cancelled) return;
      setSpawnOptions(options);
      setSpawnCatalogueState('loaded');
    }).catch(() => {
      if (!cancelled) setSpawnCatalogueState('failed');
    });
    return () => {
      cancelled = true;
    };
  }, []);

  // Escape dismisses from anywhere (backdrop clicks move focus to body, so
  // the input's own keydown can't be the only Escape path). In prompt mode
  // the first Escape backs out to the spawn results instead of closing.
  // Issue #649 — driven by the shared `useEscapeKey` hook. The hook owns
  // `preventDefault` (it always calls it when invoking a handler), so the
  // inner code is just the dispatch logic.
  useEscapeKey(() => {
    if (companionVisible && useCompanionStore.getState().task?.confirmation) {
      void useCompanionStore.getState().respond(false);
      return;
    }
    if (promptTarget) {
      setPromptTarget(null);
      setQuery(promptReturnQueryRef.current);
      setActiveIndex(0);
      return;
    }
    onClose();
  });

  // Keep the active index valid as the result set shrinks/grows.
  const clampedActive = results.length === 0 ? 0 : Math.min(activeIndex, results.length - 1);
  useStableHighlight(
    results.map((result) => result.item.id),
    clampedActive,
    setActiveIndex,
    query,
  );

  useEffect(() => {
    if (results.length === 0) return;
    document
      .getElementById(optionId(clampedActive))
      ?.scrollIntoView({ block: 'nearest' });
  }, [clampedActive, results.length]);

  const executeItem = (item: IndexedItem, initialPrompt?: string) => {
    if (item.id === 'companion:ask') {
      useCompanionStore.setState({ visible: true });
      void useCompanionStore.getState().execute(query);
      return;
    }
    recordRecentItem(item.id);
    const ctx: OmnibarActionContext = {
      meshes,
      spawnOptions,
      setViewMode: useUIStore.getState().setViewMode,
      openProbeTab: useUIStore.getState().openProbeTab,
      initialPrompt,
    };
    isExecutingRef.current = true;
    executeOmnibarItem(item.id, ctx);
    onClose();
  };

  // Tool discovery start screen (Option A, ADR-0031): an empty query shows
  // the grouped destination shortcuts in the results area BELOW the search
  // input (the input stays anchored on top — no layout shift when typing).
  // A row opens its destination directly: the tab id is already known, so
  // there is no reason to round-trip through the search index and the
  // command-id dispatchers to reach `openProbeTab`.
  const showToolGroups = !promptTarget && query === '';
  const executeToolTab = (tab: ProbeTab) => {
    recordRecentItem(`command:probe-${tab}`);
    isExecutingRef.current = true;
    useUIStore.getState().openProbeTab(tab);
    onClose();
  };
  useEffect(() => {
    if (showToolGroups) setActiveEntry(0);
  }, [showToolGroups]);

  const shownRecents = showToolGroups ? recentItems.slice(0, RECENT_SHOWN_LIMIT) : [];
  const discoveryCount = shownRecents.length + TOOL_DISCOVERY_TILES.length;
  const clampedEntry = Math.min(activeEntry, discoveryCount - 1);
  const discoveryEntryId = (entry: number): string | undefined => {
    if (entry < shownRecents.length) return recentRowId(entry);
    const tile = TOOL_DISCOVERY_TILES[entry - shownRecents.length];
    return tile ? toolTileId(tile.tab) : undefined;
  };

  useStableHighlight(
    [
      ...shownRecents.map(({ item }) => `recent:${item.id}`),
      ...TOOL_DISCOVERY_TILES.map((tile) => `tool:${tile.tab}`),
    ],
    clampedEntry,
    setActiveEntry,
    query,
  );

  const moveTileHighlight = (direction: 'up' | 'down') => {
    const delta = direction === 'down' ? 1 : -1;
    const next = (clampedEntry + delta + discoveryCount) % discoveryCount;
    setActiveEntry(next);
    const id = discoveryEntryId(next);
    if (id) document.getElementById(id)?.scrollIntoView({ block: 'nearest' });
  };

  const selectTab = (tab: OmnibarTab) => {
    setQuery((current) => queryForTab(current, tab));
    setActiveIndex(0);
  };

  const handleKeyDown = (e: ReactKeyboardEvent<HTMLInputElement>) => {
    if (promptTarget) {
      if (e.key === 'Enter') {
        e.preventDefault();
        executeItem(promptTarget, query);
      }
      return;
    }
    if (e.key === 'Tab' && e.ctrlKey && !e.altKey && !e.metaKey) {
      e.preventDefault();
      selectTab(adjacentTab(query, e.shiftKey ? -1 : 1));
      return;
    }
    if (e.key === 'Tab' && !e.shiftKey && !isKnownPrefix(query)) {
      e.preventDefault();
      useCompanionStore.setState({ visible: true });
      return;
    }
    // The discovery list is one column. Up/Down walk every destination;
    // Left/Right retain their normal input caret behavior.
    if (showToolGroups && results.length === 0 && (e.key === 'ArrowUp' || e.key === 'ArrowDown')) {
      e.preventDefault();
      moveTileHighlight(e.key === 'ArrowDown' ? 'down' : 'up');
      return;
    }
    if (showToolGroups && query === '' && results.length === 0) {
      if (e.key === 'Enter') {
        e.preventDefault();
        const recent = shownRecents[clampedEntry];
        if (recent) executeItem(recent.item);
        else executeToolTab(TOOL_DISCOVERY_TILES[clampedEntry - shownRecents.length]?.tab ?? 'files');
        return;
      }
    }
    if (e.key === 'ArrowDown') {
      if (results.length > 0) {
        e.preventDefault();
        // Navigate from the CLAMPED index: if the result set shrank since
        // the last move (spawn options loaded, store updates), the raw
        // activeIndex may exceed the list — wrapping from it would jump to
        // the wrong row (issue #1411 review).
        setActiveIndex((clampedActive + 1) % results.length);
      }
      return;
    }
    if (e.key === 'ArrowUp') {
      if (results.length > 0) {
        e.preventDefault();
        setActiveIndex((clampedActive - 1 + results.length) % results.length);
      }
      return;
    }
    if (e.key === 'Enter') {
      e.preventDefault();
      const result = results[clampedActive];
      if (result) executeItem(result.item);
      return;
    }
    if (e.key === 'Tab' && !e.shiftKey) {
      // Forward Tab drills in; Shift+Tab falls through untouched so the
      // browser's reverse focus navigation keeps working. Tab on a spawn
      // recipe enters prompt mode (issue #1413) instead of prefix-complete.
      // Otherwise Tab drills into the active result's domain: with an
      // unscoped query and a prefixable active result, apply that domain's
      // prefix filter (e.g. `settings` + a command hit → `>settings`).
      // Once the query is already scoped (or the domain has no prefix,
      // e.g. meshes), Tab completes the query to the active result's
      // primary field. preventDefault only fires when there IS a
      // completion action, so an empty result set never traps Tab.
      const result = results[clampedActive];
      if (!result) return;
      e.preventDefault();
      if (result.item.category === CATEGORY.spawn) {
        promptReturnQueryRef.current = query;
        setPromptTarget(result.item);
        setQuery('');
        return;
      }
      const category = result.item.category as Category;
      const prefix = CATEGORY_PREFIX[category];
      if (prefix !== undefined && !isKnownPrefix(query)) {
        setQuery(prefix + query);
      } else {
        const activePrefix = query.startsWith(prefix ?? '') ? (prefix ?? '') : '';
        setQuery(activePrefix + (result.item.fields[0]?.text ?? ''));
      }
      return;
    }
  };

  const showingList = !promptTarget && results.length > 0;
  // The discovery list is the combobox popup while the query is empty, so
  // the input's expanded/controls/activedescendant wiring tracks it exactly
  // like the results listbox — focus itself never leaves the input.
  const showingTools = showToolGroups && results.length === 0;
  const activeTileTab = clampedEntry >= shownRecents.length
    ? TOOL_DISCOVERY_TILES[clampedEntry - shownRecents.length]?.tab
    : undefined;
  const activeId = showingList
    ? optionId(clampedActive)
    : showingTools
      ? discoveryEntryId(clampedEntry)
      : undefined;
  const activeTab = tabForQuery(query);
  const now = new Date();

  const mixedCategories = new Set(results.map((result) => result.item.category)).size > 1;

  const emptyScope = PREFIX_FILTERS.find((f) => f.prefix === query[0]);
  const spawnInScope = !emptyScope || emptyScope.categories.includes(CATEGORY.spawn);
  const emptyMessage = !spawnInScope || spawnCatalogueState === 'loaded'
    ? 'No matching results'
    : spawnCatalogueState === 'loading'
      ? 'Loading launch choices…'
      : 'Launch choices could not be loaded. Close and reopen the palette to retry.';

  return (
    // Backdrop. The panel stops propagation, so clicks that reach this
    // handler are real dismissals (same discriminator as <Modal>).
    <div
      className="fixed inset-0 z-50 flex items-center justify-center"
      onClick={onClose}
      data-testid="command-omnibar-backdrop"
    >
      <div className="absolute inset-0 bg-bg-base/80 animate-fade-in" />
      <div
        role="dialog"
        aria-modal="true"
        aria-label="Command Omnibar"
        className={`relative w-full max-w-2xl mx-4 bg-bg-overlay border rounded-lg shadow-md animate-scale-in outline-none overflow-hidden ${companionVisible ? 'border-accent-violet ring-1 ring-accent-violet/30' : 'border-border-default'}`}
        onClick={(e) => e.stopPropagation()}
        onKeyDown={event => {
          if (companionVisible && event.key === 'Enter' && useCompanionStore.getState().task?.confirmation && event.target === event.currentTarget) {
            event.preventDefault();
            void useCompanionStore.getState().respond(true);
          }
        }}
      >
        {companionVisible ? <CompanionMode initialPrompt={query.replace(/^\?/, '')} onBack={() => useCompanionStore.setState({ visible: false })} /> : <>
        <div className="flex items-center gap-3 px-4 py-3.5 border-b border-border-subtle">
          <SearchGlyph className="h-5 w-5 shrink-0 text-text-muted" />
          {promptTarget && (
            <span
              data-testid="command-omnibar-prompt-context"
              className="shrink-0 max-w-[55%] truncate px-2 py-0.5 rounded-md bg-bg-card border border-border-default text-micro text-text-muted"
            >
              {promptTarget.label}
            </span>
          )}
          <input
            ref={inputRef}
            role="combobox"
            aria-expanded={showingList || showingTools}
            aria-controls={showingList ? LISTBOX_ID : showingTools ? GROUPS_ID : undefined}
            aria-activedescendant={activeId}
            aria-haspopup="listbox"
            aria-autocomplete="list"
            aria-label={promptTarget ? 'Initial prompt' : 'Search commands, nodes, meshes and more'}
            value={query}
            onChange={(e) => {
              setQuery(e.target.value);
              if (!promptTarget && e.target.value.startsWith('?')) useCompanionStore.setState({ visible: true });
              if (!promptTarget) setActiveIndex(0);
            }}
            onKeyDown={handleKeyDown}
            placeholder={promptTarget ? 'Initial prompt…' : 'Type a command or search…'}
            spellCheck={false}
            className="flex-1 bg-transparent outline-none text-base text-text-primary placeholder:text-text-muted"
          />
        </div>

        {!promptTarget && (
          <CategoryTabs
            activeTab={activeTab}
            onSelect={selectTab}
            controls={showingList ? LISTBOX_ID : showingTools ? GROUPS_ID : undefined}
          />
        )}

        {promptTarget ? (
          <div
            className="px-4 py-3 text-micro text-text-muted"
            data-testid="command-omnibar-prompt-hint"
          >
            Enter to choose launch options · Esc to go back
          </div>
        ) : results.length > 0 ? (
          <ul
            id={LISTBOX_ID}
            role="listbox"
            aria-label="Omnibar results"
            className="max-h-[50vh] overflow-y-auto py-1"
          >
            {results.map((result, i) => (
              <ResultRow
                key={result.item.id}
                result={result}
                active={i === clampedActive}
                index={i}
                showCategory={mixedCategories}
                recentLabel={isBarePrefix && recentAtById.has(result.item.id)
                  ? formatRelativeAge(new Date(recentAtById.get(result.item.id) ?? 0), now)
                  : undefined}
                // mousedown preventDefault keeps the input focused — the
                // combobox owns focus for the palette's whole lifetime.
                onMouseDown={(e) => e.preventDefault()}
                onClick={() => executeItem(result.item)}
              />
            ))}
          </ul>
        ) : showingTools ? (
          <ToolGroups
            activeTab={activeTileTab}
            onSelect={executeToolTab}
            onFocusTile={(tab) => {
              const tileIndex = TOOL_DISCOVERY_TILES.findIndex(
                (tile) => tile.tab === tab,
              );
              if (tileIndex >= 0) setActiveEntry(shownRecents.length + tileIndex);
            }}
            recent={
              shownRecents.length > 0 ? (
                <RecentSection
                  entries={shownRecents}
                  activeIndex={clampedEntry < shownRecents.length ? clampedEntry : -1}
                  now={now}
                  onSelect={(item) => executeItem(item)}
                  onFocusEntry={setActiveEntry}
                />
              ) : null
            }
          />
        ) : (
          <div className="px-4 py-6 text-meta text-text-muted" data-testid="command-omnibar-empty">
            {emptyMessage}
          </div>
        )}

        {!promptTarget && <KeyHints scoped={isKnownPrefix(query)} />}
        </>}
      </div>
    </div>
  );
}

/**
 * Tool discovery start screen (Option A). Renders in the results area BELOW
 * the search input on first open — the input stays anchored on top, so
 * typing only swaps this list for filtered results with zero layout shift.
 * One named section per `TOOL_DISCOVERY_GROUPS` entry; rows are real
 * buttons (Tab-reachable, natively activatable) while arrow-key navigation
 * stays virtual on the input via `aria-activedescendant`, so focus — and
 * therefore typing — is never stolen.
 */
function ToolGroups({
  activeTab,
  onSelect,
  onFocusTile,
  recent,
}: {
  activeTab: ProbeTab | undefined;
  onSelect: (tab: ProbeTab) => void;
  onFocusTile: (tab: ProbeTab) => void;
  recent: ReactNode;
}) {
  return (
    <div
      id={GROUPS_ID}
      role="group"
      aria-label="Tools"
      data-testid="command-omnibar-tool-groups"
      className="px-4 pt-2 pb-2 max-h-[50vh] overflow-y-auto"
    >
      {recent}
      <p className="text-micro font-semibold uppercase tracking-[0.14em] text-text-muted m-0 mb-2">
        Tools
      </p>
      {TOOL_DISCOVERY_GROUPS.map((group, groupIndex) => {
        const headingId = `command-omnibar-tool-group-heading-${group.id}`;
        return (
          <div
            key={group.id}
            role="group"
            aria-labelledby={headingId}
            data-testid={`command-omnibar-tool-group-${group.id}`}
          >
            <span
              id={headingId}
              className={`block mb-1 text-micro font-semibold uppercase tracking-[0.08em] text-text-secondary ${groupIndex === 0 ? '' : 'mt-2'}`}
            >
              {group.title}
            </span>
            <div className="flex flex-col gap-0.5">
              {group.tiles.map((tile) => {
                const Icon = PROBE_TAB_DEFINITIONS[tile.tab].icon;
                const isActive = tile.tab === activeTab;
                return (
                  <DestinationRow
                    key={tile.tab}
                    id={toolTileId(tile.tab)}
                    data-testid={toolTileId(tile.tab)}
                    data-active={isActive || undefined}
                    onClick={() => onSelect(tile.tab)}
                    onFocus={() => onFocusTile(tile.tab)}
                    icon={Icon}
                    label={tile.title}
                    description={tile.description}
                    active={isActive}
                    onMouseDown={(e) => e.preventDefault()}
                  />
                );
              })}
            </div>
          </div>
        );
      })}
    </div>
  );
}

/**
 * One option row. Renders the label with the fuzzy match ranges highlighted
 * when the match landed in the primary field (whose text equals the label
 * for every domain except GitHub, where the label is `#N title` but the
 * primary field is just the title).
 */
function ResultRow({
  result,
  active,
  index,
  showCategory,
  recentLabel,
  onMouseDown,
  onClick,
}: {
  result: FuzzyResult;
  active: boolean;
  index: number;
  showCategory: boolean;
  recentLabel?: string;
  onMouseDown: (e: ReactMouseEvent) => void;
  onClick: () => void;
}) {
  const { item } = result;
  const primaryField = item.fields[0];
  // The label usually IS the primary field's text (nodes, meshes, commands,
  // spawn), so the match ranges apply 1:1. GitHub rows differ: the label is
  // `#N <title>` while the primary field is just the title — the ranges
  // still apply, shifted by the `#N ` prefix the label adds (issue #1411
  // review: don't disable highlighting for the whole GitHub domain).
  let ranges: { start: number; end: number }[] | undefined;
  if (primaryField !== undefined) {
    const raw = result.fieldMatches.find((m) => m.fieldIndex === 0)?.ranges;
    if (raw !== undefined) {
      if (primaryField.text === item.label) {
        ranges = raw;
      } else if (item.label.endsWith(primaryField.text)) {
        const offset = item.label.length - primaryField.text.length;
        ranges = raw.map((r) => ({ start: r.start + offset, end: r.end + offset }));
      }
    }
  }

  return (
    <li
      id={optionId(index)}
      role="option"
      aria-selected={active}
      onMouseDown={onMouseDown}
      onClick={onClick}
      data-testid="command-omnibar-option"
      className={`flex items-center gap-3 px-4 py-2 cursor-pointer border-l-2 transition-colors ${
        // Keyboard caret uses the semantic selection surface (dark #1a2a3a /
        // light #cce8ff) so text-accent-cyan match marks stay legible.
        // Hover is CSS-only — never mutates activeIndex (WAI-ARIA combobox).
        // Transparent idle border keeps row width stable with the active bar.
        active
          ? item.category === 'companion' ? 'bg-bg-selection border-l-accent-violet' : 'bg-bg-selection border-l-accent-cyan'
          : 'border-l-transparent hover:bg-bg-card-hover'
      }`}
    >
      <div className="flex-1 min-w-0">
        <div className="text-meta text-text-primary truncate">
          {ranges && ranges.length > 0 ? (
            <Highlighted text={item.label} ranges={ranges} />
          ) : (
            item.label
          )}
        </div>
        {item.subtitle && (
          <div className="text-micro text-text-muted truncate">{item.subtitle}</div>
        )}
      </div>
      {recentLabel && <span className="text-micro text-text-muted shrink-0" data-testid="command-omnibar-option-recent">{recentLabel}</span>}
      {showCategory && <span className="text-micro text-text-muted shrink-0" data-testid="command-omnibar-option-category">{item.category}</span>}
    </li>
  );
}

function Highlighted({
  text,
  ranges,
}: {
  text: string;
  ranges: { start: number; end: number }[];
}) {
  const segments: ReactNode[] = [];
  let cursor = 0;
  for (const range of ranges) {
    if (range.start > cursor) {
      segments.push(text.slice(cursor, range.start));
    }
    segments.push(
      <mark key={`${range.start}-${range.end}`} className="bg-transparent text-accent-cyan font-semibold">
        {text.slice(range.start, range.end)}
      </mark>,
    );
    cursor = Math.max(cursor, range.end);
  }
  if (cursor < text.length) {
    segments.push(text.slice(cursor));
  }
  return <>{segments}</>;
}

function CategoryTabs({
  activeTab,
  onSelect,
  controls,
}: {
  activeTab: OmnibarTab;
  onSelect: (tab: OmnibarTab) => void;
  controls: string | undefined;
}) {
  return (
    <div
      id={TABLIST_ID}
      role="tablist"
      aria-label="Result categories"
      data-testid="command-omnibar-tabs"
      className="flex items-center gap-1 px-3 py-2 border-b border-border-subtle overflow-x-auto"
    >
      {OMNIBAR_TABS.map((tab) => {
        const selected = tab.id === activeTab.id;
        return (
          <button
            key={tab.id}
            id={omnibarTabId(tab.id)}
            type="button"
            role="tab"
            tabIndex={-1}
            aria-selected={selected}
            aria-controls={selected ? controls : undefined}
            data-testid={omnibarTabId(tab.id)}
            title={tab.prefixes.length > 0 ? `${tab.label} — type ${tab.prefixes.join(' or ')}` : tab.label}
            onMouseDown={(e) => e.preventDefault()}
            onClick={() => onSelect(tab)}
            className={`flex items-center gap-1.5 shrink-0 rounded-md px-2.5 py-1 text-label transition-colors ${
              selected
                ? 'bg-bg-selection text-text-primary'
                : 'text-text-secondary hover:bg-bg-card-hover hover:text-text-primary'
            }`}
          >
            {tab.label}
            {tab.prefixes.map((prefix) => (
              <kbd
                key={prefix}
                className="px-1 rounded-md bg-bg-card border border-border-default font-mono text-micro text-text-muted"
              >
                {prefix}
              </kbd>
            ))}
          </button>
        );
      })}
    </div>
  );
}

function RecentSection({
  entries,
  activeIndex,
  now,
  onSelect,
  onFocusEntry,
}: {
  entries: { item: IndexedItem; at: number }[];
  activeIndex: number;
  now: Date;
  onSelect: (item: IndexedItem) => void;
  onFocusEntry: (index: number) => void;
}) {
  return (
    <div role="group" aria-labelledby="command-omnibar-recent-heading" data-testid="command-omnibar-recent" className="mb-3">
      <p
        id="command-omnibar-recent-heading"
        className="text-micro font-semibold uppercase tracking-[0.14em] text-text-muted m-0 mb-2"
      >
        Recent
      </p>
      <div className="flex flex-col gap-0.5">
        {entries.map(({ item, at }, index) => {
          const active = index === activeIndex;
          return (
            <button
              key={item.id}
              id={recentRowId(index)}
              type="button"
              data-testid={recentRowId(index)}
              data-active={active || undefined}
              title={item.subtitle ? `${item.label}: ${item.subtitle}` : item.label}
              onMouseDown={(e) => e.preventDefault()}
              onClick={() => onSelect(item)}
              onFocus={() => onFocusEntry(index)}
              className={`flex min-h-[24px] w-full items-center gap-2 rounded-md border-l-2 px-2 py-1 text-left text-label transition-colors ${
                active
                  ? 'border-l-accent-cyan bg-bg-selection text-text-primary'
                  : 'border-l-transparent text-text-primary hover:bg-bg-card-hover'
              }`}
            >
              <RecentIcon item={item} />
              <span className="min-w-0 flex-1 truncate font-medium">{item.label}</span>
              <span className="shrink-0 text-micro text-text-muted">{formatRelativeAge(new Date(at), now)}</span>
            </button>
          );
        })}
      </div>
    </div>
  );
}

function RecentIcon({ item }: { item: IndexedItem }) {
  const tab = item.id.startsWith('command:probe-') ? item.id.slice('command:probe-'.length) : undefined;
  const definition = tab !== undefined && tab in PROBE_TAB_DEFINITIONS
    ? PROBE_TAB_DEFINITIONS[tab as ProbeTab]
    : undefined;
  if (definition) {
    const Icon = definition.icon;
    return <Icon className="h-4 w-4 shrink-0 text-text-secondary" />;
  }
  return <HistoryGlyph className="h-4 w-4 shrink-0 text-text-secondary" />;
}

function KeyHints({ scoped }: { scoped: boolean }) {
  const hint = (keys: string[], label: string) => (
    <span className="flex items-center gap-1.5">
      {keys.map((key) => (
        <kbd key={key} className="px-1 rounded-md bg-bg-card border border-border-default font-mono">
          {key}
        </kbd>
      ))}
      {label}
    </span>
  );
  return (
    <div
      data-testid="command-omnibar-key-hints"
      className="flex items-center gap-4 px-4 py-2 border-t border-border-subtle text-micro text-text-muted"
    >
      {hint(['↑', '↓'], 'Navigate')}
      {hint(['Ctrl', 'Tab'], 'Category')}
      {hint(['Tab'], scoped ? 'Complete' : 'Ask Companion')}
      {hint(['Esc'], 'Close')}
      <span className="ml-auto">{hint(['↵'], 'Open')}</span>
    </div>
  );
}

function SearchGlyph({ className }: { className?: string }) {
  return (
    <svg className={className} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.75} strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <circle cx="11" cy="11" r="7" />
      <path d="m20 20-3.5-3.5" />
    </svg>
  );
}

function HistoryGlyph({ className }: { className?: string }) {
  return (
    <svg className={className} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.75} strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M3 12a9 9 0 1 0 3-6.7L3 8" />
      <path d="M3 3v5h5" />
      <path d="M12 7v5l3 2" />
    </svg>
  );
}

function useStableHighlight(
  keys: readonly string[],
  index: number,
  setIndex: (index: number) => void,
  query: string,
): void {
  const signature = keys.join('\n');
  const previous = useRef<{ key: string | undefined; index: number; query: string; signature: string }>({
    key: undefined,
    index,
    query,
    signature,
  });
  const stableKeys = useMemo(() => (signature === '' ? [] : signature.split('\n')), [signature]);
  useEffect(() => {
    const last = previous.current;
    const listChanged = last.signature !== signature && last.query === query;
    previous.current = { key: stableKeys[index], index, query, signature };
    if (!listChanged || last.index === 0 || last.key === undefined || stableKeys[index] === last.key) return;
    const moved = stableKeys.indexOf(last.key);
    if (moved < 0) return;
    previous.current = { key: last.key, index: moved, query, signature };
    setIndex(moved);
  }, [stableKeys, signature, index, query, setIndex]);
}
