# 64. Probe selection controls follow a two-form grammar behind one seam

Status: accepted (2026-12-03).

## Context and decision

Probe destinations each invented their own selectable button rows, and the
visual language drifted apart: the GitHub destination group used grey pressed
buttons, Circuits used cyan active views, Project Settings used cyan active
views at a larger type size, the Pull Requests open/closed filter used a third
cyan recipe, and Agent History used a fourth grey one. The treatments diverged
accidentally — not because the selections mean different things in those
places, and not because they mean the same thing. Adding a consistent control
to a future Probe destination required re-deciding semantics, keyboard
behavior, painting and narrow-width adaptation from scratch.

The decision has two parts.

**One seam.** A single module — the Probe Choice Strip — owns the selection
contract for every mutually exclusive choice inside a Probe destination:
accessible roles, roving focus, wrap-around arrow keys with Home/End, automatic
activation, active and inactive painting, hit targets, type role and
narrow-width adaptation. Callers declare items as data (id, label, optional
glyph, count and collapse priority) plus the current value and a change
handler; they never write ARIA attributes or class lists. The interface is the
test surface: the module's tests own the contract, and destination tests assert
only which items each destination declares.

**Two forms, semantic not uniform.** What a selection *means* decides what it
looks like, and the meanings are exactly two:

- **Probe View Tabs** switch what the panel shows — an in-destination view or a
  grouped destination. They use the tabs pattern (`tablist`/`tab`/
  `aria-selected`, labelled tab/panel relationships) and carry the cyan accent
  active state, because navigation is the primary act of a Probe.
- **Probe Filter Segments** reshape the data within the current view without
  navigating. They use radio semantics (`radiogroup`/`radio`/`aria-checked` —
  mutually exclusive by definition, which `aria-pressed` cannot express) and a
  quiet neutral active state, because filtering is a secondary act on content
  already in front of the user.

The terms **Probe View Tabs** and **Probe Filter Segments** are domain language
recorded in [CONTEXT.md](../../CONTEXT.md). The working-set rail is outside
this seam: it is destination navigation with its own settled contract
([ADR 0032](0032-probe-working-set-tabs.md)).

## Alternatives and consequences

**Uniform visuals for every selection** was rejected: colour means status in
this design system, and painting a data filter with the navigation accent
teaches the user the wrong meaning — the Pull Requests open/closed filter was
already doing exactly that.

**A shallow shared primitive** (class-list helper or presentational wrapper)
was rejected: it would move the complexity rather than concentrate it, leaving
keyboard, focus and semantics to re-diverge per destination.

**Three forms** (grouped destinations distinct from in-destination views) was
rejected: from the user's seat, switching Files/Agent Changes behaves exactly
like switching views inside one destination — same panel slot, same interaction
— so the distinction has no user-visible meaning.

Migration is a single change covering all five adoption sites. Accepted visible
consequences: the RelatedTools groups become cyan view tabs, the Pull Requests
filter quiets to a segmented control, Circuits view labels move to `text-label`
per the type contract, and Project Settings and Agent History remain visually
near-identical. State retention stays out of the module: selection is
controlled, and remembering views across destination switches remains a
separate decision.

## Verification and current guidance

`tests/unit/probe-choice-strip.test.tsx` owns the contract: tab and radio
semantics, roving focus, wrap/Home/End keyboard, active painting, glyph/count
rendering and narrow-width collapse. Destination tests assert declared items
and selection wiring only. The `ui-shot` integration scenarios exercise the
rendered forms at 240px and desktop widths across themes and text scaling.

Current contracts: [design guidance](../../DESIGN.md),
[Probe architecture](../development/probe-ui.md), and the
[Probe UI checklist](../development/probe-ui-checklist.md).
