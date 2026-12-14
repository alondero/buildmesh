# ADR 0073: Worktree Environment — a port block, variables and a setup command per Worktree Node

Status: accepted

## Context

Several Worktree Nodes of one repository run on one machine. Each new checkout
starts without installed dependencies, without initialized submodules, and
with the same fixed names and ports as its siblings: dev servers bind one port,
Docker Compose stacks share one project name and one published port, and
databases share one name (issue #3080).

A survey of the Meshes on a working instance showed the range the feature has
to cover: Tauri and Vite applications fixed on port 1420, a Supabase stack with
ten fixed ports, a Compose stack publishing Postgres on 5432, Gradle and CMake
projects that need no ports but do need submodules or toolchains, and Python
projects that need a virtual environment. No single mechanism fits all of
them, and Buildmesh cannot rewrite a port a project hard-codes.

## Decision

A Mesh has a **Worktree Environment**: a setup command and a list of variables,
stored as JSON in `meshes.worktree_environment` (schema v55). It applies to
Worktree Nodes only. A Root Node runs in the user's own checkout with the
user's own environment.

1. **Every Worktree Node holds a port block.** A slot is a number from 1 to
   400; slot *n* owns 20 consecutive ports starting at `21000 + (n - 1) × 20`.
   The slot is stored on the node row (`agent_nodes.worktree_slot`) and claimed
   with one conditional update that fails when another live node holds the
   slot (`db::worktree_env::claim_slot`).
   Slots are unique across the machine, not per Mesh, because ports are a
   machine resource. A block is skipped at allocation when one of its ports is
   already bound on the loopback addresses. An archived node gives up its slot;
   it takes another if it returns and its old one is held.
2. **Variables are templates over the slot.** `{port}`, `{port+N}` (N below 20)
   and `{slot}` are the only placeholders; other text, braces included, passes
   through. `BUILDMESH_WORKTREE_PORT` and `BUILDMESH_WORKTREE_SLOT` are set
   for a node that holds a slot, so a project script can use them with no Mesh
   configuration. A node that could not get a slot (all 400 are held) starts
   without worktree variables and logs a warning. Names that
   start with `BUILDMESH_` are reserved. The agent process and the node's Build,
   Run and Terminal shells receive the variables; a value the launch already
   set (a provider credential, a hook address) is kept. WSL launches forward
   each name through `WSLENV`.
3. **The setup command prepares a checkout and knows nothing about the node.**
   It runs once in each new worktree, in the project folder, with a 15-minute
   limit, and its output goes to `logs/worktree-setup/` in the profile folder.
   The Pre-spawn Pool runs it before an entry becomes available, so adopting an
   entry stays instant; the entry records a fingerprint of the command it ran.
   A cold spawn, and an adopted entry whose fingerprint differs from the
   current command, run it before the agent starts.
4. **A failed setup is a failed step.** In the pool it discards the worktree
   and reports through the pool's existing fill failure and backoff. At spawn
   it fails the launch with the last lines of output and the log path; the node
   records that setup is pending, so a retry runs it again in the same
   checkout.
5. **Detection suggests; the user applies.** `services::worktree_env::detect`
   reads the Mesh folder and one level of subfolders for lockfiles,
   `.gitmodules`, Compose files, environment examples and fixed ports. It
   returns a setup command, variables, findings, and a prompt an agent can
   follow to make the remaining fixed ports read a variable. Nothing is saved
   until the user applies it.

## Alternatives and consequences

- **A repository file beside `.worktreeinclude`.** A committed file would
  travel with the project, but running a command read from a cloned repository
  needs a trust decision each time the file changes. A Mesh setting typed by
  the user is in the same trust class as the Build and Run commands, so adding
  a Mesh needs no confirmation.
- **Hashing the worktree path to a port.** Hashes collide and give no
  guarantee. A stored slot is predictable and survives restarts.
- **Asking the operating system for a free port at launch.** The port would
  change on every start, so a URL in a prompt, a bookmark or a callback
  registration would go stale. A stable block probed once at allocation keeps
  the number and still avoids ports already in use.
- **Offsetting the project's own default ports.** `3000 → 3010` reads well but
  collides between Meshes and with unrelated programs. One dedicated range
  below the operating systems' dynamic ranges avoids both.
- **Giving the setup command the node's variables.** A pool entry has no node
  yet, and an Issue or PR adoption moves the directory. Keeping setup
  node-independent is what lets the pool run it ahead of time.
- **Re-running setup when the pool refreshes an entry to a new commit.** The
  pool refreshes after every fetch that moves the Base Ref; a full install per
  entry per merge would cost more than the staleness it removes. Setup runs at
  creation only.

The probe is advisory: a program that binds a port after allocation can still
collide. Setup runs under the pool's fill lock, so a long install delays other
Meshes' fills. A cold spawn shows no progress while setup runs. Per-Mesh disk
use of worktrees is a separate view and is not part of this decision.

## Links

- [Agent Nodes: Worktree Environment](../development/agent-nodes.md#worktree-environment)
- [ADR 0003: Buildmesh owns worktree creation](0003-buildmesh-owns-worktree-creation.md)
- [ADR 0019: Pre-spawn worktree pool](0019-pre-spawn-worktree-pool.md)
