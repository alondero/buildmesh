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
| GitHub issues and pull requests | `src-tauri/src/services/repo_activity.rs`; the request is `services/github/activity.rs` |
| Fleet Rollup, stall detection, digest, Companion baseline | `src-tauri/src/services/relay_rollup.rs` |
| Tauri commands | `src-tauri/src/commands/relay.rs` |
| HTTP routes | `src-tauri/src/http/routes/relay.rs`, table in `http/router.rs` |
| Desktop IPC wrappers | `src/lib/tauri/relay.ts` |
| Desktop state and sync | `src/stores/relayStore.ts` |
| Composer grammar | `src/components/Relay/relayRouting.ts` |
| Desktop surface | `src/components/Relay/`, `src/components/TitleBar/ShellModeSwitch.tsx` |
| Android client | `Relay*.kt` in `android/app/src/main/java/dev/buildmesh/remote/`, described in [Relay on the phone](android.md#relay-on-the-phone) |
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
| `issue_opened`, `issue_closed`, `pr_opened`, `pr_closed` | The repository on GitHub (see [GitHub activity](#github-activity)) |
| `circuit_outcome` | A Circuit Run finished, failed or was cancelled |
| `progress` | A substantive message from a node (see [Progress updates](#progress-updates)) |
| `check_in` | A check-in posted through the check-in route |
| `directive` | A message the user sent to a node from Relay |
| `reply` | The first thing a node says after a Relay directive |
| `companion`, `action` | A Relay Companion answer and its action cards |

Ordinary status changes, short messages, pull request cards that are not merged
and Channel conversation stay in the Channel. A stalled node is not written to the stream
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

## GitHub activity

`repo_activity::check_repo` reads what changed in a Mesh's repository and writes
`issue_opened`, `issue_closed`, `pr_opened` and `pr_closed` rows straight to
Relay, not to the Channel, so none of them count as unread there. Each row's
`at` is GitHub's `created_at` or `closed_at`, so a late check still files it in
the right place. Ids carry the number, and for a closing its time, so repeats
change nothing and a second closing gets its own row. A row is left out of the
unread count and of Companion's recent milestones.

A merge has one `pr_merged` row, promoted from the Channel card. When the merge is
credited to a node later, the credited card replaces that row.

One request covers issues and pull requests: `GET /repos/{owner}/{repo}/issues`
with `state=all`, oldest change first, `since` the start of the window. It carries
the last `ETag`. GitHub answers 304 when nothing changed, and a 304 does not count
against the rate limit. `ActivityCursor` keeps `since` fixed so that the `ETag`
stays valid, and moves it once the window holds more than 20 items.

This read does not use the shared walk in `github/pagination.rs`, on purpose. That
walk has no conditional request, and its pages shift when an item is updated
during the read, because the list is ordered by update time. `repo_activity` moves
`since` to the last item's time after a full page instead. When a full page falls
in one second, `since` cannot move, so it follows `rel="next"` with the shared
parser. It stops at the same ten pages and checks for cancellation before each
request. Work left over is not reported as incomplete: the cursor resumes from it
at the next check. Two gaps remain. A single second with more changes than ten pages
hold loses the rest of that second, which is logged. An item can also be missed when
more than a page of items share one second and that second is still changing while
it is read.

| Result | Further requests |
|---|---|
| Nothing changed, or only issues | None, unless merges wait for a lookup (below). Node branches are matched against the open pull requests already held; a cloud node is looked up only if it is new. |
| A pull request changed | The open pull request feed, if the Mesh has a local node or live work; again at the next check if it did not list the new pull request yet. Cloud nodes are looked up again if the Mesh has live work or an open card. Closed pull requests come from the same reply. A new merge that no card credits to a node also reads the closed feed once, if a local node that existed then could have made it, and looks up by number at most five merges the feed does not list. |
| First check of a Mesh since start | The open feed if it has a live node, a local node and a recent pull request change, or a card still open after the closed feed; the closed feed once if the Mesh has an open or closed pull request card, and a lookup by number for at most five open cards that neither feed names. Lookups that fail or do not fit are tried at the next check, starting after the last card looked up, so lookups that keep failing do not hold back later cards; a card GitHub answered for is not looked up again. A recent merge recorded without a node counts as new here. |
| The list is refused (403, 404 or 410, not a rate limit) | Both feeds for a Mesh with live work or an open card, and the same lookups by number. No rows from this section, only merges. |

A merge whose lookup failed or did not fit waits for the next check, whatever that
check finds, until 72 hours after it was merged (`ACTIVITY_BACKFILL_MS`). A check
with such merges reads the closed feed again and looks up at most five of the
merges the feed still does not list, the failed ones last. A merge GitHub answered
for is not looked up again until the next start.

The list also decides which pull requests are closed: an open feed that still names
one cannot open its card again, and a re-opening in the list can.

The cursor is held in memory and advances only after the rows are stored. A turn-end
check that fails is made again as a turn-end check at the next sweep, and a cloud
lookup that fails is made again at the next check. A Mesh with no live node retries
at most three times, until a turn ends or a pull request changes. The
first check after a start goes back 72 hours (`ACTIVITY_BACKFILL_MS`). Two Meshes on
one repository each write their own rows. The sweep reuses the repository it
resolved before, so it does not open an idle Mesh's folder again; a turn that
ends in the Mesh, or a restart, resolves it afresh, including a remote added later.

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
- **Finished**: every stopped node that has said something, newest first, with
  its last message whole. `sinceMs` is when it said it or when its turn ended,
  whichever is later; an Enter that started no turn does not count. It is never the plain status change, which a restart or a
  resume rewrites. A node in `error` or `lost` carries its error text and the
  time of that status. Terminals and the nodes of a live or paused Circuit Run
  are left out. Android ignores the field.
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

## The briefing

After an absence the desktop shows what changed. `src/lib/relayBriefing.ts`
holds the rules as pure functions; `src/stores/relayPresenceStore.ts` feeds
them input and saves the result in local storage
(`buildmesh.relay.presence.v1`), so it outlives a restart. No model is called.

- **Leaving**: 30 minutes (`AWAY_MS`) without a click, key press, scroll or
  window focus in Buildmesh. Mouse movement does not count, nor does focus that
  the app moves between its own controls. The briefing starts
  at the last input.
- **Coming back**: the next input, or starting the app. It waits 300 ms so that
  the page does not move under the click.
- **Finished**: said its last message after the start, less 15 minutes
  (`LEAVING_MS`). Anything older is counted in one line. A node that stopped
  under two minutes ago (`SETTLE_MS`) is still listed as going.
- **Caught up**: every finished node was opened, was on screen in Workspace
  while the person did something, or works again (a node
  that is only starting, as when the app resumes them, does not count); or five minutes of input in
  Relay (`READ_MS`), a pause counting for at most one; or **Fold**. Time with a
  draft in the composer does not count, so the page does not fold mid-sentence. The
  folded line and the line in the timeline go 30 minutes later.
- **Dropping in**: when the person leaves again without catching up and stayed
  under 30 minutes, the next briefing keeps the first start and what was seen.

Known gaps: a node that a restart interrupted mid-turn is listed as finished
with the last thing it said, and an absence is per desktop, so the Android app
neither shows a briefing nor counts as being present.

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
| Briefing after an absence | `RelayBriefing.tsx` (see [The briefing](#the-briefing)) |
| Working count and list | `RelayWorking.tsx`, hidden while the briefing is open; a node's text is its newest update in the timeline, then the rollup's text |
| Timeline rows | `RelayRow.tsx`, one row shape for every category; `rowSources` in `relayText.ts` decides which rows name their source and which start a new rail |
| Event icons | `RelayIcon.tsx` |
| Mesh and node names | `RelaySource.tsx`: a Mesh opens its Channel, a node opens in Workspace, a run opens in the Circuits Probe |

`kindsOf` in `relayStore.ts` files each category under the event types of the
header. An empty choice means everything. The types, the Mesh and **Full
messages** are saved in local storage (`buildmesh.relay.view.v1`); a saved Mesh
that no longer exists is ignored. The timeline draws the newest 200 matching
rows and adds 200 for each **Show earlier**.

While there is a briefing, a line marks where the person left, and an open one
scrolls the timeline to that line whenever Relay opens. The timeline then draws at most 1,000 rows
to reach it. **Finished:** marks the row whose id is the `messageId` of a node in
the rollup's `finished`, so it goes when that node works again, and a last
message too short to be promoted has no row to mark.

A send clears the Mesh picker, and clears the event types unless **Messages** is
one of them, so the message just sent is shown.

## Recorder sweeps

The Channel recorder in `services/mesh_room_activity.rs` sweeps every two
minutes. The first sweep after start is full. Later sweeps cover only Meshes
with a live node or a live Circuit Run (`sweep_scope`, pinned by
`mesh_room_activity_tests.rs`). The GitHub sweep covers every Mesh each ten
minutes, and a turn that ends asks for a check of its Mesh, at most one a
minute. `repo_activity_tests.rs` pins the requests each check makes.

## Companion in Relay

A Relay prompt starts a Companion task with `relay: true`. Its brief carries
the fleet baseline (`relay_rollup::baseline`): the rollup plus the 30 most
recent milestones, cut to 60,000 bytes. It also carries the last six exchanges
from Relay and the Omnibar, kept in memory. Companion's answer and action cards are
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

**Reply** on a timeline row, in the briefing and on a Needs You line without
offered answers calls `draftReply`. It edits the draft through `addressNode` in
`relayRouting.ts`, which refuses a node whose tag would resolve to another node.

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

The Android client follows the same steps over HTTP and `/ws/events`. Its feed
carries only the `seq` of a new row, so it fetches `after` the last `seq` it
holds, and reads from the start whenever its feed reconnects. The browser client
does not show Relay.

## Shell Mode

Shell Mode is a desktop state. On Android, Relay is a destination in the bottom
bar.

`shellMode` is `workspace` or `relay` and is saved in the navigation snapshot.
A snapshot without the field reads as `workspace`. `focusNode`, `enterMesh` and
`enterMeshChat` in `src/lib/navigation.ts` call `diveFromRelay()`, so anything
that navigates into a Mesh leaves Relay and shows **Back to Relay** in the
title bar. `Ctrl+Alt+R` (`⌘⌥R` on macOS) toggles the mode.

## Tests

```bash
npx vitest run tests/unit/relay-routing.test.ts tests/unit/relay-store.test.ts \
  tests/unit/relay-desk.test.tsx tests/unit/relay-shell-mode.test.ts \
  tests/unit/relay-presence.test.ts
```

From `src-tauri/`: `cargo test --lib relay`.

A change to the composer grammar, the headline rules or the event filters needs
the same change in `relayRouting.ts` / `relayText.ts` / `relayStore.ts` and in
`RelayRouting.kt` / `RelayText.kt`. The Android tests are listed in
[Verification](android.md#verification).
