//! High-level spawn pipeline: intent dispatch plus the four phase calls.
//!
//! `spawn_with_intent` is the public seam and the sole owner of
//! `node-spawn-failed` / session-lifecycle Error (so Resume can call
//! `on_resume_failed`). `spawn_with_intent` acquires the in-flight claim,
//! then coordinates prepare → provision → launch → streams. Prepare
//! returns workspace params and launch params separately; provision
//! never sees PTY size or cascade overrides. Command construction,
//! process sandboxing, and attention-hook writes stay in their
//! dedicated modules.

use super::launch::launch_process;
use super::prepare::{prepare_context, PrepareOutcome, SpawnInFlightClaim};
use super::process::is_agent_already_running;
use super::provision::provision_workspace;
use super::reader::SpawnTimer;
use super::streams::start_streams;
use super::{ExplicitSpawnOverrides, ResumeCause, SpawnIntent, SpawnOutcome, SpawnRequest};
use crate::agent::session_lifecycle;
use crate::db;
use crate::diagnostics::ipc::IpcEmitter;

pub(crate) use super::prepare::SpawnOptions;

/// Durable node ownership held across prepare, provisioning, launch and
/// stream startup. Any subsystem that needs to retire a node uses the same
/// generic SQLite lease, so a stale cleanup cannot kill a spawn in flight.
struct DurableAgentSpawnLease {
    node_id: i64,
    generation: String,
    succeeded: bool,
}

impl DurableAgentSpawnLease {
    fn mark_succeeded(&mut self) {
        self.succeeded = true;
    }
}

impl Drop for DurableAgentSpawnLease {
    fn drop(&mut self) {
        if let Err(error) = db::release_agent_spawn(self.node_id, &self.generation, self.succeeded)
        {
            tracing::warn!(
                "spawn_with_intent: could not release durable node spawn lease for node {}: {}",
                self.node_id,
                error
            );
        }
    }
}

/// Pure decision for "given the stored CLI session id, the resume cause,
/// and whether the adapter auto-resumes on startup, what should
/// `spawn_with_intent` do?". The Skip variants are the regression-pin
/// for issue #949: a future refactor that re-introduces an `on_idle`
/// call inside the Skip arms fails review by virtue of the decision
/// being a single enum variant.
///
/// Startup discovery includes missing identities for recovery. If recovery
/// cannot find one, keep the node Suspended for explicit Regenerate.
pub(crate) fn decide_startup_resume(
    cli_session_id: Option<&str>,
    cause: ResumeCause,
    auto_resume_on_startup: bool,
) -> ResumeSkipDecision {
    let stored = cli_session_id.filter(|s| !s.is_empty());
    match (cause, stored) {
        (ResumeCause::Startup, None) => ResumeSkipDecision::SkipSuspended,
        (_, None) => ResumeSkipDecision::NoSessionId,
        (ResumeCause::Startup, Some(_id)) if !auto_resume_on_startup => {
            ResumeSkipDecision::SkipAdapterDeclines
        }
        (_, Some(id)) => ResumeSkipDecision::Proceed(id.to_string()),
    }
}

/// Decision surface for the Startup resume-skip path (issue #949 /
/// PR #1121). See [`decide_startup_resume`] for the full rationale —
/// in short: every `Skip*` variant MUST be paired with a
/// `SpawnOutcome::Skipped(node)` return path that does NOT call any
/// `sink.write_status`. The node stays `Suspended` so the user's
/// Resume / Regenerate affordances remain reachable.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) enum ResumeSkipDecision {
    /// The Startup resume is not viable (missing or empty
    /// `cli_session_id`); return `SpawnOutcome::Skipped(node)` without
    /// touching `agent_nodes.status`. The node stays `Suspended`.
    SkipSuspended,
    /// The Startup resume is not viable because the adapter declines
    /// (`auto_resume_on_startup() == false`); return
    /// `SpawnOutcome::Skipped(node)` without touching
    /// `agent_nodes.status`. The node stays `Suspended`.
    SkipAdapterDeclines,
    /// The Explicit (user-driven) resume is not viable because there
    /// is no captured session id; the caller surfaces this as an
    /// `Err`. Distinct from `SkipSuspended` because the user expects
    /// an error toast, not a silent no-op.
    NoSessionId,
    /// The resume IS viable; the caller continues the spawn flow and
    /// the captured `cli_session_id` is returned.
    Proceed(String),
}

// Public Tauri command interface

pub(super) fn prepare_initial_prompt(
    node: &crate::models::AgentNode,
    intent: &SpawnIntent,
    provider: crate::models::Provider,
    app_data_dir: Option<&std::path::Path>,
) -> Result<Option<String>, String> {
    let Some(prompt) = intent.initial_prompt() else {
        return Ok(None);
    };
    let is_mesh_command = matches!(intent, SpawnIntent::Command { .. });
    if is_mesh_command && !provider.adapter().descriptor().is_plain_terminal {
        return Err("Mesh commands require a Terminal harness".to_string());
    }
    if !provider.adapter().descriptor().accepts_initial_prompt() && !is_mesh_command {
        tracing::warn!(
            "spawn_with_intent: provider '{}' does not accept an initial prompt; skipping {} bytes",
            node.provider,
            prompt.as_str().len()
        );
        return Ok(None);
    }
    let text = prompt.into_string();
    if matches!(intent, SpawnIntent::Handover { .. }) {
        crate::agent::handover::prepare(node, provider, &text, app_data_dir)
            .map(|prepared| Some(prepared.into_prompt()))
    } else {
        Ok(Some(text))
    }
}

/// Prepare a handover prompt, optionally removing a node the caller created
/// for this selection if staging fails. The staging error is returned either
/// way so `spawn_with_intent` can report the failed spawn.
pub(super) fn prepare_handover_prompt(
    node: &crate::models::AgentNode,
    intent: &SpawnIntent,
    provider: crate::models::Provider,
    cleanup_new_node_on_handover_failure: bool,
    app_data_dir: Option<std::path::PathBuf>,
) -> Result<Option<String>, String> {
    match prepare_initial_prompt(node, intent, provider, app_data_dir.as_deref()) {
        Ok(prompt) => Ok(prompt),
        Err(error) if !cleanup_new_node_on_handover_failure => Err(error),
        Err(error) => match crate::services::agent_node::delete(node.id, false) {
            Ok(()) => Err(error),
            Err(cleanup_error) => Err(format!(
                "{error}; could not remove the unstarted node: {cleanup_error}"
            )),
        },
    }
}

/// Start an Agent Node from a domain intent.
///
/// The durable node is the source of truth for provider, path, and session
/// identity. Callers only select the reason for starting it and the initial
/// terminal size; low-level `SpawnOptions` stays inside this module while
/// existing callers migrate to the intent seam.
///
/// ## Resume-skip decision (issue #949, PR #1121)
///
/// `spawn_with_intent` previously wrote `Idle` for every Startup-resume
/// branch it couldn't honour, which silently dropped Suspended nodes with
/// no UI recovery affordance. The fix was to short-circuit these branches
/// to `SpawnOutcome::Skipped` WITHOUT touching `agent_nodes.status` —
/// leaving them as `Suspended` so the user can drive the new Resume /
/// Regenerate affordances.
///
/// [`decide_startup_resume`] is the testable surface of that contract:
/// it takes only the three facts the decision depends on (the stored
/// `cli_session_id`, the cause, and whether the adapter auto-resumes on
/// startup) and returns the decided outcome. The Skip variants in
/// particular must NEVER trigger a sink write — the regression test in
/// `mod tests` pins the decision matrix.
pub(crate) async fn spawn_with_intent(
    app: &tauri::AppHandle,
    request: SpawnRequest,
) -> Result<SpawnOutcome, String> {
    // The handover stages into the profile directory of the store installed at
    // startup; the store-scoped twin below is the same path for a caller that
    // owns its store (issue #1482).
    let store = crate::preferences::default_store();
    spawn_with_intent_from(store.as_ref(), app, request).await
}

pub(super) trait SpawnEffects {
    fn run_phases<'a>(
        &'a self,
        claim: &'a SpawnInFlightClaim,
        opts: SpawnOptions,
    ) -> std::pin::Pin<Box<dyn std::future::Future<Output = Result<(), String>> + Send + 'a>>;

    fn report_failure(
        &self,
        node_id: i64,
        is_resume_intent: bool,
        new_conversation_failed: bool,
        error: &str,
    );
    fn deliver_typed_prompt(&self, node_id: i64, provider: crate::models::Provider, prompt: String);
    fn emit_spawn_completed(&self, node_id: i64);
}

struct AppSpawnEffects<'a> {
    app: &'a tauri::AppHandle,
}

impl SpawnEffects for AppSpawnEffects<'_> {
    fn run_phases<'a>(
        &'a self,
        claim: &'a SpawnInFlightClaim,
        opts: SpawnOptions,
    ) -> std::pin::Pin<Box<dyn std::future::Future<Output = Result<(), String>> + Send + 'a>> {
        Box::pin(spawn_agent_inner(self.app, claim, opts))
    }

    fn report_failure(
        &self,
        node_id: i64,
        is_resume_intent: bool,
        new_conversation_failed: bool,
        error: &str,
    ) {
        report_spawn_failure(
            self.app,
            node_id,
            is_resume_intent,
            new_conversation_failed,
            error,
        );
    }

    fn deliver_typed_prompt(
        &self,
        node_id: i64,
        provider: crate::models::Provider,
        prompt: String,
    ) {
        super::startup_prompt::deliver_after_boot(self.app.clone(), node_id, provider, prompt);
    }

    fn emit_spawn_completed(&self, node_id: i64) {
        let _ = self.app.emit_ipc(
            "node-spawn-completed",
            crate::commands::agent::NodeSpawnCompletedPayload { node_id },
        );
    }
}

/// Explicit-store path — the caller owns the store.
///
/// `store` is the preferences store whose profile directory the handover
/// stages into. `None` is the "no store installed" case, which the ambient
/// path reaches before startup finishes — the handover then reports that the
/// app data directory is unavailable, exactly as it always has.
pub(crate) async fn spawn_with_intent_from(
    store: Option<&crate::preferences::PreferencesStore>,
    app: &tauri::AppHandle,
    request: SpawnRequest,
) -> Result<SpawnOutcome, String> {
    spawn_with_intent_inner(store, request, &AppSpawnEffects { app }).await
}

pub(super) async fn spawn_with_intent_inner<E: SpawnEffects + Sync>(
    store: Option<&crate::preferences::PreferencesStore>,
    request: SpawnRequest,
    effects: &E,
) -> Result<SpawnOutcome, String> {
    let SpawnRequest {
        node_id,
        intent,
        terminal_size,
        explicit,
        worktree_policy,
        lifecycle_lease,
        cleanup_new_node_on_handover_failure,
    } = request;
    // Bind the type name so the `ExplicitSpawnOverrides` re-export stays
    // live at the module scope (the destructure pattern alone doesn't
    // count as a use). The value flows through to `SpawnOptions` below;
    // the annotation is the only thing this line adds.
    let explicit: ExplicitSpawnOverrides = explicit;
    // Claim before reading/clearing identity: a duplicate Fresh request must
    // not erase the winner's identity or move its recovery timestamp.
    let Some(claim) = SpawnInFlightClaim::try_claim(node_id) else {
        let node = db::get_agent_node_by_id(node_id).map_err(|e| e.to_string())?;
        return Ok(SpawnOutcome::Skipped(node));
    };
    let node = db::get_agent_node_by_id(node_id).map_err(|e| e.to_string())?;
    if db::legacy_retirement::pending(node_id).map_err(|error| error.to_string())? {
        return Err(
            "Legacy retirement is still stopping this node. Retry after cleanup finishes.".into(),
        );
    }
    let mut durable_claim = if lifecycle_lease {
        let claim = db::claim_agent_spawn(node_id)
            .map_err(|e| e.to_string())?
            .map(|generation| DurableAgentSpawnLease {
                node_id,
                generation,
                succeeded: false,
            });
        if claim.is_none()
            && db::agent_cleanup_claim(node_id)
                .map_err(|e| e.to_string())?
                .is_some()
        {
            tracing::info!(
                "spawn_with_intent: cleanup generation owns node {}, deferring resume",
                node_id
            );
            return Ok(SpawnOutcome::Skipped(node));
        }
        claim
    } else {
        None
    };
    if matches!(
        intent,
        SpawnIntent::Resume {
            cause: ResumeCause::Startup
        }
    ) && node.status != crate::models::SessionStatus::Suspended
    {
        return Ok(SpawnOutcome::Skipped(node));
    }
    let provider = crate::agent::provider::resolve_node_provider(&node);
    let adapter = provider.adapter();
    let is_resume_intent = matches!(intent, SpawnIntent::Resume { .. });

    // Issue #1550 — the cause travels from the intent to argv composition
    // so a regenerate-on-the-same-harness can branch off the captured
    // transcript (`AgentProvider::resume_args_fork`) instead of appending to
    // it. Read before `resume` is computed below, which borrows `intent`.
    let resume_cause = match &intent {
        SpawnIntent::Resume { cause } => *cause,
        _ => ResumeCause::Explicit,
    };

    let resume = match &intent {
        SpawnIntent::Resume { cause } => {
            let decision = decide_startup_resume(
                node.cli_session_id.as_deref(),
                *cause,
                adapter.descriptor().auto_resume_on_startup,
            );
            match decision {
                // Startup resume with no cli_session_id: there is nothing
                // for us to resume. DO NOT write Idle -- that was the
                // silent-drop bug that stranded Suspended OpenCode /
                // Terminal nodes with no UI recovery affordance.
                // Leaving the status as Suspended means the user can
                // click the new Resume button in the sidebar / header
                // to retry with ResumeCause::Explicit. The
                // auto_resume_agent_nodes caller in commands/agent.rs
                // queries db::list_suspended_nodes so the row is
                // always already Suspended here; the prior on_idle
                // was redundant at best and silently destructive.
                ResumeSkipDecision::SkipSuspended
                // Startup resume but the adapter declines (OpenCode,
                // Terminal -- they have no --resume flag and no
                // auto-resume). DO NOT write Idle (same rationale as
                // the cli_session_id-missing branch above): the node
                // stays Suspended so the user's new Resume button can
                // retry later, or the node can be regenerated to a
                // different provider. The user-driven causes
                // (`ResumeCause::Explicit` from Retry Resume / Resume and
                // `ResumeCause::Regenerate` from a same-harness provider
                // swap) are not affected -- the explicit user's
                // expectation is that we try the captured session id
                // via `supports_resume()`, not that we silently skip.
                | ResumeSkipDecision::SkipAdapterDeclines => {
                    return Ok(SpawnOutcome::Skipped(node));
                }
                ResumeSkipDecision::NoSessionId => {
                    // There is nothing to resume, so launching fresh is the
                    // only meaningful action. This used to be an error, which
                    // was wrong twice over: it surfaced a toast on a node the
                    // user could act on only by guessing, and it became a
                    // tight relaunch loop once a client asked to resume an id
                    // the backend had just discarded (issue #2137) — the
                    // frontend's status rollback put the node straight back
                    // to `idle` and the idle-keyed auto-spawn re-fired with no
                    // delay. Reaching here now means the caller's intent is
                    // satisfied by a fresh conversation, so fall through with
                    // `resume = None` rather than failing.
                    tracing::info!(
                        "spawn_with_intent: node {} was asked to resume but has no stored session \
                         id; starting a fresh conversation instead",
                        node.id
                    );
                    None
                }
                // Adapter cannot honour a resume arg (OpenCode,
                // Terminal -- no --resume flag) under an Explicit
                // cause: fall through to a fresh process launch while
                // retaining the captured id. Unlike an explicit Fresh
                // intent, this preserves the identity so a future
                // Regenerate to a resumable harness can still pick it up.
                // Without this, the user-driven Resume button on a
                // Suspended OpenCode node would surface a toast instead
                // of starting fresh on the same worktree.
                ResumeSkipDecision::Proceed(id) => Some(id),
            }
        }
        _ => None,
    };

    if is_agent_already_running(&node_id) {
        return Ok(SpawnOutcome::AlreadyActive(node));
    }

    // Handover staging writes a file; keep that I/O off the async runtime.
    let prefill_result = if matches!(intent, SpawnIntent::Handover { .. }) {
        let prompt_node = node.clone();
        let prompt_intent = intent.clone();
        let app_data_dir = store.map(|store| store.profile_dir().to_path_buf());
        crate::commands::run_blocking("prepare_handover_prompt", move || {
            prepare_handover_prompt(
                &prompt_node,
                &prompt_intent,
                provider,
                cleanup_new_node_on_handover_failure,
                app_data_dir,
            )
        })
        .await
    } else {
        prepare_initial_prompt(&node, &intent, provider, None)
    };
    let prefill = match prefill_result {
        Ok(prefill) => prefill,
        Err(error) => {
            effects.report_failure(node_id, is_resume_intent, false, &error);
            return Err(error);
        }
    };
    if adapter.descriptor().requires_initial_prompt
        && resume.is_none()
        && prefill.as_deref().is_none_or(|text| text.trim().is_empty())
    {
        let error = crate::services::agent_node::initial_prompt_required(&adapter.ui().label);
        effects.report_failure(node_id, is_resume_intent, false, &error);
        return Err(error);
    }
    // A harness without CLI prefill launches plain and has the prompt typed
    // into its PTY once the TUI has booted.
    let (prefill, typed_prompt) =
        split_initial_prompt(adapter.descriptor().supports_prefill, prefill);

    if let Some(plan) = node
        .launch_configuration
        .as_ref()
        .and_then(|c| c.resolved.as_ref())
    {
        let plan = plan.clone();
        let overrides = crate::preferences::launch_configurations::LaunchOverrides {
            model: explicit.model.clone(),
            effort: explicit.effort.clone(),
            extra_args: explicit.extra_args.clone(),
            agent: explicit.agent.clone(),
        };
        // Explicit user overrides become the next saved launch; absent overrides
        // preserve the snapshot without consulting today's defaults or routes.
        if let Err(error) = crate::commands::run_blocking("resolve_launch_snapshot", move || {
            let resolved =
                crate::preferences::launch_configurations::resolve_snapshot(&plan, &overrides)?;
            crate::db::set_node_launch_snapshot(
                node_id,
                &crate::preferences::launch_configurations::snapshot(resolved),
            )
            .map_err(String::from)
        })
        .await
        {
            effects.report_failure(node_id, is_resume_intent, false, &error);
            return Err(error);
        }
    }

    if intent_replaces_conversation(&intent) {
        // Every non-resume intent is a deliberate new conversation, so no old harness identity
        // may survive it. In particular, self-assigning providers persist
        // their new id fill-only after launch; retaining an old id here would
        // make the next startup resume the wrong conversation.
        if let Err(error) = db::clear_cli_session_id(node_id).map_err(|e| e.to_string()) {
            effects.report_failure(node_id, is_resume_intent, false, &error);
            return Err(error);
        }
    }

    let buildmesh_assigns_id =
        adapter.descriptor().supports_resume && !adapter.self_assigns_session_id();
    let resumes_unstarted_conversation = node
        .lifecycle
        .as_ref()
        .is_some_and(|lifecycle| lifecycle.new_conversation_failed == Some(true));
    let new_conversation_failed =
        buildmesh_assigns_id && (resume.is_none() || resumes_unstarted_conversation);

    let result = effects
        .run_phases(
            &claim,
            SpawnOptions {
                session_id: node_id,
                provider,
                resume,
                // Issue #1550 — the intent's cause decides the resume flag
                // shape. Only `Resume` intents carry a meaningful cause; a
                // fresh spawn records `Explicit` so an accidental
                // `resume: Some(..)` on a non-resume intent still composes the
                // in-place resume args rather than a fork.
                resume_cause,
                rows: terminal_size.rows,
                cols: terminal_size.cols,
                prefill,
                node: Some(node.clone()),
                // Issue #1358: per-spawn extra_args ride the explicit layer
                // through to launch, where `resolve_spawn_config`
                // capability-masks them against `HarnessCapabilities
                // .supports_extra_args` (Terminal drops; every interactive
                // harness keeps).
                explicit_extra_args: explicit.extra_args,
                // Cascade layer-1 overrides flow through verbatim. Empty /
                // whitespace-only values are normalised at `cascade_inputs_for`
                // in `command` so the cascade falls through to the next layer
                // rather than forwarding a synthetic blank arg to the harness
                // (issue #1148 AC #32 + #1155 AC #3).
                explicit_model: explicit.model,
                explicit_effort: explicit.effort,
                explicit_agent: explicit.agent,
                // #1219: per-step wall-clock budget from the AST.
                // Threaded into SpawnOptions → LaunchParams so the launch
                // phase logs it (and a future process-level watchdog can
                // consume it without re-deriving from the AST). Circuit-level
                // enforcement reads the graph node in `observe_waits`.
                // `Some(0)` is collapsed to `None` at the carrier seam
                // (`resolve_circuit_spawn_inputs` for circuit authors,
                // `ExplicitSpawnOverrides` for direct spawn requests) so
                // we never wire an instant-expiry timeout through.
                explicit_timeout_seconds: explicit.timeout_seconds,
                worktree_policy,
            },
        )
        .await;

    let outcome = match result {
        Ok(()) => {
            if let Some(claim) = durable_claim.as_mut() {
                claim.mark_succeeded();
            }
            if let Some(prompt) = typed_prompt {
                effects.deliver_typed_prompt(node_id, provider, prompt);
            }
            let refreshed = db::get_agent_node_by_id(node_id).map_err(|e| e.to_string())?;
            effects.emit_spawn_completed(node_id);
            Ok(SpawnOutcome::Started(refreshed))
        }
        Err(error) => {
            effects.report_failure(node_id, is_resume_intent, new_conversation_failed, &error);
            Err(error)
        }
    };
    drop(durable_claim);
    drop(claim);
    outcome
}

pub(super) fn record_launch_failure(
    sink: &dyn session_lifecycle::SessionLifecycleSink,
    node_id: i64,
    is_resume_intent: bool,
    new_conversation_failed: bool,
    error: &str,
) -> Result<(), String> {
    if new_conversation_failed {
        session_lifecycle::on_new_conversation_failed(sink, node_id, error, is_resume_intent)
    } else if is_resume_intent {
        session_lifecycle::on_resume_failed(sink, node_id, error)
    } else {
        // Carry the reason into the lifecycle payload. The persisted snapshot
        // is what a restarted app reads back and what rides the
        // `agent-lifecycle` event, and the generic "agent process error"
        // fallback hides the diagnosis — the user is left with a red node and
        // no cause (Resume already keeps its reason through
        // `on_resume_failed`).
        session_lifecycle::on_spawn_failed(sink, node_id, error)
    }
}

fn report_spawn_failure(
    app: &tauri::AppHandle,
    node_id: i64,
    is_resume_intent: bool,
    new_conversation_failed: bool,
    error: &str,
) {
    // A lifecycle write that fails leaves the row where it was, so the reason
    // the user is shown says the failure could not be recorded — a failure
    // nobody can see is the failure this change exists to remove.
    let mut reported = error.to_string();
    if let Err(write_error) = record_launch_failure(
        &session_lifecycle::AppSessionLifecycleSink { app },
        node_id,
        is_resume_intent,
        new_conversation_failed,
        error,
    ) {
        let launch = if is_resume_intent { "resume" } else { "spawn" };
        tracing::error!(
            "create_*_node: node {node_id} {launch} failure could not be recorded: {write_error}"
        );
        reported = crate::commands::agent::unrecorded_failure(error, &write_error);
    }
    let _ = app.emit_ipc(
        "node-spawn-failed",
        crate::commands::agent::NodeSpawnFailedPayload {
            node_id,
            error: reported,
            node_failed: true,
        },
    );
}

/// Route an accepted initial prompt: onto the launch argv when the harness
/// has CLI prefill, otherwise to typed delivery after startup. Returns
/// `(argv prefill, typed prompt)`; at most one is `Some`.
pub(super) fn split_initial_prompt(
    supports_prefill: bool,
    prompt: Option<String>,
) -> (Option<String>, Option<String>) {
    if supports_prefill {
        (prompt, None)
    } else {
        (None, prompt.filter(|text| !text.trim().is_empty()))
    }
}

/// Whether this request intentionally discards the node's prior conversation.
/// A Resume request can still launch a fresh process for a non-resumable
/// adapter, but that is not user intent to replace the captured identity.
pub(super) fn intent_replaces_conversation(intent: &SpawnIntent) -> bool {
    !matches!(intent, SpawnIntent::Resume { .. })
}

/// Transitional implementation retained while transport callers migrate to
/// [`spawn_with_intent`]. It borrows the caller's in-flight claim and sequences
/// the four spawn phases. Phase modules return `Result` and do not emit
/// `node-spawn-failed` or write session-lifecycle Error — that stays here
/// via [`spawn_with_intent`].
pub(crate) async fn spawn_agent_inner(
    app: &tauri::AppHandle,
    _claim: &SpawnInFlightClaim,
    opts: SpawnOptions,
) -> Result<(), String> {
    tracing::info!(
        "spawn_agent_inner: session_id={}, provider={:?}, resume={:?}, size={}x{}",
        opts.session_id,
        opts.provider,
        opts.resume,
        opts.cols,
        opts.rows
    );

    let timer = SpawnTimer::new(opts.session_id);

    match prepare_context(app, opts, &timer).await? {
        PrepareOutcome::Skipped => {}
        PrepareOutcome::Ready(phases) => {
            let provisioned = provision_workspace(app, phases.workspace, &timer).await?;
            let launched = launch_process(app, provisioned, phases.launch, &timer).await?;
            start_streams(app, launched, &timer).await?;
        }
    }

    tracing::info!("spawn_agent_inner: complete");
    timer.total();
    Ok(())
}
