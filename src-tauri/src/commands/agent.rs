//! Tauri command wrappers for agent spawn orchestration.
//!
//! After issue #1052 this module owns only the **spawn-orchestration** surface
//! (`spawn_agent`, `spawn_issue_agent`, `create_issue_node`, `create_pr_node`,
//! `spawn_handover_agent`, `auto_resume_agent_nodes`) +
//! the helpers that wrap their inputs (`validate_pr_spawn_inputs`) + the matching wire types.
//! The GitHub-issue / GitHub-PR prefill helpers (`format_issue_prefill`,
//! `format_pr_prefill`) used to live here; both were consolidated into
//! [`crate::agent::spawn::SpawnIntent::initial_prompt`] (issue #1180) so the
//! desktop draft, the background launch, and the Circuit worker all
//! derive from the same `SpawnIntent` instead of three divergent free
//! functions.
//!
//! The **process-lifecycle** home (`kill_agent` / `write_to_agent` /
//! `resize_agent` / `send_to_agent` / `is_agent_running` / `debug_*` /
//! `kill_all_sessions`) moved into `crate::agent::process`. The
//! **provider-menu** derivation (`available_providers` / `list_providers` plus
//! the unit tests pinning `compose_provider_menu`, `order_providers`, etc.)
//! moved into `crate::agent::provider_menu`. The mobile HTTP route's
//! `use crate::agent::provider_menu::available_providers` import is the
//! single direct call site; no re-export lives here.

use crate::agent::session_lifecycle;
use crate::agent::spawn::{
    spawn_with_intent, IssueContext, PullRequestContext, SpawnIntent, SpawnOutcome, SpawnRequest,
    TerminalSize,
};
use crate::db;
use crate::diagnostics::ipc::IpcEmitter;
use crate::process_util::panic_message;
use futures_util::FutureExt;
use serde::{Deserialize, Serialize};
use std::panic::AssertUnwindSafe;
use tauri::{command, AppHandle};
use ts_rs::TS;

// Wire types — Tauri event payloads (issue #161)

/// Payload of the `node-created` Tauri event. Emitted by [`create_issue_node`]
/// after the `pending` row is committed, by the Circuit spawn path, and by
/// the HTTP-based E2E test server (`commands::test::handle_inject_test_output`'s
/// sibling). The frontend `agentNodeStore` refetches the node list on receipt
/// (issue #490 renamed this from `session-created`).
///
/// The wire key is `id` (single-field payload — issue #490 chose brevity over
/// parallelism with the `node_*` events).
///
/// Generated to `src/types/generated/NodeCreatedPayload.ts`; the TS half is
/// imported by `src/stores/agentNodeStore.ts`.
#[derive(Debug, Clone, Serialize, TS)]
#[ts(export, export_to = "NodeCreatedPayload.ts")]
pub struct NodeCreatedPayload {
    #[ts(as = "i32")]
    pub id: i64,
}

/// Payload of the `node-deleted` Tauri event. Emitted by the Agent Node delete
/// seam ([`crate::services::agent_node::delete`]) once its row is removed, for
/// every caller - including the Circuit worker's `CloseAgentNode` effect, which
/// previously deleted the row with no per-node signal and left the frontend
/// holding a ghost tab. The frontend drops the node and disposes its terminal.
///
/// Generated to `src/types/generated/NodeDeletedPayload.ts`; the TS half is
/// imported by `src/stores/agentNodeListeners.ts`.
#[derive(Debug, Clone, Serialize, TS)]
#[ts(export, export_to = "NodeDeletedPayload.ts")]
pub struct NodeDeletedPayload {
    #[ts(as = "i32")]
    pub node_id: i64,
}

/// Payload of the `node-spawn-completed` Tauri event. Emitted by
/// `start_node_background` when stage-2 (slow work, registers the process
/// with `PROCESS_REGISTRY`) finishes successfully. The frontend flips the
/// node from `pending` to `running`.
///
/// Generated to `src/types/generated/NodeSpawnCompletedPayload.ts`; the TS
/// half is imported by `src/stores/agentNodeStore.ts`.
#[derive(Debug, Clone, Serialize, TS)]
#[ts(export, export_to = "NodeSpawnCompletedPayload.ts")]
pub struct NodeSpawnCompletedPayload {
    #[ts(as = "i32")]
    pub node_id: i64,
}

/// Payload of the `node-spawn-failed` Tauri event. Emitted by
/// `start_node_background` when stage-2 fails (e.g. the PTY could not be
/// opened, the agent CLI rejected its argv). The backend updates the DB to
/// `Error` before emitting, so the listener mirrors it — unless the attempt
/// was deferred, which `node_failed` reports.
///
/// Generated to `src/types/generated/NodeSpawnFailedPayload.ts`; the TS half
/// is imported by `src/stores/agentNodeStore.ts`.
#[derive(Debug, Clone, Serialize, TS)]
#[ts(export, export_to = "NodeSpawnFailedPayload.ts")]
pub struct NodeSpawnFailedPayload {
    #[ts(as = "i32")]
    pub node_id: i64,
    pub error: String,
    /// Whether the attempt failed the node, as opposed to being deferred.
    ///
    /// A deferred attempt — the orchestrator left a `Suspended` node alone on
    /// purpose so the user's Resume / Regenerate affordances stay reachable
    /// — reports `false`: the node is not broken, so a client must not paint
    /// it red or raise an error toast for it. A node that was already in a
    /// terminal state keeps that state; the flag says the *attempt* failed,
    /// not that the row was rewritten.
    pub node_failed: bool,
}

// Provider listing — moved to crate::agent::provider_menu (issue #1052).
//
// The Spawn Menu composition (provider_info_for / provider_info_for_pairing /
// compose_provider_menu / order_providers / order_proxied_children /
// available_providers / list_providers) lives next to its unit tests in
// crate::agent::provider_menu. The mobile HTTP route imports
// `crate::agent::provider_menu::available_providers` directly — no re-export
// remains here.

// Spawn / resume

/// Wire-facing spawn intent for [`spawn_agent`]. Internally tagged so
/// resume vs first-turn prompt vs fresh boot cannot be sent together —
/// the previous `resume: Option<String>` + `prefill: Option<String>`
/// pair silently dropped the prompt whenever a session id was present.
///
/// This is a subset of [`SpawnIntent`]: Issue / PullRequest / Handover
/// stay on their dedicated commands. Generated to
/// `src/types/generated/SpawnAgentIntent.ts`.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq, TS)]
#[serde(tag = "type", rename_all = "snake_case")]
#[ts(export, export_to = "SpawnAgentIntent.ts")]
pub enum SpawnAgentIntent {
    Fresh,
    Resume,
    Loop { initial_prompt: String },
    Command { command: String },
}

impl SpawnAgentIntent {
    /// Map the IPC intent onto the orchestrator's [`SpawnIntent`].
    /// Whitespace-only `Loop` degrades to `Fresh` (no first turn).
    pub(crate) fn into_spawn_intent(self) -> SpawnIntent {
        match self {
            Self::Fresh => SpawnIntent::Fresh,
            Self::Resume => SpawnIntent::Resume {
                cause: crate::agent::spawn::ResumeCause::Explicit,
            },
            Self::Loop { initial_prompt } => {
                if initial_prompt.trim().is_empty() {
                    SpawnIntent::Fresh
                } else {
                    SpawnIntent::Loop { initial_prompt }
                }
            }
            Self::Command { command } => {
                if command.trim().is_empty() {
                    SpawnIntent::Fresh
                } else {
                    SpawnIntent::Command { command }
                }
            }
        }
    }
}

/// IPC payload for [`spawn_agent`]. The invoke object is
/// `{ request: SpawnAgentRequest }`; field names on the payload are
/// camelCase (`sessionId`, `provider`, `intent`, `rows`, `cols`).
///
/// Generated to `src/types/generated/SpawnAgentRequest.ts`.
#[derive(Debug, Clone, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export, export_to = "SpawnAgentRequest.ts")]
pub struct SpawnAgentRequest {
    #[ts(as = "i32")]
    pub session_id: i64,
    pub provider: String,
    pub intent: SpawnAgentIntent,
    #[serde(default)]
    pub rows: Option<u16>,
    #[serde(default)]
    pub cols: Option<u16>,
}

pub(crate) fn validate_startup_command(command: &str) -> Result<(), String> {
    if command.trim().is_empty() {
        return Err("Mesh commands cannot be empty".to_string());
    }
    if command.contains('\n') || command.contains('\r') {
        return Err("Mesh commands must be a single line".to_string());
    }
    Ok(())
}

/// Spawn a new agent for the given session. The `provider` argument is
/// resolved by the spawner from the persisted `AgentNode` row.
///
/// `request.intent` (issue #1413 review) is a tagged enum: `Loop` is
/// the first-turn prompt path (same verbatim-prefill intent the circuit
/// spawn-with-prompt path uses). Resume vs prompt vs fresh cannot be
/// combined on the wire.
#[command]
pub async fn spawn_agent(app: AppHandle, request: SpawnAgentRequest) -> Result<(), String> {
    if let SpawnAgentIntent::Command { command } = &request.intent {
        validate_startup_command(command)?;
    }
    let intent = request.intent.into_spawn_intent();
    let spawn_request = SpawnRequest::new(
        request.session_id,
        intent.clone(),
        TerminalSize {
            rows: request.rows.unwrap_or(24),
            cols: request.cols.unwrap_or(80),
        },
    );
    let spawn_request = if matches!(intent, SpawnIntent::Resume { .. }) {
        spawn_request.with_lifecycle_lease()
    } else {
        spawn_request
    };
    crate::agent::spawn::spawn_with_intent(&app, spawn_request)
        .await
        .map(|_| ())
}

/// Internal implementation shared by spawn_issue_agent and spawn_handover_agent.
/// Takes a pre-fetched `&Mesh` and intent-specific context. Node creation stays
/// in the agent-node service; process policy and prefill construction belong to
/// the spawn intent seam.
///
/// `initial_name` lets the caller seed the node with a meaningful name (e.g.
/// the issue-title slug for `spawn_issue_agent`); handover leaves it `None`
/// and falls back to a random default.
async fn spawn_new_agent_impl(
    app: &AppHandle,
    mesh: &crate::models::Mesh,
    intent: SpawnIntent,
    provider: Option<String>,
    source_issue: Option<i64>,
    initial_name: Option<String>,
) -> Result<crate::models::AgentNode, String> {
    let effective_provider = crate::preferences::resolve_default_provider(
        provider,
        mesh.default_provider.clone(),
        crate::preferences::default_provider(),
    );

    let branch = crate::commands::git::get_default_branch(mesh.path.clone()).await;

    // Issue #1658 step 5 — fold the mesh-lookup + branch + create dance into
    // `services::agent_node::create_blocking`, the single shared runner used
    // by both this helper and `http::routes::nodes::create`. We've already
    // awaited `branch` and resolved the provider here, so we hand both into
    // the helper as `branch_override = Some(&branch)` /
    // `provider = Some(&effective_provider)` — the helper does the mesh
    // lookup internally. A missing mesh is `MeshNotFound`, and this
    // command returns that error's display text.
    let mesh_id = mesh.id;
    let branch_str = branch.clone();
    let effective_provider_str = effective_provider.clone();
    let initial_prompt = intent.initial_prompt().map(|prompt| prompt.into_string());
    let node = crate::commands::run_blocking("spawn_new_agent_impl_create", move || {
        crate::services::agent_node::create_blocking(
            crate::services::agent_node::NodeCreateParams {
                mesh_id,
                // The runner reads the path from the mesh row it looks up.
                path: "",
                branch: &branch_str,
                provider: Some(&effective_provider_str),
                source_issue,
                source_pr: None,
                source_pr_pinned_sha: None,
                use_worktree_override: None,
                // Move `initial_name` into the closure so `as_deref()`
                // borrows from an owned `Option<String>`.
                name_override: initial_name.as_deref(),
                head_repo_owner: None,
                head_repo_clone_url: None,
                configuration: None,
                initial_prompt: initial_prompt.as_deref(),
                operation: None,
            },
            false, // pending — Idle matches the prior create(...) semantics
        )
        .map_err(|e| e.to_string())
    })
    .await?;

    let outcome = spawn_with_intent(
        app,
        SpawnRequest::new(node.id, intent, TerminalSize::default())
            .with_new_node_handover_cleanup(),
    )
    .await?;

    Ok(match outcome {
        SpawnOutcome::Started(node)
        | SpawnOutcome::AlreadyActive(node)
        | SpawnOutcome::Skipped(node) => node,
    })
}

/// Spawn an agent pre-filled with a pointer to a GitHub issue (URL + title hint).
///
/// We deliberately pass just the URL and title, not the full issue body. Shipping
/// a multi-KB markdown body through the Windows PowerShell `-EncodedCommand`
/// argv path is the worst-case input for that pipeline (backticks, code fences,
/// nested quotes) and was the main reason this flow was unreliable on Windows.
/// LLMs can read the URL themselves and they need the link anyway to cite the
/// issue in the closing PR.
///
/// Creating the node rejects a harness that cannot take an initial prompt.
/// A prompt that reaches spawn for a node that already exists is still
/// dropped, with a warning, when that harness does not support prefill.
#[command]
pub async fn spawn_issue_agent(
    app: AppHandle,
    mesh_id: i64,
    issue_number: i64,
    issue_title: String,
    provider: Option<String>,
) -> Result<crate::models::AgentNode, String> {
    let (mesh, owner, repo) = crate::commands::run_blocking("spawn_issue_agent_mesh", move || {
        let mesh = db::get_mesh_by_id(mesh_id).map_err(|e| e.to_string())?;
        let (owner, repo) = crate::services::github::repository::resolve_github_owner_repo(&mesh)
            .map_err(|e| format!("{} — cannot derive issue URL", e))?;
        Ok((mesh, owner, repo))
    })
    .await?;

    let intent = SpawnIntent::Issue(IssueContext {
        owner,
        repo,
        number: issue_number,
        title: issue_title.clone(),
        template: crate::preferences::issue_spawn_prompt(),
    });
    let initial_name = crate::session_naming::issue_node_name(issue_number, &issue_title);

    let node = spawn_new_agent_impl(
        &app,
        &mesh,
        intent,
        provider,
        Some(issue_number),
        Some(initial_name),
    )
    .await?;

    tracing::info!(
        "spawn_issue_agent: spawned node {} for issue #{}",
        node.id,
        issue_number
    );
    Ok(node)
}

// The prefill string handed to the agent on GitHub-issue spawn is owned by
// [`crate::agent::spawn::SpawnIntent::initial_prompt`] as of issue #1180 —
// this section used to host the `format_issue_prefill` helper that
// duplicated the logic. The single source of truth lives in
// `agent::spawn::intent` and is reached via
// `SpawnIntent::Issue(context).initial_prompt()` everywhere (desktop draft,
// background launch, Circuit worker).

// Two-stage issue spawn (fast stage-1 + background stage-2)
//
// These two commands split the original `spawn_issue_agent` into a fast DB
// write and a slow background task. The intent is to remove the 5-10s lag
// between clicking "Spawn" in the GitHub Issues dialog and the modal
// closing: the desktop frontend calls `create_issue_node` (which only
// touches the DB) and immediately closes the modal, then fires
// `start_node_background` (which does the slow git/worktree/PTY work)
// without awaiting. The mobile issue and PR spawn routes use the same
// fast path, so a phone is not held for the worktree/PTY work either.

/// A new agent node draft returned from the fast stage-1 spawn command.
/// The frontend holds onto `prefill` and passes it back to
/// `start_node_background` (no DB round-trip for the prefill — it's
/// transient and <500 bytes).
///
/// Generated to src/types/generated/IssueNodeDraft.ts (issue #404). The
/// `#[serde(flatten)]` + `#[ts(flatten)]` pair makes the wire shape the
/// flat merge of `AgentNode` + `prefill`, matching the hand-typed
/// `interface IssueNodeDraft extends AgentNode` the wrapper used to carry.
#[derive(Debug, Clone, Serialize, Deserialize, TS)]
#[ts(export, export_to = "IssueNodeDraft.ts")]
pub struct IssueNodeDraft {
    #[serde(flatten)]
    #[ts(flatten)]
    pub node: crate::models::AgentNode,
    pub prefill: String,
}

// Detached-spawn wrapper (issue #1700 — silent fire-and-forget swallowed
// `SpawnOutcome::Skipped` / `AlreadyActive` and panics, leaving nodes stuck on
// `pending` forever — and `AgentReviewButton` had no way to start a circuit
// even when the process was alive).
//
// `spawn_with_intent`'s synchronous return path already writes the DB and
// emits `node-spawn-completed` / `node-spawn-failed` for the
// `Started` / `Err` cases (`agent::spawn::orchestrator::spawn_agent_inner`,
// lines 305-336). The remaining silent paths — every `SpawnOutcome::Skipped`
// short-circuit and `SpawnOutcome::AlreadyActive`, plus any panic that
// escapes the future before the orchestrator's match — funnel through
// [`classify_spawn_outcome`] / [`dispatch_spawn_outcome`] /
// [`dispatch_spawn_panic`] so the row never stays `pending` past one spawn
// attempt and the frontend `agentNodeStore` always observes a terminal
// event.

/// Per-outcome decision returned by [`classify_spawn_outcome`]. The wrappers
/// [`dispatch_spawn_outcome`] / [`dispatch_spawn_panic`] materialise it into
/// session-lifecycle writes + `node-spawn-completed` /
/// `node-spawn-failed` events.
#[derive(Debug, PartialEq, Eq)]
pub(crate) enum SpawnDispatchAction {
    /// Orchestrator already emitted `node-spawn-completed`. No-op.
    AlreadyCompleted,
    /// `is_agent_already_running` returned true at the orchestrator's guard
    /// (`orchestrator.rs:254-256`), so a PTY reader is registered for the
    /// node but no event was emitted. Reconcile DB + frontend to `Running`.
    ReconcileAlreadyActive,
    /// Orchestrator returned `SpawnOutcome::Skipped` without firing any
    /// event (`orchestrator.rs:151, 161, 170, 208`). Surface the skip as a
    /// user-facing failure so the row doesn't stay stuck on `pending`.
    ReportSkipped,
    /// Orchestrator already wrote Error + emitted `node-spawn-failed`.
    /// No-op (the `Err` branch fires `tracing::error` for log fidelity).
    AlreadyReportedFailure,
}

/// Pure classification of `spawn_with_intent`'s return value into the
/// dispatch action the detached wrapper needs to take. Tested exhaustively
/// in [`tests::classify_spawn_outcome_*`].
pub(crate) fn classify_spawn_outcome(
    outcome: &Result<SpawnOutcome, String>,
) -> SpawnDispatchAction {
    match outcome {
        Ok(SpawnOutcome::Started(_)) => SpawnDispatchAction::AlreadyCompleted,
        Ok(SpawnOutcome::AlreadyActive(_)) => SpawnDispatchAction::ReconcileAlreadyActive,
        Ok(SpawnOutcome::Skipped(_)) => SpawnDispatchAction::ReportSkipped,
        Err(_) => SpawnDispatchAction::AlreadyReportedFailure,
    }
}

/// Report a spawn failure: the flag the UI needs and the message it shows.
///
/// Three outcomes, three different answers — and the error case must not be
/// collapsed into the deferral case:
///
/// - [`session_lifecycle::PendingFailure::Failed`] — the row was `Pending`
///   and is now `Error`: a real failure, reported as one.
/// - [`session_lifecycle::PendingFailure::Deferred`] — the row was left
///   recoverable on purpose: not a failure, so the UI stays quiet.
/// - `Err` — the status lookup or the lifecycle write itself failed. The
///   row's state is unknown and the node may still be stuck on `pending`, so
///   this is reported as a failure: a client that read it as a deferral
///   would leave the user with a stuck node and no explanation.
fn spawn_failure_report(
    outcome: Result<session_lifecycle::PendingFailure, String>,
    reason: &str,
) -> (bool, String) {
    match outcome {
        Ok(session_lifecycle::PendingFailure::Failed) => (true, reason.to_string()),
        Ok(session_lifecycle::PendingFailure::Deferred) => (false, reason.to_string()),
        Err(error) => {
            tracing::error!("create_*_node: the spawn failure could not be recorded: {error}");
            (true, unrecorded_failure(reason, &error))
        }
    }
}

/// The message for a failure the lifecycle record could not carry.
pub(crate) fn unrecorded_failure(reason: &str, error: &str) -> String {
    format!("{reason} (the failure could not be recorded: {error})")
}

/// Materialise a [`SpawnDispatchAction`] into session-lifecycle writes +
/// `node-spawn-completed` / `node-spawn-failed` Tauri events. Mirrors the
/// synchronous success / failure branches in
/// `agent::spawn::orchestrator::spawn_agent_inner` (lines 305-336) so the
/// frontend `agentNodeStore` always receives a terminal event for the
/// `create_*_node` flows.
pub(crate) fn dispatch_spawn_outcome(
    app: &AppHandle,
    node_id: i64,
    outcome: Result<SpawnOutcome, String>,
) {
    let sink = session_lifecycle::AppSessionLifecycleSink { app };
    match classify_spawn_outcome(&outcome) {
        SpawnDispatchAction::AlreadyCompleted => {}
        SpawnDispatchAction::ReconcileAlreadyActive => {
            tracing::warn!(
                "create_*_node: node {node_id} already had a live agent process; reconciling UI"
            );
            // `on_already_active` writes `Pending → Running` (or whatever
            // non-terminal state the row is in) — unlike `on_spawn_complete`
            // it doesn't gate on a prior `Spawning` write that never
            // happened for this row. Without this the row would stay
            // `Pending` and the frontend refetch would ping-pong the badge
            // back to "Starting…" (issue #1700 review feedback).
            let _ = session_lifecycle::on_already_active(&sink, node_id);
            let _ = app.emit_ipc(
                "node-spawn-completed",
                NodeSpawnCompletedPayload { node_id },
            );
        }
        SpawnDispatchAction::ReportSkipped => {
            tracing::error!("create_*_node: node {node_id} spawn skipped before process launch");
            // `on_error_if_pending` writes `Error` only when the row is
            // still `Pending`; a `Suspended` row (orchestrator's
            // intentional leave-alone for Resume / Regenerate affordances
            // per orchestrator.rs:117-122) is preserved verbatim. The
            // `node-spawn-failed` event fires unconditionally so the UI
            // can still surface that this attempt was deferred, and it
            // says whether the node was actually marked failed.
            //
            // The message names no cause: `SpawnOutcome::Skipped` covers
            // several (lease contention, a cleanup generation owning the
            // node, a startup resume the orchestrator declined), and the
            // variant carries no cause of its own.
            let reason = "spawn skipped before process launch";
            let (node_failed, error) = spawn_failure_report(
                session_lifecycle::on_error_if_pending(&sink, node_id, reason),
                reason,
            );
            let _ = app.emit_ipc(
                "node-spawn-failed",
                NodeSpawnFailedPayload {
                    node_id,
                    error,
                    node_failed,
                },
            );
        }
        SpawnDispatchAction::AlreadyReportedFailure => {
            if let Err(error) = &outcome {
                tracing::error!(
                    "create_*_node: node {node_id} spawn returned Err (event already emitted by orchestrator): {error}"
                );
            }
        }
    }
}

/// Convert a panic that escaped the spawn future into a user-visible Error
/// so the DB row never stays stuck on `pending`. Called from the
/// detached-task wrapper [`run_detached_spawn`].
pub(crate) fn dispatch_spawn_panic(app: &AppHandle, node_id: i64, panic_msg: String) {
    tracing::error!("create_*_node: node {node_id} spawn future panicked: {panic_msg}");
    let sink = session_lifecycle::AppSessionLifecycleSink { app };
    let reason = format!("spawn panicked: {panic_msg}");
    // A lifecycle write that fails leaves the row where it was — `pending` —
    // so the reason says the failure could not be recorded. The event still
    // reports a failure: the node did not start either way.
    let error = match session_lifecycle::on_spawn_failed(&sink, node_id, &reason) {
        Ok(()) => reason,
        Err(error) => {
            tracing::error!(
                "create_*_node: node {node_id} panic failure could not be recorded: {error}"
            );
            unrecorded_failure(&reason, &error)
        }
    };
    let _ = app.emit_ipc(
        "node-spawn-failed",
        NodeSpawnFailedPayload {
            node_id,
            error,
            node_failed: true,
        },
    );
}

/// Run `spawn_with_intent` inside `catch_unwind`, then dispatch its outcome
/// (or the captured panic) to the session-lifecycle sink + Tauri events.
/// Replaces the bare `tauri::async_runtime::spawn(...).await` blocks in
/// `create_issue_node` / `create_pr_node`, both of which used to swallow
/// `SpawnOutcome::Skipped` / `AlreadyActive` and panic paths — leaving the
/// node stuck on `pending` forever (issue #1700).
pub(crate) async fn run_detached_spawn(app: AppHandle, request: SpawnRequest) {
    // `SpawnRequest::node_id` IS the agent-node id — the request is
    // always built from the freshly-created row (create_issue_node /
    // create_pr_node) so passing both fields would just be a desync
    // waiting to happen. Read it from the request once and reuse.
    let node_id = request.node_id;
    let result = AssertUnwindSafe(spawn_with_intent(&app, request))
        .catch_unwind()
        .await;
    match result {
        Ok(outcome) => dispatch_spawn_outcome(&app, node_id, outcome),
        Err(payload) => {
            let msg = panic_message(&payload);
            dispatch_spawn_panic(&app, node_id, msg.to_string());
        }
    }
}

/// Fast acceptance of a GitHub-issue spawn. The row is committed and returned
/// immediately; the same backend intent seam owns the slow worktree/PTY launch
/// and emits the completion/failure event.
#[command]
pub fn create_issue_node(
    app: AppHandle,
    mesh_id: i64,
    issue_number: i64,
    issue_title: String,
    provider: Option<String>,
    configuration_id: Option<String>,
    login_id: Option<String>,
) -> Result<IssueNodeDraft, String> {
    let store = crate::preferences::default_store();
    let (draft, intent) = create_issue_node_impl_with(
        store.as_ref(),
        mesh_id,
        issue_number,
        issue_title,
        provider,
        configuration_id,
        login_id,
    )?;

    let _ = app.emit_ipc("node-created", NodeCreatedPayload { id: draft.node.id });
    let app_for_spawn = app.clone();
    // Detached task: the previous bare `if let Err(...)` wrapper silently
    // dropped every `SpawnOutcome::Skipped` / `AlreadyActive` and any panic
    // that escaped the future — leaving the row stuck on `pending` until the
    // user restarted the app (issue #1700). `run_detached_spawn` routes all
    // four outcomes + panic through session-lifecycle + Tauri events so the
    // DB and the frontend `agentNodeStore` both observe a terminal state.
    tauri::async_runtime::spawn(run_detached_spawn(
        app_for_spawn,
        SpawnRequest::new(draft.node.id, intent, TerminalSize::default()),
    ));

    tracing::info!(
        "create_issue_node: accepted pending node {} for issue #{} on mesh {}",
        draft.node.id,
        issue_number,
        mesh_id
    );

    Ok(draft)
}

/// The issue-spawn runner against an explicit store.
///
/// The caller owns the store, so the launch selection and the saved
/// configuration this node resolves are the ones the caller set up
/// (issue #1482).
#[cfg(test)]
// allow-test-in-production: the sibling suites own a store and pass it in.
pub(crate) fn create_issue_node_impl_from(
    store: &crate::preferences::PreferencesStore,
    mesh_id: i64,
    issue_number: i64,
    issue_title: String,
    provider: Option<String>,
    configuration_id: Option<String>,
) -> Result<(IssueNodeDraft, SpawnIntent), String> {
    create_issue_node_impl_with(
        Some(store),
        mesh_id,
        issue_number,
        issue_title,
        provider,
        configuration_id,
        None,
    )
}

/// The body, over the store the caller resolved.
fn create_issue_node_impl_with(
    store: Option<&crate::preferences::PreferencesStore>,
    mesh_id: i64,
    issue_number: i64,
    issue_title: String,
    provider: Option<String>,
    configuration_id: Option<String>,
    login_id: Option<String>,
) -> Result<(IssueNodeDraft, SpawnIntent), String> {
    let mesh = db::get_mesh_by_id(mesh_id).map_err(|e| e.to_string())?;
    let (owner, repo) = crate::services::github::repository::resolve_github_owner_repo(&mesh)
        .map_err(|e| format!("{} — cannot derive issue URL", e))?;
    let intent = SpawnIntent::Issue(IssueContext {
        owner,
        repo,
        number: issue_number,
        title: issue_title.clone(),
        template: store.and_then(|store| store.issue_spawn_prompt()),
    });
    // Issue #1180 — `initial_prompt()` is the single source of truth for
    // the GitHub-issue prefill; the same intent is then passed to
    // `spawn_with_intent` below so the background launch gets a
    // byte-identical string. `Issue(...)` always has a prompt, so
    // `unwrap_or_default()` is unreachable in practice but kept as a
    // defensive fallback matching the wire-shape contract.
    // The custom template (if any) was resolved once above and travels
    // inside the intent, so this render and the background launch below
    // cannot diverge.
    let prefill = intent
        .initial_prompt()
        .map(|p| p.into_string())
        .unwrap_or_default();
    // Issue #111: seed the node with a `gh{N}-{slug}` name (mirrors
    // `spawn_issue_agent` so the desktop modal and mobile route produce
    // identical names).
    let initial_name = crate::session_naming::issue_node_name(issue_number, &issue_title);

    let effective_provider = crate::preferences::resolve_default_provider(
        provider,
        mesh.default_provider.clone(),
        store.and_then(|store| store.default_provider()),
    );
    // Issue #1658 step 5 — the mesh-lookup + branch + create_pending trio
    // is now a single shared runner. `pending: true` lands the row in
    // [`SessionStatus::Pending`] (the desktop two-stage stage-1 contract).
    //
    // Review-round-2 simplification (Finding #5): the previous
    // version computed `branch` here and forwarded `Some(&branch)`
    // to the helper, duplicating the helper's own
    // `get_default_branch_blocking` resolution. `branch` was a
    // single-use local. Passing `branch_override = None` lets the
    // helper own the resolution — one git lookup per call instead
    // of two — and `branch` becomes dead code that's been
    // removed.
    let configuration = crate::preferences::spawn_configurations::resolve_menu_selection_from(
        store,
        &effective_provider,
        configuration_id.as_deref(),
        login_id.as_deref(),
    )?;
    let params = crate::services::agent_node::NodeCreateParams {
        mesh_id: mesh.id,
        // The runner reads the path from the mesh row it looks up.
        path: "",
        // branch_override = none — the helper owns the resolution.
        branch: "",
        provider: Some(&effective_provider),
        source_issue: Some(issue_number),
        source_pr: None,
        source_pr_pinned_sha: None,
        use_worktree_override: None, // falls back to mesh default
        name_override: Some(&initial_name),
        head_repo_owner: None,
        head_repo_clone_url: None,
        configuration: configuration.as_ref(),
        initial_prompt: Some(prefill.as_str()),
        operation: None,
    };
    let node = match store {
        Some(store) => crate::services::agent_node::create_blocking_configured_from(
            store, params,
            true, // pending — Pending matches the prior create_pending(...) semantics
        ),
        None => crate::services::agent_node::create_blocking_configured(
            params,
            true, // pending — Pending matches the prior create_pending(...) semantics
        ),
    }
    .map_err(|e| e.to_string())?
    .node;

    Ok((IssueNodeDraft { node, prefill }, intent))
}

// Two-stage PR spawn (fast stage-1 + background stage-2) — issue #420
//
// Mirror of the issue-spawn two-stage flow above. Spawns an agent that
// checks out the PR's head branch and starts reviewing or iterating on it.
// The worktree is created off `origin/<head_ref>` rather than the mesh's
// `base_ref`, so the agent lands on the same commits the PR is built from.
// Reuses `IssueNodeDraft` for the return type (the wire shape is the same:
// flattened `AgentNode` + `prefill`); the PR-spawn flow only diverges in
// the *row* (`source_pr` is set, `branch` is the head ref) and in stage-2's
// `git fetch origin <head_ref>` worktree adoption.

// The prefill string handed to the agent on PR spawn is owned by
// [`crate::agent::spawn::SpawnIntent::initial_prompt`] as of issue #1180 —
// this section used to host the `format_pr_prefill` helper that duplicated
// the logic. The single source of truth lives in `agent::spawn::intent` and
// is reached via `SpawnIntent::PullRequest(context).initial_prompt()`
// everywhere (desktop draft, background launch).

/// Validate and normalise the inputs to a PR-spawn request.
///
/// Two independent rejections (issue #471):
///
/// 1. **Fork-info completeness** — `head_repo_owner` and `head_repo_clone_url`
///    must both be present or both absent. A fork PR with only one is
///    unfixable from the spawn path: stage-2 needs the clone URL to register
///    `git remote add fork-<login>` and the owner login for the remote alias.
///    (The original #420 gate rejected ALL fork PRs by checking
///    `head_ref.is_empty()`; that was correct at the time because the wire
///    shape didn't carry fork info. Issue #443 added fork-info fields and the
///    "fork info present" XOR check replaced it.)
///
/// 2. **Empty `head_ref`** — unconditionally rejected. Stage-2
///    (`spawn_agent_inner`) reads `node.branch` (= `head_ref`) to check out
///    the PR's commits; an empty branch lands on the mesh's `base_ref` or
///    fails outright, giving the user a wrong-commit agent with no signal.
///    This is independent of fork info: a request with `head_ref=""` AND
///    populated fork fields (e.g. a stale `head` object from a previously
///    rendered fork row) must also be rejected.
///
/// Surrounding whitespace on every input is trimmed:
/// - `head_ref`: trimmed and returned — a padded `" feat/x "` lands on
///   `node.branch` as `"feat/x"` so stage-2's `git fetch origin <ref>`
///   matches the real ref. Without this, a whitespace-padded `head_ref`
///   passes the empty check but `git checkout` fails on the persisted
///   branch.
/// - fork-info strings: trimmed and the empty-after-trim case collapses
///   to `None` so `Some(" alice ")` and `Some("alice")` reach the service
///   layer as identical values; `Some(" ")` collapses to `None` (no fork
///   info).
///
/// Returns the cleaned `(head_ref, head_repo_owner, head_repo_clone_url)`
/// triple on success so the caller can forward them without re-trimming.
/// Pure function — unit-tested exhaustively against the truth table in
/// `commands::agent_tests`.
pub(crate) fn validate_pr_spawn_inputs(
    head_ref: &str,
    head_repo_owner: Option<String>,
    head_repo_clone_url: Option<String>,
) -> Result<(String, Option<String>, Option<String>), String> {
    let head_ref = head_ref.trim().to_string();
    let head_repo_owner = head_repo_owner
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string);
    let head_repo_clone_url = head_repo_clone_url
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string);

    if (head_repo_owner.is_some()) ^ (head_repo_clone_url.is_some()) {
        return Err(
            "PR's fork info is incomplete (head_repo_owner and head_repo_clone_url \
             must both be present, or both absent). Reload the PR list and retry."
                .to_string(),
        );
    }

    if head_ref.is_empty() {
        return Err("PR's head_ref is required (got an empty value). \
             Reload the PR list so the panel can re-fetch the head branch, \
             then retry the spawn."
            .to_string());
    }

    Ok((head_ref, head_repo_owner, head_repo_clone_url))
}

#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CreatePrNodeRequest {
    pub mesh_id: i64,
    pub pr_number: i64,
    pub pr_title: String,
    pub head_ref: String,
    pub head_sha: String,
    /// Every optional field defaults, which is what Tauri's own per-key
    /// extraction does for an `Option` parameter whose key the caller
    /// omitted (`createPrNode` in `src/lib/tauri.ts` sends `?? null`
    /// optionals, but an absent key must still mean `None`).
    #[serde(default)]
    pub provider: Option<String>,
    #[serde(default)]
    pub head_repo_owner: Option<String>,
    #[serde(default)]
    pub head_repo_clone_url: Option<String>,
    #[serde(default)]
    pub configuration_id: Option<String>,
    #[serde(default)]
    pub login_id: Option<String>,
    #[serde(default)]
    pub confirm_shared_branch: Option<bool>,
    /// `true` spawns a *reviewer sibling* for the PR (the PR pill's "Spawn
    /// reviewer agent" row). Same intent and head pinning as the implementation
    /// spawn, but named distinctly — see the naming block in the body, and
    /// `git::worktree::provision_for_spawn` for why a shared worktree name is
    /// destructive rather than merely inconvenient. On a Root-Node mesh
    /// (`use_worktree = false`) there is no worktree to separate, so the
    /// distinct name only keeps the two rows distinguishable. `None`/`false` is
    /// the Pull Requests probe's `+` behaviour, byte-for-byte unchanged.
    #[serde(default)]
    pub reviewer: Option<bool>,
}

/// Fast stage-1 of the PR-spawn flow. Creates a `Pending` agent node row
/// with the originating PR number stamped on `source_pr` and the PR's head
/// ref stored in `branch`. The caller is expected to invoke
/// `start_node_background` to do the slow work (git fetch the head ref +
/// worktree create + PTY spawn), which in turn uses `source_pr` to override
/// the worktree's `base_ref` so the agent lands on the PR's actual commits
/// instead of the mesh's base ref.
///
/// Fork PRs are supported (issue #443, follow-up to #36). When the PR's
/// `head_repo_owner` differs from the mesh's destination owner, the spawn
/// path adds the fork as a remote (`fork-<login>`) and fetches the head
/// ref from it instead of `origin`. The owner / clone URL are recorded on
/// the node row so the stage-2 work has them without an extra round-trip.
///
/// Still refuses a fork PR whose fork info is missing (an old frontend or a
/// partial API response) — without the clone URL we can't register the
/// remote, and silently spawning on the mesh's `base_ref` would land the
/// agent on the wrong commits.
///
/// Returns the same `IssueNodeDraft` wire shape as `create_issue_node`; the
/// frontend reuses the generated `IssueNodeDraft.ts` import (the structure
/// is identical: flattened `AgentNode` + `prefill`).
///
/// Thin Tauri wrapper — all logic lives in [`create_pr_node_impl`], which is
/// `pub(crate)` so unit tests can exercise the gate + DB + name/prefill
/// + provider-resolution seams without a Tauri `AppHandle` (which is only
/// needed to emit the `node-created` event here). Mirrors the
/// `validate_pr_spawn_inputs` extraction in #471 — same pattern: a pure
/// inner function is testable in isolation, the `#[command]` macro wraps it
/// with the AppHandle-bound event emission.
/// The `create_pr_node` invoke payload. Tauri IPC commands carry every
/// primitive as a separate wire parameter, so this stays flat on the wire
/// (issue #2449) and is read in one piece through `WirePayload` rather than
/// collapsing into a nested payload parameter.
#[command]
pub fn create_pr_node(
    app: tauri::AppHandle,
    payload: crate::commands::wire_payload::WirePayload<CreatePrNodeRequest>,
) -> Result<IssueNodeDraft, String> {
    create_pr_node_for_request(app, payload.into_inner())
}

/// The body of [`create_pr_node`] behind the transport wrapper, so an
/// in-process caller (`http/routes/pr.rs`, which already holds the request
/// fields) does not have to construct a `WirePayload` to reach it.
pub fn create_pr_node_for_request(
    app: tauri::AppHandle,
    request: CreatePrNodeRequest,
) -> Result<IssueNodeDraft, String> {
    // Issue #1180 — the impl now returns the `SpawnIntent::PullRequest`
    // it built (owner/repo resolved from the mesh + the supplied
    // pr_number/pr_title). The wrapper reuses that single intent for
    // `spawn_with_intent` so the desktop draft, the background launch,
    // and the (future) marker derivation all agree on byte-identical
    // prefill text. Previously the wrapper re-built the intent here
    // and the impl called `format_pr_prefill` independently — a silent
    // drift waiting to happen.
    let (draft, intent) = create_pr_node_impl_configured(request)?;
    let _ = app.emit_ipc("node-created", NodeCreatedPayload { id: draft.node.id });

    let app_for_spawn = app.clone();
    // See `create_issue_node` for the rationale — `run_detached_spawn` handles
    // every silent outcome (`Skipped`, `AlreadyActive`, panic) so the row
    // never stays stuck on `pending`.
    tauri::async_runtime::spawn(run_detached_spawn(
        app_for_spawn,
        SpawnRequest::new(draft.node.id, intent, TerminalSize::default()),
    ));

    Ok(draft)
}

/// Inner implementation of [`create_pr_node`] — see that function's doc
/// comment for the high-level overview. Exposed as `pub(crate)` so the
/// integration tests in `mod tests` can pin the seams (gate, mesh lookup,
/// name+prefill wiring, provider resolution, SHA exact-pinning) without
/// needing a Tauri `AppHandle`. Side effects limited to the DB write
/// (`create_pending_with_source_pr_fork`) and a `tracing::info!` log —
/// the `node-created` Tauri event is the only AppHandle-bound concern,
/// and it stays in the command wrapper.
///
/// Returns the `(draft, intent)` pair so the wrapper can hand the
/// **same** `SpawnIntent` to [`spawn_with_intent`] (issue #1180). The
/// intent is built once from `(owner, repo, pr_number)` (with `pr_title`
/// used solely for session naming via `pr_node_name`) and
/// the prefill surfaced on the desktop draft comes from
/// [`SpawnIntent::initial_prompt`] — the single source of truth shared
/// with the background launch path and the Circuit worker.
#[cfg(test)]
// allow-test-in-production: existing shared wrapper preserves legacy defaults for sibling spawn suites.
pub(crate) fn create_pr_node_impl(
    request: CreatePrNodeRequest,
) -> Result<(IssueNodeDraft, SpawnIntent), String> {
    create_pr_node_impl_configured(CreatePrNodeRequest {
        configuration_id: None,
        login_id: None,
        reviewer: None,
        ..request
    })
}

/// [`create_pr_node_impl`] against an explicit store.
///
/// The caller owns the store, so the launch selection and the saved
/// configuration this node resolves are the ones the caller set up
/// (issue #1482).
#[cfg(test)]
// allow-test-in-production: the sibling suites own a store and pass it in.
pub(crate) fn create_pr_node_impl_from(
    store: &crate::preferences::PreferencesStore,
    request: CreatePrNodeRequest,
) -> Result<(IssueNodeDraft, SpawnIntent), String> {
    create_pr_node_impl_configured_from(
        store,
        CreatePrNodeRequest {
            configuration_id: None,
            login_id: None,
            reviewer: None,
            ..request
        },
    )
}

/// Reviewer-sibling counterpart of [`create_pr_node_impl`] — same args, but
/// `reviewer = true`, so the node is named with the `review` marker and
/// disambiguated against the mesh's existing worktree names. Test-only: this
/// is the seam the PR pill's "Spawn reviewer agent" row exercises.
///
/// The sibling suites drive [`create_pr_reviewer_node_impl_from`], which owns
/// the store it reads (issue #1482).
#[cfg(test)]
// allow-test-in-production: the reviewer-sibling seam is reached from the sibling suite that
// owns a store.
pub(crate) fn create_pr_reviewer_node_impl_from(
    store: &crate::preferences::PreferencesStore,
    request: CreatePrNodeRequest,
) -> Result<(IssueNodeDraft, SpawnIntent), String> {
    create_pr_node_impl_configured_from(
        store,
        CreatePrNodeRequest {
            configuration_id: None,
            login_id: None,
            reviewer: Some(true),
            ..request
        },
    )
}

fn active_shared_branch_owner(
    mesh: &crate::models::Mesh,
    branch: &str,
) -> Result<Option<crate::models::AgentNode>, String> {
    let nodes = db::list_agent_nodes().map_err(|e| e.to_string())?;
    let scoped =
        crate::git::project::repository_nodes(&mesh.path, nodes.clone()).unwrap_or_else(|_| {
            nodes
                .into_iter()
                .filter(|node| node.mesh_id == mesh.id)
                .collect()
        });
    Ok(scoped
        .into_iter()
        .find(|node| node.source_pr.is_some() && node.branch == branch))
}

pub(crate) fn create_pr_node_impl_configured(
    request: CreatePrNodeRequest,
) -> Result<(IssueNodeDraft, SpawnIntent), String> {
    // The store installed at startup. A build with no store installed keeps
    // reading the code-defined defaults, exactly as it did before
    // (issue #1482).
    let store = crate::preferences::default_store();
    create_pr_node_impl_configured_with(store.as_ref(), request)
}

/// [`create_pr_node_impl_configured`] against an explicit store.
///
/// The caller owns the store, so the launch selection and the saved
/// configuration this node resolves are the ones the caller set up
/// (issue #1482).
#[cfg(test)]
// allow-test-in-production: the sibling suites own a store and pass it in.
pub(crate) fn create_pr_node_impl_configured_from(
    store: &crate::preferences::PreferencesStore,
    request: CreatePrNodeRequest,
) -> Result<(IssueNodeDraft, SpawnIntent), String> {
    create_pr_node_impl_configured_with(Some(store), request)
}

/// The body, over the store the caller resolved.
fn create_pr_node_impl_configured_with(
    store: Option<&crate::preferences::PreferencesStore>,
    request: CreatePrNodeRequest,
) -> Result<(IssueNodeDraft, SpawnIntent), String> {
    let CreatePrNodeRequest {
        mesh_id,
        pr_number,
        pr_title,
        head_ref,
        head_sha,
        provider,
        head_repo_owner,
        head_repo_clone_url,
        configuration_id,
        login_id,
        confirm_shared_branch,
        reviewer,
    } = request;
    let reviewer = reviewer.unwrap_or(false);
    // Issue #471 — the gate is split into two independent rejections. See
    // `validate_pr_spawn_inputs` for the truth table; both guards are tested
    // exhaustively in `commands::agent_tests`. The helper also returns the
    // trimmed `head_ref` so a whitespace-padded ref (e.g. `" feat/x "` from
    // an upstream payload quirk) is normalised before it reaches the
    // service layer as `node.branch` — without the trim, stage-2's
    // `git fetch origin <ref>` would fail on the persisted branch.
    let (head_ref, head_repo_owner, head_repo_clone_url) =
        validate_pr_spawn_inputs(&head_ref, head_repo_owner, head_repo_clone_url)?;

    let mesh = db::get_mesh_by_id(mesh_id).map_err(|e| e.to_string())?;
    let (owner, repo) = crate::services::github::repository::resolve_github_owner_repo(&mesh)
        .map_err(|e| format!("{} — cannot derive PR URL", e))?;
    if confirm_shared_branch != Some(true) {
        if let Some(active) = active_shared_branch_owner(&mesh, &head_ref)? {
            return Err(format!(
                "shared-active-branch: branch `{}` already has active agent node `{}`; confirm to attach another node to it",
                head_ref, active.name
            ));
        }
    }

    // Build the `SpawnIntent` ONCE here so the prefill the desktop draft
    // surfaces (and the `spawn_with_intent` background task forwards to the
    // harness) come from the same `initial_prompt()` source. Issue #1180
    // closed the previous `format_pr_prefill` helper duplication — three
    // sites (commands, services/circuit_worker, circuit/launch) used to
    // recompute the prompt independently and could silently drift.
    let intent = SpawnIntent::PullRequest(PullRequestContext {
        owner,
        repo,
        number: pr_number,
        template: store.and_then(|store| store.pr_spawn_prompt()),
    });
    // The custom template (if any) was resolved once above and travels
    // inside the intent, so this render and the background launch below
    // cannot diverge.
    let prefill = intent
        .initial_prompt()
        .map(|p| p.into_string())
        .unwrap_or_default();

    // Seed the node with a `pr{N}-{slug}` name (mirrors `issue_node_name`) so
    // the user can identify it in the mesh list from the moment the row
    // appears. Falls back to a random default if the title doesn't yield a
    // valid slug; the `pr` prefix is still applied so the user can spot the
    // originating PR at a glance.
    //
    // A reviewer sibling (`reviewer = true`, the PR pill's "Spawn reviewer
    // agent" row) instead gets a distinct `pr{N}-review-{slug}` name, because a
    // worktree node's name IS its worktree directory name (and, on a branched
    // spawn, its branch name). Two nodes sharing a name therefore share a
    // worktree path, and `git::worktree::provision_for_spawn` handles that path
    // badly: on the warm-pool branch the pre-move branch guard refuses the
    // adoption and the failure cleanup used to delete the target directory —
    // the other node's live worktree, uncommitted work included — and on the
    // cold branch the path-exists short-circuit silently hands the same
    // directory to both nodes. Repeat reviewer spawns are disambiguated against
    // the mesh's existing worktree names so each reviewer gets its own.
    let initial_name = if reviewer {
        let taken: std::collections::HashSet<String> = db::list_agent_nodes_by_mesh(mesh_id)
            .map_err(|e| e.to_string())?
            .into_iter()
            .filter_map(|node| node.worktree_name)
            .collect();
        crate::session_naming::disambiguate_node_name(
            &crate::session_naming::pr_reviewer_node_name(pr_number, &pr_title),
            &taken,
        )
    } else {
        crate::session_naming::pr_node_name(pr_number, &pr_title)
    };

    let effective_provider = crate::preferences::resolve_reviewer_provider_or_default(
        provider,
        mesh.reviewer_provider.clone(),
        store.and_then(|store| store.reviewer_provider()),
        mesh.default_provider.clone(),
        store.and_then(|store| store.default_provider()),
    );

    // Issue #444 — `head_sha` is the exact-pinning handle. We persist it as
    // `source_pr_pinned_sha` so `spawn_agent_inner` can verify the local
    // `origin/<head_ref>` SHA matches after `git fetch` and emit a
    // `pr_sha_drift` warning via `mesh-sync-warning` if the PR was
    // force-pushed / rebased between click-time and spawn-time. An empty
    // `head_sha` (partial GitHub response, fork payload) skips the drift
    // check — same fail-open semantics as `pr_head_unfetchable`.
    let pinned_sha_opt: Option<&str> = if head_sha.is_empty() {
        None
    } else {
        Some(&head_sha)
    };

    let configuration = crate::preferences::spawn_configurations::resolve_menu_selection_from(
        store,
        &effective_provider,
        configuration_id.as_deref(),
        login_id.as_deref(),
    )?;
    let params = crate::services::agent_node::NodeCreateParams {
        mesh_id: mesh.id,
        path: &mesh.path,
        branch: &head_ref,
        provider: Some(&effective_provider),
        source_issue: None,                   // source_issue
        source_pr: Some(pr_number), // source_pr — the key field for stage-2 worktree adoption
        source_pr_pinned_sha: pinned_sha_opt, // exact-pinning handle (issue #444)
        use_worktree_override: None,
        name_override: Some(&initial_name),
        head_repo_owner: head_repo_owner.as_deref(), // fork meta (issue #443) — None for same-repo PRs
        head_repo_clone_url: head_repo_clone_url.as_deref(),
        configuration: configuration.as_ref(),
        initial_prompt: Some(prefill.as_str()),
        operation: None,
    };
    let node = match store {
        Some(store) => {
            crate::services::agent_node::create_pending_with_source_pr_fork_configured_from(
                store, params,
            )
        }
        None => crate::services::agent_node::create_pending_with_source_pr_fork_configured(params),
    }
    .map_err(|e| e.to_string())?;

    tracing::info!(
        "create_pr_node: created pending node {} for PR #{} (head_ref={}, head_sha={}, head_repo_owner={:?}) on mesh {}",
        node.id,
        pr_number,
        head_ref,
        head_sha,
        head_repo_owner,
        mesh_id
    );

    Ok((IssueNodeDraft { node, prefill }, intent))
}

/// Spawn a new agent node pre-filled with selected text from a parent terminal.
/// Used by the "Handover to new Node" context menu option.
#[command]
pub async fn spawn_handover_agent(
    app: AppHandle,
    mesh_id: i64,
    prefill: String,
    provider: Option<String>,
) -> Result<crate::models::AgentNode, String> {
    let mesh = crate::commands::run_blocking("spawn_handover_agent_mesh", move || {
        db::get_mesh_by_id(mesh_id).map_err(|e| e.to_string())
    })
    .await?;
    let node = spawn_new_agent_impl(
        &app,
        &mesh,
        SpawnIntent::Handover {
            selected_text: prefill,
        },
        provider,
        None,
        None,
    )
    .await?;

    tracing::info!(
        "spawn_handover_agent: spawned node {} via handover",
        node.id
    );
    Ok(node)
}

/// Recover missing harness identities, then auto-resume suspended nodes.
/// Called by the frontend on startup after event listeners are ready.
#[command]
pub async fn auto_resume_agent_nodes(app: AppHandle) -> Result<Vec<i64>, String> {
    let nodes = crate::commands::run_blocking("auto_resume_agent_nodes", || {
        db::list_suspended_nodes().map_err(|e| e.to_string())
    })
    .await?;

    if nodes.is_empty() {
        tracing::info!("auto_resume_agent_nodes: no suspended nodes to resume");
        return Ok(vec![]);
    }

    tracing::info!("auto_resume_agent_nodes: resuming {} nodes", nodes.len());
    let mut resumed: Vec<i64> = Vec::new();

    // Recovery is filesystem/SQLite work and each provider scans a different
    // store. Run those independent scans together so one slow Codex rollout
    // directory cannot hold every other node on the startup critical path.
    let recovery_tasks = nodes
        .iter()
        .cloned()
        .map(|node| {
            tauri::async_runtime::spawn(async move {
                let node_id = node.id;
                (
                    node_id,
                    crate::services::session_recovery::recover_suspended_node(node).await,
                )
            })
        })
        .collect::<Vec<_>>();
    for task in recovery_tasks {
        match task.await {
            Ok((node_id, Err(error))) => {
                tracing::warn!(
                    "auto_resume_agent_nodes: identity recovery failed for {node_id}: {error}"
                );
            }
            Ok(_) => {}
            Err(error) => {
                tracing::warn!("auto_resume_agent_nodes: identity recovery task failed: {error}")
            }
        }
    }

    for node in &nodes {
        match spawn_with_intent(
            &app,
            SpawnRequest::new(
                node.id,
                SpawnIntent::Resume {
                    cause: crate::agent::spawn::ResumeCause::Startup,
                },
                TerminalSize::default(),
            )
            .with_lifecycle_lease(),
        )
        .await
        {
            Ok(SpawnOutcome::Started(_) | SpawnOutcome::AlreadyActive(_)) => {
                resumed.push(node.id);
                tracing::info!("auto_resume_agent_nodes: resumed node {}", node.id);
            }
            Ok(SpawnOutcome::Skipped(_)) => {
                tracing::info!("auto_resume_agent_nodes: skipped node {}", node.id);
            }
            Err(e) => {
                tracing::error!(
                    "auto_resume_agent_nodes: failed to resume node {}: {}",
                    node.id,
                    e
                );
            }
        }

        tokio::time::sleep(std::time::Duration::from_millis(500)).await;
    }

    Ok(resumed)
}

// Process-lifecycle Tauri commands moved to crate::agent::process (issue #1052).
//
// The deep module owns `kill_agent` / `kill_agent_blocking` /
// `kill_all_sessions` (renamed from `kill_all_agents` for naming consistency
// with `kill_session`) / `resize_agent` / `write_to_agent` /
// `write_to_agent_signal_blocking` /
// `send_to_agent` / `is_agent_running` / `AgentDebugState` /
// `debug_list_agents` / `CrashSnapshot` / `debug_crash_snapshot`.
// The dependency arrow from `services::agent_node.rs` and `agent::spawn.rs`
// (the inverted calls #1052 closes) now points at
// `agent::process::kill_agent` directly.

#[cfg(test)]
#[path = "agent_spawn_menu_tests.rs"]
mod spawn_menu_tests;

#[cfg(test)]
// allow-test-in-production: this inline suite predates the sibling-test-file rule; the
// issue #1482 migration edits it in place, and relocating the pre-existing suite is out of scope.
mod tests {
    use super::*;

    /// A store over a fresh temporary directory: the profile this test owns.
    ///
    /// The handle is passed into the command explicitly rather than installed
    /// as an ambient store (issue #1482).
    fn test_store() -> (tempfile::TempDir, crate::preferences::PreferencesStore) {
        let dir = tempfile::tempdir().unwrap();
        let store = crate::preferences::PreferencesStore::new(dir.path().to_path_buf());
        (dir, store)
    }

    // ----- create_pr_node wire contract (issue #2449) --------------------
    //
    // `create_pr_node` reads its eleven fields through `WirePayload` so the
    // Rust signature stops being a positional bag. The wire itself is the
    // contract — `createPrNode` in `src/lib/tauri.ts`, the e2e specs and a
    // dozen vitest suites send it flat — so it is pinned here.

    /// The payload `createPrNode` sends, `?? null` optionals included.
    #[test]
    fn create_pr_node_still_reads_the_flat_frontend_payload() {
        use super::CreatePrNodeRequest;
        let wire = serde_json::json!({
            "meshId": 4,
            "prNumber": 420,
            "prTitle": "Add the wobble fix",
            "headRef": "feat/420",
            "headSha": "abcdef01",
            "provider": "codex",
            "headRepoOwner": "alice",
            "headRepoCloneUrl": "https://github.com/alice/buildmesh.git",
            "configurationId": "launch/codex",
            "reviewer": true,
        });
        let request: CreatePrNodeRequest =
            serde_json::from_value(wire).expect("flat invoke payload still parses");
        assert_eq!(request.mesh_id, 4);
        assert_eq!(request.pr_number, 420);
        assert_eq!(request.pr_title, "Add the wobble fix");
        assert_eq!(request.head_ref, "feat/420");
        assert_eq!(request.head_sha, "abcdef01");
        assert_eq!(request.provider.as_deref(), Some("codex"));
        assert_eq!(request.head_repo_owner.as_deref(), Some("alice"));
        assert_eq!(
            request.head_repo_clone_url.as_deref(),
            Some("https://github.com/alice/buildmesh.git")
        );
        assert_eq!(request.configuration_id.as_deref(), Some("launch/codex"));
        assert_eq!(request.reviewer, Some(true));
    }

    /// A same-repo PR from the Pull Requests probe's `+` row sends no fork
    /// info and no reviewer flag. Both shapes (explicit `null` and an
    /// absent key) must land on `None`, matching Tauri's own per-key
    /// extraction for an `Option` parameter.
    #[test]
    fn create_pr_node_accepts_null_and_omitted_optional_fields() {
        use super::CreatePrNodeRequest;
        let nulled: CreatePrNodeRequest = serde_json::from_value(serde_json::json!({
            "meshId": 1,
            "prNumber": 7,
            "prTitle": "t",
            "headRef": "feat/x",
            "headSha": "",
            "provider": null,
            "headRepoOwner": null,
            "headRepoCloneUrl": null,
            "configurationId": null,
            "reviewer": null,
        }))
        .expect("null optionals parse");
        assert_eq!(nulled.provider, None);
        assert_eq!(nulled.head_repo_owner, None);
        assert_eq!(nulled.head_repo_clone_url, None);
        assert_eq!(nulled.configuration_id, None);
        assert_eq!(nulled.reviewer, None);

        let omitted: CreatePrNodeRequest = serde_json::from_value(serde_json::json!({
            "meshId": 1,
            "prNumber": 7,
            "prTitle": "t",
            "headRef": "feat/x",
            "headSha": "",
        }))
        .expect("omitted optionals default to None");
        assert_eq!(omitted.provider, None);
        assert_eq!(omitted.reviewer, None);
    }

    // ----- create_pr_node_impl seams (issue #445) -----------------------
    //
    // `create_pr_node` is a Tauri command that needs an `AppHandle` only to
    // emit `node-created`. The inner `create_pr_node_impl` is the unit of
    // logic — gate + DB lookup + name/prefill + provider chain + SHA pin —
    // and is what these tests pin.
    //
    // Each test gets its own fully-migrated in-memory database from
    // `ensure_pr_db` (issue #2048), so the per-test fixtures can't observe
    // each other's rows and this section needs no serialisation lock. The
    // `meshes.path` column is UNIQUE — we point each test at its own temp git
    // repo, and `resolve_github_owner_repo` only needs `origin` set to a
    // GitHub URL for the mesh-lookup seam to produce (owner, repo).
    //
    // The exact-pinning / fork-meta / provider / name assertions all read
    // back the persisted `AgentNode` row via `IssueNodeDraft.node`, so a
    // refactor that drops one of the fields surfaced in the function body
    // (e.g. the SHA pin, the fork fields, the `pr{N}-` prefix) would fail
    // the corresponding test rather than silently regress to the legacy
    // `base_ref`-fallback path on stage-2.

    /// Install a private, fully-migrated database for the *calling test
    /// thread* and hand back the guard that keeps it installed (issue
    /// #2048). `db::get` resolves a connection to the test thread's own
    /// database, so the per-test fixtures (mesh rows, worktrees) can't
    /// observe each other's mutations and this section needs no
    /// serialisation lock.
    ///
    /// The caller MUST hold the returned guard for the whole test body.
    /// `isolated` is depth-counted, so a nested call from a shared helper
    /// reuses this database rather than replacing it — but dropping the last
    /// guard uninstalls it, and the rest of the test would then read the
    /// process-global database, or panic with "database not initialized".
    fn ensure_pr_db() -> crate::db::test_support::IsolatedDbGuard {
        crate::db::test_support::isolated()
    }

    /// Create a temp git repo with a known `origin` URL, and insert a
    /// `meshes` row pointing at it. Returns `(temp_dir, mesh_id)` — caller
    /// MUST hold `temp_dir` for the test's lifetime (its `Drop` wipes the
    /// path). Each test gets its own dir so the `meshes.path` UNIQUE
    /// constraint is satisfied.
    fn create_test_mesh(name: &str, origin_url: &str) -> (tempfile::TempDir, i64) {
        let tmp = tempfile::TempDir::new().expect("tempdir");
        let path = tmp.path().to_path_buf();
        // `Repository::init` returns a handle to the new repo — use it
        // directly for `remote_set_url` rather than re-opening. The URL
        // itself is never fetched from in these tests; we only need
        // `parse_owner_repo` to recognise it as GitHub-shaped.
        let repo = git2::Repository::init(&path).expect("git init");
        repo.remote_set_url("origin", origin_url)
            .expect("remote_set_url");
        let mesh = crate::db::create_mesh(name, path.to_str().unwrap()).expect("create_mesh");
        (tmp, mesh.id)
    }

    /// The gate is split across `validate_pr_spawn_inputs` (truth table in
    /// `commands::agent_tests`) and `db::get_mesh_by_id` (mesh existence).
    /// Pin the "fork-PR guard" half here: a request with `head_ref = ""`
    /// must short-circuit at the gate, BEFORE we even look at the DB —
    /// the spawn path can't check out a branch named `""` on stage-2.
    ///
    /// The user-facing wording matters: the panel renders this verbatim
    /// and the user needs to know to "Reload the PR list" rather than
    /// "fork PRs aren't supported" (the legacy wording pre-#443).
    #[test]
    fn create_pr_node_impl_rejects_empty_head_ref() {
        let _db = ensure_pr_db();

        let err = create_pr_node_impl(CreatePrNodeRequest {
            // mesh_id — irrelevant; gate short-circuits before DB read
            mesh_id: 1,
            pr_number: 420,
            pr_title: "any title".to_string(),
            head_ref: "".to_string(),
            head_sha: "".to_string(),
            provider: None,
            head_repo_owner: None,
            head_repo_clone_url: None,
            configuration_id: None,
            login_id: None,
            confirm_shared_branch: None,
            reviewer: None,
        })
        .expect_err("head_ref=\"\" must be rejected (cannot check out branch \"\")");

        assert!(
            err.contains("head_ref") && err.to_lowercase().contains("required"),
            "error must name the missing head_ref, got: {:?}",
            err
        );
        // Must NOT use the pre-#443 wording ("fork PRs not supported") —
        // that's the legacy gate, the post-#443 path accepts fork PRs
        // that carry full fork info.
        assert!(
            !err.to_lowercase().contains("fork prs not supported"),
            "error must use the post-#443 wording, not the legacy 'fork PRs not supported': {:?}",
            err
        );
    }

    /// The XOR gate in `validate_pr_spawn_inputs` (issue #471) must
    /// surface as a "fork info is incomplete" error from the public
    /// function — not silently proceed (which would spawn on the wrong
    /// commits because stage-2 can't register a fork remote).
    #[test]
    fn create_pr_node_impl_rejects_incomplete_fork_info() {
        let _db = ensure_pr_db();

        let err = create_pr_node_impl(CreatePrNodeRequest {
            mesh_id: 1,
            pr_number: 420,
            pr_title: "any title".to_string(),
            head_ref: "feat/443-fork".to_string(),
            head_sha: "".to_string(),
            provider: None,
            head_repo_owner: Some("alice".to_string()), // owner present
            head_repo_clone_url: None,                  // clone_url MISSING — XOR violation
            configuration_id: None,
            login_id: None,
            confirm_shared_branch: None,
            reviewer: None,
        })
        .expect_err("owner without clone_url must be rejected");

        assert!(
            err.contains("fork info is incomplete"),
            "error must name the fork-info completeness gate, got: {:?}",
            err
        );
    }

    /// A `mesh_id` that doesn't exist in the DB must propagate as an
    /// error from `db::get_mesh_by_id` — not panic, not silently
    /// fall through to `db::create_mesh`. The spawn flow has no recovery
    /// here; surfacing the error to the panel is the only sane behaviour.
    #[test]
    fn create_pr_node_impl_rejects_unknown_mesh_id() {
        let _db = ensure_pr_db();

        // Use a mesh id that the freshly-init'd DB cannot possibly have
        // (no `create_mesh` was called in this test).
        let err = create_pr_node_impl(CreatePrNodeRequest {
            mesh_id: 999_999_999,
            pr_number: 420,
            pr_title: "any title".to_string(),
            head_ref: "feat/420-pr-spawn".to_string(),
            head_sha: "".to_string(),
            provider: None,
            head_repo_owner: None,
            head_repo_clone_url: None,
            configuration_id: None,
            login_id: None,
            confirm_shared_branch: None,
            reviewer: None,
        })
        .expect_err("unknown mesh_id must be rejected");

        // `db::get_mesh_by_id` returns a rusqlite error containing
        // "Query returned no rows" when the id is missing — that
        // wording is the diagnostic, not a contract the panel parses.
        // We just assert it's a non-empty error string.
        assert!(
            !err.is_empty(),
            "mesh-not-found must produce a non-empty error, got empty string"
        );
    }

    /// Issue and PR spawn pass the SpawnIntent prefill into create. A
    /// Terminal selection must refuse at create and leave the mesh empty —
    /// the previous path created the row and dropped the prompt at spawn.
    #[test]
    fn create_issue_node_impl_rejects_a_prompt_the_harness_cannot_take() {
        let _db = ensure_pr_db();
        let (_profile, store) = test_store();
        let (_tmp, mesh_id) =
            create_test_mesh("issue-terminal-prompt", "https://github.com/x/y.git");

        let err = create_issue_node_impl_from(
            &store,
            mesh_id,
            101,
            "fix the wobble".to_string(),
            Some("terminal".to_string()),
            None,
        )
        .expect_err("Terminal cannot take an issue-spawn prompt");

        assert_eq!(err, crate::services::agent_node::INITIAL_PROMPT_UNSUPPORTED);
        assert!(crate::db::list_agent_nodes_by_mesh(mesh_id)
            .unwrap()
            .is_empty());
    }

    #[test]
    fn create_pr_node_impl_rejects_a_prompt_the_harness_cannot_take() {
        let _db = ensure_pr_db();
        let (_profile, store) = test_store();
        let (_tmp, mesh_id) = create_test_mesh("pr-terminal-prompt", "https://github.com/x/y.git");

        let err = create_pr_node_impl_from(
            &store,
            CreatePrNodeRequest {
                mesh_id,
                pr_number: 7,
                pr_title: "review the race".to_string(),
                head_ref: "feat/x".to_string(),
                head_sha: "".to_string(),
                provider: Some("terminal".to_string()),
                head_repo_owner: None,
                head_repo_clone_url: None,
                configuration_id: None,
                login_id: None,
                confirm_shared_branch: None,
                reviewer: None,
            },
        )
        .expect_err("Terminal cannot take a PR-spawn prompt");

        assert_eq!(err, crate::services::agent_node::INITIAL_PROMPT_UNSUPPORTED);
        assert!(crate::db::list_agent_nodes_by_mesh(mesh_id)
            .unwrap()
            .is_empty());
    }

    /// The seam the issue calls out most explicitly: the returned
    /// `IssueNodeDraft` must carry the prefill from `SpawnIntent::initial_prompt`
    /// AND the node name from `pr_node_name`. Both pieces are computed
    /// from the SAME `(pr_number, pr_title)` pair, so a refactor that
    /// accidentally passes a different value to one of them (e.g. a
    /// stale `pr_title` from a closure) would break the user's mental
    /// model: the agent gets a prefill referring to a different PR
    /// than the one whose name appears in the sidebar. (Issue #1180 —
    /// the prefill helper consolidation means we now build the intent
    /// and read `initial_prompt()` here rather than calling
    /// `format_pr_prefill`.)
    #[test]
    fn create_pr_node_impl_wires_name_and_prefill_seam() {
        let _db = ensure_pr_db();
        let (_profile, store) = test_store();

        let (_tmp, mesh_id) =
            create_test_mesh("pr-seam-test", "https://github.com/alondero/buildmesh.git");

        let pr_number: i64 = 445;
        let pr_title = "test(pr-spawn): Rust unit tests for create_pr_node + fetch_single_ref";

        let (draft, intent) = create_pr_node_impl_from(
            &store,
            CreatePrNodeRequest {
                mesh_id,
                pr_number,
                pr_title: pr_title.to_string(),
                head_ref: "feat/445-pr-spawn".to_string(),
                head_sha: "0123456789abcdef0123456789abcdef01234567".to_string(),
                provider: None,
                head_repo_owner: None,
                head_repo_clone_url: None,
                configuration_id: None,
                login_id: None,
                confirm_shared_branch: None,
                reviewer: None,
            },
        )
        .expect("create_pr_node_impl with valid inputs must succeed");

        // Prefill seam: matches the SpawnIntent's `initial_prompt()`
        // exactly (issue #1180 — the single source of truth). We
        // construct the same `SpawnIntent::PullRequest` the wrapper
        // would use for the background launch and compare. A divergence
        // here would mean the agent gets a different PR URL on the
        // desktop draft vs the background launch.
        let expected_prefill = intent
            .initial_prompt()
            .map(|p| p.into_string())
            .expect("PullRequest intent always has an initial prompt");
        assert_eq!(
            draft.prefill, expected_prefill,
            "returned prefill must match SpawnIntent::initial_prompt exactly — \
             a divergence means the agent gets the wrong PR URL"
        );

        // Name seam: matches `pr_node_name` (the `pr{N}-` prefix) and
        // matches what the service layer persisted on `node.name`.
        let expected_name = crate::session_naming::pr_node_name(pr_number, pr_title);
        assert_eq!(
            draft.node.name, expected_name,
            "returned node.name must match pr_node_name exactly — \
             a divergence means the sidebar shows a different PR than the agent is reviewing"
        );
        // Sanity: the name carries the `pr` prefix (vs `gh` for issue-spawn).
        assert!(
            draft.node.name.starts_with("pr445-"),
            "PR-spawned node name must use the pr{{N}}- prefix, got: {:?}",
            draft.node.name
        );

        // Also: the head_ref is persisted on `node.branch` (stage-2
        // reads it from there, not from the original input).
        assert_eq!(
            draft.node.branch, "feat/445-pr-spawn",
            "head_ref must be persisted on node.branch for stage-2 worktree adoption"
        );
        assert_eq!(
            draft.node.source_pr,
            Some(pr_number),
            "source_pr must be set to the originating PR number"
        );
    }

    /// The PR pill's "Spawn reviewer agent" row spawns a *sibling* of the
    /// implementation node for the same PR. A worktree node's name IS its
    /// worktree directory (and branch) name, so an identical name puts both
    /// nodes on one worktree path — which `git::worktree::provision_for_spawn`
    /// resolves by refusing the warm adoption and (before `target_preexisted`)
    /// deleting the other node's worktree, or by sharing the directory on the
    /// cold path. Pin that the reviewer takes the distinct `review`-marked
    /// name, and that a repeat reviewer spawn disambiguates so it, too, gets
    /// its own worktree.
    #[test]
    fn create_pr_reviewer_node_impl_names_uniquely_per_spawn() {
        let _db = ensure_pr_db();
        let (_profile, store) = test_store();

        let (_tmp, mesh_id) = create_test_mesh(
            "pr-reviewer-naming",
            "https://github.com/alondero/buildmesh.git",
        );
        let pr_number: i64 = 90210;
        let pr_title = "add reviewer spawn";

        let (first, _intent) = create_pr_reviewer_node_impl_from(
            &store,
            CreatePrNodeRequest {
                mesh_id,
                pr_number,
                pr_title: pr_title.to_string(),
                head_ref: "feat/90210-review".to_string(),
                head_sha: "".to_string(),
                provider: None,
                head_repo_owner: None,
                head_repo_clone_url: None,
                configuration_id: None,
                login_id: None,
                confirm_shared_branch: None,
                reviewer: Some(true),
            },
        )
        .expect("first reviewer spawn must succeed");

        let expected_base = crate::session_naming::pr_reviewer_node_name(pr_number, pr_title);
        assert_eq!(
            first.node.name, expected_base,
            "the first reviewer must take the undecorated pr{{N}}-review-{{slug}} name"
        );
        assert!(
            first.node.name.contains("-review-"),
            "reviewer name must carry the review marker, got: {:?}",
            first.node.name
        );
        // The whole point: the reviewer must not collide with the
        // implementation node it reviews (same PR → same pr_node_name).
        assert_ne!(
            first.node.name,
            crate::session_naming::pr_node_name(pr_number, pr_title),
            "reviewer and implementation names for the same PR must differ"
        );
        assert_eq!(
            first.node.worktree_name.as_deref(),
            Some(first.node.name.as_str()),
            "the name drives the worktree directory, so worktree_name must carry it"
        );

        let unconfirmed = create_pr_reviewer_node_impl_from(
            &store,
            CreatePrNodeRequest {
                mesh_id,
                pr_number,
                pr_title: pr_title.to_string(),
                head_ref: "feat/90210-review".to_string(),
                head_sha: "".to_string(),
                provider: None,
                head_repo_owner: None,
                head_repo_clone_url: None,
                configuration_id: None,
                login_id: None,
                confirm_shared_branch: None,
                reviewer: Some(true),
            },
        );
        assert!(
            unconfirmed.is_err(),
            "a repeat reviewer spawn on the active PR branch must require explicit confirmation"
        );

        let (second, _intent) = create_pr_reviewer_node_impl_from(
            &store,
            CreatePrNodeRequest {
                mesh_id,
                pr_number,
                pr_title: pr_title.to_string(),
                head_ref: "feat/90210-review".to_string(),
                head_sha: "".to_string(),
                provider: None,
                head_repo_owner: None,
                head_repo_clone_url: None,
                configuration_id: None,
                login_id: None,
                confirm_shared_branch: Some(true),
                reviewer: Some(true),
            },
        )
        .expect("a confirmed repeat reviewer spawn must still succeed");

        assert_ne!(
            second.node.name, first.node.name,
            "a repeat reviewer spawn must disambiguate to a distinct name so it \
             gets its own worktree instead of reusing the first reviewer's"
        );
        assert!(
            second.node.name.ends_with("-2"),
            "the second reviewer must take the -2 suffix, got: {:?}",
            second.node.name
        );
    }

    #[test]
    fn shared_branch_guard_scopes_to_the_same_repository_identity() {
        let _db = ensure_pr_db();
        let (_profile, store) = test_store();
        let request = |mesh_id, pr_number, confirm_shared_branch| CreatePrNodeRequest {
            mesh_id,
            pr_number,
            pr_title: format!("shared branch {pr_number}"),
            head_ref: "feat/shared-head".to_string(),
            head_sha: "".to_string(),
            provider: None,
            head_repo_owner: None,
            head_repo_clone_url: None,
            configuration_id: None,
            login_id: None,
            confirm_shared_branch,
            reviewer: None,
        };

        let (tmp, first_mesh) = create_test_mesh(
            "pr-shared-branch-first",
            "https://github.com/alondero/buildmesh.git",
        );
        create_pr_node_impl_from(&store, request(first_mesh, 70, None))
            .expect("the first PR node on the branch must not require confirmation");

        let sibling_path = tmp.path().join("sibling");
        std::fs::create_dir(&sibling_path).expect("sibling mesh directory");
        let sibling_mesh = crate::db::create_mesh(
            "pr-shared-branch-sibling",
            sibling_path.to_str().expect("utf8 sibling path"),
        )
        .expect("create sibling mesh");
        let blocked = create_pr_node_impl_from(&store, request(sibling_mesh.id, 71, None))
            .expect_err("a second PR node in the same repository must require confirmation");
        assert!(blocked.starts_with("shared-active-branch:"), "{blocked}");
        create_pr_node_impl_from(&store, request(sibling_mesh.id, 72, Some(true)))
            .expect("explicit confirmation must attach the second node");

        let (_other_tmp, other_mesh) = create_test_mesh(
            "pr-shared-branch-unrelated",
            "https://github.com/alondero/buildmesh.git",
        );
        create_pr_node_impl_from(&store, request(other_mesh, 73, None))
            .expect("an unrelated repository must not share the branch owner");
    }

    /// `resolve_default_provider` is layered: explicit (caller) → per-mesh
    /// (DB) → app-wide → "anthropic" fallback. The PR-spawn path
    /// threads `(caller, mesh.default_provider, default_provider())`
    /// through — pin each tier so a refactor that swaps the order
    /// (e.g. accidentally calls `default_provider()` BEFORE the
    /// per-mesh value) surfaces as a test failure.
    #[test]
    fn create_pr_node_impl_resolves_provider_chain() {
        let _db = ensure_pr_db();
        let (_profile, store) = test_store();

        // Case 1: explicit caller value wins (no mesh, no app default).
        let (_tmp, mesh_id) =
            create_test_mesh("pr-provider-explicit", "https://github.com/x/y.git");
        let draft = create_pr_node_impl_from(
            &store,
            CreatePrNodeRequest {
                mesh_id,
                pr_number: 1,
                pr_title: "t".to_string(),
                head_ref: "feat/a".to_string(),
                head_sha: "".to_string(),
                provider: Some("codex".to_string()),
                head_repo_owner: None, // explicit native selection
                head_repo_clone_url: None,
                configuration_id: None,
                login_id: None,
                confirm_shared_branch: None,
                reviewer: None,
            },
        )
        .map(|(draft, _intent)| draft)
        .expect("explicit provider must be accepted");
        assert_eq!(
            draft.node.provider, "codex",
            "explicit caller value must override mesh/app defaults"
        );
        // Cleanup so the next sub-case can use a fresh mesh with the
        // same path (UNIQUE constraint).
        crate::db::delete_mesh(mesh_id).expect("delete_mesh");

        // Case 2: per-mesh default wins when caller is absent. We
        // mutate the mesh row's `default_provider` via direct SQL
        // (no app-level setter for it; the column is set on insert via
        // `meshes.default_provider` and only the React UI mutates it
        // through `commands::mesh_properties`, not a `db::` helper).
        let (_tmp2, mesh_id2) = create_test_mesh("pr-provider-mesh", "https://github.com/x/y.git");
        let db = crate::db::write_conn();
        db.execute(
            "UPDATE meshes SET default_provider = ?1 WHERE id = ?2",
            rusqlite::params!["agy", mesh_id2],
        )
        .expect("set default_provider");
        drop(db);
        let draft = create_pr_node_impl_from(
            &store,
            CreatePrNodeRequest {
                mesh_id: mesh_id2,
                pr_number: 2,
                pr_title: "t".to_string(),
                head_ref: "feat/b".to_string(),
                head_sha: "".to_string(),
                provider: None,
                head_repo_owner: None, // no explicit — fall through
                head_repo_clone_url: None,
                configuration_id: None,
                login_id: None,
                confirm_shared_branch: None,
                reviewer: None,
            },
        )
        .map(|(draft, _intent)| draft)
        .expect("mesh default must be accepted");
        assert_eq!(
            draft.node.provider, "agy",
            "per-mesh default must win when no explicit caller value is given"
        );

        let db = crate::db::write_conn();
        db.execute(
            "UPDATE meshes SET reviewer_provider = ?1 WHERE id = ?2",
            rusqlite::params!["cline", mesh_id2],
        )
        .expect("set reviewer_provider");
        drop(db);
        let draft = create_pr_node_impl_from(
            &store,
            CreatePrNodeRequest {
                mesh_id: mesh_id2,
                pr_number: 3,
                pr_title: "t".to_string(),
                head_ref: "feat/c".to_string(),
                head_sha: "".to_string(),
                provider: None,
                head_repo_owner: None,
                head_repo_clone_url: None,
                configuration_id: None,
                login_id: None,
                confirm_shared_branch: None,
                reviewer: None,
            },
        )
        .map(|(draft, _intent)| draft)
        .expect("mesh reviewer override must be accepted");
        assert_eq!(
            draft.node.provider, "cline",
            "per-mesh reviewer override must win for PR spawns"
        );

        let (_tmp3, mesh_id3) =
            create_test_mesh("pr-provider-app-review", "https://github.com/x/y.git");
        let db = crate::db::write_conn();
        db.execute(
            "UPDATE meshes SET default_provider = ?1 WHERE id = ?2",
            rusqlite::params!["agy", mesh_id3],
        )
        .expect("set default_provider");
        drop(db);
        store
            .save(crate::preferences::AppPreferences {
                reviewer_provider: Some("codex".to_string()),
                ..Default::default()
            })
            .expect("save app-wide reviewer provider");
        let draft = create_pr_node_impl_from(
            &store,
            CreatePrNodeRequest {
                mesh_id: mesh_id3,
                pr_number: 4,
                pr_title: "t".to_string(),
                head_ref: "feat/d".to_string(),
                head_sha: "".to_string(),
                provider: None,
                head_repo_owner: None,
                head_repo_clone_url: None,
                configuration_id: None,
                login_id: None,
                confirm_shared_branch: None,
                reviewer: None,
            },
        )
        .map(|(draft, _intent)| draft)
        .expect("app-wide reviewer provider must be accepted");
        assert_eq!(
            draft.node.provider, "codex",
            "app-wide Reviewer provider must win over the default provider chain"
        );
    }

    /// Issue #444 — the SHA exact-pinning seam. A non-empty `head_sha`
    /// must be persisted on `node.source_pr_pinned_sha` so stage-2 can
    /// compare it against the post-fetch local SHA and emit a
    /// `pr_sha_drift` `mesh-sync-warning` if the PR was force-pushed.
    /// An empty `head_sha` (partial GitHub response) must persist as
    /// `None` so the drift check is skipped (fail-open semantics).
    ///
    /// Each case uses its own tempdir (different `meshes.path`), so the
    /// `UNIQUE(path)` constraint is satisfied without any explicit DB
    /// cleanup — the rows just accumulate for the test process and get
    /// swept at the global tempdir's `Drop`.
    #[test]
    fn create_pr_node_impl_persists_pinned_sha_for_drift_check() {
        let _db = ensure_pr_db();
        let (_profile, store) = test_store();

        // Case A: non-empty head_sha persists verbatim.
        let (_tmp_a, mesh_id_a) = create_test_mesh("pr-sha-pin-a", "https://github.com/x/y.git");
        let sha = "abcdef0123456789abcdef0123456789abcdef01";
        let draft_a = create_pr_node_impl_from(
            &store,
            CreatePrNodeRequest {
                mesh_id: mesh_id_a,
                pr_number: 1,
                pr_title: "t".to_string(),
                head_ref: "feat/a".to_string(),
                head_sha: sha.to_string(),
                provider: None,
                head_repo_owner: None,
                head_repo_clone_url: None,
                configuration_id: None,
                login_id: None,
                confirm_shared_branch: None,
                reviewer: None,
            },
        )
        .map(|(draft, _intent)| draft)
        .expect("non-empty head_sha must be accepted");
        assert_eq!(
            draft_a.node.source_pr_pinned_sha.as_deref(),
            Some(sha),
            "non-empty head_sha must persist as source_pr_pinned_sha for stage-2 drift check"
        );

        // Case B: empty head_sha persists as None.
        let (_tmp_b, mesh_id_b) = create_test_mesh("pr-sha-pin-b", "https://github.com/x/y.git");
        let draft_b = create_pr_node_impl_from(
            &store,
            CreatePrNodeRequest {
                mesh_id: mesh_id_b,
                pr_number: 2,
                pr_title: "t".to_string(),
                head_ref: "feat/b".to_string(),
                head_sha: "".to_string(),
                provider: None,
                head_repo_owner: None,
                head_repo_clone_url: None,
                configuration_id: None,
                login_id: None,
                confirm_shared_branch: None,
                reviewer: None,
            },
        )
        .map(|(draft, _intent)| draft)
        .expect("empty head_sha must be accepted (drift check skipped)");
        assert_eq!(
            draft_b.node.source_pr_pinned_sha, None,
            "empty head_sha must persist as None (skip drift check, fail-open)"
        );
    }

    // ProviderInfo.resumable flag tests (`available_providers_marks_*` and
    // `provider_info_marks_*_as_resumable`) and `write_to_agent_blocking_unknown_*`
    // migrated with their fns to `crate::agent::provider_menu::tests` and
    // `crate::agent::process::tests` (issue #1052).

    #[test]
    fn spawn_agent_intent_fresh_maps_to_orchestrator_fresh() {
        assert_eq!(
            super::SpawnAgentIntent::Fresh.into_spawn_intent(),
            SpawnIntent::Fresh
        );
        assert_eq!(
            super::SpawnAgentIntent::Loop {
                initial_prompt: "   ".into()
            }
            .into_spawn_intent(),
            SpawnIntent::Fresh,
            "whitespace-only Loop is not a first turn"
        );
    }

    #[test]
    fn spawn_agent_intent_loop_maps_to_orchestrator_loop() {
        assert_eq!(
            super::SpawnAgentIntent::Loop {
                initial_prompt: "fix the flaky test".into()
            }
            .into_spawn_intent(),
            SpawnIntent::Loop {
                initial_prompt: "fix the flaky test".into(),
            },
        );
    }

    #[test]
    fn spawn_agent_intent_resume_maps_to_explicit_resume() {
        assert_eq!(
            super::SpawnAgentIntent::Resume.into_spawn_intent(),
            SpawnIntent::Resume {
                cause: crate::agent::spawn::ResumeCause::Explicit,
            },
        );
    }

    #[test]
    fn spawn_agent_intent_rejects_resume_plus_prompt_on_the_wire() {
        // The tagged enum cannot represent resume+loop at once. Pin the
        // three legal shapes so a future flatten back into Option pairs
        // fails this test rather than silently dropping the prompt.
        let fresh = serde_json::to_value(super::SpawnAgentIntent::Fresh).unwrap();
        let resume = serde_json::to_value(super::SpawnAgentIntent::Resume).unwrap();
        let loop_ = serde_json::to_value(super::SpawnAgentIntent::Loop {
            initial_prompt: "go".into(),
        })
        .unwrap();
        assert_eq!(fresh["type"], "fresh");
        assert_eq!(resume["type"], "resume");
        assert_eq!(loop_["type"], "loop");
        assert!(loop_.get("initial_prompt").is_some());
        assert!(fresh.get("initial_prompt").is_none());
        assert!(resume.get("initial_prompt").is_none());
    }

    // ----- detached-spawn dispatch (issue #1700) -----------------------
    //
    // The `create_*_node` flows used to drop every `SpawnOutcome::Skipped`
    // / `AlreadyActive` and any panic that escaped the spawn future —
    // leaving the row stuck on `pending` until app restart. The dispatch
    // helpers funnel every outcome (and panics) through the
    // session-lifecycle sink + `node-spawn-{completed,failed}` events.
    // `classify_spawn_outcome` is the pure decision surface; pin each
    // variant so a refactor that drops one fails review.

    fn dummy_node() -> crate::models::AgentNode {
        crate::models::AgentNode::default()
    }

    #[test]
    fn classify_spawn_outcome_started_is_already_completed() {
        let outcome: Result<SpawnOutcome, String> = Ok(SpawnOutcome::Started(dummy_node()));
        assert_eq!(
            classify_spawn_outcome(&outcome),
            SpawnDispatchAction::AlreadyCompleted,
        );
    }

    #[test]
    fn classify_spawn_outcome_already_active_reconciles() {
        let outcome: Result<SpawnOutcome, String> = Ok(SpawnOutcome::AlreadyActive(dummy_node()));
        assert_eq!(
            classify_spawn_outcome(&outcome),
            SpawnDispatchAction::ReconcileAlreadyActive,
        );
    }

    #[test]
    fn classify_spawn_outcome_skipped_reports_failure() {
        let outcome: Result<SpawnOutcome, String> = Ok(SpawnOutcome::Skipped(dummy_node()));
        assert_eq!(
            classify_spawn_outcome(&outcome),
            SpawnDispatchAction::ReportSkipped,
        );
    }

    #[test]
    fn classify_spawn_outcome_err_is_already_reported() {
        let outcome: Result<SpawnOutcome, String> = Err("worktree provisioning failed".into());
        assert_eq!(
            classify_spawn_outcome(&outcome),
            SpawnDispatchAction::AlreadyReportedFailure,
        );
    }

    /// `panic_message` is the seam between the async catch_unwind payload
    /// and the `dispatch_spawn_panic` log/error string. A panic with a
    /// `String` payload must surface verbatim — a `&'static str` likewise —
    /// and unknown payloads degrade to a recognisable placeholder rather
    /// than panicking the test or the worker.
    #[test]
    fn panic_message_extracts_string_and_str_payloads() {
        let s_payload: Box<dyn std::any::Any + Send> = Box::new(String::from("boom"));
        assert_eq!(panic_message(&s_payload), "boom");
        let str_payload: Box<dyn std::any::Any + Send> = Box::new("kaboom");
        assert_eq!(panic_message(&str_payload), "kaboom");
        let i_payload: Box<dyn std::any::Any + Send> = Box::new(42_i32);
        assert_eq!(panic_message(&i_payload), "<non-string panic payload>");
    }

    // ----- lifecycle helpers (DB-backed, issue #1700 review feedback) --
    //
    // The detached-spawn wrapper relies on two new lifecycle entry points:
    // `on_already_active` reconciles a `Pending` row to `Running` when
    // the orchestrator's pre-launch guard sees the process registry
    // already has a live entry, and `on_error_if_pending` writes `Error`
    // only when the row is still `Pending` (preserving `Suspended` and
    // any other recoverable state). These tests pin the DB contract of
    // each — `RecordingSink` would miss the read-side of
    // `on_error_if_pending` because that helper talks to `db` directly.

    fn fresh_pending_node(name: &str) -> (tempfile::TempDir, i64) {
        let (_tmp, mesh_id) = create_test_mesh(name, "https://github.com/alondero/buildmesh.git");
        let node = crate::services::agent_node::create_blocking_configured(
            crate::services::agent_node::NodeCreateParams {
                mesh_id,
                // The runner reads the path from the mesh row it looks up.
                path: "",
                branch: "", // branch_override = none — the helper resolves it
                provider: Some("claude"),
                source_issue: None,
                source_pr: None,
                source_pr_pinned_sha: None,
                use_worktree_override: None,
                name_override: Some(name),
                head_repo_owner: None,
                head_repo_clone_url: None,
                configuration: None,
                initial_prompt: None,
                operation: None,
            },
            true, // pending
        )
        .expect("create pending node")
        .node;
        (_tmp, node.id)
    }

    #[test]
    fn on_already_active_reconciles_pending_to_running() {
        // Issue #1700 review finding F1: `on_spawn_complete`'s `Spawning →
        // Running` conditional would silently no-op on the fresh `Pending`
        // row, leaving the frontend to ping-pong the badge back to
        // "Starting…" after the next refetch. `on_already_active` writes
        // `Running` directly so the row matches reality.
        let _db = ensure_pr_db();
        let (_tmp, node_id) = fresh_pending_node("already-active-pending");

        let before = crate::db::get_agent_node_by_id(node_id).expect("read before");
        assert_eq!(before.status, crate::models::SessionStatus::Pending);

        let sink = crate::agent::session_lifecycle::DbOnlySink;
        let wrote = session_lifecycle::on_already_active(&sink, node_id).expect("helper ok");
        assert!(wrote, "non-terminal Pending must accept the Running write");

        let after = crate::db::get_agent_node_by_id(node_id).expect("read after");
        assert_eq!(
            after.status,
            crate::models::SessionStatus::Running,
            "Pending row must reconcile to Running when the registry already has a live entry"
        );
    }

    #[test]
    fn on_error_if_pending_writes_error_for_pending_node() {
        // The detached-spawn wrapper's `ReportSkipped` arm relies on this:
        // a fresh `Pending` node whose stage-2 short-circuited must surface
        // as `Error` so the user can retry.
        let _db = ensure_pr_db();
        let (_tmp, node_id) = fresh_pending_node("err-if-pending");

        let sink = crate::agent::session_lifecycle::DbOnlySink;
        let wrote = session_lifecycle::on_error_if_pending(
            &sink,
            node_id,
            "spawn skipped before process launch",
        )
        .expect("helper ok");
        assert_eq!(
            wrote,
            session_lifecycle::PendingFailure::Failed,
            "Pending row must accept the Error write"
        );

        let after = crate::db::get_agent_node_by_id(node_id).expect("read after");
        assert_eq!(after.status, crate::models::SessionStatus::Error);
    }

    #[test]
    fn on_error_if_pending_preserves_suspended_node() {
        // Issue #1700 review finding F2: `SpawnOutcome::Skipped` is the
        // orchestrator's intentional "leave Suspended alone so the user's
        // Resume / Regenerate affordances stay reachable" signal
        // (`orchestrator.rs:117-122`). An unconditional `on_error` would
        // corrupt that recoverable state — `on_error_if_pending` reads
        // the current status and skips the write for non-`Pending` rows.
        let _db = ensure_pr_db();
        let (_tmp, node_id) = fresh_pending_node("err-preserve-suspended");
        crate::db::update_agent_node_status(node_id, crate::models::SessionStatus::Suspended)
            .expect("set suspended");

        let sink = crate::agent::session_lifecycle::DbOnlySink;
        let wrote = session_lifecycle::on_error_if_pending(
            &sink,
            node_id,
            "spawn skipped before process launch",
        )
        .expect("helper ok");
        assert_eq!(
            wrote,
            session_lifecycle::PendingFailure::Deferred,
            "Suspended row must NOT accept the Error write"
        );

        let after = crate::db::get_agent_node_by_id(node_id).expect("read after");
        assert_eq!(
            after.status,
            crate::models::SessionStatus::Suspended,
            "Suspended rows must be preserved verbatim — Resume / Regenerate \
             affordances depend on it"
        );
    }

    /// A failed status lookup is an *error*, not a deferral. The row's state
    /// is unknown and the node may still be stuck on `pending`, so the caller
    /// has to report a failure rather than fall silent.
    #[test]
    fn on_error_if_pending_reports_an_error_for_an_unknown_node() {
        let _db = ensure_pr_db();
        let sink = crate::agent::session_lifecycle::DbOnlySink;
        let outcome = session_lifecycle::on_error_if_pending(
            &sink,
            -1,
            "spawn skipped before process launch",
        );
        assert!(
            outcome.is_err(),
            "a node whose row is missing must surface as an error, not a deferral"
        );
    }

    /// The three outcomes the UI must tell apart: a failure, a deferral, and
    /// an operation that failed. The error case must not read as a deferral —
    /// that is what left a stuck node with no explanation.
    #[test]
    fn spawn_failure_report_keeps_an_error_apart_from_a_deferral() {
        let (failed, message) = spawn_failure_report(
            Ok(session_lifecycle::PendingFailure::Failed),
            "spawn failed",
        );
        assert!(failed, "a recorded Error is a failure");
        assert_eq!(message, "spawn failed");

        let (deferred, message) = spawn_failure_report(
            Ok(session_lifecycle::PendingFailure::Deferred),
            "spawn skipped before process launch",
        );
        assert!(!deferred, "a deliberately preserved row is not a failure");
        assert_eq!(message, "spawn skipped before process launch");

        let (failed, message) =
            spawn_failure_report(Err("database is locked".to_string()), "spawn failed");
        assert!(
            failed,
            "an unrecorded failure must still be reported as a failure"
        );
        assert!(
            message.contains("database is locked"),
            "the message must name why the failure could not be recorded: {message}"
        );
        assert!(
            message.starts_with("spawn failed"),
            "the message must keep the original reason: {message}"
        );
    }

    #[test]
    fn mesh_startup_commands_are_single_line_and_non_empty() {
        assert!(validate_startup_command("git pull && npm run build").is_ok());
        assert!(validate_startup_command("  ").is_err());
        assert!(validate_startup_command("one\ntwo").is_err());
        assert!(validate_startup_command("one\rtwo").is_err());
    }
}
