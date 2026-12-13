//! Passive turn detection for Meta Muse's durable session log (issue #1709).
//!
//! Muse's interactive TUI has no attention-hook *flag* — `muse --help` exposes
//! none — but Muse 1.3.0 **does** ship a claude-compatible plugin hook surface
//! (`Stop`/`Notification`/… in a `.claude-plugin/plugin.json` bundle). It is
//! deliberately not provisioned: installing it writes a global plugin cache and
//! sits at `review_needed` until an explicit `muse plugins approve`, which
//! Buildmesh must not do unattended. See `docs/research/muse-attention-signals.md`
//! §(d) for that probe, including the supported/rejected hook-event vocabulary.
//! (The 1.1.1-era claim that "no hook files exist" was superseded and is recorded
//! there, not here.)
//!
//! What the interactive TUI *does* leave behind is the durable session log at
//! `~/.local/share/muse/sessions/YYYY/MM/DD/<uuid>/session.jsonl` (unless
//! launched with `--no-session-log`, which Buildmesh never passes). That log
//! appends one `runtime.session` record per run boundary:
//!
//! ```json
//! {"payload_type":"runtime.session","payload":{
//!   "kind":"run","run_id":"<uuid>","event":{"kind":"started","prompt":"…"}}}
//! {"payload_type":"runtime.session","payload":{
//!   "kind":"run","run_id":"<uuid>","event":{"kind":"terminal","terminal":"completed","reason":null,"turn_duration_ms":1027}}}
//! ```
//!
//!
//! The same log also records the durable `userInput/*` facts, which arrive as
//! run-scoped events and pair strictly by `prompt_id`:
//!
//! ```json
//! {"payload_type":"runtime.session","payload":{"kind":"run","run_id":"<uuid>",
//!   "event":{"kind":"user_input_prompt_requested","prompt_id":"<uuid>","tool_name":"request_user_input",…}}}
//! {"payload_type":"runtime.session","payload":{"kind":"run","run_id":"<uuid>",
//!   "event":{"kind":"user_input_prompt_settled","prompt_id":"<uuid>","outcome":"answered",…}}}
//! ```
//!
//! `requested` is the agent blocked on a **question**, so it publishes
//! `QuestionRequested` (the node lands in `AwaitingInput`); `settled` publishes
//! `WorkResumed`, which is what actually clears it. Both halves are needed: a
//! watcher that opens the wait but never closes it strands the node in
//! `AwaitingInput` whenever the answer does not clear it by some other path.
//! These are the MSP `userInput/requested` and `userInput/settled`
//! notifications folded to disk.
//!
//! **Launch mode is `SkipPermissions`, but a question is not an approval.**
//! Buildmesh launches with `--disable-approval` (the sandbox flag is issue
//! #1788's separate concern); every observed `approval_disabled` session log
//! carries zero `approval/requested` records, so a tool-approval
//! `PermissionRequested` signal is impossible by construction and is not
//! classified here. `request_user_input` is not a tool approval, so it still
//! fires under `--disable-approval` — observed live in retained 1.3.0 logs —
//! and is the *only* way a Muse node reaches `AwaitingInput`.

use std::collections::{HashMap, HashSet};
use std::fs::File;
use std::io::{BufRead, BufReader, Seek, SeekFrom};
use std::path::{Path, PathBuf};
use std::sync::{mpsc, Arc, Condvar, Mutex};

use notify::{Config, RecommendedWatcher, RecursiveMode, Watcher};
use tauri::AppHandle;

struct ActiveWatcher {
    session_id: String,
    /// Keeps notify's backend and callback alive for this node.
    _watcher: RecommendedWatcher,
    /// Coordinates activation and teardown without polling from the worker.
    signal: Arc<WorkerSignal>,
}

struct WorkerState {
    active: bool,
    activated: bool,
}

struct WorkerSignal {
    state: Mutex<WorkerState>,
    wake: Condvar,
}

struct ActivationGuard {
    node_id: i64,
    armed: bool,
}

impl ActivationGuard {
    fn new(node_id: i64, resume: bool) -> Self {
        Self {
            node_id,
            armed: resume,
        }
    }

    fn disarm(&mut self) {
        self.armed = false;
    }
}

impl Drop for ActivationGuard {
    fn drop(&mut self) {
        if self.armed {
            clear_activation(self.node_id);
        }
    }
}

impl WorkerSignal {
    fn new(activated: bool) -> Self {
        Self {
            state: Mutex::new(WorkerState {
                active: true,
                activated,
            }),
            wake: Condvar::new(),
        }
    }

    fn cancel(&self) {
        if let Ok(mut state) = self.state.lock() {
            state.active = false;
            self.wake.notify_all();
        }
    }

    fn activate(&self) {
        if let Ok(mut state) = self.state.lock() {
            state.activated = true;
            self.wake.notify_all();
        }
    }

    fn wait_until_ready(&self, node_id: i64) -> bool {
        let Ok(mut state) = self.state.lock() else {
            return false;
        };
        while state.active
            && (!state.activated || !crate::agent::process::PROCESS_REGISTRY.is_alive(&node_id))
        {
            state = match self.wake.wait(state) {
                Ok(state) => state,
                Err(_) => return false,
            };
        }
        state.active
    }

    fn is_active(&self) -> bool {
        self.state.lock().map(|state| state.active).unwrap_or(false)
    }
}

static WATCHERS: once_cell::sync::Lazy<Mutex<HashMap<i64, ActiveWatcher>>> =
    once_cell::sync::Lazy::new(|| Mutex::new(HashMap::new()));

/// Nodes whose initial `Spawning` lifecycle write has completed. Kept
/// independently of a watcher: a resumed watcher is armed before launch and
/// must not consume records until the lifecycle sink is available.
static ACTIVATED_NODES: once_cell::sync::Lazy<Mutex<HashSet<i64>>> =
    once_cell::sync::Lazy::new(|| Mutex::new(HashSet::new()));

/// A durable `run/terminal` record — the Muse turn boundary.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct TurnTerminal {
    pub run_id: String,
    /// `completed` | `failed` | `cancelled` (Muse's `TurnTerminal`, open enum).
    pub terminal: String,
    /// The runtime's free-text terminal reason, when present.
    pub reason: Option<String>,
}

/// One yielded-control fact read from the durable session log.
///
/// Three distinct transitions share one log and must not collapse into each
/// other: `Completed` is a finished turn (`Ready`), `AwaitingInput` is a run
/// still going with the agent blocked on an unanswered question
/// (`AwaitingInput`), and `Resumed` is the other half of that contract — the
/// question was answered and the agent is working again (`Running`). Emitting
/// the first without the third strands the node.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum TurnSignal {
    Completed(TurnTerminal),
    AwaitingInput { run_id: String, prompt_id: String },
    Resumed { run_id: String, prompt_id: String },
}

/// Where the node stands with respect to the run in the log.
///
/// "Blocked on a question" is a state, not a sidecar flag: folding the open
/// prompt in here is what lets a reader tell at a glance that the agent is
/// waiting, and it makes "terminal while a question is still open"
/// unrepresentable.
#[derive(Debug, Clone, PartialEq, Eq)]
enum RunState {
    Active,
    /// The agent is blocked on an unanswered `request_user_input` question.
    AwaitingInput {
        prompt_id: String,
    },
    Terminal,
}

/// Stateful session-log classifier which emits each yield once.
///
/// A fact is only meaningful while its run is the current one: if a newer run
/// has already `started`, an older run's terminal or question belongs to a turn
/// the node moved past and must not be published. A run this tracker has never
/// seen is *not* stale — a resumed watcher legitimately starts mid-run.
#[derive(Default)]
pub struct MuseTurnTracker {
    state: Option<RunState>,
    current_run: Option<String>,
    emitted_run: Option<String>,
}

impl MuseTurnTracker {
    /// A record from a run this tracker has already moved past.
    fn is_stale_run(&self, run_id: &str) -> bool {
        self.current_run
            .as_deref()
            .is_some_and(|current| current != run_id)
    }

    fn awaiting(&self) -> Option<&str> {
        match &self.state {
            Some(RunState::AwaitingInput { prompt_id }) => Some(prompt_id),
            _ => None,
        }
    }

    pub fn observe_session_log_line(&mut self, line: &str) -> Option<TurnSignal> {
        let value: serde_json::Value = serde_json::from_str(line).ok()?;
        if value.get("payload_type")?.as_str()? != "runtime.session" {
            return None;
        }
        let payload = value.get("payload")?;
        if payload.get("kind")?.as_str()? != "run" {
            return None;
        }
        let event = payload.get("event")?;
        let run_id = payload.get("run_id")?.as_str()?.to_string();
        match event.get("kind")?.as_str()? {
            "started" => {
                self.state = Some(RunState::Active);
                self.current_run = Some(run_id);
                None
            }
            "terminal" => {
                if self.is_stale_run(&run_id)
                    || self.emitted_run.as_deref() == Some(run_id.as_str())
                {
                    return None;
                }
                self.state = Some(RunState::Terminal);
                self.current_run = Some(run_id.clone());
                self.emitted_run = Some(run_id.clone());
                Some(TurnSignal::Completed(TurnTerminal {
                    run_id,
                    terminal: event
                        .get("terminal")
                        .and_then(serde_json::Value::as_str)
                        .unwrap_or("completed")
                        .to_string(),
                    reason: event
                        .get("reason")
                        .and_then(serde_json::Value::as_str)
                        .map(str::to_string),
                }))
            }
            "user_input_prompt_requested" => {
                let prompt_id = event.get("prompt_id")?.as_str()?.to_string();
                // Same run-scoping the terminal arm applies: a question from a
                // superseded run is not this node's current business.
                if self.is_stale_run(&run_id) || self.awaiting() == Some(prompt_id.as_str()) {
                    return None;
                }
                self.current_run = Some(run_id.clone());
                self.state = Some(RunState::AwaitingInput {
                    prompt_id: prompt_id.clone(),
                });
                Some(TurnSignal::AwaitingInput { run_id, prompt_id })
            }
            "user_input_prompt_settled" => {
                let prompt_id = event.get("prompt_id")?.as_str()?.to_string();
                // Only the question actually outstanding can be answered; a
                // settle for a superseded prompt is not a resumption.
                if self.is_stale_run(&run_id) || self.awaiting() != Some(prompt_id.as_str()) {
                    return None;
                }
                self.state = Some(RunState::Active);
                Some(TurnSignal::Resumed { run_id, prompt_id })
            }
            _ => None,
        }
    }
}

pub(crate) fn report_turn_finished(lines: &[String]) -> bool {
    let mut tracker = MuseTurnTracker::default();
    let mut completed = false;
    for line in lines {
        if let Some(TurnSignal::Completed(turn)) = tracker.observe_session_log_line(line) {
            completed = turn.terminal == "completed";
        }
    }
    // The *final* state decides. A run blocked on an unanswered question has
    // produced no finished turn to report, however many completions precede it
    // — the node is waiting on the user, not finished.
    matches!(tracker.state, Some(RunState::Terminal)) && completed
}

/// Incremental reader for an append-only Muse session log.
///
/// It leaves an unterminated final line in place for a later retry: `notify`
/// can fire while Muse is still writing a record, and consuming that fragment
/// would make a terminal turn disappear permanently.
#[derive(Default)]
struct SessionLogTail {
    offset: u64,
    tracker: MuseTurnTracker,
    pending: Option<TurnSignal>,
}

impl SessionLogTail {
    fn from_offset(offset: u64) -> Self {
        Self {
            offset,
            ..Default::default()
        }
    }

    /// Read whatever the log has appended and return the *one* transition that
    /// is current, if any.
    ///
    /// Deliberately a single signal, not a batch: a late observer can see many
    /// turns at once, but the node has one present state. Publishing a stale
    /// completion just before the current question would flash `Ready` and fire
    /// a rename for work that is not done.
    fn read_turns(&mut self, path: &Path) -> Result<Option<TurnSignal>, String> {
        let file = File::open(path).map_err(|e| format!("open {}: {e}", path.display()))?;
        let file_len = file
            .metadata()
            .map_err(|e| format!("stat {}: {e}", path.display()))?
            .len();
        if file_len < self.offset {
            self.offset = 0;
            self.tracker = MuseTurnTracker::default();
            self.pending = None;
        }

        let mut reader = BufReader::new(file);
        reader
            .seek(SeekFrom::Start(self.offset))
            .map_err(|e| format!("seek {}: {e}", path.display()))?;
        loop {
            let mut line = String::new();
            let bytes = reader
                .read_line(&mut line)
                .map_err(|e| format!("read {}: {e}", path.display()))?;
            if bytes == 0 {
                break;
            }
            if !line.ends_with('\n') {
                // The suffix could carry a run boundary or a question. Keep the
                // candidate pending until we can inspect the complete record.
                return Ok(None);
            }
            self.offset += bytes as u64;
            let Some(signal) = self.tracker.observe_session_log_line(&line) else {
                continue;
            };
            // A question opened and answered inside this same batch was never
            // shown to the user, so neither half of it is news.
            if matches!(signal, TurnSignal::Resumed { .. })
                && matches!(self.pending, Some(TurnSignal::AwaitingInput { .. }))
            {
                self.pending = None;
                continue;
            }
            self.pending = Some(signal);
        }
        // Only a still-current fact may be published: an earlier completion must
        // not mark a node ready while a newer turn is already running, and a
        // question answered later in the batch must not leave the node waiting.
        let stale = match &self.pending {
            Some(TurnSignal::Completed(_)) => {
                !matches!(self.tracker.state, Some(RunState::Terminal))
            }
            Some(TurnSignal::AwaitingInput { prompt_id, .. }) => {
                self.tracker.awaiting() != Some(prompt_id.as_str())
            }
            Some(TurnSignal::Resumed { .. }) => {
                // A resumption only means something if the node was actually
                // waiting; a question reopened since makes it moot.
                matches!(self.tracker.state, Some(RunState::AwaitingInput { .. }))
            }
            None => false,
        };
        if stale {
            self.pending = None;
        }
        Ok(self.pending.take())
    }
}

/// Resolve the host-side path to a session's durable log. Muse's index maps a
/// session UUID to its log path, but a live session has no index row yet, so
/// the lookup also scans the on-disk session tree
/// ([`crate::services::muse_sessions`]).
fn session_log_path(session_id: &str, spawn_path: &str) -> Option<PathBuf> {
    let home = crate::services::muse_sessions::data_root(spawn_path)?;
    session_log_path_in(&home, session_id)
}

/// Resolve a session log against an already-resolved Muse data root. Split out
/// so the lookup is unit-testable without a real WSL home.
fn session_log_path_in(home: &Path, session_id: &str) -> Option<PathBuf> {
    crate::services::muse_sessions::log_path(home, session_id)
}

/// A follow-up is accepted only when this session records its matching run.
/// TUI redraws (including the pasted-content box) are not submission receipts.
#[derive(Debug)]
pub(crate) struct PromptReceipt {
    path: PathBuf,
    offset: u64,
    prompt: String,
}

impl PromptReceipt {
    pub(crate) fn capture(
        node: &crate::models::AgentNode,
        prompt: &str,
    ) -> Result<Option<Self>, String> {
        let Some(session) = node.cli_session_id.as_deref().filter(|id| !id.is_empty()) else {
            // First-turn delivery precedes session discovery; the initial-turn
            // watcher owns that path. This receipt fences established sessions.
            return Ok(None);
        };
        let directory = crate::env::node_working_path(node).spawn_path;
        let path = session_log_path(session, &directory)
            .ok_or("Muse session log is unavailable; follow-up was not staged")?;
        Self::from_log(path, prompt).map(Some)
    }

    pub(crate) fn from_log(path: PathBuf, prompt: &str) -> Result<Self, String> {
        let offset = std::fs::metadata(&path)
            .map_err(|error| error.to_string())?
            .len();
        Ok(Self {
            path,
            offset,
            prompt: prompt.replace("\r\n", "\n"),
        })
    }

    pub(crate) fn accepted(&self) -> bool {
        let Ok(mut file) = File::open(&self.path) else {
            return false;
        };
        if file.seek(SeekFrom::Start(self.offset)).is_err() {
            return false;
        }
        let mut reader = BufReader::new(file);
        let mut line = String::new();
        loop {
            line.clear();
            if !matches!(reader.read_line(&mut line), Ok(n) if n > 0) || !line.ends_with('\n') {
                return false;
            }
            let Ok(record) = serde_json::from_str::<serde_json::Value>(&line) else {
                continue;
            };
            if record["payload_type"] == "runtime.session"
                && record["payload"]["kind"] == "run"
                && record["payload"]["event"]["kind"] == "started"
                && record["payload"]["event"]["prompt"]
                    .as_str()
                    .is_some_and(|prompt| prompt.replace("\r\n", "\n") == self.prompt)
            {
                return true;
            }
        }
    }
}

/// Start observing a fresh Muse session from the beginning of its log. Its
/// first turn may already have completed before capture; replaying the log
/// surfaces that terminal instead of losing it.
pub fn start_for_session(
    node_id: i64,
    session_id: &str,
    spawn_path: &str,
    app: &AppHandle,
) -> Result<(), String> {
    if WATCHERS
        .lock()
        .map_err(|_| "Muse watcher registry lock poisoned".to_string())?
        .get(&node_id)
        .is_some_and(|watcher| watcher.session_id == session_id)
    {
        return Ok(());
    }
    let log_path = session_log_path(session_id, spawn_path)
        .ok_or_else(|| format!("no Muse session log for {session_id}"))?;
    start(node_id, session_id, log_path, app, None)
}

/// Start observing a resumed session from its exact pre-spawn EOF. The offset
/// is captured before the child starts, so a prior completed turn is never
/// replayed as the resumed node's own signal, and a fast first resumed turn is
/// still caught.
pub fn start_for_resumed_session(
    node_id: i64,
    session_id: &str,
    spawn_path: &str,
    app: &AppHandle,
) -> Result<(), String> {
    let log_path = session_log_path(session_id, spawn_path)
        .ok_or_else(|| format!("no Muse session log for {session_id}"))?;
    let offset = std::fs::metadata(&log_path)
        .map_err(|e| format!("stat {}: {e}", log_path.display()))?
        .len();
    start(node_id, session_id, log_path, app, Some(offset))
}

/// Async boundary for resume setup. The exact pre-spawn snapshot and watcher
/// registration stay synchronous on the blocking pool before the child launches.
pub async fn start_for_resumed_session_async(
    node_id: i64,
    session_id: &str,
    spawn_path: &str,
    app: AppHandle,
) -> Result<(), String> {
    let session_id = session_id.to_string();
    let spawn_path = spawn_path.to_string();
    crate::blocking::run_blocking("muse watcher resume", move || {
        start_for_resumed_session(node_id, &session_id, &spawn_path, &app)
    })
    .await
}

fn start(
    node_id: i64,
    session_id: &str,
    log_path: PathBuf,
    app: &AppHandle,
    initial_offset: Option<u64>,
) -> Result<(), String> {
    // Fresh discovery runs after spawn activation. A transient file/watch
    // failure must not erase that milestone and strand the next retry.
    let mut activation_guard = ActivationGuard::new(node_id, initial_offset.is_some());
    if !log_path.is_file() {
        return Err(format!(
            "Muse session log does not exist: {}",
            log_path.display()
        ));
    }
    // Fresh-session capture happens after the PTY reader has registered. Do
    // not attach a replaying watcher to a process that already exited while
    // the capture poll was in flight. Resume watchers intentionally start
    // before registration and are handled by the worker's wait below.
    if initial_offset.is_none() && !crate::agent::process::PROCESS_REGISTRY.is_alive(&node_id) {
        return Err(format!("Muse node {node_id} is no longer running"));
    }

    let (tx, rx) = mpsc::sync_channel(1);
    let path_for_callback = log_path.clone();
    let config: Config = crate::services::fs_watch::change_watcher_config();
    let mut watcher = RecommendedWatcher::new(
        move |result| match result {
            Ok(_) => {
                let _ = tx.try_send(());
            }
            Err(error) => tracing::warn!(
                "muse watcher: notify error for {}: {error}",
                path_for_callback.display()
            ),
        },
        config,
    )
    .map_err(|e| format!("create Muse watcher: {e}"))?;
    watcher
        .watch(&log_path, RecursiveMode::NonRecursive)
        .map_err(|e| format!("watch {}: {e}", log_path.display()))?;

    let Some(signal) = register_watcher(node_id, session_id, watcher, initial_offset.is_some())?
    else {
        activation_guard.disarm();
        return Ok(());
    };

    // Close the registration/reader-exit race: if the process died between the
    // first liveness check and map insertion, cancel this exact watcher before
    // its worker can replay the terminal log.
    if initial_offset.is_none() && !crate::agent::process::PROCESS_REGISTRY.is_alive(&node_id) {
        stop_if_current(node_id, &signal, false);
        return Err(format!("Muse node {node_id} is no longer running"));
    }

    let app = app.clone();
    let path_for_worker = log_path.clone();
    let session_id = session_id.to_string();
    let worker_signal = signal.clone();
    if let Err(error) = std::thread::Builder::new()
        .name(format!("muse-watcher-{node_id}"))
        .spawn(move || {
            // A resumed watcher is installed immediately before child spawn, so
            // wait until the process is registered before consuming its
            // post-baseline records.
            if !worker_signal.wait_until_ready(node_id) {
                return;
            }

            let mut tail = initial_offset
                .map(SessionLogTail::from_offset)
                .unwrap_or_default();
            emit_signal(
                node_id,
                &session_id,
                &path_for_worker,
                &app,
                &worker_signal,
                tail.read_turns(&path_for_worker),
            );

            while rx.recv().is_ok() {
                while rx.try_recv().is_ok() {}
                if !worker_signal.is_active() {
                    return;
                }
                emit_signal(
                    node_id,
                    &session_id,
                    &path_for_worker,
                    &app,
                    &worker_signal,
                    tail.read_turns(&path_for_worker),
                );
            }
        })
    {
        stop_if_current(node_id, &signal, initial_offset.is_none());
        return Err(format!("start Muse watcher worker: {error}"));
    }
    activation_guard.disarm();
    Ok(())
}

/// Lock order matches activate/stop: activation before insertion is remembered,
/// and activation after insertion wakes this exact worker.
fn register_watcher(
    node_id: i64,
    session_id: &str,
    watcher: RecommendedWatcher,
    resume: bool,
) -> Result<Option<Arc<WorkerSignal>>, String> {
    let activated_nodes = ACTIVATED_NODES
        .lock()
        .map_err(|_| "Muse activation registry lock poisoned".to_string())?;
    let mut watchers = WATCHERS
        .lock()
        .map_err(|_| "Muse watcher registry lock poisoned".to_string())?;
    if !resume {
        if let Some(existing) = watchers.get(&node_id) {
            return if existing.session_id == session_id {
                Ok(None)
            } else {
                Err(format!(
                    "Muse node {node_id} already observes a different session"
                ))
            };
        }
    }
    let signal = Arc::new(WorkerSignal::new(activated_nodes.contains(&node_id)));
    if let Some(previous) = watchers.insert(
        node_id,
        ActiveWatcher {
            session_id: session_id.to_string(),
            _watcher: watcher,
            signal: signal.clone(),
        },
    ) {
        previous.signal.cancel();
    }
    Ok(Some(signal))
}

/// Stop a node's watcher. Dropping the watcher closes its sender, so the worker
/// exits after completing any already-received event.
pub fn stop(node_id: i64) {
    if let Ok(mut activated_nodes) = ACTIVATED_NODES.lock() {
        activated_nodes.remove(&node_id);
        if let Ok(mut watchers) = WATCHERS.lock() {
            if let Some(watcher) = watchers.remove(&node_id) {
                watcher.signal.cancel();
            }
        }
    }
}

fn clear_activation(node_id: i64) {
    if let Ok(mut activated_nodes) = ACTIVATED_NODES.lock() {
        activated_nodes.remove(&node_id);
    }
}

/// Permit a pre-spawn resume watcher to drain log records. This must follow the
/// orchestrator's `on_spawn_started` write so a detected terminal turn cannot
/// be overwritten by the initial `Spawning` status.
pub fn activate(node_id: i64) {
    if let Ok(mut activated_nodes) = ACTIVATED_NODES.lock() {
        activated_nodes.insert(node_id);
        if let Ok(watchers) = WATCHERS.lock() {
            if let Some(watcher) = watchers.get(&node_id) {
                watcher.signal.activate();
            }
        }
    }
}

fn stop_if_current(node_id: i64, signal: &Arc<WorkerSignal>, preserve_activation: bool) {
    if let Ok(mut activated_nodes) = ACTIVATED_NODES.lock() {
        if let Ok(mut watchers) = WATCHERS.lock() {
            let is_current = watchers
                .get(&node_id)
                .is_some_and(|watcher| Arc::ptr_eq(&watcher.signal, signal));
            if is_current {
                if !preserve_activation {
                    activated_nodes.remove(&node_id);
                }
                if let Some(watcher) = watchers.remove(&node_id) {
                    watcher.signal.cancel();
                }
            }
        }
    }
}

fn emit_signal(
    node_id: i64,
    session_id: &str,
    log_path: &Path,
    app: &AppHandle,
    signal: &WorkerSignal,
    turn: Result<Option<TurnSignal>, String>,
) {
    let turn = match turn {
        Ok(turn) => turn,
        Err(error) => {
            tracing::warn!("muse watcher: {error}");
            return;
        }
    };
    let Some(turn) = turn else { return };
    if !signal.is_active() || !crate::agent::process::PROCESS_REGISTRY.is_alive(&node_id) {
        return;
    }
    let base = crate::agent::session_lifecycle::HookSignalDetail {
        provider: Some("muse".to_string()),
        provider_session_id: Some(session_id.to_string()),
        transcript_path: Some(log_path.to_string_lossy().to_string()),
        signal_health: crate::agent::session_lifecycle::SignalHealth::Ok,
        ..Default::default()
    };
    match turn {
        TurnSignal::Completed(turn) => {
            let detail = crate::agent::session_lifecycle::HookSignalDetail {
                provider_event: Some(format!("session-log:{}", turn.terminal)),
                completion_reason: Some(turn.terminal),
                message: turn.reason,
                ..base
            };
            crate::node_turn::publish_ready(node_id, app, detail);
        }
        TurnSignal::AwaitingInput { prompt_id, .. } => {
            // `QuestionRequested`, not `InputRequired`: the log says exactly
            // what this is. It also *disarms* the output-based autoclear safety
            // net — background output and terminal redraws cannot answer a
            // question, so they must not clear the attention behind the user's
            // back.
            let detail = crate::agent::session_lifecycle::HookSignalDetail {
                kind: Some(crate::agent::session_lifecycle::LifecycleKind::QuestionRequested),
                provider_event: Some("session-log:user_input_prompt_requested".to_string()),
                message: Some(format!("Muse is waiting on question {prompt_id}")),
                ..base
            };
            // No semantic turn: `request_user_input` is a question, not a
            // tool-approval request, so it must land on the question lifecycle
            // rather than `PermissionRequested`.
            crate::node_turn::publish_with_signal(node_id, app, None, detail);
        }
        TurnSignal::Resumed { prompt_id, .. } => {
            // The other half of the contract. Without this, a node put into
            // `AwaitingInput` stays there whenever the answer does not come
            // through a path that clears attention on its own (the PTY submit
            // event, the autoclear net), stranding it forever. `WorkResumed`
            // writes `Running` and clears the flag, and deliberately skips both
            // the attention-mark and the AI rename.
            let detail = crate::agent::session_lifecycle::HookSignalDetail {
                kind: Some(crate::agent::session_lifecycle::LifecycleKind::WorkResumed),
                provider_event: Some("session-log:user_input_prompt_settled".to_string()),
                message: Some(format!("Muse resumed after question {prompt_id}")),
                ..base
            };
            crate::node_turn::publish_with_signal(node_id, app, None, detail);
        }
    }
}

#[cfg(test)]
#[path = "muse_watcher_tests.rs"]
mod tests;
