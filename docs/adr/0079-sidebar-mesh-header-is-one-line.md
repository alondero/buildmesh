# 79. The sidebar mesh header is one line, with one colour pill for recolour and reorder

Status: accepted (2026-12-21; supersedes the split swatch-and-grip clause of [ADR-0065](0065-sidebar-inactive-band-boundary.md))

## Context

An expanded mesh card spent about 62 CSS pixels on its header: the name on
one line, a status line of member dots, count and expand caret under it, and a
left rail holding a colour swatch above a dotted grip. The spawn control sat
in a column of its own beside both lines, with the Channel control above it.

Use showed three problems:

- While a mesh is expanded its agent rows are directly below, each with its
  own status glyph. The dots and count repeated those rows, which fails the
  one-carrier test in [DESIGN.md](../../DESIGN.md#placement-tests).
- The mesh health badge sat mid-row on the name line, and the spawn control's
  hover label widened the column beside it, so the badge moved when the
  pointer was on a different line.
- ADR-0065 split the old 3px colour bar into a swatch and a grip because the
  bar gave no sign that it could be dragged. The split fixed the affordance
  and cost a second 24px control and a second focus stop per mesh.

## Decision

The header is one line when its contents fit: colour pill, mesh name, expand
chevron, health badge and sync retry, then the Channel and spawn controls at
the trailing edge.

- **Status dots follow expansion.** The member dots and count are drawn only
  while the mesh is collapsed. An empty mesh keeps **No agents yet**.
- **The line wraps by content, not by hover.** The name group keeps its full
  width. The trailing group (dots, Channel, spawn) moves to a second line
  only when the two groups do not fit side by side. The spawn pair is sized
  as a fixed 77px for that decision, so its hover label grows into spare room
  and cannot cause a wrap or move the health badge. In the sidebar the spawn
  pair uses a 24px compact size.
- **One colour pill.** A single 24px-wide control carries both gestures:
  click or <kbd>Enter</kbd> opens the colour picker; drag or
  <kbd>Space</kbd> reorders. At rest it is a 4px pill in the mesh colour. On
  hover and keyboard focus it widens to 10px and shows six grip dots, with
  the grab cursor. A press that travels more than 5px before release is a
  drag and does not open the picker; 5px is the pointer sensor's activation
  distance.

## Alternatives

**Keep two lines and tidy the alignment** was rejected: it leaves the dots
duplicating the rows below and keeps the taller header.

**Keep the split swatch and grip on one line** was rejected: two 24px
controls beside the name left too little room for the name at the default
256px sidebar width.

**Restore the old 3px bar unchanged** was rejected: it is the affordance
problem ADR-0065 recorded. The pill's hover and focus state is what answers
it.

**Clip the name to keep one line at every width** was rejected: the name is
the row's identity. A long name or a narrow sidebar gets a second line.

## Consequences

- An expanded header measures 34px at the default sidebar width, down from
  about 62px. At the 192px minimum width it is 58px.
- Enter and Space do different things on the pill. The tooltip and accessible
  name state both.
- A mesh with a long name, or a collapsed mesh with many agents, has a
  two-line header while its neighbours have one.
- At the minimum sidebar width an empty mesh has no spare room, so the spawn
  control's hover label stays closed there; its tooltip still names the
  default.

## Verification

`tests/unit/sidebar-mesh-item.test.tsx` pins the pill's click, drag and
keyboard contract and the collapsed-only status dots.
`tests/integration/ui-shot-mesh-header.steps.mjs` measures the header in
Chromium at 192px, 256px and 480px: hit areas, one-line height, an unclipped
name, a stationary health badge while the spawn control is hovered, the pill's
hover state, and a pointer drag that reorders.
