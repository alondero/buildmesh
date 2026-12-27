# Rust backend module map

Status: current

A map of `src-tauri/src/` for someone who has never read it: which seams to
trust, where each kind of logic lives, and where the large files are still
growing. It is deliberately short — it names boundaries, it does not repeat
the owner documents.

The knowledge primer is the index; this is the map. Read the primer row for
your area first, then use the section below for the file to open.

## The four seams

Most backend bugs come from crossing one of these boundaries. Each one has an
owning directory; code that needs a capability from another seam calls its
public API instead of re-deriving the fact.

| Seam | Owner | The rule |
|---|---|---|
| **Commands are thin** | `commands/` | A `#[command]` is an adapter: validate, call one service, `db::` or `diff::` function, map the error to `String`. No policy, no SQL, no `git2` handles, and no connection checkout of its own — `db::write_conn()` / `db::read_conn()` belong to the `db::` layer, which owns the pool. Every new `#[command]` must be registered in `lib.rs` or it fails at runtime with "command not found". Files that still hold a `Repository` are [seam debt](#seam-debt), not the pattern to copy. |
| **Git access lives in `git/`** | `git/` | New `git2` use goes through `git/state.rs` (the capability-shaped reads — a bounded status or change-set list at a named `Baseline`), `git/diff.rs`, `git/index.rs`, `git/branches.rs`, `git/remote.rs`, `git/tree.rs`, `git/worktree` and `git/sync` (ADR 0007). If you need "what changed and by how many lines", "which branch, how far ahead", "which files does this branch hold", or "stage this file", ask `git/` for it. Do not open a `Repository` in a command or in `circuit/`. |
| **`git/` never imports `services/`** | `git/` | The dependency between the service layer and the Git layer runs one way: `services/` → `git/`. A service that needs a Git capability calls `git/`'s public API; `git/` never reaches back into a service module. Where `git/` genuinely needs a service-side effect, the *consumer* declares the seam and the service implements it — today that is `git/worktree/warm::WarmClaim`, which the pre-spawn pool implements (issue #2533). A `services::` path under `src-tauri/src/git/` is a defect, not a shortcut. |
| **The stepper is pure** | `circuit/stepper.rs` | `advance(run, event) -> Transition` performs no I/O. SQLite state, PTY liveness, capacity counts and clocks arrive as `CircuitEvent`s from outside; the return value is `step_writes` plus `effects`. It is unit-testable with no database, which is why its tests run as a pure module. A change that needs a connection or a process handle does not belong here. |
| **The worker is not** | `services/circuit_worker/` | The worker owns every impure half of the circuit loop: observe → step → commit → execute effects, on a dedicated OS thread. It is the only place allowed to turn live state into `CircuitEvent`s and the only place that commits a `Transition`. Effect application (gate, claim, dispatch) is `circuit_worker/dispatch.rs`. The worker's wake protocol — external wakes against the worker's own work, the pass counter and the wake-source counters — is `circuit_worker/wake.rs`. GitHub calls stay in `circuit_worker/github.rs` and spawn overrides in `circuit_worker/spawn.rs`; a new effect kind extends dispatch, not the pass loop. |

Two more boundaries are load-bearing even though they are not "seams" in the
same sense:

- **`env/host_path.rs` is the only module allowed to build `\\wsl$\` paths.**
  Convert with `env::to_host_path` (`HostPath`) at the call site. A Linux or
  WSL path handed to a Windows API is the source of a whole class of
  "file not found" bugs.
- **A DB connection is passed through, never nested.** `db/mod.rs` owns the
  pool; public read fns check out `read_conn()`, public mutations take
  `write_conn()`, and each passes one connection into `_inner(&Connection)`
  helpers. Acquiring a second connection inside a call that already holds one
  deadlocks. `SCHEMA_VERSION` lives in `db/migrations.rs`, not in `db/mod.rs`.

## Seam debt

The rules above are the standard. No production file outside `git/` opens a
`git2` repository itself: the raw `Repository` handle stays inside the `git`
module, and callers ask for what they need through its capability-shaped
reads. `tests/agent-infra/git2-ownership.test.mjs` fails if a file outside
`git/` names `git2::`, and it fails if this list is not empty.

The same test carries the **SQL rule** (issue #2527): a production file under
`commands/` may not check a connection out of the pool
(`db::write_conn()` / `db::read_conn()`) and may not carry a statement of its
own. Both belong to `db::`, whose modules own the SQL and the connection
discipline. A guard that only watches `git2` cannot tell you about the other
two things this map forbids, so it watches them too.

Test-only use (a `#[cfg(test)]` item, or a `*_tests.rs` / `tests.rs` file) is
not debt.

The seam was closed by issue #2526, which replaced the raw handle with
`git::state`'s bounded `Baseline` reads and the sibling `git::diff`,
`git::index`, `git::branches`, `git::remote` and `git::tree` modules. Do not
open a `Repository` in a command or in `circuit/`; do not copy a command that
does.

Issue #2527 closed the SQL half: the diff engine moved out of the command
layer into the `diff/` module, the mesh-property statements moved into
`db::mesh_properties`, and the two remaining connection checkouts in the
circuit command moved behind `db::` and `services::`.

## Where things live

| Directory | Responsibility |
|---|---|
| `commands/` | Tauri IPC boundary. Thin adapters over services and `db/`. Every command registered in `lib.rs`. The git-owning exceptions are [seam debt](#seam-debt). |
| `services/` | Business logic between the command boundary and DB/IO. Long-running workers live here too (`circuit_worker`, `pool_worker`). |
| `services/circuit_control/` | The transport-independent owner of Circuit control workflows (issue #2673): outcome, recovery, approval, step push, pause/resume, review allowance, review start and continuation, cancellation, batch cancellation and circuit deletion, plus the Circuit catalog reads a second boundary needs. The desktop commands and the mobile routes are two adapters over these operations. |
| `services/identity_capture.rs` | The one post-launch poller for harnesses that publish their own session identity: schedule, launch fence, retry and give-up. A harness supplies only its schedule and store lookup. See [attention.md](attention.md#agent-node-id-capture). |
| `services/machine_load/` | The Machine Load sampler (ADR 0068): `mod.rs` owns the thread, its demand-paced cadence and the snapshot read; `model.rs` is the pure attribution, rate, history and headroom arithmetic; `probe_{linux,windows,macos}.rs` are the only OS reads. |
| `diff/` | The diff engine: line diffing, hunk grouping, syntax highlighting and the escaping rules, the change-set baseline, and the per-node cancellation registry. The git side — the baseline tree, the delta walk, the line counts and the counts over a change set — stays in `git/`; the merge-base rule has one definition, `git::diff::resolve_base_tree` (issue #2527). |
| `db/` | SQLite pool, schema and migrations (`migrations.rs` owns evolution), plus domain query modules (`mesh`, `agent_node`, `warm_pool`, `circuit`). `db/mod.rs` owns the connection and `init` only; queries belong in a domain module. |
| `db/circuit/` | Circuit persistence: `ledger.rs` owns the `commit_circuit_advance` transaction, `evidence.rs` the outcome/evidence writes and reads, `context_store.rs` the logical context seam (a run's context as one thing, with the column/side-table split hidden inside it), plus `queue.rs`, `leases.rs`, and the recovery modules. |
| `circuit/` | The circuit domain model and the pure decision core. `model.rs` is the graph AST; `stepper.rs` is `advance`; `vocabulary.rs` owns `RunState`/`StepStatus` strings; `capacity.rs` owns admission arithmetic. |
| `agent/` | Harness adapters (`provider/adapters/<id>.rs`), detection, launch recipes (`spawn.rs`, `spawn_environment.rs`), process supervision (`process.rs`), session lifecycle. |
| `git/` | New `git2` usage, plus the Git-domain coordination that belongs with it: `state.rs` (the capability-shaped reads — a bounded status or change-set list at a named `Baseline`), `diff.rs` (the baseline tree and the diff walk), `status_stats.rs` (the one implementation of a changed file's line counts), `review.rs` (deterministic Node Change Set review triage and ordering), `overlap.rs` (Mesh overlap report, stale-base and base-conflict checks, on-demand pairwise in-memory merge), `index.rs` (stage and revert), `branches.rs` (branch and worktree enumeration, branch deletion), `remote.rs` (repository identity and remote URLs), `tree.rs` (tree and blob plumbing), `sync_lock.rs` (per-Mesh fetch/sync lock), `fetch_freshness.rs` (per-Mesh fetch recency), `fetch_failure.rs` (permanent-vs-transient fetch-failure classification and the per-Mesh backoff a permanent failure earns, issue #2832) and `sha.rs` (the crate's one SHA resolver, with an explicit source). `worktree/warm.rs` owns the pre-spawn pool's claim seam and the "usable warm worktree" rule. `git/` never imports `services/` — the dependency is one way (`services/` → `git/`). |
| `pty/` | PTY creation, lifecycle, registry, output sink. |
| `http/` | Loopback/LAN server: `server.rs`, `router.rs`, `auth.rs`, `tls/`, `ws.rs`, and `routes/` per resource. Routes are the second command boundary. |
| `env/` | Windows vs WSL detection, host-path conversion (`host_path.rs`), mesh row reads. |
| `preferences/` | Persisted user settings, loaded off the async pool. `store.rs` owns one profile's state — the cached value, its revision, its write coordination and its source identity; `storage.rs` is the disk adapter it composes. |
| `models/` | The shared DTOs. Split by domain (`mesh.rs`, `agent.rs`, `circuit.rs`, `git.rs`); `mod.rs` re-exports every type so `crate::models::…` paths stay stable. Wire types derive `TS` here and are generated, never hand-edited. |
| `sandbox/` | OS process confinement for agent PTY nodes — `restricted_token.rs`, `appcontainer.rs`, `acl.rs`, `conpty.rs`, and its own `spawn.rs`. |
| `session_naming/` | Backend-only node auto-naming from agent output (`engine.rs` observes output/turn boundaries, `words.rs`/`slug.rs` build the name, `repository.rs` persists it). PTY-side `session-id` capture does not belong here or in a caller. |
| `companion/` | Omnibar and Mesh Channel task lifecycle, bounded CLI inference and fleet tools; reuses `agent/background.rs`, coordinator reads and spawn services. `effects.rs` plans each tool call as a read or a drafted action and performs confirmed actions; `actions.rs` owns the one confirmation path and the action card's states; `opening.rs` builds what a task knows before its first call; `reply.rs` reads the model's reply; `shelf.rs` keeps oversized results for `read_result`. |
| `coordinator/` | The agent-agnostic control-API read model (`node_digest.rs`, `enrichment.rs`, `drive.rs`) behind `http/routes/coordinator.rs`. `reads.rs` holds the reads Companion and `http/routes/mcp.rs` share. |
| `diagnostics/` | Always-on resource diagnostics — the writer, the watchdog, and startup-failure capture. |
| `startup/` | Early-boot diagnostics for the failures that stop Buildmesh opening — an unwritable app-data directory, corrupt SQLite, a failed migration — captured before any logger exists. |
| `windowing/` | Native Windows caption-button affordances for the bespoke title bar (`snap_overlay.rs`) and the native pages behind Browser tabs (`browser.rs`). |

The `circuit/` and `services/circuit_worker/` pair is the reference example of
the pure/impure split: one domain, one pure decision module, one worker that
performs the effects.

## Responsibility modules

The stable entrypoints delegate to private implementations (ADR [0047](../adr/0047-backend-responsibility-modules.md)).
Read the child that owns the operation before changing the facade.

| Entrypoint | Implementation ownership |
|---|---|
| `services/agent_node.rs` | `agent_node/create.rs`: fresh/pending creation and launch snapshots; `discovery.rs`: import and resumable harness provenance; `lifecycle.rs`: close/delete/regenerate; `cleanup.rs`: durable removal queue, retry, and operator recovery. |
| `agent/prompt_delivery.rs` | Readiness, guarded paste, settling and bounded Enter with explicit observation requirements; per-process bounded output lives in `agent/prompt_delivery/observation.rs`. Circuit callers retain payloads and own progression. |
| `agent/process.rs` | Process handle and constructor; `process/input.rs`: incarnation stamps and bounded replay; `registry.rs`: registry claims and teardown; `commands.rs`: live input, interrupt, kill, and handover orchestration. Spawn arrangement remains in `agent/spawn/`. |
| `agent/provider/adapters/codex.rs` | `AgentProvider` implementation; `codex/hooks.rs`: callbacks/config retirement; `install_cache.rs`: single-flight cache; `install_probe.rs`: bounded runtime probes; `profiles.rs`: proxy profiles; `runtime_files.rs`: native/WSL file access; `trust.rs`: project trust edits. |
| `commands/pr.rs` | Command and offload adapters only; `services/github/feeds.rs`: feed queries and mergeability batching; `pr_workflow.rs`: source validation, create/open/merge workflows; `repository.rs`: GitHub origin identity; `wire.rs`: the issue and pull-request wire shapes. All reuse `github/prs.rs` and its `GitHubClient`; there is no second HTTP client. No production module under `services/` or `circuit/` reaches this command layer (issue #2236). |
| `commands/circuit.rs` | IPC DTOs and command/offload adapters; `services/circuit_control/`: the transport-independent owner of the Circuit control workflows and of the Circuit catalog reads a second boundary needs. The DTO declarations stay here (ADR 0047), so the control module imports them as data shapes and invokes no command. |
| `diff/mod.rs` | The diff engine's public interface. `engine.rs`: line diffing, hunk grouping, the baseline walk and the counts-only walk; `highlight.rs`: the syntect themes and the HTML escaping rules; `baseline.rs`: the node's change-set baseline; `cancel.rs`: the per-node cancellation registry. The counts over a change set are a git fact and live in `git/state.rs`; line totals without hunks or highlighting are `engine::diff_counts_against_base` (issue #2726). |
| `db/mesh_properties.rs` | The user-tunable `meshes` columns — one connection, `_inner(&Connection)` helpers, and the writable-column allowlist the command boundary checks. |
| `services/mesh_room.rs` | The server-owned Mesh Channel room both clients share: `db/mesh_room.rs` owns the table, the retention and the one-time seed of a legacy local room; `services/mesh_room.rs` owns posting, replacement and the shared send path (handover to nodes, Companion's prompt with room context) and Companion's action cards and deliveries; `services/mesh_room_report.rs` computes the room digest Companion reports from; `commands/mesh_room.rs` and `http/routes/room.rs` are adapters over it. A room change is broadcast as `mesh-room-updated` to phones while the renderer receives the message itself on `mesh-room-message`. |
| `services/relay.rs` | The cross-Mesh Relay stream: `db/relay.rs` owns `relay_messages`, its retention and the shared read cursors; `services/relay.rs` owns promotion of Channel milestones, resolution of Needs You rows, sending from Relay and check-ins; `services/relay_rollup.rs` owns the Fleet Rollup projection, stall detection, the per-Mesh digest and Companion's fleet baseline. See [relay.md](relay.md). |
| `services/mesh_room_activity.rs` | The backend recorder that writes the room whether or not a window shows it. One thread follows the `http::events` bus: status and question rows from `agent-lifecycle`, what a node last said when a lifecycle event ends its turn (read again a few seconds later), and finished runs from `circuit-run-updated`. A sweep on start and every two minutes backfills the last 72 hours from transcripts, lifecycle snapshots and the Circuit ledger. A second thread schedules the GitHub checks: at most one per Mesh a minute after a turn ends, and a sweep over the Meshes every ten minutes. `services/repo_activity.rs` owns what a check does: one conditional request for the issues and pull requests that changed, the pull request feeds and lookups by number only when they are needed, which node a merge is credited to, and the Relay rows for GitHub activity ([relay.md](relay.md#github-activity)). A merge belongs to the node whose pull request card the room holds. Without a card it belongs to the node whose branch was merged from the Mesh's own repository: the branch its checkout is on, or the one Buildmesh created for its worktree. A node created after the merge never matches, and a cloud node is credited only through a card. An archived node matches only the branch Buildmesh created for its worktree, and only while that worktree's folder exists. A merge no node matches is recorded under its GitHub author. Message ids match the ones the renderer used to write, so a migrated local room gains no duplicates. |
| `git/worktree/mod.rs` | Shared Git deadlines and close-safety wire type; `create.rs`: worktree creation/husk recovery; `include.rs`: included files; `maintenance.rs`: move/reset/sanitise/cross-runtime links; `safety.rs`: retained work checks; `remove.rs`: staged deletion and admin cleanup. `provision.rs` still owns the spawn decision and `warm.rs` the consumer-owned pool seam. |
| `db/circuit/evidence.rs` | Shared history vocabulary and DTOs; `evidence/read_view.rs`: view assembly and post-read capability resolution; `native_hooks.rs`: receipt/submission binding; `outcome.rs`: operator decisions; `waits.rs`: wait history; `transition.rs`: atomic stepper writes; `effects.rs`: durable claims and acknowledgements. Locked helpers keep the caller's connection. |
| `services/circuit_worker/tests.rs` | Source index for responsibility groups in `tests/`: effect commits, cleanup, recovery, report/review gates, classifier retry, continuation, parked evidence, result delivery/repair, admission/capacity, lineage/watchdog, GitHub, spawn, waits, and naming. `include!` retains full test names and existing CI filters. |

Usage already dispatches through `services/usage/adapters/`; report snapshot
reading lives in `services/transcript_reader/report_snapshot.rs`. Those completed
cuts remain the pattern for per-provider work.

The original facade tests exercise extracted implementations. `harness -- check`
maps these implementation files back to their owning suite; source-scanning
regression guards inspect the extracted files as well as their facade.

## Where the large files still are

These modules are past the size where a change is easy to review. Treat each as
a candidate for the next extraction; the tests in them are the safety net that
makes a move behaviour-preserving.

| File | Non-blank lines | Notes |
|---|---|---|
| `circuit/stepper/tests.rs` | 7,397 | The pure `advance` decision core's tests. |
| `db/circuit/evidence_tests.rs` | 5,464 | The circuit evidence module's tests. |
| `circuit/stepper.rs` | 4,785 | The pure `advance` decision core. |
| `db/circuit_tests.rs` | 4,253 | The `db/circuit` module's tests. |
| `http/routes/attention/tests.rs` | 3,607 | The attention route's tests. |
| `db/circuit/ledger.rs` | 3,016 | The `commit_circuit_advance` transaction. |
| `db/migration_tests.rs` | 2,781 | The schema-migration suite. |
| `db/agent_node.rs` | 2,719 | Agent Node persistence and the pending worktree-removal queue. |
| `services/github/prs.rs` | 2,535 | Pull-request listing, merge strategy, and contributor data. |
| `db/migrations.rs` | 2,505 | The schema-evolution registry — `SCHEMA_VERSION` lives here. |
| `services/transcript_reader/report_snapshot_tests.rs` | 2,463 | The report snapshot module's tests. |
| `commands/agent.rs` | 2,127 | Agent spawn command wrappers. |
| `services/usage/adapters/cursor.rs` | 1,962 | The Cursor usage adapter. Per-provider usage logic lives in `services/usage/adapters/`. |
| `services/circuit_worker/mod.rs` | 1,936 | The impure circuit loop. Effect dispatch lives in `dispatch.rs`. |
| `circuit/model.rs` | 1,840 | The graph AST and its validation and serialisation. |
| `commands/build_run.rs` | 1,733 | Build and run command orchestration. |

The counts are measured, not estimated. Re-measure before quoting one: the
numbers move as files are split, and a stale figure is worse than none. They
are **non-blank** lines, and the table is ordered by that count. The diff
engine's command wrapper left this table in issue #2527 — it is 129
non-blank lines now, and its engine lives in `diff/` with a sibling test
suite per module.

When you split one of these, move code rather than rewriting it: an extraction
that keeps the same tests green and changes no runtime behaviour is the safe
kind. Prefer the cut the map above already names — a test module out of a
production file, or a named effect/adapter out of a loop — over inventing a new
layer.

## Adding a module

A new backend module should be reachable from one of the owners above and
declare its own boundary in a module-level doc comment (the pattern the existing
`git/`, `db/`, and `circuit/` modules use). If a new module introduces a new kind
of side effect, name the seam in this map too, so the next reader knows which
directory owns the capability.