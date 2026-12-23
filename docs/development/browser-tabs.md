# Browser tabs

Status: current

For contributors changing how web pages open inside a node. The decision and
its trade-offs are in [ADR 0081](../adr/0081-embed-the-os-webview-for-browser-tabs.md).

## Ownership

| Part | Owner |
|---|---|
| Native webviews, bounds, navigation limits | `src-tauri/src/windowing/browser.rs` |
| Commands and address resolution | `src-tauri/src/commands/browser.rs` |
| Which node has a tab, its address and title | `src/stores/browserStore.ts` |
| Every call to the native page, in order | `src/lib/browserTabs.ts` |
| Where the page goes and when it yields | `src/components/Browser/browserPlacement.ts` |
| System browser or Browser tab | `src/lib/openLink.ts` |

## Rules

- Open links through `openLink` or `SafeLink`. Call `openUrl` directly only
  for a sign-in flow.
- Send native calls through the queue in `browserTabs.ts`. Tauri commands can
  finish out of order, and a close that overtakes a create leaves a page with
  no owner.
- Commands that touch a page run on the main thread through
  `run_on_main_thread` from an async command. Creating a WebView2 inside a
  synchronous command deadlocks on Windows.
- A new overlay that can cover part of a pane needs a `menu`, `listbox`,
  `dialog`, `alertdialog` or `tooltip` role, or `data-native-occluder`.
  Covers without one are found only at nine sample points.
- A URL mesh command creates a **page node**: a Terminal node created without
  a shell. `isPageNode` in `browserStore.ts` recognises one, from an ID saved
  under `buildmesh.page-nodes`. Its card must not mount `AgentTerminal`, which
  starts a shell on any idle node.
- Create page nodes through `createPageNode` in the node store. It saves the tab
  and the mark in one update before the node enters the store, and node list
  refreshes wait for it, so a refresh cannot add the node unmarked.
- The mark is removed when the node leaves `idle` or changes provider, for
  example with Regenerate. It stays an ordinary node from then on, and the URL
  command opens a new page node.
- Tab addresses are saved in `localStorage` under `buildmesh.node-browsers`.
  The native page is created when its tab is first shown. Starting the
  frontend closes every page left by an earlier load.

## Verification

`tests/unit/browser-tabs.test.ts` covers ordering, link routing and URL
commands. `tests/unit/page-node-card.test.tsx` covers page nodes on a card, and
`tests/unit/page-node-lifecycle.test.ts` covers creating, refreshing and closing them.
`tests/unit/browser-placement.test.ts` covers clipping and overlays.
`cargo test --lib browser` covers address resolution, bounds and the allowed
schemes. The mock browser harness has no native page, so check rendering and
overlap in the desktop app.
