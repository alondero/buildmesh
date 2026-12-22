//! Circuit spawn overrides and two-stage agent launch (issue #1660).

use std::collections::HashSet;
use std::path::Path;

use crate::diagnostics::ipc::IpcEmitter;
use tauri::AppHandle;

use crate::agent::spawn::ExplicitSpawnOverrides;
use crate::circuit::model::CircuitNodeKind;
use crate::circuit::stepper::RunView;
use crate::db;
use crate::models::{EnvType, SessionStatus};
use crate::preferences::PreferencesStore;
use crate::session_naming::{
    agent_reviewer_node_name, disambiguate_node_name, issue_node_name, issue_reviewer_node_name,
    pr_node_name, pr_reviewer_node_name,
};

use super::{begin_circuit_spawn, run_accepts_effects, CircuitSpawnPermit};

pub(super) fn resolve_circuit_spawn_inputs(
    kind: &CircuitNodeKind,
) -> Result<ResolvedCircuitSpawn, String> {
    let CircuitNodeKind::SpawnAgentNode {
        prompt,
        name,
        provider,
        model,
        effort,
        extra_args,
        timeout_seconds,
    } = kind
    else {
        return Err(format!(
            "node is not a spawn node (got {:?})",
            std::mem::discriminant(kind)
        ));
    };
    // Provider: preserve the user-authored string for the `agent_nodes.provider`
    // row column. An unknown id stays as-is — the row carries the
    // user-authored value, and `Provider::from_db_str`'s Anthropic
    // fallback in `spawn_with_intent` handles legacy / mistyped ids.
    let provider_str = provider.clone();
    let prompt = prompt.clone();
    let name = name.clone();
    // `timeout_seconds = 0` collapses to absent so a zero-int overflow
    // at save time can't accidentally request an instant expiry.
    let timeout_seconds = timeout_seconds.filter(|&t| t > 0);
    let explicit = ExplicitSpawnOverrides {
        model: model
            .as_deref()
            .and_then(non_empty_trim)
            .map(str::to_string),
        effort: effort
            .as_deref()
            .and_then(non_empty_trim)
            .map(str::to_string),
        extra_args: extra_args
            .as_deref()
            .and_then(non_empty_trim)
            .map(str::to_string),
        timeout_seconds,
        // SpawnAgentNode carries no agent slot in this slice (issue
        // #2716 publishes agent via Launch Configurations + the
        // application default); the resolver still sees the frozen
        // review configuration's agent through `resolve_review_spawn_inputs`.
        agent: None,
    };
    Ok(ResolvedCircuitSpawn {
        prompt,
        name,
        provider_str,
        explicit,
    })
}

/// Mirrors `cascade_inputs_for`'s whitespace trim so the seam collapses
/// "   " / "\t\n" / "" to `None` before reaching the cascade (issue
/// #1148 AC #32). Inline rather than reaching into `crate::agent::spawn`
/// — this is the seam boundary for the cascade, not a place to deepen
/// the dependency surface.
pub(super) fn non_empty_trim(s: &str) -> Option<&str> {
    let trimmed = s.trim();
    if trimmed.is_empty() {
        None
    } else {
        Some(trimmed)
    }
}

pub(super) fn inherited_review_provider(
    explicit: Option<&str>,
    parent_provider: Option<&str>,
) -> Option<String> {
    explicit
        .and_then(non_empty_trim)
        .or_else(|| parent_provider.and_then(non_empty_trim))
        .map(str::to_string)
}

/// Apply the reviewer-specific part of the spawn cascade. Circuit-authored
/// values remain the highest-precedence layer; node-started review context is
/// the next layer, and the reviewed agent's provider is the final reviewer
/// fallback before the ordinary mesh/application cascade.
pub(super) fn resolve_review_spawn_inputs(
    view: &RunView,
    node_id: &str,
    provider: Option<String>,
    mut explicit: ExplicitSpawnOverrides,
    parent_provider: Option<&str>,
) -> (Option<String>, ExplicitSpawnOverrides) {
    if !is_review_spawn_step(view, node_id) {
        return (provider, explicit);
    }

    if let Some(configuration) = frozen_review_configuration(view, node_id) {
        explicit.model = configuration.model;
        explicit.effort = configuration.effort;
        explicit.extra_args = configuration.extra_args;
        explicit.agent = configuration.agent;
        return (Some(configuration.id), explicit);
    }

    let source_provider = view
        .context
        .get("source.provider")
        .and_then(non_empty_trim)
        .map(str::to_string);
    let source_model = view
        .context
        .get("source.model")
        .and_then(non_empty_trim)
        .map(str::to_string);
    let source_effort = view
        .context
        .get("source.effort")
        .and_then(non_empty_trim)
        .map(str::to_string);

    let configured_review_provider = view
        .context
        .get("review.provider")
        .and_then(non_empty_trim)
        .map(str::to_string);

    // The built-in node-review preset is reused across runs. Its graph row is
    // deliberately shared, so a provider persisted there is historical state
    // from whichever agent first created the row, not a reviewer preference.
    // A configured reviewer provider is the independent adversarial default;
    // the source agent is the fallback. Authored Circuits keep their explicit
    // reviewer provider as the highest-precedence layer.
    let provider = if crate::circuit::lineage::RunLineage::decode(|key| view.context.get(key))
        .is_local_preset()
    {
        configured_review_provider
            .or(source_provider)
            .or_else(|| inherited_review_provider(None, parent_provider))
    } else {
        provider
            .filter(|value| !value.trim().is_empty())
            .or(configured_review_provider)
            .or(source_provider)
            .or_else(|| inherited_review_provider(None, parent_provider))
    };
    if crate::circuit::lineage::RunLineage::decode(|key| view.context.get(key)).is_local_preset() {
        // Saved built-in graphs and source.* snapshots copied the legacy
        // mesh columns. They are not reviewer-specific configuration. Let
        // launch resolve the selected harness's mesh/application defaults.
        explicit.model = None;
        explicit.effort = None;
        explicit.agent = None;
    } else {
        explicit.model = explicit.model.or(source_model);
        explicit.effort = explicit.effort.or(source_effort);
    }
    (provider, explicit)
}

fn frozen_review_configuration(
    view: &RunView,
    node_id: &str,
) -> Option<crate::preferences::spawn_configurations::SpawnConfiguration> {
    view.context
        .get(&format!("review.launch.{node_id}"))
        .and_then(|value| serde_json::from_str(value).ok())
}

pub(super) struct ReviewSpawnResolution {
    pub(super) parent_agent_node_id: Option<i64>,
    pub(super) provider: Option<String>,
    pub(super) explicit: ExplicitSpawnOverrides,
}

/// Resolve all reviewer-specific spawn state in one place. Parent provider
/// observation is supplied by the orchestration layer so this decision seam
/// stays independent of SQLite and can be tested with an in-memory view.
pub(super) fn resolve_review_spawn_configuration(
    view: &RunView,
    node_id: &str,
    provider: Option<String>,
    explicit: ExplicitSpawnOverrides,
    parent_provider: Option<&str>,
) -> ReviewSpawnResolution {
    let parent_agent_node_id = resolve_step_parent_agent_id(view, node_id);
    let (provider, explicit) =
        resolve_review_spawn_inputs(view, node_id, provider, explicit, parent_provider);
    ReviewSpawnResolution {
        parent_agent_node_id,
        provider,
        explicit,
    }
}

pub(super) fn is_review_spawn_step(view: &RunView, node_id: &str) -> bool {
    ((crate::circuit::lineage::RunLineage::decode(|key| view.context.get(key)).is_local_preset()
        || view.graph.is_issue_driven_autopilot_review())
        && node_id == "reviewer")
        || view.graph.nodes.iter().any(|node| {
            matches!(
                &node.kind,
                CircuitNodeKind::ReviewVerdict { target_node_id }
                    if target_node_id.as_deref() == Some(node_id)
            )
        })
}

/// `create_pending` pick a random name, which the LLM later renames from the
pub(super) fn circuit_step_node_name(
    view: &RunView,
    node_id: &str,
    authored: Option<&str>,
    taken: &HashSet<String>,
) -> Option<String> {
    // The built-in review preset's graph row is shared and its reviewer name
    // is a role label ("Code reviewer"), not author intent for this run — the
    // same reason `resolve_review_spawn_inputs` ignores its stored provider.
    let preset_reviewer = crate::circuit::lineage::RunLineage::decode(|key| view.context.get(key))
        .is_local_preset()
        && is_review_spawn_step(view, node_id);
    let authored = authored.filter(|_| !preset_reviewer);
    if let Some(name) = authored.and_then(non_empty_trim) {
        return Some(name.to_string());
    }
    let base = if is_review_spawn_step(view, node_id) {
        let issue_title = view.context.get("issue.title").unwrap_or("");
        if let Some(pr) = context_number(view, "pr.number") {
            let pr_title = view.context.get("pr.title").unwrap_or(issue_title);
            pr_reviewer_node_name(pr, pr_title)
        } else if let Some(issue) = context_number(view, "issue.number") {
            issue_reviewer_node_name(issue, issue_title)
        } else {
            let source_name = view.context.get("source.name").and_then(non_empty_trim)?;
            agent_reviewer_node_name(source_name)
        }
    } else if let Some(issue) = context_number(view, "issue.number") {
        issue_node_name(issue, view.context.get("issue.title").unwrap_or(""))
    } else {
        let pr = context_number(view, "pr.number")?;
        pr_node_name(pr, view.context.get("pr.title").unwrap_or(""))
    };
    Some(disambiguate_node_name(&base, taken))
}

fn context_number(view: &RunView, key: &str) -> Option<i64> {
    view.context.get(key).and_then(|value| value.parse().ok())
}

/// Names already used by the mesh's agent nodes. Archived nodes keep their
/// names reserved (see `disambiguate_node_name`).
fn step_node_name(
    mesh_id: i64,
    view: &RunView,
    node_id: &str,
    authored: Option<&str>,
) -> Result<Option<String>, String> {
    let taken: HashSet<String> = db::list_agent_nodes_by_mesh(mesh_id)
        .map_err(|e| e.to_string())?
        .into_iter()
        .filter_map(|node| node.worktree_name)
        .collect();
    Ok(circuit_step_node_name(view, node_id, authored, &taken))
}

/// Resolve the activity parent agent for a circuit step from its upstream
/// agent step, falling back to the borrowed source for review steps.
pub(super) fn resolve_step_parent_agent_id(view: &RunView, node_id: &str) -> Option<i64> {
    view.graph
        .nearest_upstream_agent_step(node_id)
        .and_then(|parent_step| view.step(&parent_step).and_then(|step| step.agent_node_id))
        .or_else(|| {
            is_review_spawn_step(view, node_id)
                .then(|| view.context.source_agent_id())
                .flatten()
        })
}

/// The output of [`resolve_circuit_spawn_inputs`]: the prompt + name
/// carried through verbatim, the optional per-step provider string for
/// `create_pending`, the layer-1 cascade override for
/// `SpawnRequest::with_explicit(...)`. The orchestrator doesn't
/// surface a resolved `Provider` here because `spawn_with_intent`
/// recomputes it from the `agent_nodes.provider` row it just wrote —
/// carrying a duplicate would be speculative generality.
#[derive(Debug)]
pub(super) struct ResolvedCircuitSpawn {
    /// Author-authored prompt, carried verbatim — Mustache resolution
    /// happens in the wrapper against `view.context`.
    pub(super) prompt: String,
    /// Author-authored agent node name, carried verbatim.
    pub(super) name: Option<String>,
    /// User-authored provider string for the `agent_nodes.provider`
    /// column. `None` = fall through to the mesh's default at spawn.
    pub(super) provider_str: Option<String>,
    /// Per-step cascade layer-1 override; passed to
    /// `SpawnRequest::with_explicit(...)`.
    pub(super) explicit: ExplicitSpawnOverrides,
}

/// The SpawnAgentNode effect: create the pending row (stage-1), wire it
/// to the step, then schedule stage-2 in the background — mirroring the
/// autopilot launch order minus the GitHub ledger.
pub(super) fn circuit_spawn_intent(
    delivery: crate::agent::launch::InitialPromptDelivery,
    prompt: &str,
) -> crate::agent::spawn::SpawnIntent {
    use crate::agent::launch::InitialPromptDelivery;
    use crate::agent::spawn::SpawnIntent;

    match delivery {
        InitialPromptDelivery::Prefill | InitialPromptDelivery::AutoSubmit => SpawnIntent::Loop {
            initial_prompt: prompt.to_string(),
        },
        InitialPromptDelivery::Fresh | InitialPromptDelivery::InjectAfterSpawn => {
            SpawnIntent::Fresh
        }
    }
}

struct InitialPromptOwnership<'a> {
    run_id: i64,
    cancellation: &'a super::CircuitEffectBatchPermit,
    fence: Option<&'a crate::services::circuit_prompt::InitialDeliveryFence>,
}

fn deliver_circuit_initial_prompt(
    app: &AppHandle,
    node_id: i64,
    prompt: &str,
    delivery: crate::agent::launch::InitialPromptDelivery,
    expected_input: Option<&str>,
    ownership: InitialPromptOwnership<'_>,
) {
    use crate::agent::launch::InitialPromptDelivery;
    let InitialPromptOwnership {
        run_id,
        cancellation,
        fence,
    } = ownership;

    if let Some(fence) = fence {
        match crate::services::circuit_prompt::initial_pending(fence) {
            Ok(false) => return,
            Ok(true) => {}
            Err(error) => {
                crate::services::circuit_prompt::initial_delivery_uncertain(
                    app,
                    Some(fence),
                    &format!("Initial prompt readiness could not be checked: {error}"),
                );
                return;
            }
        }
    }

    let result = match delivery {
        InitialPromptDelivery::Prefill | InitialPromptDelivery::InjectAfterSpawn
            if expected_input.is_none() =>
        {
            Err("Initial prompt lost its process/input ownership before delivery".into())
        }
        InitialPromptDelivery::Prefill | InitialPromptDelivery::InjectAfterSpawn => {
            let still_current = || initial_delivery_current(run_id, cancellation, fence);
            deliver_existing_prompt(
                node_id,
                prompt,
                if delivery == InitialPromptDelivery::Prefill {
                    crate::agent::prompt_delivery::DeliveryMode::Prefilled
                } else {
                    crate::agent::prompt_delivery::DeliveryMode::VerifiedStartup
                },
                expected_input,
                &still_current,
            )
        }
        InitialPromptDelivery::AutoSubmit | InitialPromptDelivery::Fresh => Ok(()),
    };

    if let Err(error) = result {
        if crate::services::circuit_prompt::initial_delivery_uncertain(app, fence, &error) {
            return;
        }
        tracing::error!(
            "circuits: fallback prompt injection for agent {} failed: {}",
            node_id,
            error
        );
        // The circuit records the failure on the node's lifecycle row. A write
        // that fails leaves the row as it was, so it is logged rather than
        // dropped — the circuit's own run state carries the failure too.
        if let Err(write_error) = crate::agent::session_lifecycle::on_spawn_failed(
            &crate::agent::session_lifecycle::AppSessionLifecycleSink { app },
            node_id,
            &format!("initial prompt delivery failed: {error}"),
        ) {
            tracing::error!(
                "circuits: the prompt-delivery failure could not be recorded for agent {}: {}",
                node_id,
                write_error
            );
        }
    }
}

pub(super) fn initial_delivery_current(
    run_id: i64,
    cancellation: &super::CircuitEffectBatchPermit,
    fence: Option<&crate::services::circuit_prompt::InitialDeliveryFence>,
) -> Result<bool, String> {
    // Command-side cancellation happens before the durable terminal write:
    // delivery must release its spawn permit while Cancel waits for quiescence.
    if cancellation.is_cancelled() || !run_accepts_effects(run_id)? {
        return Ok(false);
    }
    fence
        .map_or(Ok(true), crate::services::circuit_prompt::initial_pending)
        .map_err(|error| error.to_string())
}

async fn run_accepts_effects_async(run_id: i64) -> bool {
    tauri::async_runtime::spawn_blocking(move || run_accepts_effects(run_id).unwrap_or(false))
        .await
        .unwrap_or(false)
}

async fn abort_circuit_spawn_async(run_id: i64, node_id: i64) {
    let _ =
        tauri::async_runtime::spawn_blocking(move || abort_circuit_spawn(run_id, node_id)).await;
}

/// Inputs the background spawn task needs. Bundled into one struct so the
/// launch parameters cannot be transposed at the call site.
/// Owned fields because the value moves into a `'static` async task.
pub(super) struct CircuitBackgroundSpawn {
    pub run_id: i64,
    pub node_id: i64,
    pub permit: CircuitSpawnPermit,
    pub explicit: ExplicitSpawnOverrides,
    pub worktree_policy: crate::agent::spawn::WorktreePolicy,
    pub prompt: String,
    pub delivery: crate::agent::launch::InitialPromptDelivery,
}

pub(super) fn spawn_circuit_agent_in_background(
    app: &AppHandle,
    spawn: CircuitBackgroundSpawn,
) -> Result<(), String> {
    let CircuitBackgroundSpawn {
        run_id,
        node_id,
        permit,
        explicit,
        worktree_policy,
        prompt,
        delivery,
    } = spawn;
    let app_for_spawn = app.clone();
    let cancellation = super::begin_circuit_effect_batch(run_id);
    let delivery_fence = crate::services::circuit_prompt::initial_fence(node_id)
        .map_err(|e| format!("Could not capture initial delivery identity: {e}"))?;
    tauri::async_runtime::spawn(async move {
        // Keep the permit alive until every post-launch cancellation check
        // and compensation path has completed. Merely accepting it as an
        // unused parameter would drop it when this function returns.
        let _permit = permit;
        // The node is attached before this task is queued. Re-check the
        // durable run state inside the task as well as in the worker effect
        // loop: cancellation may have won while the task was waiting for a
        // runtime worker. A cancelled run must never start a new process.
        if cancellation.is_cancelled() || !run_accepts_effects_async(run_id).await {
            abort_circuit_spawn_async(run_id, node_id).await;
            return;
        }
        let intent = circuit_spawn_intent(delivery, &prompt);
        if let Err(error) = crate::agent::spawn::spawn_with_intent(
            &app_for_spawn,
            crate::agent::spawn::SpawnRequest::new(node_id, intent, Default::default())
                .with_explicit(explicit)
                .with_worktree_policy(worktree_policy)
                .with_lifecycle_lease(),
        )
        .await
        {
            if !run_accepts_effects_async(run_id).await {
                abort_circuit_spawn_async(run_id, node_id).await;
            }
            tracing::error!("circuits: agent node {} failed: {}", node_id, error);
            return;
        }
        // Cancellation can race with the process launch itself. Retire the
        // process and clear the step association after the launch completes
        // if the durable state flipped while the async spawn was in flight.
        // This compensating check also handles a ledger deletion that raced
        // before the task acquired the DB row.
        if cancellation.is_cancelled() || !run_accepts_effects_async(run_id).await {
            abort_circuit_spawn_async(run_id, node_id).await;
            return;
        }
        // Capture before scheduling blocking delivery: replacement or input while
        // the task waits for a worker must invalidate this launch's request.
        let expected_input = crate::agent::process::PROCESS_REGISTRY
            .get(&node_id)
            .map(|process| {
                crate::agent::process::InputStamp::at_process_start(process.generation).encode()
            });
        if !run_accepts_effects_async(run_id).await {
            abort_circuit_spawn_async(run_id, node_id).await;
            return;
        }
        let _ = tauri::async_runtime::spawn_blocking(move || {
            if run_accepts_effects(run_id).unwrap_or(false) {
                deliver_circuit_initial_prompt(
                    &app_for_spawn,
                    node_id,
                    &prompt,
                    delivery,
                    expected_input.as_deref(),
                    InitialPromptOwnership {
                        run_id,
                        cancellation: &cancellation,
                        fence: delivery_fence.as_ref(),
                    },
                );
            }
        })
        .await;
        if !run_accepts_effects_async(run_id).await {
            abort_circuit_spawn_async(run_id, node_id).await;
        }
    });
    Ok(())
}

/// Retire a circuit spawn that lost a cancellation/delete race. The row may
/// already have been removed by the command layer, so process-registry cleanup
/// is deliberately attempted even when the normal Agent Node delete cannot
/// reload the row.
pub(super) fn abort_circuit_spawn(run_id: i64, node_id: i64) {
    crate::agent::process::PROCESS_REGISTRY.kill_session(node_id);
    let retired = match db::get_agent_node_by_id(node_id) {
        Ok(_) => {
            crate::services::agent_node::delete(node_id, true).map_err(|error| error.to_string())
        }
        Err(rusqlite::Error::QueryReturnedNoRows) => Ok(()),
        Err(error) => Err(error.to_string()),
    };
    if let Err(error) = retired {
        // Keep the step association intact: the command-side cleanup retry
        // needs this durable owner id if an OS/worktree lock is transient.
        tracing::warn!(
            "circuits: could not retire aborted spawn {} for run {}: {}",
            node_id,
            run_id,
            error
        );
        return;
    }
    let _ = db::clear_circuit_step_agent_node_by_agent_id(run_id, node_id);
}

/// Attach a newly-created agent to its circuit step and persist the activity
/// parent in the same transaction-owned DB seam used by the worker. Keeping
/// this write beside the in-memory attachment makes the parentage contract
/// testable without manufacturing circuit rows with ad-hoc SQL.
pub(super) fn attach_spawned_agent(
    run_id: i64,
    view: &mut RunView,
    node_id: &str,
    agent_node_id: i64,
    parent_agent_node_id: Option<i64>,
) -> Result<(), String> {
    let attempt = view
        .step(node_id)
        .ok_or("Spawn step no longer exists")?
        .attempt;
    let revision = db::circuit::evidence::acknowledge_spawn_attachment(
        run_id,
        node_id,
        attempt,
        agent_node_id,
        parent_agent_node_id,
        view.step(node_id).and_then(|step| step.agent_node_id),
    )
    .map_err(|error| format!("could not attach agent to step: {error}"))?
    .ok_or("Spawn attachment lost its run, attempt or agent identity fence")?;
    view.context.set("evidence.revision", revision.to_string());
    view.attach_agent_node(node_id, agent_node_id);
    Ok(())
}

/// A reused agent node's stored environment is authoritative. The mesh path is
/// only a guess for an agent that does not exist yet.
fn staging_env(existing: Option<EnvType>, mesh_path: &str) -> EnvType {
    existing.unwrap_or_else(|| EnvType::from(crate::env::env_for_path(Path::new(mesh_path))))
}

/// Stages this step's prompt against the profile the spawn owns.
///
/// Without a store there is no profile directory to stage in, so the prompt is
/// pasted inline — the degradation the ambient path had before a profile was
/// known.
fn stage_prompt_for(
    store: Option<&PreferencesStore>,
    run_id: i64,
    node_id: &str,
    attempt: i32,
    env: EnvType,
    full_prompt: &str,
    requests_result: bool,
) -> crate::circuit::handoff::StagedPrompt {
    match store {
        Some(store) => crate::circuit::handoff::stage_prompt_from(
            store,
            run_id,
            node_id,
            attempt,
            env,
            full_prompt,
            requests_result,
        ),
        None => crate::circuit::handoff::stage_prompt(
            run_id,
            node_id,
            attempt,
            env,
            full_prompt,
            requests_result,
        ),
    }
}

/// Records which handoff the agent's current turn belongs to.
fn set_agent_turn_for(
    store: Option<&PreferencesStore>,
    run_id: i64,
    agent_node_id: i64,
    turn: Option<&crate::circuit::handoff::HandoffTurn>,
) {
    match store {
        Some(store) => {
            crate::circuit::handoff::set_agent_turn_from(store, run_id, agent_node_id, turn)
        }
        None => crate::circuit::handoff::set_agent_turn(run_id, agent_node_id, turn),
    }
}

/// Spawn the step's agent and stage the prompt it opens with.
pub(super) fn spawn_step_agent(
    app: &AppHandle,
    run_id: i64,
    mesh_id: i64,
    view: &mut RunView,
    node_id: &str,
) -> Result<(), String> {
    // The store installed at startup. Without one there is no profile
    // directory to stage the prompt in, so the spawn degrades exactly as it
    // did before a profile was known.
    match crate::preferences::ambient_store() {
        Ok(store) => spawn_step_agent_from(&store, app, run_id, mesh_id, view, node_id),
        Err(_) => spawn_step_agent_with(None, app, run_id, mesh_id, view, node_id),
    }
}

/// [`spawn_step_agent`] against an explicit store.
///
/// The caller owns the store, so the prompt, the turn marker and the retained
/// payload this spawn writes land under **that** profile directory rather than
/// the ambient one (issue #1482).
pub(super) fn spawn_step_agent_from(
    store: &PreferencesStore,
    app: &AppHandle,
    run_id: i64,
    mesh_id: i64,
    view: &mut RunView,
    node_id: &str,
) -> Result<(), String> {
    spawn_step_agent_with(Some(store), app, run_id, mesh_id, view, node_id)
}

fn is_prompt_driven_issue_review(view: &RunView) -> bool {
    view.context.get("prompt.text").is_some()
        && view.graph.effective_blueprint()
            == crate::circuit::model::CircuitBlueprintKind::IssueDrivenAutopilotReview
}

pub(super) fn circuit_spawn_worktree_policy(
    view: &RunView,
    source_issue: Option<i64>,
) -> crate::agent::spawn::WorktreePolicy {
    if source_issue.is_some()
        || is_prompt_driven_issue_review(view)
        || view.graph.is_cloud_session_pr_review()
        || crate::circuit::lineage::RunLineage::decode(|key| view.context.get(key))
            .is_local_preset()
    {
        crate::agent::spawn::WorktreePolicy::ForceBranched
    } else {
        crate::agent::spawn::WorktreePolicy::RespectMesh
    }
}

pub(super) fn refuse_undrivable_harness(launch_harness: &str) -> Result<(), String> {
    let adapter = crate::preferences::resolve_harness_provider(launch_harness).adapter();
    if adapter.descriptor().person_submits_prompts {
        return Err(crate::agent::prompt_delivery::person_submits_prompts(
            &adapter.ui().label,
        ));
    }
    if adapter.descriptor().remote_session {
        return Err(format!(
            "{} works on another machine, so a Circuit step cannot see it finish. Choose a local harness.",
            adapter.ui().label
        ));
    }
    Ok(())
}

pub(super) fn circuit_spawn_requires_compatibility_gate(
    view: &RunView,
    source_issue: Option<i64>,
) -> bool {
    source_issue.is_some() || is_prompt_driven_issue_review(view)
}

/// The spawn itself, over an optional store.
///
/// `None` means no profile is known: every handoff degrades to the inline
/// fallback the ambient path had before a profile was installed.
fn spawn_step_agent_with(
    store: Option<&PreferencesStore>,
    app: &AppHandle,
    run_id: i64,
    mesh_id: i64,
    view: &mut RunView,
    node_id: &str,
) -> Result<(), String> {
    use crate::agent::spawn::WorktreePolicy;

    if let Some(value) = view.context.get(&format!("review.launch.{node_id}")) {
        let configuration: crate::preferences::spawn_configurations::SpawnConfiguration =
            serde_json::from_str(value).map_err(|_| {
                "The frozen reviewer configuration is unreadable. Start a fresh review.".to_string()
            })?;
        if configuration.resolved.is_none() {
            return Err(
                "The frozen reviewer configuration is incomplete. Start a fresh review.".into(),
            );
        }
    }
    let kind = view
        .graph
        .node(node_id)
        .map(|n| n.kind.clone())
        .ok_or_else(|| format!("node {} not in blueprint", node_id))?;
    // Pure seam (issue #1358): translate the AST kind into the
    // provider column value + cascade layer-1 overrides that the spawn
    // pipeline consumes downstream. Whitespace-only model/effort/extra_args
    // collapse to `None` here so the cascade falls through to the mesh or
    // application layer (mirrors `cascade_inputs_for`'s trim behaviour).
    let ResolvedCircuitSpawn {
        prompt,
        name,
        provider_str,
        explicit,
    } = resolve_circuit_spawn_inputs(&kind)?;
    // Activity parentage is derived once from the circuit graph and persisted
    // with the step association. The DB layer does not inspect graph JSON or
    // infer special step names.
    let parent_agent_node_id = resolve_step_parent_agent_id(view, node_id);
    let source_provider = view.context.get("source.provider").and_then(non_empty_trim);
    // The parent provider is an observation, not part of the pure resolver's
    // policy. Avoid the lookup whenever a circuit or source provider already
    // determines the reviewer harness.
    let parent_provider = if is_review_spawn_step(view, node_id)
        && provider_str.as_deref().and_then(non_empty_trim).is_none()
        && source_provider.is_none()
        && view
            .context
            .get("review.provider")
            .and_then(non_empty_trim)
            .is_none()
    {
        parent_agent_node_id.and_then(|parent_id| {
            db::get_agent_node_by_id(parent_id).ok().map(|parent| {
                parent
                    .launch_configuration
                    .map_or(parent.provider, |c| c.id)
            })
        })
    } else {
        None
    };
    let ReviewSpawnResolution {
        parent_agent_node_id,
        provider: provider_str,
        explicit,
    } = resolve_review_spawn_configuration(
        view,
        node_id,
        provider_str,
        explicit,
        parent_provider.as_deref(),
    );

    let raw_prompt = view.context.resolve(&prompt);
    let requests_result = super::report_contract::requests_result(view, node_id, &raw_prompt);
    let resolved_prompt = super::report_contract::prompt(view, node_id, &raw_prompt);
    let source_issue = view
        .context
        .get("issue.number")
        .and_then(|number| number.parse::<i64>().ok());
    let mesh = db::get_mesh_by_id(mesh_id).map_err(|e| e.to_string())?;
    let provider = provider_str
        .filter(|value| !value.trim().is_empty())
        .unwrap_or_else(|| {
            crate::preferences::resolve_default_provider(
                None,
                mesh.default_provider.clone(),
                crate::preferences::default_provider(),
            )
        });
    let inherited_configuration = frozen_review_configuration(view, node_id).or_else(|| {
        parent_agent_node_id
            .and_then(|id| db::get_agent_node_by_id(id).ok())
            .and_then(|node| node.launch_configuration)
            .filter(|c| c.id == provider)
            .or_else(|| {
                view.step(node_id)
                    .and_then(|s| s.agent_node_id)
                    .and_then(|id| db::get_agent_node_by_id(id).ok())
                    .and_then(|node| node.launch_configuration)
                    .filter(|c| c.id == provider)
            })
    });
    let launch_harness = inherited_configuration
        .as_ref()
        .and_then(|c| c.resolved.as_ref())
        .map_or(provider.as_str(), |plan| plan.harness.harness.as_str());
    refuse_undrivable_harness(launch_harness)?;
    // Staging happens before the delivery decision so every later use sees the
    // text the agent will actually receive. The turn it opens is recorded
    // against the agent id once that id is known. A harness with no lifecycle
    // of its own can only end this turn by writing its result file, so it
    // owes one whether or not the step carries a result contract.
    let (resolved_prompt, handoff_turn) = if resolved_prompt.trim().is_empty() {
        (resolved_prompt, None)
    } else {
        let attempt = view.step(node_id).map_or(1, |s| s.attempt);
        // A retry or respawn reuses the step's existing agent node, so its stored env wins.
        let existing_env = view
            .step(node_id)
            .and_then(|s| s.agent_node_id)
            .and_then(|id| db::get_agent_node_by_id(id).ok())
            .map(|node| node.env);
        let env = staging_env(existing_env, &mesh.path);
        let staged = stage_prompt_for(
            store,
            run_id,
            node_id,
            attempt,
            env,
            &resolved_prompt,
            requests_result
                || super::result_handoff::selection_completes_by_result_file_only(launch_harness),
        );
        (staged.delivered, staged.turn)
    };
    let prompt_delivery =
        crate::agent::launch::initial_prompt_delivery(launch_harness, &resolved_prompt);
    let worktree_policy = circuit_spawn_worktree_policy(view, source_issue);
    let use_worktree_override = match worktree_policy {
        WorktreePolicy::ForceBranched => Some(true),
        WorktreePolicy::RespectMesh => None,
    };

    // Issue-triggered Circuit runs enforce their provider and worktree contract:
    // resolve the same harness/provider chain and reject an incompatible mesh
    // before a pending Agent Node row is created. Manual circuits remain a
    // general-purpose graph feature and are intentionally not subject to the
    // Circuit compatibility gate.
    if circuit_spawn_requires_compatibility_gate(view, source_issue) {
        let verdict = crate::circuit::compatibility::compute_for_mesh(
            Some(launch_harness),
            mesh.default_provider.as_deref(),
            crate::preferences::default_provider().as_deref(),
            use_worktree_override.unwrap_or(mesh.use_worktree),
        );
        if !verdict.allowed {
            return Err(format!(
                "Autopilot circuit cannot spawn on mesh {}: incompatible provider/worktree configuration ({:?})",
                mesh_id, verdict.reasons
            ));
        }
    }

    // If step already has an agent node attached (e.g. from an earlier loop iteration/retry)
    if let Some(existing_agent_id) = view.step(node_id).and_then(|s| s.agent_node_id) {
        if crate::agent::process::PROCESS_REGISTRY.is_alive(&existing_agent_id) {
            tracing::info!(
                "circuits: submitting new turn to live agent {} for step {} (run {})",
                existing_agent_id,
                node_id,
                run_id
            );
            return retry_live_agent(
                store,
                run_id,
                view,
                node_id,
                &resolved_prompt,
                handoff_turn.as_ref(),
                parent_agent_node_id,
            );
        }

        // Process is dead/exited: reuse its worktree path/branch to spawn a fresh process
        if let Ok(old_node) = db::get_agent_node_by_id(existing_agent_id) {
            tracing::info!(
                "circuits: respawning agent for step {} in existing worktree {}",
                node_id,
                old_node.path
            );
            let node_name = step_node_name(mesh_id, view, node_id, name.as_deref())?;
            let Some(spawn_permit) = begin_circuit_spawn(run_id)? else {
                return Ok(());
            };
            let new_node =
                crate::services::agent_node::create_pending_with_worktree_override_configured(
                    crate::services::agent_node::NodeCreateParams {
                        mesh_id,
                        path: &old_node.path,
                        branch: &old_node.branch,
                        provider: Some(provider.as_str()),
                        source_issue,
                        source_pr: None,
                        source_pr_pinned_sha: None,
                        use_worktree_override,
                        name_override: node_name.as_deref(),
                        head_repo_owner: None,
                        head_repo_clone_url: None,
                        configuration: inherited_configuration.as_ref().or_else(|| {
                            old_node
                                .launch_configuration
                                .as_ref()
                                .filter(|c| c.id == provider)
                        }),
                        initial_prompt: None,
                        operation: None,
                    },
                )
                .map_err(|e| e.to_string())?;

            if let Err(error) = crate::agent::session_lifecycle::on_created(
                &crate::agent::session_lifecycle::AppSessionLifecycleSink { app },
                new_node.id,
            ) {
                let _ = crate::services::agent_node::delete(new_node.id, true);
                return Err(error.to_string());
            }

            if let Err(error) =
                attach_spawned_agent(run_id, view, node_id, new_node.id, parent_agent_node_id)
            {
                // Deletion can win the race after create_pending. If its
                // cascade removed the run, retire the unattached node instead
                // of leaking a process/worktree outside the circuit ledger.
                let _ = crate::services::agent_node::delete(new_node.id, true);
                return Err(error);
            }
            if !run_accepts_effects(run_id)? {
                if let Some(step) = view.step_mut(node_id) {
                    step.agent_node_id = None;
                }
                abort_circuit_spawn(run_id, new_node.id);
                return Ok(());
            }
            crate::circuit::evaluator::register_circuit(new_node.id);
            crate::circuit::evaluator::note_turn_start(new_node.id);
            let _ = app.emit_ipc(
                "node-created",
                crate::commands::agent::NodeCreatedPayload { id: new_node.id },
            );
            set_agent_turn_for(store, run_id, new_node.id, handoff_turn.as_ref());
            retain_initial_prompt(
                store,
                run_id,
                view,
                node_id,
                new_node.id,
                &resolved_prompt,
                handoff_turn.as_ref(),
            )?;
            spawn_circuit_agent_in_background(
                app,
                CircuitBackgroundSpawn {
                    run_id,
                    node_id: new_node.id,
                    permit: spawn_permit,
                    explicit,
                    worktree_policy,
                    prompt: resolved_prompt,
                    delivery: prompt_delivery,
                },
            )?;
            return Ok(());
        }
    }

    let branch = crate::commands::git::get_default_branch_blocking(mesh.path.clone())
        .unwrap_or_else(|_| "main".to_string());

    let node_name = step_node_name(mesh_id, view, node_id, name.as_deref())?;
    let Some(spawn_permit) = begin_circuit_spawn(run_id)? else {
        return Ok(());
    };
    let node = crate::services::agent_node::create_pending_with_worktree_override_configured(
        crate::services::agent_node::NodeCreateParams {
            mesh_id: mesh.id,
            path: &mesh.path,
            branch: &branch,
            // Issue #1358: per-node provider override flows here.
            provider: Some(provider.as_str()),
            source_issue,
            source_pr: None,
            source_pr_pinned_sha: None,
            use_worktree_override,
            name_override: node_name.as_deref(),
            head_repo_owner: None,
            head_repo_clone_url: None,
            configuration: inherited_configuration.as_ref(),
            initial_prompt: None,
            operation: None,
        },
    )
    .map_err(|e| e.to_string())?;

    if let Err(error) = crate::agent::session_lifecycle::on_created(
        &crate::agent::session_lifecycle::AppSessionLifecycleSink { app },
        node.id,
    ) {
        let _ = crate::services::agent_node::delete(node.id, true);
        return Err(error.to_string());
    }

    if let Err(error) = attach_spawned_agent(run_id, view, node_id, node.id, parent_agent_node_id) {
        let _ = crate::services::agent_node::delete(node.id, true);
        return Err(error);
    }
    if !run_accepts_effects(run_id)? {
        if let Some(step) = view.step_mut(node_id) {
            step.agent_node_id = None;
        }
        abort_circuit_spawn(run_id, node.id);
        return Ok(());
    }

    // Track output times for this piloted node (the PTY submit watcher
    // and future classifiers read them).
    crate::circuit::evaluator::register_circuit(node.id);
    crate::circuit::evaluator::note_turn_start(node.id);

    let _ = app.emit_ipc(
        "node-created",
        crate::commands::agent::NodeCreatedPayload { id: node.id },
    );
    tracing::info!(
        "circuits: spawned agent node {} for run {} (step {})",
        node.id,
        run_id,
        node_id
    );

    // Stage-2 in the background — same two-stage contract as every
    // other spawn path. An empty prompt starts fresh; a non-empty prompt
    // uses prefill when supported and otherwise is injected after spawn.
    // Issue #1358: per-step model / effort / extra_args ride the explicit
    // layer through to `spawn_with_intent`, where capability masking occurs.
    set_agent_turn_for(store, run_id, node.id, handoff_turn.as_ref());
    retain_initial_prompt(
        store,
        run_id,
        view,
        node_id,
        node.id,
        &resolved_prompt,
        handoff_turn.as_ref(),
    )?;
    spawn_circuit_agent_in_background(
        app,
        CircuitBackgroundSpawn {
            run_id,
            node_id: node.id,
            permit: spawn_permit,
            explicit,
            worktree_policy,
            prompt: resolved_prompt,
            delivery: prompt_delivery,
        },
    )?;

    Ok(())
}

/// A retry on a live agent waits for acknowledgement before acknowledging its
/// attachment. If delivery is uncertain, dispatch parks the step; the retained
/// payload, turn identity and Running status describe input that may have landed.
pub(super) fn retry_live_agent(
    store: Option<&PreferencesStore>,
    run_id: i64,
    view: &mut RunView,
    node_id: &str,
    prompt: &str,
    turn: Option<&crate::circuit::handoff::HandoffTurn>,
    parent_agent_node_id: Option<i64>,
) -> Result<(), String> {
    let agent_id = view
        .step(node_id)
        .and_then(|step| step.agent_node_id)
        .ok_or("Retry step has no existing agent")?;
    let _ = db::update_agent_node_status(agent_id, SessionStatus::Running);
    crate::circuit::evaluator::note_turn_start(agent_id);
    set_agent_turn_for(store, run_id, agent_id, turn);
    retain_initial_prompt(store, run_id, view, node_id, agent_id, prompt, turn)?;
    deliver_existing_prompt(
        agent_id,
        prompt,
        crate::agent::prompt_delivery::DeliveryMode::LaterTurn,
        None,
        &|| run_accepts_effects(run_id),
    )
    .map_err(|error| format!("Prompt delivery failed on retry: {error}"))?;
    attach_spawned_agent(run_id, view, node_id, agent_id, parent_agent_node_id)
}

fn retain_initial_prompt(
    store: Option<&PreferencesStore>,
    run_id: i64,
    view: &mut RunView,
    node_id: &str,
    agent: i64,
    text: &str,
    turn: Option<&crate::circuit::handoff::HandoffTurn>,
) -> Result<(), String> {
    if text.trim().is_empty() {
        return Ok(());
    }
    let prepared = crate::agent::prompt_delivery::PreparedPrompt::prepare(agent, text)?;
    // Without a store the submission is recorded without a payload file,
    // exactly as a failed write is.
    let revision = match store {
        Some(store) => crate::services::circuit_prompt::retain_from(
            store,
            run_id,
            node_id,
            view.step(node_id).map_or(1, |s| s.attempt),
            &prepared,
            crate::services::circuit_prompt::DeliveryKind::Initial,
            turn,
        ),
        None => crate::services::circuit_prompt::retain(
            run_id,
            node_id,
            view.step(node_id).map_or(1, |s| s.attempt),
            &prepared,
            crate::services::circuit_prompt::DeliveryKind::Initial,
            turn,
        ),
    }
    .map_err(|e| e.to_string())?;
    view.context.set("evidence.revision", revision.to_string());
    Ok(())
}

fn deliver_existing_prompt(
    node_id: i64,
    text: &str,
    mode: crate::agent::prompt_delivery::DeliveryMode,
    expected_input: Option<&str>,
    still_current: &dyn Fn() -> Result<bool, String>,
) -> Result<(), String> {
    use crate::agent::prompt_delivery::{
        self, DeliveryRequest, ObservationRequirement, PreparedPrompt,
    };
    let prepared = PreparedPrompt::prepare(node_id, text)?;
    let node = db::get_agent_node_by_id(node_id).map_err(|error| error.to_string())?;
    let provider = crate::preferences::resolve_harness_provider(&node.provider);
    prompt_delivery::deliver(
        &crate::agent::process::PROCESS_REGISTRY,
        provider.adapter(),
        DeliveryRequest {
            prompt: &prepared,
            mode,
            observation: ObservationRequirement::Required,
            expected_input,
            still_current,
        },
    )
    .require_acknowledgement()
}

#[cfg(test)]
mod staging_env_tests {
    use super::*;

    #[test]
    fn staging_env_prefers_an_existing_agent_node_env_over_the_mesh_path() {
        assert_eq!(staging_env(Some(EnvType::Wsl), r"C:\repo"), EnvType::Wsl);
    }

    #[test]
    fn staging_env_falls_back_to_the_mesh_path_without_an_existing_node() {
        assert_eq!(staging_env(None, r"C:\repo"), EnvType::Windows);
    }
}
