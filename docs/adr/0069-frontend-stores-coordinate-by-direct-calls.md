# ADR 0069: Frontend stores coordinate by direct calls through narrow action surfaces

Status: accepted (2026-12-09)

## Context

The desktop renderer keeps its state in several Zustand stores (`agentNodeStore`,
`meshStore`, `uiStore`, `toastStore` and others). Work that touches more than one
store is common: closing a Mesh disposes its nodes' terminals and clears the
selection, a backend lifecycle event patches a node and raises a toast, and an
update restart goes through the exit prompt.

Two shapes were possible for that coordination. One was a typed message bus
between stores, so that no store imports another. The other was direct calls,
where one store calls another's actions through `useXStore.getState()`.

The node event listeners started inside `agentNodeStore` and reached into its
private `set` and `get`. That mixed the store's state, its actions and the
event wiring in one closure, and the listeners could only be tested by mounting
the whole store (issue #1054).

## Decision

- **Stores call each other directly.** A store that needs another store's
  behaviour calls that store's action through `getState()`. Imperative wrappers
  such as `requestWorktreeCloseAction` and `addToast` are the entry points for
  callers outside React. No message bus sits between stores.
- **Event listeners dispatch through a narrow action surface.**
  `agentNodeListeners.attachAgentNodeListeners` receives an
  `AgentNodeActionSurface`, which lists only the actions the handlers dispatch
  plus a by-id read (`findAgentNode`). The listeners never receive `set`, `get`
  or the whole store, so a change to the store's shape does not reach them, and
  a test can pass a fake surface.
- **Cross-store invariants live in the action that crosses.**
  `uiStore.setViewMode('all')` clears the Mesh selection itself, and
  `meshStore.deleteMesh` disposes the deleted nodes' terminals and clears the
  dangling selection after the backend commits. Callers do not repeat these
  steps.
- **Navigation is not a store.** `src/lib/navigation.ts` coordinates the
  Mesh, Agent Node, View Mode and Probe stores for user navigation. Mesh
  selection does not drive the View Mode through a cross-store subscription.

## Alternatives considered

- **A typed message bus between stores.** It would remove direct imports
  between stores. Every other cross-store call already used the direct
  convention, and the test seams already in place (module mocks of
  `toastStore`, injected resolvers) gave the same isolation. A bus would add an
  indirection without improving testability, and an event published on it is
  harder to trace than a call.
- **Pass `set` and `get` to the listener module.** It moves the code but keeps
  the coupling: the listeners would still depend on the store's full shape.
- **Cross-store subscriptions.** A store subscribing to another store's state
  runs work on every change of that state and hides the ordering between the
  two writes. It was the mechanism behind the View Mode following Mesh
  selection, which `lib/navigation` replaced.

## Consequences

- Stores import each other, so an import cycle is possible. `meshStore` breaks
  its cycle (`meshStore -> agentNodeStore -> Terminal -> uiStore -> meshStore`)
  with lazy imports inside `deleteMesh`. Moving that orchestration out of the
  store is tracked as a follow-up issue.
- Adding a node event means a generated payload type, one action on
  `AgentNodeActionSurface` if none fits, and one `listen` entry in
  `registerAgentNodeListeners`.
- Each store still owns its own authority rules (snapshot fences, optimistic
  ledgers). A direct call never bypasses them, because callers reach a store
  only through its actions.

## Links

- [Frontend store composition](../development/agent-nodes.md#frontend-store-composition)
- [Canvas layout and navigation](../development/probe-ui.md#canvas-layout-view-modes)
