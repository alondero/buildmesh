# 31. Palette tool discovery start screen

## Status

Accepted for the command palette's first-open state (2026-09-03). Builds on
[ADR-0030](0030-titlebar-navigation-on-demand-inspector.md): the palette
remains the primary navigation surface, and the lens contract from
[ADR-0029](0029-probe-context-lenses.md) still governs data ownership — it
just stays out of the navigation language.

Tabs-and-recent amendment (2026-12-12): category tabs and a Recent section
were added around the discovery list; see *Refinement history*.

Scope-note amendment (2026-09-22): the per-group scope notes decided below
were removed from both tool surfaces — group headings are now the bare group
names. See *Refinement history* under Consequences; the Decision text is kept
as originally accepted.

## Context

Removing the Probe rail left first open showing "No matching results" until
the user typed, so destinations were undiscoverable. Earlier feedback also
called out that the scope of each tool and the grouping were hard to figure
out. Four open-state prototypes were compared (`prototype/palette-discovery`,
variants A–D); task-grouped tools above the search bar (A) was picked, with
the scope pills of (B) folded in as per-group scope notes.

## Decision

- **An empty query shows grouped destination shortcuts in the results
  area below the search input** instead of the empty state. The input
  stays anchored on top at all times: typing swaps the grid for filtered
  results in place, with zero layout shift. A genuinely non-matching
  query still shows "No matching results".
- **Groups are Code, GitHub, Automate, Remember, App-wide.** GitHub Issues
  and Pull Requests share one group. Every group carries a scope note
  ("Selected project …", "App-wide — ignores project selection"); the Code
  group additionally names its exception (Agent Changes follows the focused
  agent).
- **One name per destination**, following the `Open <Header>` palette
  pattern: tiles show the inspector header title, search rows the `Open …`
  command, both resolved from the same `PROBE_DESTINATION_COMMANDS` +
  `PROBE_TAB_DEFINITIONS` sources.
- **Grouping lives in a presentation-layer module**
  (`src/components/CommandOmnibar/toolDiscovery.ts`), not the search
  indexers: static group literals plus one type-level exhaustiveness
  assertion, with tiles pre-resolved once at load so the render pass
  allocates nothing. Adding a destination fails the build until it is
  placed in a group.
- **Tiles open their destination directly** (`openProbeTab(tab)` + close):
  the tab id is already known, so there is no round-trip through the
  search index and command-id dispatchers.
- **Keyboard parity without focus theft.** Tiles are real buttons
  (Tab-reachable, natively activatable, `focus-visible` ring), while
  ArrowUp/Down move a virtual highlight across the grid with DOM focus
  anchored in the input — typing is never interrupted, Tab order is
  untouched, and Enter activates the highlighted tile. Groups are
  `role="group"` regions with accessible names; the input tracks the grid
  as its popup (`aria-expanded`/`aria-controls`/`aria-activedescendant`).

## Consequences

- Adding a destination now means three placements that all fail loudly:
  `PROBE_TAB_ORDER`, `PROBE_DESTINATION_COMMANDS`, and a tab tuple in
  `src/components/CommandOmnibar/toolDiscovery.ts` (the
  `_AssertDiscoveryExhaustive` check fails the build until it is placed).
- Pre-existing header/row label drift (`Worktree Manager` vs `Open
  Worktrees`, `Pull Requests` vs `Open GitHub Pull Requests`) is unchanged
  by this decision and tracked separately. **Resolved 2026-11-08:** #1460
  renamed the worktree destination to `Repository` and #1548 renamed the
  pull-request destination to `GitHub Pull Requests`, so both destinations now
  satisfy the `Open <Header>` pattern. `tests/unit/probe-destination-names.test.ts`
  pins the pattern for each destination the registry lists.
- Group headings are navigation aids, not task destinations: they are not
  part of the one-name rule and must not leak lens jargon (Host/Mesh/Agent)
  into user copy.
- **Refinement history:** The original decision (2026-09-03) gave every group
  a scope note, with the Code group naming its exception. **Removed
  2026-09-22:** a note restating the default scope on four of five headings
  read as clutter rather than guidance, the App-wide note duplicated its own
  group name, and the one real exception — Agent Changes follows the focused
  agent — lives in that tile's description ("Review what the focused agent
  changed"). The grouping, tile copy, and keyboard contract above are
  unchanged; the scope sentence is now a title-only heading. The shared
  surface note in [ADR-0032](0032-probe-working-set-tabs.md) was amended with
  it.
- **Category tabs and Recent (2026-12-12):** a tab strip (All, Commands,
  Nodes, Spawn, GitHub) sits between the input and the results. Tabs are a
  view of the query's leading prefix — `PREFIX_FILTERS` stays the single
  source of each scope — so typing `@` and choosing Nodes are the same
  gesture, and choosing a tab rewrites the prefix while keeping the search
  text. Tab buttons never take focus (pointer targets with `tabIndex=-1`);
  the keyboard path is Ctrl+Tab / Ctrl+Shift+Tab from the input, because
  plain Tab keeps its Companion, prompt-mode and completion meanings. The
  prefix keycaps moved from the footer onto the tabs; the footer now lists
  key hints. Executed items are stored by id with a timestamp
  (`recentItems.ts`, localStorage, capped) and resolved against the live
  index on open, so stale entities drop out. The empty All screen leads with
  a Recent section that shares the discovery list's single-column virtual
  highlight (Recent rows first), and a bare-prefix tab lists its recent items
  first. Recents are read once per open, and a launch recipe only resolves
  after the spawn catalogue loads (never, if that load fails), so rows can
  appear above the highlight after mount. A highlight the user moved off the
  first row follows its item by id; an untouched first-row highlight stays
  on the best match. Discovery grouping and the tool rows are unchanged.
