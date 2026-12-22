# Startup, profiles, and crash recovery

Status: current

## Profile ownership — one process per app-data profile (issue #1521)

Exactly one Buildmesh process may own an app-data profile, and the claim is taken in `setup` before `db::init` and before any worker starts. `instance_guard::with_profile_ownership` owns the ordering: everything that touches the profile lives in `run_profile_startup`, the continuation it only runs for the winner, so a second launch cannot open the database. That is the whole fix — the damage in a two-process profile was never the duplicate window, it was the loser's startup crash sweep running against a database full of live nodes it cannot see (`ProcessRegistry` is process-local), marking the winner's running Agent Nodes suspended so the frontend can resume a second harness in the same Worktree Node.

The claim is keyed on **bundle identifier plus canonicalised app-data dir**, so the stable hub and the `.dev` profile both run at once (they already differ in `http::port_offset` and in their data dir), and so two spellings of one path are one profile. Mechanism: a Win32 named mutex in the `Global\` namespace, created *without* initial ownership on Windows — `Global\` rather than `Local\` because a session-scoped object is invisible to a second Windows session, and an RDP reconnect or a scheduled task resolving the same profile must not become a second primary — the object's existence plus our open handle is the claim, so there is no release step to leak — and an exclusive non-blocking `flock` on `instance-<digest>.lock` in the profile dir elsewhere, where the digest is the same (identifier, profile) fingerprint. Both are released by the OS when the process dies, which is what lets the crash watchdog relaunch into a profile it can still claim.

A losing claim is retried for a moment before it is treated as a second launch, because Tauri spawns an update or restart successor from inside the *outgoing* process's `Exit` event: without that wait a relaunch would hand its activation to a process that is on its way out and leave the user with no app at all. A genuine losing launch restores and foregrounds the owner's window on Windows, appends a line to the profile's `logs/profile-ownership.log`, and exits 0; there is no portable window handle elsewhere, so macOS and Linux exit quietly and the user switches to the running window themselves. The lookup is by **process id**, not window handle: the owner publishes its pid in `instance-owner.pid` the moment it wins the claim, and the loser enumerates top-level windows for that pid, matching the one whose title starts with the shared `MAIN_WINDOW_TITLE_PREFIX` (`Buildmesh - `, set by `lib.rs`'s `main_window_title`, which follows the prefix with the package version and short commit — the version leads because `git describe` resolves to the nearest tag, which lags the manifest version between a release and the post-release bump). A handle would have been the obvious choice and is the wrong one — `WebviewWindow::hwnd()` answers `RawHandleError(Unavailable)` while `setup` runs on Windows, because the native window is only created once the event loop starts, so a handle protocol has a hole in it that only shows up on a real second launch. A profile that cannot be resolved or claimed is a fatal, *visible* startup error (native message box, plus the same log), never permission to continue: an app that cannot say which profile it owns must not open that profile's database. `InstanceGuard` takes no `tauri::App` and no window, which is what lets a child-process test run the real gate — with a real `db::init` as its continuation — and prove the loser never reaches database initialization.

## Rebuilding the hub you are working in

`scripts\run.ps1` and `scripts/run.sh` replace a running stable hub with a build of the current checkout. The hub keeps working while the build runs, and a failed build leaves it running, except on Windows when the hub was started from the build folder (see below). Before stopping it, the script waits until no agent is mid-turn, for up to 30 minutes (`-WaitMinutes <n>` or `--wait-minutes <n>`, 1 to 1440), and prints the names it is waiting for. If agents are still busy at the deadline it exits 1 and leaves the hub alone. `-Now` or `--now` skips the wait and cuts agents off.

"Mid-turn" means `running`, `awaiting_input`, `pending` or `spawning`. An open permission or question counts because resume does not bring it back, and an agent still being created counts because it has no session to resume yet. Plain terminals do not count. `scripts/wait-for-agents.mjs` reads this from the profile's database, opened read-only, and never treats a failed read as idle. The in-app updater applies the same rule through `MID_TURN_STATUSES` in `src/lib/exitGuard.ts`.

Run the script from a terminal outside Buildmesh. An agent that runs it inside the hub is mid-turn itself, so the script waits for it until the deadline.

The agents are still restarted: their sessions resume, but dev servers and background tasks they started end with the hub. Circuits are not paused during the wait, so a hub that is constantly dispatching work may not have a quiet moment before the deadline.

Windows locks a running executable, so the hub runs from a copy in `src-tauri\target\hub\a` or `\b` and each build goes into the free one. There are two fixed folders rather than one per build because Windows asks for a firewall rule per executable path. `Copy-HubBuild` copies the executable with the ConPTY library and console hosts it loads from its own folder, plus its license and the `.pdb` that panic backtraces need, after emptying the slot. It deletes the old executable first, so a slot whose hub is still running fails on the locked file before anything else is removed. A hub started directly from `src-tauri\target\release` still has to stop before the build, once its agents are between turns, so if that build fails no hub is running. The script says so.

## Two dev instances at once (issue #2345)

Profile ownership above is what forces this section to exist: two processes cannot share a profile, and the ports come from the bundle identifier (`*.dev` adds 1000), so two dev-profile builds would both try to bind 2991-2994. Two worktrees verifying their own build therefore need two identities, and the launchers derive them per worktree rather than asking for a second config overlay.

`http::port_offset` reads `BUILDMESH_PORT_OFFSET` before the identifier, in debug and `dev-tools` builds only — the same gate as `BUILDMESH_PROFILE_DIR`, and for the same reason: a user launch is not steerable by a variable it happened to inherit. A shipped release build does not compile the read. The value must parse as an offset whose highest listener (`1994 + offset`) is still a port; an unusable value warns in `buildmesh.log` and falls back to the identifier's offset, because a dev launcher that misspelled the variable should still get a running app.

`scripts\run-dev.ps1` and `scripts/run-dev.sh` supply both variables for a **linked worktree** — one whose `.git` is a file rather than a directory — and leave the main checkout exactly as it was, on the canonical `com.alond.buildmesh.dev` profile and offset 1000. A linked worktree gets `…\com.alond.buildmesh.dev\worktrees\<name>-<path hash>` and the first free offset in 1000, 1100, 1200… that it probed free (its own last offset is preferred, so its ports survive a restart). Both variables are set for the launch only and cleared afterwards, and a caller who sets either one keeps their value: the launcher passes it through and does not probe. The log paths follow the profile the app actually opened, so the readiness and panic checks read the worktree's own log rather than the canonical one.

The launcher stops only the instance it launched. It records the PID, executable path, profile and offset in `.tmp/dev-instance.json` under the worktree, and before a launch it stops that recorded PID plus any other `buildmesh-dev` whose executable path is *this worktree's* `src-tauri/target/release-dev/release/buildmesh-dev`. Path, not name: every worktree's build has the same process name and the same relative output path, so stopping by name took down other sessions' instances and their agents. A recorded PID that is alive but running something else — a recycled id — is reported and left alone, and the record is consumed and rewritten on every run. There is no separate stop command: the script's job is to replace its own instance, which is what the next run does.

The log helpers read the same record rather than assuming the canonical profile: `Resolve-DevProfileDir` in `scripts/launcher-common.ps1` returns the profile the last launch recorded and falls back to the canonical dev profile when there is no record. `scripts\tail-dev-log.ps1`, `scripts\monitor-dev-log.ps1` and `scripts\check-dev-state.ps1` dot-source it, so tailing the dev log in a worktree shows that worktree's instance instead of another one's.
`session_lifecycle::recover_from_crash()` (called from `lib.rs` setup) marks any agent nodes still showing `Running` status as `Suspended` during app startup, since a crash means no live process exists. These are then auto-resumed via the `auto_resume_agent_nodes` command on the frontend's first draw. A second sweep, `session_lifecycle::on_exit_sweep()`, runs from the `RunEvent::ExitRequested` callback to handle the graceful-shutdown case the same way; both wrappers live inside the `SessionLifecycle` module so the "exactly one place writes `agent_nodes.status` for suspend sweeps" invariant holds (issue #949, issue #132). The premise "a crash means no live process exists" is now enforced rather than assumed: the sweep sits behind the profile-ownership gate, so only the process that owns the profile reaches it (issue #1521).

## The webview's user data belongs to the profile (issue #2469)

The webview keeps `localStorage`, IndexedDB and cookies in one folder. On Windows and Linux that folder defaults to the app's *local data* directory — `%LOCALAPPDATA%\<bundle id>` — and WebView2 creates its `EBWebView` profile inside it. Tauri forces that default on both platforms, so the folder is per **identifier** rather than per profile: on this machine every dev build pointed at the same folder, and that folder carried a populated `Default\Local Storage\leveldb` from an earlier launch. That shared state is what the issue reported as a fresh worktree showing the previous worktree's unread notifications and its window layout — it read as data loss in the new instance rather than as a leak.

`startup::webview_data` moves the folder into the profile, so the frontend state travels with the database it belongs to (`<profile>\EBWebView` on Windows, the same shape the shared default has). `startup::webview_data::tests` pins the mapping, and a launch of the dev profile with `BUILDMESH_PROFILE_DIR` pinned was observed to create its webview folder inside that profile. The move goes through the `appDirectoriesOverride` config, because the app derives the folder from the profile it already resolved: it travels with every launch path that names a profile (the Unix launcher included), it needs no process-global variable, and it needs no launcher change. The effect is Windows and Linux, where Tauri forces the webview's user-data folder to the app's local data directory; macOS is untouched, because WKWebView keeps its own store. `WEBVIEW2_USER_DATA_FOLDER` is the stronger lever — measured on this build, a value in the environment overrides the folder Tauri passes to `CreateCoreWebView2EnvironmentWithOptions` — and a repository-wide search finds none, so a caller that does set it keeps it.

A build with no profile override — a shipped release build — keeps the platform default, and the app's other directories (config, data, cache, log) keep theirs. The dev profile always names a profile, so a dev launch moves its webview folder even in the main checkout: the dev profile's own `localStorage` starts empty once, and each worktree keeps its own from then on.

## Startup readiness contract (issue #1524)
The window reaches the workspace only after the boot sequence returns a clean verdict, and `src/lib/bootSequence.ts` owns that contract. It runs the boot loaders concurrently and treats a failure as either a *rejection* or a *stored store error*. The second channel is not belt-and-braces: `meshStore.fetchMeshes` and `agentNodeStore.fetchAgentNodes` absorb their IPC failure, write `state.error`, and resolve, so `Promise.allSettled` alone reported a successful boot for a workspace that never loaded (it painted an empty workspace, which reads as data loss). Boot therefore uses the rejecting `meshStore.refreshMeshes` for the Mesh snapshot and cross-checks *both* stores' `error` fields once the loaders settle; both stores clear `error` when a load starts, so a non-null value belongs to the attempt that just ran. A boot read that a concurrent write superseded is a different case: it carries no verdict, so `refreshMeshes` follows the trailing read it started and rejects only if *that* read fails (see [Mesh snapshot authority](probe-ui.md#mesh-snapshot-authority-issue-2326)). `isReady` is set only on a clean verdict, and every failure reaches `<BootErrorPanel>` as one `Source: message` line so the panel's **Retry** can re-run the load.
`agentNodeStore.initAttentionListeners` is the other half: listener registration is a three-state machine (`idle -> attaching -> attached`) with one shared in-flight promise, so React StrictMode's double-mount cannot register an event twice. `attached` is reached only after every `listen` resolves, and a mid-sequence failure makes `agentNodeListeners.attachAgentNodeListeners` roll back the already-registered handles before the store drops back to `idle`. The rollback isolates each unlisten handle: one that throws must not strand the remaining handlers, and must not replace the registration error Retry needs to report (it is logged and the original error is rethrown unchanged). The earlier boolean flag was set *before* the await, which is why a failed attachment was unrepairable: **Retry** short-circuited on the flag and the store stayed deaf to lifecycle events. Do not trade the state machine back for a "have we started?" boolean; the store has no unmount that could clean up a partial attachment, so a half-wired bus would be permanent.

## Startup bootstrap and fatal startup failures (issue #1525)

Diagnostics exist **before** the database does. `startup::bootstrap` runs first inside Tauri `setup` and does
three things in order: resolve the app-data profile, open the size-bounded `buildmesh.log`, and install the
tracing subscriber. Everything after it (`db::init`, preferences, the v19 repair migrations, harness
detection) is already inside a live `tracing` pipeline. Before this, all of that ran before any subscriber
existed, so its `warn!`/`error!` lines went nowhere: a user whose database would not open got no window, no
message, and no log, while the React Boot Error Panel (which needs the database to exist) nevertheless
promised that details had been written to `buildmesh.log`.

**One subscriber, installed once.** The fix is not a second, earlier subscriber, it is *this* subscriber,
installed as early as the profile directory allows and never replaced. So there is nothing to bridge and
nothing to rotate between two writers: early records are already in the same bounded `buildmesh.log` the rest
of the session appends to, and `try_init` is used rather than `init`, so a second attempt can never panic
with "a global default subscriber has already been set". The `tracing_subscriber::fmt().init()` that used to
sit in `setup` *after* `db::init` is gone; `Bootstrap::promote()` replaces it and only stops mirroring the log
to stderr. The writer is the same fixed-name `RotatingWriter` (`diagnostics::main_log_writer`) the rest of the
app uses, so a healthy startup still produces exactly one bounded log under the name the skills tail.

**The file is scrubbed before it is written.** Frontend `console` lines enter through `log_frontend`, which
masks the message and then caps it. The subscriber writer masks every line again on the way into
`buildmesh.log`, and the bootstrap stderr mirror gets those same masked bytes. Masking covers provider
key shapes, bearer and private-key material, `#pair=` invitations, `ticket=` handshake values, and every
leaf under a JSON key that names a credential — a nested array, or a bare number such as a numeric PIN.
A frontend payload larger than 64 KiB is omitted rather than cut through the middle of a secret.
Ordinary diagnostic text is left in place. Prompts and local paths are not secrets and stay in the file.
The structured pass is bounded per line (brackets resolved once, then a JSON parse budget), so a payload
of nothing but braces cannot stall a logging thread; whatever falls outside that budget is still masked
by the text rules.

**A clean line costs no allocation.** Masking is synchronous on the thread that emits the record, so the
pipeline borrows text no pass changed and allocates once, on the first pass that actually replaces
something: a line with nothing to mask reaches the writer's borrowed arm without a copy and is written
from the caller's own bytes. That is why `scrub_for_persistence_borrowed` exists next to the `String`
entry point — the writer and the stderr mirror take the borrowed form, and the `String` form remains for
callers that genuinely need an owned string. `src-tauri/examples/scrub_alloc_bench.rs` counts allocations
per input shape through the production functions, which is how the claim is measured rather than assumed.

**Failures are typed, and retry is gated on stage.** `StartupFailure` carries a `StartupStage` (whose `label()`
is prose, because a modal dialog must not read `StartupStage::AppData`), a summary authored here rather than
derived from a driver error, a `SecretScrubber`-passed technical detail, and the resolved log and profile
paths. `StartupStage::is_retry_safe` is the behavioural line: `AppData` and `LogDirectory` fail before any
process-global state is installed, so re-running them is a real second attempt; everything from `Database`
onward is not, because `db::init` latches the global connection before it can fail and a second call
short-circuits to `Ok(())`. A "Retry" button on a database failure would therefore report success for a
database that is still broken.

**Corruption is reported, never repaired.** `startup::is_corruption` separates image damage (`DatabaseCorrupt`
/ `NotADatabase`) from reachability (`CannotOpen` / `PermissionDenied`), because the two send a user to
different places and a "your data is damaged" message aimed at a permissions problem would send them to
delete a perfectly good database. Nothing on this path renames, moves, or deletes a file: a corrupt database
is reported with its path and a `move ... .corrupt` command for the user to run themselves, and a test
asserts the file is byte-identical after classification.

**The error surface is native and pre-database.** `startup::present` shows a Win32 `MessageBoxW`, because a
Tauri command or the dialog plugin cannot help inside `setup` before the event loop starts (the plugin's
`blocking_show` deadlocks there, which is the same reason `instance_guard` raises a raw message box). The
button set is bound from the failure's action list by a pure, cross-platform-tested function, and the body
names what each Yes/No/Cancel does because Win32 will not relabel its buttons. The loop re-shows the dialog
until the user quits or a retry succeeds. `instance_guard::show_fatal_startup_error` is no longer used for
ownership failures: those now render through the same surface, so one failure reads like any other.

**Boundaries worth not re-litigating.** A `preferences.json` that will not parse is deliberately *not* a
fatal stage: the resolver accessors log and degrade to defaults by design, and refusing to launch over a
settings file would strand an app whose database is fine, so it is logged at `error` with the stage named
instead. Schema migration is not its own stage either, because `db::init` opens the connection and evolves
the schema in one call, so a failed migration *is* a `Database` failure by construction; only the
post-preferences v19 repair passes are separate, and those are non-fatal by design.

The frontend half is `commands::diagnostics::get_diagnostic_paths`, which hands `BootErrorPanel` the
resolved absolute locations from the bootstrap so the panel names a real path instead of a bare filename. It
performs no I/O of its own and cannot disagree with the files actually written.

## Environment Detection

- `env_for_path` — heuristics: `/mnt/`, `/home/`, `\\wsl$`, or `/` → WSL; everything else → Windows
- `to_host_path` — converts Linux paths to Windows UNC (`\\wsl$\Ubuntu\home\user`) for Windows-side file operations on WSL sessions

## Reproduction gotchas (Windows worktrees)

Preserve each file's encoding and line endings when editing; do not assume a repository-wide encoding. Prefer patch edits over shell whole-file rewrites. Inspect `git diff --check` and the actual diff for accidental encoding/whitespace churn. PowerShell double-quoted strings interpret backticks; use literal strings for Markdown/code snippets.

