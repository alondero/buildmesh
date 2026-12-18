# 76. A Mesh Setup node gets a token for its own Mesh's settings, and only proposes them

Status: accepted (2026-12-17)

## Context

A new Mesh starts with no build or run command, no worktree setup command, no
worktree variables, and the default starting point and pool size. Getting those
right means reading the repository: its manifests, scripts, CI workflows,
Compose files and fixed ports. That is work an agent does well, and the
detection Buildmesh already does (`services::worktree_env::detect`,
`commands::project_detect`) covers only the common cases.

The agent needs to read the Mesh's current settings and hand back the values it
recommends. [ADR-0071](0071-coordinator-mcp-endpoint.md) made the Coordinator
API an MCP endpoint and decided that **nodes are not given the server**,
because a node that can drive its siblings is a separate trust decision. Its
Coordinator tokens are also off by default, and when on they reach every node
and every Mesh.

## Decision

- **A Mesh Setup node holds a Mesh Setup grant.** When the user launches the
  built-in "Set up this Mesh for Buildmesh" prompt (from the Prompts Probe,
  from Project settings or from an empty Mesh), the frontend calls
  `arm_mesh_setup_node` after creating the node and before spawning it. The
  grant binds a random 256-bit token (prefix `bm_setup_`) to that node and its
  Mesh. The spawn path (`agent/spawn/launch.rs`) gives the process
  `BUILDMESH_SETUP_TOKEN` and `BUILDMESH_MCP_URL` (`http://localhost:<port>/mcp`),
  forwarded through `WSLENV` for WSL launches. No other node receives either.
  Under WSL's default NAT networking, Linux `curl` in WSL cannot reach the
  Windows loopback listener, so the prompt tells WSL agents to use Windows
  `curl.exe`, as the attention hooks do.
- **The grant is in memory and short-lived.** It lasts 24 hours from arming,
  ends when Buildmesh restarts, is revoked when the node is deleted, and is
  refused for a node that is archived or no longer belongs to the Mesh. A
  respawn of the same node within its lifetime receives the same token.
- **The token reaches one route and two tools.** `/mcp` accepts a Mesh Setup
  token whether or not the Coordinator API is on; every other authenticated
  route answers `403`. `tools/list` shows only `get_mesh_setup` and `propose_mesh_setup`,
  and a Coordinator token neither lists nor calls them. Neither tool takes a
  Mesh id: the grant decides the Mesh.
- **The agent proposes; the user applies.** `propose_mesh_setup` validates
  every change with the settings commands' rules, plus a stricter Git-ref
  check for the starting point, and stores one
  pending proposal per Mesh in `meshes.setup_proposal` (schema v56). It
  changes no setting. A new proposal replaces the pending one. Project
  settings shows each change as current and proposed values with the agent's
  reason; **Apply** writes the chosen changes through the existing setting
  commands, so their side effects (pool refill, worktree-directory event,
  Circuit worker wake, the `.claude/settings.json` base-ref mirror) are the
  ones a manual edit has.
- **Every `meshes` column is classified.** `services::mesh_setup::catalog`
  marks each column `Proposable`, `Context` (shown to the agent, never
  proposed) or `Private`. A test fails when a column is added without a
  classification, so a new per-Mesh setting is considered for the setup agent
  when it is added. The default provider, model, effort and sandbox are
  `Context`: they are the user's choice of agent, not a fact about the
  repository.
- **The prompt works without native MCP registration.** The prompt tells the
  agent to use the tools if its harness offers them and otherwise to POST
  JSON-RPC to `BUILDMESH_MCP_URL` with the bearer token. The detailed checklist
  comes back from `get_mesh_setup`, so the launch prompt stays within the
  Windows command-line budget and the guidance changes with the server.

## Considered alternatives

- **Give the node a Coordinator token.** It would reach every node and Mesh and
  could spawn and prompt, which is the trust ADR-0071 declined.
- **No live access; the agent writes a proposal file.** No new credential, but
  the agent cannot read the current settings or learn that a value is invalid
  before the user sees it.
- **Let the agent apply changes directly.** Faster, but a prompt-injected or
  mistaken agent could change worktree, pool and base-ref settings that affect
  every later node without review.
- **A committed repository file for Mesh settings.** Shares the setup with
  teammates and other machines, but needs its own precedence and trust rules;
  it is tracked in [#3268](https://github.com/alondero/buildmesh/issues/3268).

## Consequences

- The token is in the setup node's environment, so child processes it starts
  inherit it. The most such a process can do is read this Mesh's settings and
  replace its pending proposal; the user still decides what is applied.
- A setup node restarted after Buildmesh restarts has no token. The user starts
  a new setup run.
- Harnesses that register MCP servers from launch arguments could list the
  tools natively; until an adapter does, agents use the HTTP form the prompt
  describes.
