# Frontend hooks and small stores

Status: current

For contributors changing `src/hooks/` or the smaller stores in `src/stores/`.
The code wins on disagreement. Git query hooks are covered
in [git-query-cache.md](git-query-cache.md), the node store in
[agent-nodes.md](agent-nodes.md#refresh-fences-and-event-handling-in-the-node-store)
and the UI store in [probe-ui.md](probe-ui.md#ui-store-rules).

## Async effects

`useAsyncEffect(effect, deps)` is the default for an effect that awaits IPC and
then sets state. The callback receives an `AbortSignal` that is aborted on
cleanup; check `signal.aborted` after each await instead of a hand-rolled
`cancelled` flag. For a long-lived resource (socket, observer, animation frame)
return a cleanup function: the hook aborts the signal first and then runs it.

## Drag and resize

`useResizable` is the drag state machine for the sidebar, the Probe and the
grid splitters.

- The latest value is read through a ref assigned during render, and the
  document `mousemove`/`mouseup` listeners attach once. Re-attaching them
  mid-drag would lose the pointer capture, and a closure over the value
  rendered at mount made a fast second drag start from a stale width.
- Each drag computes against a baseline shallow-copied at `mousedown`, so moves
  never compound. A caller whose value is a derived slice (one row's column
  widths) passes `baselineOverride`.
- `lockBody` sets the body cursor and `user-select` for the drag and releases
  them on `mouseup` and on unmount mid-drag. `throttle: 'raf'` coalesces moves
  for grids where each move re-renders several cards.

`useResizeWidth` returns a callback ref and measures synchronously when React
attaches it before first paint. The `ResizeObserver`'s first callback is
asynchronous, so without that measurement a pane would paint one frame at the
wrong width. The hook records the attached host's measurement whatever it is,
zero included: a host that is not laid out measures zero. A width-tier caller
reads that as its narrowest layout; a caller that needs a live width must
treat a zero measurement as "not laid out" and fall back to its configured
width. The callback stores the host element in state,
so attaching a replacement host re-runs observer attachment explicitly. A width
tier that must mount a different control (two mounted pickers would both answer
one open request) uses `useMinWidth`, which requires `matchMedia`; the jsdom
suite installs a stub for it in `tests/setup/vitest.setup.ts`.

## Menus, positioning and Escape

- **`useAriaMenu`** owns the WAI-ARIA non-modal menu keyboard contract:
  arrows wrap, Home and End jump, Tab leaves and closes without trapping focus,
  and Escape calls `onClose` (returning focus to the trigger is the caller's
  job). A popup menu takes Escape through the `useEscapeKey` stack, so a view
  underneath does not also react; an inline menu (`closeOnTab: false`) leaves
  Escape to its dialog unless focus is inside it. The other keys apply only
  while `document.activeElement` is inside the menu root.
  Real focus moves with the caret, so hover handlers just focus the row. The
  first item is focused in a layout effect so the first ArrowDown cannot race
  it, and items are queried from the DOM on each use rather than cached. With
  `skipDisabled`, arrows start from the focused item and pass over disabled ones. While
  `submenuContainsFocus` returns true the menu leaves every key except Escape and
  Tab to its submenu.
- **`useSubmenu`** drives hover-and-click picker submenus. `pointerover` arms
  the hover and `mouseenter` opens only when armed, so a menu mounting under a
  resting cursor does not open its submenu. Leaving by hover closes after a
  cancellable 120 ms delay, covering the diagonal path from trigger to submenu;
  every other close is immediate. If the submenu held focus when that delay
  ends, focus returns to its trigger so the parent menu keeps the keyboard. Focus uses `preventScroll` so scrolling
  ancestors do not jump.
- **`useContextMenu`** owns a right-click menu. It opens at the pointer, ends
  at the pointer when there is no room after it, and otherwise fits the window
  and scrolls. It moves focus to the first enabled item, lets the pointer and
  the `useAriaMenu` keys share that one highlight (except while a submenu is
  open, whose focus a crossing pointer must not steal), and returns focus to
  `returnFocusRef`. It closes on an outside press, an outside wheel turn, a
  window resize and window blur; an outside press leaves focus on a control
  the user pressed. Spread `menuProps` on the portaled menu element, put each
  item directly inside it (or inside a `role="presentation"` wrapper), and pass
  a `contentKey` when items can arrive after opening. Render the portal outside
  a parent that handles focus or keys, because React events bubble to it.
- **`useSubmenuArrows`** adds ArrowRight and ArrowLeft between a menu and the
  one `aria-haspopup` item that opens its `useSubmenu`. `useContextMenu`
  includes it; the grid header's kebab calls it directly.
- **`useAnchoredPosition`** hangs a fixed menu from its trigger. It opens below,
  flips above, and bounds the height so long content scrolls inside the menu. A
  menu that has flipped stays above while it fits, so filtering its content does
  not make it jump. It follows the trigger while ancestors scroll, hides while
  the trigger is scrolled out of view (keeping focus, and marked so the native
  Browser pane ignores it), and re-measures when the content resizes. The
  height it sets is a bound, so give the menu `overflow-y: auto`. A CSS `max-height` on the menu stays its upper limit. Portal the
  menu to `document.body`: one left inside a scroll container stretches it, and
  focusing an item then scrolls it. Inside a dialog, portal to the dialog and
  pass `topLayer`. The geometry lives in `src/lib/overlayLayout.ts`, which the
  Circuit editor shares.
- **`useFlyoutPosition`** keeps a submenu beside its row: on `side` while that
  has room, hanging down, else up, else sliding along the row. It puts the panel
  in the browser's top layer (`src/lib/topLayer.ts`), so a menu that scrolls or
  animates cannot clip it while its DOM stays inside the parent for hover and
  focus. It hides, keeping focus, while its row is scrolled out of view or its
  parent menu is hidden. The geometry lives in `src/lib/flyoutPlacement.ts`.
- **`useEscapeKey`** registers on one document `keydown` dispatcher in the
  bubble phase. Handlers form a stack and only the most recently mounted one
  runs; Escape during IME composition is ignored. Registration happens in a
  layout effect, so a surface that mounts from a store update intercepts
  Escape before it paints.
  `EscapeCancelsDrag` (`src/components/shared/`) sits inside the `DndContext` of
  each sortable list. While an entry is picked up it holds the top of the
  stack, so Escape cancels only the move: the dialog or menu around the list
  stays open, and so does the Single view.

## Settings fields

`useBlurCommit` gives a field save-on-blur behaviour that yields to a Modal's
dismissal. When the user presses Escape, the header close button, the backdrop
or a discard-banner button, the blur that gesture causes does not save; moving
focus within the modal does.

## Event invalidation

`usePoolChanged` passes the numeric Mesh id carried by `pool-count-changed` to
its subscriber. A pool-count consumer compares that id with its active Mesh
before querying `get_mesh_pool_count`; events for other Meshes do not refresh
its badge.

## Shared snapshots and clocks

- The spawn-option list (`useProviderList`) and the Harness Login list
  (`useHarnessLogins`) are module-scope snapshots read through
  `useSyncExternalStore`: one fetch in flight and one process-lifetime
  `provider-list-changed` subscription however many menus are mounted. A
  superseded fetch loses to the newer one, and a failed fetch publishes `[]`,
  which disables the pickers instead of failing their surface.
- `useMinuteClock` re-renders once a minute for judgements measured in hours,
  such as a Circuit run that has stopped moving. The Circuits tab enables it
  only while a live run exists, so a tab of finished runs holds no timer.
- `useTickingNow` ticks every second while an operation runs (the clone
  surfaces use it for elapsed time). It re-reads the time when ticking starts
  instead of keeping the mount time, so a surface that mounted before a clone
  began does not show a stale elapsed time.

## Shared actions

- `useRegenerateAction` gives both Regenerate surfaces the same status gate,
  the confirmation dialog for a running node (interrupting drops in-flight
  terminal output) and a toast for backend rejections. Each caller keeps its
  own menu chrome.
- `useMeshRecovery` runs restore and free one at a time, guarded by a ref so a
  double click cannot fire twice, and calls `onMutate` (cache invalidation)
  only after success, so a failed recovery keeps its actionable state.

## Small stores

- **`nodeActivityStore`** keeps each card's selection across remounts; the
  processes belong to the terminal registries. Desktop navigation lives in
  `src/lib/navigation.ts`. Selecting any tab replaces the selection, which is
  what closes the Circuit Run Overview, and ungrouping re-keys the old
  representative's selection before the new one is recorded.
- **`gridLayoutStore`** remembers pane sizes per Mesh for the session. A saved
  layout whose row or column shape no longer matches the grid falls back to an
  even split.
- **`worktreeClosePromptStore.request`** settles a pending prompt as `cancel`
  before showing a new one, so closing a second node while the first prompt is
  open cannot leave the first close waiting forever.
- **`companionStore`** listeners live for the app's lifetime; closing the
  palette does not remove them.
