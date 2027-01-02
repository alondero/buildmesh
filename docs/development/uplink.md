# Uplink

Status: current

An Uplink shows one Agent Node as a conversation: the prompts, the replies and
the steps between them, a message box, and the request the agent is waiting on.
It looks the same for every harness. The terminal keeps running beneath it and
is one click away. See [ADR 0089](../adr/0089-uplink-projects-the-transcript.md)
for why it reads the transcript instead of replacing the terminal.

Relay is every Mesh, the Mesh Channel is one Mesh, and an Uplink is a direct
line to one Agent Node.

## Which nodes have one

`HarnessCapabilities.structured_chat` decides. The default is `none`, so a new
harness opens in its terminal until its adapter says otherwise.

| Tier | Meaning | Harnesses |
|---|---|---|
| `none` | Terminal only, no toggle | DeepSeek Harness, Kimi Code, Claude Cloud, Terminal |
| `projected` | Uplink read from the harness's own transcript | The other thirteen |
| `native` | Reserved for a harness-owned event stream. No adapter uses it | — |

`every_projected_harness_has_a_reader_and_no_other_does` ties the tier to a
wired transcript reader for every harness. Clients ask `src/lib/status.ts` or
`Uplink.kt` and never name a harness. The desktop's `hasUplink` uses the built-in
table until the provider list arrives. Phones (`reportsUplink`, and `hasUplink`
in Kotlin) believe only what the connected desktop reports, because an older one
has no Uplink route; without a report they open Node detail.

The tier is shown only on request: a node's menu says whether its harness has an
Uplink, and the [capability matrix](../learning/harness-capabilities-matrix.md)
lists all of them.

## Which view opens

| Client | A `projected` node opens in | Changing it |
|---|---|---|
| Desktop | The terminal, until the person picks Uplink once. Nodes seen for the first time then open in the view picked last | **Uplink** / **Terminal** in the node's title bar, or in its menu when the card is under 320 px wide |
| Browser phone client, Android | The Uplink | **Terminal** in the bar above it |

A harness can need its terminal before its first turn, for a login or a trust
prompt, which is why the desktop waits for a choice. A phone keyboard and a
40-column terminal are the harder start, so phones begin in the Uplink. Each
node's view is fixed when the node is first seen, so switching one never
switches another (`src/stores/uplinkStore.ts`, `localStorage`
`buildmesh.node-views`).

## Wire shape

`get_node_uplink` and `GET /api/nodes/{id}/uplink` (Admin scope) return
`NodeUplink`, built by `services::node_uplink::read_blocking`.

| Field | Meaning |
|---|---|
| `entries` | Prompts, replies and runs of steps, oldest first. Each has a stable `key` |
| `revision`, `unchanged` | The client returns the revision it holds. An unchanged one answers without entries |
| `since` | The entries replace everything from this key on. `null` replaces all of them |
| `has_earlier` | Older turns exist beyond the window asked for |
| `sync` | Whether the transcript still follows the agent (below) |
| `unavailable` | Why there is no conversation, in the Node Glance's vocabulary |
| `read_only` | Why messages must be typed in the terminal. Freebuff only |
| `structured_chat`, `status`, `status_since_ms`, `updated_at_ms`, `observed_at_ms` | The tier and the clocks, as in a [Node Glance](node-glance.md) |

A step carries its tool name, a kind (`command`, `edit`, `read`, `search`, `web`,
`plan`, `agent`, `other`), what it was aimed at, a diff for an edit, and its
other input. A turn keeps its first step and its
newest 49. `UplinkStepKind` is what makes one harness's `Bash` and another's
`shell` read as the same line. Tool results are not read.

Clients ask for 60 turns and can widen the window to 400. They poll every 1.5
seconds while the agent works and every 5 seconds otherwise, only while the
Uplink is on screen, and read the whole window again at a lifecycle change.
`src/lib/uplink.ts` holds the merge, the wording and the pending-prompt rules for
both TypeScript clients, and `Uplink.kt` mirrors it. Change both together.

## Sending

`send_uplink_prompt` and `POST /api/nodes/{id}/uplink/prompts` deliver through
`prompt_delivery`, the same path a Circuit and a handover use. The client names
each message with a key and keeps that key across retries, so a retry cannot
deliver it twice. The desktop message box grows with its text up to 200 px and
refits when its node becomes visible or its width changes. The answer
(`UplinkDelivery`) says what is known:

| `delivery` | Meaning |
|---|---|
| `taken` | Submitted while the agent was not working |
| `queued` | Submitted while it was. The agent takes it after its current step |
| `unconfirmed` | Typed into the terminal, but its Enter was not confirmed. The client says to check the terminal |

- `@` completes a path from `find_uplink_files`
  (`GET /api/nodes/{id}/uplink/files?q=`): changed files first, then tracked
  ones. Ignored files are not offered.
- Files dropped on the card go into the message while the Uplink is open.
- **Hand over** sends the task, the last reply (up to 4,000 characters) and the
  changed files to a new or an existing node.
- **Changes** opens the review surface with its line comments.
- **Stop** sends Esc.
- **Allow** and **Deny** send the same keys as the terminal's banner. An answer
  to a question is only added to the message box, because harnesses differ in how
  they take one.

## Out of sync

A harness can change its transcript format, or stop writing it. `sync` says so,
and the client shows one strip at the top of the pane with **Switch to
Terminal**. It covers nothing, does not reach the sidebar and never stops a
message or the agent.

| `sync` | When |
|---|---|
| `following` | The transcript keeps up, or the agent is idle |
| `behind` | The agent is working and printing, and after 60 seconds no transcript exists, or no new turn or step has appeared for 15 minutes. 3 minutes when the store holds records the reader cannot parse and no step is open |
| `unreadable` | The store has not parsed for 4 seconds. One read torn by the harness's own write says nothing |

Terminal output newer than 5 seconds is what separates an agent that works
without recording from one that is thinking quietly. Progress means a changed
`revision`, not a written file: a harness that renames its records keeps
writing, and a store shared by sessions is written by all of them. The 15
minutes leave room for a long step, long thinking and a harness that saves a
turn only at its end.

The [weekly CLI drift check](providers.md#weekly-cli-drift-check) looks for the
cause earlier: a new major version or a flag that left the help.

## Cost and privacy

- One read is one row, a metadata check and, when the store changed, one bounded
  transcript read. `store_cache.rs` shares the cache rules with the Node Glance.
- Every turn passes the secret scrubber before it is shaped.
- A `none` harness is refused before the filesystem is touched.
- Nothing calls a model.

## Rollout

[Issue #3552](https://github.com/alondero/buildmesh/issues/3552) asked for the
decisions and the order of the work to be written down.

| Step | State |
|---|---|
| Capability tier, projection, drift signal, desktop, browser phone client and Android | Shipped together, for the thirteen harnesses with a reader |
| A harness that gains a transcript reader | Its adapter sets `projected`. Nothing else changes |
| Rewind to a turn | After per-turn snapshots, [issue #3373](https://github.com/alondero/buildmesh/issues/3373) |
| The Uplink as the desktop's first view | After the first-run logins and trust prompts can be answered in it |
| `native` for one harness | Only where its event stream shows something the transcript cannot |

## Not here yet

- Rewinding to a turn needs the Git snapshot of each turn from
  [issue #3373](https://github.com/alondero/buildmesh/issues/3373). Until then a
  step shows its own edit and **Changes** shows the working tree.
- No adapter uses the `native` tier.
- Tool results and exit codes are not shown.
