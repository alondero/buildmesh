# Buildmesh design system

Status: current. Audience: anyone changing UI code, on desktop or mobile.

This document is the design system contract for Buildmesh. It says what the
interface shows at rest and what it leaves on demand
([What the interface is for](#what-the-interface-is-for)), then which colour,
type, spacing, and component pattern to reach for so the desktop app and the
mobile remote UI read as one product.

The **source of truth lives in code**, not in this file:

- Desktop tokens: the `@theme` block in `src/App.css` (dark), re-pointed by
  the `[data-theme="light"]` override in the same file.
- Mobile tokens: the `:root` block in `src/mobile/styles.css` (dark), re-pointed
  by `:root[data-theme="light"]` in the same file (light).
- Native Android: `Theme.kt` mirrors the desktop dark palette across Material
  colour roles, with bundled Geist and generated Relay vectors. Its three status
  alphas — `attentionRing`, `approveBorder`, `rejectBorder` — mirror the mobile
  stylesheet's `--attention-ring` and the approve/deny borders both phone
  surfaces draw. Its type scale mirrors the mobile scale below through
  `MeshTypeScale`, and its status vocabulary is generated from
  `src/lib/status.ts` into `MeshStatusTable.kt`. See
  [Android styling](docs/development/android.md#screens-and-ownership).
- Status vocabulary (labels, dot glyphs, colours): `src/lib/status.ts`; the
  browser phone client's colour tokens for it: `src/mobile/statusColors.ts`.
- Mesh accent palette (user-pickable): `src/lib/meshColors.ts`.
- Terminal palettes: `src/components/Terminal/terminalConfig.ts` (xterm.js
  cannot read CSS variables, so it holds literal mirrors of the tokens).

When a value here and the code disagree, the code wins — fix this document in
the same change.

## What the interface is for

Read this section before adding anything a person can see. The rest of the
document says how to draw a thing; this section decides whether it is drawn
at rest at all.

Buildmesh is used by one person supervising many agents. That person is **on
the loop, not in it**: the agents do the work, and the person steps in when
one needs a decision, has failed, or has finished something to land. The
right amount of attention for a healthy node is a glance.

At rest — nothing hovered, nothing opened — the window answers three
questions, in this order:

1. **Does anything need me?**
2. **Is the work moving?**
3. **Where is the thing I want to open?**

Information that answers none of them is reached on demand. A quiet screen is
the product working: when nothing needs the person, the sidebar is names and
status marks.

### Attention tiers

Give each piece of information a tier before choosing how to draw it. The
tier decides the affordance.

| Tier | What it is | Examples | Where it goes |
|---|---|---|---|
| 1. Needs you | Work is stopped, or about to be lost, until the person acts | An agent's question or approval; an errored or lost node; a failed sync; a conflict found while landing | Visible at rest in the warning or error colour, with its action beside it. It clears when the condition does. |
| 2. State | Which state a thing is in | Running, idle, piloted by a Circuit, pull request opened | One mark per item: the status glyph's shape and colour. Words stay in the tooltip and accessible name. |
| 3. Context | Facts about a thing that is working normally | Branch and worktree path; Base Ref and distance from it; files shared with another node; provider and Launch Configuration; token use; unread Channel traffic | On demand: the Node Glance, a tooltip, the details popover, a context menu, a Probe destination, the command field. In place only on the surface whose subject it is, such as the selected node's details. |
| 4. Environment | App or machine state the person chose | DevTools port open; remote access on; the active profile | In Settings, where it was chosen. While it carries a risk, one quiet mark in the title bar that opens that setting. |

A count follows the tier of what it counts. Nodes waiting on the person is a
tier 1 count. Unread Channel messages is tier 3, with one at-rest allowance:
a small neutral dot on the mesh row says there is something unread, and the
number stays in its tooltip and accessible name.

### Placement tests

An element earns a place at rest when it passes all five. State the answers
in the pull request that adds it.

1. **Act-now.** Is there something the person should do about this now that
   an agent, a Circuit or background sync will not do for them? When the
   answer is no, it is tier 2 or lower.
2. **Base rate.** On an ordinary working day, for what share of rows is it
   true? A condition that holds for most rows is the normal state. The Base
   Ref moves all day, so nearly every Worktree Node is behind it; a mark that
   is usually on teaches the person to stop reading that mark. Mark the
   exception.
3. **Moment.** At which step does the person need it? Show it at that step.
   Distance from the Base Ref and overlapping files matter when landing; the
   branch name matters when copying it, or when confirming a close.
4. **One carrier.** Does another element on screen already say it? Extend
   that element ([principle 7](#principles)).
5. **Subtraction.** With it removed, what does the person do worse or later
   while everything is healthy? When the answer is nothing, it is on demand.

### What each affordance carries

| Affordance | Carries |
|---|---|
| Warning and error colour | Tier 1 |
| Glyph shape, cyan for working | Tier 2 |
| Order, grouping, dimming | Activity and relevance |
| Reveal on hover, keyboard focus or selection | A row's own actions: copy, open the Channel, spawn |
| Tooltip and Node Glance | Tier 3 facts about one row |
| Details popover and context menu | Tier 3 facts with their rarely used actions |
| Probe destination | A full tier 3 view: overlaps, worktrees, token use |
| Command field | Finding a thing by a fact that is not on screen, such as its branch |
| Toast | An event, once |
| Banner | Tier 1 at region or app scope, with its action in the banner |
| Visible text | Names, and the label of a primary action |

Text at rest is a value without its field name: a row has no `branch:` or
`status:` prefixes. A field name belongs where several facts are listed
together, as in the Node Glance and the details popover.

### At-rest budgets

This is what each surface draws while everything is healthy, in addition to
the conditional rules in its own section below
([Sidebar rows](#sidebar-rows), [Title bar](#title-bar),
[Node card chrome](#node-card-chrome)). An addition replaces something or
goes to a lower tier's affordance.

| Surface | At rest | On hover, focus or selection | Tier 1 marks |
|---|---|---|---|
| Sidebar node row (one line) | Status glyph, provider mark, name, pin mark when pinned, close control | The Node Glance after a dwell; the context menu | Signal-health badge, lost-session glyph, a Base Ref conflict mark on work ready to land, and the recovery control (Restart, Resume) |
| Sidebar mesh row (one line when it fits) | Colour pill, name, expand chevron, member status dots with their count while collapsed, an unread dot when the Channel has unread messages; the spawn control where [Sidebar rows](#sidebar-rows) shows it; an italic name on a Temporary Mesh | Channel control, spawn control, the discard control on a Temporary Mesh | A mesh health problem and a failed sync, each with its action |
| Title bar (one row) | Wordmark, Relay toggle (or **Back to Relay**), one control naming the current View Mode and scope, the grid filter button, the command field, Inspect, Notifications, the utilities (labelled where the width tier allows, otherwise in More), a mark for a tier 4 risk, window controls | — | The Relay waiting count and the Notifications badge |
| Node card title bar | Status glyph, name, the controls in [Node card chrome](#node-card-chrome) | Details popover | The outcome chip and signal-health badge |
| Between the title bar and the workspace | No strip | — | A banner for a tier 1 condition, with its action |

### Where recent context moved

These were drawn at rest before the budgets existed, and show the pattern to
follow for the next fact of the same kind.

| Fact | Carrier |
|---|---|
| A node's branch slug | Node Glance, **Copy branch name** in the row menu, the card name's tooltip, the details popover, the command field |
| Stale base and overlapping files | Mesh Overlaps Probe destination; a row mark only for a `ready` or `completed` node that conflicts with the Base Ref |
| Commits behind upstream | The mesh name's tooltip; a failed sync keeps its retry mark |
| Unread Channel traffic | A 6px neutral dot on the mesh row, the count in its tooltip |
| A lost session | The warning glyph; the words in its tooltip and accessible name |
| The current View Mode | `ViewSelector`, one control at every width |
| An open DevTools port | `DevtoolsPortMark` in the title bar, which opens Settings |

## Principles

1. **Dark-first, layered neutrals.** Surfaces are near-black zinc steps,
   spaced so a panel, a card on it and the card's hover state are each
   visibly distinct. Elevation is communicated by lighter fills, not shadows
   or saturated tints. A light theme exists and re-points the same tokens.
2. **One brand accent, spent sparingly.** Electric cyan (`#00d4ff`) is the
   single brand hue, and it means exactly four things: keyboard focus, the
   current selection, the one primary action of a decision, and an agent
   that is working. Chrome — title-bar controls, spawn buttons, icon
   buttons, links that are not the primary action — is neutral
   (`text-secondary` at rest, `text-primary` and a surface fill on hover or
   when pressed). When the chrome is quiet, amber "needs you" is the loudest
   thing on screen, which is the job of the app. Violet is reserved for
   AI/agent actions. Blue is the pressed/deep step of the accent, not a
   second brand colour. The Mesh colour, not the accent, carries each
   workspace's identity: its rail in the sidebar, the wash on its node
   headers and Probe header, and its section heading on the phone.
3. **Colour means status.** Green/amber/red only ever mean
   success/warning/error (or added/modified/deleted in diffs). Never use them
   decoratively.
4. **Readable by contract.** Body text meets WCAG AA (4.5:1) on every surface
   it renders on. This is enforced by regression tests, not by eyeballing —
   see [Accessibility](#accessibility).
5. **Borders are hairlines.** 1px white-alpha (dark) / black-alpha (light)
   lines that composite cleanly on any elevation. No pre-mixed border hexes.
6. **Usable space is the product.** A node card exists to show its terminal,
   and several cards share one window, so each row of chrome is taken from
   each visible terminal. The rows between a card's top edge and its
   terminal — title bar, activity tab strip, banners — carry the
   essentials only: the node's identity, its status, and something the user
   can act on now. Provenance, configuration detail, empty states ("No circuit
   attached") and states that merely mean *not yet known* belong in a tooltip,
   a menu, a detail panel, or nowhere. A permanent row or badge is a standing
   claim on attention and space; spend it only while there is something to
   do. See [Node card chrome](#node-card-chrome) and
   [Pills, badges, chips](#pills-badges-chips).
7. **Extend the surface that already says it.** Before adding a strip, panel,
   badge or chip, find where the product already presents that information
   and extend it there: a tab label, its tooltip, the node glyph's orbit ring,
   the title-bar outcome chip, the kebab menu. A parallel surface duplicates
   the same facts, drifts from them, and costs space twice. New status for a
   Circuit Run, for example, belongs on the card's Overview tab.

Compact desktop controls still provide a **24 by 24 CSS pixel minimum hit
area**. A small colour swatch or glyph may sit inside that area; the surrounding
button owns pointer and keyboard input. The minimum applies in **both**
dimensions: a control that is 24px tall is not yet a 24px target. Only the
fixed spacing steps (`1`–`6` and `8`) are pixel values — a half step such as
`px-1.5` falls back to the 13px root and measures 4.875px — so a compact
control states its width explicitly (`min-w-[24px]`) instead of inheriting
whatever padding surrounds its glyph. Give a quiet control its hover with the
surface token rather than a colour rule: an inherited colour does not reach a
child that sets its own. Recovery actions remain visible in
waiting and failed rows. First-session guidance presents repository, runtime
and session readiness before advanced shortcuts. Use the accent-cyan action
fill with `text-on-accent-cyan` for the primary action (see
[Buttons](#buttons)), bordered secondary actions, and the surface hover tokens
for quiet controls. Existing reduced-motion rules apply to feedback and
transitions on these surfaces.

### Affordances and progressive disclosure

Use familiar application conventions to make actions and state recognisable:
standard icons, clear hierarchy, selected states and direct manipulation.
Give icon controls accessible names and tooltips. Keep visible copy to the
identity, scope and information needed for the current decision; place
supporting explanation in contextual help, menus or expandable details.
Keep errors and recovery actions visible where the user needs to act.

Probe headers have two rows. The first is the tool rail: the most recent
destinations opened this session that fit its width, as icon tabs (named by
tooltip and accessible name, never by text that can truncate), the All tools
menu and the close button. The
second is the destination as a heading (`text-label`, semibold), then its
scope one step down (`text-meta`): Host-wide, or the Mesh or Agent name with
any working-tree detail. The name carries no `Mesh:` prefix on screen; the
Mesh colour bar and the heading say what it is. Scope is a label: no chevron,
hover fill or focus stop, because a chevron beside a name promises a picker
and the subject follows the workspace selection. It sits beside the heading
when it fits and wraps below in full when it does not. See
[ADR-0084](docs/adr/0084-probe-scope-is-a-label.md).

A chevron means the control opens choices or reveals content worth the click.
Never put one on a control whose panel repeats its own label.

## Colour

### Surfaces

| Token | Dark | Light | Use |
|---|---|---|---|
| `bg-base` | `#0a0a0e` | `#fafafa` | App background, terminal background |
| `bg-surface` | `#131318` | `#ffffff` | Panels, sidebar, app bar |
| `bg-overlay` | `#1c1c24` | `#ffffff` | Floating layers (menus, modals) |
| `bg-card` | `#1a1a21` | `#f5f5f7` | Cards |
| `bg-card-hover` | `#21212a` | `#ebebed` | Hover/pressed state on cards, rows and quiet controls |
| `bg-input` | `#0e0e13` | `#ffffff` | Text fields |
| `bg-selection` | `#1a2a3a` | `#cce8ff` | Active selection fill (omnibar row, lists) |
| `bg-highlight` | `rgba(0,212,255,0.06)` | `rgba(8,145,178,0.06)` | Cyan wash for highlighted regions |

Tailwind utilities are generated from these: `bg-bg-card`,
`text-text-primary`, `border-border-default`, etc.

### Text

| Token | Dark | Light | Use |
|---|---|---|---|
| `text-primary` | `#e2e8f0` | `#0f172a` | Headings, names, primary content |
| `text-secondary` | `#94a3b8` | `#475569` | Paths, branch names, dates, counts — load-bearing metadata |
| `text-muted` | `#8690a0` | `#5b6471` | Placeholders, disabled labels, decorative captions |
| `text-inverse` | `#0a0a0e` | `#ffffff` | Text drawn on accent fills |

The hierarchy is monotonic (primary > secondary > muted) and every tier
clears WCAG AA on every surface. **Do not dim `text-muted` further**, and do
not use `text-muted` for information the user needs to act on — that is what
`text-secondary` is for.

### Accents

| Token | Dark | Light | Use |
|---|---|---|---|
| `accent-cyan` | `#00d4ff` | `#0891b2` | Brand, focus rings, active states, interactive links |
| `accent-cyan-strong` | `#00d4ff` | `#155e75` | The cyan **as text**, such as Circuits trigger-category labels, and as a glyph where `accent-cyan` is under the 3:1 floor |
| `accent-cyan-dim` / `-glow` | 15% / 8% alpha | same hue | Selected fills, hover washes |
| `accent-blue` | `#0ea5e9` | `#0284c7` | Pressed/deep step of the accent |
| `accent-violet` | `#8b5cf6` | `#7c3aed` | AI/agent actions only (spawn, autopilot, rename suggestion) |
| `accent-violet-strong` | `#c4b5fd` | `#5b21b6` | The violet **as text** — labels and links on agent actions |
| `accent-green` | `#22c55e` | `#16a34a` | Success / diff-added |
| `status-success-strong` | `#22c55e` | `#166534` | The green **as text**, such as Circuits action-category labels, and as a mark on `bg-selection` |
| `accent-amber` | `#f59e0b` | `#d97706` | Warning / diff-modified / needs attention |
| `status-warning-strong` | `#f59e0b` | `#92400e` | The amber **as text**, such as Circuits gate-category labels, and as a mark on `bg-selection` |
| `accent-red` | `#ef4444` | `#dc2626` | Error / diff-deleted / destructive |
| `status-error-strong` | `#f87171` | `#991b1b` | The red **as text** where `status-error` is under the 4.5:1 floor, such as failure lines on `bg-card` in the light theme (4.44:1) and text on `bg-card-hover` in the dark one (4.24:1), and the **Cancel task** label in Companion mode |

On light backgrounds the accents darken one step (cyan-500 → cyan-600 etc.)
because the dark-theme hues fall below 3:1 on near-white. Always consume the
token — never hardcode the dark hex into a component.

**`accent-violet` is the graphic accent, not a text colour.** It is safe for
icons, rings and washes, but it is not safe as body text: on the node header
the background is the user's Mesh colour at 8% over the card, and the violet
label measured 3.94:1 on the Mesh issue #2737 audited (3.45:1 at worst) and
4.40:1 in the light theme — under the 4.5:1 body floor.
`accent-violet-strong` is the same hue at a step that
clears AA on the Mesh-tinted node header (6.72:1 dark, 5.65:1 light — the
worst case over the eight palette colours and the corners of the RGB cube) and
on the review dialog's surfaces: use it for the label, the link and the
primary action; keep `accent-violet` for the icon, the ring and the washes.

Violet **text** uses the strong step throughout the app — the Review label, the
automation chip, the resume glyph, the Companion pill and omnibar links, the
watched issue-label chip, the "Edit Flow" chip, the Agent History worktree name,
the Circuits join-category label, the renamed file-diff status letter and the
browser phone client's "Suspended" status word. The
violet that is **not** text is the aria-hidden `✦` companion glyph, the Circuit
automation orbit ring, and the Circuits category glyph, stripe and border.
Icons and rings need only the 3:1 non-text floor; the stripe is a decorative
wash. All of them are the graphic accent by design.
`tests/unit/review-label-contrast.test.ts` recomposes the Mesh-tinted header
and pins each non-diff violet text pair — the strong step passes, the graphic
accent fails — and pins the two violet labels that sit outside the node header
on their own surfaces.

**Circuits category labels are text, so every category has a text-safe
step** (issue #2781). `categoryAccent()` in `circuitGraphModel.ts` separates
the graphic step (glyph, stripe, border) from the label step for all four
categories: `accent-cyan-strong`, `status-success-strong`,
`status-warning-strong` and `accent-violet-strong`. In the dark theme the
cyan, green and amber graphic steps already clear AA, so their text steps
coincide with the graphic step there; in the light theme each text step is
the 800 step of its hue, because the 700 step still measured under 4.5:1 on
the node card's category stripe. The same contrast suite pins every category
label on the card title strip, the inspector, the node palette and the
quick-connect menu (hover included), in both themes, and asserts the graphic
accent fails the card-strip pair in the light theme.

The rule is enforced on changed lines as well as measured at render time:
`scripts/check-violet-text.mjs` fails `npm run check:agent` and CI when an
added `text-accent-violet` class is not the `-strong` step. A genuine graphic
consumer opts out on the same line with
`// allow-graphic-violet: <reason>`, so the existing graphic usage stays and a
new text usage needs an explicit decision.

### Action fills

A filled action button paints a film of its own colour and draws its label on
top of it, so the unit that has to clear WCAG AA is the **pair** (fill,
foreground). A contrast check on the fill alone is not a check on what the
reader sees: white on the dark theme's `status-error` measures 3.76:1, and a
translucent fill composites against the surface beneath it. These four tokens
cover the two pairs — a destructive fill, an accent-cyan fill, and the
foreground each one takes — and they are deliberately separate from the accent
and status hues above, which are the *graphic* colours.

| Token | Dark | Light | Use |
|---|---|---|---|
| `destructive` | `#dc2626` | `#b91c1b` | Destructive action fill — the hover step |
| `destructive-strong` | `#b91c1b` | `#991b1b` | Destructive action fill — the pressed step |
| `on-destructive` | `#ffffff` | `#ffffff` | The label on a destructive fill |
| `on-accent-cyan` | `#0a0a0e` | `#0a0a0e` | The label on an accent-cyan fill |

The destructive fill is the error hue one step deeper than `status-error`,
because the resting state is **translucent** (80%) and a translucent fill
composites against the surface beneath it: over a near-black panel the
composite stays dark, but over the light theme's white panel a translucent
red lands *lighter*, not darker. The light theme therefore needs the deeper
step — 4.68:1 with white text on pure white, the lightest surface in the app,
so that number is the floor for the whole family.

`on-accent-cyan` is dark in **both** themes, because the brand cyan is light
in both (`#00d4ff` here, `#0891b2` in light). `text-inverse` is the wrong
token for a cyan fill: it flips to white in the light theme, which is how
the cyan buttons lost their labels (issue #2775).

### Status

Agent-node status is one vocabulary shared by desktop and mobile:
`STATUS_CONFIG` in `src/lib/status.ts` carries the Tailwind classes (`color`,
`bgColor`), the SVG circle shape (`glyph`), the text dot (`dot`), the label
and the literal `hex`. Desktop draws the SVG circle via `NodeStatusGlyph`;
the mobile SPA reads `glyph`/`label` and takes its colours from
`src/mobile/statusColors.ts`, which gives every status a text step for the word
and a graphic step for the glyph. A few desktop rows (the mesh summary dots in
the sidebar) still consume the `bgColor` class for a small coloured circle; the
Agent History rows paint the label as text, not a dot.

The native client reads the same table from a generated Kotlin mirror
(`MeshStatusTable.kt`, written by `scripts/generate-android-status-table.mjs`).
A status it does not know is an explicit gap there — a named marker, not a
muted dot with a generic label — so a vocabulary the phone has not caught up
with reads as unknown rather than as a healthy state.

| Status | Colour | Circle (desktop) | Dot | Label |
|---|---|---|---|---|
| `pending`, `spawning` | muted (pulsing) | dashed ring | ◌ | Starting… |
| `running` | cyan | solid circle | ● | Running |
| `idle` | neutral (`text-secondary`) | hollow ring | ○ | Idle |
| `awaiting_input` | amber (pulsing) | ring with a dot (pulsing) | ● | Needs attention |
| `error` | red | cross | ✗ | Error |
| `lost` | red | ring with a slash | ⊘ | Lost |
| `suspended` | violet | half-filled | ⏸ | Suspended |
| `completed` | green | ring with a dot | ✓ | PR opened |
| `ready` | green | ring with a dot | ✓ | Ready |
| `archived` | muted | thin ring | ◌ | Archived |

Idle is neutral and running is cyan: an agent that is doing nothing does not
wear the colour that means "working", and the two also differ by shape. Every status colour also has a `status-*-bg` 10%-alpha token
for chip/badge fills.

**Node glyph.** On desktop a node is one 20px `NodeStatusGlyph`: the status
circle above, plus an orbit ring while Circuit owns the node. The ring's shape,
not just its colour, names the Circuit state: violet comet = piloting, amber
half ring = waiting, red dashed ring = needs attention, green closed ring =
done, no ring = not piloted. Rules that keep it accessible: the comet silhouette
belongs to *piloting* alone; the circle (not the ring) pulses; every comet
shares one clock and steps at 10 frames per second (`steps(32)` per 3.2 s
turn: a smooth orbit made the GPU process composite the window every vsync on
a 120 Hz display); with `prefers-reduced-motion` the comet parks at 12 o'clock
over a stronger track; the glyph has one combined accessible name; and when it
is a button its target is 24px without changing layout. Behaviour and rationale:
`docs/specs/circuit-node-indicators.md`.

File-diff status letters (A/M/D/R/?) map to green/amber/red/violet/muted via
`fileDiffStatusMeta` in the same file — the same mapping applies on mobile.
The letters are text, not graphic badges, so WCAG 1.4.3 applies. Renamed uses
the text-safe violet step: `text-accent-violet-strong` on desktop and its mirror
in the native client. The browser phone client draws every letter in its strong
step over the matching `--*-dim` wash, and untracked in `--text-faint` on
`--surface-3`. The status letter differs by shape as well as colour;
the wash is not the meaning carrier. A binary file or a symlink adds the word
"binary" or "symlink" from `fileKindWord` in the same file: muted text in a list
row or a diff header, in place of any line counts, and part of the letter's
tooltip in the File Tree.

**Signal health** (`signal_health` on the node) is a separate layer from status:
`ok` (an observation was accepted), `degraded` (a callback arrived but could not
be interpreted), `unavailable` (setup failed, or the harness declares no
observer), and `unverified` (installed, not yet observed). Only actionable
signal-health problems earn a title-bar badge: `degraded` always does;
`unavailable` does when the harness supports live status but this node is not
receiving it. `unavailable` on a harness with no observer is a static capability
limit, so it is disclosed neutrally rather than badged as a node fault. `unverified` is a statement about the *absence* of evidence, so it is
carried in the status tooltip (`signalHealthNote`) and never in a list's problem
bucket. Treating "not yet known" as a warning trains users to ignore amber.

### Borders

| Token | Dark | Light |
|---|---|---|
| `border-subtle` | white 5% | black 8% |
| `border-default` | white 7% | black 17% |
| `border-strong` | white 14% | black 37% |
| `border-active` | `#00d4ff` | `#0891b2` |

## Typography

Geist and JetBrains Mono ship inside the app: `src/fonts.css` declares the
variable faces from the `@fontsource-variable` packages
(`scripts/generate-font-css.mjs` regenerates it), and both entry stylesheets
import it. Nothing is fetched from a font service, so the first paint has the
right faces offline and on a phone reaching the desktop over a LAN.

| Role | Stack |
|---|---|
| Sans (desktop UI) | `'Geist', 'Inter', -apple-system, BlinkMacSystemFont, 'Segoe UI', sans-serif` |
| Sans (mobile UI) | `'Geist', -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif` |
| Mono (terminal, code, paths, diffs) | `'JetBrains Mono', 'Fira Code', 'Cascadia Code', 'Consolas', monospace` |

The mobile stack skips `Inter` (a desktop-only fallback) and adds `Roboto`
for Android; otherwise identical.

Weight 800 exists for the wordmark only. UI text runs 400/500/600; 700 for
small solid badges.

**Desktop scale.** Base body is 13px (`--font-size-base`), and `1rem` is that
13px, so the rem-based Tailwind steps land where 13px arithmetic puts them:
`text-base` 13px and `text-lg` 14.625px for headings, `text-xl` 16.25px and
`text-2xl` 19.5px. Below `text-base`, components use the three type roles
described under "Functional labels have roles" (13 / 11 / 10px) and nothing
else: Tailwind's `text-sm` and `text-xs` land on 11.375px and 9.75px at this
root, fractional sizes that render at uneven weight, and `text-2xs` predates
the roles. Interface text renders no smaller than 10px;
terminal text is the one scale outside this (8–18px, chosen by the user). Do
type and spacing arithmetic in 13px units, never 16px ones (`h-9` ≈ 29px, not
36px).

**The scale is a user setting.** Every `--text-*` step multiplies by
`--ui-text-scale` (default `1`), which **Settings → General → Appearance**
writes on `<html>` from 100% to 150%: the shipped size is the floor, so text
can be enlarged but nothing in the scale drops below the floor above. The
lever is **text-only** — `html` keeps the 13px font-size, so `rem`, spacing,
control heights and the title bar's width tiers (measured in 13px units, see
`docs/development/windows.md`) do not move. Terminals are outside it (their
own 8–18px Zoom size in the title bar), as are the mobile SPA and the Android
client, which have their own scales. Rules for contributors:

- A type step goes in the `@theme` block as
  `calc(<size> * var(--ui-text-scale))`, never as a bare size. A
  `text-[13px]`-style literal in a component or stylesheet must carry the same
  `calc()` by hand to scale with the rest.
- `tests/unit/text-scale.test.ts` parses `App.css` and fails when a step loses
  the multiplier or the root font-size starts moving.
- The brand lockup (`Wordmark`) and icon glyphs sized from their box are
  pictures, not body text: they keep fixed pixel sizes.

**Functional labels have roles.** The steps above say how big a size is; three
**type roles** say what a piece of text *is*, so the decision is made once in
the theme instead of once per component:

| Role | What it is | Comfortable | Compact |
|---|---|---|---|
| `text-label` | A functional label — the name of the thing you act on: task and agent names, mesh names, action labels, form labels, tab labels | 13px | 11px |
| `text-meta` | Supporting metadata — secondary lines, helper text, timestamps, the detail beside a label | 11px | 10px |
| `text-micro` | Microcopy — section eyebrows, counts, badges, gutter labels | 10px | 10px |

A functional label is **never** microcopy. The name of a task is the primary
identifier in this app, so it is drawn at the interface size (13px) and reads
without effort; metadata supports a label and never replaces one.

**Compact is a ladder, not a restoration.** The compact column is the label and
metadata ladder one step down: a functional label at 11px, metadata at the
app's 10px floor, where microcopy already sits. Every step in both columns is
a whole pixel. Before the roles existed every
surface chose its own size, so Compact does not reproduce the old screens
surface by surface: a place that used to be micro-sized (a menu row, a field
label) reads at the label size, and a place that used to be drawn at the
interface size (the Settings chrome) follows the label ladder as well. What
Compact guarantees is the ladder itself — and that is what the tests pin.

Rules for contributors:

- Pick a role, not a size. Components use `text-label` / `text-meta` /
  `text-micro`; reaching for a raw `text-xs` / `text-sm` / `text-2xs` means
  the role was never decided, and `tests/unit/type-roles.test.ts` fails on
  one in a code line of a desktop TypeScript source. The guard does not read
  CSS, comments or the mobile SPA, and `src/App.css` still defines the retired
  size tokens.
- The role tokens live in the `@theme` block as
  `calc(<size> * var(--ui-text-scale))`, exactly like the size steps, so the
  accessibility slider moves them with everything else.
- `tests/unit/type-density.test.ts` pins the ladder, the compact sizes and the
  13px root.

**Density is a second, separate lever.** **Settings → General → Appearance →
Text density** chooses which ladder renders: *Comfortable* (the default,
13px functional labels) or *Compact* (the pre-contract label and metadata
ladder in the table above). It is independent of the text scale — the scale
multiplies whichever ladder is active — and it is a **type-only** lever like
the scale: `rem`, spacing, control heights and the title-bar width tiers do
not move either way. The choice is per machine and survives a restart
(`src/lib/typeDensity.ts`, `data-type-density` on `<html>`).

**Past 150% the window zoom takes over.** The text scale stops at 150% because
the dense chrome clips rather than reflows, and this app has no room to
reflow — several terminals share one window. **Settings → General → Appearance
→ Window zoom** is the supported way to reach 200%: it sets the native webview
zoom (`plugin:webview|set_webview_zoom`), so chrome, labels and content grow
together and nothing is lost to clipping. It scales the whole window, so it is
not a text setting, and it does not touch the terminal font — terminals keep
their own 8–18px Zoom size, and Ctrl/Cmd + 0 / + / − still changes the
terminal font. That chord is why the platform's own zoom hotkeys are left off
and the zoom is set from Settings. Platform support is desktop-only: Tauri's
`set_webview_zoom` is unsupported on Android and needs macOS 11+ / iOS 14+.

The window zoom scales the **CSS viewport**, not just the type: at 200% a
1280px window shows 640 CSS px, which is below the app's 900px minimum window
width. The chrome survives it (the sidebar, the grid, the Probe and every
dialog keep working, and `Ctrl + K` still reaches every destination), but
the title bar's command field is squeezed out of reach at that width. A 200% zoom
therefore wants a window of at least 1800 logical px, which a maximised
1920px display at 100% scaling provides.

**Mobile scale.** Slightly larger for touch: 13px body, 15px card titles,
16px on text fields (prevents iOS focus auto-zoom), 11–12px metadata, 10px
floor for micro-labels.

**Mobile display preferences.** Both phone clients expose the same presentation
controls in Settings, stored per phone/browser and restored on launch:

- **Appearance:** System (default; follows the phone's light or dark
  appearance), Light or Dark. The mobile web client re-points its `:root` tokens
  under `:root[data-theme="light"]` with the desktop light palette values, and
  the Android `LightMeshColors` palette mirrors the same tokens. The Android
  client switches its Material scheme, palette, system bars and launch-window
  resources together, and both Android palettes clear the same WCAG AA text and
  filled-action contrast floors as the desktop and mobile stylesheets.
  Android status marks use the active palette's graphic hue, and status words
  use its `*-strong` step
  ([ADR 0077](docs/adr/0077-android-follows-phone-appearance.md)).
- **Text size:** 100% (default) to 150%, in 10% steps. It scales interface text
  only through `--mobile-text-scale` on the web root and the Compose
  `fontScale`; spacing, hit targets and terminal output keep their sizes.
- **Reduce motion:** off by default. Turning it on sets
  `data-reduced-motion="true"` on the web root and `LocalReducedMotion` in
  Compose, stopping pulses and entrance animations; the web stylesheet also
  honours the system `prefers-reduced-motion: reduce` query.

These values are pinned by `tests/unit/mobile-display-preferences.test.ts` and
`tests/unit/android-token-mirror.test.ts`; `ThemeBrandingTest` renders both
Android schemes on a device.

The native Android client mirrors this scale in `MeshTypeScale`
(`Theme.kt`); `tests/unit/android-token-mirror.test.ts` recomputes those
numbers from this paragraph, so a retune here fails the phone's mirror until
it is updated too.

## Spacing, radius, shadow, motion

- **Spacing:** 4px base unit. Only the named steps are fixed pixels:
  `1`–`6` (4–24px) and `8` (32px). Any other numeric utility (`h-7`,
  `min-h-9`, `py-0.5`) is computed from the 13px root type scale, so `h-7` is
  about 22.75px, below the 24px hit-area minimum. Size controls with `h-6`,
  `h-8` or an explicit `h-[Npx]`.
- **Radius (desktop):** `--radius-sm` 2px, `--radius-md` 4px, `--radius-lg`
  6px, `--radius-pill` 9999px. Small dense UI; when in doubt pick the smaller
  radius. **Radius (mobile):** 8px controls, 10px cards/fields, 12px sheets —
  the touch adaptation of the same scale.
- **Shadows:** `--shadow-sm` / `--shadow-md` for elevation,
  `--shadow-glow-cyan` for accent glow, `--shadow-focus` for the focus ring.
- **Motion:** `--ease-snappy` (cubic-bezier(0.16,1,0.3,1)),
  `--duration-micro` 120ms, `--duration-fast` 200ms; Tailwind transitions
  default to 150ms snappy. Entrance animations: `animate-fade-in`,
  `animate-scale-in`, `animate-slide-in-right`. Everything collapses under
  `prefers-reduced-motion`.
- **Infinite animations** (status pulses, spinners, the Circuit comet)
  animate only `opacity` and `transform`, which the compositor
  applies without repainting. Any other property repaints the element on every
  frame for as long as it runs: a NodeCard ring that animated `border-color`
  cost about 30% of a core for four cards. The card's attention cue is now
  static (see [Node card chrome](#node-card-chrome)); to pulse a border
  elsewhere, draw it on an overlay and fade the overlay. `tests/unit/infinite-animation-properties.test.ts`
  pins the rule for `App.css` and the mobile stylesheet.
- **Infinite animations stop when nobody is looking.** An infinite animation
  makes the renderer Compositor produce a frame every vsync even when the
  window is visible but unfocused and nothing on the page changed; on a
  long-running hub that pinned the compositor thread near one core for hours
  while the JavaScript main thread sat at 3% (issue #2599). While the app is
  not the foreground surface — the OS window unfocused, or the document
  hidden — `useIdleAnimationGate` puts `data-window-idle="true"` on the root
  element and one rule in `App.css` pauses them. Pausing keeps the current
  phase, so the state cue (shape, colour, label) is unchanged and nothing
  jumps when the window comes back. The one-shot entrance animations stay
  outside the gate: a toast that fades in while the window is in the
  background would otherwise freeze at zero opacity and never be seen.
  `tests/unit/idle-animation-gate.test.ts` fails if an infinite animation is
  added to the app's own stylesheets that the gate does not cover — in a flat
  rule, in a Tailwind `@theme` token or in a `@utility` at-rule — and
  `tests/integration/ui-shot-idle-animation.steps.mjs` checks in a real
  browser that the rule reaches the animated elements — the Tailwind
  utilities included, since they live in a cascade layer of their own — and
  `scripts/idle-animation-probe.mjs` measures the effect (the compositor's
  frame production goes from ~60 frames per second to none). Third-party
  stylesheets are outside the gate's reach: `@xyflow/react` declares an
  infinite dash animation for an animating edge, and the app never gives an
  edge that class. The **mobile SPA is
  exempt**: it is a separate application served to a phone browser, with its
  own stylesheet and its own lifecycle, and the gate's root attribute belongs
  to the desktop WebView this issue is about.


## Component patterns

### Buttons

- **Primary (desktop forms/dialogs):** one action per decision takes the
  accent-cyan fill — `bg-accent-cyan/80 text-on-accent-cyan border
  border-transparent rounded-md font-medium`, hover `bg-accent-cyan`, pressed
  `bg-accent-blue` — so Save/Create/Apply is the filled control and Cancel is
  bordered. The label token is `on-accent-cyan` in both themes; `text-inverse`
  is the wrong label on a cyan fill (issue #2775). Copy and other supporting
  actions take the secondary treatment. A disabled filled button restyles to
  `bg-bg-card-hover text-text-muted` and has no pointer affordance. Named
  exceptions, and nothing else:
  - **Destructive** primary actions fill with `bg-destructive/80` and
    `text-on-destructive`.
  - **Agent actions** keep violet: `accent-violet-strong` for the label, the
    link and the icon it carries (the icon inherits the label's colour); the
    graphic `accent-violet` is for rings and washes (see
    [Accents](#accents)). Companion's filled controls (Ask, Confirm execution
    and the title-bar pill) rest on `bg-accent-violet/20` and hover on
    `bg-accent-violet/30`, and a disabled Ask takes the neutral pair above.
  - **Low-emphasis calls to action inside a card, banner or settings row** —
    the update prompt's Install & Restart / Restart now / Retry, the remote-access
    Enable button and the diff overlay's Back to Terminals — use the accent
    tint `bg-accent-cyan/10 text-accent-cyan` with a `border-accent-cyan/20`
    hairline (the update prompt and the diff overlay) or `border-accent-cyan/30`
    (the remote-access Enable button). They are secondary to the surface's own
    decision, not the dialog primary.
  - `bg-bg-selection` is a **state** fill for selected rows, menu items and
    active filters ([Menus and list rows](#menus-and-list-rows)); it is never
    the fill of a primary action.
- **Ghost/secondary:** transparent fill, `border-border-strong` hairline,
  `text-text-secondary`; hover raises to `bg-bg-card-hover` +
  `text-text-primary`.
- **Icon buttons:** square hit area, `text-text-secondary` glyph, hover fill
  `bg-bg-card-hover`; never a bare glyph without an `aria-label` and tooltip.
  Give a new one inside a mesh header, a Mesh Channel roster row or a Probe row
  the hover fill `bg-bg-overlay`: those rows hover to `bg-bg-card-hover`
  themselves.
  Compact desktop targets are at least 24 CSS pixels in each dimension; use
  explicit pixel bounds because the desktop root type scale is 13px.
  Resume/Restart stay visible when available; icons may remain compact.
- **Desktop split buttons:** an action half and a menu half share one
  `border-border-strong` frame, a hairline divider and one height, 28px or 24px
  when compact. The focus ring is inset, because the frame clips an outer one.
  Take the classes from
  `src/components/shared/splitButtonStyles.ts`, as Spawn and the pull request
  merge control do.
- **Opens in the browser:** `OpenExternalIcon` (a box with an arrow leaving
  it) is the only mark. Beside a text label it is 12px and `aria-hidden`;
  the words are the accessible name. An icon-only control keeps the 24px
  hit area, tooltip, and `aria-label`. Do not suffix a link with the `↗`
  character. A probe row's title is the open control and does not carry a
  second icon. An empty URL keeps the words and omits the icon.
- **Filled actions (destructive and accent):** the fill and the label are a
  pair, not a colour and a hope — see [Action fills](#action-fills).
  Destructive: `text-on-destructive bg-destructive/80`, `hover:bg-destructive`,
  `active:bg-destructive-strong`. Accent: `text-on-accent-cyan
  bg-accent-cyan/80`, `hover:bg-accent-cyan`, `active:bg-accent-blue`. A
  disabled filled button **restyles** rather than fades
  (`disabled:bg-bg-card-hover disabled:text-text-muted`): the whole-control
  `opacity` fade drops the label to 2.07:1 on the light theme's white
  panel, because it fades the label and the fill together.
- **Mobile:** `.btn-primary` rests at `--accent-rest` (the accent at 80%, the
  same resting strength as `bg-accent-cyan/80`) and presses to `--accent-dim`;
  the Android client's filled button takes the matching `MeshColors.accentRest`
  through `buildmeshButtonColors()`. `.btn-ghost` and the Android outlined
  button keep a **neutral** label (`--text-dim` / `text-secondary`), because
  repeating the accent label down a column flattens the distinction the accent
  draws between a primary action and the rest. A list card's compact spawn
  control is **tonal** (`buildmeshTonalButtonColors()`), so the card's own
  action does not compete with the screen's accent fill. A **form picker** —
  the control that opens a list of choices and shows the one in force — wears
  a text field's surface and hairline with a primary label
  (`buildmeshSelectorColors()` and `buildmeshSelectorBorder`) rather than a
  secondary button's outline. `.chip-btn` is a hairline chip. A disabled
  `.btn-ghost`, `.spawn-menu-item` or `.icon-btn` has no fill and a
  `--text-faint` label; in the amber Circuit Run box the `.btn-ghost` has an
  opaque `--surface` fill instead. Touch targets are ≥ 44×44px — flex-center
  the glyph inside an explicit box, don't pad your way to the size.

### Probe selection controls

Mutually exclusive choice inside a Probe destination renders through one
module — the Probe Choice Strip (`src/components/Probe/ProbeChoiceStrip.tsx`,
ADR-0064) — and what the selection *means* picks its form:

- **Probe View Tabs** switch what the panel shows (in-destination views,
  grouped destinations). Tabs semantics, automatic activation, wrap-around
  arrows with Home/End. The active tab carries the accent recipe —
  `bg-accent-cyan/15 border-accent-cyan/40 text-text-primary` — because
  navigation is the primary act of a Probe; inactive tabs keep a transparent
  border so selection never resizes the strip. Labels render at `text-label`
  because a tab label is a functional label, never microcopy. Items may
  declare a glyph-only presentation (the label becomes the accessible name
  and tooltip); glyph items trail the text items behind a hairline divider.
- **Probe Filter Segments** reshape the data within the current view without
  navigating. Radio semantics in one connected segmented control, and a quiet
  neutral active state (`bg-bg-card text-text-primary`) — a filter never
  wears the navigation accent, because recolouring it as navigation taught
  the user the wrong meaning (the pre-ADR-0064 Pull Requests open/closed
  filter did exactly that).

Callers declare items as data and never write ARIA or selection class lists;
the module owns roles, roving focus, keyboard behavior, painting, hit targets
and narrow-width wrapping, and `ProbeViewTabPanel` owns the panel half of the
tab/panel relationship as the destination's one scrolling body.

### Pills, badges, chips

Status/PR pills are **translucent-fill chips**: 10% status-colour background,
status-colour text, 30% ring (`bg-accent-green/10 text-accent-green ring-1
ring-inset ring-accent-green/30`). Compact variant: `rounded-md` square chip.
Micro-badges (status letters) use `px-1 py-px rounded text-micro`. A pill
never invents a colour outside the status/accent tables.

**Peak hours on a usage meter.** A provider with peak hours gets one row per
group of models, above its meters: the group's name and a chip with the current
rate and the time until it changes. `Peak · 2h 10m` is an amber chip and
`Off-peak · 5h` a neutral one, so the words carry the state without the colour.
The panel itself takes the amber wash (`status-warning-bg`, `status-warning` 30%
border) only while every group is at peak, which is the moment to use that
provider sparingly. One group at peak does not tint the panel: MiniMax's own
models are at full rate 14 hours a day, and a tint that is usually on stops being
read.

The rows, chips and wash are tier 3, at rest because the Usage destination is
about them. They use the warning colour the way the meter's own bar does past
60%: a caution about spending this provider, shown only on the surface the person
opened to decide that. The chip stays amber with one group at peak because it
answers which models to hold off on; it marks a row, not the provider. Outside
the Usage destination, peak hours take no colour and no mark.

**The node title bar is not a diagnostics strip.** Per
[principle 6](#principles), a node header badge is reserved for a condition the
user can act on. `unverified` signal health — hooks installed, nothing observed
yet — is the normal state of a healthy session between turns, so it gets no
badge and no problem-bucket placement; it rides in the status dot's tooltip
instead. Reserve the amber warning glyph for `degraded` signal health,
`unavailable` signal health on a harness that supports live status, and a
genuinely lost conversation. A static lack of live-status support uses quiet
capability disclosure instead of warning treatment. The shared predicate is
`isSignalHealthProblem` in `src/lib/status.ts` — desktop and mobile must both
use it so a node is never badged on one client and sorted as healthy on the
other.

### Node card chrome

The rows a desktop node card may draw above its terminal, measured in
Chromium at the default 13px root:

| Row | Shown when | Height |
|---|---|---|
| Title bar | Always | 28px: 24px controls in a 1px-bordered row |
| Title bar, second line | A narrow title bar has an outcome to name or an agent to resume, or the title bar is below 240px and has a pull request, background windows, an agent to resume or a warning badge | 26px: 24px controls and a 2px gap, and 26px more for each further line that a full one needs |
| Activity tab strip | Several sessions, a utility terminal, or a Circuit Run | 25px: 24px tabs plus a border |
| Semantic-turn banner | The agent is waiting on a decision | about 29px |
| Mesh Setup proposal banner | The card's agent saved a Mesh Setup proposal that is still pending | about 29px |
| Agent page banner | An agent with background windows opened a web page the user has not opened or dismissed | about 33px |
| Background windows offer | An agent's window took focus, the setting is off, and the offer has not been declined | 37–52px |

A card with no tabs therefore has about 30px of chrome, and a card with a
Circuit Run about 55px. `tests/integration/ui-shot-node-review.steps.mjs`
asserts both budgets (32px and 56px) when run with `scripts/ui-shot.mjs`.

- **Selection and attention are separate channels.** The keyboard-focused
  card has a 1px `border-accent-cyan`. A card waiting on a decision has a
  1px `border-status-warning` and a 2px amber edge overlaid on the top of
  its title bar. A focused card that is also waiting shows the accent border
  and the amber edge together. Both cues are static — the status circle
  carries the pulse — so neither costs a frame.
- **Absence takes no space.** No row for a state that has nothing in it: no
  circuit, no PR, nothing to review.
- **A new row must earn its place.** It has to be actionable now, fit no
  existing surface ([principle 7](#principles)), and disappear once it is not
  actionable. Name which in the PR and report the chrome height above the
  terminal before and after.
- **Labels follow width.** Title-bar actions show text only above a named
  `HEADER_TIER_BREAKPOINTS` width; below it they are icons with an
  `aria-label` and tooltip. Width tiers swap text for icons; only the status
  group below may take a line of its own.
- **The name and the outcome come first.** A title bar that cannot hold both the
  node name and what the agent needs from a human moves the second group, the
  outcome chip, background windows, the pull request and **Resume**, to a second
  line: with an outcome or **Resume** below `attentionLabel` (500px), always below
  `statusRow` (240px). An outcome, **Resume**, background windows and a warning
  badge each need 100px of the bar: while they share one line, the labels of the
  other controls show that much later, and each one beyond the first raises the
  500px. A second line that is full wraps, so the outcome keeps its words and no
  control is cut off. The line is actionable, names in text what an icon cannot,
  and leaves with the condition, so the chrome is 28px at rest and 54px while the
  agent waits, or 80px when a card of up to 300px has nearly all of these to
  show. The split panes do not go below 300px, so a card at rest keeps one line
  there.
- **Low-frequency actions yield to the name.** Below `compact` the build actions
  and **Start review or circuit** are the first items of the `⋮` menu, below
  `statusRow` maximize joins them. An action is in the title bar or in the menu,
  never in both. The `⋮` menu and Close stay at every width.
- **One icon size.** The title bar's trailing controls draw one glyph
  size: the build, Review, overflow, maximize and close glyphs are 12px,
  measured in Chromium by the node-header ui-shot steps. Their weights
  differ — a 1px line and a 1.25px line sit side by side — so a glyph
  borrowed from the Probe's 16px icon set carries a raised stroke at this
  size and lands on the 1px line of the window controls instead of reading
  faint. The glyphs are SVGs: a Unicode symbol takes its weight and
  baseline from the font, so it reads heavier than the SVGs around it.
- **Precedent.** A full-width Review circuit panel (43px idle, 58px with a run)
  repeated the title-bar Circuit button, the glyph's orbit ring and the
  Overview tab. Its only new facts, run state and review round, now ride on
  the Overview tab label.

### Sidebar rows

What a node row and a mesh row draw at rest is set by the
[at-rest budgets](#at-rest-budgets): a node row is one line.

A node row carries no mesh tint: the mesh card's colour rail names the mesh.
The selected mesh header and the selected node row have the selection fill, and
the others hover, as [Menus and list rows](#menus-and-list-rows) sets out. The
spawn control is neutral and appears once at rest — on the selected mesh, on an
empty mesh, and on every mesh while none is selected — and on hover or keyboard
focus elsewhere; it keeps its place in the layout while hidden.

A mesh header is one line: colour pill, name, expand chevron, then the tier 1
marks, with the Channel and spawn controls at the trailing edge
([ADR 0079](docs/adr/0079-sidebar-mesh-header-is-one-line.md)). The member
status dots and count are drawn only while the mesh is collapsed; expanded,
the agent rows below carry the same status. A mesh with no agents draws
neither: the missing chevron says so, and while another mesh has agents the
dimmed name and the **Inactive meshes** boundary say it too. The trailing group moves to a
second line only when the name group and it do not fit side by side, so a
name is clipped only when it is wider than the whole row. The spawn control's
hover label grows into spare room; `contain: inline-size` on the actions group
keeps it out of the wrap decision, and `ui-shot-mesh-header.steps.mjs` checks
that the health badge stays where it was while the control is hovered.
The colour pill is both the recolour control and the reorder handle: 4px wide
at rest, 10px with grip dots on hover and keyboard focus.

### Title bar

The bar has one search field: the command field in its centre, which finds
and opens things. Narrowing the grid is a filter, so the name box lives in
the Filters and sort panel with the provider, status and sort controls. The
panel's button is an icon at rest and shows the matching count only while a
filter, a name or a sort is set. **More** holds the utilities that do not fit
the bar (Usage, terminal text size, Settings, Mobile) and nothing else — Probe
destinations are reached from the command field and the Probe's own rail — so
it is absent while those utilities have their own buttons.

### Grid overflow

Cards keep a minimum width, so the grid scrolls sideways when the window or
an open Probe leaves too little room. A side that still hides cards shows a
short static fade to `bg-surface` and a chevron that scrolls that way
(`GridScrollViewport`). The cue is a gradient toggled by a data attribute
from a passive scroll listener: no mask, filter or animation, and no
re-render while scrolling.

### Menus and list rows

- Rows: `w-full text-left px-3 py-1 text-micro`, hover `bg-bg-card-hover`,
  keyboard/active selection `bg-bg-selection` with a `border-l-accent-cyan`
  caret edge (omnibar). Hover paint is CSS-only and must not fight the
  keyboard caret. A selected row takes no hover fill, so it stays stronger than
  a hovered neighbour.
- Section labels inside menus: `text-micro`, uppercase, `text-text-muted`.
- Native-disabled actions in a roving `role="menu"` may stay visible to
  explain unavailable operations, but they are excluded from initial focus
  and arrow/Home/End navigation. If every action is disabled, opening the menu
  must not move focus to a disabled control. Use `useAriaMenu`'s
  `skipDisabled` option, or apply the same enabled-item rule in menus with
  custom nested-menu navigation.

### Modals, sheets, overlays

Desktop: shared `Modal.tsx` — `bg-bg-overlay`, `border-border-subtle`,
`rounded-lg`, `--shadow-md`, `animate-scale-in` entrance. Mobile: bottom
`Sheet` anchored to `#root` so it survives the soft keyboard. Destructive
confirmations go through `ConfirmDialog`, not ad-hoc prompts.

A mobile sheet that offers Cancel ends in one `.sheet-actions` row: Cancel
first ("Back" in a Circuit Run decision), then the primary action, in equal
widths 8px apart; long labels wrap inside their button. Without a primary
action, Cancel fills the row. The row stays below the scrolling body, which
holds everything else in the sheet, so Cancel stays in reach under a long list.
Two sheets have no Cancel, a mesh's More actions and the terminal's Compose; a
tap on the backdrop or Escape dismisses them. Labelled fields, as in Start review
and a Circuit Run decision, go in a `.sheet-form` column: 12px between its parts
and 6px between a label and its control.

Keep a viewport gutter around dialogs. Long dialogs need a bounded height,
a non-scrolling title/close row, and one explicitly owned body scroller.
Tab order includes visible, enabled, non-inert controls only; an unsaved-edit
confirmation owns its own keyboard sequence. Destructive confirmations place
initial focus on Cancel.

Settings uses a vertical tablist with automatic selection: one tab stop,
wrapping Up/Down, Home/End boundaries and labelled tab/panel ID relationships.
Tab enters the selected panel; inactive panels stay mounted to retain drafts.
It is a fixed-shell dialog, not a content-sized one: each tab shares the same
outer width and height (85vh, bounded by the viewport gutter), the title row
and vertical tab rail stay put, and the active pane scrolls inside the single
body scroller with a stable scrollbar gutter. The tallest pane sets the shell
size; choosing another tab reveals its content without resizing or
re-centring the dialog. `tests/e2e/navigation-matrix-verify-smoke.spec.ts`
checks the shell bounds and chrome positions at 1440x900 and 900x600.

### Inputs

`bg-bg-input`, `border-border-default`; focus moves the border to
`border-active` (an outline on top would double up). Placeholder:
`text-text-muted`. Mobile `.field` additionally uses 16px text (iOS
auto-zoom) and a 10px radius; disabled, it takes `--surface-3`, `--border` and
`--text-faint` text and does not fade.

### Mesh Channel

Mesh Channel is the one conversational surface, and it follows the same colour
contract as the rest of the app rather than a chat product's palette:

- **Identity is the Mesh colour.** Node avatars are the Mesh colour at 22%
  with primary text, and the header carries the Mesh's rail. Avatars are never
  cyan: cyan in the roster means a node is working.
- **Amber is the only loud thing.** An open question is an amber-washed card
  (10% fill, 30% border) and the header's "needs you" count is an amber chip.
  A question that has been answered, or whose node moved on, drops to a
  neutral border. A listed answer is a neutral button that drafts a reply;
  it does not send, because a keystroke into a terminal is not proof the
  harness took the answer.
- **Events are shaped, not coloured.** A pull request is a card on `bg-card`
  whose state is a chip: green for merged, neutral for open, draft and closed.
  Status changes and Circuit Runs are single metadata-size lines with the
  status glyph; four or more in a row fold into one.
- **The pull request filter is a quiet pair.** **This Mesh** (the default) and
  **Whole repository** are two pressed-state buttons in the recap range's
  neutral style, pushed to the end of the tab row and wrapping under it in a
  narrow chat. They appear once the Channel holds a pull request, and carry no
  count or status colour. A Pull requests tab they empty names **Whole
  repository**.
- **A Companion action is a card with one state chip.** While it waits for
  the user it takes the question's amber wash and carries the only filled
  button in the feed, **Confirm**, beside a bordered **Cancel**; the draft
  (title and body, or recipients and text) is shown in full as plain text.
  Once decided it drops to `bg-card` with a neutral border: green chip for
  done, amber for partly done or interrupted, the error status colour for
  failed, neutral for cancelled and not run. The result replaces the draft,
  which folds into a disclosure.
- **Links are underlined primary text**, not cyan, so a long agent report does
  not read as a wall of accent. In-app links from Companion stay violet.
- **Images are bordered thumbnails** no taller than 320px and no wider than the
  message, so the narrow chat width never scrolls sideways. The full-size view
  and the read-only file preview open in the shared Modal; the preview marks
  the referenced line with `bg-selection`. A file that is missing, too large or
  not an image is a muted `text-meta` note in place of the thumbnail.
- **Message text is a functional label** (`text-label`); names, times and
  activity lines are `text-meta` and `text-micro`. Styles for Markdown an
  agent wrote live in the `.chat-markdown` block in `src/App.css`.
- **The Team list is a `@container` child**: it shows from a 56rem chat
  column and is otherwise hidden, so the conversation never drops below a
  readable measure.
- **A send never disappears behind a filter.** Sending from **Needs you** or
  **Pull requests** switches to the recipient's member view when there is one
  recipient, or to **Activity** for a fan-out. A view that already shows the
  sent message stays put. This rule is the same for every send, so the sent
  message and its reply stay in front of the user.
- **Drafted answers treat tags as literal text.** An answer choice containing
  another node's `@name` is escaped in the draft and unescaped on delivery, so
  only the node whose question card offered the choice is addressed. The
  composer still shows the explicit `\@` escape while drafting.
- **Unread belongs to a member.** Each Team row carries a neutral unread count
  (never amber, which stays reserved for attention); counts clear when that
  member's conversation is read, while the sidebar dot stands for the Mesh-wide
  count. Read markers are per device and persist with the room.
- **Replies quote questions.** The reply to a question card carries a quiet
  **In reply to** quote that names the asking node and jumps back to the
  question card. This is lightweight quoting, not separate threads; quotes use
  neutral borders and text so they never compete with an open question's amber.
- **Terminal members are quiet.** A terminal row is muted, marked **Terminal**,
  has no conversation/message button, and says in its tooltip and
  screen-reader text that it cannot receive messages. Only its open-terminal
  control stays interactive. All interactive controls in the roster and feed
  keep the 24px minimum hit target.

### Uplink

The Uplink replaces the terminal inside a node card, and the whole screen on a
phone, with the same agent as a conversation. See
[uplink.md](docs/development/uplink.md).

- **It reads the same for every harness.** A prompt is a neutral bubble on the
  right, a reply is plain text across the column, and a run of steps is one
  bordered line such as "Edited 2 files, ran 1 command". Steps, diffs and inputs
  open on request. No harness has its own colour or layout here.
- **The request is the only amber.** It sits above the message box with the
  answers it can take and **Answer in Terminal**. The card's semantic-turn banner
  is hidden while the Uplink shows, so a request has one carrier.
- **Out of sync is one strip at the top of the pane** with **Switch to
  Terminal**. It is never a modal, a toast, a sidebar mark or a disabled control.
- **The toggle is one title-bar button** that names the other view. It has text
  above its `HEADER_TIER_BREAKPOINTS` width and an icon below it. It adds no row.
  Placement: it is the way to act on this agent (act-now and moment), it is an
  action and not a mark (base rate), nothing else on the card switches views (one
  carrier), and without it the terminal is the only way in (subtraction).
- **The `/` menu opens above the message box** and holds only what the agent
  reported, grouped by where it comes from. Its last row opens the agent's own
  menu. It is on demand: the placeholder names it, and only a phone has a button.
- **The terminal panel takes the lower 45% of the card**, on one bar with the
  command and **Close**. It appears for a command that may need it and leaves
  with the next prompt, so it is never resting chrome.
- **The tier is on demand.** The node's menu says when a harness is terminal
  only. Nothing at rest marks it.
- **On a phone** the message box stays pinned, every control is 44px (48dp on
  Android), and **Terminal** is always in the bar.

### Relay

Relay is the fleet view: one column beside the Mesh sidebar, holding the
Needs You and stalled lines, the working count, the timeline and the composer.
The sidebar is the only Mesh list. Finished work appears in the timeline and, after an absence, in the briefing; an
open question is also pinned above it, with its actions, until it is answered.
The Probe panel opens beside Relay as it does beside the workspace.

- **The title bar cue is a count, nothing else.** The Shell Mode switch is one
  **Relay** toggle from 1200px, and an icon toggle below that (widths scale with the
  interface text size, like the other title bar tiers). When nodes are waiting it shows one amber
  number beside **Relay**; when none are, it shows nothing. No dot, pulse or
  second colour for stalled nodes.
- **Amber means waiting on you, with one glyph.** Everything that waits on the
  person carries the `awaiting_input` status glyph in amber, the mark the
  sidebar draws for the same node: the Needs You line, and the timeline row on
  an amber wash. No other Relay event uses that glyph, including a finished run,
  whose `ready` status shares the shape in the sidebar. Once answered, the row
  keeps its place with a neutral tick.
- **An icon names the event, not the node.** Every timeline row has one icon in
  one column, from `RelayIcon`: waiting, answered, failed, merged, pull request
  opened and closed, issue opened and closed, Circuit, update, from you,
  Companion. The icon sits beside the text it describes. An
  update is the normal row, so its icon is a small dot and the other events
  stand out. Amber and red are the only status colours for attention; merged is
  green, and the rest are neutral. GitHub activity rows and their filter are
  tier 3: neutral, never counted as unread. There are no initials.
- **One row shape.** Time, source, icon, then what happened in words that read
  without the icon (**Merged**, **Needs you:**, **Stopped:**). The source is a
  fixed column when Relay is wide and sits above the text when it is narrow. It
  is the node name in semibold `text-label` with its Mesh in `text-meta`: below
  the name when Relay is wide, beside it when it is narrow and both fit.
- **A run names its source once.** Rows that follow each other from one source
  share an unbroken rail and draw the source on the first row. It is drawn again,
  without breaking the rail, after ten minutes and on a question, a blocked run
  or a failure, answered or not. A new source or a day divider starts a new run. A screen reader hears that the source is the same.
- **The first sentence leads.** Message text is `text-label` in a column of at
  most 110ch. Its first sentence is `text-primary` and the rest `text-secondary`;
  an open question is `text-primary` throughout.
  A table reads as `name: value` phrases until the message is opened.
- **Names are links; numbers are not names.** Mesh and node names open what they
  name wherever Relay draws them. A Circuit Run is described by its Circuit, its
  work and its outcome; its number appears only in a tooltip.
- **Long text is cut to three lines.** Selecting it opens the message in place, and
  **Full messages** opens all of them.
- **Stalled is neutral.** A stalled line has a neutral border and a text label
  (**Quiet** or **Error loop**). It is not red: nothing has failed yet.
- **Urgent lines are one line.** Each Needs You or stalled entry is a single
  wrapping row: name, chip, the text cut to fit with the whole of it in the
  tooltip, then its actions. The pinned area takes at most 40% of the height of
  the column and scrolls inside it.
- **The briefing is for coming back.** It appears only after an absence, on
  `bg-surface` between the urgent lines and the timeline: failed, finished, still
  going, then one line that counts older nodes. Each entry is one row: name, first
  lines of its last message, time, actions. It replaces the working line while
  open, may take the pinned area to 65% of the column, and folds to one line. The
  timeline is never collapsed for it. Placement: a finished node is tier 1 when it
  asks something and tier 2 otherwise, so nothing in the briefing uses the warning
  colour, and only a failure uses the error colour. It is drawn at the
  moment of return; at rest, with the person present, it is not drawn. The
  timeline holds the same messages but not who has stopped, and without the
  briefing the person opens each node to find out. The folded line is the undo for
  a fold and goes after 30 minutes. **Finished:** in the timeline uses
  `status-success-strong`; it states an outcome, as **Merged** does.
- **Working is a count.** Working is the normal state, so at rest it is one
  line. Opened, it lists each node and Circuit Run with its last report and for
  how long.
- **Open pull requests are a count.** They are tier 2, so at rest they are one
  neutral line, with how many are ready to merge; without any, nothing is drawn. The
  GitHub filter opens the list, because that is where the person looks for them,
  and the pinned area may then take 65% of the column. The state is words in neutral text:
  a failed check belongs to the pull request's own agent first. The ready ones are
  first and heavier. Confirming a merge is the only green control.
- **Every row says where it came from.** Cards, working lines and timeline runs
  name the Mesh and node in text. The Mesh colour tints the rail beside the label
  but never carries the identity alone. The rail is violet for Companion and
  neutral for the person's own messages.
- **Reply is a row's own action.** It appears at the right of a timeline row on
  hover or keyboard focus, in space kept for it so that the text does not move,
  and stays in view while a long message scrolls. It adds the row's node to the
  composer and keeps the draft. Rows without a node that can answer have none.
- **Answers draft, they do not send.** An offered answer and **Ask Companion to
  diagnose** fill the composer. The hint under the composer always names the
  destination before the user presses Send.
- **Nothing empty is drawn.** A Needs You line and a stalled line differ by
  shape and chip, not by a header. A group appears only when it has rows, and
  there is no working line when nothing works. The composer's
  destination line appears once there is a draft. The empty stream is one
  short explanation.
- **Zoom follows what is on screen.** The title bar Zoom control sizes
  terminal text in Workspace and interface text in Relay.

### Banners and toasts

Banner = inline strip at the top of a region; toast = floating card above
content. A banner is for a [tier 1](#attention-tiers) condition and holds its
action; a setting the person turned on is tier 4 and takes a title-bar mark.
Both take their colours from the status tokens: a 15% status-colour
wash, status-colour text, ~25–35% status-colour border. No bespoke warning
orange or success green hexes. A banner that reports no status and only
offers a route, such as the Mesh Setup proposal banner on a node card, takes
the accent tint instead: `bg-accent-cyan/10` with a `border-accent-cyan/30`
hairline and primary text. The one carve-out: a **toast floats over
scrolling content**, so it composites the wash onto a solid `bg-card` base
rather than onto transparency (`--surface-2` + status text/border on
mobile).

On desktop the toast stack sits at `z-[45]`. An overlay drawn inside a
terminal, or a view that fills the workspace such as the circuit editor, goes
at `z-40` or below, so a toast shows over it. A modal, the Command Omnibar, a
title-bar popover or a menu portaled to `body` goes at `z-50` or above, so a
toast never covers it.

### Terminal

xterm.js takes literal values from `terminalConfig.ts`, which mirrors the
tokens: dark `#0a0a0e` / `#e2e8f0` / cyan cursor; light `#fafafa` /
`#0f172a` / cyan-600 cursor. The mobile browser terminal uses the same
`terminalThemeFor()` palettes, and the Android terminal bundle mirrors the same
dark and light values through its `buildmeshTheme` bridge rather than keeping
its own copy.
Font: JetBrains Mono at 500 weight; desktop size is user-adjustable 8–18px
(default 10), mobile fixed 13px.

### Third-party surfaces

A vendored UI library that styles its own chrome ships light-mode
literals. The Circuits canvas is the current case: React Flow's zoom
Controls and attribution pill default to `#fefefe` buttons and a
`rgba(255,255,255,.5)` pill, which read as white boxes on the dark canvas
(issue #2460).

Theme them through the library's own custom properties rather than by
overriding its class selectors — React Flow exposes `--xy-*` properties
(`--xy-controls-button-background-color`, `--xy-controls-button-color`,
`--xy-controls-button-border-color`, `--xy-controls-box-shadow`,
`--xy-attribution-background-color`, …) and resolves them itself, so the
Control icon glyph (`fill: currentColor`) follows the button colour. Point
them at tokens (`var(--color-bg-card)`, `var(--color-text-secondary)`,
`var(--color-border-default)`, `var(--shadow-md)`) on the flow root, so
`[data-theme="light"]` re-points the token and both themes follow. Values
upstream hard-codes rather than exposes — the attribution link is `#999`,
~2.6:1 on a light card — still need a scoped rule in the component's own
stylesheet. Selector overrides lose to the vendored stylesheet on
specificity and import order; custom properties don't.

## Accessibility

- WCAG AA (4.5:1) is the floor for body text; 3:1 for non-text UI
  (focus rings, borders that carry meaning). The 4.5:1 floor is measured for
  the covered compositions listed below. The 3:1 non-text floor is asserted for
  two cases: the browser phone client's status glyphs in the light theme
  (`tests/unit/mobile-tokens-contrast.test.ts`), and the Mesh colour picker's
  selection ring and checkmark (`tests/unit/mesh-color-picker.test.tsx`). No
  check measures a 1px hairline. A hairline, or a graphic that no check names,
  rests on review, including a rendered or native pass where it matters.
- Text can be enlarged by the user without breaking the layout: the interface
  text setting scales the type tokens from 100% to 150% (`TEXT_SCALE_MAX` in
  `src/lib/textScale.ts`) while `rem`, spacing and control sizes stay put, and
  the text-density setting picks which type ladder renders (13px functional
  labels, or Compact's 11px ones). 150% is the shipped ceiling, chosen because
  the dense chrome clips rather than reflows past it; the mobile SPA and the
  Android client have their own scales. **Native window zoom at 200% is not
  claimed**: no test or rendered audit establishes it, so it stays unverified
  until one does.
- Some of the contract is executable, and each check is only as wide as it
  says. **Token checks** — `tests/unit/theme-tokens-contrast.test.ts` and
  `tests/unit/theme-tokens-light-contrast.test.ts` recompute contrast from
  the CSS and fail the build if a token regresses; a static list in the same
  test pins load-bearing text to `text-secondary`. Token-only checks compare a
  foreground with a *neutral* surface, so they do not measure a composed one:
  `tests/unit/review-label-contrast.test.ts` recomposes the Mesh-tinted node
  header (the Mesh colour at 8% over the card, then the hover wash) and
  measures the Review label, the automation chip, the resume glyph, the review
  dialog's primary action and the other violet-text surfaces against it, in
  both themes, over the palette and the corners of the RGB cube (issue #2737).
  The violet labels that live outside the node header — the Agent History
  worktree name and the Circuits join-category label — are measured on their
  own surfaces, the card's accent stripe included (issue #2745). The other
  three Circuits category labels (trigger, action, gate) are measured on the
  same five surfaces, with their `-strong` text steps asserted to pass where
  the graphic accents fail in the light theme (issue #2781).
  The same suite measures the Probe header's Mesh wash over the app backing
  surface, reading the text tokens and wash alpha
  from the component source (issue #2791).
  The mobile mirror is
  checked by `tests/unit/mobile-tokens-contrast.test.ts` for AA on mobile
  surfaces; equality with desktop token values is a design convention. In the
  light theme the same file finds every hued text colour in `src/mobile/` (the
  stylesheet's `color` declarations and the inline ones, except in
  `ErrorBoundary.tsx`, which paints its own dark palette) and measures it on
  every surface and wash, and it measures each status word, status glyph and
  file-diff letter as rendered.
  `tests/unit/diff-status-contrast.test.ts` recomposes the renamed diff-status
  badge's violet wash and measures the letter at the 4.5:1 text floor in both
  themes, while also checking the mobile and native mirrors of the violet step
  (issue #2742).
  The native client's mirror is recomputed the same way by
  `tests/unit/android-token-mirror.test.ts`: the Material colour roles against
  the dark tokens in `src/App.css`, the status alphas against
  `src/mobile/styles.css`, the type scale against the mobile scale above, and
  the status vocabulary against the table generated from `STATUS_CONFIG`.
- A filled action button is a composed surface too, so its label is measured
  against the fill composited over the surface the button actually sits on.
  `tests/unit/action-button-contrast.test.ts` lists filled buttons with their
  surfaces, reads each one's own class list and recomposes the translucent
  resting fill over the dialog and settings panels, an entry card, the flat
  panel surface, the app background, the Mesh Channel composer, and the amber
  washes of the discard banners, a waiting action card and Relay's busy
  prompt. It asserts 4.5:1 for the enabled label in the normal, hover and
  pressed states of both themes (issue #2775). No listed button may fade when
  disabled; the neutral disabled fill and label are held to the same ratio,
  and the Mesh Channel and Relay actions must name both. Listed or not, every
  accent-filled button in `src/components/` must rest at 80%, turn solid on
  hover and `accent-blue` when pressed. The pre-fix recipe — white on
  `status-error`, white on `accent-cyan` — is measured in the same file and
  asserted to FAIL, so the check cannot pass for the wrong reason.
  `tests/e2e/primary-action-states-verify-smoke.spec.ts` reads the painted
  states of the Mesh Channel and Relay actions in a browser, in both themes.
- **Coverage limits.** What the checks above do *not* establish: a token pair
  measured against a neutral surface is not a measurement of a composed
  component (a Mesh tint, a wash, a gradient, or a translucent fill over an
  unknown panel); text measured in jsdom is not a rendered-browser
  measurement; and the native webview, OS text scaling, the Windows and macOS
  renderers, and the phone's own rendering sit outside every jsdom test. A
  passing suite means "no covered composition regressed", not "every screen is
  AA". A surface the suites do not cover needs a rendered or native check
  before a claim about it can be made; named browser scenarios live in
  `scripts/ui-shot-scenarios.mjs`, and the top-level mock navigation matrix
  lives in `tests/e2e/navigation-matrix-verify-smoke.spec.ts`. Rendered
  evidence is gathered
  with the UI verification skill (`.claude/skills/verify-ui/SKILL.md`) and
  recorded in the change's evidence, never inferred from a green suite.
- `scripts/check-agent-diff.mjs` flags new bare radius classes in components;
  justified exceptions use an `allow-bare-rounded` marker.
- Keyboard focus is always visible: 1.5px accent-cyan outline on button-like
  elements, focus border on inputs.
- Pane dividers are keyboard controls, not decoration. The shared
  `Separator` primitive (`src/components/shared/Separator.tsx`) owns that
  contract — role, orientation, accessible name, the current/min/max
  values, the tab stop, the accent focus ring and the arrow-key map — and
  the call site owns the size, its bounds and its persistence. A divider
  takes the pointer over 10px, however thin its line is. One Tailwind
  v4 trap to keep in mind when you write the ring yourself: `outline-none`
  sets `--tw-outline-style: none` on the element, so `focus-visible:outline-2`
  alone resolves to `outline-style: none` and the ring does not paint. Pair
  it with `focus-visible:outline-solid`. The app's own
  `[role='separator']:focus-visible` rule in `App.css` does not reach it
  either — that rule sits in the `base` layer, and Tailwind's `utilities`
  layer (where `outline-none` lives) is applied after it.
- Colour is never the only signal, but each surface promises a different
  thing, and the promise is not "status text is always visible". The title-bar
  glyph is `role="img"` with the status name as its accessible name and the
  status detail as its tooltip (`src/components/shared/NodeStatusGlyph.tsx`);
  it paints no visible status text. The actionable-outcome chip beside it
  paints its label at every width; below
  `HEADER_TIER_BREAKPOINTS.attentionLabel` (500px) it has a line of its own. Status **text** is
  rendered in the Agent History rows (the status label as text,
  `src/components/Probe/AgentHistoryTab.tsx`) and in the Activity tab list,
  which prints the status words. The Activity tab strip, the sidebar and the
  mesh summary use the glyph or the dot, with the status named in a tooltip. The circle's shape (solid,
  hollow, dashed, slashed, half-filled, ringed dot, thin, cross) carries its
  own meaning so a reader who cannot rely on colour can still tell them apart.

  The mesh colour picker is the same rule one level down: the selected
  swatch carries a **checkmark** as well as a ring, so the selection does
  not depend on the ring's hue. The ring is `ring-text-primary` with a
  `ring-offset-bg-overlay` gap — the theme-aware step, because a white ring
  on the light theme's white dialog was invisible (issue #2775) — and the
  checkmark's ink is picked for contrast against the swatch itself
  (`swatchInk` in `src/lib/meshColors.ts`), so a very light custom colour
  still shows it. Keyboard focus stays a separate state: the app-wide
  `:focus-visible` outline, which is a different shape and a different
  colour from the selection ring.

  The actual shape+colour collision set in `STATUS_CONFIG` is exactly two
  pairs, both deliberate:
  - `pending` and `spawning` — the same "starting" state mirrored from
    two code paths; same dashed ring, same muted colour. They read
    identically wherever only the glyph or the dot is shown — the title bar,
    the tab strip and the sidebar — and share their label ("Starting…") in
    the places that paint status text, Agent History and the Activity tab
    list. That is by design.
  - `completed` and `ready` — pre-existing ✓/green grouping; both render
    the green ringed dot. Status text is painted in the same places, so the
    collision is bounded to this one pair.

  Every other pair must differ in either shape or colour. A test in
  `tests/unit/node-status-glyph.test.tsx` guards that a future change
  does not introduce a third such pair. `idle` and `running` differ in
  both: a neutral hollow ring against a cyan solid circle.

## Mobile token mapping

Mobile CSS predates the desktop token names, so `src/mobile/styles.css` keeps
its shorthand names but holds the **same values** as the desktop dark theme:

| Mobile var | Desktop token |
|---|---|
| `--bg` | `bg-base` |
| `--surface` / `--surface-2` / `--surface-3` | `bg-surface` / `bg-card` / `bg-card-hover` |
| `--border` / `--border-strong` | `border-default` / `border-strong` |
| `--text` / `--text-dim` / `--text-faint` | `text-primary` / `text-secondary` / `text-muted` |
| `--accent` / `--accent-dim` / `--on-accent` | `accent-cyan` / `accent-blue` / `text-inverse` |
| `--accent-rest` | `accent-cyan` at 80% — the desktop's resting filled-action strength |
| `--green` / `--amber` / `--red` / `--violet` | `accent-green` / `accent-amber` / `accent-red` / `accent-violet` |
| `--accent-strong` / `--green-strong` / `--amber-strong` / `--red-strong` / `--violet-strong` | `accent-cyan-strong` / `status-success-strong` / `status-warning-strong` / `status-error-strong` / `accent-violet-strong` — the hue **as text** |
| `--green-dim` / `--amber-dim` / `--red-dim` / `--violet-dim` / `--violet-strong-dim` / `--accent-glow` | 15% alpha variants of the same hues (the desktop diff-fill / `accent-*-dim` convention) |
| `--amber-wash` / `--amber-wash-border` | `status-warning-bg` / `status-warning` at 30% — peak hours on a usage card |
| `--amber-border` / `--red-border` / `--attention-ring` | 25% status borders; 40% needs-attention ring |
| `--mobile-type-body` / `--mobile-type-card-title` / `--mobile-type-text-field` | Mobile scale 13 / 15 / 16px, mirrored by Android `MeshTypeScale` |
| `--mobile-type-metadata` / `--mobile-type-metadata-small` / `--mobile-type-micro-label` | 12 / 11 / 10px, mirrored by Android `MeshTypeScale` |

Retune a colour in both files in the same change.

Text in one of these hues always uses the `-strong` step; glyphs, borders,
meters and washes keep the graphic step. An element that holds both text and a
`currentColor` icon counts as text.

## Mobile patterns

Both phone clients — the browser client (`src/mobile/`) and the native
Android client (`android/`) — implement one IA. The phone has one home list,
**Agents**, and three bottom destinations: Agents · Capture · Usage. Android has
a fourth, Relay, after Agents, with an amber count of what needs you. Capture is
the one thing the phone creates, so its button carries the bar's only accent
fill (the browser's `.mobile-nav-plus` pill and Android's 44×26dp accent pill
in the bottom bar or rail); the current destination is a tonal fill with
primary text. Settings is a step reached from the home app bar's gear action,
with Back returning to Agents, not a destination. There is no floating
action button on either client.

- **Summary strip.** Three counts — Need you, Running, All — in one surface
  with dividers. Each is a toggle that filters the list below; the selected
  one has a tonal fill and an accent underline. Above 105% text in the browser
  and 110% on Android, every segment stacks its count over its label, so
  three-digit counts fit at 360px and 150%. There is no separate overview
  screen whose tiles navigate to a filtered list.
- **Order.** A search field follows the strip. Attention comes first:
  `Check these first` problems (red), `Circuit Runs need you` (amber), then
  the `Waiting for input` deck. Each mesh follows. A node shown in an attention
  section is not repeated under its mesh; a search or the Running filter lists
  plain rows under their mesh instead. Android keeps a paired Circuit group as
  one bracketed row under its mesh and leaves its members out of the attention
  sections and deck; the Need you filter keeps that mesh section visible so
  the bracket is not hidden.
- **Side edges.** In the browser the Agents list's 8px side padding is the one
  inset: headings, cards, node rows, the search field and notes start and end
  on it and add none of their own.
- **Mesh heading.** The mesh's own colour as a 4px swatch, its name, one
  tonal **New agent** split button and a More button. Everything else for the
  mesh is in the shared More sheet: `New blank node` (when a terminal launch
  is available), pull requests, archive, GitHub Issues, plus Android's
  `Channel`. An action appears in one place; the wide Android split pane uses
  the same sheet. On Android the spawn button shows only its **+** in a list
  narrower than 480dp, so the mesh name keeps the row.
- **Node row.** Leads with the status mark the desktop draws for that status
  (`StatusGlyph`, the same shapes as `NodeStatusGlyph`); the second line says
  the status in words, then the branch. The mesh name appears only on rows
  listed outside their mesh's section. The provider mark trails: a 16px glyph
  on the provider's colour chip, from `src/lib/brandRegistry.tsx`. Android reads
  drawables generated from that registry.
- **Uplink.** An agent whose harness has one opens in the [Uplink](#uplink);
  **Details** leads to the screen below.
- **Node detail.** The app bar names the agent once, with its status beneath.
  A waiting request (`Agent request`, suggested answers) comes first; otherwise
  the "Right now" glance leads. In the browser agent controls follow, then the
  actions; Android puts the actions first, because opening the terminal is what
  the screen is most often for. The primary `Open terminal` takes a full row,
  secondary buttons share the next, and Circuit run and pull request panels
  follow. On Android a Circuit run that needs you moves up beside the request. The reply composer is pinned
  under the scrolling page with one accent-filled Send button; when the agent
  is busy or the screen is not accepting a reply, the composer stays visible
  and disabled with the copy "Available when Ready". When the node says
  that its process has ended, the copy names the way on instead: "Resume the
  agent to reply", "Restart the agent to reply", or "Start it on the desktop"
  when the phone offers neither control.
- **Terminal without a process.** A banner in the warning colours says "This
  agent's process is not running." and holds `Resume agent` or `Restart agent`,
  or adds "Start it on the desktop." where the desktop offers a start. Until a
  starting agent has a process, it says "This agent's process is not running
  yet." in the neutral colours and holds no button, because a start needs
  nothing from the person. The banner is drawn above the terminal and, because
  the Compose sheet covers that place, in the sheet above Insert and Send, which
  are disabled. The composed text stays.
- **Buttons.** One accent-filled primary per region: the screen's main action,
  plus Send in a pinned reply composer. It rests at `--accent-rest` and presses
  deeper, as the desktop's does. Secondary buttons (`btn-ghost` / tonal
  Compose buttons) are a tonal fill (`--surface-2`) with a hairline border and
  a neutral label; the compact **New agent** spawn control on a mesh heading is
  tonal for the same reason, because the Capture destination carries the bar's
  one accent fill. On Android so is every button a list repeats on each row.
- **Icons.** `src/mobile/icons.tsx`: one 24-unit stroke set in `currentColor`.
  New icons come from it: Unicode symbols change weight and baseline with the
  platform font. A few older screens (the changes, archive and terminal
  screens) still use symbol glyphs and move over as they are touched.
- **Radius.** `--radius-control` 8px, `--radius-card` 10px, `--radius-sheet`
  12px; use the token.
- **Type tokens.** `src/mobile/styles.css` declares `--mobile-type-body`
  (13px), `--mobile-type-card-title` (15px), `--mobile-type-text-field`
  (16px), `--mobile-type-metadata` (12px),
  `--mobile-type-metadata-small` (11px) and `--mobile-type-micro-label`
  (10px). Stylesheet rules scale them by `--mobile-text-scale`, and
  `src/mobile/textSize.ts` maps on-scale sizes to the same tokens (off-scale
  literals stay px). Android mirrors the same scale in `MeshTypeScale`.
  `tests/unit/mobile-type-tokens.test.ts` pins the tokens to this section and
  to `MeshTypeScale`.

### Mobile component vocabulary

Both clients use the same named parts, and both spell list states with the
same copy:

| Part | Browser | Android |
|---|---|---|
| Node row | `components/nodeList/NodeRow.tsx` | `NodeRow` (`WorkList.kt`) |
| Card | `.card` | `Card` with `MeshColors.card` |
| Section heading | `components/nodeList/SectionHeading.tsx` | `SectionHeading` (`Components.kt`) |
| Empty state | `CenterNote` (`ui.tsx`) | `CenterNote` (`Components.kt`) |
| Summary strip | `OverviewSummary` | `SummaryStrip` (`Components.kt`) |
| Attention deck | `components/nodeList/AttentionDeck.tsx` | `AttentionDeck` (`AttentionDeck.kt`) |
| Sheet | `Sheet`, `SpawnMenuSheet`, `MeshActionsSheet` | `ModalBottomSheet`, `LaunchMenuSheet`, `MeshActionsSheet` |
| Capture | `CaptureIdea` inside the Agents shell | `TaskScreen` |

Titled `CenterNote` copy is shared across the list states:

| State | Title | Body |
|---|---|---|
| No meshes | `No meshes yet` | `Add a repository in the desktop app and its meshes appear here.` |
| Need you, calm | `Nothing needs you right now` | `New requests and problems appear here as they arrive.` |
| Search/filter no match | `No agents match` | `Try another search or filter.` |
| Issues none | `No open issues` | Browser: `This mesh has no open GitHub issues.` Android, and the browser with an older desktop: `This mesh has no open GitHub issues, or no GitHub remote.` |
| Issues without a GitHub remote (browser) | `No GitHub remote` | `Issues need a repository whose origin remote is on GitHub.` |
| Issue filter no match | `No matches` | `Try another filter.` |
| Changes clean | `No changes` | `The working tree is clean.` |
| Archive none | `No discoverable nodes` | `This mesh has no archived nodes.` |
| Archive search no match | `No matches` | `Try another search.` |
| Usage none | `No usage meters available` | `Enable providers and sign in on the desktop.` |
| Usage failed | `Could not load usage` | Browser: `Tap Refresh to try again.` Android: `Pull down or tap the refresh icon to try again.` |

Client-specific states stay named here rather than growing a second IA:

- **Android wide window.** At 600dp and wider the bottom bar becomes a rail
  and Agents shows `MeshDirectory` beside `AgentsHome`. The directory opens on
  `All meshes`, so what needs you is on the first screen, and a mesh narrows
  the list beside it. From 840dp, or across a half-opened fold, an opened agent
  keeps the agent list beside it. A pane ends at the fold's hinge. Text and form
  columns stop at 760dp.
- **Android short window.** A phone held sideways has less than 480dp of
  height. The app bar is 48dp and gives way to the keyboard, controls that
  would stack share one scrolling row, a composer keeps Send beside its field,
  and content stays clear of the camera cutout. Relay moves what needs you
  beside its timeline instead of above it.
- **Android terminal keys.** An upright phone shows them in two rows, so the
  arrows and Enter need no scroll; a short window or an open keyboard gets one
  scrolling row. The terminal has no toolbar of its own: Copy text, text size
  and Reconnect are in the app bar's menu.
- **Android long press.** Holding an agent row opens its next steps (terminal,
  changes, pull request, copy branch name, close). Each has a
  counterpart on the agent's own screen, where the branch name is selectable text.
- **Android stale workspace.** When the desktop cannot be reached, the app bar's
  second line says `Desktop unreachable · updated 3m ago` in amber,
  or `Unreachable · 3m ago` where that does not fit. It stays after the error notice is dismissed and clears on the next read. With nothing
  read yet, the list says `Your desktop is not answering`, or
  `Your agents could not be loaded` when the desktop refused, instead of
  `No meshes yet`.
- **Android Circuit pairing.** A paired Circuit group is drawn with a bracket
  and opens its agents individually; the browser lists those agents as
  ordinary rows.
- **Android-only node action.** Node detail keeps `Create pull request`
  beside `Review changes`; the browser's node pull request panel is
  read-only. Android's `Channel` mesh chat is also reached from the More
  sheet.
- **Android Capture.** Capture includes dictation, saved prompts, **Save as
  prompt**, and a launch configuration picker; the browser Capture uses the
  same prompt and mesh fields without native speech.
- **Android Prompts.** The prompt library is a step opened from Capture or a
  mesh's More sheet, not a destination. Each card carries the shared spawn split
  button and one actions menu. The browser fills Capture from a picker sheet instead.
- **Browser focus banner.** Opening a mesh from Jump or a deep link shows the
  temporary `MeshFocusBanner` above the filtered home list; Android Jump
  clears focus and returns to the unified home.

`accent-violet-strong` maps to `--violet-strong` and `--violet-strong-dim` in
the mobile stylesheet and to `MeshColors.violetStrong` / `violetStrongDim` in
the native client, because the renamed diff-status letter is text. Other
desktop-only tokens (the caption and macOS chrome palettes) remain unmapped.

## Rules for contributors

1. Use a token or a shared utility. If none fits, add a token in the same PR
   and document it here — don't inline a one-off hex.
2. No hardcoded hex/rgba colours in components. Exceptions are exactly the
   mirror files listed at the top of this document (xterm palette,
   `STATUS_CONFIG.hex`, mesh palette, OS-caption palettes), each of which
   comments what it mirrors.
3. No text below 10px, no new font families, no new border colours.
4. Status and diff colours come from `src/lib/status.ts`, and in the browser
   phone client from `src/mobile/statusColors.ts` — never re-derive them in a
   component.
5. If you change a token value, run the contrast and radii tests
   (`npm run test:unit`) and update this document.

