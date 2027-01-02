# Buildmesh — AI context index

> **Reading this file:** it is an index, not a manual. Find the row for the area
> you are changing, read that owner doc, then confirm the claim against the owning
> module (the code wins on disagreement). List owner doc sections first with
> `rg -n "^#{2,3} " <file>`; do not read them whole.
>
> `docs/agents/engineering.md` (how to work here) and `CONTEXT.md` (domain
> vocabulary) are the other two always-loaded documents.

## Tech Stack
- **Frontend:** React 19, Zustand 5, xterm.js 6.x, Tailwind 4, TypeScript ~5.9, Vite 8
- **Backend:** Tauri 2, Rust, portable-pty, rusqlite 0.41, git2, tokio
- **Testing:** Vitest (unit/integration) + Playwright (e2e)

## Project Structure
- `src/` — React frontend (Zustand stores, xterm.js TerminalManager)
- `src-tauri/src/` — Rust backend (commands/, db/, diff/, env/, git/, models/). Module ownership and seams live in the [Rust module map](development/module-map.md). `env/host_path.rs` is the only module allowed to build `\\wsl$\` paths.
- `tests/unit/`, `tests/integration/` — Vitest unit and integration tests
- `tests/e2e/` — Playwright: webServer boots Vite on 1420; `verify-smoke` uses mock IPC, while chromium specs have additional real-runtime requirements. See `docs/agents/engineering.md` before launching.
- `scripts/ui-shot.mjs` — ad-hoc UI verification + screenshots: Playwright attaches over CDP to the real dev-profile window (`scripts\run-dev.ps1 -CdpPort 9223`); see `.claude/skills/verify-ui/SKILL.md`
- `docs/adr/` — Architecture Decision Records
- `docs/learning/` — Enduring technical deep dives, harness capability reviews, and integration contracts (e.g. `harness-capabilities-matrix.md`)

## Where the architecture lives

Each owner doc below was split out of this primer (issue #2045) and is now the
place to add or change that area's durable architecture.

For backend responsibility ownership, see the
[Rust module map](development/module-map.md#responsibility-modules).

| Area | Owner doc | Owning code |
|---|---|---|
| Frontend IPC facets, transport ownership, live event streams | [frontend-ipc.md](development/frontend-ipc.md) | `src/lib/tauri/`, `src/lib/tauri.ts`, `src/lib/streams/`, `eslint.config.js` |
| Model providers, usage meters, credentials, spawn recipes | [providers.md](development/providers.md) | `src-tauri/src/preferences/`, `src-tauri/src/services/usage/adapters/`, `src-tauri/src/services/windows_cred.rs`, `src-tauri/src/agent/provider/` |
| Terminals, xterm lifecycle, PTY input and output streaming | [terminals.md](development/terminals.md) | `src/components/Terminal/`, `src-tauri/src/pty/` |
| Agent Node lifecycle, process registry, worktrees | [agent-nodes.md](development/agent-nodes.md) | `src-tauri/src/services/agent_node.rs`, `src-tauri/src/agent/`, `src-tauri/src/git/worktree/` |
| Attention system, hooks, turn counting, node naming | [attention.md](development/attention.md) | `src-tauri/src/http/routes/attention.rs`, `src-tauri/src/commands/attention.rs`, `src-tauri/src/agent/session_lifecycle/` |
| Probe panel, view modes, context lenses | [probe-ui.md](development/probe-ui.md) | `src/components/Probe/`, `src/stores/` |
| Machine Load: per-Mesh CPU and memory, headroom sampler | [machine-load.md](development/machine-load.md) | `src-tauri/src/services/machine_load/`, `src/components/Probe/MachineLoadTab.tsx`, `src/lib/machineLoad.ts` |
| Observed Token Use: per-node and per-Mesh token counters from transcripts | [providers.md](development/providers.md) | `src-tauri/src/services/node_usage/`, `src-tauri/src/db/node_usage.rs`, `src/components/Probe/TokenUseTab.tsx`, `src/lib/tokenUse.ts` |
| Browser tabs, in-app link opening | [browser-tabs.md](development/browser-tabs.md) | `src-tauri/src/windowing/browser.rs`, `src/lib/browserTabs.ts`, `src/components/Browser/` |
| Diagnostics, DevTools port, renderer health line | [diagnostics.md](development/diagnostics.md) | `src-tauri/src/diagnostics/`, `scripts/diag-capture.mjs` |
| Frontend hooks and small stores: async effects, drag, menus, Escape, shared snapshots | [frontend-hooks.md](development/frontend-hooks.md) | `src/hooks/`, `src/stores/nodeActivityStore.ts`, `src/stores/gridLayoutStore.ts` |
| Git query cache: freshness and retention | [git-query-cache.md](development/git-query-cache.md) | `src/lib/pathInvalidatedCache.ts`, `src/hooks/usePathInvalidatedQuery.ts`, `src-tauri/src/git/status_stats.rs` |
| Windows, WSL paths, frameless window, shortcuts | [windows.md](development/windows.md) | `src-tauri/src/env/host_path.rs`, `src/components/TitleBar/`, `src/lib/windowFocus.ts` |
| Startup, profiles, crash recovery, environment detection | [startup-and-profiles.md](development/startup-and-profiles.md) | `src-tauri/src/lib.rs`, `src-tauri/src/instance_guard.rs`, `src-tauri/src/env/environment.rs` |
| Autopilot circuits | [circuits.md](development/circuits.md) | `src-tauri/src/{circuit,db/circuit,services/circuit_control,services/circuit_worker}/` |
| Coordinator API, LAN/VPN exposure | [remote-access.md](development/remote-access.md) | `src-tauri/src/http/`, `src-tauri/src/coordinator/` |
| State recovery: snapshot, export, integrity, restore | [state-recovery.md](development/state-recovery.md) | `src-tauri/src/services/state_recovery/` |
| Rust conventions: DB, threading, caches, guards, wire types | [rust-conventions.md](development/rust-conventions.md) | `src-tauri/src/db/`, `src-tauri/src/commands/`, `src/types/generated/` |
| Relay: cross-Mesh stream, GitHub activity, Fleet Rollup, read cursors, Shell Mode | [relay.md](development/relay.md) | `src-tauri/src/services/{relay,relay_rollup,repo_activity}.rs`, `src-tauri/src/db/relay.rs`, `src/components/Relay/`, `src/stores/relayStore.ts` |
| Uplink: one Agent Node as a conversation, its tiers, sync and sending | [uplink.md](development/uplink.md) | `src-tauri/src/services/node_uplink.rs`, `src-tauri/src/services/transcript_reader/uplink.rs`, `src/components/Uplink/`, `src/lib/uplink.ts` |
| Mobile client | [mobile.md](development/mobile.md) | `src/mobile/`, `src-tauri/src/http/routes/` |

Supporting detail that is a current contract rather than architecture: the
[development guide](development/README.md), [releasing](development/releasing.md),
[supply-chain controls](development/supply-chain.md),
[circuit effect recovery](development/circuit-effect-recovery.md),
[circuits from Agent Nodes](development/agent-node-circuits.md),
[node status observation](development/node-status-observation.md),
[Node Glance](development/node-glance.md),
[Agent Run Record](development/node-run-record.md),
[coordinator read API](development/coordinator-read-api.md),
[Android client](development/android.md), and the
[Probe UI checklist](development/probe-ui-checklist.md).

Dated investigations and run write-ups are historical records, not current
contracts: they live under [archive/](archive/README.md).

Git-backed project folders use `git::project` for nearest-repository discovery
and common-directory identity; `env::node_working_path`, `node_git_path` and
`node_worktree_path` keep saved scope, query identity and checkout ownership
apart. See
[Agent Node worktree support](development/agent-nodes.md#worktree-support-git2-based).

## Enforced anti-patterns

This index routes recurring catastrophic failures to the owner document and the
executable regression that now carries the detail. Do not copy the failure
history back into this file.

| Invariant | Owner / enforcement |
|---|---|
| Failed automatic launches stay `error`; explicit retry owns a new request. | [Agent Nodes](development/agent-nodes.md); `agent/spawn/reader_tests.rs` |
| Terminal instances survive React remounts; dispose only when the node is deleted or archived. | [Terminals](development/terminals.md); `check:agent` |
| Convert host/WSL paths through `env::to_host_path`. | [Windows](development/windows.md); `check:agent` |
| Usage probes use typed token/HTTP paths rather than spawning a provider CLI. | [Providers](development/providers.md) |
| Pass one DB connection through helpers, keep external I/O outside DB locks, and propagate reader-pool busy. | [Rust conventions](development/rust-conventions.md); DB seam tests |
| Signal process groups through `process_util::kill_process_group`. | [Rust conventions](development/rust-conventions.md); `check-process-spawn-discipline` |
| Keep blocking SQLite, git, filesystem, preference, or network work off async command workers. | [Rust conventions](development/rust-conventions.md); `async-command-blocking.test.ts` |
| Probe owns one outer scroll surface; unbounded text wraps at the 240px minimum. | [Probe UI](development/probe-ui.md); [checklist](development/probe-ui-checklist.md); browser geometry tests |
| Parse zoneless ledger timestamps through `ledgerTimestampMs`. | `circuitGraphModel.ts`; circuit time tests |
| Route links through `openLink` / `SafeLink`. | [Browser tabs](development/browser-tabs.md); external-link tests |
| Read HTTP bodies through `http::request::read_body_with_cap`. | [Remote access](development/remote-access.md); request fuzz tests |
| Escape every fallback that yields diff HTML. | `diff/highlight_tests.rs` |
| Wrap Web APIs instead of storing unbound receivers. | `webapi-on-this.test.ts` |
| Portal fixed overlays out of transformed, filtered, or opacity-bearing ancestors. | [Probe UI](development/probe-ui.md); overlay tests |
| Resume and native-session continuation identity reconcile only at their owning seams. | [Agent Nodes](development/agent-nodes.md), [Attention](development/attention.md) |
| Memoize repeatedly-polled derivations; snapshot responses need request and mutation authority. | [Providers](development/providers.md), [Probe UI](development/probe-ui.md) |
