# 78. Information is placed by attention tier, for a person on the loop

Status: accepted (2026-12-21)

## Context

Between 2026-12-14 and 2026-12-19 four changes each added something to the
desktop window at rest: a Channel button and unread count on every mesh row
(#3211), a `branch:` line and copy button under node names and in node card
title bars (#3287), an amber marker on node rows for overlapping or stale work
(#3288), and a Relay and Workspace switch beside the five labelled View Mode
segments already in the title bar (#3302). Each was reviewed and each was reasonable alone. Together
they doubled the height of most sidebar rows and put an amber mark on most of
them.

The design contract already said that a permanent badge is a standing claim on
attention (principle 6) and that new facts extend an existing surface
(principle 7). Those rules did not hold, for four reasons found in the changes
themselves:

1. **The rules were scoped to one surface.** They were written and measured
   for the rows above a node card's terminal. The sidebar and the title bar
   had no budget, so nothing was exceeded.
2. **Nothing ranked information.** Principle 6 said to keep "the essentials".
   Each author judged their own fact essential.
3. **No rule covered how often a mark is on.** The stale-base marker is
   correct for each node it marks. It is on for most nodes, because the Base
   Ref moves all day.
4. **Placement was settled in the issue, in general terms.** Issue #2987
   asked for the slug in the node header and in a sidebar row tooltip or
   details. It gave no tier, and the change drew the slug at rest in both.

## Decision

1. **The person is on the loop.** The window at rest answers three questions
   in order: does anything need me, is the work moving, where is the thing I
   want to open.
2. **Information has four attention tiers** — needs you, state, context,
   environment — and the tier selects the affordance. Warning and error colour
   belong to tier 1. Context and environment are reached on demand.
3. **Five placement tests gate anything drawn at rest:** act-now, base rate,
   moment, one carrier, subtraction.
4. **Each shell surface has an at-rest budget:** sidebar node row, sidebar
   mesh row, title bar, node card title bar, and the space between the title
   bar and the workspace.
5. **The elements over budget move in the same change** to the affordance
   their tier allows; `DESIGN.md` keeps the list of where each fact went as
   the pattern for the next one.
6. **The tier is asked for at three points:** when an issue is written, in
   the scope table of `CLAUDE.md`, and in self-review item 8.

The current text of all six is
[What the interface is for](../../DESIGN.md#what-the-interface-is-for).

## Alternatives considered

- **Strengthen the wording of principles 6 and 7.** Rejected: both were
  already quoted in self-review and both were passed by every change above.
  The gap was a missing ranking and missing budgets.
- **A density setting that hides secondary detail.** Rejected: it moves the
  decision to each user and leaves every new element on by default.
- **A general rule against adding indicators.** Rejected: the overlap report
  and the immutable branch identity are useful. The question is which
  affordance carries them.
- **Remove the elements without recording a model.** Rejected: the next
  feature would add its own.

## Consequences

- A feature that produces tier 3 information ships it in the Node Glance, a
  popover, a menu or a Probe destination, and reports that choice in its pull
  request.
- The moved elements are pinned by unit tests of each surface
  (`sidebar-node-item`, `sidebar-mesh-item`, `mesh-overlaps`,
  `grid-node-header`, `title-bar`, `devtools-port-mark`). The tiers and the
  budgets as a whole rest on review.
- [ADR 0049](0049-retire-sidebar-attention-view.md) and
  [ADR 0066](0066-single-inspector-toggle.md) stand. The DevTools port notice
  from issue #2836 keeps its purpose, a visible consequence for as long as the
  port is open, and changes form from a banner to a title-bar mark.

## Verification

`npm run check:docs` covers the links and headings; the unit tests above
cover the moved elements.
