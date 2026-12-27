# Coordinator Read API — User Guide

Status: current

> **Audience:** anyone wiring an external agent (Hermes, an in-app superagent, a
> cron, a script) to Buildmesh's read surface. **Prerequisite:** Buildmesh
> running on the same machine, local or remote-reachable over your own tunnel.
>
> **Architecture & rationale:** [`docs/adr/0008-coordinator-control-api.md`](../adr/0008-coordinator-control-api.md).
> **Domain language:** *Coordinator*, *Node Digest* in [`CONTEXT.md`](../../CONTEXT.md).
> **Spec:** [issue #312](https://github.com/alondero/buildmesh/issues/312).

## What this is

### Mesh selection

`GET /meshes` requires coordinator-read scope and lists every Mesh as
`{"id": 1, "name": "core"}`, without its path or settings, so a Coordinator
can choose the `mesh_id` for `POST /nodes/create`.

### Launch Configuration selection

`GET /launch-configurations` requires coordinator-read scope and returns the
same ordered configuration menu as desktop/mobile, including unavailable
reasons. `POST /nodes/create` requires coordinator-write scope and accepts
`{"mesh_id": 1, "configuration_id": "launch/claude"}`. Discover IDs from the
menu rather than constructing them. Legacy `provider` requests remain accepted;
when both fields are supplied they must identify the same launch selection.
The returned Agent Node includes a secret-free `launch_configuration` snapshot.
Missing recipes, credentials, or incompatible routes return a client error
rather than switching providers. A harness whose sessions a person must start
(Freebuff, `person_submits_prompts`) is refused with `403`
`person_starts_session` before anything is committed; the MCP `spawn_node` tool
shares this check
([ADR 0074](../adr/0074-freebuff-runs-only-as-its-own-official-client.md)).

`POST /nodes/create` answers a **typed outcome**, not a bare Agent Node, because
the node row may commit and the process start then fail (issue #2331). Branch on
the `outcome` field, not the status code: `active` (200), `start_pending` (202 —
committed, start not yet attempted), `start_failed` (207 — committed, start
failed; `start_error` says why). Only an error status means nothing was
committed. Every non-error outcome carries the `node`, so a caller can always
navigate to the work.

Supply an `operation_key` to make the call retry-safe: generate one per
submission and reuse it for every retry. The desktop binds it to the node in
the same transaction as the INSERT, so a retry after a lost response returns
the same node instead of a second one. Reusing a key with *different* request
content is a `409`. Omitting the key keeps the pre-#2331 behaviour with no
replay protection, so an older client is never stranded. Full contract and
phase ordering: [`agent-nodes.md`](agent-nodes.md#remote-create-and-start-is-one-retry-safe-operation-issue-2331).

Admin/mobile routes additionally expose `GET /api/launch-configurations`,
`GET /api/launch-targets`, `POST /api/launch-configurations/save` (a generated
`SpawnConfiguration` payload), and `POST /api/launch-configurations/delete`
(`{"id":"launch/example"}`). An empty ID on save creates a user-authored
recipe. These management routes require admin scope; coordinator tokens do
not gain credential or recipe-editing access.

Buildmesh exposes a small, read-only HTTP surface through which an external
**Coordinator** can scan every [Agent Node](../../CONTEXT.md) across every Mesh
and drill into any one. The surface is **deliberately agent-agnostic** — Hermes
is the first client, a future in-app Buildmesh superagent the second. The wire
shape is plain JSON over HTTP, designed as MCP *resources* so a future native
MCP wrap is mechanical.

The whole surface is one question: *"across all my nodes, which one needs me
right now, and what is it actually asking?"* Everything in this doc is in
service of that question.

## Quickstart (60 seconds)

1. Open **Buildmesh → App Settings → Coordinator Read API**.
2. Tick **Enable coordinator read API**.
3. Click **Generate token**. The token is **shown once** — copy it then.
   Regenerating invalidates the old one.
4. From any process on the same machine, the embedded HTTP server is already
   listening on the loopback port. Default is **1992** for the stable profile,
   **2992** for the dev profile.

```bash
TOKEN="<paste-the-token-you-just-copied>"
curl -sS -H "Authorization: Bearer $TOKEN" http://127.0.0.1:1992/nodes | jq '.[0]'
```

If you get a 401 you have the wrong token (or haven't enabled the API).
If you get a 200, you are driving the Coordinator surface.

## Use it as an MCP server

The same surface is an MCP server at `POST /mcp` on the same port
([ADR-0071](../adr/0071-coordinator-mcp-endpoint.md)). It uses MCP's
streamable HTTP transport without sessions or SSE: every request is one
JSON-RPC message answered with one JSON response, and `GET /mcp` answers `405`.
Protocol versions `2025-11-25`, `2025-06-18` and `2025-03-26` are accepted.

Authorization is the same as for the HTTP routes: enable the API and present a
coordinator token as `Authorization: Bearer`. A read token sees the read tools;
a drive token also sees the drive tools. The Admin (mobile) token is refused.

| Tool | Scope | Same as |
|---|---|---|
| `list_nodes` | read | `GET /nodes` |
| `get_node` (`node_id`) | read | one element of `GET /nodes` |
| `get_node_log` (`node_id`, optional `tail`) | read | `GET /nodes/{id}/log?tail=N` |
| `get_node_report` (`node_id`) | read | MCP only: the node's whole last message |
| `get_node_changes` (`node_id`, optional `path`) | read | MCP only: changed files, commits, recent prompts and commands, or one file's diff |
| `get_node_overlap` (`mesh_id`) | read | MCP only: files several nodes changed |
| `list_circuit_runs` (`mesh_id`, optional `limit`) | read | MCP only: Circuits, runs, steps and queue |
| `list_issues` (`mesh_id`, optional `state`, `label`, `limit`) | read | MCP only |
| `get_issue` (`mesh_id`, `number`) | read | MCP only: whole body and comments |
| `list_pull_requests` (`mesh_id`, optional `state`, `limit`) | read | MCP only |
| `get_pull_request` (`mesh_id`, `number`, optional `path`) | read | MCP only: checks, reviews, comments and files, or one file's patch |
| `get_machine_load` | read | MCP only |
| `get_usage_limits` | read | MCP only: each provider's quota and reset time |
| `list_launch_configurations` | read | `GET /launch-configurations` |
| `list_meshes` | read | `GET /meshes` |
| `spawn_node` (`mesh_id`, `configuration_id`, `operation_key`, optional `prompt`, `login_id`) | drive | `POST /nodes/create` |
| `send_prompt` (`node_id`, `prompt`, `idempotency_key`) | drive | `POST /nodes/{id}/prompt` |

The MCP-only tools use Buildmesh's GitHub login. Node diffs and commands pass
the secret scrubber; commit summaries and GitHub text do not. A read
token therefore reaches node diffs and each Mesh repository's issues and pull
requests, but changes nothing. Their errors carry `error` without
`http_status`. A section GitHub refuses, such as a pull request's checks, is
`{"unavailable": "..."}` and the rest of the answer stays.

A successful tool returns the route's JSON body as text. A route error is a
tool result with `isError: true` and a JSON text carrying `http_status`,
`error` and, when the route asked for a retry, `retry_after_seconds`. A `503`
is retryable and never means the fleet is empty. `spawn_node` requires an
`operation_key` (the HTTP route keeps it optional for older phone clients);
reuse the same key, or the same `idempotency_key` for `send_prompt`, when
retrying one action.

`spawn_node`'s `configuration_id` is the `id` of any row from
`list_launch_configurations`: a harness default such as `claude`, or a saved
Launch Configuration. The tool sends the same `provider` and
`configuration_id` pair the phone sends for that row.

### Add it to Claude Code

Keep the token out of files you commit. Put it in an environment variable and
add the server at user scope. The shell expands the variable when you run the
command, so the token is stored in your user-level Claude Code configuration
(`~/.claude.json`), not in the project:

```bash
export BUILDMESH_COORDINATOR_TOKEN="<paste-the-token>"
claude mcp add --scope user --transport http buildmesh http://127.0.0.1:1992/mcp --header "Authorization: Bearer ${BUILDMESH_COORDINATOR_TOKEN}"
```

### Add it to another MCP client

Any client that supports streamable HTTP with custom headers can use the
endpoint. Many accept this configuration shape; replace the port with `2992`
for the dev profile. `${BUILDMESH_COORDINATOR_TOKEN}` is expanded by clients
that support environment variables in their configuration, such as Claude
Code's `.mcp.json`. Other clients send the text literally, so paste the token
there instead, in a file you do not commit:

```json
{
  "mcpServers": {
    "buildmesh": {
      "type": "http",
      "url": "http://127.0.0.1:1992/mcp",
      "headers": { "Authorization": "Bearer ${BUILDMESH_COORDINATOR_TOKEN}" }
    }
  }
}
```

Clients that support only stdio, or that require SSE replies, are not
supported. A browser page on another origin is refused with `403`, because the
server rejects cross-origin writes.

Buildmesh does not add this server or a token to the Agent Nodes it spawns.
To let a node coordinate others, add the server to that harness yourself, and
give it a read token unless it must drive.

## The two endpoints

Both endpoints are authenticated with a single bearer token, scoped `read` only.
The mobile root token is **not** accepted on these routes — they are a
deliberately separate capability.

### `GET /nodes` — cheap scan, every node across every Mesh

Returns a JSON array of **Node Digests**, layered: an always-available spine
plus a transcript-derived rich layer for providers with a wired reader
(Claude Code family, Codex, Cursor, AGY, Grok, and Command Code). Designed to
be polled on the order of seconds.

```bash
curl -sS -H "Authorization: Bearer $TOKEN" http://127.0.0.1:1992/nodes
```

**An empty array means an empty fleet — never an unreadable one (issue #2330).**
`200 []` is a successful query that matched zero rows. A scan that could not
query the database answers **503**, which is retryable and says nothing about how
many nodes exist. A Coordinator must branch on the status and keep its previous
model on a 503; scheduling from a `200 []` produced by a storage fault is how an
agent gets told the fleet is empty while it is busy. (Before #2330 the handler
degraded a failed read to `[]` on purpose, "so a scan does not 500" — the 500 it
avoided was the cheaper mistake.)

Response shape (one element, abridged):

```json
{
  "id": 42,
  "name": "fix-login",
  "mesh": "core",
  "provider": "anthropic",
  "status": "awaiting_input",
  "needs_feedback": true,
  "waiting_since": "2026-06-14T10:00:00Z",
  "last_activity": "2026-06-14T10:00:00Z",
  "enrichment": {
    "status": "available",
    "last_assistant_message": "Should I add the OAuth flow, or just stub it for the demo?"
  }
}
```

A digest whose provider has no readable transcript (Kimi, Terminal, etc. —
OpenCode now ships one via the SQLite reader from issue #1296):

```json
{
  "id": 43,
  "name": "docs-pass",
  "mesh": "core",
  "provider": "kimi",
  "status": "running",
  "needs_feedback": false,
  "waiting_since": null,
  "last_activity": "2026-06-14T09:58:00Z",
  "enrichment": {
    "status": "unavailable",
    "reason": "unsupported"
  }
}
```

A digest whose provider *does* have a transcript but the file is missing
(no session captured yet, or the file is mid-write):

```json
{
  "id": 44,
  "name": "spike",
  "mesh": "core",
  "provider": "anthropic",
  "status": "running",
  "needs_feedback": false,
  "waiting_since": null,
  "last_activity": "2026-06-14T09:55:00Z",
  "enrichment": {
    "status": "unavailable",
    "reason": "no_session"
  }
}
```

The `enrichment` field is **always present and always tagged** —
degrade-and-flag, never a silent omission (ADR-0008 §3). A Coordinator can
therefore always tell *"the node is quiet"* from *"the rich layer is down"*.

Muse nodes may also include `observed_session_telemetry` when the supervisor
has ingested MSP `session/tokenUsage` / `session/contextUsage` events. The
object is labelled `kind: "observed_session_telemetry"` and is omitted when
there are no observations. It is local session telemetry — not remaining
account quota, reset time, or spend — and must not be rendered as a Usage
Meter.

### `GET /nodes/{id}/log?tail=N` — drill into one node

Returns the last `N` raw transcript turns for one node (assistant text + tool
calls). Use this when the digest isn't enough — when you need to understand
*what* the node has been doing over its last several messages, not just the
most recent one.

```bash
curl -sS -H "Authorization: Bearer $TOKEN" \
  "http://127.0.0.1:1992/nodes/42/log?tail=10"
```

- `tail` defaults to **10** if absent, empty, unparseable, or `0` (a
  zero-turn response is never what a caller wants, and `tail=0` is just
  a wasted round trip); the route is bounded so a 50 MB transcript
  cannot stream out the HTTP socket.
- An unknown node id is a **404**. Every other degrade path (unsupported
  provider, no session, file missing/unreadable, JSONL shape change) is a
  **200** carrying the same `{"status":"unavailable",...}` envelope as
  `GET /nodes` — so the consumer always gets a structured answer.
- **Content unavailability is not persistence unavailability (issue #2330).**
  A transcript the desktop cannot read is a `200` `unavailable` envelope. A node
  row the desktop cannot *query* is a **503** — the request is retryable and
  says nothing about whether the node exists. A Coordinator must never treat
  either as "this node is gone".
- Content is **raw, not pre-summarised**. The Coordinator is itself an LLM;
  handing it the real material is cheaper and less lossy than spending
  Buildmesh's tokens on a summary. Buildmesh's own LLM is reserved for the
  human UI.

Response shape:

```json
{
  "status": "available",
  "turns": [
    {
      "role": "user",
      "text": "Please fix the login flow",
      "tool_calls": []
    },
    {
      "role": "assistant",
      "text": "Should I add the OAuth flow, or just stub it for the demo?",
      "tool_calls": []
    }
  ],
  "last_assistant_message": "Should I add the OAuth flow, or just stub it for the demo?"
}
```

## Send a prompt to a live node

`POST /nodes/{id}/prompt` needs the `drive` token. The body carries `prompt` and
`idempotency_key`; a `200` answers with `verdict`, `idempotency_key` and
`replayed`. Buildmesh types the prompt into the agent's input box, waits a
second, presses Enter once and types nothing more, so a request takes about a
second. A plain terminal gets the prompt and a line feed in one write instead.

- `delivered`: the node was `ready` for a prompt just before the write, and Enter
  was sent.
- `unverified`: the node was in any other state, for example busy, or waiting for
  an answer to a question; the text may then become that answer. It is also the
  verdict when the text was typed but Enter was not sent, for example because a
  person used the terminal, a permission request was reported or the terminal
  stopped taking input meanwhile. The text can then still be in the input box, and
  Buildmesh leaves the node's attention state alone, so check its terminal.

Neither verdict proves that the agent accepted the prompt. Sending the same
request again returns the recorded verdict with `replayed: true` and types
nothing. A retry that arrives while the first request is still running waits up
to five seconds for its verdict, then answers `409` `in_progress`. If the first
request was refused, the retry sends the prompt itself.

A node whose input box may hold unsent text answers `409` with an `error` that
starts with `unsent_input`. So does one whose terminal is in the middle of a
paste or a key. A key typed into a dialog, such as the number that answers a
permission request, counts as unsent text until someone presses Enter or Ctrl+C
there or deletes it with Backspace. Nothing was written and the
`idempotency_key` is free again. The rest of the `error` says what to do, such as
submitting or clearing the text in the node's terminal; send the same request
after that. There is no `Retry-After`.

A node blocked on a permission request answers `409` with an `error` that starts
with `blocked_on_permission`. Nothing was written, the node still asks for
attention, and the `idempotency_key` is free again: send the same request after
a person has answered the permission request in the node's terminal. There is no
`Retry-After`, because waiting alone does not help.

The refusal relies on what the harness has reported to Buildmesh:

- The check runs before the text is typed and again before Enter. A permission
  dialog that the harness reports late or never is not caught. Nor is one whose
  report a later status change has replaced.
- An answer given with a key other than Enter is noticed at the harness's next
  report at the earliest, so the node can stay refused after the dialog has gone.
  Dismissing the dialog with Esc is the exception: the node becomes `ready` when
  the harness's transcript records the interruption within about ten seconds, as
  Claude Code's does. Buildmesh looks for the same record after Ctrl+C, but Claude
  Code 2.1.358 keeps the dialog open then and records nothing.

## Field reference

### Spine (always present)

| Field | Type | Meaning |
|---|---|---|
| `id` | integer | Buildmesh's node id. Use this to drill in. |
| `name` | string | User-visible node name (the same one shown in the sidebar). |
| `mesh` | string | Owning Mesh's name. A Coordinator can group on this. |
| `provider` | string | Provider id (`anthropic`, `minimax`, `kimi`, `codex`, `agy`, `opencode`, `terminal`). |
| `status` | string | Lifecycle status. Most often `running`, `awaiting_input`, `idle`, `pending`, `error`, `suspended`. |
| `needs_feedback` | bool | `true` **iff** `status == "awaiting_input"`. The single highest-value scan field — answers *"which nodes need me right now?"* without the consumer interpreting status strings. |
| `waiting_since` | RFC3339 timestamp or `null` | When the node entered `awaiting_input`. Non-null only while it is waiting. Sort by this **descending** to find the node that has been stuck longest. |
| `last_activity` | RFC3339 timestamp | The node's last lifecycle transition. The spine's "working vs gone quiet" signal. |
| `enrichment` | object | The transcript-derived rich layer. Always present; see below. |

### Enrichment (always present, sometimes `unavailable`)

When `enrichment.status == "available"`, the only extra field is
`last_assistant_message` (a truncated snippet of the agent's most recent
assistant text). When `enrichment.status == "unavailable"`, the only extra
field is `reason`, which is one of:

| Reason | Meaning | Coordinator action |
|---|---|---|
| `unsupported` | The provider does not produce a readable transcript (Kimi, Terminal). | Use the spine only. This is permanent. |
| `no_session` | The provider supports transcripts but Buildmesh has not captured a CLI session id for this node yet (e.g. just spawned). | Retry on the next poll. |
| `no_transcript` | A session id exists but no JSONL file was found on disk where Buildmesh looked. | Retry on the next poll. |
| `unreadable` | The file exists but the I/O failed. | Retry, then page if persistent. |
| `shape_changed` | The file was read but the provider's JSONL shape has changed (renamed/missing fields). | **Page** — this is a real format break, not a quiet node. |

> **A sixth reason is queued** ([#339](https://github.com/alondero/buildmesh/issues/339)):
> a cold-start cwrap node's first-seconds digest can currently read as
> `shape_changed` before the first assistant turn lands. The fix is a
> distinct `no_turns_yet` reason so a Coordinator can tell "the rich
> layer is broken" from "the agent is still warming up". Until that
> lands, treat a transient `shape_changed` for a very young node as a
> warm-up, not a page.

### Transcript tail (`/nodes/{id}/log`)

When the response is `available`, it carries `turns: [{role, text, tool_calls}]`
and `last_assistant_message`. `role` is `"user"` or `"assistant"`. `tool_calls`
is an array of `{name, input}` — `input` is the raw tool input object with each
string leaf truncated to bound payload size, but the **shape is preserved** so
the Coordinator can read the real structure of every tool call.

When a node is `awaiting_input`, its `last_assistant_message` *is the question
it is blocked on* (ADR-0008 §4). This is the single highest-value field in the
whole API.

## Mental model for a consumer (Hermes)

The four queries that cover 95% of a Coordinator's day:

1. **"Which node needs me right now?"**
   ```bash
   curl -sS -H "Authorization: Bearer $TOKEN" http://127.0.0.1:1992/nodes \
     | jq '[.[] | select(.needs_feedback)] | sort_by(.waiting_since) | reverse'
   ```
   This is the whole triage loop. `needs_feedback == true` already filters to
   `awaiting_input`; sorting by `waiting_since` puts the longest-stuck node
   first.

2. **"What is that node actually asking?"**
   Read `last_assistant_message` from the same digest. No second call.

3. **"What has it been doing for the last few minutes?"**
   ```bash
   curl -sS -H "Authorization: Bearer $TOKEN" \
     "http://127.0.0.1:1992/nodes/$ID/log?tail=20"
   ```
   Only when the digest isn't enough.

4. **"Is the rich layer down or is the node just quiet?"**
   Check `enrichment.status`. `unavailable` is *not* an error — it is a
   deliberate signal meaning *"spine is reliable, rich layer can't speak right
   now"*. The `reason` tells you whether to retry, ignore, or page.

## Security posture

Buildmesh is **secure-by-default-off**, loopback-bound, behind a separate
read-scoped token. The defaults are chosen so a naive install (a colleague
cloning the repo, a friend grabbing the binary) is safe by construction:

- The API ships **off**. You must explicitly enable it and mint a token.
- The HTTP server binds **loopback + LAN only**. Reaching it from outside your
  machine is your deliberate choice — run your own tunnel (Tailscale,
  Cloudflare Tunnel, WireGuard, SSH). Buildmesh does not open an internet port.
- The coordinator token is **distinct from the mobile root token**. Granting
  read access does not hand over the mobile session.
- The token is **capability-scoped**. Even if leaked, a `read` token cannot
  drive nodes — driving needs a separate token with the `drive` scope.
- The Settings UI shows a **"shown once, copy it now"** banner when the
  token is minted, because we have no place to re-display it. The master
  switch disables the API outright.

The threat model assumed by this surface is *"a coordinating agent on a
machine I control, reached over my own tunnel."* It is not designed for
*"an autonomous agent on a public VPS, reachable from the open internet"*
— that threat requires the *user's* tunnel, not Buildmesh's.

## What this deliberately does NOT do

Out of scope for this PRD, deferred by design (see ADR-0008):

- **MCP sessions, SSE streams or resource subscriptions.** The MCP endpoint
  is stateless tools only; pushing attention changes to a client is future
  work (ADR-0071).
- **Parsing the rendered terminal/TUI.** The transcript is the read source;
  the terminal is for humans.
- **Transcript enrichment for providers without a reader.** Kimi and Terminal
  degrade to a spine-only digest flagged `unsupported`. (OpenCode's SQLite
  reader landed in issue #1296 and now hydrates the rich layer; Muse's
  JSONL reader landed in #1708.) A bespoke reader for the remaining
  providers is future work — the capability flag exists to make that a
  one-place change.
- **Pre-summarising transcripts** for the Coordinator. Summarisation stays
  in the human UI.
- **Buildmesh opening its own internet-facing port / TLS.** The user owns
  the tunnel.

## Known follow-ups (open issues)

These do not block adoption, but a Coordinator may want to know about them:

- **#339** — A fresh cwrap node's first-seconds digest can read as
  `shape_changed` for a brief window before the first assistant turn
  lands. The fix is a distinct `no_turns_yet` reason (now documented
  as a queued reason above), not yet landed — until it does, treat a
  transient `shape_changed` for a very young node as a warm-up, not a
  page.
- **#335** — Five-item follow-up from the R2 code review: empty-vs-shape-changed
  conflation (the headline is #339), large-file streaming, tool-call cap,
  multi-block discovery test, live-`curl` verification.

## Threading boundary (implementer note)

The read cores are synchronous — SQLite rows, preferences/path resolution
and `std::fs` transcript reads — and the HTTP server shares Tauri's async
runtime with terminal input and WebSockets. So `GET /nodes`,
`GET /nodes/{id}/log` (and their MCP tool equivalents) run the whole core
as **one** blocking task per request via `run_blocking_typed`
(issue #2329; not one task per node). The synchronous halves keep the
`_blocking` suffix (`list_nodes_json_blocking`, `node_json_blocking`,
`log_json_blocking`) and may only run on a blocking thread; every function
in `coordinator/enrichment.rs` inherits the same rule. A blocking-task
failure answers `503`, never a successful empty payload. The reader
connection is released before transcript filesystem reads run. The prompt
route's drive was already offloaded; its not-live lookup now offloads too,
while body parsing/validation stays async because it is in-memory.

## Files for the implementer

- `src-tauri/src/coordinator/node_digest.rs` — the pure Node Digest builder
- `src-tauri/src/coordinator/enrichment.rs` — provider-capability gate + path
  resolution + bounded transcript read
- `src-tauri/src/services/transcript_reader/` — the JSONL parser (quarantines
  all Claude-Code-format brittleness)
- `src-tauri/src/http/routes/coordinator.rs` — thin route handlers
- `src-tauri/src/http/routes/mcp.rs` — the MCP JSON-RPC endpoint and its
  tool table, over the same route cores
- `src-tauri/src/http/mod.rs` — dispatcher with the off-by-default auth gate
- `src/components/AppSettings/RemoteAccessPane.tsx` — the Coordinator Read
  API settings section (owns its state since issue #1880 split the Settings
  modal into per-pane modules)
