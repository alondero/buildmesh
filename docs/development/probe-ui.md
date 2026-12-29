# Probe panel, view modes, and context lenses

Status: current

## Canvas Layout (View Modes)

The desktop shell reserves at least 300px for the workspace. Sidebar and Probe
widths are preferred sizes: flex layout can reduce them to their 192px and 240px
minimums when the window is narrow. Panel drags start from the rendered width.
Terminal grids retain 300px-wide panes and scroll inside their workspace when
the grid cannot fit; selecting a node brings its card into view without changing
the grid's row topology or saved proportions.

The canvas exposes five **View Modes** (wayfinder #982; state model #983; rendering #986): Single, Mesh Channel, and the Mesh Grid, Pinned and All Nodes grids. Search narrows the selected grid's scope. The active mode is a desktop UI string-literal union. `deriveScope` in `src/lib/viewModes.ts` is the pure definition of the effective scope: the View Mode, the anchoring Mesh or none, whether the scope is Mesh-scoped, the visible and pre-filter node counts, and the Mesh the focused node contributes. `resolveSingleNode` is the Single-mode fallback (the active node, then the first node of the grid Single was entered from, then any node only when no filters are active).

React surfaces read that answer through `useScope` (`src/hooks/useScope.ts`). The hook is the only place that joins View Mode, the selected Mesh, and the active Agent Node for the scope question, and it delegates to those two functions instead of restating them. Keyboard traversal calls `readScope`, the same assembly against the current store snapshot. Mesh names are opt-in (`useScope({ meshNames: true })`) so a rename re-renders the title-bar scope indicator and not the terminal grid. Two rules that are not the grid scope live in the same module: `diffLensDiverged` closes a diff when the focused node or the selected Mesh leaves the lens the diff was opened on, and `selectedActivityMember` chooses which member a Node Activity card shows. Card selections stay a per-card subscription, so a utility toggle does not re-render every scope consumer. The grid render, the canvas empty state's counts, keyboard traversal (#987), the title-bar scope indicator, and unit tests therefore cannot disagree about the scope (#2071).

- **single** — Solo the active node; subsumes the old maximize toggle. Escape returns to the grid mode `single` was entered from.
- **mesh** — Scope to the sidebar-selected Mesh, and nothing else. There is no fallback chain: with no Mesh selected, Mesh Grid is an explicit empty state rather than a guessed Mesh, because silently showing the focused node's Mesh (or the first loaded Mesh) shows a scope the user never chose. Entering Mesh Grid with no Mesh selected opens the Mesh picker. Mesh selection is sticky — re-clicking the highlighted Mesh is a no-op while the canvas is already that Mesh's grid, and returns the canvas to that Mesh's grid from Pinned/Single (#2072).
- **pinned** — Cross-mesh filter over `is_pinned`; deliberately never touches `selectedMeshId`.
- **chat** — Show the selected Mesh's conversation in the canvas. The sidebar
  and title bar picker switch the Mesh in place. With no selection, opening
  Mesh Channel asks for one. Selecting a node in the sidebar opens its grid,
  clicking a node author in the conversation solos that node in Single view,
  and a saved Chat view restores with its Mesh on relaunch. The room is a
  log of typed events in `meshRoomStore` (status, question, pull request,
  transcript, Circuit Run), each with a plain-text line so Companion's room
  context and older saved history keep working. A Companion action is one
  more typed entry: the backend records `action/<task>/<step>` with a
  `RoomAction` and replaces that same message as the action is proposed, run
  and settled, and `ChatActionCard` offers Confirm and Cancel only while the
  live Companion task with that id is waiting. The backend recorder
  (`services/mesh_room_activity.rs`) writes it whether or not the
  conversation is on screen. The renderer reads no transcripts, GitHub or
  Circuits for it (`tests/unit/mesh-chat-landing.test.tsx`) and only adds a
  status line for a change no lifecycle event observed; `buildDigest` in
  `src/lib/meshChatDigest.ts` is the one definition of "what happened since",
  shared by the recap card and the header's merged-today count. Both get the
  rows the feed gets: `MeshChat` first drops the pull request rows without a
  `nodeId`, unless `pullRequestScope` in `meshRoomStore` (per Mesh, in
  `localStorage`) is `repository`. The recorder takes merges from the
  repository's list of changed issues and pull requests, from the closed pull
  request feed, or from a lookup by number. It tells a merge by `merged_at`,
  because a merge and a close can carry the same state;
  [module-map.md](module-map.md) says which node a merge is credited to. The
  unread marker is per Mesh and per device, and never moves backwards. It
  advances only while the conversation is at the bottom of a visible window,
  and the sidebar badge loads a Mesh's saved room itself, so it does not
  depend on chat being opened.
  Local images and file previews in messages come from
  `commands/chat_files.rs`: `read_chat_image`, `read_chat_file_preview` and
  `open_chat_file_in_editor` take the Mesh, the authoring node (or none for
  user and Companion messages) and the path, resolve the checkout from the
  database, and confine the path to it after resolving `..` and links. Images
  reach the renderer as `blob:` URLs; files open only through the External
  editor preference. See [ADR 0075](../adr/0075-chat-files-stay-inside-the-authoring-checkout.md).
- **all** — Every loaded node, across every mesh. All Nodes carries a one-way invariant: `viewMode === 'all'` requires `selectedMeshId === null`. `setViewMode` enforces this transition directly so callers remain side-effect-free.
Search and the provider/status filters narrow the chosen Mesh, Pinned, or All Nodes scope. The title bar keeps that scope visible and offers search and reset. Grid sorting offers manual order, name, status, creation time, and last active. Last active orders by `status_changed_at` — the node's latest status transition — and uses `created_at` for rows that predate the column; ties keep manual position order. Single preserves the grid scope and filters it was entered from. Ctrl/Cmd+F returns from Single to that grid and focuses search; Ctrl/Cmd+Alt+G cycles Mesh, Pinned, and All Nodes.

On first launch after this change, saved Filtered mode becomes All Nodes and retains its active filters, preserving cross-Mesh results. Filters saved while another mode was active were dormant and are cleared during migration; sorting is retained. Subsequent searches persist across reloads. The Mesh selection and the active Agent Node are persisted WITH the View Mode as one versioned navigation snapshot (#2793), so a relaunch restores the scope the user left; Mesh Grid still asks for a Mesh when there is nothing to restore, and never widens the scope on its own.

The `ViewSelector` in the title bar names the current View Mode and scope at every width and holds both pickers (#2421, [ADR 0078](../adr/0078-attention-tiers-for-a-human-on-the-loop.md)). Its panel doubles as the Mesh picker, so choosing a Mesh moves the canvas and the Mesh-owned Probe destinations together (#2074, #2077). In grid modes, the node count reflects the current filters, and the Filters control shows the total, such as "3/12". Deleting the Mesh the canvas was showing announces the move (#2076).

`src/lib/navigation.ts` owns desktop navigation across the mesh, agent activity,
View Mode and Probe stores. `focusNode` can keep the current grid, follow the
node into its mesh, or solo it; following a node from Single preserves the
selected grid and its return mode. `enterMesh` opens the chosen Mesh's chat
when Chat is active and otherwise opens its grid. It can also focus a node
and open a Probe destination. `revealRun` selects
the owning mesh before requesting the run in Circuits. Store setters retain
local invariants, including All Nodes clearing mesh selection; mesh selection
no longer drives View Mode through a cross-store subscription. Lifecycle
operations load navigation lazily rather than making the mesh store import
the UI store during initialization. Mobile navigation is separate.

Opening is mirrored in the sidebar: a Mesh row expands when its Mesh becomes
the selected one, and when one of its agents becomes the active Agent Node, so
the agent a user just opened is visible in the list they opened it from. Both
signals are read on their rising edge — a newly opened agent, or a Mesh that
just became selected — by the row itself (`MeshItem`), which owns the
`activeNodeId`-keyed bit instead of taking a prop from `Sidebar`, the same seam
`NodeItem` uses for its own active bit (#1748). A collapse the user made by
hand therefore survives later re-renders and only a newly opened Mesh or agent
expands the row again.

### UI store rules

`src/stores/uiStore.ts` holds the canvas and overlay state. Its rules:

- **Persisted grid controls validate per field.** A drifted or hand-edited
  `buildmesh.grid-controls` payload keeps whichever controls still parse.
  `STATUS_VOCABULARY: Record<SessionStatus, unknown> = STATUS_CONFIG` makes
  `tsc` fail when a status has no display entry, so a persisted status filter
  can always be validated. A storage failure never blocks the state change.
- **Search persistence is debounced.** `setGridSearchQuery` updates state
  immediately and writes storage after 300 ms of quiet; the other grid setters
  are discrete clicks and write synchronously. Each of the five control setters is a no-op for an
  unchanged value.
- **Request counters for imperative gestures.** `focusGridSearchRequest` and
  `openScopePickerRequest` are counters a producer bumps and a consumer's
  layout effect watches. They have no idempotency guard: a second press must
  bump again or the consumer would never react to it.
- **Modal open state lives in the store.** The cheatsheet, App Settings, Remote
  Access, New mesh, clone progress and canvas spawn menu are opened through
  `uiStore` actions rather than window `CustomEvent`s, so the title bar, the
  `?` key and the Omnibar share one source of truth.
- **`canvasSpawnMenuMeshId === null` means closed and nothing else.** The
  caller resolves the target Mesh before opening; a null that fell back to a
  Mesh once made the modal impossible to close.
- **The diff overlay is independent of the Probe tab.** Switching tabs keeps
  `activeDiffFile`; the overlay closes through `closeDiff` or when the lens
  diverges (`diffLensDiverged`). `openDiff` also opens the Probe, because the
  overlay and the file list are used together.
- **Diff row content owns horizontal containment.** Unified and split line
  content uses `flex-1 min-w-0 overflow-x-auto`, so a long unbroken line
  scrolls inside its row rather than widening the centre overlay at the 900px
  minimum window width.
- **The Probe working set is never empty.** It starts with the initial tab,
  and every `toggleProbe` open records a visit, so the tool rail renders and
  the body's `aria-labelledby` always resolves ([ADR 0032](../adr/0032-probe-working-set-tabs.md)).
- **`focusCircuitRun` records the run before opening the tab,** so the
  Circuits tab sees it on its first render whether or not it was mounted.
- **Renderer health counters stay outside the stores.** View switches, node
  status transitions and toasts call `bumpRendererActivity`; a counter in store
  state would notify every subscriber for a value none of them reads.

## Navigation continuity across a relaunch (issue #2793)

The View Mode was persisted without its subject: the mode came back and the
Mesh it scoped to and the Agent Node it focused did not. A returning user
landed on "Mesh Grid / no mesh selected" — an empty canvas beside agents that
were still in the sidebar. The saved position is now ONE versioned record, and
the rules around it live here.

`src/lib/navigationSnapshot.ts` owns the stored record
(`buildmesh.navigation-snapshot`, version 1): the View Mode, the grid mode
Single was entered from, the selected Mesh id and the active Agent Node id,
plus the two names. The names are labels for the recovery notice only — a
deleted Mesh is no longer in the loaded list, so without the saved name the
notice could only say "Mesh #12". Nothing resolves a Mesh or a node by name. A
record that does not parse, or that another version wrote, is ignored: the app
starts from its own defaults and rewrites the record.

`src/lib/navigationContinuity.ts` owns everything around it.
`planNavigationRestore` is pure — it resolves the record against the
authoritative Mesh and Agent Node snapshots and returns the position to
restore plus what was lost. `restoreNavigation` applies that plan through the
EXISTING navigation intents (`enterMesh` / `focusNode` / `setViewMode`), so a
restored scope cannot disagree with a scope the user reached by clicking.

The rules the plan keeps:

- **Restore only against authoritative snapshots.** The restore runs after the
  boot loaders have loaded the Mesh and Agent Node snapshots, so a saved id is
  resolved against what the backend has, never against a half-loaded list.
- **Live navigation wins.** The restore compares the live position with the
  position the boot started from. A user who navigated while the boot was
  still loading has made a newer decision than the saved record, and the
  restore steps aside.
- **Never guess a subject.** A deleted Mesh is dropped, never replaced with
  another repository; a deleted or archived Agent Node is dropped, never
  replaced with the first node that happens to be there.
- **Land somewhere useful.** Mesh Grid and Mesh Channel land in All Nodes if
  their saved Mesh is gone. Single whose node is gone lands in the grid Single was entered
  from. The loss is announced through the scope notice, which names what is
  gone and points at the scope label in the title bar as the way to choose
  again.
- **The All Nodes invariant still holds.** A restored All Nodes carries no Mesh
  selection.

The restore moves the canvas and nothing else: it never launches, resumes or
duplicates a process. The grid-mode invariant (ticket #986) still owns the
focus in a grid mode, so the restore only restores a node the restored scope
would show anyway.

`installNavigationSnapshotPersistence` records the live position as the user
moves. The writer stays CLOSED until the boot restore has run: a boot that has
not restored yet holds an empty position, and recording it would overwrite the
saved subjects with the boot's own defaults before they were ever restored.

## Probe adapters and scoped reads

For contributors changing a destination: add its icon, ownership metadata and
`probeTabAdapter` entry to `PROBE_TAB_DEFINITIONS` in
`src/lib/probeContext.ts`. The entry names the component and its read in one
dynamic import. Palette command copy and tool-discovery membership also live
in that entry. Destination IDs and order derive from the record; the panel
renders its component, and test preloading traverses its `preload` functions.
The adapter contains no rendering branches, and tab chunks remain lazy.

`src/lib/preload.ts` owns lazy chunks for both clients. Use `lazyComponent`, not
`React.lazy`: a plain promise resolves a tick after React has shown the Suspense
fallback, and React then keeps that fallback for 300 ms even when the chunk is
already loaded. `lazyComponent` hands a loaded module over synchronously. The
desktop shell loads `IDLE_SURFACE_LOADERS` once it is idle, and an open Probe
loads the other tabs. Neither runs before the first screen is up.

`src/lib/probeResource.ts` owns non-path read state. `useProbeResource` takes a
loader, load context and explicit subject key (including server-side filters).
A refresh token invalidates the same subject without discarding its data.
A subject change creates a new resource and disposes the outgoing one. The new
resource is empty unless the reader passes `remember`: then it starts from the
last successful read of that subject, marked `stale` until a read confirms it,
so reopening a tab shows rows while it refreshes. A failed refresh keeps the
rows, marks them stale, and shows a `ProbeRefreshError` banner. Stale rows are for
reading: merge controls stay disabled until a read confirms the row. Memory is
per loader, capped at eight subjects, lost on restart and never used with
`discardOnError`.
Within a subject, only the newest live request can commit data, error or
completion. Reload retains that subject's last successful data; rejection keeps
it with an error. Reads whose old data would assert current eligibility use
`discardOnError`, which keeps that data absent through pending retries.
Disposal aborts the signal and drops late success/rejection,
even when IPC cannot cancel the backend operation. Returning to a subject starts
a fresh owner. `mutate` aborts older reads before applying an acknowledged write,
and reads again when the rows it changed were stale.
Manual busy feedback survives competing background reads until the latest read
settles. Optional polling waits until each read settles before arming its timer.
PR mergeability keeps its bounded retry budget and row disclosure rules in the tab.

Existing shared owners remain authoritative: Project Files and Agent Changes
route their registry reads through path-invalidated caches, settings and notes
use the Mesh editing session,
and Notifications reconciles through the notification store. Their registry
loaders delegate to those owners rather than introducing a second mutation
policy. The resource governs local read publication, not store-owned drafts or
cross-surface reconciliation. `tests/unit/probe-resource.test.tsx` exercises the
adapter contract for every destination in both completion orders, plus mutation,
error, refresh and disposal behavior.

### Answering a click before the backend does

A write whose result the tab can predict shows it at once and undoes it if the
backend refuses: queue order, circuit enablement, run capacity, issue tags,
mesh name, colour and layout. Roll back only the field the write changed, and
only while it still shows that write, so a late refusal never undoes newer
work. Release the control on the acknowledgement and refresh behind it. A
failed refresh after a successful write says the write was saved. Writes that
the server decides (merge, cancel, pause, resume, delete) are never predicted.
A merged pull request leaves the list on its acknowledgement and stays out if
the next read still lists it, for as long as the tab stays open.

When writes to the same thing overlap, only the last one to finish settles the
screen: it shows the last stored value, re-reads and releases the control. An
earlier one reports its error but neither rolls back nor reads, because either
would cover the newer edit. The settings panes share `createWriteOrder` for
this, and show stored pairings without waiting for the host verification
checks. The Circuits tab counts writes per mesh, and `meshStore` tracks each
field.

### Timing an interaction

`scripts/interaction-timings.mjs` measures the wait between a click and the
screen answering it, on desktop and phone, against a mock backend that is slow
(600 ms a local call, 1.5 s a GitHub call), large or failing. Build a bundle for
each commit to compare, then run the script on each:

```bash
npx vite build --outDir /tmp/after/desktop --emptyOutDir
npx vite build --mode mobile --outDir /tmp/after/mobile --emptyOutDir
node scripts/interaction-timings.mjs /tmp/after --runs 3 --only Phone
```

`--only` filters by name, `--out` writes JSON and `--video` records each run. A
row with a failed sample prints `null`. The backend is a mock, so the numbers
show what the interface does with a given delay, not how long a real desktop or
GitHub takes.

## Probe Context Lenses (issue #1456)
Probe destinations have explicit ownership in `src/lib/probeContext.ts`; the
complete `PROBE_TAB_DEFINITIONS` record is the source of truth for ownership
lens,
baseline, selection-following, and statefulness. The three lenses are
`Host` (machine-wide provider/account/runtime state), `Mesh` (one repository,
its configuration, GitHub feeds, worktrees, automation, and notes), and
`Agent` (one Agent Node's changes and actions). Agent History is a Host finder
with an explicit repository filter and a separate discovered-session source. Notifications is a fixed Host destination across meshes, reached from the bell
immediately left of Zoom or the tool palette. Usage is
Host-lens and must never display or infer a Mesh name. Machine Load is Host-lens
but names Meshes, because it attributes machine CPU and memory to them; it
polls only while open and visible (see [Machine Load](machine-load.md)). Project Files is
Mesh-owned but may show a focused Agent Node's working tree; Agent Changes and
Agent Run Record are Agent-lens and use the node-base baseline (Agent Run
Record's transcript layer degrades like Node Digest; see
[Agent Run Record](node-run-record.md)). The `useProbeContext` hook is the
read seam for the shell and destination tabs: use its subject, resolved IDs,
paths, and `hasRequiredContext` instead of reconstructing ownership from
`selectedMeshId` or `activeNodeId`. The Probe header follows the two-row
[design contract](../../DESIGN.md#affordances-and-progressive-disclosure);
the current subject stays visible in full as a plain label that wraps at narrow
widths and offers no control
([ADR-0084](../adr/0084-probe-scope-is-a-label.md)). The context mode has exactly two values,
`fixed` and `following`: no
destination can hold a subject that disagrees with the sidebar selection, and a
subject that disappears renders the explicit unavailable-context state instead
of resolving a neighbour. See
[`docs/adr/0029-probe-context-lenses.md`](../adr/0029-probe-context-lenses.md)
for the destination mapping and mixed-ownership decisions, and
[`docs/adr/0041-disclosure-over-capture.md`](../adr/0041-disclosure-over-capture.md) for why ADR-0029's pinning mandate was reversed in favour of disclosure (issue #2073). Issue #1375 moved
Probe navigation title-bar-first — a command palette plus an on-demand
inspector with no per-destination rail. Issue #2959 restored one labelled
Inspect toggle in the title bar so the closed panel is discoverable, without
restoring that rail; the lens contract continues to apply. See
[`docs/adr/0030-titlebar-navigation-on-demand-inspector.md`](../adr/0030-titlebar-navigation-on-demand-inspector.md)
and [`docs/adr/0066-single-inspector-toggle.md`](../adr/0066-single-inspector-toggle.md).
ADR-0032 added a working-set tab strip *inside* the open inspector
(`ProbeToolRail`, filled with the most recent destinations that fit its
width, ⊞ opens its grouped tool picker) for fast alternation; it renders
only while the panel is open and adds no reopen affordance, so the closed-render discipline stands. The strip's tabs are
icons at every width, named by tooltip and accessible name, and the strip
carries the panel's close button; the row under it names the destination and
its subject, which wraps below the name when both do not fit. Those two rows are
the whole header.

Omnibar discovery and the inspector's All tools picker list every
destination; the title bar's More disclosure lists only the utilities folded
out of the bar (Usage, terminal text size, Settings, Mobile) and is absent
while they are in it. All three share `DestinationRow`: a single-line name and icon, a
selection fill and caret edge, and a minimum 24px hit target. Supporting tool
descriptions are optional tooltip and accessible-description text, sourced
from the existing destination metadata. More keeps native button focus;
omnibar Up/Down traverse a single column with wrap-around while focus stays
in the search input. Left/Right keep input caret behavior. The All tools
picker is also a single column at every panel width, and Up/Down/Home/End move
focus through it. It opens under its button and grows to the panel's height, so
it scrolls only when the panel is too short for the list.

Related Files/Changes and Issues/Pull Requests share a strip slot, with
unchanged command IDs. The working-set reducer
owns group identity and replaces a group's remembered subview in place;
recency decides only which entries fit the strip. The Files subview is persisted independently
of the session-only working set. Agent History reads all database nodes,
including archived rows; reopen restores Suspended without spawning and adopts
the returned row into the live store. See [ADR 0039](../adr/0039-desktop-audit-navigation-and-readiness.md).

### Browser navigation matrix

`tests/e2e/navigation-matrix-verify-smoke.spec.ts` is the top-level mock-IPC
matrix for desktop navigation (issue #1540). It reads `PROBE_TAB_ORDER` and
`SETTINGS_TABS` at runtime, so registering a Probe destination or Settings pane
adds it to the matrix instead of leaving a parallel hard-coded list to drift.
The matrix opens each destination through real browser interactions, waits for
settled rendering, and fails on page errors, error-boundary fallback text,
React key/hook warnings, unexpected console errors, or visible mock-fixture
failure text. Settings panes, Probe destinations, mesh creation, the canvas
spawn menu, Circuits, Remote Access, the empty-mesh path and the corrupted
preferences recovery state are the covered surfaces. Its Settings checks also
pin the dialog's fixed shell: outer bounds stay the same across the registered
tabs at 1440x900 and 900x600, and scrolling the General pane leaves the title
row, tab rail, and scroller bounds in place.

The shared mock responses live in `scripts/ui-mock/default-fixtures.ts` and use
generated wire types with `satisfies`; a missing required field fails the
frontend typecheck before the browser run. Surface-specific overrides in the
spec use the same generated types. Empty destinations are valid outcomes, so
the matrix asserts that the destination rendered DOM rather than requiring
text; Notes is the canonical example because its empty textarea is the correct
state. Run it directly with:

```sh
npx playwright test tests/e2e/navigation-matrix-verify-smoke.spec.ts --project=verify-smoke
```

Mutually exclusive choice inside a destination — view navigation or data
filtering — renders through the Probe Choice Strip
(`src/components/Probe/ProbeChoiceStrip.tsx`, [ADR 0064](../adr/0064-probe-choice-strip-two-form-grammar.md)):
Probe View Tabs for navigation (Project Settings sections, Circuit views,
the grouped destinations above) and Probe Filter Segments for in-view data
choices (Pull Requests open/closed, the Agent History mode pair below).
Destinations declare items as data; the module owns semantics, keyboard
behavior, painting and narrow-width adaptation, so these controls cannot
drift apart again.

Agent History's two modes — the Lifecycle list and the discovered-sessions list —
share one destination but not one toolbar. The Lifecycle mode owns the header's
Refresh; the discovered list is `ArchivedNodesTab`, which brings its own
`ProbeToolbar` and Refresh, so the header renders its Refresh only in Lifecycle
mode. The mode pair is a labelled segmented group whose active member owns a
background and text colour, so the current mode is visible rather than
inferred, and the repository filter renders only when it has an option to
offer. Card timestamps
use `formatListTimestamp` (`src/lib/time.ts`) rather than the stored RFC 3339
value, which carries Rust nanosecond precision. Lifecycle rows are ordered by
`status_changed_at` with `created_at` as the fallback, and **Created** offers
spawn order. Both timestamps are read through `parseSqliteTimestamp`, so a
legacy zone-less value compares as UTC, an unreadable one falls back rather
than sorting first, and ties break by creation instant then id. The order is
derived from the loaded history rows, not live status, so terminal output does
not move a row between pointer or keyboard actions; Refresh re-sorts.

Routing defaults use `list_routing_options`, a preferences/cached-installation
catalog that does no subprocess or WSL probing. Unverified OpenAI routes stay
disabled pending the live provider menu. Settings owns separate preference,
routing and probe request sequences; account, route and Launch Configuration
mutations refresh both routing sources. Anthropic routes share the live menu's
pure launchability predicate, and configuration-specific errors retain their
remediation. The cheap catalog reads the default WSL distribution only if
startup has already observed it; it never initializes discovery itself.
Failed preferences disable writes, and retries/unmount invalidate stale reads.

### Prompts library and fresh launches

Prompts is a Mesh-following destination with mixed ownership: saved prompts
belong to the profile, while spawning uses the selected Mesh's normal defaults.
The registry's `allowsMissingContext` permits browsing and authoring without a
Mesh. The inline launch selector can target a different Mesh without changing
sidebar selection or canvas View Mode; it is launch-only state, not a Probe
Context Pin. A changed sidebar selection or focused Agent resets that launch
choice, including a different Agent within the same Mesh. Without an
inspection Mesh, the target defaults to the sole Mesh, then the last-used
prompt launch Mesh if it still exists (persisted locally). An unresolved quick
launch asks for a Mesh in an anchored menu; customisation has its own target
selector and can also pick a Mesh from Spawn. Picker choices are discarded if
launching becomes unavailable or the target context changes. Picking a Mesh
keeps focus in the launch group while its button is disabled, then returns it
to the button unless the user moved elsewhere. Escape restores trigger focus;
Tab closes the picker without moving focus to the trigger. Base refs in the
launch strip wrap at narrow widths so their complete branch identity stays
visible. Customisation keeps its chosen Mesh and draft if provider resolution
or node creation fails; retry starts a new attempt in that Mesh. Failed
launches that already created a node keep that node's Mesh
and configuration fixed for retry. The shared library resource keeps
one Host-wide read identity across Mesh selection changes. Focused agent paths
and conversations are never inputs to a prompt launch.

`PromptLibrary` reuses `ProbeRow` for disclosure and full-width text, with one
body scroller and a pinned search/create toolbar. Each row and the customise
dialog launch through `SpawnButtonCluster`. In spawn mode the main half shows
the selected Mesh's default mark, or `+` before that default resolves, and the
chevron opens the shared Spawn Menu. A word passed as `primaryLabel` leaves
that face unchanged; the cluster test "shows the default launch mark in spawn
mode even when the caller passes a word" pins it. Resume mode shows a verb
instead. Authoring and launch-only
customisation use separate dirty-aware modal dialogs. Launch requests capture
the displayed Mesh before resolving a default agent. They create and spawn
through the Agent Node store without changing selection; success offers an
explicit View agent action. A failed launch retains its created node and draft
in the retry dialog, so retry does not allocate another node. Spawn shortcuts
open this destination instead of mounting a library inside the Spawn Menu.
The Mesh row context menu also opens Prompts for that Mesh.

Mesh and Agent Probe headers use the resolved Mesh's colour for an 8% tint
and a 3px indicator stretching along the subject row, matching the sidebar's
mesh-colour identity; text retains the standard theme tokens.
Host and unresolved Mesh headers stay neutral. Empty Mesh-lens destinations
list every Mesh as a button carrying its colour; choosing one enters that Mesh,
following the same navigation contract as the sidebar.

## Notifications

The Notifications Probe puts actionable problems before recent toast activity.
`toastStore.addToast` captures history in the same transition as the visible
toast, before the three-toast cap — unless the caller asks for a silent record
(one summary toast instead of one per problem). Dismissal and expiry affect the
toast stack only. History and read state persist locally; the newest 100
ordinary or resolved records are retained alongside every unresolved actionable
problem of any kind. Mark all read and Clear read preserve unresolved problems.
The bell prioritizes an amber count of unresolved problems — blocked worktree
cleanups and incomplete mesh syncs alike — otherwise an unread count. Storage
failures retain the in-memory view.

Worktree failure events record an actionable notification without opening the
recovery dialog. Resolve refreshes the live queue and opens the existing cleanup
dialog with the selected worktree first. Definitive Retry/Keep replies update
the notification with their distinct outcomes; failed retries and failed restores
retain the problem. Startup, 30-second polling, opening the destination and
manual Refresh reconcile against the durable queue, restoring failures after
restart and following automatic recovery. Reads are owned by the latest request
and fenced by a worktree revision so an older snapshot cannot hide a newer
failure or resurrect a manual resolution. A read failure preserves last known
problems and shows a retryable alert outside the scroller. Queue absence means
only that cleanup is no longer pending, without claiming how it ended.

Needs attention holds two kinds of unresolved problem, each with its own card
and its own recovery, because the two problems are unrelated and are ended in
different ways. A **blocked worktree cleanup** is the queue-backed kind: only the
reconciliation may close it, so that inference is confined to
`worktree-cleanup` actions and never touches another kind. A **mesh sync that did
not complete** is the transient kind: `lib/meshSyncFeedback` classifies
`GitSyncResult.status` into a toast severity, and `Partial`, `Unverified` and
`Failed` — the three statuses that leave the mesh's position unresolved or
unknown — raise an item whose Retry button re-runs the sync through the same
path the sidebar uses, and whose Spawn agent button starts the Mesh's default
provider at the repository root with the failure detail as its initial prompt,
asking it to resolve conflicts and merge or rebase upstream cleanly.
`lib/meshSyncRecovery` owns that spawn; it refuses a Mesh that is gone, a
default provider that is missing from the spawn menu or cannot take an initial
prompt, and a provider-list read failure, and spawning does not resolve the
card — only a later verified sync does. The Repository health card uses the same
module through `useMeshRecovery`, with a prompt built from `MeshHealth` that asks
for a return to the base branch. Its Spawn Menu omits agents that take no initial
prompt, and a pick replaces the default. `Skipped` (no remote) and `NoUpstream` (a branch that
tracks nothing) do neither: both are ordinary states that raise nothing, and
neither resolves an earlier failure, because neither verified anything. Only a
result that *verified* the mesh (`Synced`, `UpToDate`) closes its card, and its resolution deliberately does
not bump the worktree revision, because it is not newer evidence about the queue.
Both kinds deduplicate by action kind *and* path, since a mesh's root checkout
can itself be a blocked worktree path.

The sync card's outcome is read back by the sidebar rather than held in it. Each
sync publishes two independent signals per mesh path — whether the mesh was
verified, and whether the cached behind-count may be stale — and a mesh row
applies each to the piece it owns: verification clears the failure badge, a
possibly-stale count re-reads the branch status. The second signal is
deliberately "may have changed", not "did": the manual fetch runs without
`--atomic`, so it can update some remote-tracking refs before failing on
another, leaving a `failed` result's count possibly stale. It is also true for a
`failed` outcome that never launched a fetch at all (an unusable repository),
because one redundant read is cheaper than trusting a flag that cannot make
that promise. Only a mesh with no remote — where no
fetch was launched at all — skips the refresh, so that publication is reserved
for a provable no-op. The split is what a `Partial` run needs: it advances the
remote-tracking ref without fast-forwarding, so the count is stale while the
badge is correct. Both signals are applied by the same effect whether the sync
was started from the row, from this probe's Retry button, or from the omnibar's
bulk command — the bulk path publishes for the same outcomes the single-mesh
path does, so the two cannot drift apart.

What the card may *claim* is a third thing again, and the distinction is
recorded per notification as `evidence`. A `partial` run establishes that the
mesh is behind, so the card says so. Everything else establishes nothing either
way — a fetch that did not complete, a comparison that could not be made, an
IPC that rejected, a record written before the field existed — and the card
says the state is unknown rather than choosing a reading. Note what is *not* a
claim: `fetched: false` means the fetch did not complete, and it cannot say
whether `git fetch` reached upstream, died mid-fetch, or was never spawned — so
it settles nothing either way. Only `skipped` — no remote at all — proves
nothing was fetched, and that one raises no card to make the claim.

A command that syncs many meshes at once records its per-mesh problems silently
— they land in Needs attention and nowhere else — and shows one summary toast,
because N problem toasts would overflow the three-toast stack. That summary
names the two kinds of nothing-to-do too, and keeps them apart: `no remote` and
`nothing to compare` are different facts, and a mesh that has a remote must not
be told it has none.

A silent record and a visible one go through the same recording step, so they
deduplicate and are retained by the same rules. `worktreeRevision` fences
in-flight cleanup-queue reads, so only a worktree-cleanup action bumps it; a
mesh-sync failure is not evidence about worktrees and never does. A queue read
may resolve only cleanup notices, never a mesh-sync failure. Resolution setters
change only records that still need attention, so an earlier resolved record
keeps the resolution it was given.

The destination uses the standard Probe shell, tool rail and 240–720px resize
bounds. Its toolbar and footer stay pinned around one inner scroller; diagnostic
text and action rows wrap at the minimum width. The recovery modal is loaded
after explicit Resolve. Its holder diagnosis is kept per path and cleared on
every retry: a stale diagnosis would send the user to close the wrong process.

The Probe's resize handle is the shared `Separator` primitive
(`src/components/shared/Separator.tsx`), the same one the sidebar and the
agent grid's splitters use (issue #2424): it owns the ARIA surface (role,
orientation, name, current/min/max values), the tab stop, the accent focus
ring and the key map, and the call site owns the width, its bounds and its
persistence. The handle paints only a thin line; the width of its grab area is
in the [design contract](../../DESIGN.md#accessibility). The Probe's controlled
pane sits AFTER its handle (the handle is on the panel's left edge), so it
renders the primitive in `reverse` mode — ArrowLeft grows the panel, the
direction the handle travels when it is dragged left.

## Configuration vs maintenance destinations (issue #1460, ADR-0038)
Two Mesh-lens destinations are split by job and must never merge again:
`properties` (**Project Settings**) owns configuration, `worktrees`
(**Repository**) owns maintenance. Project Settings is the only home for
identity/directory, agent runtime defaults, build and run, and worktree strategy
(use-worktree, base ref, mode, warm pool, worktree directory) — the last group
moved there from Repository. Use-worktree is the group's gate, and a **new**
Mesh's value for it is decided at creation, not by this form: every
mesh-creation entrypoint in `commands/mesh` (`add_mesh`, `create_mesh`, and
`clone_mesh_repo`) asks `git::project::can_cut_worktrees` — the same resolution
`create_git_worktree` requires — and writes `meshes.use_worktree` accordingly,
so a Mesh over a folder with no repository cannot promise a worktree it cannot
cut. The detection is fs/git I/O and runs **before** the row is written,
because `db::create_mesh*` holds the writer connection; a worktree-disabled row
is created with `pre_spawn_pool_size = 0` (the v24 backfill's invariant). The
form is still where a user changes it, and only ever shows the stored value.
Repository keeps
health/recovery, branch and
worktree cleanup, and remote-tracking prune, and imports no `updateMesh*`
wrapper. Both render labelled `ProbeSection` groups, both state that they act
on the project root rather than a focused Agent Node's worktree, and Delete Mesh
lives in a `tone="danger"` section that states impact and recovery before the
shared `ConfirmDialog` repeats the scope. The `probe-<tab>` **ids are
deliberately unchanged** (ADR-0030 keeps them stable for callers and deep links)
even though the source files are named after the destinations; the palette
reaches both through the `Project` tool group and the title bar through one
`More` disclosure. Neither destination takes permanent navigation space.

The Issues and Pull Requests probes are both Mesh-owned GitHub feeds. Their
backend is split by resource under `services::github`: `issues` owns issue
listing, Blocked-by parsing, and trigger-label flags; `prs` owns pull-request
listing, merge strategy, and contributor data; `sync` owns the host token,
HTTP timeouts, and rate-limit classification (a rate-limit body stays an API
error, not a missing repository). `refresh_decision` and
`combine_live_and_cache` live in `sync` as the shared TTL, coalescing, and
live-over-cache rules both probes must use if a snapshot store is added;
live list methods fetch every time today. `services::github` re-exports the
command-facing types, so handlers keep calling `services::github::...`.
Issue-only parsing stays in `issues`; pull-request merge logic stays in
`prs`. Repository lookup in `services::github::repository` uses the shared
host-path opener, and the issue and pull-request wire shapes live in
`services::github::wire` (issue #2236) — the command module imports them
from there rather than declaring them.
Unreadable repositories propagate errors to both feeds; only readable repos
without a GitHub origin produce an empty list. WSL ownership trust is an exact
`safe.directory` entry in Windows Git configuration, independent of GitHub
authentication (see [troubleshooting](../troubleshooting.md#github-feeds-fail-for-a-wsl-mesh)).

### Creation-time settings in the New mesh dialog (issue #2988)

The dialog states what a Mesh is and where agents write **before** it asks for a
repository, and that explanation is the dialog's accessible description
(`MeshCreateExplainer`, wired through the shared `Modal`'s `describedBy` prop).
The referenced node is the always-visible summary only: a directly referenced
element contributes its hidden descendants too, so pointing `describedBy` at the
whole section would make a screen reader read the collapsed `Learn more` list.
It then offers the Project Settings whose consequences matter at the moment of
commitment, and writes them through the IPC Project Settings already calls
(`src/lib/meshCreateSettings.ts`); there is no creation-only settings path, so a
user who changes their mind edits the same setting in the same place later.

- **Isolated worktrees** is gated on `commands::mesh::can_cut_worktrees`
  (`canCutWorktrees` in `src/lib/tauri/mesh.ts`) — the predicate creation itself
  asks. `update_mesh_use_worktree` deliberately does not re-check it, so offering
  "on" for a folder the provisioner cannot cut from would promise isolation the
  provisioner then refuses when a node spawns. `false` is the conservative answer
  and covers a missing folder, a bare repository, and a folder outside any working
  tree. The command
  is read-only and runs on the blocking pool, because `resolve` canonicalises the
  path and reads git metadata; its sync core exists so a test can drive the
  predicate without a Tauri runtime.
- **Only differences from creation are written.** Creation already derives
  `use_worktree` from the folder, so a matching choice sends no writes
  (`writes nothing when every choice matches what creation decided`). A
  difference writes the flag *and* the warm-pool target, because creation writes
  `pre_spawn_pool_size` from the same decision and leaving the pool behind would
  break the invariant that a worktree-disabled mesh has an empty pool. Worktree
  mode is written only for `detached` (creation leaves the column unset, which
  reads as `branched`), and the base ref only for `head` — the clone flow
  resolves the repository's real default branch, and overwriting it with an
  `origin/main` literal would land the new mesh as a drifted root. Both writes
  also require isolated worktrees to be on: the Advanced options are hidden
  while they are off, so a choice made earlier must not be applied — it would
  write `.claude/settings.json` into a folder no Agent Node worktree will ever
  use. Picking a folder that cannot cut worktrees returns those two choices to
  their defaults as well.
- **The setup agent is a launch choice, not a setting.** `setupAgentOption` picks
  the chosen or app-wide default when it accepts a prompt, otherwise the first
  installed agent that does, because a new user's default can name a CLI they do
  not have. The box follows the folder (on for a repository or a clone) until the
  user touches it, and is disabled with the reason when no agent qualifies. A
  launch failure is a toast, because the mesh already exists. The empty canvas
  button falls back the same way when the default is not installed, but refuses a
  default that cannot take a prompt, such as Terminal. When a failed launch left a node behind,
  retry from that node or from Project Settings. `startMeshSetup` refuses a second
  start in a mesh while the first is still creating its node.
- **What other agents are missing** (`services/mesh_setup/ai_context.rs`) is
  reported only when the mesh folder is the repository root, because the links are
  committed at root paths. `.gitignore` is read from `HEAD`, so an uncommitted
  edit does not hide a change the pull request still needs. The link targets must
  match the ones `git/ai_context_runtime.rs` repairs on Windows.
- **Head writes into the folder.** `update_worktree_base_ref` stores the choice
  in `.claude/settings.json` under the mesh root, so the disclosure under
  **Starting point** says so rather than letting the explanation's "agents do
  not write in your checkout" stand unqualified.
- **A refused write does not abandon the rest.** The mesh already exists, so every
  setting is attempted and each failure is reported as a partial success
  (`attempts every setting even when one fails, and reports each failure`).
- The clone flow outlives the dialog, so `cloneActivityStore` carries the
  submitted settings, applies them and starts the setup agent
  (`src/lib/newMeshSetup.ts`); the dialog only enters the new mesh. A joined
  clone keeps the settings it started with. The setup agent takes focus only while
  the user is looking at the new mesh and has not opened another node, so a background clone never moves them.
- **A created mesh is always announced.** Dismissing the dialog while the
  settings are still being applied must not leave an unexplained mesh in the
  sidebar, so the completion path toasts the result.
- The colour picker stays, subordinated to one optional row after the decisions it
  does not affect. The dialog is bounded at 85vh with a single owned body
  scroller, so the primary action stays reachable on a short window.

`tests/unit/mesh-create-modal.test.tsx` routes IPC by command name rather than an
ordered `mockResolvedValueOnce` queue: a rejected command also makes the IPC
chokepoint call `log_frontend`, and the dialog's own background reads would
consume an ordered queue's answers.

## Configuration saves reject, they never resolve silently

Every Project Settings field saves through `meshSettingsStore`'s `save`, which routes
success and failure to the destination's `SaveIndicator`. That is only meaningful if the
store action underneath actually rejects: `meshStore.updateMeshName` used to catch the
`update_mesh_name` IPC failure, write `state.error`, and **resolve**, so the save channel
took its success branch and the tab rendered "Saved" for a write the backend refused —
while the sidebar, which only moves on success, kept the old name. The action now
rethrows after recording the error, so the caller shows the real rejection and the
draft the user typed survives for a retry. The pattern generalises: a store action
that swallows a failure makes every success indicator above it a lie.

Mesh colour saves use the same rejection contract. The colour dialog keeps its
chosen swatch and shows an inline error after failure; retry closes it only
after the backend acknowledges the write. Dismissal and colour edits are
disabled while the save is pending.

## A repository creation reports its own failure (issue #2794)

`meshStore.createMesh` returns the created Mesh or the backend's error text —
`{ mesh } | { error }` — the way `cloneMesh` does. It does not answer with
`null` and leave the caller to read the shared `state.error` slot: that slot
holds whatever the store last failed at, so an overlapping request can
overwrite it, and the New mesh dialog would then report another request's
failure as its own. The store still records the failure in `state.error` for
the surfaces that read the slot; the dialog reads the RETURNED value.

The dialog shows the backend's own message next to the operation it describes —
the classification adds a hint and a diagnostic block and leaves the message
as it is — and it adds the recovery the cause supports: **Retry** for a
failure that may pass on its own, **Choose another folder…** for a folder that
is missing or refused, and both when the cause does not match a known one
(`src/lib/meshCreateFailure.ts` owns that classification). The picked folder
and the chosen colour survive the failure, so a retry does not mean starting
the form again. The failure panel takes focus when it appears, because the
submit control that failed is disabled while the request runs and a disabled
control does not hold the focus — without that the focus would fall out of the
dialog onto the page behind it.

## Clone operations outlive the dialog (issue #2795)

The backend runs a clone to completion whatever the dialog does, so
`cloneActivityStore` owns clone operations, not the dialog. Each operation
keeps the target the user submitted — repository, destination and colour — and
a retry reuses that target, so editing the form cannot retarget a running clone
or its retry.

- **Join, never duplicate.** `startClone` joins a running operation with the
  same normalised repository *and* the same destination. Two spellings of one
  repository can name different folders, so the repository alone is not
  enough to join on.
- **Claims are counted.** The dialog and the progress surface can show the same
  operation; each claims it, and the outcome toast fires only when no surface
  is showing it. The record outlives the toast, so a failure stays recoverable.
- **Running operations stay visible.** The activity list shows running clones
  first, then settled ones newest first, lists every running clone, and never
  dismisses a running one.
- **Only success expires.** A succeeded entry dismisses itself after the toast
  lifetime (`TOAST_TTL_MS`), but not while a dialog holds a claim on it. A
  failed entry stays until the user dismisses it.

## Per-Mesh editing session (issue #2242)

`meshSettingsStore` is the single owner of the editable state the two Mesh-lens
configuration destinations render: Project Settings' form and worktree-strategy drafts,
the Scratch Pad's text, the save-status machine, and the load that fills them. The tab
files keep only what is local to the render (provider catalogue, the app-wide default
label, the sandbox-availability probe, the `gh auth` flag, the delete confirmation) and
render the session, so the destinations stay dumb and the state has one writer.

Three rules live in the store because each one is about the *session*, not a widget:

- **Load once per Mesh, applied only while it is the newest request.** One
  `get_mesh_properties` feeds the form, the worktree strategy, and the directory
  resolution; detection, preferences and the directory config ride along as
  individually best-effort reads so a failure degrades the "Effective:" display rather
  than blanking the form. Identity is a monotonic token rather than a Mesh-id
  comparison, so a retry or a path edit retires the previous read too. Drafts are
  cleared when a load *starts*, not when it resolves, so a slow load cannot leave
  the previous Mesh's values in the form under the new Mesh's header — the user would
  edit one project and save it to another. This is the same authority rule
  `useMeshStore` applies to `list_meshes` (below).
- **A save that settles after the user left drops its result.** Each save captures the
  session's Mesh when the IPC starts and compares it on settle. A "Saved" or a "Save
  failed" for the outgoing Mesh describes a project the user is no longer looking at.
  The Scratch Pad applies the same rule with its own revision counter, because a second
  keystroke also supersedes the first write's result. Its timer and pending write live
  at module scope, not in store state: no subscriber should re-render for a timer, and
  a pending write belongs to the Mesh it was typed for, so switching Meshes flushes it
  to that Mesh first.
- **One indicator per session, not per field.** `idle → saving → saved` auto-clears
  after a fixed window; `error` persists until the next save starts. Worktree-strategy
  failures use a section-local channel instead, because that message has to name the
  column that refused the write.

Because every async continuation writes to the store rather than into a component's
`useState`, a write that settles after a destination unmounts is harmless. That is what
the hand-rolled `mountedRef` and `activeMeshIdRef` in `ProjectSettingsTab` used to
guard, and what `ScratchpadTab`'s own `AbortSignal` ref guarded as a second copy: the
store is the owner of "which Mesh am I editing", so the mirrors are gone rather than
relocated.

## Mesh snapshot authority (issue #2326)

`useMeshStore` owns one authority policy for the Mesh collection, so a caller can ask
for a refresh without knowing which sidebar action, capacity editor or deletion is
running. A `list_meshes` response may replace `meshes`/`meshesById` only while it is
still the newest thing the store knows; three things can take that authority away
while a read is in flight, and each is observed inside the store rather than in the
caller:

- **Request identity.** Overlapping `fetchMeshes`/`refreshMeshes` callers each get
  their own read, and each response may commit only while it is newer than the
  response already accepted. Resolving them in either order therefore leaves the
  newer snapshot in place — the review's reproduction (older A resolved after newer
  B) used to leave the *older* one.
- **Mutation authority.** Every committed local write advances a collection
  revision: create/add/clone, the delete commit, rename, colour, layout, and the
  optimistic reorder. A read that observed an older revision is describing a
  database state the user has already moved past, so an acknowledged Mesh setting
  can no longer flicker back to the value it replaced. `deleteMesh` advances it
  after the backend commits and before its refetch, so no late snapshot can put the
  deleted row back.
- **Pending optimistic reorder.** A drag's order is deliberately ahead of the
  persisted order until `update_mesh_positions` acknowledges it, so no snapshot may
  replace it — not even one started after the drag.

An obsolete response is dropped rather than applied, and dropping never replaces a
stale-write bug with permanently stale state: a trailing authoritative read converges the
collection whenever a committed write no applied snapshot reflects yet, shared by every
response that same newer write made obsolete. A read dropped for any other reason needs no
such refresh — it lost to a *newer read* under an unchanged revision, so that newer
snapshot already saw everything it would have, and a third read would be IPC and loading
churn for nothing. A trailing read may re-arm exactly one further refresh if a second
write lands while it is in flight, and no more — convergence must not become a refresh
loop under a continuous stream of writes. It never runs during a reorder window (where it
would be dropped the same way): a successful reorder converges it and a failed one
refetches. `loading` follows the number of reads still outstanding, so a dropped response
cannot mark a newer read as finished, and a failure only reaches `error` when it is still
authoritative: an old rejection never replaces a newer success, and a newer snapshot that
applies later clears an older failure on its way in rather than leaving an error banner
over fresh data.

`refreshMeshes` rejects for callers that must confirm the refresh (boot readiness,
`CircuitRunCapacity`), and `fetchMeshes` records the failure without throwing. A read
that was *superseded* resolves rather than rejects — it has no failure of its own to
report and its snapshot was never applied — and `refreshMeshes` follows the trailing
read it started so it resolves on an applied snapshot. One reconciliation builds both
collection views from the same rows and keeps the previous object reference for a row
whose fields compare equal, so `meshes` and `meshesById` cannot disagree and per-id
selectors (`s.meshesById.get(id)`) skip a render when only other Meshes changed.
`agentNodeStore` owns the analogous agent-node policy, including coalesced refreshes
and its snapshot revision fence.

## GitHub list completeness

Every GitHub list read goes through one paginator,
`src-tauri/src/services/github/pagination.rs` (issue #1528). It follows the RFC 8288
`Link` header's `rel="next"` rather than a hand-rolled `?page=N`, and it backs both the
REST list endpoints and the `/search/issues` envelopes used by Autopilot and Circuit
ingest. Three rules are load-bearing:

- **A failed page fails the whole read.** Page 1 succeeding is not evidence the read is
  complete, so a 500 on page 2 returns `Err`; it never returns page 1 as a success.
- **Truncation is data, not silence.** Each walk returns a `Page<T>` carrying
  `GitHubPageCompleteness` (`returned`, `pages_fetched`, `complete`,
  `incomplete_reason`, `reported_total`), generated into
  `src/types/generated/`. `incomplete_reason` is `safety_cap` (the page budget ran out),
  `search_ceiling` (GitHub's search API caps at 1,000 matches), `upstream_incomplete`
  (GitHub set `incomplete_results`, or the `Link` chain ended before its own
  `total_count`), or `cancelled`.
- **Reconciliation ingest refuses a partial feed.** `require_complete_read` turns any
  incomplete read into `GitHubError::Incomplete`, because a silently shortened trigger
  set means a labelled issue or PR on page 2 never gets a run. Read-only consumers get
  the `Page` and show the gap instead.

The three read-only commands return a **wrapper, not a bare array** —
`GitHubIssueFeed`, `GitHubPullRequestFeed` and `PrFileFeed`, each `{ items, completeness }`
(generated into `src/types/generated/`). A `Vec` made "page 1" and "everything"
indistinguishable, which is the whole defect; the wrapper is what lets a caller tell them
apart. `FeedCompletenessNote` renders the gap in the Issues tab, the Pull Requests tab and
the PR file list, and names the *reason* because the remedies differ: a safety cap or a
search ceiling is a permanent limit of the read, while upstream incompleteness or a
cancellation is transient and worth retrying. A mesh with no GitHub remote reports
`complete: true` — the read never happened, so there is nothing to be incomplete about,
and the empty state must not turn into a truncation warning. The issue and pull request
feeds also carry the open-PR lookup's `remote_state`: `github`, `missing` (no `origin`) or
`non_github` (an `origin` elsewhere), never `unknown`. The desktop tabs and the browser
phone client show "No GitHub remote" from that field for `missing` and `non_github`, with
the wording in `src/lib/githubRemote.ts`. The mobile `GET /api/meshes/{id}/issues` route
serialises the same wrapper, so `listIssues` reads `.items` off it.

The walk is bounded and cancellable: `PaginationPolicy::DEFAULT` is 10 pages × 100 =
1,000 items, matching GitHub's own search ceiling, and both the budget and
`GitHubClient::cancel` are checked *before* each request, so a stopped read costs no
further API calls. Ordering is server order across concatenated pages, deduplicated by
identity so an item created between two requests appears once.

The PR-summaries path uses GraphQL cursors rather than `Link`, but reports through the
same `GitHubPageCompleteness` and shares the same budget. Unlike the other reads it is
**lazy**: `get_repo_pulls` returns one 100-PR page plus `next_cursor`, and the Pull
Requests tab renders that page immediately and appends older pages only when the user
asks ("Load more"). The earlier read walked every page before answering, so a repo with
a long closed history waited on up to ten sequential GraphQL round trips before showing
a single row. `list_pr_summaries_paged` (the full walk) survives for the mergeability
fallback and reconciliation paths; the mobile route keeps its "one response is the whole
list" contract by following the cursor server-side. Closed pages also use a separate
query without `mergeable`, `mergeStateStatus`, `reviewDecision` or
`statusCheckRollup`: those rows are read-only in the panel, and those fields are the
expensive part of each page.

## Node Change Set review triage (issue #3082)

The desktop Agent Changes tab and both phone Changes views order a Node Change
Set by review weight. `git::review` owns the fixed, deterministic path rules —
not per-Mesh configurable, no model call and no repository content read — and
`diff::node_changed_files` uses the review-ordered window read before taking
the 1,000-file bound. Source files come first, then tests, then the mechanical
groups (generated files, lockfiles and snapshots). Each wire `GitStatus` row
carries its `review_group` and `review_reason`, so no surface re-derives the
classification. Per-file review progress and filtering remain separate
surfaces; triage groups whatever files the list received.

The review-size header reports files and lines that need reading (source and
tests) versus mechanical changes. Line totals are hidden when the data window
is truncated because they describe only the rows received; the "Showing N of M"
window notice stays visible. `ChangeSetReview` also carries the split warning:
20 reading files or 800 reading lines is large enough to suggest splitting,
while a large mechanical change set never triggers it. When set, the surface
shows a warning and one button that sends the prompt to the agent
(`send_to_agent` on desktop, `POST /api/nodes/{id}/input` on the phone) once,
reporting a refusal inline. On desktop `send_to_agent` types the prompt, waits a
second and presses Enter once, and the button reads "Asked agent to split" only
when Enter was sent. Text that was typed but not submitted is reported inline and
the button can be used again. A plain terminal, and a harness that takes prompts
only from a person, get the prompt and a line feed in one write, and the button
then reads the same.

Source and tests begin expanded; generated, lockfile and snapshot groups begin
collapsed with their reason shown and can be expanded. Selecting a file inside
a collapsed group expands it. The mobile status route keeps its array body and
carries the review summary in `X-Buildmesh-Review-*` headers; the desktop
payload carries the same `ChangeSetReview` object on `ChangedFileList.review`.
Grouping sorting lives in `src/lib/changeSetReview.ts` (shared by desktop and
mobile web), and `ChangeReview.kt` mirrors the parsing and grouping on Android.

## Changed-file lists are windowed (issue #2929)

The three surfaces that list changed files — the Probe's Agent Changes tab,
the centre diff overlay's file-nav drawer, and the FileTree's Changed Files
section — render a window of rows, not one row per changed file. A node that
changed ~20k files used to produce one DOM row per file, which took the
renderer to ~58,900 nodes and frames over a second long (the incident behind
#2917).

`src/components/shared/VirtualRowList.tsx` owns the windowing; `ChangedFileList`
wraps it for the plain file surfaces and Agent Changes uses it for its grouped
rows. The geometry lives in `src/lib/changedFileWindow.ts` so one rule decides
how many rows a list may render. The list renders the rows its scroll viewport
can show plus an overscan, and a spacer carries the list's full height, so the
scrollbar spans the whole list (`tests/unit/changed-file-list.test.tsx` pins
the spacer height against the row count).

Four things the window owns, each of which a plain `files.map` did not have
to think about:

- **The row height is measured, not assumed.** Each surface declares an
  estimate, and the list measures the first rendered row and corrects it. The
  measurement follows the accessibility text scale, which moves the row's line
  box at runtime; a stale height would overlap the rows.
- **The header offset.** A sticky header sits above the row area inside the
  scroll container, so the row area starts that far down the content. The
  list measures the header's own height, and a row scrolled into view lands
  below it rather than underneath it — scrolling down puts the row's bottom
  at the viewport's bottom edge, and scrolling up puts the row's top at the
  header's bottom edge, so no row comes to rest behind the header.
- **The selected row.** A row outside the window is not in the DOM, so
  the list scrolls the selected path into view itself. The scroll waits for
  the measured geometry, and a later refresh of the file list does not yank
  the viewport back to it. A reset of the list (a new `resetKey`) scrolls the
  selected row back into view too, because the reset moves it out of the
  window again.
- **Keyboard navigation.** Arrow keys and Home/End move between rows across
  the edge of the rendered window, scrolling the next row in before it takes
  the focus.

A surface that owns its scroll container owns the window with it. The Changed
Files section sits inside the Project Files tab's body, so it takes a bounded
height of its own instead of pushing the file tree below it out of reach.

The contract each surface keeps: a click opens the diff, the selected file is
highlighted, a row shows its status badge and its +/- counts, and the Agent
Changes summary header keeps counting the files in the changeset
(`tests/unit/agent-changes-tab.test.tsx` pins the badge, the counts and the
header). A binary file or a symlink says `binary` or `symlink` in place of the
counts (`fileKindWord` in `src/lib/status.ts`). A windowed list says how much
of it is on screen ("Showing 1–N of M files").

Two windows are in play on these surfaces, and they are not the same one.
This section describes the **row** window — how many rows the DOM holds.
Above it sits the **data** window: the changed-file read itself returns at
most 1,000 rows and the true total beside them, so a 20k-file changeset
arrives as "Showing 1000 of 20000 files changed" and the row window renders
a few dozen of those 1,000. The data window is issue #2928; its contract
lives in [ADR 0063](../adr/0063-bound-the-changed-file-reads.md) and in
[Git query cache](git-query-cache.md#bounded-changed-file-reads).

The drawer's rows carry their own bottom border rather than sitting in a
`divide-y` list: a windowed list's last rendered row is not the list's last
row, and a separator that follows the last child would leave a gap in the
line at the bottom of the window.

The browser check that measures the bound:

```powershell
node scripts/ui-shot.mjs --mock --serve --steps tests/integration/ui-shot-changed-file-window.steps.mjs --out .tmp/changed-file-window.png
```

A synthetic 20k-file changeset renders 29 rows in the Agent Changes tab and 21
in the Changed Files section, against a document of a few hundred nodes rather
than tens of thousands.

The renderer-retention regression deliberately returns all 20,000 rows to the
renderer even though the backend data window is smaller, then uses CDP and the
operating system to compare DOM nodes, layout objects, JavaScript heap and
renderer private bytes before opening the tab, while it is open, and after
leaving it:

```powershell
npx playwright test tests/e2e/changed-file-renderer-memory-verify-smoke.spec.ts --project=verify-smoke
```

Process memory matters because the incident's JavaScript heap stayed small:
the rows can leave the document and the heap while Chromium still retains
native DOM/layout allocations. In the fixed tree the test renders only the
visible window and the renderer returns to its baseline; with the row window
removed it reproduces the incident shape — hundreds of thousands of live CDP
nodes in the open view, a renderer private-bytes peak approaching 1 GiB in
the test browser, and a native-memory step after the tab closes.

## Mesh Overlaps (issue #3078)

`overlaps` is a Mesh-lens destination labelled **Mesh Overlaps** in the
`code` discovery group. It compares every active (non-archived) Agent Node in
the selected Mesh using the same Node Change Set baseline as Agent Changes:
the merge-base of the node's `HEAD` with the Mesh's `base_ref`, plus
uncommitted and untracked work. It lists files changed by more than one active
node, reports each node's stale-base distance and whether its branch conflicts
with the current Base Ref, and derives overlapping node pairs from those file
groups.

The report is bounded honestly. Each node's changed-file window uses review
weight order and the existing 1,000-file ceiling; the report carries both the
true changed-file total and the listed count, and the view surfaces a notice
when any node's window is truncated instead of silently implying a complete
overlap list. When `base_ref` cannot be resolved, the view reports that stale
and base-conflict checks are unavailable rather than showing them as clear.

Pairwise conflict prediction is on demand: **Check conflict** calls
`get_mesh_overlap_pair_conflict` for the overlapping pair and the backend runs
an in-memory `git2` merge of the two branches and their uncommitted or
untracked changes, returning conflicting paths without writing either worktree
or index. Both base-conflict and pair-conflict checks snapshot the working tree
into a temporary tree in the object database so uncommitted edits are included.
The report itself stays cheap for the sidebar: the same cached read powers the
small `!` marker on Agent Node rows in `MeshItem`/`NodeItem`, drawn only for a
`ready` or `completed` node that conflicts with the Base Ref
(`nodeOverlapMarker`); collapsed or offscreen Meshes do not
fetch it. Report freshness follows the Git query cache through
`useMeshOverlapReport` (dual-keyed by Mesh id and subscribed to both the Mesh
path and effective worktree directory, with the same 5-second bus window as
Mesh health).

## Probe Panel shell (scroll ownership + narrow width)
The panel and keyed destination wrapper are layout-only, with `min-h-0`,
`min-w-0` and `overflow-hidden`. A destination owns one inner
`flex-1 min-h-0 min-w-0 overflow-y-auto overflow-x-hidden` body; the shared
`ProbeTabBody` supplies this contract. Toolbars and recovery controls are
`shrink-0` siblings. A bounded error excerpt may scroll separately, but must
leave Retry visible. At the dock's 240px minimum, unbounded prose wraps and
unspaced paths/errors use `break-all`. Stating only vertical overflow computes
horizontal auto overflow. Keep Notes' mesh-aware save/restore ownership.

### Pull request row actions share one split button

The merge control and `SpawnButtonCluster` both take their classes from
`src/components/shared/splitButtonStyles.ts`. Pull request rows use the compact
24px size. `ProbeRow` keeps a pull request's actions in one group that moves
below the title when the chevron, number and title together would get less than
5.5rem, as they do at 240px;
the group itself wraps when the merge confirmation is wider than the row.
`menu-placement-verify-smoke.spec.ts` checks the heights and that the actions
clear the pull request number, for each merge strategy.

### A field that fills the dock edge colours its own border to show focus

The Scratch Pad's note field fills the Probe panel edge to edge, so its focus
indicator is a **border**, not an outline and not a ring (issue #2776). The panel
owns one scroll container, and a decoration drawn outside the field's border box
— an outline, a ring — is cut off where it meets that container's edge. The
border is transparent at rest, so the field keeps the look it had before, and
the focused state has a real edge to colour with the accent token.

The general rule: an input that suppresses the native outline (`focus:outline-none`)
owes the user a replacement focus indicator in the same commit, and the
replacement has to be something the surrounding scroll container does not clip.

