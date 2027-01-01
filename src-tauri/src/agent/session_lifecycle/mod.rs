//! Single owner of agent-node state transitions (issue #132).
//!
//! ## Why this module exists
//!
//! Before this refactor, every state transition on an agent node —
//! `Spawning → Running → AwaitingInput → Idle/Error/Suspended/...` — was
//! driven from whichever code path happened to trigger it. The DB write
//! (`db::update_agent_node_status*`) and the matching Tauri events
//! (`attention-needed`, `attention-cleared`, `resume-failed`) were emitted
//! from a sprawl of files (`agent/spawn.rs`, `commands/agent.rs`,
//! `commands/attention.rs`, `coordinator/drive.rs`, `circuit/delivery.rs`,
//! `http/ws.rs`, `attention_autoclear.rs`). New developers — and AI
//! agents — couldn't answer "what does it mean for a session to enter
//! state X?" without grepping 4-5 files, and the startup sweep that
//! patches `Running → Suspended` after a crash lived in `lib.rs::setup`
//! with no relationship to the rest of the state-machine code.
//!
//! ## Design
//!
//! `SessionLifecycle` is the **single writer** for `agent_nodes.status`
//! and the **single emitter** of the three lifecycle Tauri events. Every
//! other module fires *into* the lifecycle (`on_attention(node_id)`,
//! `on_pty_eof(node_id)`, …) and the lifecycle decides which DB write
//! and which events — if any — are needed. Mirrors the `AttentionSink`
//! trait pattern in `commands/attention.rs` for testability without a
//! real `AppHandle`.
//!
//! ```text
//!  caller fires ───────►  SessionLifecycle  ───────►  DB + Tauri events
//!                          (this module)
//! ```
//!
//! ### Open design questions — answered by the issue's acceptance criteria
//!
//! 1. **Source-of-truth scope (own vs coordinate).** OWN — acceptance
//!    criterion: *"One module is the single writer for `agent_nodes.status`.
//!    All direct `db::update_agent_node_status` calls outside it are
//!    deleted."*
//! 2. **Event direction (consequence vs trigger).** CONSEQUENCE —
//!    acceptance criterion: *"Tauri events `attention-needed`,
//!    `resume-failed`, `attention-cleared` are emitted from exactly one
//!    place."* Callers fire events into the lifecycle; the lifecycle
//!    emits the Tauri events as a *consequence* of the transition.
//! 3. **Crash recovery placement.** INSIDE — acceptance criterion:
//!    *"Crash recovery path … lives inside `SessionLifecycle`."* Lives
//!    here as `recover_from_crash()`.
//!
//! ### Invariants
//!
//! - **DB status is the single source of truth for `awaiting_input`.**
//!   `is_attention_pending` derives from `node.status`, no in-memory
//!   mirror (the previous `ATTENTION_PENDING` set was removed for this
//!   reason — see `commands/attention.rs` tests).
//! - **`ProcessRegistry` membership.** The PTY handle registry is owned
//!   by the PTY lifecycle code (`agent/process.rs`, the reader thread's
//!   `PostExitAction`, `kill_session`) — *not* by this module. The
//!   invariant ("a `Running` node has a registered process, an `Idle`
//!   node doesn't") is enforced by making sure the same trigger that
//!   flips the status also drives the corresponding registry action.
//!   Concretely: `on_pty_eof` and `on_kill` are the *callers* that
//!   invoke the reader's post-exit epilogue / `kill_session`, and they
//!   check the registry before writing the terminal state.
//! - **`Spawning → Running` race.** The conditional `if` write
//!   (`update_agent_node_status_if_inner`) keeps the delayed promotion
//!   from resurrecting a reader-written `Error` — symmetric to the
//!   orchestrator's `unless_in(Error, Archived)` guard (issue #654).
//!
//! ### API shape
//!
//! ```ignore
//! pub trait SessionLifecycleSink {
//!     fn write_status(&self, node_id: i64, new: SessionStatus) -> Result<(), String>;
//!     fn write_status_if(&self, node_id: i64, new: SessionStatus, expected: SessionStatus)
//!         -> Result<bool, String>;
//!     fn write_status_unless_in(
//!         &self,
//!         node_id: i64,
//!         new: SessionStatus,
//!         forbidden: &[SessionStatus],
//!     ) -> Result<bool, String>;
//!     fn emit_attention_needed(&self, node_id: i64);
//!     fn emit_attention_cleared(&self, node_id: i64);
//!     fn emit_resume_failed(&self, node_id: i64, reason: &str);
//! }
//! ```
//!
//! Every transition entry point is `pub fn on_*(sink: &dyn
//! SessionLifecycleSink, …)` — easy to test with a fake sink.

use crate::db;
use crate::diagnostics::ipc::IpcEmitter;
use crate::models::SessionStatus;
use serde::Serialize;
use tauri::AppHandle;
use ts_rs::TS;

/// Terminal statuses a recovery/error/input write must never resurrect
/// (issue #654). Includes `Lost`, which is terminal for hook delivery even
/// though it was added after the original error/archive fence.
pub(crate) const FORBIDDEN_TERMINAL: &[SessionStatus] = &[
    SessionStatus::Error,
    SessionStatus::Archived,
    SessionStatus::Lost,
];

/// Hook callbacks describe a live process and must not revive a stopped node.
const FORBIDDEN_HOOK_TRANSITION: &[SessionStatus] = &[
    SessionStatus::Idle,
    SessionStatus::Error,
    SessionStatus::Archived,
    SessionStatus::Suspended,
    SessionStatus::Pending,
    SessionStatus::Completed,
    SessionStatus::Lost,
];

// Wire types — Tauri event payloads (issue #161)
//
// These structs are the source of truth for the three lifecycle event
// payloads; ts-rs generates matching `*.ts` files into
// `src/types/generated/` at `cargo test` time. The frontend imports the
// generated types from `src/stores/agentNodeStore.ts` and `src/App.tsx`
// — see the CLAUDE.md "Shared Rust↔TS types" rule. The lifecycle module
// owns these because it owns the *emit*; the Tauri commands in
// `commands/attention.rs` and `commands/agent.rs` route through the
// lifecycle, so the struct definitions stay here too.
//
// Naming follows the issue #490 wire convention: `session_id` (not
// `node_id`) for attention events because the existing agent hooks
// already use that key (CONTEXT.md ambiguity #1).

/// Payload of the `attention-needed` Tauri event. Emitted by
/// [`AppSessionLifecycleSink::emit_attention_needed`] when a Node Turn
/// lands; the frontend flips the node status to `awaiting_input`.
///
/// Generated to `src/types/generated/AttentionNeededPayload.ts`.
#[derive(Debug, Clone, Serialize, TS)]
#[ts(export, export_to = "AttentionNeededPayload.ts")]
pub struct AttentionNeededPayload {
    #[ts(as = "i32")]
    pub session_id: i64,
    pub semantic_turn: Option<SemanticTurnPayload>,
}

#[derive(Debug, Clone, PartialEq, Eq, serde::Serialize, serde::Deserialize, TS)]
#[ts(export, export_to = "SemanticTurnPayload.ts")]
pub struct SemanticTurnPayload {
    #[ts(as = "i32")]
    pub node_id: i64,
    pub kind: SemanticTurnKind,
    pub description: String,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, serde::Serialize, serde::Deserialize, TS)]
#[serde(rename_all = "snake_case")]
#[ts(export, rename_all = "snake_case", export_to = "SemanticTurnKind.ts")]
pub enum SemanticTurnKind {
    PermissionRequest,
    CommandConfirmation,
    TurnFinished,
}

/// Payload of the `attention-cleared` Tauri event. Emitted by
/// [`AppSessionLifecycleSink::emit_attention_cleared`] when a Node Turn
/// resolves (the user typed, the autoclear safety net observed a
/// resumed burst, the coordinator drove a prompt, …).
///
/// Generated to `src/types/generated/AttentionClearedPayload.ts`.
#[derive(Debug, Clone, Serialize, TS)]
#[ts(export, export_to = "AttentionClearedPayload.ts")]
pub struct AttentionClearedPayload {
    #[ts(as = "i32")]
    pub session_id: i64,
}

// Normalized lifecycle contract (issue #1364)
//
// The provider-neutral lifecycle signal: a typed kind plus a full envelope
// preserving the provider's event name, session/turn id, completion reason,
// transcript path, timestamp, and signal health. Emitted as `agent-lifecycle`
// to BOTH the desktop Tauri bus and the mobile `/ws/events` broadcast — the
// `AppSessionLifecycleSink::emit_lifecycle_changed` method is the single
// choke point for the fan-out, so the two transports can't drift.

/// Normalized, provider-neutral meaning of a lifecycle signal (issue #1364).
///
/// Every harness-specific hook payload (Claude `Stop`/`Notification`, Codex
/// `Stop`/`PermissionRequest`, AGY `Stop`+`fullyIdle`, Grok `Notification`
/// +`notificationType`, …) maps onto exactly one of these kinds. An unknown
/// or unparseable payload maps to `SignalUnavailable` / `InputRequired` with
/// a degraded health — never silently presented as a high-confidence
/// permission request.
///
/// Generated to `src/types/generated/LifecycleKind.ts`.
#[derive(Debug, Clone, Copy, PartialEq, Eq, serde::Serialize, serde::Deserialize, TS)]
#[serde(rename_all = "snake_case")]
#[ts(export, rename_all = "snake_case", export_to = "LifecycleKind.ts")]
pub enum LifecycleKind {
    /// The harness accepted a prompt or resolved a blocking input request.
    WorkResumed,
    /// An ordinary turn finished and the agent is at its prompt, ready for
    /// another prompt. The node lands in `Ready` — NOT the Autopilot-only
    /// `Completed` (issue #1364).
    TurnCompleted,
    /// Autopilot's wrap-up verified a clean worktree and opened a PR — the
    /// `Completed` terminal state (issue #485). Distinct from
    /// `TurnCompleted` so consumers never have to inspect `status` to tell
    /// "agent ready for another prompt" from "terminal PR-opened".
    /// The agent yielded and the user is needed, but the hook did not
    /// distinguish a permission from a question. Node lands in
    /// `AwaitingInput`.
    InputRequired,
    /// The agent is blocked on a tool-approval decision.
    PermissionRequested,
    /// The agent is asking the user a question (not a tool approval).
    QuestionRequested,
    /// A turn ended but background work is still running (false yield,
    /// issue #878) — the node stays `Running`.
    BackgroundRunning,
    /// A node was marked idle without a clean process exit (kill, resume
    /// skip).
    ProcessIdle,
    /// The process survived the post-spawn early-exit window. This is not a
    /// harness observation. The stored snapshot is the envelope clients
    /// adopt; its copied signal health must not be written back onto the
    /// node's delivery column.
    ProcessRunning,
    /// The agent's PTY exited cleanly (EOF) — the process is gone.
    SessionExited,
    /// A spawn / autopilot run failed.
    Error,
    /// The hook could not be installed, trusted, reached, or parsed — the
    /// harness state is unknown. Never "no attention needed".
    SignalUnavailable,
    /// Issue #1793 — the reaper observed a circuit-piloted node stuck in
    /// `Running` with no session identity and no readable report past the
    /// observation window, and transitioned it to the terminal `Lost` status.
    Lost,
    Archived,
}

/// Hook delivery health for a node (issue #1364 §3). A layered field on the
/// node, not a status: `Unverified` after installation, `Ok` after an accepted
/// observation, `Degraded` for an unparseable/unknown payload, and `Unavailable`
/// when provisioning failed or no supported observer exists.
///
/// Generated to `src/types/generated/SignalHealth.ts`.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, serde::Serialize, serde::Deserialize, TS)]
#[serde(rename_all = "snake_case")]
#[ts(export, rename_all = "snake_case", export_to = "SignalHealth.ts")]
pub enum SignalHealth {
    #[default]
    Ok,
    Degraded,
    Unavailable,
    /// Configuration exists, but this process has not delivered an observation.
    Unverified,
}

impl SignalHealth {
    /// Parse a DB string (`ok` / `degraded` / `unavailable`). Unknown or
    /// empty → `None` so a stale value never surfaces as a wrong health.
    pub fn from_db_str(s: &str) -> Option<Self> {
        match s {
            "ok" => Some(SignalHealth::Ok),
            "degraded" => Some(SignalHealth::Degraded),
            "unavailable" => Some(SignalHealth::Unavailable),
            "unverified" => Some(SignalHealth::Unverified),
            _ => None,
        }
    }

    /// DB-string form (matches [`SignalHealth::from_db_str`]).
    pub fn to_db_str(&self) -> &'static str {
        match self {
            SignalHealth::Ok => "ok",
            SignalHealth::Degraded => "degraded",
            SignalHealth::Unavailable => "unavailable",
            SignalHealth::Unverified => "unverified",
        }
    }
}

/// The answer request a harness is blocked on (issue #1966).
///
/// Only carried when the hook payload described a **structured** request — the
/// harness handed Buildmesh an enumerable choice list. An open question with no
/// enumerated answers carries no `choices`, and neither does a request whose
/// shape could not be parsed: an empty list means "no trustworthy choices",
/// which clients must render as an open-to-answer action rather than guessing
/// yes/no semantics.
///
/// Generated to `src/types/generated/InputRequest.ts`.
#[derive(Debug, Clone, Default, PartialEq, Eq, serde::Serialize, serde::Deserialize, TS)]
#[ts(export, export_to = "InputRequest.ts")]
pub struct InputRequest {
    /// The answers the harness offered, in harness order. Empty when the
    /// request was open-ended or its shape was not trustworthy.
    pub choices: Vec<String>,
}

impl InputRequest {
    /// The request to carry for a parsed choice list, or `None` when no
    /// choice survived validation — an unparseable shape is indistinguishable
    /// from an open question, and neither earns permission-style chips.
    pub fn from_choices<I, S>(choices: I) -> Option<Self>
    where
        I: IntoIterator<Item = S>,
        S: AsRef<str>,
    {
        let mut seen: Vec<String> = Vec::new();
        for choice in choices {
            let choice = choice
                .as_ref()
                .split_whitespace()
                .collect::<Vec<_>>()
                .join(" ");
            // Harnesses may repeat an answer across the questions of one
            // request; rendering it twice would offer the same answer twice.
            if !choice.is_empty() && !seen.contains(&choice) {
                seen.push(choice);
            }
        }
        (!seen.is_empty()).then_some(Self { choices: seen })
    }
}

/// Provider-side details preserved from the hook payload (issue #1364 §1).
/// Carried by the lifecycle event so the UI can distinguish "the harness has
/// not produced an event yet" from "the hook was not installed, trusted,
/// executable, or reachable" — and so a clean turn completion is never
/// presented as a permission request.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct HookSignalDetail {
    /// Buildmesh harness/provider id of the node (e.g. `"anthropic"`),
    /// resolved by the emitting caller (issue #1364 §1). Sparse lifecycle
    /// transitions leave `None` — clients resolve the provider from the
    /// node row they already hold.
    pub provider: Option<String>,
    /// Provider event name (`hook_event_name` / `notification_type`).
    pub provider_event: Option<String>,
    /// Provider session/turn id (`session_id` / `conversationId`), UUID-
    /// validated at the route boundary.
    pub provider_session_id: Option<String>,
    /// Completion/termination reason (`termination_reason` / `reason`).
    pub completion_reason: Option<String>,
    /// Transcript path the harness reported (host form).
    pub transcript_path: Option<String>,
    /// Signal health — `Degraded` for an unparseable/unknown payload.
    pub signal_health: SignalHealth,
    /// Semantic turn payload when the signal carries one.
    pub semantic_turn: Option<SemanticTurnPayload>,
    /// The structured answer request when the harness supplied one
    /// (issue #1966). `None` for permission decisions and for open questions
    /// with no enumerable answers.
    pub request: Option<InputRequest>,
    /// Human-facing message.
    pub message: Option<String>,
    /// Optional normalized-kind override. The attention route sets this when
    /// it can distinguish a question from a generic input-required yield
    /// (e.g. a question-shaped notification message); the lifecycle falls
    /// back to deriving the kind from the semantic turn.
    pub kind: Option<LifecycleKind>,
    /// Raw Grok `notificationType` (issue #1366) — `permission_prompt`,
    /// `idle_prompt`, `task_complete`, etc. Carried alongside
    /// `provider_event` so the UI can render the harness's own
    /// classification when the shared lifecycle has collapsed
    /// structurally distinct notifications to one normalized kind.
    pub notification_type: Option<String>,
}

/// Payload of the `agent-lifecycle` Tauri/WebSocket event (issue #1364).
/// Every meaningful lifecycle transition emits one of these — clean EOF,
/// error, completion, background-running, input-required — carrying the
/// normalized kind and the full provider envelope. Both transports share
/// this one wire shape: the desktop `AppHandle.emit("agent-lifecycle", …)`
/// bus and the mobile `EventMsg::LifecycleChanged` broadcast (the
/// `/ws/events` handler serializes the whole enum, so the shapes match).
///
/// Generated to `src/types/generated/LifecycleChangedPayload.ts`.
#[derive(Debug, Clone, serde::Serialize, serde::Deserialize, TS)]
#[ts(export, export_to = "LifecycleChangedPayload.ts")]
pub struct LifecycleChangedPayload {
    /// Buildmesh node id (issue #490 wire convention: `session_id`).
    #[ts(as = "i32")]
    pub session_id: i64,
    /// Buildmesh harness/provider id, when the emitting caller knows it.
    pub provider: Option<String>,
    /// Normalized lifecycle kind.
    pub kind: LifecycleKind,
    /// The resulting node status.
    pub status: SessionStatus,
    /// Human-facing message (semantic description or a fallback).
    pub message: Option<String>,
    /// Provider event name (`hook_event_name` / `notification_type`).
    pub provider_event: Option<String>,
    /// Provider session/turn id (`session_id` / `conversationId`).
    pub provider_session_id: Option<String>,
    /// Completion/termination reason.
    pub completion_reason: Option<String>,
    /// Transcript path the harness reported.
    pub transcript_path: Option<String>,
    /// RFC3339 timestamp of the transition (same format as
    /// `status_changed_at`).
    pub timestamp: String,
    /// Hook delivery health for this signal.
    pub signal_health: SignalHealth,
    /// Semantic turn when the signal carries one.
    pub semantic_turn: Option<SemanticTurnPayload>,
    /// The structured answer request the harness is blocked on (issue #1966).
    /// Absent unless the hook payload supplied a trustworthy choice list, so
    /// a client can never mistake "no schema" for "no choices offered".
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub request: Option<InputRequest>,
    /// The session identity this transition invalidated, when it also cleared
    /// one (issue #2137). A `--resume` against an id with no persisted
    /// transcript erases `agent_nodes.cli_session_id`, and clients keep their
    /// own copy of that column — without this field a stale store would ask to
    /// resume the very id the backend just discarded. Present means "drop
    /// this id from your copy"; absent means the identity is unchanged.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub cleared_session_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub new_conversation_failed: Option<bool>,
}

impl LifecycleChangedPayload {
    pub fn new(
        session_id: i64,
        kind: LifecycleKind,
        status: SessionStatus,
        detail: &HookSignalDetail,
        fallback_message: &str,
    ) -> Self {
        Self {
            session_id,
            provider: detail.provider.clone(),
            kind,
            status,
            message: detail
                .message
                .clone()
                .or_else(|| Some(fallback_message.to_string())),
            provider_event: detail.provider_event.clone(),
            provider_session_id: detail.provider_session_id.clone(),
            completion_reason: detail.completion_reason.clone(),
            transcript_path: detail.transcript_path.clone(),
            timestamp: chrono::Utc::now().to_rfc3339(),
            signal_health: detail.signal_health,
            semantic_turn: detail.semantic_turn.clone(),
            request: detail.request.clone(),
            cleared_session_id: None,
            new_conversation_failed: None,
        }
    }
}

/// Payload of the `resume-failed` Tauri event. Emitted by
/// [`AppSessionLifecycleSink::emit_resume_failed`] when a `--resume`
/// attempt fails (PTY reader early-exit heuristic, `auto_resume_agent_nodes`
/// `spawn_agent_inner` failure). The frontend renders it as a toast.
///
/// Generated to `src/types/generated/ResumeFailedPayload.ts`.
#[derive(Debug, Clone, Serialize, TS)]
#[ts(export, export_to = "ResumeFailedPayload.ts")]
pub struct ResumeFailedPayload {
    #[ts(as = "i32")]
    pub node_id: i64,
    pub error: String,
}

// Trait

/// Side-effect surface for lifecycle transitions. Mirrors `AttentionSink` in
/// `commands/attention.rs` so the logic is testable without `AppHandle` or the
/// process-global DB.
pub trait SessionLifecycleSink {
    /// Unconditional status write. Returns `Err` on DB failure (callers may
    /// log and continue — most transition sites already use `let _ = …`).
    fn write_status(&self, node_id: i64, new: SessionStatus) -> Result<(), String>;

    /// Conditional write — only flips `expected → new`. Used by the
    /// `Spawning → Running` promotion so the reader's early-exit `Error`
    /// write wins if it already fired (issue #654).
    fn write_status_if(
        &self,
        node_id: i64,
        new: SessionStatus,
        expected: SessionStatus,
    ) -> Result<bool, String>;

    /// Inverse of `write_status_if` — flips unless current is in
    /// `forbidden`. Used by the orchestrator's `Spawning` write so it
    /// can't resurrect a reader-written `Error` or an `Archived` row.
    fn write_status_unless_in(
        &self,
        node_id: i64,
        new: SessionStatus,
        forbidden: &[SessionStatus],
    ) -> Result<bool, String>;

    fn emit_attention_needed(&self, node_id: i64);
    /// Persist the observation before either transport or passive consumers see it.
    fn commit_lifecycle(
        &self,
        payload: &mut LifecycleChangedPayload,
        forbidden: &[SessionStatus],
    ) -> Result<bool, String>;
    /// Store the early-exit promotion only while the row is still `spawning`.
    /// On success, `payload` is the envelope that was stored.
    fn commit_spawn_promotion(&self, payload: &mut LifecycleChangedPayload)
        -> Result<bool, String>;
    /// Commit `payload` only while the row still holds the observed revision —
    /// the same status and `status_changed_at` — so nothing landed since.
    fn commit_lifecycle_if_current(
        &self,
        payload: &mut LifecycleChangedPayload,
        expected_status: SessionStatus,
        expected_changed_at: &str,
    ) -> Result<bool, String>;
    fn emit_attention_needed_with_payload(
        &self,
        node_id: i64,
        semantic_turn: Option<SemanticTurnPayload>,
    ) {
        let _ = semantic_turn;
        self.emit_attention_needed(node_id);
    }
    fn emit_attention_cleared(&self, node_id: i64);
    fn disarm_attention_autoclear(&self, node_id: i64);
    /// Whether the node runs a plain shell (no LLM turn to resume). Required,
    /// not defaulted: a new sink that forgot it would silently fail open and
    /// paint shells as "Running".
    fn is_plain_terminal(&self, node_id: i64) -> bool;
    fn emit_resume_failed(&self, node_id: i64, reason: &str);
    /// Emit the normalized `agent-lifecycle` event (issue #1364). The
    /// `AppSessionLifecycleSink` implementation fans out to BOTH the desktop
    /// Tauri bus and the mobile `/ws/events` broadcast — the single choke
    /// point for the new event family so the two transports can't drift.
    fn emit_lifecycle_changed(&self, payload: LifecycleChangedPayload);
}

// Production sink

/// Sink backed by the real DB + `AppHandle`. The **only** place in the
/// codebase that calls the `db::update_agent_node_status*` family and the
/// **only** place that emits `attention-needed` / `attention-cleared` /
/// `resume-failed`.
pub struct AppSessionLifecycleSink<'a> {
    pub app: &'a AppHandle,
}

impl SessionLifecycleSink for AppSessionLifecycleSink<'_> {
    fn commit_lifecycle(
        &self,
        payload: &mut LifecycleChangedPayload,
        forbidden: &[SessionStatus],
    ) -> Result<bool, String> {
        commit_lifecycle_with_logging(payload, forbidden)
    }
    fn commit_spawn_promotion(
        &self,
        payload: &mut LifecycleChangedPayload,
    ) -> Result<bool, String> {
        commit_spawn_promotion_with_logging(payload)
    }
    fn commit_lifecycle_if_current(
        &self,
        payload: &mut LifecycleChangedPayload,
        expected_status: SessionStatus,
        expected_changed_at: &str,
    ) -> Result<bool, String> {
        commit_lifecycle_if_current_with_logging(payload, expected_status, expected_changed_at)
    }
    fn write_status(&self, node_id: i64, new: SessionStatus) -> Result<(), String> {
        db::update_agent_node_status(node_id, new).map_err(|e| e.to_string())
    }

    fn write_status_if(
        &self,
        node_id: i64,
        new: SessionStatus,
        expected: SessionStatus,
    ) -> Result<bool, String> {
        db::update_agent_node_status_if(node_id, new, expected).map_err(|e| e.to_string())
    }

    fn write_status_unless_in(
        &self,
        node_id: i64,
        new: SessionStatus,
        forbidden: &[SessionStatus],
    ) -> Result<bool, String> {
        db::update_agent_node_status_unless_in(node_id, new, forbidden).map_err(|e| e.to_string())
    }

    fn emit_attention_needed(&self, node_id: i64) {
        self.emit_attention_needed_with_payload(node_id, None);
    }

    fn emit_attention_needed_with_payload(
        &self,
        node_id: i64,
        semantic_turn: Option<SemanticTurnPayload>,
    ) {
        let encoded = semantic_turn
            .as_ref()
            .and_then(|turn| serde_json::to_string(turn).ok());
        let _ = db::persist_semantic_turn(node_id, encoded.as_deref());
        let _ = self.app.emit_ipc(
            "attention-needed",
            AttentionNeededPayload {
                session_id: node_id,
                semantic_turn,
            },
        );
    }

    fn emit_attention_cleared(&self, node_id: i64) {
        let _ = db::persist_semantic_turn(node_id, None);
        let _ = self.app.emit_ipc(
            "attention-cleared",
            AttentionClearedPayload {
                session_id: node_id,
            },
        );
    }

    fn disarm_attention_autoclear(&self, node_id: i64) {
        crate::attention_autoclear::disarm(node_id);
    }

    fn is_plain_terminal(&self, node_id: i64) -> bool {
        node_is_plain_terminal(node_id)
    }

    fn emit_resume_failed(&self, node_id: i64, reason: &str) {
        let _ = self.app.emit_ipc(
            "resume-failed",
            ResumeFailedPayload {
                node_id,
                error: reason.to_string(),
            },
        );
    }

    fn emit_lifecycle_changed(&self, payload: LifecycleChangedPayload) {
        // Desktop: Tauri event bus reaches only the webview.
        let _ = self.app.emit_ipc("agent-lifecycle", &payload);
        // Mobile: the same wire shape fanned into the /ws/events broadcast.
        // `http::events` already depends on `session_lifecycle` types; the
        // reverse reference is a legal Rust module cycle (the two modules
        // form one event-transport seam). Boxed variant — see EventMsg.
        crate::http::events::emit(crate::http::events::EventMsg::LifecycleChanged(Box::new(
            payload,
        )));
    }
}

// DB-only sink — for paths where no `AppHandle` is reachable (e.g. the PTY
// reader thread after app shutdown, or `clear_now` in `attention_autoclear.rs`
// when `crate::http::app_handle()` returns `None`). Writes the DB but the
// emit methods are no-ops, so a no-handle path silently drops the event
// (matching pre-refactor behaviour where the `if let Some(app)` branch
// guarded the emit).

#[cfg(test)]
pub mod testing;

fn commit_spawn_promotion_with_logging(
    payload: &mut LifecycleChangedPayload,
) -> Result<bool, String> {
    match db::agent_node::commit_spawn_promotion_inner(&db::write_conn(), payload) {
        Ok(committed) => Ok(committed),
        Err(error) => {
            tracing::error!(node_id = payload.session_id, %error, "failed to persist spawn promotion");
            Err(error.to_string())
        }
    }
}

fn commit_lifecycle_if_current_with_logging(
    payload: &mut LifecycleChangedPayload,
    expected_status: SessionStatus,
    expected_changed_at: &str,
) -> Result<bool, String> {
    db::agent_node::commit_lifecycle_if_current_inner(
        &db::write_conn(),
        payload,
        expected_status,
        expected_changed_at,
    )
    .map_err(|error| {
        tracing::error!(node_id = payload.session_id, %error, "failed to persist conditional lifecycle observation");
        error.to_string()
    })
}

fn commit_lifecycle_with_logging(
    payload: &mut LifecycleChangedPayload,
    forbidden: &[SessionStatus],
) -> Result<bool, String> {
    match db::agent_node::commit_agent_lifecycle_inner(&db::write_conn(), payload, forbidden) {
        Ok(committed) => Ok(committed),
        Err(error) => {
            tracing::error!(node_id = payload.session_id, %error, "failed to persist agent lifecycle observation");
            Err(error.to_string())
        }
    }
}

pub struct DbOnlySink;

impl SessionLifecycleSink for DbOnlySink {
    fn commit_lifecycle(
        &self,
        payload: &mut LifecycleChangedPayload,
        forbidden: &[SessionStatus],
    ) -> Result<bool, String> {
        commit_lifecycle_with_logging(payload, forbidden)
    }
    fn commit_spawn_promotion(
        &self,
        payload: &mut LifecycleChangedPayload,
    ) -> Result<bool, String> {
        commit_spawn_promotion_with_logging(payload)
    }
    fn commit_lifecycle_if_current(
        &self,
        payload: &mut LifecycleChangedPayload,
        expected_status: SessionStatus,
        expected_changed_at: &str,
    ) -> Result<bool, String> {
        commit_lifecycle_if_current_with_logging(payload, expected_status, expected_changed_at)
    }
    fn write_status(&self, node_id: i64, new: SessionStatus) -> Result<(), String> {
        db::update_agent_node_status(node_id, new).map_err(|e| e.to_string())
    }

    fn write_status_if(
        &self,
        node_id: i64,
        new: SessionStatus,
        expected: SessionStatus,
    ) -> Result<bool, String> {
        db::update_agent_node_status_if(node_id, new, expected).map_err(|e| e.to_string())
    }

    fn write_status_unless_in(
        &self,
        node_id: i64,
        new: SessionStatus,
        forbidden: &[SessionStatus],
    ) -> Result<bool, String> {
        db::update_agent_node_status_unless_in(node_id, new, forbidden).map_err(|e| e.to_string())
    }

    fn emit_attention_needed(&self, _node_id: i64) {}
    fn emit_attention_cleared(&self, node_id: i64) {
        let _ = db::persist_semantic_turn(node_id, None);
    }
    fn disarm_attention_autoclear(&self, node_id: i64) {
        crate::attention_autoclear::disarm(node_id);
    }
    fn is_plain_terminal(&self, node_id: i64) -> bool {
        node_is_plain_terminal(node_id)
    }
    fn emit_resume_failed(&self, _node_id: i64, _reason: &str) {}
    fn emit_lifecycle_changed(&self, _payload: LifecycleChangedPayload) {}
}

// Transition entry points — one per state edge

/// The PTY child has been spawned — flip the node from whatever-it-was to
/// `Spawning`. The forbidden set is the same one the reader thread uses
/// for its competing `Error` write (issue #654) — both writers share
/// [`FORBIDDEN_TERMINAL`] so whichever fires first sticks and the other
/// becomes a no-op.
pub fn on_spawn_started(sink: &dyn SessionLifecycleSink, node_id: i64) -> Result<bool, String> {
    sink.write_status_unless_in(node_id, SessionStatus::Spawning, FORBIDDEN_TERMINAL)
}

/// The reader thread's `EARLY_EXIT_WINDOW` has elapsed without an
/// early-exit `Error` — promote out of `Spawning`. Conditional so the
/// reader's `Error` write wins if it already fired (issue #654).
/// Returns `true` iff the promotion fired (false = reader won the race).
///
/// `launch_prompt` is whether the command line carried a first prompt. Only
/// then can the harness be working; a launch without one (resume, manual
/// fresh launch, startup auto-resume) sits at its prompt and lands `Ready`.
/// A later prompt submission or native hook moves it on from there.
pub fn on_spawn_complete(
    sink: &dyn SessionLifecycleSink,
    node_id: i64,
    launch_prompt: bool,
) -> Result<bool, String> {
    // `node-spawn-completed` is emitted when the process is spawned, before this
    // window elapses, and its refetch can commit `spawning`. The promotion has
    // to be the same envelope a later list read returns, or the badge stays on
    // "Starting…" and a refetch drops the event. One conditional write stores
    // `process_running` only while the row is still `spawning`.
    let (status, message) = if launch_prompt {
        (SessionStatus::Running, "agent process is running")
    } else {
        (SessionStatus::Ready, "agent process is at its prompt")
    };
    let mut payload = LifecycleChangedPayload::new(
        node_id,
        LifecycleKind::ProcessRunning,
        status,
        &HookSignalDetail::default(),
        message,
    );
    let promoted = sink.commit_spawn_promotion(&mut payload)?;
    if !promoted {
        tracing::warn!(
            "SessionLifecycle::on_spawn_complete: session {node_id} was no longer Spawning \
             (reader early-exit Error write won the race)"
        );
        return Ok(false);
    }
    sink.emit_lifecycle_changed(payload);
    Ok(true)
}

/// Reconcile a stale DB row to `Running` when the orchestrator discovers
/// the process registry already has a live entry for the node at its
/// pre-launch guard (`orchestrator.rs:254-256`,
/// `is_agent_already_running`). The row is typically `Pending` — written
/// by `create_issue_node` / `create_pr_node` before their detached task
/// ran — and [`on_spawn_complete`] gates on the prior `Spawning` write
/// that never happened for this row, so calling it would silently no-op
/// and the frontend's next refetch would observe `Pending` again,
/// ping-ponging the badge back to "Starting…".
///
/// Unlike [`on_spawn_complete`], the write is unconditional modulo the
/// `FORBIDDEN_TERMINAL` guard (issue #654): the process registry already
/// proves the node is live, so we don't gate on a `Spawning` write that
/// may not have happened. The detached-spawn wrapper in `commands::agent`
/// emits `node-spawn-completed` alongside this so the frontend refetches
/// and observes the reconciled `Running` row.
pub fn on_already_active(sink: &dyn SessionLifecycleSink, node_id: i64) -> Result<bool, String> {
    let wrote = sink.write_status_unless_in(node_id, SessionStatus::Running, FORBIDDEN_TERMINAL)?;
    if wrote {
        tracing::info!(
            "SessionLifecycle::on_already_active: reconciled session {node_id} to Running \
             (process registry alive, DB row was stale)"
        );
    } else {
        tracing::debug!(
            "SessionLifecycle::on_already_active: session {node_id} already in terminal set; skipping"
        );
    }
    Ok(wrote)
}

/// The PTY reader thread exited cleanly with no error — mark the node
/// `Idle`. Used to be `db::update_agent_node_status(.., Idle)` in the
/// reader thread's `PostExitAction::MarkIdle` arm
/// (`agent/spawn.rs:848`).
///
/// Emits `agent-lifecycle` kind `SessionExited` (issue #1364): a clean EOF
/// is a real transition the clients must observe without a refetch.
pub fn on_pty_eof(sink: &dyn SessionLifecycleSink, node_id: i64) -> Result<(), String> {
    on_pty_eof_with_detail(sink, node_id, &HookSignalDetail::default())
}

/// [`on_pty_eof`] with a provider-envelope detail (issue #1364). The PTY
/// reader and the attention route both funnel through here so the clean-exit
/// transition is written and emitted from exactly one place.
pub fn on_pty_eof_with_detail(
    sink: &dyn SessionLifecycleSink,
    node_id: i64,
    detail: &HookSignalDetail,
) -> Result<(), String> {
    let mut payload = LifecycleChangedPayload::new(
        node_id,
        LifecycleKind::SessionExited,
        SessionStatus::Idle,
        detail,
        "agent process exited cleanly",
    );
    if sink.commit_lifecycle(&mut payload, &[])? {
        sink.emit_lifecycle_changed(payload);
    }
    Ok(())
}

/// [`on_pty_eof`] for the issue #2137 path: this clean exit also proved the
/// node's stored session identity resolves to nothing, so the caller has
/// cleared it. The id rides the transition because clients keep their own copy
/// of `cli_session_id` and would otherwise keep asking to resume the id the
/// backend just discarded — turning the cleared row into a
/// "no CLI session ID is stored" error and, with the frontend's idle-keyed
/// auto-spawn and status rollback, a tight relaunch loop with no delay.
pub fn on_pty_eof_clearing_session(
    sink: &dyn SessionLifecycleSink,
    node_id: i64,
    cleared_session_id: &str,
) -> Result<(), String> {
    let mut payload = LifecycleChangedPayload::new(
        node_id,
        LifecycleKind::SessionExited,
        SessionStatus::Idle,
        &HookSignalDetail::default(),
        "agent process exited cleanly",
    );
    payload.cleared_session_id = Some(cleared_session_id.to_string());
    if sink.commit_lifecycle(&mut payload, &[])? {
        sink.emit_lifecycle_changed(payload);
    }
    Ok(())
}

pub fn on_pty_eof_suspended(
    sink: &dyn SessionLifecycleSink,
    node_id: i64,
    cleared_session_id: Option<&str>,
) -> Result<(), String> {
    let mut payload = LifecycleChangedPayload::new(
        node_id,
        LifecycleKind::SessionExited,
        SessionStatus::Suspended,
        &HookSignalDetail::default(),
        "agent process exited; a person resumes it",
    );
    payload.cleared_session_id = cleared_session_id.map(str::to_string);
    if sink.commit_lifecycle(&mut payload, &[])? {
        sink.emit_lifecycle_changed(payload);
    }
    Ok(())
}

pub fn on_killed(
    sink: &dyn SessionLifecycleSink,
    node_id: i64,
    suspends_on_exit: bool,
) -> Result<(), String> {
    if !suspends_on_exit {
        return on_idle(sink, node_id);
    }
    let mut payload = LifecycleChangedPayload::new(
        node_id,
        LifecycleKind::ProcessIdle,
        SessionStatus::Suspended,
        &HookSignalDetail::default(),
        "no live agent process; a person resumes it",
    );
    if sink.commit_lifecycle(&mut payload, &[])? {
        sink.emit_lifecycle_changed(payload);
    }
    Ok(())
}

pub(crate) fn node_suspends_on_exit(node_id: i64) -> bool {
    db::get_agent_node_by_id(node_id).ok().is_some_and(|node| {
        crate::agent::provider::resolve_node_provider(&node)
            .adapter()
            .descriptor()
            .suspends_on_exit()
    })
}

#[cfg(test)]
#[path = "person_exit_tests.rs"]
mod person_exit_tests;

pub fn on_resume_failed(
    sink: &dyn SessionLifecycleSink,
    node_id: i64,
    reason: &str,
) -> Result<(), String> {
    on_spawn_failed(sink, node_id, reason)?;
    sink.emit_resume_failed(node_id, reason);
    Ok(())
}

/// Repeated resumes of a session that was never persisted — stop
/// relaunching and surface the node (issue #2137).
///
/// A `--resume <id>` whose transcript does not exist cannot succeed, so the
/// node would otherwise be relaunched indefinitely. This is the terminal
/// counterpart to [`on_resume_failed`]: it writes `Lost` — which is in
/// [`FORBIDDEN_TERMINAL`], so the frontend's idle-keyed auto-spawn cannot pick
/// the node up again — and reports the give-up reason on both transports
/// (`agent-lifecycle` for the clients that render status, `resume-failed` for
/// the toast that tells the user what happened).
///
/// Only [`SessionStatus::Archived`] is fenced: this transition escalates a
/// recovery `Error` to a terminal `Lost`, so the usual terminal set would
/// block the very write it exists to perform. An archived node stays archived.
pub fn on_resume_exhausted(
    sink: &dyn SessionLifecycleSink,
    node_id: i64,
    reason: &str,
) -> Result<(), String> {
    let mut payload = LifecycleChangedPayload::new(
        node_id,
        LifecycleKind::Lost,
        SessionStatus::Lost,
        &HookSignalDetail::default(),
        reason,
    );
    if sink.commit_lifecycle(&mut payload, &[SessionStatus::Archived])? {
        sink.emit_lifecycle_changed(payload);
        // Announced only when the write landed. `resume-failed` tells the user
        // this node was given up on, so firing it for a node whose status did
        // not change (already archived) would be reporting a transition that
        // never happened.
        sink.emit_resume_failed(node_id, reason);
    }
    Ok(())
}

/// The agent yielded control — mark `AwaitingInput` and broadcast
/// `attention-needed`. Replaces `mark_attention` in
/// `commands/attention.rs:40-46`. The autoclear arming lives here too —
/// callers should still call `attention_autoclear::on_marked` directly
/// because that module is a separable safety net, not a status writer.
pub fn on_attention(sink: &dyn SessionLifecycleSink, node_id: i64) -> Result<(), String> {
    on_attention_with_detail(sink, node_id, None)
}

pub fn on_attention_with_detail(
    sink: &dyn SessionLifecycleSink,
    node_id: i64,
    semantic_turn: Option<SemanticTurnPayload>,
) -> Result<(), String> {
    on_attention_with_signal(sink, node_id, semantic_turn, &HookSignalDetail::default()).map(|_| ())
}

/// [`on_attention_with_detail`] with a full provider envelope (issue #1364).
/// The attention route passes the parsed hook signal so the `agent-lifecycle`
/// event carries the provider event name, session id, reason, transcript
/// path, and health — and the normalized kind distinguishes a permission
/// request or question from a generic input-required yield.
pub fn on_attention_with_signal(
    sink: &dyn SessionLifecycleSink,
    node_id: i64,
    semantic_turn: Option<SemanticTurnPayload>,
    detail: &HookSignalDetail,
) -> Result<bool, String> {
    let detail = HookSignalDetail {
        semantic_turn: semantic_turn.clone(),
        ..detail.clone()
    };
    let kind = attention_kind(semantic_turn.as_ref(), &detail);
    let mut payload = LifecycleChangedPayload::new(
        node_id,
        kind,
        SessionStatus::AwaitingInput,
        &detail,
        "agent is waiting for input",
    );
    let forbidden = if detail.provider.is_some() || detail.provider_event.is_some() {
        FORBIDDEN_HOOK_TRANSITION
    } else {
        FORBIDDEN_TERMINAL
    };
    if !sink.commit_lifecycle(&mut payload, forbidden)? {
        return Ok(false);
    }
    sink.emit_attention_needed_with_payload(node_id, semantic_turn);
    sink.emit_lifecycle_changed(payload);
    Ok(true)
}

fn attention_kind(
    semantic_turn: Option<&SemanticTurnPayload>,
    detail: &HookSignalDetail,
) -> LifecycleKind {
    detail
        .kind
        .unwrap_or(match semantic_turn.map(|turn| turn.kind) {
            Some(SemanticTurnKind::PermissionRequest | SemanticTurnKind::CommandConfirmation) => {
                LifecycleKind::PermissionRequested
            }
            _ => LifecycleKind::InputRequired,
        })
}

/// The user typed into the node (or the autoclear safety net, or
/// another path cleared attention) — flip back to `Running` and
/// broadcast `attention-cleared`. Replaces `clear_attention_node` in
/// `commands/attention.rs:63-74` plus the matching emits in
/// `http/ws.rs:215-218`, `coordinator/drive.rs:197-201`,
/// `circuit/delivery.rs:355-357`, `attention_autoclear.rs:104-119`.
pub fn on_attention_cleared(sink: &dyn SessionLifecycleSink, node_id: i64) -> Result<(), String> {
    on_hook_running(sink, node_id)?;
    Ok(())
}

/// Whether the stored harness id resolves to a plain shell. Resolving through
/// the harness profile (not just the legacy enum) keeps a node spawned via
/// the **Terminal profile** on the shell side of the rule (issue #535). A
/// missing row reads as "not a shell", so a vanished node never swallows a
/// real agent's resume.
pub(crate) fn node_is_plain_terminal(node_id: i64) -> bool {
    db::get_agent_node_by_id(node_id)
        .ok()
        .map(|node| harness_is_plain_terminal(&node.provider))
        .unwrap_or(false)
}

pub(crate) fn harness_is_plain_terminal(provider: &str) -> bool {
    crate::preferences::resolve_harness_provider(provider)
        .adapter()
        .descriptor()
        .is_plain_terminal
}

/// Commit a user-submitted resume and return the envelope that was stored.
///
/// The blocking PTY path has no `AppHandle`, so it commits through
/// [`DbOnlySink`] (whose emit is a no-op) and the async caller publishes the
/// returned payload. Dropping it leaves the desktop badge on whatever status
/// the last list read saw — including `spawning` ("Starting…") — because the
/// legacy `attention-cleared` event does not carry a status.
fn commit_user_resumed(
    sink: &dyn SessionLifecycleSink,
    node_id: i64,
) -> Result<Option<LifecycleChangedPayload>, String> {
    commit_settled_signal(
        sink,
        LifecycleChangedPayload::new(
            node_id,
            LifecycleKind::WorkResumed,
            SessionStatus::Running,
            &HookSignalDetail::default(),
            "agent resumed work",
        ),
    )
}

/// How long a harness that reports prompt submission natively has to confirm
/// a submitted keystroke before [`on_submit_unconfirmed`] reverts it. Hooks
/// usually arrive within a few seconds, but a PowerShell-hosted hook on a
/// loaded machine has taken 10 s.
pub const SUBMIT_CONFIRM_WINDOW: std::time::Duration = std::time::Duration::from_secs(30);

/// Whether a submitted keystroke should be checked for a harness
/// confirmation. Only a node idling at its prompt is: Enter on a permission
/// or question dialog answers it, and an approved tool may run without any
/// hook, so reverting there would hide real work.
pub fn submit_needs_confirmation(prior: SessionStatus, harness_confirms: bool) -> bool {
    harness_confirms && prior == SessionStatus::Ready
}

pub(crate) const NO_TURN_STARTED: &str = "submitted input started no turn";

/// The confirmation window elapsed. If the row still holds exactly the
/// envelope the keystroke stored, no observation followed it — the Enter
/// started no turn (an empty prompt, a local slash command, a dialog
/// keypress, or input the TUI dropped) — so the node is back at its prompt.
/// Returns `true` iff the revert was committed and published.
pub fn on_submit_unconfirmed(
    sink: &dyn SessionLifecycleSink,
    submitted: &LifecycleChangedPayload,
) -> Result<bool, String> {
    let mut payload = LifecycleChangedPayload::new(
        submitted.session_id,
        LifecycleKind::TurnCompleted,
        SessionStatus::Ready,
        &HookSignalDetail::default(),
        NO_TURN_STARTED,
    );
    if !sink.commit_lifecycle_if_current(&mut payload, submitted.status, &submitted.timestamp)? {
        return Ok(false);
    }
    sink.emit_lifecycle_changed(payload);
    Ok(true)
}

/// How often, and how many times, the transcript is re-read after an
/// interrupt key while the harness records the interruption. MiniMax wrote
/// its aborted tool result three seconds after Esc.
pub const INTERRUPT_POLL: std::time::Duration = std::time::Duration::from_millis(500);
pub const INTERRUPT_ATTEMPTS: u32 = 20;

/// The user interrupted a running turn and the harness recorded it without
/// any completion signal (Claude Code's Esc fires no `Stop`). The node is at
/// its prompt again. Conditional on the `Running` revision observed before
/// the transcript was read, so a turn that started since is never settled.
pub fn on_turn_interrupted(
    sink: &dyn SessionLifecycleSink,
    node_id: i64,
    observed_changed_at: &str,
) -> Result<bool, String> {
    let Some(payload) =
        commit_interruption(sink, node_id, SessionStatus::Running, observed_changed_at)?
    else {
        return Ok(false);
    };
    sink.emit_lifecycle_changed(payload);
    Ok(true)
}

pub(crate) fn on_permission_dismissed(
    sink: &dyn SessionLifecycleSink,
    node_id: i64,
    observed_changed_at: &str,
) -> Result<bool, String> {
    let Some(payload) = commit_interruption(
        sink,
        node_id,
        SessionStatus::AwaitingInput,
        observed_changed_at,
    )?
    else {
        return Ok(false);
    };
    emit_settled_signal(sink, payload);
    Ok(true)
}

fn commit_interruption(
    sink: &dyn SessionLifecycleSink,
    node_id: i64,
    expected_status: SessionStatus,
    observed_changed_at: &str,
) -> Result<Option<LifecycleChangedPayload>, String> {
    let mut payload = LifecycleChangedPayload::new(
        node_id,
        LifecycleKind::TurnCompleted,
        SessionStatus::Ready,
        &HookSignalDetail::default(),
        "turn interrupted by the user",
    );
    let committed =
        sink.commit_lifecycle_if_current(&mut payload, expected_status, observed_changed_at)?;
    Ok(committed.then_some(payload))
}

/// The user submitted a prompt (Enter outside a bracketed paste). The single
/// owner of what that means for the node: a plain shell has no LLM turn, so
/// its Enter is just shell input and resumes nothing (issue #535); any other
/// harness commits `Running`. The desktop IPC write and the mobile WebSocket
/// and HTTP writes route here, so the shell rule lives in one place.
///
/// Returns the stored envelope. `None` means the node is a shell or the row
/// refused the transition (a stopped node is not revived by typing).
pub fn on_user_submitted(
    sink: &dyn SessionLifecycleSink,
    node_id: i64,
) -> Result<Option<LifecycleChangedPayload>, String> {
    if sink.is_plain_terminal(node_id) {
        return Ok(None);
    }
    commit_user_resumed(sink, node_id)
}

/// A harness reports that work resumed. Unlike manual input, a delayed hook
/// must not revive a stopped node. Returns false when the callback is stale.
pub fn on_hook_running(sink: &dyn SessionLifecycleSink, node_id: i64) -> Result<bool, String> {
    on_hook_running_with_detail(sink, node_id, &HookSignalDetail::default())
}

/// Structured variant of [`on_hook_running`] used by the attention webhook so
/// the normalized resume event retains the provider event/session metadata.
pub fn on_hook_running_with_detail(
    sink: &dyn SessionLifecycleSink,
    node_id: i64,
    detail: &HookSignalDetail,
) -> Result<bool, String> {
    applied(
        sink,
        LifecycleChangedPayload::new(
            node_id,
            LifecycleKind::WorkResumed,
            SessionStatus::Running,
            detail,
            "agent resumed work",
        ),
    )
}

fn applied(
    sink: &dyn SessionLifecycleSink,
    payload: LifecycleChangedPayload,
) -> Result<bool, String> {
    Ok(commit_settled_signal(sink, payload)?.is_some())
}

fn commit_settled_signal(
    sink: &dyn SessionLifecycleSink,
    mut payload: LifecycleChangedPayload,
) -> Result<Option<LifecycleChangedPayload>, String> {
    payload.semantic_turn = None;
    // A settled turn is not blocked on an answer (issue #1966): the request
    // schema belongs to the awaiting signal that carried it, never to the
    // running/ready signal that follows.
    payload.request = None;
    if !sink.commit_lifecycle(&mut payload, FORBIDDEN_HOOK_TRANSITION)? {
        return Ok(None);
    }
    let published = payload.clone();
    emit_settled_signal(sink, payload);
    Ok(Some(published))
}

fn emit_settled_signal(sink: &dyn SessionLifecycleSink, payload: LifecycleChangedPayload) {
    sink.disarm_attention_autoclear(payload.session_id);
    sink.emit_attention_cleared(payload.session_id);
    sink.emit_lifecycle_changed(payload);
}

/// A node is being marked `Idle`. Two distinct callers share this
/// transition:
///
/// - **Real kill**: `kill_session` / `kill_all_agents` finished — write
///   `Idle`. The matching `attention-cleared` emit, when the killed
///   node was awaiting input, is the *caller's* responsibility
///   (`on_attention_cleared` covers it).
/// - **Resume skip**: `auto_resume_agent_nodes` decided *not* to spawn
///   this node (no `cli_session_id` / non-resumable adapter) — there
///   is no process to kill, the row simply stays/becomes `Idle`.
///
/// Renamed from the earlier `on_kill` (the second case isn't a kill,
/// so the name overloaded two distinct transitions). Caller-visible
/// intent is the same: "this node has no live process".
pub fn on_idle(sink: &dyn SessionLifecycleSink, node_id: i64) -> Result<(), String> {
    on_idle_with_detail(sink, node_id, &HookSignalDetail::default())
}

/// [`on_idle`] with a provider-envelope detail (issue #1364).
pub fn on_idle_with_detail(
    sink: &dyn SessionLifecycleSink,
    node_id: i64,
    detail: &HookSignalDetail,
) -> Result<(), String> {
    let mut payload = LifecycleChangedPayload::new(
        node_id,
        LifecycleKind::ProcessIdle,
        SessionStatus::Idle,
        detail,
        "no live agent process",
    );
    if sink.commit_lifecycle(&mut payload, &[])? {
        sink.emit_lifecycle_changed(payload);
    }
    Ok(())
}

/// Mark `Error` without a reason — the lifecycle message falls back to the
/// generic "agent process error".
///
/// Prefer [`on_spawn_failed`] for a spawn that failed: it carries the
/// *reason*, which is the only thing that tells the user what to do. This
/// entry point is for a caller that genuinely has no reason to give. **Not**
/// for resume failures — those go through [`on_resume_failed`] so the
/// `resume-failed` emit is wrapped by the lifecycle entry point, not left to
/// the caller.
pub fn on_error(sink: &dyn SessionLifecycleSink, node_id: i64) -> Result<(), String> {
    on_error_with_detail(sink, node_id, &HookSignalDetail::default())
}

/// [`on_error`] with a provider-envelope detail (issue #1364).
pub fn on_error_with_detail(
    sink: &dyn SessionLifecycleSink,
    node_id: i64,
    detail: &HookSignalDetail,
) -> Result<(), String> {
    commit_error(sink, node_id, detail, None)
}

fn commit_error(
    sink: &dyn SessionLifecycleSink,
    node_id: i64,
    detail: &HookSignalDetail,
    new_conversation_failed: Option<bool>,
) -> Result<(), String> {
    let mut payload = LifecycleChangedPayload::new(
        node_id,
        LifecycleKind::Error,
        SessionStatus::Error,
        detail,
        "agent process error",
    );
    payload.new_conversation_failed = new_conversation_failed;
    if sink.commit_lifecycle(&mut payload, FORBIDDEN_TERMINAL)? {
        sink.emit_lifecycle_changed(payload);
    }
    Ok(())
}

/// A spawn attempt failed — write `Error` and keep the reason.
///
/// The reason *is* the diagnosis. A spawn that fails before the process
/// starts (a harness that is not installed, a repository that supplies no
/// working tree) leaves the node red with no cause of its own: the generic
/// "agent process error" fallback says only that something broke. This is the
/// fresh-spawn counterpart to [`on_resume_failed`], which already carries its
/// reason, and the persisted snapshot is what a restarted app and the phone
/// client read back.
pub fn on_spawn_failed(
    sink: &dyn SessionLifecycleSink,
    node_id: i64,
    reason: &str,
) -> Result<(), String> {
    let detail = HookSignalDetail {
        message: Some(reason.to_string()),
        ..HookSignalDetail::default()
    };
    on_error_with_detail(sink, node_id, &detail)
}

pub fn on_new_conversation_failed(
    sink: &dyn SessionLifecycleSink,
    node_id: i64,
    reason: &str,
    report_resume_failed: bool,
) -> Result<(), String> {
    let detail = HookSignalDetail {
        message: Some(reason.to_string()),
        ..HookSignalDetail::default()
    };
    commit_error(sink, node_id, &detail, Some(true))?;
    if report_resume_failed {
        sink.emit_resume_failed(node_id, reason);
    }
    Ok(())
}

/// What [`on_error_if_pending`] did with the row.
///
/// The three answers a caller must keep apart: a row that was `Pending` and
/// is now `Error` is a failure; a row the orchestrator deliberately left
/// recoverable is a deferral; and a failed status lookup or lifecycle write
/// is a third case — the node may still be stuck on `pending`, so it is
/// reported as a failure rather than quietly swallowed.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum PendingFailure {
    /// The row was `Pending`; the `Error` write landed.
    Failed,
    /// The row was not `Pending` and was left recoverable on purpose.
    Deferred,
}

/// Conditional [`on_error`] variant: only flips a `Pending` row to
/// `Error`. Used by the detached-spawn wrapper in `commands::agent` for
/// the `SpawnOutcome::Skipped` arm, where the orchestrator chose to
/// leave the row alone on purpose — typically `Suspended`, so the user's
/// Resume / Regenerate affordances stay reachable
/// (`orchestrator.rs:117-122`). An unconditional `on_error` would
/// corrupt that recoverable state.
///
/// Reads the current status; if it isn't `Pending` (e.g. `Suspended`,
/// `Running`, `Ready`, `AwaitingInput`) the write is skipped and a
/// debug-level log is emitted. The caller still emits a
/// `node-spawn-failed` Tauri event for UI awareness — surfacing that
/// this attempt was deferred, without changing the recoverable DB row.
///
/// The `Err` arm is a failure of the operation itself — the status lookup
/// or the lifecycle write — not a deferral. It must not be collapsed into
/// `Deferred`: the row's state is unknown, the node may still be stuck on
/// `pending`, and a caller that treats the error as a deferral leaves the
/// user with a stuck node and no explanation.
pub fn on_error_if_pending(
    sink: &dyn SessionLifecycleSink,
    node_id: i64,
    reason: &str,
) -> Result<PendingFailure, String> {
    let current = db::get_agent_node_by_id(node_id).map_err(|e| e.to_string())?;
    if current.status != SessionStatus::Pending {
        tracing::debug!(
            "SessionLifecycle::on_error_if_pending: node {node_id} is {:?}; \
             skipping Error write to preserve recoverable state",
            current.status
        );
        return Ok(PendingFailure::Deferred);
    }
    on_spawn_failed(sink, node_id, reason)?;
    Ok(PendingFailure::Failed)
}

/// An ordinary turn finished and the agent is at its prompt, ready for
/// another prompt (issue #1364). Writes the new `Ready` status — distinct
/// from `AwaitingInput` (the user is NOT needed) and from `Completed`
/// (Autopilot's PR-opened terminal state) — and emits `agent-lifecycle`
/// kind `TurnCompleted`. The attention route calls this when a hook
/// callback shows a clean turn with no pending background work.
/// Returns false when a stopped node rejects the late callback.
pub fn on_turn_completed(
    sink: &dyn SessionLifecycleSink,
    node_id: i64,
    detail: &HookSignalDetail,
) -> Result<bool, String> {
    applied(
        sink,
        LifecycleChangedPayload::new(
            node_id,
            LifecycleKind::TurnCompleted,
            SessionStatus::Ready,
            detail,
            "turn finished - agent is ready for another prompt",
        ),
    )
}

mod native_interruption;
pub(crate) use native_interruption::{
    interruption_eligible, native_interruption_notice, on_native_interruption,
};

pub(crate) struct CircuitTurnRecovery<'a> {
    pub stamp: &'a str,
    pub input: &'a str,
    pub observed_at_ms: i64,
    pub fence: &'a db::agent_node::CircuitRecoveryFence,
    pub cancelled: &'a std::sync::atomic::AtomicBool,
}

pub(crate) fn recover_turn_completed(
    sink: &dyn SessionLifecycleSink,
    node_id: i64,
    detail: &HookSignalDetail,
    recovery: &CircuitTurnRecovery<'_>,
) -> Result<bool, String> {
    let mut payload = LifecycleChangedPayload::new(
        node_id,
        LifecycleKind::TurnCompleted,
        SessionStatus::Ready,
        detail,
        "turn finished - agent is ready for another prompt",
    );
    payload.semantic_turn = None;
    payload.request = None;
    let committed = recover_circuit_turn(node_id, &mut payload, recovery)?;
    if committed {
        emit_settled_signal(sink, payload);
    }
    Ok(committed)
}

pub(crate) fn recover_attention(
    sink: &dyn SessionLifecycleSink,
    node_id: i64,
    recovery: &CircuitTurnRecovery<'_>,
) -> Result<bool, String> {
    let mut payload = LifecycleChangedPayload::new(
        node_id,
        LifecycleKind::InputRequired,
        SessionStatus::AwaitingInput,
        &HookSignalDetail::default(),
        "agent is waiting for input",
    );
    let committed = recover_circuit_turn(node_id, &mut payload, recovery)?;
    if committed {
        sink.emit_attention_needed_with_payload(node_id, None);
        sink.emit_lifecycle_changed(payload);
    }
    Ok(committed)
}

fn recover_circuit_turn(
    node_id: i64,
    payload: &mut LifecycleChangedPayload,
    recovery: &CircuitTurnRecovery<'_>,
) -> Result<bool, String> {
    if recovery.fence.agent_node_id != node_id {
        return Ok(false);
    }
    let committed = {
        // Acquire SQLite before the per-agent input guard. Waiting for the
        // writer must never freeze registry access or terminal keystrokes.
        let mut conn = db::write_conn();
        crate::agent::process::PROCESS_REGISTRY.commit_observed_report(
            node_id,
            recovery.input,
            recovery.observed_at_ms,
            || {
                if recovery
                    .cancelled
                    .load(std::sync::atomic::Ordering::Acquire)
                {
                    return Ok(false);
                }
                let transaction = conn.transaction().map_err(|error| error.to_string())?;
                let committed = db::agent_node::recover_circuit_agent_turn_inner(
                    &transaction,
                    recovery.fence,
                    recovery.stamp,
                    payload,
                )
                .map_err(|error| error.to_string())?;
                if committed {
                    transaction.commit().map_err(|error| error.to_string())?;
                }
                Ok(committed)
            },
        )?
    };
    Ok(committed)
}

/// A turn ended but background work is still running (false yield, issue
/// #878). Writes `Running` so persisted status agrees with the observable
/// `agent-lifecycle` event of kind `BackgroundRunning`, allowing both
/// clients to distinguish "busy on background work" from "waiting for
/// input" without polling.
/// Returns false when a stopped node rejects the late callback.
pub fn on_background_running(
    sink: &dyn SessionLifecycleSink,
    node_id: i64,
    detail: &HookSignalDetail,
) -> Result<bool, String> {
    applied(
        sink,
        LifecycleChangedPayload::new(
            node_id,
            LifecycleKind::BackgroundRunning,
            SessionStatus::Running,
            detail,
            "agent busy on background work",
        ),
    )
}

/// Initial node creation — mark `Pending`. Used by
/// `services/agent_node.rs::create_node` (line 251) and the autopilot
/// gate's `Suspended` initial status. Note: `Pending` and `Suspended`
/// are both "creation but not yet started" — kept as separate
/// transitions because the autopilot gate's `Suspended` is its own
/// user-meaningful state ("waiting for approval").
pub fn on_created(sink: &dyn SessionLifecycleSink, node_id: i64) -> Result<(), String> {
    sink.write_status(node_id, SessionStatus::Pending)
}

/// Crash recovery sweep — runs once at startup. Any node still marked
/// `Running` has no live process (a crash means no graceful shutdown).
/// Mark them `Suspended` so the `auto_resume_agent_nodes` command can pick
/// them up on the frontend's first draw. Replaces the inline
/// `db::mark_running_nodes_suspended()` call in `lib.rs:265`.
///
/// Not a per-node transition, so it doesn't take the sink — the
/// frontend treats a sudden `Suspended` batch as "the app restarted"
/// and re-fetches, no per-node events are needed.
pub fn recover_from_crash() -> Result<usize, String> {
    db::mark_running_nodes_suspended().map_err(|e| e.to_string())
}

/// Exit-time sweep — runs once on `RunEvent::ExitRequested`. Mark every
/// `Running` node `Suspended` so a future startup can offer to resume
/// it. Sibling to [`recover_from_crash`]; same one-line DB call inside,
/// distinct name so the trigger (graceful shutdown vs crash) stays
/// distinguishable in logs and history (issue #949).
///
/// Not a per-node transition, so it doesn't take the sink — the
/// frontend treats a sudden `Suspended` batch identically to the
/// startup-recovery case.
pub fn on_exit_sweep() -> Result<usize, String> {
    db::mark_running_nodes_suspended().map_err(|e| e.to_string())
}

// Tests

#[cfg(test)] // allow-test-in-production: this inline session_lifecycle suite predates the sibling-test-file rule; relocating the pre-existing suite is out of scope.
mod tests {
    #[test]
    fn attention_clear_cannot_resurrect_a_terminal_node() {
        for status in [
            SessionStatus::Idle,
            SessionStatus::Error,
            SessionStatus::Archived,
            SessionStatus::Suspended,
            SessionStatus::Completed,
            SessionStatus::Lost,
        ] {
            let sink = RecordingSink::with_status(status);
            on_attention_cleared(&sink, 7).unwrap();
            assert_eq!(sink.status(), Some(status));
            assert!(sink.attention_cleared().is_empty());
        }
    }

    #[test]
    fn lost_node_rejects_all_late_hook_transitions() {
        let sink = RecordingSink::with_status(SessionStatus::Lost);
        let detail = HookSignalDetail {
            provider: Some("anthropic".into()),
            ..Default::default()
        };
        assert!(!on_hook_running_with_detail(&sink, 7, &detail).unwrap());
        assert!(!on_turn_completed(&sink, 7, &detail).unwrap());
        assert!(!on_background_running(&sink, 7, &detail).unwrap());
        assert!(!on_attention_with_signal(&sink, 7, None, &detail).unwrap());
        assert!(sink.effects().is_empty());
    }

    use super::*;
    // The shared `RecordingSink` fixture lives in `agent::session_lifecycle::
    // testing` so any test that needs to observe `SessionLifecycleSink`
    // calls (without touching the global DB) reuses the same struct.
    use crate::agent::session_lifecycle::testing::RecordingSink;

    // One transition = one write + (optional) one emit.
    // The headlining acceptance criterion: "Tauri events … are emitted from
    // exactly one place."

    #[test]
    fn on_spawn_started_writes_spawning_with_forbidden_set() {
        let sink = RecordingSink::new();
        on_spawn_started(&sink, 7).unwrap();
        let w = sink.writes_unless();
        assert_eq!(w.len(), 1);
        assert_eq!(w[0].0, 7);
        assert_eq!(w[0].1, SessionStatus::Spawning);
        assert_eq!(
            w[0].2.as_slice(),
            FORBIDDEN_TERMINAL,
            "forbidden set must match the reader thread's race-guard (#654)"
        );
    }

    #[test]
    fn on_spawn_complete_writes_running_only_if_currently_spawning() {
        let sink = RecordingSink::with_status(SessionStatus::Spawning);
        let promoted = on_spawn_complete(&sink, 7, true).unwrap();
        assert!(
            promoted,
            "on_spawn_complete must report success on a happy path"
        );
        let w = sink.writes_if();
        assert_eq!(w.len(), 1);
        assert_eq!(w[0], (7, SessionStatus::Running, SessionStatus::Spawning));
        assert_eq!(sink.status(), Some(SessionStatus::Running));
        // The spawn-completed refetch races this write: it can commit `spawning`
        // ("Starting…") and then nothing else publishes the promotion. Clients
        // leave Starting only if this transition emits the resulting status.
        let events = sink.lifecycle_changed();
        assert_eq!(
            events.len(),
            1,
            "surviving the early-exit window must publish Running"
        );
        assert_eq!(events[0].session_id, 7);
        assert_eq!(events[0].status, SessionStatus::Running);
        assert_eq!(events[0].kind, LifecycleKind::ProcessRunning);
        assert!(events[0].provider.is_none());
        assert!(events[0].provider_event.is_none());
    }

    fn seed_node(status: &str) -> i64 {
        let db = crate::db::write_conn();
        db.execute(
            "INSERT INTO meshes (name, path) VALUES ('submit-mesh', 'C:/submit')",
            [],
        )
        .unwrap();
        let mesh_id = db.last_insert_rowid();
        db.execute(
            "INSERT INTO agent_nodes (mesh_id, name, path, provider, status)
             VALUES (?1, 'node', 'C:/submit', 'anthropic', ?2)",
            rusqlite::params![mesh_id, status],
        )
        .unwrap();
        db.last_insert_rowid()
    }

    fn stored_status(node_id: i64) -> SessionStatus {
        crate::db::get_agent_node_by_id(node_id).unwrap().status
    }

    /// Enter on an empty prompt, a local slash command (`/cost` fires no
    /// hook), a keypress inside a TUI dialog, or input the TUI dropped all
    /// flipped a Ready node to Running with nothing ever to correct it. When
    /// the harness reports prompt submission natively and nothing confirmed
    /// this one, the node returns to Ready.
    #[test]
    fn unconfirmed_submit_returns_a_ready_node_to_ready() {
        let _db = crate::db::test_support::isolated();
        let node = seed_node("ready");
        let submitted = commit_user_resumed(&DbOnlySink, node).unwrap().unwrap();
        assert_eq!(stored_status(node), SessionStatus::Running);

        assert!(on_submit_unconfirmed(&DbOnlySink, &submitted).unwrap());
        assert_eq!(stored_status(node), SessionStatus::Ready);
    }

    /// Any observation after the submit — the harness's own prompt-submit
    /// hook above all — proves the turn started, so the revert must not
    /// overwrite it.
    #[test]
    fn confirmed_submit_is_not_reverted() {
        let _db = crate::db::test_support::isolated();
        let node = seed_node("ready");
        let submitted = commit_user_resumed(&DbOnlySink, node).unwrap().unwrap();
        // A same-instant confirmation must still read as a newer write.
        std::thread::sleep(std::time::Duration::from_millis(2));
        assert!(on_hook_running(&DbOnlySink, node).unwrap());

        assert!(!on_submit_unconfirmed(&DbOnlySink, &submitted).unwrap());
        assert_eq!(stored_status(node), SessionStatus::Running);
    }

    /// Claude Code's Esc ends the turn without a `Stop` hook, so the node
    /// stayed Running. Once the transcript shows the interruption the node is
    /// at its prompt — unless anything moved the row after it was observed.
    #[test]
    fn an_interrupted_turn_settles_only_the_observed_running_revision() {
        let _db = crate::db::test_support::isolated();
        let node = seed_node("ready");
        commit_user_resumed(&DbOnlySink, node).unwrap().unwrap();
        let (status, observed) = crate::db::agent_node::agent_status_revision(node).unwrap();
        assert_eq!(status, SessionStatus::Running);
        assert!(on_turn_interrupted(&DbOnlySink, node, &observed).unwrap());
        assert_eq!(stored_status(node), SessionStatus::Ready);

        // A new prompt after the observation is a new turn, not the one that
        // was interrupted.
        commit_user_resumed(&DbOnlySink, node).unwrap().unwrap();
        let (_, stale) = crate::db::agent_node::agent_status_revision(node).unwrap();
        std::thread::sleep(std::time::Duration::from_millis(2));
        assert!(on_hook_running(&DbOnlySink, node).unwrap());
        assert!(!on_turn_interrupted(&DbOnlySink, node, &stale).unwrap());
        assert_eq!(stored_status(node), SessionStatus::Running);
    }

    /// Live, with six harnesses starting turns at once, Codex's PowerShell
    /// `UserPromptSubmit` hook landed 10 s after Enter; an 8 s window flipped
    /// that working node to Ready. The window must clear observed latency with
    /// room to spare.
    #[test]
    fn the_submit_window_outlasts_observed_hook_latency() {
        let slowest_observed = std::time::Duration::from_secs(10);
        assert!(SUBMIT_CONFIRM_WINDOW >= slowest_observed * 2);
    }

    /// Only a node idling at its prompt is checked. Enter on a permission or
    /// question dialog answers it, and several harnesses send no hook for an
    /// approved tool, so reverting there would hide real work.
    #[test]
    fn only_a_ready_node_awaits_submit_confirmation() {
        assert!(submit_needs_confirmation(SessionStatus::Ready, true));
        assert!(!submit_needs_confirmation(SessionStatus::Ready, false));
        for prior in [
            SessionStatus::AwaitingInput,
            SessionStatus::Running,
            SessionStatus::Spawning,
            SessionStatus::Idle,
        ] {
            assert!(!submit_needs_confirmation(prior, true), "{prior:?}");
        }
    }

    /// A launch with no prompt on its command line (a resume, a manual fresh
    /// launch, hub auto-resume) leaves the harness idle at its prompt. Calling
    /// that `Running` was the most visible wrong status: after a hub restart
    /// every auto-resumed node read Running while none was working, and
    /// nothing would ever correct it until the user typed.
    #[test]
    fn on_spawn_complete_without_a_launch_prompt_lands_ready() {
        let sink = RecordingSink::with_status(SessionStatus::Spawning);
        assert!(on_spawn_complete(&sink, 7, false).unwrap());
        assert_eq!(sink.status(), Some(SessionStatus::Ready));
        let events = sink.lifecycle_changed();
        assert_eq!(events.len(), 1);
        assert_eq!(events[0].status, SessionStatus::Ready);
        assert_eq!(events[0].kind, LifecycleKind::ProcessRunning);
    }

    #[test]
    fn on_spawn_complete_does_not_publish_when_the_row_left_spawning() {
        let sink = RecordingSink::with_status(SessionStatus::Error);
        let promoted = on_spawn_complete(&sink, 7, true).unwrap();
        assert!(
            !promoted,
            "a row that is no longer Spawning must not be promoted"
        );
        assert_eq!(sink.status(), Some(SessionStatus::Error));
        assert!(
            sink.lifecycle_changed().is_empty(),
            "a lost race (early-exit Error, or a hook that already moved the row) must not publish Running"
        );
    }

    /// `on_already_active` is the `Pending → Running` (or any non-terminal
    /// state → Running) reconcile the detached-spawn wrapper uses when the
    /// orchestrator's pre-launch guard discovers a live PTY reader. Unlike
    /// `on_spawn_complete`, the write is unconditional modulo the terminal
    /// set — there is no prior `Spawning` write to gate on, so a
    /// `write_status_if(.., Spawning)` would silently no-op and the row
    /// would stay `Pending`. The forbidden set is the same as
    /// `on_spawn_started`'s terminal set, so a stopped node
    /// never gets revived.
    #[test]
    fn on_already_active_writes_running_unless_terminal() {
        let sink = RecordingSink::new();
        let wrote = on_already_active(&sink, 7).unwrap();
        assert!(wrote, "non-terminal sink must accept the Running write");
        let w = sink.writes_unless();
        assert_eq!(w.len(), 1);
        assert_eq!(w[0].0, 7);
        assert_eq!(w[0].1, SessionStatus::Running);
        assert_eq!(w[0].2.as_slice(), FORBIDDEN_TERMINAL);
    }

    #[test]
    fn on_pty_eof_writes_idle_and_emits_session_exited() {
        let sink = RecordingSink::new();
        on_pty_eof(&sink, 7).unwrap();
        assert_eq!(
            *sink.writes(),
            vec![(7, SessionStatus::Idle)],
            "PTY EOF is a clean exit → Idle"
        );
        assert!(sink.attention_needed().is_empty());
        assert!(sink.attention_cleared().is_empty());
        let events = sink.lifecycle_changed();
        assert_eq!(
            events.len(),
            1,
            "clean EOF must emit agent-lifecycle (issue #1364)"
        );
        assert_eq!(events[0].session_id, 7);
        assert_eq!(events[0].kind, LifecycleKind::SessionExited);
        assert_eq!(events[0].status, SessionStatus::Idle);
    }

    #[test]
    fn on_turn_completed_writes_ready_and_emits_turn_completed() {
        let sink = RecordingSink::with_status(SessionStatus::AwaitingInput);
        on_turn_completed(&sink, 7, &HookSignalDetail::default()).unwrap();
        assert_eq!(
            sink.status(),
            Some(SessionStatus::Ready),
            "a clean turn completion must land in Ready, never Completed (issue #1364)"
        );
        assert_eq!(sink.attention_cleared(), vec![7]);
        assert_eq!(
            sink.effects(),
            vec![
                "status-written",
                "autoclear-disarmed",
                "attention-cleared",
                "lifecycle-emitted",
            ]
        );
        let events = sink.lifecycle_changed();
        assert_eq!(events.len(), 1);
        assert_eq!(events[0].kind, LifecycleKind::TurnCompleted);
        assert_eq!(events[0].status, SessionStatus::Ready);
        assert!(
            sink.attention_needed().is_empty(),
            "Ready must not emit attention-needed"
        );
    }

    #[test]
    fn on_background_running_updates_status_before_emitting() {
        let sink = RecordingSink::with_status(SessionStatus::Ready);
        on_background_running(&sink, 7, &HookSignalDetail::default()).unwrap();
        assert_eq!(sink.status(), Some(SessionStatus::Running));
        assert_eq!(
            sink.effects(),
            vec![
                "status-written",
                "autoclear-disarmed",
                "attention-cleared",
                "lifecycle-emitted",
            ]
        );
        let events = sink.lifecycle_changed();
        assert_eq!(events.len(), 1);
        assert_eq!(events[0].kind, LifecycleKind::BackgroundRunning);
        assert_eq!(events[0].status, SessionStatus::Running);
    }

    #[test]
    fn completed_and_background_hooks_cannot_revive_stopped_nodes() {
        for status in [
            SessionStatus::Idle,
            SessionStatus::Error,
            SessionStatus::Archived,
            SessionStatus::Suspended,
            SessionStatus::Pending,
            SessionStatus::Completed,
        ] {
            let sink = RecordingSink::with_status(status);
            assert!(!on_turn_completed(&sink, 7, &HookSignalDetail::default()).unwrap());
            assert!(!on_background_running(&sink, 7, &HookSignalDetail::default()).unwrap());
            assert_eq!(sink.status(), Some(status));
            assert!(sink.effects().is_empty());
        }
    }

    #[test]
    fn failed_hook_status_write_does_not_clear_attention_or_emit() {
        let sink = RecordingSink::failing_writes();
        assert!(on_turn_completed(&sink, 7, &HookSignalDetail::default()).is_err());
        assert!(on_background_running(&sink, 7, &HookSignalDetail::default()).is_err());
        assert!(on_hook_running(&sink, 7).is_err());
        assert!(sink.effects().is_empty());
    }

    #[test]
    fn hook_running_clears_attention_only_after_persisting_running() {
        let sink = RecordingSink::with_status(SessionStatus::AwaitingInput);
        assert!(on_hook_running(&sink, 7).unwrap());
        assert_eq!(sink.status(), Some(SessionStatus::Running));
        assert_eq!(
            sink.effects(),
            vec![
                "status-written",
                "autoclear-disarmed",
                "attention-cleared",
                "lifecycle-emitted",
            ]
        );
        assert_eq!(sink.lifecycle_changed()[0].kind, LifecycleKind::WorkResumed);
    }

    #[test]
    fn running_and_attention_hooks_cannot_revive_stopped_nodes() {
        let detail = HookSignalDetail {
            provider: Some("grok".into()),
            provider_event: Some("Notification".into()),
            ..HookSignalDetail::default()
        };
        for status in [
            SessionStatus::Idle,
            SessionStatus::Error,
            SessionStatus::Archived,
            SessionStatus::Suspended,
            SessionStatus::Pending,
            SessionStatus::Completed,
        ] {
            let sink = RecordingSink::with_status(status);
            assert!(!on_hook_running(&sink, 7).unwrap());
            on_attention_with_signal(&sink, 7, None, &detail).unwrap();
            assert_eq!(sink.status(), Some(status));
            assert!(sink.attention_needed().is_empty());
            assert!(sink.effects().is_empty());
        }
    }

    #[test]
    fn hook_attention_can_mark_live_node_and_preserves_signal() {
        let sink = RecordingSink::with_status(SessionStatus::Running);
        let detail = HookSignalDetail {
            provider: Some("grok".into()),
            provider_event: Some("Notification".into()),
            kind: Some(LifecycleKind::QuestionRequested),
            ..HookSignalDetail::default()
        };
        on_attention_with_signal(&sink, 7, None, &detail).unwrap();
        assert_eq!(sink.status(), Some(SessionStatus::AwaitingInput));
        assert_eq!(sink.attention_needed(), vec![7]);
        assert_eq!(
            sink.lifecycle_changed()[0].kind,
            LifecycleKind::QuestionRequested
        );
    }

    #[test]
    fn completed_and_background_events_do_not_repeat_stale_semantic_attention() {
        let detail = HookSignalDetail {
            semantic_turn: Some(SemanticTurnPayload {
                node_id: 7,
                kind: SemanticTurnKind::PermissionRequest,
                description: "old permission prompt".into(),
            }),
            ..HookSignalDetail::default()
        };
        let sink = RecordingSink::with_status(SessionStatus::AwaitingInput);
        on_turn_completed(&sink, 7, &detail).unwrap();
        on_background_running(&sink, 7, &detail).unwrap();
        assert_eq!(sink.attention_cleared(), vec![7, 7]);
        for event in sink.lifecycle_changed() {
            assert_eq!(event.semantic_turn, None);
        }
    }

    #[test]
    fn on_attention_with_detail_emits_permission_requested_for_permission_turn() {
        let sink = RecordingSink::new();
        let turn = SemanticTurnPayload {
            node_id: 7,
            kind: SemanticTurnKind::PermissionRequest,
            description: "Allow edit: src/lib/auth.ts".into(),
        };
        on_attention_with_detail(&sink, 7, Some(turn)).unwrap();
        let events = sink.lifecycle_changed();
        assert_eq!(events.len(), 1);
        assert_eq!(events[0].kind, LifecycleKind::PermissionRequested);
        assert_eq!(events[0].status, SessionStatus::AwaitingInput);
        assert_eq!(
            events[0].semantic_turn.as_ref().map(|t| t.kind),
            Some(SemanticTurnKind::PermissionRequest)
        );
    }

    #[test]
    fn on_idle_emits_process_idle() {
        let sink = RecordingSink::new();
        on_idle(&sink, 7).unwrap();
        assert_eq!(*sink.writes(), vec![(7, SessionStatus::Idle)]);
        let events = sink.lifecycle_changed();
        assert_eq!(events.len(), 1);
        assert_eq!(events[0].kind, LifecycleKind::ProcessIdle);
    }

    #[test]
    fn on_error_emits_error_lifecycle() {
        let sink = RecordingSink::new();
        on_error(&sink, 7).unwrap();
        let events = sink.lifecycle_changed();
        assert_eq!(events.len(), 1);
        assert_eq!(events[0].kind, LifecycleKind::Error);
        assert_eq!(events[0].status, SessionStatus::Error);
    }

    /// A failed spawn must say *why*. The generic "agent process error"
    /// fallback leaves the user with a red node and no cause — the reason
    /// was in the spawn error and nowhere else.
    #[test]
    fn on_spawn_failed_carries_the_reason_into_the_lifecycle_message() {
        let sink = RecordingSink::new();
        on_spawn_failed(
            &sink,
            5814,
            "F:\\src\\pixelpath is marked as a bare repository (core.bare=true in its Git config)",
        )
        .unwrap();
        let events = sink.lifecycle_changed();
        assert_eq!(events.len(), 1);
        assert_eq!(events[0].kind, LifecycleKind::Error);
        assert_eq!(events[0].status, SessionStatus::Error);
        assert_eq!(
            events[0].message.as_deref(),
            Some("F:\\src\\pixelpath is marked as a bare repository (core.bare=true in its Git config)"),
            "the persisted snapshot must carry the reason, not the generic fallback"
        );
    }

    #[test]
    fn on_spawn_failed_persists_error_on_an_idle_node() {
        let _db = crate::db::test_support::isolated();
        let node = seed_node("idle");
        on_spawn_failed(&DbOnlySink, node, "pty failed").unwrap();
        let stored = crate::db::get_agent_node_by_id(node).unwrap();
        assert_eq!(
            stored.status,
            SessionStatus::Error,
            "a failed spawn must leave the row Error, not idle"
        );
        assert_eq!(
            stored.lifecycle.as_ref().and_then(|l| l.message.as_deref()),
            Some("pty failed"),
            "the persisted snapshot must carry the failure reason"
        );
    }

    #[test]
    fn on_resume_failed_writes_error_with_forbidden_set_and_emits_resume_failed() {
        let sink = RecordingSink::new();
        on_resume_failed(&sink, 7, "session expired").unwrap();
        let w = sink.writes_unless();
        assert_eq!(w.len(), 1);
        assert_eq!(w[0].0, 7);
        assert_eq!(w[0].1, SessionStatus::Error);
        assert_eq!(
            w[0].2.as_slice(),
            FORBIDDEN_TERMINAL,
            "early-exit must not resurrect a terminal node (#654)"
        );
        assert_eq!(
            *sink.resume_failed(),
            vec![(7, "session expired".to_string())],
            "early exit must emit resume-failed exactly once with the given reason"
        );
        let events = sink.lifecycle_changed();
        assert_eq!(
            events.len(),
            1,
            "clients render status from agent-lifecycle; without it the node stays on Starting"
        );
        assert_eq!(events[0].kind, LifecycleKind::Error);
        assert_eq!(events[0].status, SessionStatus::Error);
        assert_eq!(events[0].message.as_deref(), Some("session expired"));
    }

    #[test]
    fn on_resume_failed_leaves_a_terminal_node_alone_but_still_reports_the_attempt() {
        let sink = RecordingSink::with_status(SessionStatus::Archived);
        on_resume_failed(&sink, 7, "session expired").unwrap();
        assert_eq!(sink.status(), Some(SessionStatus::Archived));
        assert!(sink.lifecycle_changed().is_empty());
        assert_eq!(sink.resume_failed().len(), 1);
    }

    /// Issue #2137 — the give-up transition must write the terminal `Lost`
    /// status (so neither the frontend's idle-keyed auto-spawn nor the stale
    /// kill at spawn step 2 can relaunch the node), report the reason on both
    /// transports, and still escalate a recovery `Error` — which is why this
    /// transition fences only `Archived` rather than the usual terminal set.
    #[test]
    fn on_resume_exhausted_escalates_to_terminal_lost_with_a_reason() {
        let sink = RecordingSink::with_status(SessionStatus::Error);
        on_resume_exhausted(&sink, 7, "session was never saved").unwrap();
        assert_eq!(sink.status(), Some(SessionStatus::Lost));
        let events = sink.lifecycle_changed();
        assert_eq!(events.len(), 1);
        assert_eq!(events[0].status, SessionStatus::Lost);
        assert_eq!(events[0].kind, LifecycleKind::Lost);
        assert_eq!(
            events[0].message.as_deref(),
            Some("session was never saved"),
            "the node's own affordances are where the user learns why it stopped relaunching"
        );
        assert_eq!(
            *sink.resume_failed(),
            vec![(7, "session was never saved".to_string())],
            "give-up reports on the toast channel too, from this one place"
        );
        assert_eq!(
            sink.writes_unless()[0].2.as_slice(),
            &[SessionStatus::Archived],
            "only Archived is fenced: FORBIDDEN_TERMINAL would block this very write"
        );
    }

    #[test]
    fn on_resume_exhausted_leaves_an_archived_node_archived() {
        let sink = RecordingSink::with_status(SessionStatus::Archived);
        on_resume_exhausted(&sink, 7, "session was never saved").unwrap();
        assert_eq!(sink.status(), Some(SessionStatus::Archived));
        assert!(
            sink.lifecycle_changed().is_empty(),
            "a rejected write must not broadcast a status change that did not happen"
        );
        assert!(
            sink.resume_failed().is_empty(),
            "the toast would claim this node was given up on when its status never changed"
        );
    }

    /// Issue #2137 — the `Idle` transition has to carry the identity it
    /// cleared, or the client's own copy of `cli_session_id` stays stale and
    /// keeps asking the backend to resume the id that was just discarded.
    #[test]
    fn on_pty_eof_clearing_session_announces_the_dropped_identity() {
        let sink = RecordingSink::new();
        on_pty_eof_clearing_session(&sink, 7, "fb718014-0440-4b74-99e2-6ee5e2fafb57").unwrap();
        assert_eq!(*sink.writes(), vec![(7, SessionStatus::Idle)]);
        let events = sink.lifecycle_changed();
        assert_eq!(events.len(), 1);
        assert_eq!(
            events[0].cleared_session_id.as_deref(),
            Some("fb718014-0440-4b74-99e2-6ee5e2fafb57"),
            "the client must learn which id to drop from its store copy"
        );
    }

    /// The ordinary clean EOF must leave identity claims out of the wire, so
    /// a client can tell "unchanged" from "cleared".
    #[test]
    fn a_plain_pty_eof_does_not_claim_an_identity_was_cleared() {
        let sink = RecordingSink::new();
        on_pty_eof(&sink, 7).unwrap();
        assert_eq!(sink.lifecycle_changed()[0].cleared_session_id, None);
    }

    #[test]
    fn on_attention_writes_awaiting_input_and_emits_attention_needed() {
        let sink = RecordingSink::new();
        on_attention(&sink, 7).unwrap();
        assert_eq!(sink.status(), Some(SessionStatus::AwaitingInput));
        let writes = sink.writes_unless();
        assert_eq!(writes.len(), 1);
        assert_eq!(writes[0].0, 7);
        assert_eq!(writes[0].1, SessionStatus::AwaitingInput);
        assert_eq!(writes[0].2.as_slice(), FORBIDDEN_TERMINAL);
        assert_eq!(*sink.attention_needed(), vec![7]);
        assert!(
            sink.attention_cleared().is_empty(),
            "attention mark must not also emit attention-cleared"
        );
        assert!(
            sink.resume_failed().is_empty(),
            "attention mark must not emit resume-failed"
        );
    }

    // The shell rule (issues #535 / #550): a plain terminal's Enter is shell
    // input, so submitting must not paint it "Running" on any input surface.

    #[test]
    fn on_user_submitted_resumes_an_agent_and_returns_the_stored_envelope() {
        let sink = RecordingSink::new();
        let payload = on_user_submitted(&sink, 7)
            .unwrap()
            .expect("a live row resumes");
        assert_eq!(payload.kind, LifecycleKind::WorkResumed);
        assert_eq!(sink.status(), Some(SessionStatus::Running));
        assert_eq!(*sink.attention_cleared(), vec![7]);
    }

    #[test]
    fn on_user_submitted_leaves_a_plain_terminal_alone() {
        let sink = RecordingSink::plain_terminal();
        assert!(on_user_submitted(&sink, 7).unwrap().is_none());
        assert_eq!(sink.status(), None);
        assert!(sink.writes().is_empty() && sink.writes_unless().is_empty());
        assert!(sink.attention_cleared().is_empty());
        assert!(sink.lifecycle_changed().is_empty());
    }

    #[test]
    fn on_user_submitted_does_not_revive_a_stopped_node() {
        let sink = RecordingSink::with_status(SessionStatus::Idle);
        assert!(on_user_submitted(&sink, 7).unwrap().is_none());
        assert_eq!(sink.status(), Some(SessionStatus::Idle));
    }

    #[test]
    fn only_the_terminal_harness_is_a_plain_terminal() {
        assert!(harness_is_plain_terminal("terminal"));
        // "minimax"/"kimi" are legacy ids that now resolve to the Anthropic
        // executor (still an LLM, still not plain-terminal).
        for id in ["anthropic", "minimax", "kimi", "agy", "opencode", "codex"] {
            assert!(!harness_is_plain_terminal(id), "{id:?} is an LLM harness");
        }
    }

    #[test]
    fn on_attention_cleared_writes_running_and_emits_attention_cleared() {
        let sink = RecordingSink::new();
        on_attention_cleared(&sink, 7).unwrap();
        assert_eq!(sink.status(), Some(SessionStatus::Running));
        assert_eq!(sink.lifecycle_changed()[0].kind, LifecycleKind::WorkResumed);
        assert_eq!(*sink.attention_cleared(), vec![7]);
        assert!(
            sink.attention_needed().is_empty(),
            "clearing attention must not emit attention-needed"
        );
    }

    #[test]
    fn on_error_writes_error_with_forbidden_set_and_emits_nothing() {
        let sink = RecordingSink::new();
        on_error(&sink, 7).unwrap();
        let w = sink.writes_unless();
        assert_eq!(w.len(), 1);
        assert_eq!(w[0].1, SessionStatus::Error);
        assert_eq!(w[0].2.as_slice(), FORBIDDEN_TERMINAL);
        assert!(sink.attention_needed().is_empty());
        assert!(sink.attention_cleared().is_empty());
        assert!(sink.resume_failed().is_empty());
    }

    #[test]
    fn on_created_writes_pending() {
        let sink = RecordingSink::new();
        on_created(&sink, 7).unwrap();
        assert_eq!(*sink.writes(), vec![(7, SessionStatus::Pending)]);
    }

    // recover_from_crash delegates to db::mark_running_nodes_suspended().
    // The DB sweep itself is pinned by `db::agent_node_tests.rs` — this
    // module only owns the wiring (and accepts the AppSessionLifecycleSink
    // for symmetry with the other transitions, even though the sweep
    // doesn't emit any events).
}
