# 65. The sidebar names the inactive mesh band at its boundary

Status: accepted (issue #2962; partially supersedes [ADR-0049](0049-retire-sidebar-attention-view.md)'s no-band-label mandate; its split swatch-and-grip clause is superseded by [ADR-0079](0079-sidebar-mesh-header-is-one-line.md))

## Context and decision

ADR-0049 removed the sidebar's "Active" heading on the ground that position
already carried the distinction: meshes with open agents sorted first, quiet
meshes followed dimmed, and a label spent a row naming what the order showed.
Use in practice exposed the missing half of that signal. A mesh whose last
agent closes drops past every active mesh, but nothing at the crossing point
says that the list changed bands; the move can read as an unexplained reorder.
The same row also made recolouring and reordering share one narrow colour bar,
so the visual boundary problem arrived with an activation problem.

This record reverses only ADR-0049's "no band label" clause. The retirement
of the Workspace/Attention toggle and grouped attention view still stands, as
do attention reporting on the work rows and the untouched mobile attention
deck.

The mesh list keeps one flat manual arrangement and one scroll container.
Meshes with open agents still sort first, quiet meshes still follow dimmed,
and dragging still changes only manual arrangement — never band membership.
When both bands are present, a compact **Inactive meshes** boundary appears
between them. The upper band remains unlabelled: it is the default working
set, while the boundary's job is to explain where rows crossing into the
lower band have gone.

The mesh row's left rail carries two separate compact controls rather than
one merged colour bar: the colour swatch opens the recolour picker, and the
dotted grip owns pointer and keyboard reordering. Each control keeps its own
hit target, focus stop, accessible name and activation keys.

## Alternatives and consequences

**Keep position as the only signal** was rejected: it is compact, but it does
not explain a transition the user did not cause. The failure is most visible
when the last agent in a mesh closes and the row drops below every active
mesh at once.

**Restore both Active and Inactive headings** was rejected: two headings spend
more vertical space than the distinction needs, and "Active" names the default
top group whose membership is already visible from open agent rows.

**Separate the bands into two scroll containers** was rejected: it would make
manual arrangement harder to read and complicate drag ordering across the
boundary without solving a user problem.

The accepted cost is one compact label row, and only when both bands exist.
The benefit is a stable landmark at the exact place where band membership
changes, plus independent recolour and reorder affordances that no longer
compete for one narrow hit target.

## Verification and current guidance

`tests/unit/sidebar-mesh-bands.test.tsx` pins the boundary's presence,
absence and position. The split swatch/grip contract this record introduced
was replaced by ADR-0079's single colour pill, which the same suite now pins
with keyboard reordering. Mock-browser evidence exercises
the rendered boundary, hit targets, picker activation and keyboard reorder in
Chromium.

Current guidance: [user guide](../user-guide.md#find-open-work-in-the-sidebar).
