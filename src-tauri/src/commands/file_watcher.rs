//! File system watcher using notify crate

use crate::db;
use crate::diagnostics::ipc::IpcEmitter;
use crate::env;
use crate::services::fs_watch::change_watcher_config;
use notify::{Event, RecommendedWatcher, RecursiveMode, Watcher};
use std::collections::HashMap;
use std::sync::mpsc::{Receiver, RecvTimeoutError, SyncSender};
use std::sync::Mutex;
use std::time::{Duration, Instant};
use tauri::command;

static WATCHERS: once_cell::sync::Lazy<WatchRegistry<RecommendedWatcher>> =
    once_cell::sync::Lazy::new(WatchRegistry::new);

struct WatchRegistry<W> {
    state: Mutex<WatchRegistryState<W>>,
}

struct WatchRegistryState<W> {
    next_ticket: u64,
    wanted: HashMap<i64, u64>,
    active: HashMap<i64, W>,
}

impl<W> WatchRegistry<W> {
    fn new() -> Self {
        Self {
            state: Mutex::new(WatchRegistryState {
                next_ticket: 0,
                wanted: HashMap::new(),
                active: HashMap::new(),
            }),
        }
    }

    fn lock(&self) -> std::sync::MutexGuard<'_, WatchRegistryState<W>> {
        self.state
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
    }

    fn begin(&self, node_id: i64) -> u64 {
        let mut state = self.lock();
        state.next_ticket += 1;
        let ticket = state.next_ticket;
        state.wanted.insert(node_id, ticket);
        ticket
    }

    fn is_current(&self, node_id: i64, ticket: u64) -> bool {
        self.lock().wanted.get(&node_id) == Some(&ticket)
    }

    fn install(&self, node_id: i64, ticket: u64, watcher: W) -> Result<Option<W>, W> {
        let mut state = self.lock();
        if state.wanted.get(&node_id) != Some(&ticket) {
            return Err(watcher);
        }
        Ok(state.active.insert(node_id, watcher))
    }

    fn remove(&self, node_id: i64) -> Option<W> {
        let mut state = self.lock();
        state.wanted.remove(&node_id);
        state.active.remove(&node_id)
    }

    fn len(&self) -> usize {
        self.lock().active.len()
    }
}

pub fn active_watcher_count() -> usize {
    WATCHERS.len()
}

/// Minimum spacing between `git-changed` emits while filesystem events keep
/// arriving, and the quiet gap that ends a burst. 500ms preserves the
/// pre-existing "at most ~2 refreshes per second while an agent works"
/// cadence that every `GIT_CHANGED` consumer was tuned against.
const EMIT_INTERVAL: Duration = Duration::from_millis(500);

fn coalescer_channel() -> (SyncSender<()>, Receiver<()>) {
    // Signals carry no file data: one queued wake already asks the worker
    // to refresh the latest state. Never accumulate a build storm's backlog.
    std::sync::mpsc::sync_channel(1)
}

/// Coalescing emit loop, run on a dedicated thread per watched node.
///
/// The previous implementation was a leading-edge-only throttle inside the
/// notify callback: an event was emitted if ≥500ms had passed since the last
/// emit, otherwise silently dropped. That had two problems:
///
/// 1. **Staleness**: the *final* event of a burst is exactly the one that
///    describes the settled on-disk state — dropping it left the diff panel
///    and git chips permanently stale until some unrelated change fired.
/// 2. **Storm amplification**: every emitted event fans out to every
///    subscribed hook (diff, status, summary, branch, health, open-PR — some
///    of which are network calls), so emitting on the leading edge of every
///    500ms window while an agent streams edits kept all of them refetching
///    at the maximum rate with no coalescing of the tail.
///
/// This loop keeps the responsive leading edge (first event of a burst emits
/// immediately), emits at most once per `EMIT_INTERVAL` while events keep
/// arriving (so long bursts still refresh live), and **guarantees a trailing
/// emit** once the burst goes quiet — the settled state always lands.
///
/// Extracted from the watcher wiring so tests can drive it with a plain
/// channel and count emits (`quiet_gap` is injectable for fast tests).
pub(crate) fn run_coalescer(rx: Receiver<()>, quiet_gap: Duration, mut emit: impl FnMut()) {
    // Outer loop: wait (unbounded) for the first event of a burst.
    while rx.recv().is_ok() {
        emit(); // leading edge — first change renders promptly
        let mut last_emit = Instant::now();
        let mut pending = false;
        // Inner loop: absorb the burst. Every `quiet_gap` of silence ends it.
        loop {
            match rx.recv_timeout(quiet_gap) {
                Ok(()) => {
                    pending = true;
                    if last_emit.elapsed() >= EMIT_INTERVAL {
                        emit();
                        last_emit = Instant::now();
                        pending = false;
                    }
                }
                Err(RecvTimeoutError::Timeout) => break,
                Err(RecvTimeoutError::Disconnected) => {
                    // Watcher dropped (unwatch/shutdown): flush the settled
                    // state so the last edits aren't lost, then exit.
                    if pending {
                        emit();
                    }
                    return;
                }
            }
        }
        if pending {
            emit(); // trailing edge — the settled state after the burst
        }
    }
}

/// Start watching an agent node's worktree for file changes
#[command]
pub fn watch_agent_node(node_id: i64, app_handle: tauri::AppHandle) -> Result<(), String> {
    let ticket = WATCHERS.begin(node_id);
    tauri::async_runtime::spawn(async move {
        let started = crate::commands::run_blocking("watch_agent_node", move || {
            let setup = std::time::Instant::now();
            let result = start_watching(node_id, ticket, app_handle);
            crate::diagnostics::slow::warn_at(
                crate::diagnostics::slow::Operation::FileWatchSetup,
                std::panic::Location::caller(),
                setup.elapsed(),
                format_args!("node_id={node_id}"),
            );
            result
        })
        .await;
        if let Err(error) = started {
            tracing::warn!(node_id, %error, "file watcher setup failed");
        }
    });
    Ok(())
}

fn start_watching(node_id: i64, ticket: u64, app_handle: tauri::AppHandle) -> Result<(), String> {
    if !WATCHERS.is_current(node_id, ticket) {
        return Ok(());
    }
    let node = db::get_agent_node_by_id(node_id).map_err(|e| e.to_string())?;
    // The directory actually watched: the canonical Node Working Directory
    // (host form), which gates on `use_worktree` and trims the name. Using the
    // canonical resolver means a Root Node with a stale `worktree_name` watches
    // the Mesh root, not a non-existent worktree subdir.
    let resolved = env::node_git_path(&node);
    let watch_path = resolved.host_path;
    let internal_path = resolved.raw_path;

    // Clone before the closures consume app_handle — needed for the immediate emit below.
    let app_handle_outer = app_handle.clone();

    // Coalescer thread: the notify callback only pokes this channel (cheap,
    // non-blocking); the thread owns the throttle/trailing-emit logic and the
    // actual Tauri emit. See `run_coalescer` for why this replaced the
    // leading-edge-only throttle that used to live in the callback.
    let (tx, rx) = coalescer_channel();
    {
        let app_handle = app_handle.clone();
        let watch_path = watch_path.clone();
        let internal_path = internal_path.clone();
        std::thread::Builder::new()
            .name(format!("git-changed-coalescer-{}", node_id))
            .spawn(move || {
                run_coalescer(rx, EMIT_INTERVAL, || {
                    crate::diagnostics::record_git_changed_emit();
                    let _ = app_handle.emit_ipc(
                        "git-changed",
                        serde_json::json!({
                            "path": &watch_path,
                            "internal_path": &internal_path
                        }),
                    );
                });
            })
            .map_err(|e| format!("failed to spawn coalescer thread: {}", e))?;
    }

    let mut watcher = RecommendedWatcher::new(
        move |result: Result<Event, notify::Error>| {
            match result {
                // A full queue already carries the wake for this change.
                // Never block notify; dropping the watcher still disconnects
                // the channel and flushes the pending trailing refresh.
                Ok(_event) => {
                    let _ = tx.try_send(());
                }
                Err(e) => {
                    tracing::warn!("File watcher error for node {}: {:?}", node_id, e);
                }
            }
        },
        change_watcher_config(),
    )
    .map_err(|e| e.to_string())?;

    let path = std::path::Path::new(&watch_path);
    let watching = path.exists();
    if watching {
        watcher
            .watch(path, RecursiveMode::Recursive)
            .map_err(|e| e.to_string())?;
    }
    if WATCHERS.install(node_id, ticket, watcher).is_err() {
        return Ok(());
    }
    if watching {
        // Emit an immediate GIT_CHANGED so any pre-existing uncommitted changes
        // are reflected without waiting for the next file write.
        crate::diagnostics::record_git_changed_emit();
        let _ = app_handle_outer.emit_ipc(
            "git-changed",
            serde_json::json!({
                "path": &watch_path,
                "internal_path": &internal_path
            }),
        );
    }

    Ok(())
}

/// Stop watching an agent node
#[command]
pub fn unwatch_agent_node(node_id: i64) -> Result<(), String> {
    WATCHERS.remove(node_id);
    Ok(())
}

#[cfg(test)]
mod tests {
    use crate::env::{node_git_path, resolve_agent_path};
    use crate::models::AgentNode;

    #[test]
    fn test_watch_path_with_worktree_name() {
        let resolved = resolve_agent_path("/Users/adam/myproject", Some("gentle-fox"));
        // On Windows, Unix-style paths like /Users/... are stored by the DB as-is
        // and host_path returns them unchanged (no WSL conversion)
        assert!(resolved.host_path.contains(".claude/worktrees/gentle-fox"));
    }

    #[test]
    fn test_watch_path_without_worktree_name() {
        let resolved = resolve_agent_path("/Users/adam/myproject", None);
        assert!(resolved.host_path.contains("/Users/adam/myproject"));
    }

    /// Minimal Agent Node fixture; only `use_worktree`/`worktree_name`/`path`
    /// drive `node_git_path`. Mirrors the `env` module's fixture.
    /// `..Default::default()` covers the rest so future optional columns
    /// don't reopen this fixture (issue #457).
    fn node(use_worktree: bool, worktree_name: Option<&str>) -> AgentNode {
        AgentNode {
            path: "/home/user/my-repo".to_string(),
            worktree_name: worktree_name.map(str::to_string),
            use_worktree,
            ..Default::default()
        }
    }

    /// A Worktree Node's GIT_CHANGED `internal_path` is its worktree subdir —
    /// matching `getNodeGitPath()`. The path is now sourced from the canonical
    /// `env::node_git_path(...).raw_path` (issue #409).
    #[test]
    fn internal_path_for_worktree_node_is_worktree_subdir() {
        assert_eq!(
            node_git_path(&node(true, Some("gentle-fox"))).raw_path,
            "/home/user/my-repo/.claude/worktrees/gentle-fox"
        );
    }

    /// Regression: a Root Node (`use_worktree = false`) with a STALE
    /// `worktree_name` must emit the Mesh root, not the worktree subdir. Before
    /// the `use_worktree` gate, it emitted the subdir — a path the frontend's
    /// `getNodeGitPath()` (which gates on `use_worktree`) never subscribes to, so
    /// the node's GIT_CHANGED never matched and its changed-files went stale.
    #[test]
    fn internal_path_for_root_node_ignores_stale_worktree_name() {
        assert_eq!(
            node_git_path(&node(false, Some("gentle-fox"))).raw_path,
            "/home/user/my-repo"
        );
    }

    /// No worktree name → Mesh root.
    #[test]
    fn internal_path_without_worktree_name_is_mesh_root() {
        assert_eq!(
            node_git_path(&node(true, None)).raw_path,
            "/home/user/my-repo"
        );
    }

    /// A padded `worktree_name` is trimmed to match the canonical
    /// `env::worktree_segment` rule (and the frontend `getNodeGitPath()` in
    /// `src/lib/paths.ts`). The GIT_CHANGED `internal_path` is the string the
    /// frontend subscribes with — if it diverges from `getNodeGitPath()` by
    /// even whitespace, the event never matches and changed-files go stale.
    /// See issue #387. Paired-constant pattern, not a single source of truth.
    #[test]
    fn internal_path_for_padded_worktree_name_is_trimmed() {
        assert_eq!(
            node_git_path(&node(true, Some("  gentle-fox  "))).raw_path,
            "/home/user/my-repo/.claude/worktrees/gentle-fox"
        );
    }

    /// A whitespace-only worktree name trims to empty → Mesh root (parity with
    /// the canonical `env::worktree_segment` rule).
    #[test]
    fn internal_path_for_whitespace_only_worktree_name_is_mesh_root() {
        assert_eq!(
            node_git_path(&node(true, Some("   "))).raw_path,
            "/home/user/my-repo"
        );
    }

    // ── run_coalescer ───────────────────────────────────────────────────────
    //
    // These drive the extracted loop with a plain channel and a short quiet
    // gap. Sleeps use generous margins relative to the gap — Windows timer
    // resolution makes tight margins flaky (see pool_worker's 20ms lesson).

    use super::{coalescer_channel, run_coalescer};
    use std::sync::atomic::{AtomicUsize, Ordering};
    use std::sync::mpsc::channel;
    use std::sync::Arc;
    use std::time::Duration;

    const TEST_QUIET_GAP: Duration = Duration::from_millis(50);

    #[test]
    fn build_storm_keeps_one_wake_and_flushes_the_settled_state_on_disconnect() {
        let (tx, rx) = coalescer_channel();
        let (started_tx, started_rx) = channel();
        let (resume_tx, resume_rx) = channel();
        let handle = std::thread::spawn(move || {
            let mut emits = 0;
            run_coalescer(rx, Duration::from_secs(10), || {
                emits += 1;
                if emits == 1 {
                    started_tx.send(()).unwrap();
                    resume_rx.recv().unwrap();
                }
            });
            emits
        });
        tx.try_send(()).unwrap();
        started_rx.recv_timeout(Duration::from_secs(5)).unwrap();

        // Hold the leading emit while notify publishes a build's events.
        // All additional changes share one wake, without blocking notify.
        tx.try_send(()).unwrap();
        for _ in 0..20_000 {
            assert_eq!(
                tx.try_send(()),
                Err(std::sync::mpsc::TrySendError::Full(()))
            );
        }
        drop(tx);
        resume_tx.send(()).unwrap();
        assert_eq!(
            handle.join().unwrap(),
            2,
            "leading and settled trailing refresh"
        );
    }

    fn spawn_coalescer() -> (
        std::sync::mpsc::Sender<()>,
        Arc<AtomicUsize>,
        std::thread::JoinHandle<()>,
    ) {
        let (tx, rx) = channel();
        let emits = Arc::new(AtomicUsize::new(0));
        let emits_clone = emits.clone();
        let handle = std::thread::spawn(move || {
            run_coalescer(rx, TEST_QUIET_GAP, || {
                emits_clone.fetch_add(1, Ordering::SeqCst);
            });
        });
        (tx, emits, handle)
    }

    /// A single event emits exactly once (the leading edge) — no phantom
    /// trailing emit for a burst of one.
    #[test]
    fn coalescer_single_event_emits_once() {
        let (tx, emits, handle) = spawn_coalescer();
        tx.send(()).unwrap();
        // Wait well past the quiet gap so any (incorrect) trailing emit lands.
        std::thread::sleep(TEST_QUIET_GAP * 4);
        assert_eq!(emits.load(Ordering::SeqCst), 1);
        drop(tx);
        handle.join().unwrap();
        assert_eq!(
            emits.load(Ordering::SeqCst),
            1,
            "drop must not re-emit with nothing pending"
        );
    }

    /// A rapid burst emits the leading edge immediately AND a trailing edge
    /// after the burst goes quiet — the settled state always lands. (The old
    /// leading-edge-only throttle dropped the trailing events: the panel
    /// showed the state as of the FIRST write of a burst, forever.)
    #[test]
    fn coalescer_burst_emits_leading_and_trailing() {
        let (tx, emits, handle) = spawn_coalescer();
        // Burst: several events well inside one quiet gap.
        for _ in 0..5 {
            tx.send(()).unwrap();
            std::thread::sleep(Duration::from_millis(5));
        }
        // Let the quiet gap elapse → trailing emit.
        std::thread::sleep(TEST_QUIET_GAP * 4);
        let count = emits.load(Ordering::SeqCst);
        assert_eq!(count, 2, "leading + trailing, got {count}");
        drop(tx);
        handle.join().unwrap();
    }

    /// Dropping the sender mid-burst (unwatch while edits are in flight)
    /// still flushes the pending trailing emit before the thread exits.
    #[test]
    fn coalescer_flushes_pending_on_disconnect() {
        let (tx, emits, handle) = spawn_coalescer();
        tx.send(()).unwrap(); // leading emit
        std::thread::sleep(Duration::from_millis(10));
        tx.send(()).unwrap(); // pending, inside the quiet gap
        drop(tx); // disconnect before the gap elapses
        handle.join().unwrap();
        assert_eq!(
            emits.load(Ordering::SeqCst),
            2,
            "pending trailing emit must flush on drop"
        );
    }
}

#[cfg(test)]
#[path = "file_watcher_registry_tests.rs"]
mod registry_tests;
