# 71. The Coordinator API is also an MCP endpoint on the embedded server

Status: accepted (2026-12-10); amended by ADR-0076 and 2026-12-27

## Context

[ADR-0008](0008-coordinator-control-api.md) shipped the Coordinator surface as
plain JSON over HTTP and kept a thin MCP server as the follow-up, naming `rmcp`
and a streamable HTTP/SSE transport. The read model has since settled, and the
drive side (prompt and spawn) is idempotent. Agent harnesses speak MCP natively,
but each one had to be taught the HTTP routes by hand
([issue #3081](https://github.com/alondero/buildmesh/issues/3081)).

The embedded server has no HTTP framework. MCP's streamable HTTP transport lets
a server answer each POST with a single `application/json` JSON-RPC response
and answer `GET` with `405` when it offers no server-initiated stream, so SSE is
optional.

## Decision

- **One `POST /mcp` route on the existing server, stateless.** Each request is
  one JSON-RPC message. There is no `Mcp-Session-Id` and no SSE stream: `GET`
  and every other method answer `405`. Batches are refused. The protocol code is
  hand-written in `src-tauri/src/http/routes/mcp.rs`; `rmcp` is not a
  dependency.
- **Tools, not resources.** Read tools: `list_nodes`, `get_node`,
  `get_node_log`, `list_launch_configurations`, `list_meshes`. Drive tools:
  `spawn_node`, `send_prompt`. Harnesses call tools more reliably than they read
  resources. Each tool calls the core of an HTTP route: `get_node` returns one
  element of `GET /nodes`, and every other tool matches one route.
- **Each tool reuses its HTTP route's core.** A tool turns its arguments into
  the route's JSON body or its id, runs the same function as the route, and
  converts the route's `Response` into a tool result. A non-2xx status is an
  `isError` result carrying `http_status`, the route's error and any
  `Retry-After`. The degrade-and-flag envelopes, the 404/503 split and the
  idempotency ledgers have one implementation.
- **Authorization is unchanged.** `/mcp` is a Coordinator route: the master
  switch, the read token and the drive token gate it exactly as they gate
  `/nodes`, and the Admin token is refused with `403`. The route requires read
  scope. The handler receives the role the dispatcher resolved: `tools/list`
  shows drive tools only to a drive token, and a drive tool called with a read
  token is a `forbidden` error result that writes nothing. Circuit and Admin
  routes are not exposed.
- **`spawn_node` takes a Spawn Menu row id.** The tool looks the id up in the
  same menu `list_launch_configurations` returns and sends what the phone
  sends: a saved Launch Configuration as its `spawn_option_id` plus
  `configuration_id`, and a harness default row as its `provider` only. An
  optional `login_id` selects a harness login.
- **Retry keys are mandatory.** `send_prompt` requires `idempotency_key`, as
  the HTTP route does. `spawn_node` requires `operation_key`, which the HTTP
  route keeps optional only for older phone clients.
- **`GET /meshes` joins the read surface.** Spawning needs a `mesh_id`, which a
  Coordinator could not discover before. The route and the tool return only
  each mesh's `id` and `name`, not its path or settings.
- **Nodes are not given the server.** Buildmesh does not add the MCP server or
  a token to the nodes it spawns. A node that can drive its siblings is a
  separate trust decision. [ADR-0076](0076-mesh-setup-scoped-mcp-token.md)
  makes one narrower exception: a Mesh Setup node holds a token that reaches
  only its own Mesh's settings tools on this endpoint.

### Amendment, 2026-12-27: reads without an HTTP route

The endpoint gained ten read tools that no HTTP route offers:
`get_node_report`, `get_node_changes`, `get_node_overlap`, `list_circuit_runs`,
`list_issues`, `get_issue`, `list_pull_requests`, `get_pull_request`,
`get_machine_load` and `get_usage_limits`. A Coordinator could see that a node had finished, but not
what it changed, whether its checks passed or what a reviewer asked for. The
tools call `coordinator/reads.rs`, which Companion uses too, so both get the
same answer. A failure is an `isError` result with an `error` and no
`http_status`.

This widens what an existing read token reaches: it can now read node diffs and,
through Buildmesh's GitHub login, the issues and pull requests of each Mesh's
repository. Node diffs and commands pass the same secret scrubber as transcripts;
GitHub text does not. Provider quotas and balances are readable too, without
account emails. A diff over the engine's size limit is reported as too
large instead of returned. No read tool changes anything.

## Considered alternatives

- **A stdio shim binary that forwards to the HTTP routes.** It works with
  stdio-only MCP clients, but it is another executable to build, sign and
  place on `PATH` for Windows, WSL and macOS. HTTP-capable clients cover the
  harnesses Buildmesh launches.
- **`rmcp` with SSE.** It would bring an async framework into a server that
  has none, and it is only needed for sessions or server-initiated messages,
  which this endpoint does not use.
- **A skill or instruction file that teaches the HTTP API.** Cheaper, but it
  has to be written for each harness and drifts from the routes.

## Consequences

- An MCP client that requires SSE responses or sessions is not supported.
  Clients that accept `application/json` replies work.
- The bearer token is what protects the endpoint. Coordinator roles never come
  from the `bm_session` cookie, so a page a browser loads cannot borrow the
  user's session, and a DNS-rebinding page that reaches the port still has no
  token. The dispatcher's `Origin` check compares `Origin` with
  `scheme://Host`; it refuses a cross-origin browser client but does not stop
  DNS rebinding, because a rebound page's `Origin` and `Host` match. Do not
  relax the token requirement on the strength of the `Origin` check.
- Pushing attention changes to a client through resource subscriptions needs a
  server-initiated stream and remains future work.
