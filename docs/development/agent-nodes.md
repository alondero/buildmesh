# Agent Node lifecycle and process architecture

Status: current

## Agent Node Management

### Frontend store composition

`src/stores/agentNodeStore.ts` composes domain action slices from
`src/stores/agentNode/`: creation and provider selection, session lifecycle,
worktree close/removal, and optimistic mutations/reordering. The outward Zustand
interface and selector hooks stay in the store. `types.ts` defines the shared
state contract; `reconciliation.ts` owns row and Circuit ownership comparison.

The store creates one optimistic field ledger and one runtime object per store
instance. Lifecycle, removal and refresh paths share the same spawn tokens
and node revision fence. Slices receive that ownership rather
than creating independent ledgers or refresh clocks. Listener registration and
snapshot reconciliation remain at the composition root.

### Node card title bar chrome

The desktop node card's title bar
([`GridNodeHeader`](../../src/components/AgentNodeView/GridNodeHeader.tsx))
draws its trailing controls at one icon size: the build, Review, overflow,
maximize and close glyphs are 12px, and the Resume control is a 12px SVG
rather than a Unicode character, whose weight and baseline would follow
the font instead of the glyphs around it. The design rule is in
[DESIGN.md node card chrome](../../DESIGN.md#node-card-chrome); this is the
implementation contract behind it.

The title bar has one DOM structure at every width: the identity, the status
group and the actions. `HEADER_TIER_BREAKPOINTS` decides whether the status group
wraps to a second line and which actions are in the `⋮` menu. Remounting the
status group would close the pull request menu and drop its merge error, so only
its classes change. `AgentReviewButton` stays mounted while its button is in the
menu, because its dialog outlives the menu; the menu opens it through a `ref`.

The Review glyph reuses the Probe's `CircuitsIcon`
([`probeIcons`](../../src/components/Probe/probeIcons.tsx)), which the
Probe rail renders at 16px. The family stroke of 1.75 viewBox units paints
a 1.17px line at 16px and a thinner one below that, so `CircuitsIcon` takes
an optional `strokeWidth` and the title bar passes 2, which paints the 1px
line the maximize and close glyphs paint. The other family icons keep the
1.75 default, so the Probe rail's 16px renderings still paint their 1.17px
line.

The evidence sits in three places. `tests/unit/grid-node-header-responsive.test.tsx`
pins the class contract (jsdom applies no CSS) and
`tests/unit/grid-node-header.test.tsx` pins that the Resume control renders
an SVG; `tests/integration/ui-shot-node-header.steps.mjs` measures the
rendered boxes in Chromium at the labelled and icon-only tiers and fails
when a glyph leaves the 12px box.

### Node identity in live surfaces

An Agent Node has two identities that must stay visible side by side. Its
`name` is the mutable human title (the initial generated slug, a semantic
automatic rename, or a manual rename). Its `worktree_name` is the immutable
worktree directory and local branch created at spawn; a Root Node has no
node-owned branch and works directly in the repository checkout. The base ref
in `branch` is where a worktree was cut from, not a substitute branch name.

`src/lib/nodeIdentity.ts` derives the shared identity shape, and live surfaces
expose the immutable slug on demand whenever it differs from the
title: the card header name tooltip, the sidebar row hover details and its
**Copy branch name** menu item, header details popover,
Circuit Overview agent list, Agent Changes header, diff-overlay breadcrumb,
Agent Run Record toolbar, and mobile Overview/Changes/Diff headers. Worktree branch slugs and worktree paths
are copyable there, and the close/delete confirmation carries the same identity
from the live node into `WorktreeClosePrompt`, so the confirmation names which
branch will be removed even when the title was renamed. Archive rows use the same `branch: <slug>`
vocabulary as live nodes. Root-node views say `Repository root` and expose the
checkout path instead of inventing a branch. The UX does not rename or migrate
existing worktrees or branches; that remains outside this contract.

### Refresh fences and event handling in the node store

Stores coordinate by direct calls ([ADR 0069](../adr/0069-frontend-stores-coordinate-by-direct-calls.md)).
Within `agentNodeStore` these rules keep reads, events and optimistic writes
from overwriting each other:

- **Coalesced refresh.** `fetchAgentNodes` and `refreshCircuitOwnerships` share
  `createCoalescedRefresh`: one read in flight plus exactly one trailing re-run,
  chained on rejection as well as success, so the newest request's result lands
  last and a transient failure cannot swallow the queued retry.
- **`refreshIfStale` is for additive events only.** It skips the fetch when the
  last *successful* snapshot is younger than `REFRESH_IF_STALE_MS` (10 s) and
  every scoped id is already in the map. A failed fetch does not stamp the
  clock. Never use it for an eviction: an archived or deleted id is supposed to
  be present, and the fetch is what removes it.
- **Circuit ownership revision.** Every newer authoritative write — a
  `circuit-run-updated` patch, or an applied snapshot — bumps a revision. A read
  samples the revision before it awaits and drops its response if it moved.
  `fetchAgentNodes` drops a stale ownership slice *without* bumping, so the
  event's own trailing read still commits. `patchCircuitOwnershipState` bumps
  even when no row matches. `refreshCircuitOwnerships` exists because the
  event carries only `{ run_id, state }` and cannot add a node's first ownership
  row.
- **Satellite reads fail independently.** Ownerships and semantic turns are
  read beside `list_agent_nodes`; a failure keeps their last known state.
- **Spawn ordering.** `spawnAgent` flips `idle`/`error`/`suspended`/`lost` to
  `spawning` before its first await, so the Terminal's idle auto-spawn cannot
  start a second spawn. The backend records the launch in the row itself:
  prepare writes `spawning` after its stale-process kill (before provision),
  and a failed launch persists `error` with the reason, so a snapshot is
  authoritative and `fetchAgentNodes` stores the row it received rather than
  correcting an `idle` backend status from client-side spawn state
  (issue #3046). The list refresh after a launch is independent of the
  launch result. `regenerateAgentNode` refetches instead of patching, because
  the row it returns is the pre-spawn snapshot.
- **Row removal is one transition.** `withoutRow` removes the id from
  `nodesById`, `nodeIds`, `activeNodeId`, `semanticTurns` and `nodeErrors`
  together, and returns `null` when the row is already gone so a racing fetch
  is not resurrected.
- **Closing a node.** A failure in the safety check or prompt clears the
  closing flag, sets `state.error` and resolves. The row is re-read after that
  await, so a rename that landed meanwhile is what a failed delete restores.
  A `kill_agent` failure never skips the delete, and the transport input lane
  is cancelled after the kill, not before the prompt (a cancelled prompt must
  not drop keystrokes). A failed delete restores the row only if it is still
  absent and reports through a `Node` toast instead of `state.error`, because
  `App.tsx` turns `state.error` into a second, generic toast.
  `spawnHandoverAgent` follows the same toast rule.
- **`adoptAgentNode`** inserts a row only if it is absent. It lets a caller act
  on a new id (for example grouping a reviewer with its source) before the
  `node-created` fetch lands.
- **`selectProviderForMesh`** creates first and focuses only on success. A
  startup command or first prompt is passed to `spawnAgent` explicitly;
  whitespace means no prompt.
- **`setActiveNode` selects the entity only.** Activity-tab navigation belongs
  to `nodeActivityStore.activateNode`.
- **Stalled input is per node.** `setStalledInput(nodeId, null)` removes only
  that node's entry, and an unchanged stall does not re-render headers. The
  stall watch has its own one-way latch, separate from the listener
  attachment state machine, and is never rolled back by a failed attach.
- **Reconciliation schemas are exhaustive.** `Record<keyof Omit<AgentNode, 'id'>, true>`
  and the matching ownership record make `tsc` fail when a generated wire type
  gains a field the comparator does not list.

The node listeners (`agentNodeListeners.ts`) follow four event rules:
`node-spawn-completed` refetches (a hook may already have marked the node
during launch, and the event carries no status) and drops the node's git
caches; `node-spawn-failed` with `node_failed: false` is a deferred attempt and
shows neither a badge nor a toast; and a spawn failure toasts only when no toast
with the same reason is already showing, because a missing harness binary also
raises a `provider-error` toast that names the harness; and a terminal
`circuit-run-updated` patches Circuit ownership only. Cleanup emits one
`agent-lifecycle` transition per archived helper, and that per-node patch is
what removes the card rather than a terminal-run node-list refetch.

### Normalized node store and the derived full-array selector (#1384, #2021)

`useAgentNodeStore` keeps Agent Nodes normalized: `nodesById` (keyed lookup, per-id object identity preserved across a refetch) and `nodeIds` (canonical `(mesh_id, position)` order). `fetchAgentNodes` reconciles field-by-field and keeps the *previous* object reference for every row whose fields compare equal, so per-id subscribers (`state.nodesById[id]`) and memoized rows skip renders when only other nodes changed. Consumers that genuinely need the whole list call `useAllAgentNodes()`; there are six (Sidebar, AgentHistoryTab, CommandOmnibar, ViewSelector, GridFilterPopover, AgentNodeView).

`useAllAgentNodes` derives that array through `deriveAgentNodes`, memoized on the *identity of both containers* — so a write that touches no node (Circuit ownership patch, `loading`, `error`, `stalledInputs`, `schedules`) costs one `Object.is` pair per subscriber instead of re-scanning the id list, and one genuine change is derived once for all subscribers rather than once per subscriber. Profiling at 100/500/1000 nodes measured 700/3500/7000 `nodesById` dereferences for a single unrelated write before this change, and 0 after. The derivation returns the *previous* array when the fresh one is element-wise identical, which is the guarantee `useShallow` previously provided: a `fetchAgentNodes` poll that changes no field keeps consumers' array reference stable. A row that actually changed yields a new array so downstream `useMemo` grouping recomputes, while untouched rows keep their object references so per-row memo still bails. The archived filter and any ordering/sorting/pinned/activity interpretation stay in the consumers — the selector returns every live row including archived ones, because the Archive tab needs them. The hook returns `readonly AgentNode[]`: every subscriber shares ONE instance, so an in-place `sort`/`reverse` would corrupt all six consumers and the cache without triggering a render. The type makes that a compile error rather than a convention; a consumer that needs its own order copies first. `scopeNodesForMode`'s `all` case hands back that same shared array, so `DerivedScope.visibleNodes` is readonly too, while the filtering cases return fresh arrays. Prefer a per-id selector when a consumer only needs one node.

**Background inference** is an adapter capability, independent of interactive
prefill, turn hooks, transcripts, and resume. `AgentProvider::background_recipe`
returns both the invocation and its `BackgroundInferenceCapability`; the
generated catalog and settings pickers derive eligibility from that recipe.
`agent::background` owns launch validation, prompt transport (stdin, argument,
or file), authentication environment, and final-answer extraction (stdout,
result file, or structured events). Naming and Circuit classifiers share it.
Unknown harness identifiers are rejected instead of using the legacy database
parser's Claude fallback. Both consumers own descendant cleanup through
`BackgroundProcessGuard`; callers supply isolated directories and execution bounds.
Claude command resolution preserves PATH lookup and Windows native/npm install
fallbacks for both binary spellings, unless an executable override is supplied.
Extra CLI arguments are rejected because they can change this protocol;
provider routes require explicit support from the background recipe. Adding a
runner belongs in its adapter, without an orchestration allow-list. See
[Node naming](attention.md#turn-counting-and-node-naming) for eligibility,
native dialogue sources, and retries.

### Optimistic mutation authority (issue #2325)

`renameAgentNode`, `setNodePinned`, and `toggleNodePinned` share one helper (`src/lib/optimistic.ts`) plus a per-store field-ownership ledger. Three rules define who may write an Agent Node column, and callers of those three actions need none of it: **an event owns the columns it observes**, **a mutation owns the columns it claims**, and **an obsolete operation cannot commit or roll back**.

A mutation claims only the columns in its `optimisticPatch`, and reconciliation reads only those columns from the backend row. `set_node_pinned`/`toggle_node_pinned` return a full `AgentNode` after changing `is_pinned`; that row is authoritative for the pin column and for nothing else, because its `status`, `name`, and session columns were read when the backend built the response and are routinely older than the lifecycle and rename observations that land while the IPC is in flight. Adopting the whole row was how a pin erased a newer attention indicator. A rename claims `name` with no adopted result: `rename_agent_node` returns `void`, the value it asked for *is* the acknowledged value, and the separate `node-renamed` event keeps other windows in sync — so nothing is written at settle time unless ownership says otherwise.

The ledger keeps a per-column pending list plus that column's last acknowledged value. The newest claim owns the column; settling retires the operation and everything it superseded. A failure restores the last acknowledged value, never the value a *pending* neighbour happened to be showing — which is what keeps two overlapping renames honest. If the newer rename fails after the older one succeeded, the row keeps the older rename's committed name; if both fail, the row returns to the pre-rename name instead of resurrecting the first rename's uncommitted value. Settlement order does not change the outcome: success/success ends at the newer operation, success/failure at the acknowledged older one, failure/success at the acknowledged newer one.

`patchAgentNode` (what `agentNodeListeners` dispatches for `agent-lifecycle`, `node-renamed`, and `node-spawn-failed`) calls `ledger.release(id, keys)` for exactly the columns it carries, so a delivered event — including one originating in another window — retires in-flight mutations of those columns, and a later failure cannot restore a stale prior over it. The full-snapshot path deliberately does *not* release: a `list_agent_nodes` snapshot can predate the mutation it would otherwise retire, so the mutation's own settlement is what reconciles the column afterwards. Every begin and settle reports through the ledger's `onFieldWrite`, which bumps `nodeRevision`; that is what extends the existing snapshot fence to optimistic writes, so a read that began before an acknowledged pin or rename is dropped and re-read instead of painting a pre-mutation row over it (the fence previously existed but only observed event writes, so an acknowledged mutation was silently reverted by an in-flight read). `removeAgentNode` and the optimistic drop in `deleteAgentNode` call `ledger.forget(id)`, and the helper's writer refuses to write a row that has left the store, so a mutation that settles after a deletion cannot resurrect it.

A new optimistic mutation should go through `withOptimistic` with a field-scoped `optimisticPatch`; a column that needs different authority from its neighbours is a separate claim, not a wider patch. The optimistic paths that stay outside the ledger are deliberate: `reorderAgentNode`/`swapAgentNodes` own `position` through `persistPositions`, which resyncs with a refetch rather than adopting a response row, and `spawnAgent` fences its own `spawnRequests` token instead of claiming `status` through the helper. Related, but a distinct contract: #2326 covers the Mesh collection refresh.

**Worktree-name uniqueness is load-bearing for Worktree Nodes.** A Worktree Node's `worktree_name` is its worktree directory and (branched mode) its local branch. The node `name` is the display identity: generated safe slugs normally use the same value for both, while an authored display name may keep spaces, capitals or punctuation and creation derives the filesystem identity through `session_naming::worktree_name_for_display` (including a deterministic safe variant for Windows reserved device names). Issue/PR spawns and Circuit spawn steps derive their starting identity deterministically (`issue_node_name` / `pr_node_name` / `circuit_step_node_name` → `gh{N}-{slug}` / `pr{N}-{slug}`, plus the review variants), so a second spawn for the same issue or PR would otherwise derive the same worktree path as the first. `git::worktree::provision_for_spawn` cannot recover from that: its warm path refuses the adoption because the branch is already checked out there, and its cold path's path-exists short-circuit hands the same directory to both nodes. (The warm-failure cleanup used to read "path exists" as "our move created it" and delete the other node's live worktree; it now only removes a target it created itself.) Any new spawn source that derives a filesystem identity deterministically must therefore try to make it unique before creation — `session_naming::disambiguate_node_name` is the helper, and the PR pill's reviewer spawn (`create_pr_node` with `reviewer`) is the worked example. Creation also reserves spawn-created filesystem identities globally against stored worktree names inside the node insert transaction, because sibling Meshes can share one repository branch namespace; a collision changes only the filesystem identity and worktree path, never the display name. A manual warm-pool claim adopts the pool entry's preassigned slug as the filesystem identity and exact worktree path, but it does not rewrite the display name; the spawn-completion snapshot is what refreshes the client's copy of those filesystem columns.

### Create and import share one runner

`services::agent_node` owns both creating a node from a desktop or HTTP request and importing a discovered session. Commands and HTTP routes parse the request and map `AgentNodeError`. New worktree placement is one helper: mesh override, then the application worktree directory, then `.worktrees`, then the node segment. `env::resolve_worktree_node_raw` stays in `env` because path joining belongs with `HostPath`. Its definition and the call inside `resolve_agent_path_in_dir` remain in `env/host_path.rs`. The only production caller outside that module is the placement helper.

Import stores the conversation's originating harness verbatim and **requires** it: `import_discovered_session` resolves the id through `resolve_resumable_harness` and refuses an absent, unknown or non-resumable value with `AgentNodeError::UnresumableHarness` before the first DB call, so a refusal leaves no row (see "Harness provenance travels with the archive entry" below). Import names the node with `session_naming::on_spawn` and does not snapshot a launch configuration. `use_worktree` is true whenever a worktree name was supplied, including an empty one. The stored path is resolved only for a non-empty trimmed name, from the path on the mesh row. Discovery recognizes `.worktrees` and legacy `.claude/worktrees` even after a directory-setting change. If the current container has no materialized checkout, import checks these built-in locations before placing a new path. The desktop import command still accepts a mesh path on the IPC surface and does not use it.

An initial prompt is a non-empty string after trim. When a create carries one, the runner checks `accepts_initial_prompt` on the harness the launch plan will actually start, after the saved configuration and the plan have resolved, and before any row is inserted. A harness that does not accept a prompt returns `AgentNodeError::InitialPromptUnsupported` with the sentence `Choose an agent that supports an initial prompt`. HTTP maps that to 400. Desktop commands return the same sentence. No row is written. The check is the adapter capability, not `available_providers()`. Install detection stays on spawn preflight, so a missing binary is not reported as a prompt error. A prompted create of a prompt-capable harness that is not currently in the available menu creates the node and lets spawn preflight fail. Prompted creates of the plain shell (Terminal) and of a harness that takes prompts only from a person (Freebuff, `person_submits_prompts`) are rejected, on both surfaces. A harness with `supports_prefill` receives the prompt on its launch command line. Any other harness (Kimi, Perch, DSH) launches plain, and `agent::spawn::startup_prompt` types the prompt into its PTY and presses Enter once boot output has been quiet for 1.5 s and the adapter's `ready_for_initial_prompt` accepts the cleaned boot tail, or after 45 s whatever the screen shows. The quiet gap is a heuristic: a harness that does silent work after its first output and then flushes input on entering raw mode needs its own ready marker in that hook. Submission is not observed for ordinary nodes (one Enter, no acknowledgement), so a lost prompt is not detected. A keystroke from the user before delivery, or the process exiting, abandons the typed prompt; a failed paste or Enter write marks the node for attention. Issue spawn, pull-request spawn, handover, the desktop omnibar, and mobile idea capture all pass their prompt through this rule. Claude Cloud is the opposite case: it declares `requires_initial_prompt`, because `claude --cloud` without a task is an error. A desktop create without a prompt still inserts the node; the store's `spawnAgent` then records a task request instead of launching, and the node pane shows `NodeTaskCard`, which launches with the typed task. The phone's create route starts the node in the same request, so it creates through `create_blocking_for_start`, which refuses with `AgentNodeError::InitialPromptRequired` at the same point as the unsupported-prompt check: after the launch plan resolves and before a row is inserted. `spawn_with_intent` refuses any launch that has neither a task nor a session to resume, before it clears the stored session id. Circuit creates pass no prompt, so they keep the spawn pipeline's warn-and-skip for a harness that cannot take one. That spawn-time drop remains for a node that already exists. It is not a second create policy. Regenerating a node onto such a harness without a resumable session clears the old session id and leaves the node waiting; the desktop then asks for the task.

An unknown mesh is `MeshNotFound` for both create and import, including when the request also carries a prompt. HTTP create maps that to 400 "Mesh not found". HTTP import maps it to 404, and any other import failure to 500 — except `UnresumableHarness`, which is a 400 because the request named an executor this build will not resume, and no row was written.

### Remote create-and-start is one retry-safe operation (issue #2331)

`POST /nodes/create` used to be parse → insert → spawn → reload → 200. Every failure *after* the insert answered a bare error, so a phone could not tell "nothing happened" from "a node exists and I lost the response", and a retry meant a second node, a second worktree, and a second process for one idea.

`services::create_operation` now owns the outcome of that sequence; the route parses, invokes, and maps the result to HTTP. The four states are modelled explicitly and every one of them except "nothing committed" carries the node:

| `outcome` | Meaning | HTTP |
| --- | --- | --- |
| — (`Err`) | Nothing was committed; the same key may retry | 400 / 409 / 500 |
| `active` | Node committed, process running | 200 |
| `start_pending` | Node committed, start never attempted (App not ready, or a restart landed between insertion and startup) | 202 |
| `start_failed` | Node committed, start failed with an actionable error | 207 |

The `outcome` discriminant — not the status code — is the contract. `start_pending` and `start_failed` are never 200, so a client that only reads the status still cannot mistake a committed-but-unstarted node for a running agent. `node-created` is emitted for *every* committed outcome, so other clients discover partial work instead of waiting for a refresh.

**Phase ordering is load-bearing.** Claim (ledger lookup) → commit (node INSERT + key binding in one transaction) → start (I/O, no DB lock held) → record (durable start state). The key binding shares the INSERT's transaction deliberately: a lost response must never orphan a node that no key can find again, and a duplicate retry must never leave a key bound to a node that rolled back. Start happens *after* the commit and outside the writer mutex, so process work never holds a DB lock (issue #1228).

**Retry identity** lives in `agent_node_create_operations` (schema v50). The client generates an `operation_key` once per submitted idea and reuses it for every retry of that submission. The unique `operation_key` is the concurrency fence: a same-key/same-content retry replays the recorded node, and a same-key/different-content request is a 409 (`request_fingerprint` is the SHA-256 of mesh + harness + configuration id + prompt, length-prefixed so no two field splits collide). Terminal size is deliberately excluded from the fingerprint — it is cosmetic and must not make an honest retry look like a conflict. `ON DELETE CASCADE` retires a key with its node, so a deliberately deleted node cannot leave a key that can never create again.

**Compatibility.** `operation_key` is optional. A client that omits it gets the pre-#2331 behaviour (no ledger row, no replay protection), so an already-installed app is never stranded by a rollout.

**Sibling paths.** Both remote surfaces — `/nodes/create` (coordinator-write, `Handler::AgentNodesCreate`) and `/api/nodes/create` (admin, `Handler::NodesCreate`) — run the same `run_create`, so both get this contract. The coordinator-write route and the MCP `spawn_node` tool are agent surfaces: before resolving the configuration they refuse a `person_submits_prompts` harness with `403 person_starts_session`. The desktop and background callers (`commands::agent`, `commands::agent_node`, the Circuit worker) are deliberately exempt: they are in-process, they hold the `AgentNode` they just created, and they report a typed `AgentNodeError` directly. There is no response to lose, so there is nothing for an operation key to protect. They pass `operation: None` and keep the single-insert path.

**Seams.** `AgentStart` (spawn) is a trait used as `&dyn`, so tests can supply a controllable stand-in and assert how many processes were requested. `BlockingWork` (where synchronous DB work runs) is a *type parameter* instead, because its `run` method is generic and a generic method would make the trait object-unsafe; production passes `BlockingPool` (the blocking pool, issue #1380) and tests pass `InlineWork`, because a test's `isolated()` database is installed with `thread_local!` and is invisible from a `spawn_blocking` thread.

**Client behaviour on a committed-but-unstarted node.** Mobile stays on the capture screen and offers the node beside the reason, rather than navigating immediately: `onStarted` unmounts the screen, so jumping to the node would discard the only thing that tells the user what to fix. Android navigates and reports the reason in the same toast.

### Archive list — durable identity and resumability are separate (issue #1065)

The Archive view (desktop probe tab and mobile `ArchivedNodesScreen`, both fed
by `services::agent_node_discovery::discover`) is built from two sources that
answer different questions. **Identity** — does this archived thing exist, with
a row, a worktree and a branch? — lives in `agent_nodes`. **Resumability** — is
there a transcript the harness can pick up again? — lives on disk. The list
must never derive the first from the second: before #1065 it did, so an
archived Terminal node (no `cli_session_id`) or any node whose transcript had
been deleted simply disappeared from the archive while its row and worktree
were still there.

`discover` reads the mesh's nodes once and uses that one read for both jobs:
ids owned by non-archived nodes are excluded from the disk scan (they are
already tracked), and archived rows the disk scan found nothing for are added
as durable entries. A durable entry is keyed by its `cli_session_id` when it
has one and by `node-<id>` otherwise, is labelled with the node's name, and
carries `resumable: false`. An archived node whose transcript *is* on disk is
already in the discovered set, so it keeps the single resumable entry and is
never duplicated or downgraded.

`resumable` is the only thing the surfaces branch on: a `false` entry renders
the node with an explanation instead of a Resume control, because importing it
would create a node whose session id points at a conversation that is not
there. The resume path itself is unchanged, and `agent::spawn::resume_guard`
remains the one place that decides whether a stored `cli_session_id` is a live
resume target (see the anti-pattern in `docs/knowledge-primer.md`).

### Harness provenance travels with the archive entry (issue #2332)

A `session_id` and a readable transcript do not say which CLI wrote them. The
four harnesses with an archive scanner all write UUID session ids, so an entry
with no recorded origin is genuinely ambiguous — and the old import read the
ambiguity as `anthropic`, which is how a Cursor, Command Code or Antigravity
conversation was launched through Claude Code. AGY is the loudest case: it
resumes with `--conversation <id>`, a flag shape no other executor in the
catalogue speaks, so a misrouted AGY conversation has no argv that can express
the resume at all.

`ArchivedAgentNode::provider` is that record. Each scanner stamps its own
adapter id at the point it builds the entry (`anthropic`, `cursor`,
`commandcode`, `agy`), a durable entry carries its row's own `agent_nodes.provider`
verbatim — including a non-resumable one like `terminal`, which is what
explains *why* that entry has nothing to resume — and `None` means **unknown**,
never "assume Claude Code". `node_id` rides along for the same reason: an entry
that reconciles to an archived row with the same `cli_session_id` keeps that
row's reference, so a caller can tell reopening known work from importing
external work. When a disk entry and an archived row describe the same
conversation, the scanner's provenance wins (it just read the transcript) and the
row contributes `node_id`; the row's `provider` is not allowed to overwrite it,
because it can be a stale executor from an older session.

Import is where the value is enforced. `resolve_resumable_harness` splits a Spawn
Option id (`claude:minimax` → `claude`), validates the harness half with
`preferences::harness_capabilities_for` — the known-harness check from #1148,
whose `None` is what keeps an unknown value out of `Provider::from_db_str`'s
Anthropic fallback — and rejects a harness whose capabilities do not include
`supports_resume` (Terminal, DSH). It runs before the first DB call, so a
refused import writes nothing. The id is stored **verbatim** once validated:
a Proxied Provider row keeps its Model Provider choice.

The HTTP route resolves provenance *before* it gates the session id, because the
gate belongs to the harness: `parse_session_id_for_provider` is the shared
dispatcher, so a `ses_…` OpenCode id or an `mvs_…` mcode id is accepted from a
harness that uses that shape while a UUID harness is still refused on anything
else. This keeps the `--dangerously-skip-permissions` argv-injection guard from
#1237 intact, now per harness.

**Compatibility.** A mobile client from before this change sends no `provider`,
and there is no server-side guess that repairs it: only the client that scanned
the transcript knows which harness wrote it. Omission is therefore a 400 with an
explicit "this client is out of date" message, not a silent default. An
installed older APK therefore resumes nothing from the archive — a visible
failure it can be upgraded out of, which is the correct trade against resuming
conversations in the wrong harness. Desktop is unaffected: the probe tab always
had an executor to send.

**Desktop default versus explicit change.** The primary Resume button uses the
entry's own harness. A mesh default provider is kept only when it already belongs
to that same harness — that is how a Proxied Provider user (`claude:minimax`)
keeps running Claude Code through their chosen account. A default pointing at a
*different* harness is replaced, because that is the bug. The `▾` picker stays,
so deliberately launching a conversation under another executor remains an
explicit choice. An entry with no known harness, or one whose harness has no
option here (not installed), shows "Resume unavailable" with the reason in its
tooltip instead of a button the backend would refuse.

**Lifecycle is unchanged.** `node_id` is a reference, not an action: import
still creates a new row, and an entry that happens to match an archived row is
still resumed by importing. Reopening the existing row instead is a separate
decision about node identity and configuration, deliberately not taken here.

### Profile ownership — one process per app-data profile (issue #1521)

Exactly one Buildmesh process may own an app-data profile, and the claim is taken in `setup` before `db::init` and before any worker starts. `instance_guard::with_profile_ownership` owns the ordering: everything that touches the profile lives in `run_profile_startup`, the continuation it only runs for the winner, so a second launch cannot open the database. That is the whole fix — the damage in a two-process profile was never the duplicate window, it was the loser's startup crash sweep running against a database full of live nodes it cannot see (`ProcessRegistry` is process-local), marking the winner's running Agent Nodes suspended so the frontend can resume a second harness in the same Worktree Node.

The claim is keyed on **bundle identifier plus canonicalised app-data dir**, so the stable hub and the `.dev` profile both run at once (they already differ in `http::port_offset` and in their data dir), and so two spellings of one path are one profile. Mechanism: a Win32 named mutex in the `Global\` namespace, created *without* initial ownership on Windows — `Global\` rather than `Local\` because a session-scoped object is invisible to a second Windows session, and an RDP reconnect or a scheduled task resolving the same profile must not become a second primary — the object's existence plus our open handle is the claim, so there is no release step to leak — and an exclusive non-blocking `flock` on `instance-<digest>.lock` in the profile dir elsewhere, where the digest is the same (identifier, profile) fingerprint. Both are released by the OS when the process dies, which is what lets the crash watchdog relaunch into a profile it can still claim.

A losing claim is retried for a moment before it is treated as a second launch, because Tauri spawns an update or restart successor from inside the *outgoing* process's `Exit` event: without that wait a relaunch would hand its activation to a process that is on its way out and leave the user with no app at all. A genuine losing launch restores and foregrounds the owner's window on Windows, appends a line to the profile's `logs/profile-ownership.log`, and exits 0; there is no portable window handle elsewhere, so macOS and Linux exit quietly and the user switches to the running window themselves. The lookup is by **process id**, not window handle: the owner publishes its pid in `instance-owner.pid` the moment it wins the claim, and the loser enumerates top-level windows for that pid, matching the one whose title starts with the shared `MAIN_WINDOW_TITLE_PREFIX` (`Buildmesh - `, set by `lib.rs`). A handle would have been the obvious choice and is the wrong one — `WebviewWindow::hwnd()` answers `RawHandleError(Unavailable)` while `setup` runs on Windows, because the native window is only created once the event loop starts, so a handle protocol has a hole in it that only shows up on a real second launch. A profile that cannot be resolved or claimed is a fatal, *visible* startup error (native message box, plus the same log), never permission to continue: an app that cannot say which profile it owns must not open that profile's database. `InstanceGuard` takes no `tauri::App` and no window, which is what lets a child-process test run the real gate — with a real `db::init` as its continuation — and prove the loser never reaches database initialization.

### Crash Recovery on Startup
`session_lifecycle::recover_from_crash()` (called from `lib.rs` setup) marks any agent nodes still showing `Running` status as `Suspended` during app startup, since a crash means no live process exists. These are then auto-resumed via the `auto_resume_agent_nodes` command on the frontend's first draw. A second sweep, `session_lifecycle::on_exit_sweep()`, runs from the `RunEvent::ExitRequested` callback to handle the graceful-shutdown case the same way; both wrappers live inside the `SessionLifecycle` module so the "exactly one place writes `agent_nodes.status` for suspend sweeps" invariant holds (issue #949, issue #132). The premise "a crash means no live process exists" is now enforced rather than assumed: the sweep sits behind the profile-ownership gate, so only the process that owns the profile reaches it (issue #1521).

### Startup readiness contract (issue #1524)
The window reaches the workspace only after the boot sequence returns a clean verdict, and `src/lib/bootSequence.ts` owns that contract. It runs the boot loaders concurrently and treats a failure as either a *rejection* or a *stored store error*. The second channel is not belt-and-braces: `meshStore.fetchMeshes` and `agentNodeStore.fetchAgentNodes` absorb their IPC failure, write `state.error`, and resolve, so `Promise.allSettled` alone reported a successful boot for a workspace that never loaded (it painted an empty workspace, which reads as data loss). Boot therefore uses the rejecting `meshStore.refreshMeshes` for the Mesh snapshot and cross-checks *both* stores' `error` fields once the loaders settle; both stores clear `error` when a load starts, so a non-null value belongs to the attempt that just ran. `isReady` is set only on a clean verdict, and every failure reaches `<BootErrorPanel>` as one `Source: message` line so the panel's **Retry** can re-run the load.
`agentNodeStore.initAttentionListeners` is the other half: listener registration is a three-state machine (`idle -> attaching -> attached`) with one shared in-flight promise, so React StrictMode's double-mount cannot register an event twice. `attached` is reached only after every `listen` resolves, and a mid-sequence failure makes `agentNodeListeners.attachAgentNodeListeners` roll back the already-registered handles before the store drops back to `idle`. The rollback isolates each unlisten handle: one that throws must not strand the remaining handlers, and must not replace the registration error Retry needs to report (it is logged and the original error is rethrown unchanged). The earlier boolean flag was set *before* the await, which is why a failed attachment was unrepairable: **Retry** short-circuited on the flag and the store stayed deaf to lifecycle events. Do not trade the state machine back for a "have we started?" boolean; the store has no unmount that could clean up a partial attachment, so a half-wired bus would be permanent.

To break unrecoverable restart loops where an expired session ID would otherwise be retried indefinitely:
- **Retry Resume (`↻` inline button):** Re-attempts spawning via `spawnAgent(node.id, node.provider)` with the existing `cli_session_id` (`SpawnIntent::Resume`) for transient failures (e.g. network blips or race conditions).
- **Start Fresh (Context Menu item):** Invokes `restartFreshAgent(node.id)` which calls `spawn_agent` with `resume = null` (`SpawnIntent::Fresh`). The backend `spawn_with_intent` pipeline detects `intent_replaces_conversation(&intent)` and executes `db::clear_cli_session_id(node_id)`, resetting `cli_session_id` to `NULL` in SQLite and launching the agent fresh in the existing worktree with correct terminal dimensions.

**Never-persisted sessions are not resumed in a loop (issue #2137).** The two affordances above are user-driven, so they cannot break a loop on their own. The loop came from the automatic path: `prepare_context` pre-writes a UUID to `cli_session_id` before launching (`SessionIdMode::Assign`), and the frontend's spawn-intent resolver turns *any* non-empty `cli_session_id` into a `--resume <id>` request. A node whose harness died before writing its first transcript (transcript saving off, #2136) therefore advertised a resume target that resolves to nothing, exited immediately, and was relaunched with the same dead id every few seconds — ~160 relaunches observed before a manual kill.

`agent::spawn::resume_guard` owns that, and it is consulted in the PTY reader epilogue, which is the one place that observes both facts the decision needs (this process died, and it was launched with `--resume`). The decision itself is the pure `classify_post_exit`; the DB write and the emits stay at the call site.

- **`resume_attempt` is the gate, not "a fast exit".** Only a `SessionIdMode::Resume` launch can invalidate an identity — a fresh spawn's pre-assigned UUID is not evidence that the conversation it names is missing, so fresh spawns keep their existing `Error`/`Idle` verdict.
- **`UNUSABLE_RESUME_WINDOW` (30 s) is deliberately wider than `EARLY_EXIT_WINDOW` (3 s).** The 3-second window only picks the `Error`-vs-`Idle` verdict; a harness that boots, loads its config and *then* discovers the conversation is gone routinely outlives it. Both exits are the same defect, so both must trip the guard.
- **First strike drops the identity, and says so on the wire.** `note_unusable_resume` returns `DropIdentity` and the epilogue clears `cli_session_id`, so the next auto-spawn resolves to `fresh` and starts a real conversation instead of re-issuing the doomed `--resume`. Clients keep their own copy of that column, so the clearing `Idle` transition carries `cleared_session_id` (`session_lifecycle::on_pty_eof_clearing_session`) and `lifecycleNodePatch` nulls it. Without that, a stale store keeps asking to resume the id the backend just discarded; the backend's old answer was an error, which the frontend answers by rolling status back to `idle` — re-arming the very auto-spawn that made the request, now with no delay at all.
- **`MAX_CONSECUTIVE_UNUSABLE_RESUMES` (3) bounds the repeats** and returns `Exhausted`, which the epilogue answers with `session_lifecycle::on_resume_exhausted` → terminal `Lost`. `Lost` is in `FORBIDDEN_TERMINAL`, so the frontend's idle-keyed auto-spawn effect cannot pick the node up again, and the stale kill at spawn step 2 (`kill_agent_blocking` → `on_idle`) does not resurrect it either. This transition fences only `Archived`: the usual terminal set would block the very `Error` → `Lost` escalation it exists to perform, and it emits `resume-failed` only when the write landed.
- **An exit the guard judged sound resets the budget** — in the reader epilogue, not on the `Spawning → Running` promotion. That promotion fires at `EARLY_EXIT_WINDOW` (3 s), well inside `UNUSABLE_RESUME_WINDOW`, so resetting there wiped every strike from a resume that died at 5 s and the bound was never reached. Giving up also clears the budget, so a later deliberate user retry starts clean.

Two supporting decisions, both deliberate:

- **`spawn_with_intent` falls back to a fresh launch when asked to resume with no stored id** (`ResumeSkipDecision::NoSessionId`) instead of returning an error. There is nothing to resume, and the error path was a hot relaunch loop whenever a client held a stale id. The startup-cause sibling still skips, leaving the node `Suspended` so the user's Resume button stays available.
- **The `Error`-shaped early exit does not carry the cleared id**, because the `agent-lifecycle` event `on_resume_failed` emits carries the failure reason but not `cleared_session_id`. That path cannot loop (`Error` is not the `idle` the auto-spawn keys on), and the fresh-launch fallback above covers the stale id it leaves behind.

Do not move this guard into the frontend or into `resolveSpawnAgentIntent`: it depends on observing a process death next to the launch mode, which only the backend has. Equally, do not "fix" the loop by making `on_idle` respect `FORBIDDEN_TERMINAL` — that write is what clears the recovery `Error` so an explicit Retry Resume / Start Fresh can spawn at all.

### Failed launch of a new conversation
When Buildmesh assigns the session id, it stores the id before the process starts, so a stored id does not show that there is a conversation to resume. The `Error` lifecycle payload carries `new_conversation_failed` when:

- the process exits within `EARLY_EXIT_WINDOW` under `SessionIdMode::Assign`.
- the spawn phases fail and the launch had no id to resume, or resumed an id whose row already carried the record.

A harness that assigns its own ids or cannot resume never gets the record. An id on its node was reported by the harness, possibly by a late hook after the failed launch, or belongs to an older conversation.

With the record and a stored id, the node card (`NodeTerminalOverlay`) says "Agent failed to start" and offers Start fresh first, then Resume: the id stays stored. An `Error` node with an id but without the record offers Resume first, and a node without an id offers Retry. `conversationNeverStarted` (`src/lib/suspended.ts`) reads the record, and only while the payload's status is still the node's status.

### Resume causes, and why regenerate branches instead of continuing (issue #1550)
`SpawnIntent::Resume` carries a `ResumeCause` so argv composition can tell three resumes apart — they look identical until the flags don't:

- `Startup` — crash-recovery auto-resume (`auto_resume_agent_nodes`). Honours `auto_resume_on_startup()`.
- `Explicit` — the user pressed **Retry Resume** / **Resume**.
- `Regenerate` — the user swapped Model Provider on the **same** harness. `decide_resume` accepted the captured `cli_session_id`, so the conversation is still reachable — but the run must not *keep writing to* the transcript it starts from, or a regenerate overwrites the very history it is regenerating against.

`AgentProvider::resume_args_fork(id)` is the argv opt-in for the last case and **defaults to `resume_args`**, so harnesses with no fork flag keep their existing in-place argv. OpenCode uses `prepare_session` to fork through its private API, persists the returned identity, then builds ordinary `--session <fork-id>` argv. Two constraints hold the argv seam:

- The cause rides on `SessionIdModeRef::Resume { id, cause }` rather than as a separate launch flag, so "fork without a resume" is unrepresentable at the only place that builds argv.
- Fork is a per-call-site decision keyed on the resume cause, **not** a `HarnessCapabilities` control, so `capability_recipe_coherence` (which asserts recipe flags agree with the advertised descriptor) is unchanged. Do not promote it to a capability without that test changing too.

Cross-harness regenerate still starts fresh — the captured id is bound to the old harness's session format.

### `AgentNode.branch` is overloaded (base ref vs PR head ref)
The `branch` field on `AgentNode` (see Rust doc comment at `src-tauri/src/models/mod.rs`) means two different things depending on spawn source:

- **Issue-spawned, hand-spawned, and handover-spawned nodes** — `branch` holds the mesh's `base_ref` (resolved via `commands::git::get_default_branch`, typically `origin/main`).
- **PR-spawned nodes** (issue #420, where `source_pr.is_some()`) — `branch` holds the PR's `head_ref` instead. The worktree is cut from `origin/<head_ref>` (or `fork-<owner>/<head_ref>` for fork PRs, issue #443) so the agent lands on the same commits the PR is built from.

**Disambiguator:** `source_pr.is_some()`. When set, treat `branch` as the PR head ref; otherwise as the mesh's base ref.

**Canonical reader:** `provision_workspace` in `src-tauri/src/agent/spawn/provision.rs` (called from `spawn_agent_inner`) derives the actual worktree `base_ref` from this field — see the `worktree_base_ref` block that keys off `node.source_pr.is_some()`. New code that needs the worktree's base ref should NOT reimplement the overload — call into that resolution or use the same `if source_pr.is_some()` pattern. The `commands::agent::create_pr_node` row-creation comment ("the *row* (`source_pr` is set, `branch` is the head ref) and in stage-2's `git fetch origin <head_ref>` worktree adoption") is the other half of the contract: the write side chooses the head ref precisely so the read side's `if source_pr.is_some()` switch lands on the right branch.

A PR head ref is also the branch the new agent is expected to publish back to, so `create_pr_node` refuses to attach another node when a non-archived PR-attached node in the same repository identity already records that exact branch. Other spawn sources record the mesh base ref in the same column but do not publish to it, so they are not owners for this check. The refusal carries the stable `shared-active-branch:` prefix; the desktop wrapper and mobile clients turn it into an explicit confirmation, then retry with `confirmSharedBranch` / `confirm_shared_branch`. The HTTP route maps the unconfirmed refusal to 409. This is a confirmation gate rather than a hard prohibition because a deliberate review/implementation pair can be valid; archived nodes do not block, and repository identity follows the same sibling-mesh rule as worktree-name reservation, with a same-mesh fallback when identity cannot be resolved.

## Agent Process Architecture

### Automated prompt delivery (issue #2674)

`agent::prompt_delivery::deliver` owns automated prompt readiness, guarded
staging, paste settling and bounded Enter attempts. After a submit without a native receipt, `reinforce_submission` waits 4s;
if PTY output has then been quiet for 2s (a draft stuck in the composer, e.g. Codex
treating Enter as a newline), it sends one more Enter. A running turn keeps
the PTY busy, and Enter on an empty composer is a no-op. `LaterTurnSingleEnter`
skips that step: it types the prompt and one Enter, and nothing more once the turn
may have started. Callers supply prepared
text, delivery mode, a process/input stamp and an explicit observation
requirement. A caller can also supply its durable ownership check; delivery
rechecks ownership before queue retries and Enter retries. Process replacement
and human input supersede the request. A refused queue write can be retried;
an uncertain staged prompt is never pasted again by this operation.

Callers select these delivery profiles:

| Caller / mode | Readiness and deadline | Submission and cancellation |
|---|---|---|
| Ordinary first turn without CLI prefill | Adapter ready marker plus 1.5s quiet; best effort at 45s | Timed 1s paste gap, one unobserved Enter; launch input stamp fences user input and process replacement |
| Circuit first turn without CLI prefill | Adapter ready marker, 300s deadline; no best-effort fallback | Required adapter paste evidence and bounded acknowledgement; initial attempt fence plus process/input stamp |
| Staged CLI prefill | Distinctive rendered head/tail marker plus 1.5s quiet, 300s deadline | No second paste; guarded Enter and bounded acknowledgement |
| Auto-submitted CLI prompt | Launch owns submission | No additional Enter; launch is not observed acceptance |
| Ordinary handover | Live process and available input ownership | Timed paste gap and one unobserved Enter; accepted file pointers retain their files if submission is uncertain |
| Coordinator prompt and desktop "Ask agent to split" | Live process, available input ownership and no reported permission request | Timed paste gap and exactly one unobserved Enter, about a second in total; the permission check repeats before Enter |
| Handover to a Circuit-owned or borrowed agent | Live process and available input ownership | Required adapter paste evidence and bounded acknowledgement; incomplete staged delivery raises attention and retains accepted file pointers |
| Circuit later turn, continuation or nudge | Live process, caller's durable dispatch claim | Required adapter paste evidence and bounded acknowledgement; the worker maps the result into its checkpoint/effect journal |
| Circuit retry on an existing live agent | Live process, caller's durable spawn claim | Synchronously require paste evidence and acknowledgement before acknowledging attachment; uncertain delivery parks the step as Unverified |

Live-agent retries deliberately change the former asynchronous submit policy:
previously a staged prompt could attach successfully while Enter failed in the
background. The worker now waits for the bounded delivery outcome. A missing
acknowledgement leaves the spawn effect at `possible_dispatch`, retains the
payload and turn identity, and parks the step for inspection without automatic
redispatch. The node stays `Running`: input may have reached the harness, so
rolling back its turn start would claim knowledge the worker does not have.

The result keeps progress (`NotStaged`, `TextStaged`, `EnterSent`,
`EnterAcknowledged`, `AcceptanceObserved`, or `AutoSubmitted`) separate from why delivery stopped:
superseded ownership, process exit, unverified evidence, or transport failure.
An Enter write is not acceptance. `EnterAcknowledged` reports fresh PTY
output, which can include a redraw when no authoritative receipt is armed;
`AcceptanceObserved` requires the adapter's matching native session receipt.
Antigravity startup-prefill receipts are positive evidence rather than negative
authority because session identity capture is best effort. Antigravity's launch
prompt now auto-submits (`prefill_auto_submits`, see
[providers](providers.md)), so `initial_prompt_delivery` selects `AutoSubmit`
for its Circuit launches (pinned by
`antigravity_initial_prompts_submit_on_launch_without_an_enter_watcher`);
later-turn receipts still use its transcript. Neither result
proves turn completion or approval.
Circuit callers retain canonical payloads and submission digests and own
checkpoint progression. Ordinary callers own attention feedback.

A handover carries a message a person addressed to that node, including Relay
and Mesh Chat messages. It is refused when the node's prompt may hold unsent
text: typed or pasted characters, or keys that recall or complete text. Keys
that add none (Escape, Shift+Tab, paging) do not refuse it, although they
withhold the input stamp from automatic Circuit prompts until the next submit or
clear. The refusal names the unsent text; "ownership changed" is reserved for a
change during delivery. `AgentProcess::claim_handover_input` owns this rule.
`TerminalInput::may_hold_text` tracks it, and a key missing from its short list of
textless keys counts as text. A lone Escape is settled when the next terminal
event opens its own sequence (such as the focus report sent on leaving the
terminal) or when the handover claims the prompt; the claim also advances the
input version, so earlier automatic stamps stay invalid. The rule cannot see the
prompt itself: a menu answered with a bare digit counts as text until
Enter, and text that a harness restores itself after Escape is not detected.

Each process owns a 16,000-byte bounded output observation. Its reader feeds
that instance, so a retired reader cannot add output to a replacement's
delivery proof. The handover caller selects required observation from the
target's Circuit ownership; the delivery module does not consult evaluator
membership. The evaluator keeps its separate classification tail and turn
boundaries. [PTY input](terminals.md#pty-input) documents raw keystrokes and the
canonical/transport/rendered text distinction.

Scripted operation tests in `agent/prompt_delivery/operation_tests.rs` use a
controlled clock and output/input events. Existing paste/count regression names
moved from `circuit::delivery::tests` to `agent::prompt_delivery::tests`; prefill
predicate tests moved to `agent::prompt_delivery::prefill_tests`.

The six former `startup_prompt` tests were removed with the armed-node map.
Their readiness cases now run through the complete operation: absent/recent
output, quiet without the adapter marker, marker plus 1.5s quiet, and the 45s
fallback. Bounded UTF-8 retention and process-generation isolation cover the
per-process observations that replace the armed-only buffer.
The broad `agent::` shard owns these tests, and `scripts/harness-check.mjs` maps their
sibling files and private implementation to that owner. Mock output does not
establish real ConPTY or harness acceptance.

### Provider-binary preflight (issue #823)
`agent::spawn::preflight::ensure_spawn_binary` runs at the top of the launch phase, **before** the PTY opens, and resolves the executable the spawn is about to dispatch. A miss becomes a structured `provider-error` toast naming the harness and the remediation; the terminal is never opened, so a missing CLI no longer surfaces as `'claude' is not recognized` scrolled inside PTY output the user has to read to diagnose.

It checks exactly what `spawn_environment::wrap` will invoke, in the order that function prefers it: the routing's `executable_override` (an absolute path detection already resolved — probed with `is_file`, since `wrap` dispatches that path rather than re-resolving), else the adapter's recipe stem re-resolved through `detection::resolve_spawn_binary`. Because the enriched search (`PATH` + npm prefix bins + user bin dirs + NVM shims) is a **superset** of the GUI process `PATH` a shell lookup would use, a miss means the shell could not have found it either — the preflight never rejects a spawn that would have worked. Keep new harnesses on `resolve_spawn_binary` rather than a bare `which`, or the preflight stops matching what the spawn does.

Two exemptions are load-bearing, both cases where host-side probing would be wrong rather than merely redundant:
- **`Provider::Terminal`** — its binary is the user's shell, which is never missing and never something the user installs; a miss message would be unactionable.
- **Guest-side runtimes** (`EnvType::Wsl`, `EnvType::WindowsInterop`) — the stem resolves *inside* the guest login shell, or on the Windows side of an interop spawn. Probing a `/home/...` guest path against a Windows host reports a false miss and would block a working spawn. This mirrors `launch_routing::spawn_time_executable`, which drops its host override for the same runtimes.

`PreparedLaunchRouting::pinned_runtime()` is how the check learns the runtime when the routing pins one itself: `CodexProxy` selects its npm-shim install during prepare, so its binary must be checked on *that* runtime rather than the one the mesh path implies. `Native` / `Environment` return `None` and inherit the mesh path's runtime — they must not pin one, or a WSL mesh would silently exempt every harness. When adding a routing variant that resolves its own runtime, return it here or the preflight will check the wrong filesystem.

The stem comes from `recipe_binary_for(provider, env_type)` using the **resolved** runtime, never a hardcoded `EnvType` variant: that function maps a runtime onto a `Platform`, and the mapping is platform-dependent (Claude Code's recipe binary is `claude.exe` on Windows and `claude` on macOS/Linux). `ensure_spawn_binary_with` takes the resolver as an argument so tests can force the bare-stem branch without depending on which CLIs the runner has — a test that hardcoded `claude.exe` failed the Linux and macOS CI runners on the first draft of this change (#2160 review). Keep preflight tests off literal stem tables; derive the expectation from `recipe_binary_for` and assert the platform variance separately with `cfg!`.

### ProcessRegistry — Runtime State
Agent state lives in a **static** `ProcessRegistry`: `HashMap<i64, Arc<AgentProcess>>` using `once_cell::sync::Lazy`. The DB is **not** the source of truth for running agents — it's only used for `cli_session_id` persistence across restarts.

### AgentProcess Fields
Each entry holds:
- `child` — `Arc<Mutex<Box<dyn portable_pty::Child + Send + Sync>>`
- Writer channel — takeable internally so teardown can close it before joining the writer thread (issue #1531). Callers enqueue through `write_bytes`; a live sender plus a `recv()`-blocked writer pays the two-second join fallback.
- `queue` — `Arc<InputQueueGauge>` — live message/byte accounting for the writer channel, shared with the writer thread so the drain side can release each buffer as it drains. Without it the byte ceiling could be neither enforced nor observed, since `SyncSender` reports no depth (issue #1530)
- `master` — `Arc<Mutex<Option<Box<dyn MasterPty + Send>>>>` — `take()` on kill/EOF closes the ConPTY (issue #300)
- `reader_alive` — `Arc<AtomicBool>` — set to `false` on PTY EOF; used to detect if an agent is still alive
- `generation` — per-incarnation token assigned at `insert`. `kill_session` and the reader-EOF `reap_incarnation` compare-and-remove against it so an old EOF cannot delete a replacement process (issue #1531)
- `job` — `Option<process_util::JobHandle>` — a Windows Job Object containing the agent's whole process tree (see *Killing the process tree* below); `None` on non-Windows or if assignment failed

The PTY handles are behind `Arc<Mutex<...>>` so the PTY reader thread and Tauri command handlers can both access them safely.

### Killing the process tree (Windows)
`kill_session` must kill **everything** the agent spawned, or a survivor pins the worktree's directory (as its CWD or via an open handle) and blocks removal on close. `taskkill /T` alone is insufficient: it walks *live* parent→child links, so it misses any descendant whose parent already exited — e.g. a dev server the agent backgrounded then orphaned. The fix is a **Job Object** (`process_util::JobHandle`): at spawn we assign the PTY shell to a kill-on-close job, so every process it later spawns is *contained* however it detaches. `kill_session` calls `TerminateJobObject` first (reaches detached/orphaned descendants), then keeps `taskkill /T` + `child.kill()` as fallbacks for the rare case job assignment failed. Assign happens immediately after spawn, before the shell launches the agent CLI, so the whole tree is covered. FFI to `kernel32` is declared inline via `extern "system"` (same no-new-deps pattern as `services::usage.rs`). That sequence lives in one place — `process_util::kill_process_tree_contained(job, pid)` — so the worktree-removal regression exercises the same kill production uses instead of the `taskkill /T` fallback alone. With a job, `taskkill` does not run at all: the job already reached every process, and starting `taskkill` cost each close p50 0.7 s and p95 2–2.8 s on a loaded 24-core host. The pid is optional and the Job Object is terminated either way: a shell that already exited leaves `process_id()` empty while its descendants keep running, and those are the processes that pin a worktree's directory. The fallback walks only the live parent→child links, so a grandchild it cannot reach keeps the worktree's directory pinned as its working directory, and Windows refuses to rename a directory a live process sits in.

Teardown is centralized (issue #1531): compare-and-remove (or `kill_session`'s take of the current entry) claims exclusive ownership of the `Arc`, then cancel input (`close_input`), close the master, terminate/reap the process tree, join worker threads, and revoke Windows restricted-token grants. Natural PTY EOF goes through `reap_incarnation` with the same compare-and-remove so an idle node does not keep a registry slot, writer thread, child handle, or sandbox ACE. When `insert` overwrites a previous incarnation, it runs the same handle/thread teardown but **skips** sandbox revocation — grants are keyed by `session_id`, and the replacement spawn already registered them before `insert`. `kill_session` is the only public way to drop a live entry; an unconditional `remove` would delete a replacement spawn. Node-scoped output Channels stay registered across process incarnations.

### Natural exit on Windows ConPTY
While the reader stays blocked, a child that exits on its own runs none of the teardown above, because that teardown hangs off a reader EOF (`reap_incarnation`) or an explicit kill — and on a 28120 build the reader is not given that EOF. `watch_child_exit` (`agent::process`) is the fill-in: a thread polls `child.try_wait()` every 500ms and, on the first observed exit, `take()`s the master, closing the pseudoconsole and releasing a reader blocked in `pump_pty_output`. It polls instead of waiting because `child` sits behind a mutex that `kill_session` also locks — a blocking `wait()` would hold that mutex for the child's whole lifetime and deadlock the close path — so a contended tick is skipped and retried rather than queued. Without it, that build leaves a node `Running` indefinitely (issue #287).

Two latencies sit between "child exited" and "reader unblocked", and they are not interchangeable. ConPTY starts the child asynchronously: `spawn_child` returns within tens of milliseconds, but a trivial `cmd.exe /c echo` does not reach its exit for seconds under load (measured ~3s on a loaded 28120 host, issue #2371) — and only after that do the watcher's poll interval and the ConPTY teardown that closes the read pipe elapse. Anything budgeting this lifecycle must therefore start its clock at the **observed** exit rather than at spawn. Charging child startup to a teardown deadline leaves under a second of headroom, which is how `windows_natural_child_exit_unblocks_reader_via_watcher` (`src-tauri/tests/pty_spawn.rs`) came to flake under full-suite load while passing in isolation; its sibling unit test `watcher_drops_master_after_child_exit` already measures from the observed exit.

### Worktree Support (git2-based)
The Mesh path is the selected project folder. `git::project` discovers its
nearest containing Git working repository, including nested repositories and
linked worktrees, and validates the relative folder beneath that working root.
Discovery and canonicalization run on blocking threads outside DB connections.
Bare repositories cannot supply a project working directory. Source Git queries,
worktree creation and `.worktreeinclude` use the discovered repository; Mesh
settings and grouping continue to use the selected path. Sync locks and fetch
freshness use the canonical common Git directory, so sibling folder Meshes share
Git coordination while their pool inventories and base refs remain separate.

The fallback mode for a row whose `worktree_mode` is NULL is owned by
`agent::spawn::prepare::DEFAULT_WORKTREE_MODE` (issue #3053). A
fixture-style Rust gate compares the committed
`src/types/generated/WorktreeModeDefaults.ts` artifact byte-for-byte, and
frontend fallback seams import that artifact rather than restating the
string. The artifact carries only the default; the mode values themselves
remain the existing `branched`/`detached` wire strings.

`git::project::resolve` validates the selected folder before Git discovery. A
missing folder reports `Project folder unavailable` with recovery guidance and
the OS error; other folder-access failures retain their OS cause. An accessible
folder whose Git metadata cannot be opened keeps the Git discovery diagnostic.
No fallback guesses a different repository or rewrites saved paths.

**A checkout can be flagged bare, and it is not one.** A repository whose own
config sets `core.bare=true` reports no working directory even though the folder
holds a full checkout; git then refuses the commands that need a work tree
("this operation must be run in a work tree"), so `git status` in that folder
fails and the checkout is invisible to git's working-tree commands.
`git::project::resolve` tells the two cases apart by two kinds of evidence:
the **identity of the files the index names**, and the **repository's own
record of having had a work tree**. The flag itself is read from the
repository's config rather than assumed.

The identity is the first evidence, and not the cached size and timestamps. Git
keeps those as a *change-detection cache*, and it goes stale on the first edit,
so comparing it against the file on disk reports a dirty checkout as missing;
the same comparison lets a file beside a bare repository pass when it happens
to share a tracked path, a size and a modification time. An identity — the
inode and the device it lives on, or on Windows the creation time — survives
an edit, a checkout filter and a line-ending conversion, which is why the
diagnosis reads no file content at all: the bytes on disk need not hash to the
blob the index records — git itself reports such a file as modified — and
reading them would cost a read of each candidate file.

The second evidence covers a file that was *replaced* rather than edited: an
editor that saves by writing a temporary file and renaming it over the tracked
path leaves the path holding a valid, dirty working-tree file under a new
identity, which no identity comparison can recognise. Git records whether a
repository was set up with a work tree — it writes `core.logallrefupdates` for
one, and such a repository keeps a reflog of HEAD's moves — while a repository
created as bare writes no reflog configuration and keeps no reflog, so the
evidence stays with the checkout rather than with a file that merely reuses a
tracked path. The repository's *own*
configuration file is read for that, not the merged one: a global
`core.logallrefupdates` would otherwise make the bare repositories on the
machine look like working ones.

Three cheaper signals are not evidence. The Git directory's *name* is not: a
checkout may keep its data in a separate directory (`--separate-git-dir`), and
that directory may itself be named `.git`, so the name alone does not stand in for the
checkout relationship — the `.git` **file** is the only pointer back to the
checkout, and it is resolved first, with a relative target resolved from the
directory that holds the link file (the way git resolves it) rather than from
the process working directory. The **index** is not evidence either: `git
read-tree` fills a bare repository's index with tree data without writing a
single file, and git only says an index is *usually* absent from a bare
repository; an index copied out of a checkout does carry identities, but they
name that checkout's files, not the ones standing beside the bare repository.
A *path* is not evidence either: a bare repository's index can name
a path that an unrelated file beside it happens to use.

A tracked symlink is staged from the link itself, so the check reads the
link's own metadata instead of following it: a broken symlink is still evidence of
a working tree, and a symlink standing where the index records a regular file
is a different file, not a working tree. Git's symlink emulation is the
exception: with `core.symlinks=false` — the default on Windows — a tracked
symlink is checked out as a plain file holding the link text, and the check
accepts that representation. An indexed pathname is looked up with the bytes
git recorded: on Unix a pathname is a byte sequence and need not be valid
UTF-8, and decoding it lossily would replace the invalid bytes and look up a
different path. The scan is bounded and reads no
file content, so a large tracked file is not loaded into memory.

A checkout whose tracked files are not on disk keeps the plain
wording: there is no evidence it was ever a checkout. For the
mis-flagged checkout the message names the flag and the repair
(`git -C "<path>" config core.bare false`) instead of calling the user's project
"a bare repository", which sends them looking for a bare clone they do not have.
No production path writes `core.bare` — the only writers in the tree are test
fixtures — so the flag came from outside Buildmesh, and the repair is the user's
to run.

`AgentNode.worktree_path` remains the exact owned checkout root.
`project_scope` persists the relative project folder (schema v49); an empty
string records a root project and NULL retains legacy root-cwd behavior.
`env::node_worktree_path` and `node_git_path` resolve checkout ownership and
repository queries; `node_working_path` adds saved scope for provider launch,
hooks, transcripts, builds and directory consumers. These helpers perform no
repository discovery. File-watcher events and `getNodeGitPath` subscribe to the
checkout identity; Project Files browses `getNodeWorkingPath` while status and
diff subscriptions retain the Git identity. Cleanup, close-safety
and sandbox ownership operate on the whole checkout. Non-worktree nodes start
in the selected folder and continue to work without Git.

Cold and warm manual/Issue/PR provisioning validate scope after checkout and
`.worktreeinclude`. A folder absent from that ref fails with its name and ref;
the provider does not silently start at the root. New scoped worktree names
include the Mesh id to separate sibling branch namespaces; blank legacy identities
are not qualified and stay pathless. Spawn-created filesystem identities are
also reserved globally against stored worktree names under the creation
transaction. A warm manual upgrade refuses an existing branch.

Existing materialized nodes retain their saved location and legacy cwd on
resume. An explicit fresh launch of a node without a materialized checkout can save
the newly resolved scope. Resume reconstructs a saved cwd without discovering
the selected source folder; Mesh setting changes do not move the owned checkout
or replace its saved scope.

Automatic launch rejection stays `error`, including when the failure event is
missing or arrives before/after the IPC rejection. A frontend failure fence
keeps idle polling and pane remounts from re-arming it; explicit Retry/Start
Fresh clears that fence. Request ownership prevents old promise settlements
from regressing a newer attempt or reviving a deleted/archived row. Refreshing
the node list after an acknowledged launch is separate from launch failure.
The unusable-resume recovery guard remains responsible for early process exit
and conversation-identity exhaustion.

Buildmesh creates a dedicated worktree per agent node **itself**, via `git2` in `git/worktree/mod.rs` (`create_git_worktree` → `add_worktree_impl`) — for **all** providers, not just cwrap. This prevents concurrent agent node conflicts when multiple agent nodes target the same git repository. Two modes: `branched` (default, a real branch per worktree) and `detached` (a throwaway detached HEAD); both are cut from the configured Base Ref (default `origin/main`), resolved via the crate's one SHA resolver (`git::sha::resolve_sha` with `ShaSource::BaseRef`) with a fall-back to local `HEAD` when the ref is unresolvable (#230, #2533). See `docs/adr/0003-buildmesh-owns-worktree-creation.md` for why this moved off the agent CLI's old `-w` flag, and `docs/adr/0007-extract-git-module.md` for why the worktree lifecycle now lives in the `git` module.

**Failed-add repair (issue #2195).** `add_worktree_impl` returns `AddWorktreeFailure`, which carries an `AddWorktreeFailureKind` alongside the user-facing text; `create_git_worktree` matches the *kind*, never the wording. `RegisteredWorktree` is the one repairable conflict — the target path is already registered as a worktree whose directory is gone — and it prunes stale worktrees then retries once. Everything else (`Other`: a branch-name clash, an unresolvable base ref, a spawn failure) is returned to the user untouched. The classification lives in `classify_worktree_add_failure`, inside the one function that shells out, because git's prose is not a stable interface: current git reports the stale registration as `'<path>' is a missing but already registered worktree`, which contains neither "already exists" nor "already checked out", so the old call-site substring match never fired and the user got raw git output. The exclusion is load-bearing too — `A branch named '<b>' already exists.` also says "already exists", but pruning removes worktree admin entries and never branches, so the old match pruned unrelated worktrees and then failed with the identical message. Pinned by `classify_worktree_add_failure_recognises_the_registered_worktree_conflict`, `classify_worktree_add_failure_excludes_a_branch_name_clash`, `create_repairs_a_stale_worktree_registration`, and `create_does_not_prune_or_retry_a_branch_name_clash`. Adding a new `git worktree add` call site means reusing this failure type, not re-matching git's stderr.

**A failed add is rolled back.** `git worktree add` registers the worktree, creates the branch and writes the index before it checks files out, so a deadline kill (or any later failure, such as a failing `post-checkout` hook) used to leave a registered, half-written worktree whose index lists every unwritten file as a staged deletion. On a slow, nearly full disk this compounded: each timeout left more files on the disk that caused the timeout, and a later launch resuming the same path passed `is_valid_linked_worktree` and could start an agent on the partial tree. `create_git_worktree` now discards whatever the failed call created: anything at the path at that point is the call's own, because a valid pre-existing worktree returns early and any other pre-existing content is refused before git runs. It removes the directory through `remove_worktree_dir_with_retry`, prunes the admin entry that points at the path, and deletes the branch only if it did not exist before the call. If that cleanup itself fails, the returned error says so and names the path. The warm-pool fill (`warm_one_with`) re-rolls its slug only when the computed path already exists; a failed checkout ends the attempt, since it fails the same way under any name and each re-roll repeated the full checkout and its timeout. Pinned by `failed_branched_add_removes_the_partial_worktree_registration_and_branch`, `failed_detached_add_removes_the_partial_worktree`, `failed_add_keeps_a_branch_that_existed_before_the_call` and `a_failed_checkout_ends_the_fill_without_trying_another_slug`.

**Git selection and warm-link repair.** `process_util::git_command` uses the first `git` on the search path. When that is an MSYS2 build (`usr\bin` or `mingw64\bin`), it takes a native `git.exe` instead: the one in the same installation's `cmd` folder, then any other on `PATH`, then the standard Git for Windows locations. The MSYS2 build runs only when none of those exist. An MSYS2 Git writes `/f/...` paths into worktree link files, which native Git rejects with `gitfile does not point to a valid repository`. A warm entry's links are therefore repaired through `sanitize_git_worktree` before a claim moves or checks it out, and before a refresh resets it; without that, a refused Manual claim goes back to the pool and fails the next spawn the same way. Pinned by `a_standalone_msys_git_yields_to_a_native_git_elsewhere`, `manual_claim_heals_a_pool_entry_linked_by_an_msys_git`, `issue_claim_heals_a_pool_entry_linked_by_an_msys_git` and `refresh_heals_a_pool_entry_linked_by_an_msys_git`.

**Worktree Provisioner** (`git/worktree/provision.rs`) is the four-branch decision that turns a Spawn Context into an on-disk worktree (`Reused` / `Adopted` / `Upgraded` / `Created`). The spawn pipeline (`agent/spawn/`) is four phases coordinated by `spawn_agent_inner` (issue #1427): prepare returns **workspace params** (git/disk) and **launch params** (PTY size, prefill, cascade overrides) as separate values; provision takes only workspace params; launch takes the provisioned workspace *plus* launch params; streams register the process. Do not courier launch knobs through the provision DTO — git worktree provisioning does not care about terminal columns. `spawn_agent_inner` acquires the in-flight claim as a named local before the phase calls (never a discarded `_claim` tuple from prepare — that reopens the #650 race). `spawn_with_intent` is the sole owner of `node-spawn-failed` and session-lifecycle Error writes; phase modules return `Result` so Resume can still call `on_resume_failed`. Prepare reads the mesh/node/warm-pool rows into `WorkspaceToProvision`. Provision builds a `SpawnContext` from those fields, hands it to `provision_for_spawn`, and lets the provisioner own post-spawn bookkeeping (forget-after-spawn, name adoption, status writes) internally — a provision `Err` is returned to the orchestrator, not handled here. Base-ref resolution (`SpawnContext.base_ref`) reaches the cold-path `add_worktree_impl` end-to-end via this seam (pinned by `provision_for_spawn_cold_created_uses_spawn_context_base_ref_not_local_head` for issues #230, #248). `.worktreeinclude` is applied by `apply_worktree_include` (`git/worktree/mod.rs`) on every cold-path `Created` and warm-path `Upgraded` outcome — including **recursive directory copy** as of #248 (previously log-and-skipped; pinned by `apply_worktree_include_copies_directory_recursively`).

**What travels with the Spawn Context.** The provisioner also owns the warm-failure cold fallback and the post-success bookkeeping (`forget_after_spawn`, Manual name adoption, `post_spawn_maintenance` trigger) — three sibling inputs (`&ProvisionHooks` for decision flags + `&dyn ProvisionSink` for side effects) travel with the Spawn Context so the spawn pipeline (`agent::spawn::spawn_agent_inner`) doesn't need to thread the entry back out or rebuild the cold context for the retry. The WSL-spelled path the spawned agent will see stays off the Spawn Context and is consumed at command-build time in the launch phase (`agent/spawn/launch.rs`) after `provision_for_spawn` returns — putting it on the Spawn Context would duplicate env-shape logic that phase already owns. PTY size, prefill, and cascade overrides are likewise launch-phase inputs (`LaunchParams`), not Spawn Context fields; the orchestrator passes them straight to `launch_process` rather than couriering them through provision.

### Temporary Mesh

`services::temporary_mesh` creates and discards the folder behind a **Temporary
Mesh** (`meshes.temporary`, schema v57); the decision is
[ADR 0085](../adr/0085-temporary-mesh-owns-its-folder.md). Every mesh delete
passes through `commands::mesh::delete_mesh_inner`, which calls `discard_files`
first. That call does nothing for a regular mesh. For a temporary one it
holds each node's `SpawnInFlightClaim`, kills its agent and Build/Run processes,
closes it through `agent_node::close` (which does not kill by itself), then
removes the folder, and an error
leaves the mesh row in place for a retry. The frontend flow, including rollback
when the first node cannot be created, is `src/lib/temporaryMesh.ts`.

A temporary clone (`meshes.discard_on_close`, schema v59,
[ADR 0087](../adr/0087-temporary-clone-is-discarded-with-its-last-agent.md)) is
created by `create_clone`. Its base ref is the clone's real default branch, which
`commands::mesh::clone_repository` resolves for permanent clones too, so a
repository whose default is not `main` does not start as a drifted root. Desktop close controls call `closeNode` in
`src/lib/closeNode.ts` instead of the store's `deleteAgentNode`. It asks
`get_temporary_clone_close_safety`, which answers `None` unless this is the last
agent of a temporary clone, and otherwise inspects the whole clone through
`git::worktree::clone_safety`. A new desktop close control must call `closeNode`,
or the clone is left behind.

### Worktree Environment

A Mesh's Worktree Environment (ADR 0073, issue #3080) is a setup command and a
list of variables, stored as JSON in `meshes.worktree_environment`. The owner
is `services::worktree_env`; `db::worktree_env` holds its statements and
`commands::worktree_env` its four commands (`get_`, `update_` and `detect_`
`mesh_worktree_environment`, and `preview_worktree_variables`). The
provisioner in `git/worktree` is unchanged and still names no service.

| Step | Where | What happens |
|---|---|---|
| Pool fill | `warm_pool::run_pool_setup` | After the checkout, the setup command runs in the entry's project folder. Success records `warm_worktrees.setup_fingerprint`; failure removes the worktree and returns the error to the fill's backoff. |
| Spawn | `agent/spawn/provision.rs` → `worktree_env::prepare_node` | Maps the provision outcome to a `WorktreeOrigin`, runs the setup command when `setup_is_due`, then resolves the node's variables. |
| Launch | `agent/spawn/launch.rs` → `worktree_env::apply_to_command` | Sets each variable the command does not already carry and lists it in `WSLENV` for WSL launches. |
| Build, Run, Terminal | `commands/build_run.rs` | The same variables, for Worktree Nodes. |
| Circuit verification | `circuit_worker/verification_run.rs` → `worktree_env::apply_to_process` | The same variables, when the check runs in a node's worktree. |

`setup_is_due` is the whole rule: a created worktree always runs setup, an
adopted pool entry runs it when its fingerprint differs from the current
command, and an existing worktree runs it only while
`agent_nodes.worktree_setup_pending` is set. That flag is written before the
command starts and cleared after it succeeds, so a failed launch retries setup
and a resumed node does not repeat it.

`ports::ensure_slot` gives a node its Worktree Slot. It keeps the stored slot
unless another live node holds it, otherwise it picks the lowest slot that no
live node holds and whose ports are unbound, and claims it with a conditional
update that fails when another node took it first. A node with no slot (the
range is exhausted, or the database is unavailable) starts without worktree
variables and logs a warning; it is not a launch failure.

The setup command runs through `process_util::run_command_logged`, which writes
output to a file rather than a pipe: an install can print more than a pipe
holds, and the deadline loop does not drain pipes. `cmd.exe /d /s /c` runs it
on Windows, `sh -c` elsewhere, and `wsl.exe -e sh -lc` for a WSL Mesh on
Windows.

**Resume:** worktrees are created only when the directory does not already exist (the `if !host_path.exists()` guard in `agent/spawn/provision.rs`), so resume simply re-spawns inside the existing worktree — no re-creation, and none of the old `-w` "already checked out" failures.

**A failed spawn records why.** The spawn failure paths write the `Error`
lifecycle transition *with the reason*, which becomes the lifecycle message.
The deferred attempt (`on_error_if_pending`), a panicked spawn future and a
circuit's failed initial-prompt delivery go through
`session_lifecycle::on_spawn_failed`. The orchestrator's `record_launch_failure`
picks `on_new_conversation_failed` when the failure gets the record described in
[Failed launch of a new conversation](#failed-launch-of-a-new-conversation), and
otherwise `on_resume_failed` for a resume or `on_spawn_failed`.
`every_spawn_failure_path_records_its_reason` checks each of those files for the
reasonless fallback. The desktop toasts the reason from the `node-spawn-failed`
event, and the persisted lifecycle snapshot keeps it — so the reason survives a
restart and rides the `agent-lifecycle` event. The generic "agent process error"
fallback is for callers that genuinely have no reason to give, not the default
for a spawn that failed.

**A deferred attempt is not a failure.** The orchestrator returns
`SpawnOutcome::Skipped` for several reasons (a spawn already in flight, a
cleanup generation owning the node, a startup resume it declined) and, for a
`Suspended` node, leaves the row alone so the user's Resume / Regenerate
affordances stay reachable. `on_error_if_pending` therefore writes `Error` only
when the row is still `Pending`, and the `node-spawn-failed` payload says
whether the node was actually marked failed (`node_failed`) — a client must not
paint a deferred node red or raise an error toast for it. The skip reason names
no cause, because `SpawnOutcome::Skipped` carries none — the orchestrator's
skip reasons are indistinguishable at that point.

**A failure that could not be recorded is still a failure.**
`on_error_if_pending` has three outcomes, and they must not collapse into each
other: `PendingFailure::Failed` (the row was `Pending`, the `Error` write
landed), `PendingFailure::Deferred` (the row was left recoverable on purpose),
and `Err` (the status lookup or the lifecycle write itself failed). The `Err`
arm is **not** a deferral — the row's state is unknown, the node may still be
stuck on `pending`, and a caller that reads it as a deferral leaves the user
with a stuck node and no explanation. `commands::agent::spawn_failure_report`
maps it to `node_failed: true` and appends *"(the failure could not be
recorded: …)"* to the reason, so the toast names both the failure and the
write that failed. The same holds for the fresh-spawn and panic paths: a
lifecycle write that fails is named in the reason the user is shown
(`commands::agent::unrecorded_failure`).

**Spawn-path subprocess budgets (issue #1229).** Every git CLI call in `git/worktree/` — the three mutators in `mod.rs` and the fetch helpers in `provision.rs` — runs on, or directly feeds, the click-to-terminal path (the provisioner's four branches, the PR-creation command that reuses the same primitives, and the warm-pool refresh), so none of them may use `Command::output()`/`status()`: both wait forever. The two wedges are a full checkout (`git worktree add` runs smudge/clean filters, and git-LFS pulls over the network) and a contended `.git/index.lock`. All of them route through `git::worktree::run_bounded_git`, a seam over `process_util::run_command_with_timeout` that kills the process tree on the deadline, records the wedge via `diagnostics::record_git_subprocess_timeout`, and names the command in its error — so the spawn-failure toast says which command gave up rather than showing a bare git error. Budgets are `GIT_TREE_TIMEOUT` (120s — `worktree add` and `checkout`, which can legitimately write a whole tree), `GIT_LOCAL_TIMEOUT` (30s — `worktree move`, `reset --hard`, the `remote get-url/add/set-url` trio, `rev-parse`), and `git::sync::SPAWN_FETCH_TIMEOUT` for the fork-head fetch. `reset --hard` is deliberately on the cheaper tier despite writing a tree, because a wedged reset leaves a warm-pool entry in `refreshing` with no path back to `available`: a bounded failure the pool retries beats an unbounded one it cannot. Adding a git shell-out under this module means `run_bounded_git`, not `run_command_with_timeout` directly — `spawn_path_git_shellouts_are_all_budgeted` scans both modules' production code so an unbudgeted call site fails the suite, and `run_bounded_git_surfaces_a_hung_command_as_a_named_err` pins the behaviour with a real wedged process. On Windows the command runs in its own Job Object: the deadline terminates the job, which reaches a descendant whose parent already exited and needs no extra process, where `taskkill /T` (now only the fallback when assignment fails) missed that orphan and, on a loaded host, stretched a one-second deadline past ten seconds. A command that finishes in time releases the job without killing it, so a process it deliberately left running (git's fsmonitor daemon, a background `gc`) survives.

**Auto-sync on spawn (issue #213, relaxed by ADR 0020):** before creating a *new* worktree (resume doesn't re-sync), `git::sync::fetch_origin` runs `git fetch <remote>` + `git pull --ff-only --no-rebase` on the parent mesh. The `--no-rebase` is required to defeat a global `pull.rebase=true` config — a rebase on a diverged history would write conflict markers to the working tree, silently mutating the user's local branch on what's supposed to be a read-only step. The sync is best-effort: dirty parents, no-origin repos, and already-up-to-date branches are silent; a fetch failure, diverged history, or unreadable repo surfaces a `mesh-sync-warning` toast (frontend label: `Sync`) and spawn proceeds from local HEAD. See `docs/adr/0001-auto-sync-mesh-on-node-spawn.md` and [[buildmesh-pull-rebase-default]].

**Spawn-time fetch TTL + background mesh sync (ADR 0020):** the spawn-time auto-sync is SKIPPED when the mesh was successfully synced within `git::fetch_freshness::SPAWN_FETCH_TTL` (5 min) — the background worker (`services::pool_worker`) re-fetches each idle worktree-enabled mesh on `BACKGROUND_SYNC_INTERVAL` (3 min, gated on last *attempt* so an offline machine doesn't hammer retries) while the mesh has a spawn provision inside `BACKGROUND_SYNC_ACTIVE_WINDOW` (1 h); terminal output from an already-running agent does not count. After that window, consecutive successful background fetches confirmed not to advance the base ref back the mesh off through 6/12/24 min to a 30-min cap; an advancing fetch or a non-busy fetch failure restores the fast cadence, while unknown comparison states (`NoUpstream`/`ComparisonFailed`) are not quiet-upstream evidence. When the ref advances the worker triggers `warm_pool::on_fetch_completed`, so both the mesh and its warm pool stay fresh without a network round-trip on the click-to-terminal path during active use. The first spawn after a dormant quiet mesh has backed off may pay the spawn-path fetch, but the TTL rule itself is unchanged. All fetch paths stamp the registry via the `locked_*` wrappers in `git::sync`; the PR-head fetch is not skipped (correctness, not freshness — `locked_fetch_pr_head` fetches on each PR spawn); the manual Sync command is the "latest right now" override. Do NOT add a new fetch call site that bypasses `locked_fetch_origin` / `locked_do_sync` — it would fetch without stamping freshness and reintroduce redundant spawn-time fetches.

**A permanently failing background fetch pauses the mesh (issue #2832):** the three-minute attempt cadence suits a *transient* failure (offline, timeout, network) and not a *permanent* one. `git::fetch_failure::classify_fetch_failure` sorts a failure from git's own stderr: permanent means a retry is expected to keep failing until the mesh's configuration changes (the remote lacks the branch — `fatal: couldn't find remote ref refs/heads/main` — or the remote is gone, or the credentials are refused); transient means the next attempt may well succeed. The markers are narrow on purpose — "not found" is matched only in git's own `repository '…' not found` shape, so an HTTP error body that mentions it does not read as a missing repository. A permanent failure pauses that mesh's background sync for at least an hour (`git::fetch_failure::PERMANENT_BASE_INTERVAL`), doubling per further failure and capped at 24 h, and the pause is checked BEFORE the attempt clock and the repository probe, so a paused mesh costs a map lookup per tick. The record is keyed on the mesh's identity and its *configured* `base_ref` — changing that setting resumes the sync at once — and a successful fetch clears it, so a repaired remote is picked up rather than waited out. Transient failures used to keep the three-minute retry unconditionally; since issue #2969 deadline (`Timeout`) and transport (`Network`) failures are their own classes and repeated ones back off on a graduated schedule (3 min, 6 min, 12 min, 24 min, capped at 30 min, reset by a successful fetch), while other transient failures keep the fixed cadence. The same issue bounded how many fetches run at once: `git::fetch_gate` admits at most `BUILDMESH_FETCH_CONCURRENCY` network fetches process-wide (default 3, at most a third of them background), foreground callers wait boundedly and ahead of background ones, background callers defer without recording an attempt, and `git::sync_lock`'s coalesced variants let a concurrent caller for the same repository share the in-flight fetch instead of queueing a duplicate behind it — a deferral is `FetchError::Busy`, never a fetch failure. The reason is surfaced once on the mesh through the existing `mesh-sync-warning` channel, naming the branch the remote lacks and offering the remote's actual default branch; Buildmesh does NOT rewrite `base_ref` itself (issue #2832's out-of-scope list). The DIAG line splits the two kinds — `bg_sync=att:N/adv:N/fail_perm:N/fail_trans:N/last_ms:N` — so a climbing `fail_perm` reads as a misconfigured mesh and a climbing `fail_trans` as the network.

**Warm pool default (schema v24, ADR 0020):** `pre_spawn_pool_size` defaults to `1` (pool ON) for new meshes, with a one-time flag-gated backfill (`pool_default_backfill_v24`) for existing worktree-enabled meshes. Opt out per mesh via the Worktrees Probe.

**Meshes that are not git working repositories are not poolable (issue #2348):** `warm_pool::mesh_repo_unusable` is the precondition both git-shelling pool paths consult before doing any work — the idle fill and the ADR 0020 background sync. It answers with `git::project::resolve`, the same gate `create_git_worktree` applies before it touches anything else, so a Mesh whose folder cannot be opened as a git working repository is skipped outright: it can back neither a warm worktree nor a background fetch. The wording is "cannot be opened as" rather than "is not" because `resolve` also rejects a missing or unreachable folder (an unplugged drive) and a bare repository — the reason travels with the single log line, and no caller reports success. The probe is a cheap libgit2 open (no subprocess, no DB) and is only reached when work is actually due — a fill deficit, or a background-sync interval — so an at-target Mesh pays nothing for it. On the sync path that backoff is the worker's own attempt clock: a suppressed Mesh is stamped (`fetch_freshness::note_attempt`) exactly as if a fetch had been tried and failed, because the fetch it skipped was the only thing that would otherwise have written the stamp, and an unstamped Mesh would re-probe on every tick (2 s while any Mesh is active) instead of once per interval. `note_attempt` never writes `last_success`, so such a Mesh still fetches on spawn. It is not latched: a Mesh whose folder is re-mounted, moved or `git init`-ed mid-session becomes poolable again on the next pass with no restart, and only the *log* is latched — one WARN per `(mesh_id, path)` per app run, so a re-pointed Mesh still reports itself and a second Mesh on the same folder is not silenced. `refresh_stale_warm_worktrees` is deliberately not gated: it runs only from a fetch that advanced the ref (unreachable for an unpoolable Mesh now) or from a post-spawn maintenance pass, and reports once per spawn rather than once per tick. Any failure that is not a rejected folder (a locked repo, a mid-checkout mesh) still falls through to the caller's existing error path. Before the gate, one such Mesh produced a doomed `git worktree add` plus a WARN on every idle tick *and* a `fetch_origin: path ... is not a usable git repo` WARN every `BACKGROUND_SYNC_INTERVAL` — 982 lines in one day of hub log, drowning the diagnostics people read while investigating status problems.

**A pool that cannot fill backs off, and says so (issue #2602):** the #2348 gate above stops a Mesh whose *folder* is unusable. A Mesh whose folder is fine but whose `git worktree add` fails deterministically — a tracked path Windows refuses to check out (`playbook app icon.png:Zone.Identifier`), say — is a different failure, and it used to repeat on each worker tick: a `git worktree add`, a `warm_worktrees` row and a WARN line every 30 s for as long as the app stayed open. `services::warm_pool_backoff` gives each Mesh its own retry policy: after a failed fill the next attempt waits 30 s, then 60 s, then 120 s, … capped at 30 min. The record is dropped when the Mesh's HEAD or settings change (the *fingerprint* — path, base ref, pool size, worktree container, repository HEAD) or when a fill succeeds, so a repaired Mesh recovers on the next pass instead of waiting out the interval; the HEAD rides along on the libgit2 open the #2348 probe already makes, so the fingerprint costs no extra open. The log reports the first failure and each escalation, and goes quiet once the interval stops growing — a Mesh that stays broken produces a handful of lines, not one per 30-second tick. The failure is also on the Mesh's health surface (`MeshHealth.pool_fill_failure`, filled in by `commands::git`): the backoff is invisible by nature, so the Repository probe's "Health and recovery" section is where the user learns their pool is broken. The record is in memory — the pool's bookkeeping is durable, its retry policy is not, and a restart is a natural reset.

**A pool entry that a project uses is left alone:** a user can add a pool entry's folder, or a folder inside it, as a second Mesh. A pass over the pool can work through a list that it read earlier, so right before it touches an entry's folder it reads the folders of all Meshes and then checks that the entry's row still exists (`git::worktree::warm::is_still_pooled`), with no database connection held. If a Mesh uses the folder, or the row is gone, the folder stays as it is. The startup reconcile, a failed setup command and the cleanup of orphaned `claimed` rows delete through `remove_if_still_pooled`. The cleanup of orphaned rows (`tear_down_warm_worktree_path`) deletes the plain folder only when that delete failed, because removing through Git first frees the name for a later `git worktree add`. It reads the database before each of the two deletes, so no caller may hold the writer mutex across it: a slow delete would block every other write for seconds. A claim drops the row of such an entry and the spawn goes cold. Every claim that takes an entry out of the available ones, or puts it back, emits `pool-count-changed`. The freshness pass skips such an entry before it marks it `refreshing`, and leaves its row. An entry that a spawn claimed after a pass read its list belongs to that agent: a drain deletes only a row that is not `claimed` (`take_warm_worktree`), and the freshness pass marks only a row that is still `available` (`mark_warm_worktree_refreshing`), each in one statement, and both leave the folder alone when no row matched. The drains and Mesh deletion delete the row before the folder, so they do it differently: a drain deletes the row after the project check and leaves the folder alone when there was no row to delete, and Mesh deletion reads the folders of all Meshes before it lists the entries. Deleting the Mesh that uses an entry drops the row first (`services::mesh::release_worktrees_used_by`) and the Mesh second. A pass that no longer sees the Mesh therefore finds no row either, and the entry does not return to the pool with the user's files in it. If the Meshes cannot be read, no folder is deleted, reset or handed out: a drain keeps the row, a row just claimed for a spawn goes back to `available`, and Mesh deletion stops before it changes anything.

**Close/removal (optimistic + deferred):** closing a node is split in two. Phase 1 (`services::agent_node::delete`) kills the process tree (via the Job Object — see *Killing the process tree* above, so a dev server the agent spawned can't keep the directory pinned) and, in one transaction, deletes the `agent_nodes` row *and* enqueues the worktree into `pending_worktree_removals` — fast and authoritative, so the UI drops the node at once. The slow recursive directory delete (`remove_one_worktree`) runs as a background drain (`process_pending_removals`) that dequeues only on success; an app quit mid-cleanup is resumed by the startup reconcile in `lib.rs` `setup()`. Net: "node gone from UI" no longer implies "directory gone" — close is eventually-consistent on disk. See `docs/adr/0004-optimistic-node-close-deferred-worktree-removal.md`.

**Blocked cleanup (issue #2139, ADR 0043):** a removal that cannot complete is a *blocked cleanup*, not a toast that repeats. The drain (`process_pending_removals`) records the failure on the queue row — which step failed (the `git::worktree` operation vocabulary), the OS error, the attempt count and a backoff deadline — and asks for an event only when the blocker's *signature* (`operation: error`) is new, so an unchanged block warns once and then at most once an hour while it persists, instead of once per drain. Entries inside their backoff window (5 s doubling to 5 min) are not attempted at all. A removal whose working directory is already absent still reclaims a leftover `<path>.removing` staging sibling and prunes the orphaned git admin entry, so an interrupted removal can no longer leak either; failure to finish either half keeps the queue entry alive. The `worktree-cleanup-failed` event carries the node identity, the full path, the failed operation, the error, the attempts and the next retry, and records a toast plus an actionable card in the Host Notifications Probe. The bell sits immediately left of Zoom; the recovery dialog opens only after the user chooses Resolve. That dialog lists the live cleanup queue from `list_pending_worktree_removals` and offers Copy path / Copy diagnostics / What is holding it? / Retry / Keep worktree. "Keep worktree" is not a no-op: if a removal had already moved the worktree to its `<path>.removing` staging name, the staged copy is moved back, and the reply says whether the restore was complete. Diagnosis (`worktree_blockers`) is read-only and reports one row per process: those living in the tree (executable inside it, or a working directory inside it, including 32-bit WOW64 processes) and those that only hold a handle inside it, read from the system handle table, with the handle count, whether the process has already exited, and the recovery that fits. `retry_worktree_cleanup` honours the warm-pool claim guard exactly as the drain does, so a manual retry never removes a live agent's worktree; and `release_worktree_cleanup_blocker` re-diagnoses and refuses a pid that is not a current blocker, so an id-reused process cannot be terminated; `release_worktree_cleanup_handles` closes one diagnosed process's handles inside the tree under the same refusal and leaves it running. The dialog's Force remove applies each holder's recommended recovery after one confirmation.

**A worktree that a project uses is kept:** a user can add an agent's worktree, or a folder inside it, as a second Mesh. Immediately before each removal, after the warm-pool claim check, the drain and the manual Retry read the folders of all Meshes (`git::project::is_used_by_a_project`, the comparison the Repository view uses). When the worktree is or contains one of them, the cleanup ends the way "Keep worktree" does: the folder, the git entry and the branch stay, a folder that was already moved aside is moved back, and the queue row is deleted. A row left in the queue would delete the folder on a later drain after the user deletes that Mesh. For the same reason `services::mesh::release_worktrees_used_by`, called before a Mesh is deleted, ends each queued cleanup of a worktree that is or contains the Mesh's folder in that way. If a folder cannot be moved back or a row cannot be deleted, it returns that error and the Mesh is not deleted. The queue row goes before the Mesh does, so a drain or a Retry that is already running reads the row again after its project check: if the row is gone, it leaves the folder alone and Retry answers `Gone`. The drain reports the kept folder once through an event of its own, `worktree-kept-for-project` (`WorktreeKeptPayload`: node name and path), which the frontend shows as an information toast without a Resolve card. `worktree-cleanup-failed` stays for cleanups that are still queued. Retry answers `UsedByProject`, which means, like `Gone`, `Claimed` and `QueueReadFailed`, that it did not delete the folder. If the folder cannot be moved back or the row cannot be deleted, the row stays as a blocked cleanup with the operation `keep-worktree-for-project`. If the Meshes cannot be read, nothing is deleted and the row stays: the drain is silent and tries again, Retry answers `QueueReadFailed`.

**Automatic recovery (ADR 0067):** the removal path never terminates anything, and never touches a running program. Before a failure is recorded, `remove_recovering` closes handles left inside the tree by processes that have an exit code, then — when no process lives in the tree, a holder is visible in the handle table and every file and folder in the tree can be opened for deletion — deletes the folder in place instead of staging it by rename (operation `delete-worktree-in-place`). A delete in place writes a `<path>.removing-in-place` marker first, so an interrupted one is finished by the next removal of that path, and Keep worktree reports it as partly deleted. The drain examines a blocked entry on its first three attempts and every sixth after (`recovery_due`); a manual retry always does.

