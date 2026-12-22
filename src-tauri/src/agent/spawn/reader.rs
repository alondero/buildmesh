use crate::agent::session_lifecycle;
use crate::db;
use portable_pty::{native_pty_system, PtyPair, PtySize};
use std::sync::atomic::Ordering;

/// Threshold for the PTY reader thread's early-exit heuristic (issue #654).
/// If the reader thread exits within this window the agent is flagged
/// `Error` — typically because `--resume <uuid>` failed against an expired
/// session. The orchestrator's delayed `Spawning → Running` promotion sleeps
/// just past this same window (see `start_streams`' delayed promotion) so the two
/// sites MUST stay in sync; bumping this constant without re-checking the
/// promotion delay recreates the ghost-Running race.
/// Shared by the reader thread's early-exit heuristic and the
/// orchestrator's delayed Spawning→Running promotion sleep (#654). The two
/// MUST stay in lock-step — drifting them recreates the race in either
/// direction.
pub const EARLY_EXIT_WINDOW: std::time::Duration = std::time::Duration::from_secs(3);

pub(super) const MESH_ACTIVITY_NOTE_INTERVAL: std::time::Duration =
    std::time::Duration::from_millis(250);

pub(super) fn mesh_activity_note_due(
    last: Option<std::time::Instant>,
    now: std::time::Instant,
) -> bool {
    last.is_none_or(|at| now.saturating_duration_since(at) >= MESH_ACTIVITY_NOTE_INTERVAL)
}

/// What the PTY reader thread's epilogue should do to the node's status
/// after the read loop ends. Extracted as a pure decision so the
/// deliberate-kill / early-exit / plain-terminal matrix is unit-testable
/// without a live PTY.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum PostExitAction {
    /// Natural exit — flip the node to Idle.
    MarkIdle,
    /// The process died on its own within `EARLY_EXIT_WINDOW` of its
    /// creation — almost always a `--resume <uuid>` that the CLI rejected
    /// ("No conversation found…"). Mark Error and emit `resume-failed`.
    MarkErrorResumeFailed,
    /// `kill_session` tore the PTY down deliberately (node close, spawn
    /// step-2 stale kill, app shutdown). The kill initiator owns the next
    /// status; any write from the reader would race it. The pre-fix bug:
    /// a <3s-old process killed by a respawn was stamped `Error`, which
    /// then blocked the new spawn's Spawning→Running promotion (`Error`
    /// is in that write's exclusion list) — the node showed "failed to
    /// start" while the replacing agent booted fine seconds later.
    LeaveStatusAlone,
    MarkSuspended,
}

pub(crate) fn person_resumes_after_exit(
    action: PostExitAction,
    suspends_on_exit: bool,
) -> PostExitAction {
    match action {
        PostExitAction::MarkIdle if suspends_on_exit => PostExitAction::MarkSuspended,
        other => other,
    }
}

pub(crate) fn remote_exit_action(
    action: PostExitAction,
    resume_attempt: bool,
    session_known: bool,
) -> PostExitAction {
    match action {
        PostExitAction::MarkErrorResumeFailed if !resume_attempt && session_known => {
            PostExitAction::MarkSuspended
        }
        other => other,
    }
}

pub(crate) fn post_exit_action(
    is_plain_terminal: bool,
    deliberately_killed: bool,
    elapsed_since_process_creation: std::time::Duration,
) -> PostExitAction {
    if deliberately_killed {
        return PostExitAction::LeaveStatusAlone;
    }
    if is_plain_terminal {
        // A shell exiting — `exit`, window close — is a normal Idle,
        // never an Error: a shell is not a --resume, so a fast exit
        // isn't a resume-failure signal.
        return PostExitAction::MarkIdle;
    }
    if elapsed_since_process_creation < EARLY_EXIT_WINDOW {
        PostExitAction::MarkErrorResumeFailed
    } else {
        PostExitAction::MarkIdle
    }
}

/// What the reader epilogue must do about a process that just ended.
/// Pure: the DB write, the log line and the emit stay at the call site so
/// the decision itself is unit-testable without an `AppHandle` (issue #2137).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum EpilogueOutcome {
    /// `kill_session` owns the next status; the reader writes nothing.
    LeaveStatusAlone,
    /// The bound on unusable resumes is reached — surface the node with a
    /// reason instead of letting the frontend relaunch it again.
    SurfaceExhaustedResume,
    /// The stored session id cannot have resolved: clear it, then apply the
    /// exit's usual status verdict.
    DropUnusableSessionIdentity,
    /// Clean exit → Idle.
    MarkIdle,
    /// Immediate death → Error + `resume-failed`.
    MarkErrorResumeFailed,
    MarkSuspended,
}

/// Fold the exit heuristic and the resume guard (issue #2137) into one
/// decision. `verdict` is `None` when the exit was not an unusable resume —
/// `Some` already carries that fact, so the caller cannot pass a flag and a
/// verdict that disagree.
pub(crate) fn classify_post_exit(
    action: PostExitAction,
    verdict: Option<super::resume_guard::UnusableResumeVerdict>,
) -> EpilogueOutcome {
    // A deliberate kill is never a resume failure, so it must win before the
    // guard: the kill initiator owns the next status (#654).
    if action == PostExitAction::LeaveStatusAlone {
        return EpilogueOutcome::LeaveStatusAlone;
    }
    match verdict {
        Some(super::resume_guard::UnusableResumeVerdict::Exhausted { .. }) => {
            EpilogueOutcome::SurfaceExhaustedResume
        }
        Some(super::resume_guard::UnusableResumeVerdict::DropIdentity) => {
            EpilogueOutcome::DropUnusableSessionIdentity
        }
        None => match action {
            PostExitAction::MarkIdle => EpilogueOutcome::MarkIdle,
            PostExitAction::MarkSuspended => EpilogueOutcome::MarkSuspended,
            _ => EpilogueOutcome::MarkErrorResumeFailed,
        },
    }
}

/// Whether this exit should be charged against a node's resume budget.
///
/// A deliberate kill is not evidence of an unusable session (#654): the kill
/// initiator owns the outcome, so closing a node must not spend the budget
/// that would otherwise give the node up. `note_unusable_resume` is the only
/// place a strike is counted, so this gate must run at most once per exit —
/// hence the single call in the epilogue, with the pure decision in
/// [`classify_post_exit`].
pub(super) fn should_count_resume_failure(
    action: PostExitAction,
    resume_attempt: bool,
    elapsed_since_process_creation: std::time::Duration,
) -> bool {
    action != PostExitAction::LeaveStatusAlone
        && super::resume_guard::is_unusable_resume(resume_attempt, elapsed_since_process_creation)
}

/// Apply the status verdict for an exit through SessionLifecycle (issue #132),
/// the single writer for `agent_nodes.status`. Shared by the plain and the
/// identity-dropping paths so clearing an unusable session id (issue #2137)
/// cannot quietly change what the user is told.
///
/// `cleared_session_id` is the id the caller just erased, announced on the
/// `Idle` transition so clients drop their own copy of it.
fn apply_status_verdict(
    sink: &session_lifecycle::AppSessionLifecycleSink<'_>,
    session_id: i64,
    action: PostExitAction,
    elapsed: std::time::Duration,
    cleared_session_id: Option<&str>,
) {
    match action {
        // `LeaveStatusAlone` is filtered out by `classify_post_exit` before we
        // get here; treating it as `Idle` keeps this total.
        PostExitAction::LeaveStatusAlone | PostExitAction::MarkIdle => {
            let _ = match cleared_session_id {
                Some(id) => session_lifecycle::on_pty_eof_clearing_session(sink, session_id, id),
                None => session_lifecycle::on_pty_eof(sink, session_id),
            };
        }
        PostExitAction::MarkSuspended => {
            let _ = session_lifecycle::on_pty_eof_suspended(sink, session_id, cleared_session_id);
        }
        PostExitAction::MarkErrorResumeFailed => {
            tracing::warn!(
                "Node {} reader exited after {:?} — likely resume failure",
                session_id,
                elapsed
            );
            // The `unless_in(Error, Archived)` guard (#654) lives inside
            // `on_resume_failed`, and `resume-failed` is emitted from exactly
            // one place (the lifecycle sink).
            //
            // This path writes no `agent-lifecycle` event, so a client that was
            // told the id is gone does not learn it here. It does not loop
            // either: `Error` is not the `idle` the frontend's auto-spawn keys
            // on. A later explicit Retry Resume that still holds the stale id
            // falls back to a fresh launch in `spawn_with_intent` instead of
            // erroring.
            let _ = session_lifecycle::on_resume_failed(
                sink,
                session_id,
                "Agent exited immediately after spawn — session may have expired",
            );
        }
    }
}

/// Per-spawn timing log. Records elapsed milliseconds at each
/// `checkpoint(name)` call and at the end via `total()`. Output goes to
/// `buildmesh.log` via the existing `tracing` setup — no extra plumbing.
///
/// Born of the spawn-latency investigation (5-10s lag between clicking
/// "Spawn" and visible UI feedback). The checkpoints proved the bottleneck
/// was NOT the hypothesised `git::sync::fetch_origin` (network) but
/// `worktree_create` — 97% of which was libgit2's checkout. That checkout
/// now shells out to `git worktree add` (~20× faster; ADR 0007 amendment),
/// so a fresh node is usable in ~2s instead of ~14s. The timer is kept as a
/// cheap spawn-latency regression guard; its only consumer is the `tracing`
/// log file.
pub(super) struct SpawnTimer {
    start: std::time::Instant,
    session_id: i64,
}

impl SpawnTimer {
    pub(super) fn new(session_id: i64) -> Self {
        Self {
            start: std::time::Instant::now(),
            session_id,
        }
    }

    pub(super) fn checkpoint(&self, name: &str) {
        tracing::info!(
            "spawn_timing: session={} checkpoint={} elapsed={}ms",
            self.session_id,
            name,
            self.start.elapsed().as_millis()
        );
    }

    pub(super) fn total(&self) {
        tracing::info!(
            "spawn_timing: session={} TOTAL elapsed={}ms",
            self.session_id,
            self.start.elapsed().as_millis()
        );
    }

    /// Original start instant — exposed `pub(crate)` so `register_agent`
    /// can clone it onto `AgentProcess.spawn_start`, giving the
    /// `first_user_input` log line the same reference as every other
    /// `spawn_timing:` checkpoint.
    pub(crate) fn start(&self) -> std::time::Instant {
        self.start
    }
}

/// Open a PTY pair using the native PTY system.
pub fn open_pty_pair(rows: u16, cols: u16) -> Result<PtyPair, String> {
    let pty_system = native_pty_system();
    pty_system
        .openpty(PtySize {
            rows,
            cols,
            pixel_width: 0,
            pixel_height: 0,
        })
        .map_err(|e| format!("failed to open PTY: {}", e))
}

/// Session ID mode: either assign a new ID or resume an existing one.
#[derive(Clone)]
pub enum SessionIdMode {
    Assign(String),
    Resume(String),
    None,
}

/// User-facing reason for the issue #2137 give-up. It has to name the cause
/// (the transcript is missing) and the way out (start fresh), because the
/// node's own affordances are the only place the user learns why it stopped
/// relaunching.
const EXHAUSTED_REASON: &str =
    "This agent could not be resumed: its conversation was never saved, so there is nothing to \
     resume. Start a fresh conversation to continue.";

/// Whether the PTY reader thread should attempt to capture a session ID
/// from live PTY output (issue #651).
///
/// Two independent code paths target the same `agent_nodes.cli_session_id`
/// column: prepare's pre-write in `prepare_context` (Assign
/// mode) and the reader thread's `session_capture::try_extract_session_id`
/// match. They are unsynchronised, so a last-writer-wins race leaves the DB
/// holding either the orchestrator's UUID or a regex match — and on
/// auto-resume `claude --resume <wrong-uuid>` → "Conversation not found".
///
/// This predicate is the single source of truth for which path is allowed to
/// write for a given spawn:
///
/// * `Assign(_)` — orchestrator is authoritative; the reader MUST NOT
///   capture (the orchestrator just wrote the UUID that the agent was
///   launched with via `--session-id <uuid>`).
/// * `Resume(_)` — the resume arg is authoritative; the DB column already
///   holds the same ID from a prior spawn. A reader capture would race
///   `claude --resume <id>` with a possibly-different UUID.
/// * `None` — orchestrator did not pre-write (Codex / Agy self-assign
///   internally). Capture is allowed only if the provider's adapter
///   declares `captures_session_id_from_pty() = true`; otherwise any UUID
///   match would be spurious noise (OpenCode captures via `after_fresh_spawn`).
pub(super) fn reader_should_capture_session_id(
    session_id_mode: &SessionIdMode,
    pty_capture: bool,
) -> bool {
    pty_capture && matches!(session_id_mode, SessionIdMode::None)
}

pub fn pump_pty_output(mut reader: Box<dyn std::io::Read + Send>, mut on_chunk: impl FnMut(&[u8])) {
    let mut buf = [0u8; crate::pty::batch::PTY_READ_BUF];
    loop {
        match reader.read(&mut buf) {
            Ok(0) => break,
            Ok(n) => {
                on_chunk(&buf[..n]);
            }
            Err(e) => {
                tracing::error!("PTY read error: {}", e);
                break;
            }
        }
    }
}

/// Everything the PTY reader thread needs, as one named value. The session
/// half ([`SpawnedSession`]) is built once in
/// [`super::streams::start_streams`] so this thread and the registry entry
/// share one flag instance and one spawn clock.
pub(super) struct ReaderStart {
    pub session: super::process::SpawnedSession,
    /// The PTY master-side reader this thread drains exclusively.
    pub reader: Box<dyn std::io::Read + Send>,
    /// Process-creation time (`Instant::now()` right after `spawn_child`
    /// returns). Used by the 3-second early-exit heuristic to detect a
    /// likely-failed `--resume`. **Must NOT be unified with**
    /// `spawn_start`: a slow 14s spawn pipeline followed by an agent
    /// dying 1s after process creation must still trigger `resume-failed`,
    /// and the original "3s after process creation" semantic preserves
    /// that detection.
    pub spawned_at: std::time::Instant,
    /// Whether this incarnation still has to capture its `--session-id`
    /// from the PTY banner (see [`reader_should_capture_session_id`]).
    pub needs_session_capture: bool,
    /// A plain terminal harness (Terminal) gets a bare status flip on exit;
    /// an agent harness does not (see [`post_exit_action`]).
    pub is_plain_terminal: bool,
    pub suspends_on_exit: bool,
    pub remote_session: bool,
    pub extract_session_id: crate::session_capture::SessionIdExtractor,
    /// The registry generation `register_agent` returned, used by the
    /// epilogue's compare-and-remove reap (issue #1531).
    pub generation: u64,
    /// This incarnation was launched with `--resume
    /// <stored id>`. The epilogue's resume guard (issue #2137) only
    /// invalidates a session identity that was actually asked for: a fresh
    /// spawn's pre-assigned UUID is not evidence that the conversation it
    /// names is missing.
    pub resume_attempt: bool,
}

/// Start the PTY reader thread. Returns the `JoinHandle` so the caller
/// can store it on `AgentProcess` and let `kill_session` join with a
/// bounded timeout (issue #300).
///
/// Output dispatch (issue #1385): each OS `read()` still feeds capture /
/// naming / autopilot on this thread, then the bytes go through
/// `pty::batch::with_batcher` (8 ms / 32 KiB) onto a binary Tauri Channel
/// (`OutputSink::send_owned`). Production PTY bytes never share the JSON
/// `agent-output` event — that path is test injection only. The Channel
/// is node-scoped: this reader must not unregister it on exit.
///
/// Two time references are passed in, with distinct semantics — keep
/// them separate:
///
/// * `spawned_at` — process-creation time (`Instant::now()` right after
///   `spawn_child` returns). Used by the 3-second early-exit heuristic
///   to detect a likely-failed `--resume`. **Must NOT be unified with
///   `spawn_start`**: a slow 14s spawn pipeline followed by an agent
///   dying 1s after process creation must still trigger `resume-failed`,
///   and the original "3s after process creation" semantic preserves
///   that detection.
/// * `spawn_start` (on `ReaderStart::session`) — the original
///   `SpawnTimer.start` from the top of `spawn_agent_inner`. Used by the
///   `first_pty_output` checkpoint log so it lines up with every other
///   `spawn_timing:` line (all measured against the same "user clicked
///   Spawn" instant).
/// * `resume_attempt` — this incarnation was launched with `--resume
///   <stored id>`. The epilogue's resume guard (issue #2137) only
///   invalidates a session identity that was actually asked for: a fresh
///   spawn's pre-assigned UUID is not evidence that the conversation it
///   names is missing.
pub(super) fn start_reader(
    app: tauri::AppHandle,
    start: ReaderStart,
) -> std::thread::JoinHandle<()> {
    let ReaderStart {
        session,
        reader,
        spawned_at,
        needs_session_capture,
        is_plain_terminal,
        suspends_on_exit,
        remote_session,
        extract_session_id,
        generation,
        resume_attempt,
    } = start;
    let super::process::SpawnedSession {
        session_id,
        reader_alive,
        deliberate_kill,
        spawn_start,
        mesh_id,
    } = session;
    let process = crate::agent::process::PROCESS_REGISTRY
        .get(&session_id)
        .filter(|process| process.generation == generation);
    let delivery_output = process
        .as_ref()
        .map(|process| std::sync::Arc::clone(&process.delivery_output));
    let cli_session_id_known = process
        .as_ref()
        .map(|process| std::sync::Arc::clone(&process.cli_session_id_known));
    let app_clone = app;
    let reader_alive_clone = reader_alive;
    // Issue #1221: stateful wrapper that stitches PTY chunks so the
    // `session id: <uuid>` regex can match a banner that straddles an
    // 8 KiB read boundary, and so multi-byte UTF-8 sequences split
    // across reads aren't corrupted to U+FFFD before being handed to
    // `circuit::evaluator::on_output`.
    // `captured` is a plain `bool` (not `AtomicBool`) because the
    // reader thread is the only writer — the `AtomicBool` here used to
    // be load-bearing for `start_reader`'s outer scope but it's now
    // folded into the wrapper. Initialise pre-armed when the caller
    // already knows no capture is needed (e.g. providers like Anthropic
    // that we pre-assigned a UUID to).
    let mut chunk_capture =
        crate::session_capture::ChunkCapture::with_extractor(extract_session_id);
    if !needs_session_capture
        || (db::is_initialized() && db::cli_session_id_present(session_id).unwrap_or(false))
    {
        // Force the latch on so post-init feeds skip the regex.
        chunk_capture.mark_captured();
    }

    let sink =
        crate::agent::output::ensure(session_id).producer(std::sync::Arc::clone(&deliberate_kill));
    std::thread::spawn(move || {
        // The SpawnTimer in the spawn pipeline stops at process *creation*
        // (`after_pty_spawn`), so the shell → agent-CLI boot tail is invisible
        // to it. Log the gap from spawn to the first byte of PTY output here —
        // that first byte is the earliest signal the agent process is actually
        // alive and producing a UI. Same `spawn_timing:` prefix so it sits
        // alongside the other checkpoints. Measured against `spawn_start` (not
        // `spawned_at`) so this elapsed time is comparable to every other
        // checkpoint in the log.
        // Issue #1385: coalesce OS reads onto a dedicated batcher thread
        // so a build-storm of tiny PTY chunks becomes one IPC dispatch
        // per 8 ms / 32 KiB. Capture / naming / autopilot still see every
        // OS read on this thread (ChunkCapture already stitches split
        // banners). `with_batcher` drops the producer before joining —
        // joining while still holding `SyncSender` deadlocks the reader
        // on every PTY exit.
        let batch_session_id = session_id;
        crate::pty::batch::with_batcher(
            move |batch| {
                // One transport only: Channel (or the sink's pre-subscribe
                // buffer). Never emit JSON `agent-output` for PTY bytes —
                // that path and the Channel have no ordering, so a
                // subscribe landing mid-stream would let later chunks
                // overtake earlier ones and split ANSI.
                crate::http_server::send_pty_output(batch_session_id, &batch);
                sink.send_owned(batch);
            },
            |batch_tx| {
                let mut first_chunk = true;
                let mut last_mesh_activity_note = None;
                pump_pty_output(reader, |data| {
                    if first_chunk {
                        first_chunk = false;
                        tracing::info!(
                            "spawn_timing: session={} checkpoint=first_pty_output elapsed={}ms (spawn start → first output; agent CLI boot tail)",
                            session_id,
                            spawn_start.elapsed().as_millis()
                        );
                    }
                    // Mark THIS MESH as active so the background warm-pool worker
                    // holds off its idle refills for this mesh's pool while an agent
                    // is actively producing output (issue #613 AC2; issue #634 scopes
                    // the activity per-mesh so a chatty agent on mesh A doesn't
                    // starve mesh B's pool). `mesh_id` is captured from the spawn
                    // context at thread start — the closure outlives the agent's
                    // registry entry, so reading it from `PROCESS_REGISTRY` inside
                    // the closure would race with `kill_session`'s `remove`.
                    let output_at = std::time::Instant::now();
                    if mesh_activity_note_due(last_mesh_activity_note, output_at) {
                        crate::services::pool_worker::note_activity_for_mesh(mesh_id);
                        last_mesh_activity_note = Some(output_at);
                    }

                    if !chunk_capture.is_captured()
                        && cli_session_id_known
                            .as_ref()
                            .is_some_and(|known| known.load(Ordering::Relaxed))
                    {
                        chunk_capture.mark_captured();
                    }
                    let (text, uuid) = chunk_capture.feed(data);
                    // Autopilot state evaluator tail (issue #483) — one in-memory
                    // set lookup for non-piloted nodes.
                    crate::circuit::evaluator::on_output(session_id, &text);
                    // Stale-attention safety net (issue #878) — one map lookup for
                    // unarmed nodes.
                    crate::attention_autoclear::on_output(session_id, data.len());
                    // Boot tracking for a prompt typed after startup.
                    if let Some(output) = &delivery_output {
                        output.on_output(&text);
                    }

                    if let Some(uuid) = uuid {
                        // The structured hook and Codex rollout fallback can
                        // capture the same self-assigned ID first. Do not let a
                        // delayed PTY banner replace an already-verified value.
                        let captured =
                            db::set_cli_session_id_if_missing(session_id, &uuid).unwrap_or(false);
                        if captured {
                            tracing::info!(
                                "session_capture: captured session ID {} for node {}",
                                uuid,
                                session_id
                            );
                        }
                    }

                    let _ = batch_tx.send(data.to_vec());
                });
            },
        );
        // The Channel subscription belongs to the Agent Node's persistent
        // terminal, not this process incarnation. Keep it live so retry,
        // resume, and regenerate output reaches the same xterm instance.
        tracing::debug!(
            "PTY reader loop ended for session {}, reader exiting",
            session_id
        );
        reader_alive_clone.store(false, Ordering::SeqCst);
        crate::agent::provider::notify_process_terminated(session_id);

        // `spawned_at` is process-creation time, NOT `spawn_start`: the
        // early-exit heuristic answers "did the process die almost
        // immediately after it was created?" — a slow 14s pipeline
        // followed by a 1s-later death must still read as an early exit.
        let elapsed = spawned_at.elapsed();
        let action = person_resumes_after_exit(
            post_exit_action(
                is_plain_terminal,
                deliberate_kill.load(Ordering::SeqCst),
                elapsed,
            ),
            suspends_on_exit,
        );
        let action = if remote_session {
            remote_exit_action(
                action,
                resume_attempt,
                db::cli_session_id_present(session_id).unwrap_or(false),
            )
        } else {
            action
        };
        // Issue #2137 — a `--resume <id>` that dies this soon after process
        // creation cannot have been resumed: the stored id names a
        // conversation that was never persisted, so the row would otherwise
        // flip to a spawnable status → auto-spawn → `--resume` the same dead
        // id, every few seconds, forever.
        //
        // `note_unusable_resume` is the only place a strike is counted, so it
        // must run at most once per exit — hence the single call here, with
        // the pure decisions in [`should_count_resume_failure`] and
        // [`classify_post_exit`].
        let verdict = (!remote_session
            && should_count_resume_failure(action, resume_attempt, elapsed))
        .then(|| super::resume_guard::note_unusable_resume(session_id));
        if verdict.is_none() {
            // This exit was not judged unusable, so earlier strikes no longer
            // describe the node — and a deliberate kill means the user is
            // replacing the process outright. The budget resets *here* rather
            // than on the `Spawning → Running` promotion: that fires at
            // EARLY_EXIT_WINDOW (3s), well inside UNUSABLE_RESUME_WINDOW, so a
            // resume that dies at 5s would have its strike wiped before the
            // reader could count it and the loop would never reach the bound.
            super::resume_guard::reset(session_id);
        }
        match classify_post_exit(action, verdict) {
            EpilogueOutcome::LeaveStatusAlone => {
                // kill_session initiated this exit; the kill initiator
                // owns the node's next status (see PostExitAction docs).
                tracing::debug!(
                    "Node {} reader exited after deliberate kill — leaving status to the kill initiator",
                    session_id
                );
            }
            EpilogueOutcome::SurfaceExhaustedResume => {
                // Repeated resumes of a session that does not exist. Stop
                // relaunching: `Lost` is in FORBIDDEN_TERMINAL, so neither
                // the frontend's idle-keyed auto-spawn nor the stale kill at
                // spawn step 2 can pick this node up again.
                tracing::error!(
                    "Node {} could not start: {} consecutive --resume attempts of a session with \
                     no persisted transcript (issue #2137) — surfacing instead of relaunching",
                    session_id,
                    super::resume_guard::MAX_CONSECUTIVE_UNUSABLE_RESUMES
                );
                let sink = session_lifecycle::AppSessionLifecycleSink { app: &app_clone };
                let _ = session_lifecycle::on_resume_exhausted(&sink, session_id, EXHAUSTED_REASON);
            }
            EpilogueOutcome::DropUnusableSessionIdentity => {
                // The stored id resolves to nothing. Drop it so the next spawn
                // resolves to `fresh` instead of re-issuing the same doomed
                // `--resume` — this is what actually ends the loop. The status
                // verdict below is deliberately unchanged: #1306's
                // `resume-failed` toast and `Error` recovery state must not
                // depend on whether the guard also had something to clear.
                //
                // Read the id before clearing it: the clients keep their own
                // copy of this column, so the transition has to tell them
                // which id to drop.
                let cleared = crate::db::get_agent_node_by_id(session_id)
                    .ok()
                    .and_then(|node| node.cli_session_id);
                tracing::warn!(
                    "Node {} exited {:.1?}s after a --resume launch of session {} — it was never \
                     persisted; clearing the session identity so the next spawn starts fresh \
                     (issue #2137)",
                    session_id,
                    elapsed,
                    cleared.as_deref().unwrap_or("<unknown>"),
                );
                if let Err(error) = crate::db::clear_cli_session_id(session_id) {
                    tracing::warn!(
                        "Node {}: clearing unusable session id failed: {}",
                        session_id,
                        error
                    );
                }
                let sink = session_lifecycle::AppSessionLifecycleSink { app: &app_clone };
                apply_status_verdict(&sink, session_id, action, elapsed, cleared.as_deref());
            }
            EpilogueOutcome::MarkIdle
            | EpilogueOutcome::MarkSuspended
            | EpilogueOutcome::MarkErrorResumeFailed => {
                let sink = session_lifecycle::AppSessionLifecycleSink { app: &app_clone };
                apply_status_verdict(&sink, session_id, action, elapsed, None);
            }
        }

        tracing::debug!("PTY reader thread exited for session {}", session_id);
        // Natural exit must reap this incarnation (writer channel, child
        // handle, registry slot). Compare-and-remove so a replacement
        // spawn is not deleted by this EOF (issue #1531). Deliberate
        // kills skip reaping here — `kill_session` owns that teardown.
        crate::agent::process::PROCESS_REGISTRY.reap_incarnation(session_id, generation);
    })
}

// Resume decision surface (issue #949 / PR #1121)
