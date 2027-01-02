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
deliver it twice. The answer (`UplinkDelivery`) says what is known:

| `delivery` | Meaning |
|---|---|
| `taken` | Submitted while the agent was not working |
| `queued` | Submitted while it was. The agent takes it after its current step |
| `unconfirmed` | Typed into the terminal, but its Enter was not confirmed. The client says to check the terminal |

- `@` completes a path from `find_uplink_files`
  (`GET /api/nodes/{id}/uplink/files?q=`): changed files first, then tracked
  ones. Ignored files are not offered.
- `/` lists the agent's commands and skills, and `$` its skills (below).
- Files dropped on the card go into the message while the Uplink is open.
- **Hand over** sends the task, the last reply (up to 4,000 characters) and the
  changed files to a new or an existing node.
- **Changes** opens the review surface with its line comments.
- **Stop** sends Esc.
- **Allow** and **Deny** send the same keys as the terminal's banner. An answer
  to a question is only added to the message box, because harnesses differ in how
  they take one.

## Commands and skills

Buildmesh holds no list of commands. `get_uplink_commands`
(`GET /api/nodes/{id}/uplink/commands`, Admin scope) asks the node's own CLI, in
the node's own folder. `agent::command_catalog` answers from the first of these
that works:

| Source | Harnesses | `reported` |
|---|---|---|
| The CLI's own report (`command_probe`, `parse_command_report`) | Claude Code: an `initialize` request in print mode. Codex: `skills/list` from `app-server` | `true` |
| The folders it reads (`command_folders`), from the working folder up to the repository root, then the home folder | OpenCode, Grok, MiniMax, Command Code, Cline, Cursor, Antigravity, Muse, Devin; the two above when their report fails | `false` |
| Neither: only **All commands** is offered | Perch | `false` |

A report starts no model call, session or hook. A sandboxed Mesh uses the folders
only, because the question would run outside its sandbox. So does a Windows
`.cmd` CLI on a network path, and a Windows CLI run from a Linux host, because
either could open in another folder. Folders are
read one level deep, so a nested project command needs the report. On a Windows host a WSL node's
home folder is read through its network path. A Codex node on an additional login
reads that login's skills. Reports are held for 60
seconds and folder readings for 15, per harness, login and folder.

Each entry carries `insert`, the text that CLI takes (`/name`, or `$name` for a
Codex skill), so clients never build a command themselves. Skills that a harness
has turned off, or marks `user-invocable: false`, are left out. So is an entry
whose text holds a space or a control character.

- At the start of a message `/` offers everything, grouped as **This project**,
  **Yours** and **Built in**. Inside a message it offers skills only.
- Enter takes the highlighted entry. An entry typed in full is sent. Nothing is
  highlighted when only the middle of a name or a description matches, so a
  command the list does not know (`/model`) is sent as typed.
- **All commands** types the CLI's own menu key (`command_menu_keys`) into its
  terminal and shows it.

### The terminal panel

Many of a CLI's own commands draw a picker or print a report that no transcript
records. The Uplink therefore shows the live terminal under the conversation when
a message starts with a `/` command that is built in or unknown. It is the same
terminal, not a copy. It goes away when a prompt sent after it opened is recorded, or the
person closes it. A message still on its way when it opened does not close it. A skill or project command the list knows runs as an ordinary prompt
and opens nothing.

While the panel is open the terminal may be waiting for a choice, and a message
would be typed into it. The first Send says so and the second one sends. Closing
the panel sends nothing to the CLI, so text can be left in its input box. The next
message is then refused, and the panel comes back to let the person clear it.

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
- What a command prints only in the terminal is not added to the conversation.
- Built-in commands are listed for Claude Code only, and only those it accepts
  in print mode. The others are behind **All commands**.
