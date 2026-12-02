# Mesh Chat navigation history prototypes

Research dated 2026-12-02 for Buildmesh desktop contributors. The prototype is
experimental and does not change the shipped navigation contract. It uses
backend-free mock content so the navigation models can be compared without a
running Mesh.

## Prototype access

Run the Vite development server and open:

```text
http://localhost:1420/navigation-prototype.html?variant=browser
```

Replace `browser` with `contextual`, `breadcrumb`, `rail`, or `timeline` to
open a specific variant. The floating switcher at the bottom cycles variants
and updates the URL so a variant can be shared. `Alt+ArrowLeft` and
`Alt+ArrowRight` invoke back and forward unless an editable field has focus.
The bottom-left **Prototype state** panel exposes the current history stack.
The prototype entry point is
[navigationPrototypeMain.tsx](../../src/navigationPrototypeMain.tsx), and the
mock navigation model is in
[prototypeModel.ts](../../src/components/NavigationPrototype/prototypeModel.ts).

## Approaches

| Approach | What it gives the user | Main trade-off |
| --- | --- | --- |
| Browser chrome | Familiar global back and forward buttons in the existing title bar. The button label names the destination, such as **Back to Mesh Chat · buildmesh**, so the user is not asked to trust an invisible history stack. | A purely linear history can become noisy if every minor selection or Probe adjustment is recorded. It needs careful coalescing. |
| Contextual return pill | A lightweight **Back to …** pill appears only when there is somewhere meaningful to return to. It keeps the workspace visually clean and explains the destination in words. | The control is transient and positional, so it is easier to miss than stable chrome. Forward navigation adds a second transient control rather than a coherent navigation model. |
| Breadcrumb wayfinder | A compact path makes the current Mesh, node, view mode, and Probe scope explicit. Back and forward sit beside the path, and a recent-position menu provides direct jumps. | Buildmesh locations are not truly hierarchical: view modes, Mesh scope, node selection, and Probe scope are independent facets. A breadcrumb can imply a false parent-child model. |
| Workspace rail | Primary surfaces become stable destinations with per-surface memory. Back and forward jump between major workspace positions instead of every adjustment. | The persistent rail duplicates existing view-mode navigation and consumes horizontal space. It is a strong workspace model, but it is more UI than the problem requires. |
| Visible timeline | Recent positions stay visible as a horizontal timeline. Users can inspect the sequence, step along it, or jump directly to a named position. | The timeline is educational for evaluation but too noisy as permanent product UI. It spends persistent space on a power-user representation of history. |

## Recommendation

Use the **Browser chrome** approach as the product direction, but filter its
history with the workspace-rail principle: record meaningful location changes
rather than minor transient adjustments.

That means the first implementation should:

- put stable back and forward controls in existing chrome rather than adding a
  persistent rail or timeline;
- label the destination when space allows, because “where will this take me?”
  is the main usability problem with history controls;
- support `Alt+ArrowLeft` and `Alt+ArrowRight` for keyboard parity with browser
  and editor navigation;
- treat Mesh Chat, Single, Grid, Pinned, All Nodes, Mesh selection, and node
  selection as meaningful navigation positions;
- coalesce rapid refinements inside the same position, especially Probe tab
  changes and repeated selection changes;
- preserve the existing view-mode switcher as the direct navigation surface;
  history should complement it, not replace it.

The workspace rail is the strongest fallback if user testing shows that people
think of Mesh Chat and the canvas modes as separate persistent workspaces rather
than as positions in one linear journey. The visible timeline should remain a
diagnostic or power-user representation, not the default interface.

## Verification evidence

The prototype was exercised in Chromium against the Vite development server
without a backend. The verification script opened all five variant URLs,
switched Mesh Chat and Single-node positions, exercised back and forward, and
captured screenshots for visual inspection. The scoped harness checks passed
for lint, types, agent rules, and frontend-test selection after the prototype
was installed.
