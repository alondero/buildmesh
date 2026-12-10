# 68. Machine Load samples in the background and speeds up only while it is read

Status: accepted (2026-12-08)

## Context

Users choose how many agents to run in parallel without knowing what each one
costs. A Mesh's agents run builds, test suites and dev servers, so the cost of
an agent is mostly in the processes it starts, not in the agent CLI. The
answer has to be per Mesh and per Agent Node, and it has to cover a window of
time: a machine that is idle now may have been saturated by a build two
minutes ago.

A rolling window needs samples taken before anyone looks. Sampling must not
become a load of its own, which is the problem the view exists to diagnose.

## Decision

- **One background sampler with two cadences.** It samples every 10 seconds at
  all times and every 2 seconds while a snapshot has been read in the last 6
  seconds. Reading the snapshot is the only thing that holds the fast cadence,
  and the view reads only while it is open and the window is visible.
- **Attribution by process tree, from the roots Buildmesh already owns.** Each
  agent's PTY root and each Build/Run root claims its descendants, then (on
  Linux and macOS) any process in its Unix session. A parent link is
  followed only when the child started after its parent, so a reused PID
  cannot pull in an unrelated tree. The WSL VM, Buildmesh's own processes and the
  rest of the machine are separate groups.
- **Cumulative CPU sources, with per-process baselines.** On Windows the
  agent's existing Job Object reports CPU for every process it has contained.
  On Linux a process's CPU includes its reaped children. A process that moves
  between groups takes its previous total with it, so a group's rate counts
  only work done in the interval.
- **Platform reads without a new dependency.** `/proc` on Linux, `windows-sys`
  calls already in the tree on Windows, and `libc` (already in the tree,
  declared for macOS) on macOS.
- **The estimate uses the window's busy moments.** Spare CPU is measured at the
  machine's p95 and spare memory at its lowest available memory, with 10% kept
  in reserve.

## Alternatives considered

- **Sample only while the view is open.** No cost while closed, but the window
  is empty when the user opens it, which defeats the rolling window.
- **A cross-platform system-information crate.** Less code, but a new
  dependency that refreshes every process on the machine on each sample, where
  Windows only needs per-process reads for Buildmesh's own trees.
- **Reuse the diagnostics sampler.** It already walks the process tree on
  Windows, but it can be turned off independently, it writes a log rather than
  holding history, and it has no non-Windows process reads.

## Consequences

- One extra thread and one process-table pass every 10 seconds (about 0.4 ms
  for 95 processes on Linux). The snapshot carries the sampler's own cost so it
  stays visible.
- Agents that run inside WSL are measured as part of the WSL VM, not
  individually; the view says so and the estimate shares the VM's load among
  them.
- Memory is resident memory summed per process, so shared pages are counted
  more than once. Per-agent memory is an upper bound.
- `BUILDMESH_MACHINE_LOAD=0` disables sampling.

The current contract is [Machine Load](../development/machine-load.md).
