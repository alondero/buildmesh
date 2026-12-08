# Machine Load

Status: current

Machine Load answers "can this machine take more parallel agents?" from
measurements. It samples machine CPU and memory, attributes each Agent Node's
process tree to its Mesh, and summarises a rolling window into a headroom
estimate. The user-facing behaviour is in the
[user guide](../user-guide.md#see-how-many-more-agents-your-machine-can-run);
the cost decision is [ADR-0068](../adr/0068-machine-load-demand-paced-sampling.md).

## Where it lives

| Piece | Owner |
|---|---|
| Sampler thread, live lease, snapshot read | `src-tauri/src/services/machine_load/mod.rs` |
| Attribution, rates, history, statistics, headroom (pure) | `services/machine_load/model.rs`, tests in `model_tests.rs` |
| OS reads | `probe_linux.rs` (`/proc`), `probe_windows.rs` (Toolhelp, `GetSystemTimes`, `GlobalMemoryStatusEx`), `probe_macos.rs` (`proc_pidinfo`, Mach host statistics) |
| Live roots | `AgentProcessRegistry::load_roots` (agent PTY root and Job Object CPU), `commands::build_run::build_run_load_roots` |
| Wire types | `src-tauri/src/models/machine_load.rs`, generated into `src/types/generated/` |
| Command | `get_machine_load(window_secs)` in `commands/machine_load.rs`, wrapper `getMachineLoad` in `src/lib/tauri/app.ts` |
| Presentation rules | `src/lib/machineLoad.ts` |
| Probe destination | `src/components/Probe/MachineLoadTab.tsx`, registry entry `machine` in `src/lib/probeContext.ts` |

## Sampling and cost

The sampler thread (`machine-load-sampler`) starts in `lib.rs` setup and takes
one reading every `IDLE_INTERVAL` (10 s). `snapshot` sets a live lease of
`LIVE_LEASE` (6 s); while a lease is current the interval is `LIVE_INTERVAL`
(2 s). The first read of a lease notifies the sampler's condvar, so opening the
view gets a fresh sample without waiting out the idle interval. The tab polls
every 2 s only while it is mounted and `document.visibilityState` is not
`hidden`, so a closed or hidden view returns the sampler to the idle interval
within the lease.

Each reading costs one pass over the process table. Measured on Linux, a
95-process container takes about 0.4 ms per reading. On Windows, per-process
CPU and working set are read only for the processes Buildmesh attributes
(agents, Build/Run, the app, the WSL VM), not for the whole machine. The
snapshot reports the sampler's mean cost (`SamplerCost.sample_ms`), and the
view prints it.

History keeps at most one hour and 2,400 frames. A snapshot is an in-memory
summary of that history, divided into 60 equal bins for the charts.
`BUILDMESH_MACHINE_LOAD=0` disables the sampler; the snapshot then reports
`supported: false`.

## Attribution rules

`model::attribute` gives each process at most one owner, in this order:

1. **Agent Node roots** claim their descendant trees. A node has one root for
   its agent PTY shell and one for each live Build/Run process; their usage
   is summed into one node. A Build/Run without a live agent resolves its Mesh
   from the database once per node.
2. **Unix session.** An unclaimed process whose session id is a root's pid
   belongs to that root. PTY children lead their own session, so a dev server
   that outlived its parent still counts against its agent.
3. **WSL VM.** A process named `vmmem` or `vmmemWSL` is its own owner.
4. **Buildmesh.** Whatever else descends from the Buildmesh process: the
   webview, git helpers, PTY hosts.

Everything else is "other apps", computed as the machine total minus the
attributed groups and clamped at zero.

## Rates

CPU is reported in cores: cumulative CPU time divided by wall time between two
readings, clamped to the machine's logical cores. Cumulative sources are chosen
so a process that lives between two samples is still counted:

- **Windows:** an agent's CPU is its Job Object's total user and kernel time,
  which includes exited processes (`JobHandle::total_cpu_time_100ns`).
- **Linux:** each process's CPU includes its reaped children (`cutime`,
  `cstime`). Buildmesh's own row counts only its own time, because its reaped
  children include every agent shell it closed.
- A counter seen for the first time contributes zero for that interval rather
  than its lifetime total, and a counter that goes backwards contributes zero.

Memory is resident memory (working set on Windows) summed per group. Shared
pages are counted once per process that maps them.

## Window statistics and headroom

For each group `summarize` reports `now`, a time-weighted `avg`, `p95`, `peak`
and the binned history. A Mesh's series includes nodes that exited during the
window; its `agents` list holds only nodes present in the latest frame.

`headroom` works from the window's machine-wide p95 CPU and lowest available
memory, with `RESERVE_FRACTION` (10%) held back. A typical agent is the mean of
the window's nodes' p95 CPU and peak memory. A node inside the WSL VM gets an
equal share of the VM's usage for this estimate only. The estimate floors a
typical agent at 0.05 cores and 64 MiB and caps the count at 99. The verdict is
`warming_up` below 60 s of covered time, then `comfortable`, `busy` (pressure
at or above 70%) or `saturated` (at or above 90%), where pressure is the larger
of CPU p95 over capacity and peak memory in use over total.

## Changing it

- Add a rule to `model.rs` with a test in `model_tests.rs`; keep OS reads in the
  probes.
- A new probe must produce `ProcessRow` and `SystemReading`, and type-check for
  its target (`cargo check --target …`).
- A wire change regenerates `src/types/generated/` through `cargo test`; update
  the mock fixture in `scripts/ui-mock/default-fixtures.ts` so mock-mode UI
  checks keep rendering the view.
- `tests/unit/machine-load.test.tsx` pins the presentation and the
  poll-while-visible contract.
