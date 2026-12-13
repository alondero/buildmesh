# Probe Panel interaction & visual checklist

Status: current

> **Audience:** anyone adding or reworking a tab in the Probe dock
> (`src/components/Probe/`). **Scope:** the shell-level contracts a tab must
> honour so the dock reads as one surface instead of eleven independently
> evolved panels.
>
> **Umbrella issue:** [#1464](https://github.com/alondero/buildmesh/issues/1464)
> (Standardize Probe shell scrolling, density, and action affordances).
> Seeded by [#1468](https://github.com/alondero/buildmesh/issues/1468), which
> fixed the Circuits tab against every item below.
>
> **Row-level reference:** `src/components/Probe/ProbeRow.tsx` (issue #463) and
> the GitHub/archive polish in #1140. Don't create a competing row pattern.

This is a checklist, not an architecture document. Work through it when you
touch a tab; each item names the defect it prevents so you can tell whether it
applies to you.

## 0. View tabs and filter segments

Mutually exclusive choice inside a Probe destination is the Probe Choice
Strip's contract (ADR-0064, `src/components/Probe/ProbeChoiceStrip.tsx`) —
never a hand-rolled button row. What the selection *means* picks the form:

- [ ] **Switching what the panel shows is `<ProbeViewTabs>`.** An
      in-destination view or a grouped destination navigates; the tabs carry
      the cyan accent active state because navigation is the primary act of
      a Probe. Pair it with `<ProbeViewTabPanel>` as the destination's one
      scrolling body, sharing the same base `id` — the tab/panel ARIA
      relationship then exists without either side writing it.
- [ ] **Reshaping the data within the current view is
      `<ProbeFilterSegments>`.** A filter or data mode never navigates, so it
      never wears the navigation accent: the quiet segmented control reads
      as the secondary act it is.
- [ ] **Items are data.** Declare `{ id, label, glyph?, hint?, count? }` plus
      `value`/`onChange`. ARIA roles, roving tabindex, arrow/Home/End
      keyboard behavior, painting, hit targets and narrow-width wrapping
      live inside the module — a call site that writes `role="tab"`,
      `aria-selected` or selection class lists is reinventing the seam.
- [ ] **Selection state stays controlled.** The strip never owns persistence;
      remembering a view across destination switches is a separate decision,
      not a side effect of the control.
- [ ] **Trust the module's narrow-width layout.** Text tabs sit in a
      two-column grid below a 320px container width and a wrapping flex row
      above it. A plain wrapping flex row cannot do this job: `flex-1
      min-w-0` items shrink instead of wrapping, which crushed the Project
      Settings labels onto one overlapping row at 240px. Glyph-only items
      are fixed-size and trail the text items behind a hairline divider.

## 1. Scroll ownership

The panel shell and keyed destination wrapper clip overflow and provide a
`min-h-0 min-w-0` flex chain. They do not scroll.

- [ ] **Exactly one element scrolls.** The tab root is layout-only
      (`flex flex-col h-full min-h-0 min-w-0`) and one inner body owns
      `flex-1 min-h-0 min-w-0 overflow-y-auto overflow-x-hidden`.
      An additional unbounded scroller creates stacked scrolling.
- [ ] **Prefer the shared primitive.** `<ProbeTabBody>` already provides that
      body region with the standard padding. Reach for it unless the tab needs
      a pinned toolbar as a sibling (Circuits, Agent Changes).
- [ ] **Toolbars sit outside the scroller** as `shrink-0` siblings, so a
      filter or create-row doesn't scroll away from the list it controls.
- [ ] **`overflow-x` is stated explicitly.** `overflow-y-auto` alone computes
      `overflow-x: auto` — CSS forbids one axis being `visible` while the
      other scrolls — so a wide child can scroll the tab sideways with no
      visible cue. Add `overflow-x-hidden` and make the content wrap instead.
- [ ] **Nested scrollers are deliberate and bounded.** An inner
      `max-h-* overflow-y-auto` (an expanded row body, a log excerpt) is fine;
      an unbounded second `flex-1 overflow-y-auto` is not.

## 2. Narrow width

The dock resizes between **240px and 720px** (`PROBE_PANEL_BOUNDS` in
`useProbeResize.ts`); 240px is the case to design for, not the exception.

- [ ] **Wrap, don't truncate, anything unbounded.** Error text, trigger
      identities, branch names, prompts and node ids all exceed 240px. A
      `truncate` on them hides exactly the tail that carries the diagnosis.
- [ ] **The carve-out: a short single-line label in a control row may
      truncate**, provided it carries a `title` tooltip — a circuit or mesh
      name sitting beside its action buttons is the case, and `ProbeRow.tsx`
      treats issue/PR titles the same way. The test is whether the *tail*
      carries meaning: a name's tail rarely does, a stack trace's always does.
      If in doubt, wrap.
- [ ] **Pick the right break.** `break-words` for prose; `break-all` for
      unspaced identifiers (`issue:1468:buildmesh:run`) where a word-boundary
      break has nowhere to land and overflows instead.
- [ ] **`truncate` needs `min-w-0` on every flex ancestor**, or it silently
      does nothing and the text pushes the action buttons off-panel. See the
      `flexbox-truncate-trap` note in `ProbeRow.tsx`.
- [ ] **`shrink-0` on multi-word content defeats `flex-wrap`.** A timestamp
      range or duration at 150% interface text can be wider than the whole
      240px row, so it overflows the row instead of wrapping onto its own
      line. Give such spans `min-w-0 break-words` and reserve
      `shrink-0` for short single tokens.
- [ ] **Never combine `truncate` with `flex-wrap` on the same row.** They are
      contradictory instructions; you get a clipped single line competing with
      the buttons for width.
- [ ] **Long lists cost height, not width.** Render sequences vertically so
      the body's scroll absorbs them. The same rule applies to prose: a row's
      issue/PR body renders **below** the title + action columns, spanning the
      row's full width (`ProbeRow`'s full-width body region) — putting
      unbounded text in the column left of the buttons leaves it ~2–3 words
      wide at 240px.

## 3. Status language

- [ ] **No raw DB or scheduler tokens in the UI.** `pending_slot` is
      scheduler-internal shorthand for "eligible, every slot busy" — #1468 was
      filed because users could not decode it. Map to a display label
      (`stepStatusLabel` / `runStateLabel` in `circuitGraphModel.ts`) and pass
      unknown values through unchanged so a newer backend stays legible.
- [ ] **Keep the raw value on a data attribute** (`data-run-state`,
      `data-step-status`) so tests and CSS assert machine state without
      depending on prose.
- [ ] **Colour from one vocabulary.** `statusTextClass` is the single
      status→token map; don't start a second palette.
- [ ] **A waiting state says what it is waiting for.** "Queued" alone is not a
      diagnosis. If the reason can be derived honestly, show it; if it is an
      inference rather than a fact, say so in the code comment and name the
      issue that will make it authoritative.
- [ ] **Counts agree with their noun.** One circuit is "1 circuit idle", not
      "1 circuits idle" — derive the plural from the same expression that
      produced the number.
- [ ] **An empty state speaks from the view the user is on.** A hint that says
      "open Manage" is a dead end while Manage is rendering the hint; name the
      control that is actually on screen instead.

## 4. Actions

- [ ] **Never nest a button inside a button.** Invalid HTML, and the inner
      control loses keyboard semantics. Row-level actions are siblings of the
      disclosure control, not children.
- [ ] **Icon-only buttons carry an `aria-label`** naming the object, not the
      icon (`Delete nightly-sweep`, not `Delete`).
- [ ] **Destructive and long-running actions respect a `busy` flag** with
      `disabled` + `disabled:opacity-40`, so a double-click can't fire twice.
- [ ] **Errors render in a `role="alert"` region** that is `shrink-0` and
      outside the scroller, so it can't scroll out of sight.

## 5. Disclosure & state

- [ ] **`aria-expanded` + `aria-controls`** on every expand/collapse control,
      with the panel carrying the matching `id`.
- [ ] **Default open state follows what the user came for** — live/failing
      items open, terminal ones collapsed.
- [ ] **Record only deliberate toggles.** Store user overrides keyed by id and
      fall back to the computed default. A live-refresh (`circuit-run-updated`,
      a poll, a refetch) must not snap shut a card the user just opened.
- [ ] **Derive the next toggle value from the current *effective* state**, not
      from the override map alone — otherwise the first click on a
      default-open item does nothing visible and needs a second.
- [ ] **A failure is never only behind a disclosure.** Surface a clamped
      excerpt while collapsed.
- [ ] **A list header belongs to a list.** Render the header ("Recent
      outcomes · attention first") and the rows it labels from one derivation,
      so no header is left above zero items beside an empty state.
- [ ] **A disclosure labels its own panel.** Don't repeat the `<summary>`
      wording as a heading inside the panel; the summary is the label.

## 6. Tests

- [ ] Assert the scroll contract structurally: root has no `overflow-*`, the
      body has exactly one, and the count of scrollers under the root is 1.
- [ ] Assert wrapping by class (`break-words` / `break-all` present,
      `truncate` absent) on the elements that hold unbounded text.
- [ ] Cover the narrow-width assumptions with the *content* that breaks them:
      a long chain, a long identifier, a long error — not a short fixture.
- [ ] Assert humanised labels and the absence of the raw token
      (`not.toContain('pending_slot')`).
- [ ] If you wrote the component before the tests, stash the source and prove
      the new tests go red. A test that never failed hasn't been tested.
- [ ] Palette row wording is derived from the destination's display label
      (`Open <label>`), never stored a second time, so the row and the inspector
      header cannot disagree (ADR-0030, #2825).
- [ ] Violet label text uses `accent-violet-strong`. The agent diff rule rejects
      a new `text-accent-violet` class on a changed line unless the line is a
      documented graphic consumer (`// allow-graphic-violet: <reason>`).
