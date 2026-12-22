# Relay

Status: current

Audience: developers changing Relay, the Fleet Rollup, read cursors, or a
client that shows them. The user-facing description is in the
[user guide](../user-guide.md#relay); the words are defined in
[CONTEXT.md](../../CONTEXT.md).

Relay is the cross-Mesh view: one queue of the nodes that are waiting on a
person, one timeline of what every node and Circuit Run reports, and one
composer that reaches Companion or any node. It is a Shell Mode beside
Workspace. It replaces neither the per-Mesh Channel nor the terminals. The Mesh
sidebar and the Probe panel are mounted in both Shell Modes (`App.tsx`); Relay
has no Mesh list of its own.

## What owns what

| Concern | Owner |
|---|---|
| Wire types | `src-tauri/src/models/relay.rs` (camelCase on the wire) |
| Tables, retention, cursors, unread counts | `src-tauri/src/db/relay.rs` |
| Promotion, resolution, sending, check-ins, events | `src-tauri/src/services/relay.rs` |
| Fleet Rollup, stall detection, digest, Companion baseline | `src-tauri/src/services/relay_rollup.rs` |
| Tauri commands | `src-tauri/src/commands/relay.rs` |
| HTTP routes | `src-tauri/src/http/routes/relay.rs`, table in `http/router.rs` |
| Desktop IPC wrappers | `src/lib/tauri/relay.ts` |
| Desktop state and sync | `src/stores/relayStore.ts` |
| Composer grammar | `src/components/Relay/relayRouting.ts` |
| Desktop surface | `src/components/Relay/`, `src/components/TitleBar/ShellModeSwitch.tsx` |
| Shell Mode | `src/stores/uiStore.ts`, `src/lib/navigationSnapshot.ts` |

## Storage

`relay_messages` is a dedicated table, so showing the stream does not load any
Channel.

- `seq` is the `AUTOINCREMENT` row id. A change to a stored row deletes it and
  inserts it again, so `seq` only ever grows and "everything after `seq` N" is
  a complete catch-up, including rows that changed.
- `message_id` is unique. A promoted Channel message gets the id
  `m/{mesh id}/{Channel message id}`, so promoting the same message twice
  changes nothing.
- The table keeps the most recently written rows, by `seq`: 2,000 `progress`
  rows (`RELAY_PROGRESS_RETENTION`) and 5,000 of everything else
  (`RELAY_RETENTION`). The two limits are separate so that frequent updates
  never push out a merge or a failure, and a row is never pruned by the write
  that stored it. Deleting a Mesh deletes its rows and its read cursor, then
  tells clients to reload.

`relay_read_cursors(scope, read_at)` holds one row for Relay (`relay`) and one
per Channel (`mesh/{id}`). A cursor only moves forward: a write keeps the
larger of the stored and the offered time.

## What reaches the stream

Every Channel write passes through `relay::observe_channel`, which asks
`relay::category_of` whether the message is a milestone.

| Category | Source |
|---|---|
| `needs_you` | A node asked a question, wants a permission, or waits for input |
| `blocked` | A Circuit Run paused for the operator |
| `failed` | A node's status became `error` or `lost` |
| `pr_merged` | A pull request card whose state is merged |
| `circuit_outcome` | A Circuit Run finished, failed or was cancelled |
| `progress` | A substantive message from a node (see [Progress updates](#progress-updates)) |
| `check_in` | A check-in posted through the check-in route |
| `directive` | A message the user sent to a node from Relay |
| `reply` | The first thing a node says after a Relay directive |
| `companion`, `action` | A Relay Companion answer and its action cards |

Ordinary status changes, short messages, opened pull requests and Channel
conversation stay in the Channel. A stalled node is not written to the stream
(`category_of` has no category for it); it exists only in the Fleet Rollup.

A `needs_you` or `blocked` row is resolved, not removed. A later status for the
same node sets `resolvedAt`, and each recorder sweep calls `reconcile()` to
settle rows whose node no longer waits or no longer exists.

A reply is matched in memory: sending a directive registers the node in
`ReplyWaiters` for six hours, and that node's next transcript message is
promoted as `reply`. A desktop restart forgets the waiters; the reply is then
only in the Channel.

## Progress updates

`mesh_room_activity::record_transcript` copies what a node says into its
Channel when a turn ends and on every recorder sweep. A sweep reads the
transcript window once and posts:

- the latest message, whatever its length;
- the substantive messages written since the last one it recorded, at most
  eight (`MAX_CATCH_UP`), each placed just before the latest message because a
  transcript turn carries no time of its own.

Messages are kept up to 4,000 bytes (`MAX_TURN_TEXT`). The Node Glance keeps
its own 600-byte preview.

`is_substantive` decides what is worth the cross-Mesh timeline: at least 120
characters, or at least 40 with a word that reports a finding (`found`, `root
cause`, `fixed` and similar). A message that ends with a colon introduces a tool
call and is not promoted. A `progress` row is left out of the Relay unread count
and of Companion's recent milestones.

## Fleet Rollup

`relay_rollup::rollup` is a projection of current state. It reads the node
list, the Circuit Runs that are pending, running or paused, and the unread
counts. It does not read `relay_messages` and makes no model call.

- **Needs You**: nodes whose live status is waiting on the user, and paused
  Circuit Runs, oldest first.
- **Stalled**: a running node with no lifecycle event, transcript or status
  change for 20 minutes (`STALL_AFTER_MS`), or three errors in a row
  (`ERROR_LOOP_THRESHOLD`). Both are constants; there is no setting.
- **Working**: every node that is spawning or running, and every Circuit Run
  that is pending or running, oldest first. A node's text is its latest
  semantic turn description. A run's text is the title of the issue or pull
  request that triggered it (`issue.title`, `pr.title` in the run context),
  or the name of its source node, followed by the step that started last.
- A paused run's card carries `runId` and the Circuit's name, so a client can
  open the run.
- **Active**: a Mesh with a live node or a live Circuit Run.
- **Idle**: every other Mesh, by name only.

The desktop draws Needs You, Stalled and Working. Active and Idle stay on the
wire for Companion's baseline and for other clients; the desktop's Mesh list
is the sidebar.

Stall detection lives in the in-memory `ActivityTracker`. After a desktop
restart the tracker is empty, so the last activity falls back to the node's
stored status-change time until the first sweep feeds in the transcript's
last write. A node that went quiet more than 20 minutes ago is reported on the
first rollup. The errors-in-a-row count starts again from zero.

The digest (`relay_rollup::digest`) is built for one Mesh when a client asks
for it. It counts finished turns, merged and opened pull requests, questions,
failures and Circuit outcomes over the last 24 hours from the Channel. It has
no commit counts. Companion's baseline uses it; the desktop does not call
`relay_digest`.

## Circuit Run outcomes

`mesh_room_activity::circuit_message` writes the row for a finished run. Its
`circuit` field carries:

| Field | Source |
|---|---|
| `subject` | The triggering issue or pull request title; otherwise the title of the source node's pull request card in the Channel; otherwise the source node's name |
| `nodeId`, `nodeName` | The run's source node, or the node of its latest step |
| `lastStep` | The step that started last, left out for a completed run |
| `durationMs` | Creation to the final state |

`source_agent_node_id` is cleared when the source node is deleted, which is the
usual end of a review run. The node is then read from `source.agent_id` and
`source.name` in the run context, which outlive it (`CircuitRunWork` in
`db/mesh_room.rs`).

The run number is not written into the text. Clients keep it in `runId` for a
tooltip or a link. A sweep rewrites a stored row that has no `subject` once one
can be found, so rows from older builds gain their names; `observe` replaces the
promoted copy too.

## Desktop surface

| Part | Component |
|---|---|
| Event types, Full messages and the one-Mesh picker | `RelayStreamHeader` in `RelayStreamPane.tsx` |
| Needs You and stalled lines | `RelayAttention.tsx` |
| Working count and list | `RelayWorking.tsx`; a node's text is its newest update in the timeline, then the rollup's text |
| Timeline rows | `RelayRow.tsx`, one row shape for every category; `rowSources` in `relayText.ts` decides which rows name their source and which start a new rail |
| Event icons | `RelayIcon.tsx` |
| Mesh and node names | `RelaySource.tsx`: a Mesh opens its Channel, a node opens in Workspace, a run opens in the Circuits Probe |

`kindsOf` in `relayStore.ts` files each category under the event types of the
header. An empty choice means everything. The types, the Mesh and **Full
messages** are saved in local storage (`buildmesh.relay.view.v1`); a saved Mesh
that no longer exists is ignored. The timeline draws the newest 200 matching
rows and adds 200 for each **Show earlier**.

A send clears the Mesh picker, and clears the event types unless **Messages** is
one of them, so the message just sent is shown.

## Recorder sweeps

The Channel recorder in `services/mesh_room_activity.rs` sweeps every two
minutes. The first sweep after start is full. Later sweeps cover only Meshes
with a live node or a live Circuit Run (`sweep_scope`), and the GitHub sweep
covers only Meshes with a live node or an open pull request card
(`github_sweep_scope`). `mesh_room_activity_tests.rs` pins both scopes.

## Companion in Relay

A Relay prompt starts a Companion task with `relay: true`. Its brief carries
the fleet baseline (`relay_rollup::baseline`): the rollup plus the 30 most
recent milestones, cut to 60,000 bytes. Companion's answer and action cards are
written to the Relay stream. A prompt addressed to one Mesh (`@mesh`) is also
recorded in that Mesh's Channel; a prompt with no Mesh is recorded in Relay
only.

A cross-Mesh action card labels each target `mesh / node`. Each target is
checked again when the user confirms; a node that has gone is skipped with a
reason and the card ends `partial`. A task is still one at a time across the
whole app: Relay refuses a second Companion prompt and offers to cancel the
running one.

## Sending from Relay

`relay::send(text, targets)`:

| Targets | Effect |
|---|---|
| none | Companion, across every Mesh |
| one `mesh` | Companion, scoped to that Mesh |
| one or more `node` (at most 32) | The text goes to each node's terminal and is mirrored into each node's Channel and into Relay as a `directive` |

The desktop parses the composer in `relayRouting.ts` before it calls the
backend: `@mesh`, `@mesh/node`, `\@` for a literal `@`, and the direct commands
`/open`, `/channel`, `/spawn`, `/workspace` and `/help`, which run without
Companion. An unknown mention or command is refused with a message; nothing is
sent.

## Commands, routes and events

Every route needs the Admin scope. Request bodies use snake_case field names
and refuse unknown fields; responses use camelCase.

| Tauri command | Route | Result |
|---|---|---|
| `relay_stream` | `GET /api/relay?after=<seq>&limit=<n>` | `RelayStreamPage` |
| `relay_rollup` | `GET /api/relay/rollup` | `FleetRollup` |
| `relay_unread` | `GET /api/relay/unread` | `RelayUnread` |
| `relay_digest` | `GET /api/meshes/{id}/room/digest` | `RelayDigest` |
| `relay_mark_read` | `POST /api/relay/read` `{ "read_at": ms, "mesh_id"?: id }` | none |
| `relay_send` | `POST /api/relay/messages` `{ "text", "targets" }` | `RelaySendOutcome` |
| `relay_check_in` | `POST /api/relay/check-ins` `{ "mesh_id", "node_id"?, "text" }` | none |
| `mesh_room_page` | `GET /api/meshes/{id}/room?after=<cursor>` | `RoomPage` |
| `companion_open_in_relay` | none | none |

| Desktop event | `/ws/events` message | Meaning |
|---|---|---|
| `relay-message` | `RelayUpdated { seq }` | A row was added or changed |
| `relay-rollup-changed` | `RelayRollupUpdated` | Fetch the rollup again |
| `relay-read` | `RelayReadUpdated { scope, read_at }` | A cursor moved on some device |
| `relay-reset` | `Resync` | Drop local state and reload |

`Resync` is also sent when a `/ws/events` subscriber fell behind and lost
messages.

## Client sync contract

A client starts with three requests whatever the number of Meshes: the stream,
the rollup, and the unread counts. After that:

1. On `relay-message`, add the row if its `seq` is the next one; otherwise
   fetch `after` the last `seq` it holds. A request with `after` returns every
   row after that `seq` and ignores `limit`, so a cursor never skips rows; the
   table is capped at 7,000 rows, which bounds the reply. `limit` applies only
   to the first page, which has no `after`, and counts `progress` rows and all
   other rows separately.
2. On `relay-rollup-changed` or a Channel message, refetch once per burst. The
   desktop coalesces to one request per 150 ms.
3. On `relay-read`, keep the larger cursor.
4. On `relay-reset` or `Resync`, reload from nothing.

A Channel is fetched only when it is opened. `mesh_room_page` returns only rows
written after the cursor; it cannot report a row the Channel has since dropped,
and no client calls it yet. A client that adopts it must reload the whole
Channel on `Resync`. Sidebar unread badges come from
`relay_unread`, one query for every Mesh. The desktop moved its old per-device
read markers (`buildmesh.mesh-chat.read.v1` in local storage) to the backend
the first time it runs with this build.

The Android client does not show Relay yet. It ignores the new event messages
and keeps its own Channel read state; the routes above are the contract it
would use.

## Shell Mode

`shellMode` is `workspace` or `relay` and is saved in the navigation snapshot.
A snapshot without the field reads as `workspace`. `focusNode`, `enterMesh` and
`enterMeshChat` in `src/lib/navigation.ts` call `diveFromRelay()`, so anything
that navigates into a Mesh leaves Relay and shows **Back to Relay** in the
title bar. `Ctrl+Alt+R` (`⌘⌥R` on macOS) toggles the mode.

## Tests

```bash
npx vitest run tests/unit/relay-routing.test.ts tests/unit/relay-store.test.ts \
  tests/unit/relay-desk.test.tsx tests/unit/relay-shell-mode.test.ts
```

From `src-tauri/`: `cargo test --lib relay`.
