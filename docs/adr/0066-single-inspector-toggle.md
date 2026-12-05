# 66. A single Inspector toggle stays in the title bar

Status: accepted (2026-12-05).

## Context and decision

[ADR 0030](0030-titlebar-navigation-on-demand-inspector.md) retired the
persistent per-destination Probe activity rail and made the inspector an
on-demand surface. That recovered workspace width, but the closed panel became
hard to rediscover: reopening depended on knowing the command palette shortcut,
finding a contextual menu, or opening **More** and then choosing a destination.
Issue #2959 showed that this was not a discoverable enough route back to Files,
Agent Changes, GitHub Issues, Pull Requests, Circuits, or Agent History.

The decision is to keep one labelled **Inspect** toggle in the main window
chrome rather than tiering it into **More**. It directly toggles the
inspector's visibility. Opening returns to the user's current destination;
choosing a different destination remains the job of the tool rail inside the
open inspector, the **More** tool picker, the command palette, and contextual
entries.

This partially supersedes ADR 0030's statement that the closed inspector
leaves "no rail, sidebar, or always-visible button". The supersession is only
about a single visibility toggle. ADR 0030's on-demand inspector, closed-render
discipline, palette-first destination discovery, user-facing destination names,
and rejection of a persistent per-destination activity rail all remain in force.

## Alternatives and consequences

**Rely on the command palette and contextual entries** was rejected: those
routes are powerful once known, but they did not solve the first-person
discovery problem reported in issue #2959.

**Use More as the only visible route** was rejected: its first click opens a
menu rather than the inspector, so reopening the panel still takes two clicks
and the user must already know that Probe destinations live there.

**Restore the per-destination activity rail** remains rejected: it spends
workspace width on a column of icons even when the inspector is closed. The
single toggle is the smallest persistent affordance that answers the discovery
problem without restoring that rail.

**A compact edge trigger** was rejected as the primary answer: it would be
less legible than the existing title-bar control vocabulary and would create a
second window-chrome pattern to maintain.

The accepted cost is permanent title-bar width. The control therefore uses the
short action label **Inspect**, and the title-bar geometry regression suite
must continue to cover narrow viewports and enlarged interface text. Closed-
render performance discipline is preserved: `ProbePanel` still returns `null`
while closed, and `ProbePanelContent` mounts only after `probeOpen` becomes
true.

## Verification and current guidance

`tests/unit/title-bar.test.tsx` owns the visible one-click toggle behavior.
`tests/unit/probe-panel.test.tsx` owns the closed-render gate. The browser
title-bar ladder in `tests/e2e/title-bar-centring-verify-smoke.spec.ts` owns
the narrow-width geometry cost.

Current guidance: [Probe architecture](../development/probe-ui.md),
[the user guide](../user-guide.md#open-tools-from-the-title-bar), and
[the title-bar design contract](../../DESIGN.md).
