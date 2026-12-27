//! Autopilot Circuits ledger: blueprint/run/step CRUD and the engine's
//! atomic [`commit_circuit_advance`] seam (spec #1205).

use rusqlite::{params, Connection, OptionalExtension};
use std::collections::HashSet;

use crate::circuit::vocabulary::{RunState, StepStatus};
use crate::db::{DbError, SqlResult};
use crate::models::{AutopilotCircuit, AutopilotCircuitRun, AutopilotCircuitRunStep};

// Circuits — CRUD for the blueprint rows.

/// Normalise the title-bar reviewer override into the stored run-context value.
///
/// The id is a Spawn Option id — `<harness>` or the composite
/// `harness:provider_id`. A blank value collapses to `None` (inherit the
/// app-wide Reviewer provider, then the source agent).
///
/// The gate itself lives in `circuit::compatibility`
/// ([`validate_reviewer_provider_id`](crate::circuit::compatibility::validate_reviewer_provider_id)):
/// a reviewer must be able to **yield a turn**, or the `verdict` gate parks
/// forever — the reviewer's status has to reach `awaiting_input` / `ready` /
/// `completed` before `classify_step_turn` will do anything at all
/// (`if !yielded { return None; }`). This is the harness half of
/// `circuit::compatibility::evaluate`, minus its fail-closed unknown arm
/// (see `reviewer_harness_reason`) — not a Terminal-only denylist.
#[cfg(test)]
fn normalize_reviewer_provider(value: Option<String>) -> Result<Option<String>, DbError> {
    normalize_prepared_reviewer(value, &crate::preferences::AppPreferences::default())
}

fn validate_prepared_reviewer(
    value: &str,
    preferences: &crate::preferences::AppPreferences,
) -> Result<(), DbError> {
    let value = value.trim();
    if value.is_empty() {
        return Ok(());
    }
    let option = match preferences
        .spawn_configurations
        .iter()
        .find(|c| c.id == value)
    {
        Some(configuration) => configuration.spawn_option_id.as_str(),
        None if value.starts_with("launch/") => {
            return Err(DbError::not_found(
                "Launch Configuration no longer exists; select another configuration",
            ))
        }
        None => value,
    };
    let id = crate::agent::provider::SpawnOptionId::from(option);
    match crate::circuit::compatibility::reviewer_harness_reason(id.harness_id()) {
        Some(reason) => {
            Err(crate::circuit::compatibility::reviewer_refusal_message(&reason).into())
        }
        None => Ok(()),
    }
}

fn normalize_prepared_reviewer(
    value: Option<String>,
    preferences: &crate::preferences::AppPreferences,
) -> Result<Option<String>, DbError> {
    let Some(value) = value else { return Ok(None) };
    let trimmed = value.trim();
    if trimmed.is_empty() {
        return Ok(None);
    }
    validate_prepared_reviewer(trimmed, preferences)?;
    Ok(Some(trimmed.to_string()))
}

/// Effective reviewer decision for the built-in review preset path (issue
/// #1816). The per-run override wins when non-blank; otherwise the run
/// inherits the stored app-wide value (snapshotted below by
/// `with_app_reviewer_provider`). Whichever wins must pass the
/// attention-compatibility gate: an ineligible override is refused with
/// the harness-named reason, while an ineligible *stored* value is refused
/// with the same reason plus Settings guidance — the settings command
/// validates new writes, but a value stored before the gate existed (or
/// hand-edited into `preferences.json`) must refuse here rather than mint
/// a run that can never reach a verdict.
///
/// Pure (no DB, no prefs reads): the caller supplies the stored app-wide
/// value so this stays unit-testable without global state.
fn resolve_preset_reviewer(
    reviewer_provider: Option<String>,
    stored_app_wide: Option<String>,
    preferences: &crate::preferences::AppPreferences,
) -> Result<Option<String>, DbError> {
    let picked = normalize_prepared_reviewer(reviewer_provider, preferences)?;
    if picked.is_some() {
        return Ok(picked);
    }
    if let Some(stored) = stored_app_wide.as_deref() {
        validate_prepared_reviewer(stored, preferences).map_err(|message| {
            DbError::invalid(format!(
                "{message} It is stored as a Reviewer provider — pick another in Settings or Project settings."
            ))
        })?;
    }
    Ok(None)
}

/// Atomically claim a source agent and create its review run. The source id is
/// stored relationally on the run; the context copy remains for graph
/// template expansion and backwards-compatible diagnostics.
///
/// `reviewer_provider` is the per-run reviewer provider (a Spawn Option id,
/// possibly a composite `harness:provider`) chosen at the title-bar Start
/// Review control. When set it overrides the app-wide Reviewer provider
/// snapshot in this run's context, so the reviewer agent spawns on the
/// provider the user picked. It applies to the built-in review preset only:
/// an authored Circuit carries its own reviewer provider in its graph and
/// ignores this value entirely — including for validation (validating an
/// ignored value would reject authored calls over a stale string, issue
/// #1816 review). On the preset path the *effective* reviewer (override
/// when set, else the stored app-wide snapshot) must pass the
/// attention-compatibility gate via [`resolve_preset_reviewer`].
///
/// **First writer wins.** If the source agent already owns a live run, the
/// early-return below hands back that run's id and `max_rounds` /
/// `reviewer_provider` are not applied — the dialog hides the form in this
/// state, so the only way here is a retry or IPC race.
///
/// There is no source-observation precondition: a source whose worker has not
/// yet captured a `cli_session_id` or a readable report still mints. The run's
/// first step waits for the source to yield a turn, and the #1791 watchdog
/// bounds that wait when the source never becomes observable.
///
/// The source-side refusals live where they are enforced: the ledger's mint
/// path requires the source to be
/// `Running | AwaitingInput | Completed | Ready` (else "Resume the agent before
/// starting a review."), and the IPC layer above
/// (`commands::circuit::trigger_circuit_from_node`) requires a live process.
/// The harness rule is reviewer-only at this layer — only the *reviewer* harness
/// is validated, by [`resolve_preset_reviewer`]; a non-turn-yielding *source*
/// harness is refused by the title-bar control, not here.
///
/// The dedupe read runs lock-free on the process-global reader; the mint
/// acquires the writer mutex.
#[cfg(any(test, debug_assertions, feature = "dev-tools"))]
pub fn create_node_circuit_run(
    node_id: i64,
    selected_circuit_id: Option<i64>,
    max_rounds: i32,
    reviewer_provider: Option<String>,
) -> Result<i64, DbError> {
    match crate::preferences::default_store() {
        Some(store) => create_node_circuit_run_from(
            &store,
            node_id,
            selected_circuit_id,
            max_rounds,
            reviewer_provider,
        ),
        // A build with **no** store installed (a test that never installed
        // one) reads the code-defined defaults, which is what the per-test
        // helpers below have always done (issue #1482).
        None => create_node_circuit_run_with_preferences(
            node_id,
            selected_circuit_id,
            max_rounds,
            reviewer_provider,
            &crate::preferences::AppPreferences::default(),
            None,
        ),
    }
}

/// [`create_node_circuit_run`] against an explicit store.
///
/// The caller owns the store, so the preferences this run sees are the ones
/// the caller set up — the reviewer provider it stored, the launch
/// configurations it froze (issue #1482).
#[cfg(any(test, debug_assertions, feature = "dev-tools"))]
pub fn create_node_circuit_run_from(
    store: &crate::preferences::PreferencesStore,
    node_id: i64,
    selected_circuit_id: Option<i64>,
    max_rounds: i32,
    reviewer_provider: Option<String>,
) -> Result<i64, DbError> {
    let preferences = store.load()?;
    create_node_circuit_run_with_preferences(
        node_id,
        selected_circuit_id,
        max_rounds,
        reviewer_provider,
        &preferences,
        None,
    )
}

/// Start a review with the login chosen from the common Spawn Menu. The
/// selection is frozen in each reviewer launch, never persisted as a preference.
pub fn create_node_circuit_run_with_login(
    store: Option<&crate::preferences::PreferencesStore>,
    node_id: i64,
    selected_circuit_id: Option<i64>,
    max_rounds: i32,
    reviewer_provider: Option<String>,
    reviewer_login_id: Option<String>,
) -> Result<i64, DbError> {
    let preferences = match store {
        Some(store) => store.load()?,
        None => crate::preferences::AppPreferences::default(),
    };
    create_node_circuit_run_with_preferences(
        node_id,
        selected_circuit_id,
        max_rounds,
        reviewer_provider,
        &preferences,
        reviewer_login_id,
    )
}

/// The mint itself, with the preferences already resolved.
fn create_node_circuit_run_with_preferences(
    node_id: i64,
    selected_circuit_id: Option<i64>,
    max_rounds: i32,
    reviewer_provider: Option<String>,
    preferences: &crate::preferences::AppPreferences,
    reviewer_login_id: Option<String>,
) -> Result<i64, DbError> {
    // First-writer-wins dedupe (#1660) on the process-global reader so the
    // writer mutex is not held for a pure read.
    {
        let db = crate::db::read_conn()?;
        if let Some(existing) = find_live_run_for_source_inner(&db, node_id)? {
            return Ok(existing);
        }
    }
    // Mint (acquires the writer mutex).
    let mut db = crate::db::write_conn();
    create_node_circuit_run_with_recovery_locked(
        &mut db,
        node_id,
        selected_circuit_id,
        max_rounds,
        (reviewer_provider, Some(preferences), reviewer_login_id),
        None,
    )
}

/// Per-test isolated variant of [`create_node_circuit_run`] (issue #1691).
/// The public function locks the process-global writer; this helper
/// takes an explicit `&mut Connection` so parallel tests can each
/// operate against their own in-memory DB. `reviewer_provider` is
/// resolved *inside* the helper so the validation is not duplicated
/// between the public wrapper and the test path (issue #1691 review
/// cleanup) — an ineligible effective reviewer is rejected before any DB
/// work happens, on the built-in preset path only.
///
/// Like the public wrapper it applies no source-observation precondition. A
/// future author must not add one here either: the `assistant_report` read is
/// filesystem I/O and the writer mutex cannot be released mid-call (issue
/// #1228).
#[cfg(test)]
// allow-test-in-production: existing helper is shared by sibling circuit suites using private databases.
pub(crate) fn create_node_circuit_run_locked(
    db: &mut Connection,
    node_id: i64,
    selected_circuit_id: Option<i64>,
    max_rounds: i32,
    reviewer_provider: Option<String>,
) -> Result<i64, DbError> {
    let preferences = crate::preferences::load().unwrap_or_default();
    create_node_circuit_run_with_recovery_locked(
        db,
        node_id,
        selected_circuit_id,
        max_rounds,
        (reviewer_provider, Some(&preferences), None),
        None,
    )
}

/// [`create_node_circuit_run_locked`] against an explicit store.
///
/// The caller owns the store, so the preferences this run sees — the stored
/// app-wide reviewer provider above all — are the ones the caller set up
/// (issue #1482).
#[cfg(test)]
// allow-test-in-production: the store-scoped twin of `create_node_circuit_run_locked`,
// reached from the sibling suite that owns a store.
pub fn create_node_circuit_run_locked_from(
    db: &mut Connection,
    store: &crate::preferences::PreferencesStore,
    node_id: i64,
    selected_circuit_id: Option<i64>,
    max_rounds: i32,
    reviewer_provider: Option<String>,
) -> Result<i64, DbError> {
    let preferences = store.load()?;
    create_node_circuit_run_with_recovery_locked(
        db,
        node_id,
        selected_circuit_id,
        max_rounds,
        (reviewer_provider, Some(&preferences), None),
        None,
    )
}

/// Recovery path: re-mint or extend a review run from a recovery plan whose
/// source is already claimed by the failed run the plan reads.
// Reached only from `continue_failed_review` (dev-gated) and unit tests.
#[cfg(any(test, debug_assertions, feature = "dev-tools"))]
pub(crate) fn create_node_circuit_run_recovery_locked(
    db: &mut Connection,
    recovery: super::recovery::ReviewRecovery,
    max_rounds: i32,
) -> Result<i64, DbError> {
    // Legacy fixture path: re-resolve the lineage under the writer lock so
    // overlapping fixture requests collapse onto one successor. The user
    // command now extends the failed run instead of calling this helper.
    let recovery = match super::recovery::continuation_target_inner(db, recovery.run_id)? {
        super::recovery::ContinuationTarget::Existing(id) => return Ok(id),
        super::recovery::ContinuationTarget::Failed(id) if id != recovery.run_id => {
            super::recovery::review_recovery_inner(db, id, max_rounds)?
        }
        _ => recovery,
    };
    create_node_circuit_run_with_recovery_locked(
        db,
        recovery.source_id,
        None,
        max_rounds,
        (None, None, None),
        Some(recovery),
    )
}

/// First-writer-wins dedupe (issue #1660). Returns the id of the source's
/// currently-live run if any. Read by [`create_node_circuit_run`] before it
/// acquires the writer mutex, and re-checked by the locked helper under the
/// writer transaction as defense in depth for concurrent inserts.
pub(crate) fn find_live_run_for_source_inner(
    conn: &Connection,
    node_id: i64,
) -> SqlResult<Option<i64>> {
    conn.query_row(
        &format!(
            "SELECT id FROM autopilot_circuit_runs
             WHERE source_agent_node_id = ?1 AND state IN ({})
             LIMIT 1",
            RunState::SQL_IN_LIVE
        ),
        params![node_id],
        |row| row.get(0),
    )
    .optional()
}

pub fn live_run_for_source(node_id: i64) -> SqlResult<Option<i64>> {
    find_live_run_for_source_inner(&*crate::db::read_conn()?, node_id)
}

fn create_node_circuit_run_with_recovery_locked(
    db: &mut Connection,
    node_id: i64,
    selected_circuit_id: Option<i64>,
    max_rounds: i32,
    reviewer: (
        Option<String>,
        Option<&crate::preferences::AppPreferences>,
        Option<String>,
    ),
    recovery: Option<super::recovery::ReviewRecovery>,
) -> Result<i64, DbError> {
    let continued_from = recovery.as_ref().map(|recovery| recovery.run_id);
    let (reviewer_provider, preferences, reviewer_login_id) = reviewer;
    let app_reviewer = preferences.and_then(|p| p.reviewer_provider.clone());
    let tx = db.transaction()?;
    let node = crate::db::agent_node::get_agent_node_by_id_inner(&tx, node_id)?;
    let mesh_reviewer: Option<String> = tx.query_row(
        "SELECT NULLIF(TRIM(reviewer_provider), '') FROM meshes WHERE id = ?1",
        params![node.mesh_id],
        |row| row.get(0),
    )?;
    let stored_reviewer =
        crate::preferences::resolve_reviewer_provider(None, mesh_reviewer, app_reviewer);
    let reviewer_override = if selected_circuit_id.is_none() && recovery.is_none() {
        resolve_preset_reviewer(
            reviewer_provider,
            stored_reviewer.clone(),
            preferences.expect("fresh review preferences prepared before locking"),
        )?
    } else {
        None
    };
    if crate::db::legacy_retirement::pending_inner(&tx, node_id)? {
        return Err(DbError::conflict(
            "Legacy retirement is still stopping the source node. Retry after cleanup finishes.",
        ));
    }
    if recovery.is_some() {
        // An already-live source can still be owned by terminal cleanup.
        // Check under the same writer transaction that installs the borrower:
        // existing cleanup wins; subsequent cleanup sees the live borrower.
        let cleaning: bool = tx.query_row(
            "SELECT EXISTS(SELECT 1 FROM agent_node_lifecycle_leases WHERE node_id=?1 AND cleanup_generation IS NOT NULL)",
            params![node_id], |row| row.get(0),
        )?;
        if cleaning {
            return Err(DbError::conflict("The implementation agent is still being stopped. Try Continue review again in a moment."));
        }
    }
    let existing: Option<i64> = find_live_run_for_source_inner(&tx, node_id)?;
    if let Some(id) = existing {
        return Ok(id);
    }
    let owned: bool = tx.query_row(
        &format!(
            "SELECT EXISTS(SELECT 1 FROM autopilot_circuit_run_steps s \
             JOIN autopilot_circuit_runs r ON r.id = s.run_id \
             WHERE s.agent_node_id = ?1 AND r.state IN ({}))",
            RunState::SQL_IN_LIVE
        ),
        params![node_id],
        |row| row.get(0),
    )?;
    if owned {
        return Err(DbError::conflict(
            "This agent is already controlled by an active Circuit run.",
        ));
    }
    if !matches!(
        node.status,
        crate::models::SessionStatus::Running
            | crate::models::SessionStatus::AwaitingInput
            | crate::models::SessionStatus::Completed
            | crate::models::SessionStatus::Ready
    ) {
        return Err(DbError::invalid(
            "Resume the agent before starting a review.",
        ));
    }
    let review_config: Option<(Option<String>, Option<String>)> = if selected_circuit_id.is_none() {
        Some(tx.query_row(
            "SELECT NULLIF(TRIM(model), ''), NULLIF(TRIM(effort), '') FROM meshes WHERE id = ?1",
            params![node.mesh_id],
            |row| Ok((row.get(0)?, row.get(1)?)),
        )?)
    } else {
        None
    };
    let (circuit_id, name) = if let Some(recovery) = &recovery {
        super::recovery::recovery_circuit_inner(&tx, node.mesh_id, recovery)?
    } else if let Some(id) = selected_circuit_id {
        let circuit = get_autopilot_circuit_inner(&tx, id)?
            .ok_or_else(|| DbError::not_found("Circuit no longer exists"))?;
        let graph = crate::circuit::model::CircuitGraph::from_json(&circuit.graph_json)?;
        graph.validate()?;
        if circuit.mesh_id != node.mesh_id
            || graph.roots().is_empty()
            || graph
                .roots()
                .iter()
                .any(|n| !matches!(n.kind, crate::circuit::model::CircuitNodeKind::Manual))
        {
            return Err(DbError::invalid(
                "Select a manual Circuit from this agent's Mesh.",
            ));
        }
        (id, circuit.name)
    } else {
        let (review_model, review_effort) = review_config.clone().unwrap_or_default();
        let graph = crate::circuit::model::CircuitGraph::agent_review(
            review_model.clone(),
            review_effort.clone(),
            max_rounds,
        );
        graph.validate()?;
        let name = "Agent review".to_string();
        let description = "Review an existing agent and return findings until approved";
        let existing: Option<(i64, String)> = tx
            .query_row(
                "SELECT id, name FROM autopilot_circuits
             WHERE mesh_id = ?1 AND is_preset = 1
             ORDER BY id LIMIT 1",
                params![node.mesh_id],
                |row| Ok((row.get(0)?, row.get(1)?)),
            )
            .optional()?;
        if let Some((id, existing_name)) = existing {
            (id, existing_name)
        } else {
            tx.execute(
                "INSERT INTO autopilot_circuits
                 (mesh_id, name, description, enabled, graph_json, is_preset)
                 VALUES (?1, ?2, ?3, 0, ?4, 1)",
                params![node.mesh_id, name, description, graph.to_json()?],
            )?;
            (tx.last_insert_rowid(), name)
        }
    };
    let mut context = crate::circuit::context::CircuitContext::new();
    context.with_circuit(circuit_id, &name, node.mesh_id);
    context.set("review.provider", stored_reviewer.as_deref().unwrap_or(""));
    context.set("source.agent_id", node_id.to_string());
    context.set("source.name", &node.name);
    context.set(
        "source.path",
        crate::env::node_working_path(&node).spawn_path,
    );
    let base_ref: String = tx.query_row(
        "SELECT base_ref FROM meshes WHERE id = ?1",
        params![node.mesh_id],
        |r| r.get(0),
    )?;
    context.set("source.base_ref", base_ref);
    if selected_circuit_id.is_none() && recovery.is_none() {
        if let Some(provider) = reviewer_override.as_deref() {
            context.set("review.provider", provider);
        }
        if let Some(login_id) = reviewer_login_id
            .as_deref()
            .filter(|id| !id.trim().is_empty())
        {
            context.set("review.login_id", login_id);
        }
        crate::circuit::lineage::RunLineage::mark_local_preset(&mut context);
        context.set(
            "source.provider",
            node.launch_configuration
                .as_ref()
                .map_or(node.provider.as_str(), |c| c.id.as_str()),
        );
        context.set(
            "source.model",
            node.launch_configuration
                .as_ref()
                .map(|c| c.model.as_deref())
                .unwrap_or_else(|| {
                    review_config
                        .as_ref()
                        .and_then(|(model, _)| model.as_deref())
                })
                .unwrap_or(""),
        );
        context.set(
            "source.effort",
            node.launch_configuration
                .as_ref()
                .map(|c| c.effort.as_deref())
                .unwrap_or_else(|| {
                    review_config
                        .as_ref()
                        .and_then(|(_, effort)| effort.as_deref())
                })
                .unwrap_or(""),
        );
    }
    if let Some(recovery) = &recovery {
        for (key, value) in &recovery.frozen_launches {
            context.set(key, value);
        }
    } else if let Some(preferences) = preferences {
        pin_review_launches(
            &tx,
            circuit_id,
            node.launch_configuration
                .as_ref()
                .map_or(node.provider.as_str(), |c| c.id.as_str()),
            node.launch_configuration.as_ref(),
            preferences,
            &mut context,
        )?;
    }
    context.set("retry.attempt", "1");
    if let Some(recovery) = &recovery {
        crate::circuit::lineage::RunLineage::record_parent(&mut context, recovery.run_id);
    }
    context.set("retry.max_retries", max_rounds.to_string());
    // The run's context is one logical thing. The store decides which half
    // of it lives in the column and which half in the side table (issue
    // #2601), so the column starts empty and is written once the run has an
    // id to key the side table by.
    tx.execute(
        "INSERT INTO autopilot_circuit_runs
         (circuit_id, mesh_id, trigger_identity, context_json, queue_position, source_agent_node_id)
         VALUES (?1, ?2, ?3, ?4,
                 (SELECT COALESCE(MAX(queue_position),0)+1 FROM autopilot_circuit_runs WHERE mesh_id=?2),
                 ?5)",
        params![circuit_id, node.mesh_id, format!("manual:agent:{node_id}:{}", uuid::Uuid::new_v4()), "{}", node_id],
    )?;
    let run_id = tx.last_insert_rowid();
    // The context is a complete replacement: this run holds exactly the
    // values the trigger gave it.
    let replacement =
        super::context_store::ContextReplacement::with_values(context.values().clone());
    let applied = super::context_store::apply_replacement(&tx, run_id, &replacement)?;
    tx.execute(
        "UPDATE autopilot_circuit_runs SET context_json = ?2 WHERE id = ?1",
        params![run_id, applied.column_json()],
    )?;
    super::evidence::pin_graph(&tx, run_id)?;
    // The lineage is also written to this run's own append-only history, so an
    // operator reading Circuit Run History sees which run this one follows
    // without having to read run context. It is an audit record, not a lookup
    // path: the successor dedupe reads `recovery.from_run_id` from the context
    // (see `recovery::continuation_target_inner`), and a sweep deletes a run's
    // history rows along with the run. The failed ancestor is never written to
    // — its ledger stays immutable. A continuation is an operator recovery
    // action, so the entry names its source and disposition (issue #1909).
    if let Some(continued_from) = continued_from {
        super::evidence::append_history(
            &tx,
            super::evidence::HistoryEvent {
                run_id,
                node_id: None,
                attempt: None,
                kind: "review_continuation",
                detail: &serde_json::json!({ "from_run_id": continued_from }).to_string(),
                source: Some(super::evidence::SOURCE_OPERATOR),
                disposition: Some(super::evidence::DISPOSITION_APPLIED),
            },
        )?;
    }
    tx.commit()?;
    Ok(run_id)
}

fn pin_review_launches(
    db: &Connection,
    circuit_id: i64,
    source_provider: &str,
    source_configuration: Option<&crate::preferences::spawn_configurations::SpawnConfiguration>,
    preferences: &crate::preferences::AppPreferences,
    context: &mut crate::circuit::context::CircuitContext,
) -> Result<(), DbError> {
    use crate::circuit::model::{CircuitGraph, CircuitNodeKind};
    use crate::preferences::launch_configurations::{capture, snapshot, LaunchOverrides};
    let inherited_configuration = source_configuration.filter(|source| {
        !preferences
            .spawn_configurations
            .iter()
            .any(|c| c.id == source.id)
    });
    let mut preferences = preferences.clone();
    if let Some(configuration) = inherited_configuration {
        preferences.spawn_configurations.push(configuration.clone());
    }
    let circuit = get_autopilot_circuit_inner(db, circuit_id)?
        .ok_or_else(|| DbError::not_found("Circuit no longer exists"))?;
    let graph = CircuitGraph::from_json(&circuit.graph_json)?;
    for node in &graph.nodes {
        let CircuitNodeKind::SpawnAgentNode {
            provider,
            model,
            effort,
            extra_args,
            ..
        } = &node.kind
        else {
            continue;
        };
        if !graph.nodes.iter().any(|gate| matches!(&gate.kind, CircuitNodeKind::ReviewVerdict { target_node_id } if target_node_id.as_deref() == Some(&node.id))) { continue; }
        let preset =
            crate::circuit::lineage::RunLineage::decode(|key| context.get(key)).is_local_preset();
        let parent_selection = graph
            .nearest_upstream_agent_step(&node.id)
            .and_then(|id| graph.node(&id))
            .and_then(|parent| match &parent.kind {
                CircuitNodeKind::SpawnAgentNode { provider, .. } => {
                    provider.as_deref().filter(|p| !p.trim().is_empty())
                }
                _ => None,
            });
        let selection = provider
            .as_deref()
            .filter(|_| !preset)
            .filter(|p| !p.trim().is_empty())
            .or_else(|| {
                context
                    .get("review.provider")
                    .filter(|p| !p.trim().is_empty())
            })
            .or_else(|| context.get("source.provider"))
            .or(parent_selection)
            .unwrap_or(source_provider);
        let overrides = LaunchOverrides {
            model: model.clone().filter(|_| !preset),
            effort: effort.clone().filter(|_| !preset),
            extra_args: extra_args.clone(),
            agent: None,
        };
        let mut launch_preferences = preferences.clone();
        if let Some(plan) = inherited_configuration
            .filter(|c| c.id == selection)
            .and_then(|c| c.resolved.as_ref())
        {
            launch_preferences
                .harness_profiles
                .retain(|h| h.id != plan.harness.id);
            launch_preferences
                .harness_profiles
                .push(plan.harness.clone());
            if let Some(route) = &plan.route {
                launch_preferences.provider_pairings.retain(|r| {
                    r.harness_id != route.harness_id || r.provider_id != route.provider_id
                });
                launch_preferences.provider_pairings.push(route.clone());
            }
        }
        let mut plan = capture(&launch_preferences, selection, &overrides)?;
        if preset {
            crate::preferences::launch_configurations::apply_login_pick(
                &launch_preferences,
                &mut plan,
                context.get("review.login_id"),
            )?;
        }
        let key = format!("review.launch.{}", node.id);
        context.set(&key, serde_json::to_string(&snapshot(plan))?);
    }
    Ok(())
}

pub fn create_autopilot_circuit(
    mesh_id: i64,
    name: &str,
    description: &str,
    graph_json: &str,
) -> SqlResult<AutopilotCircuit> {
    let db = crate::db::write_conn();
    create_autopilot_circuit_inner(&db, mesh_id, name, description, graph_json)
}

pub fn copy_review_blueprint(circuit_id: i64, name: &str) -> Result<AutopilotCircuit, DbError> {
    let mut db = crate::db::write_conn();
    copy_review_blueprint_locked(&mut db, circuit_id, name)
}

pub(crate) fn copy_review_blueprint_locked(
    db: &mut Connection,
    circuit_id: i64,
    name: &str,
) -> Result<AutopilotCircuit, DbError> {
    if name.trim().is_empty() {
        return Err(DbError::invalid("Give the Circuit a name."));
    }
    let tx = db.transaction()?;
    let original = get_autopilot_circuit_inner(&tx, circuit_id)?
        .filter(|circuit| circuit.is_preset)
        .ok_or_else(|| DbError::invalid("Select a built-in Review Blueprint to copy."))?;
    let mut graph = crate::circuit::model::CircuitGraph::from_json(&original.graph_json)?;
    let roots: Vec<String> = graph.roots().iter().map(|node| node.id.clone()).collect();
    for node in &mut graph.nodes {
        if roots.contains(&node.id) {
            node.kind = crate::circuit::model::CircuitNodeKind::Manual;
        }
    }
    graph.validate()?;
    let copied = create_autopilot_circuit_inner(
        &tx,
        original.mesh_id,
        name.trim(),
        "Independent copy of the Review Blueprint",
        &graph.to_json()?,
    )?;
    tx.commit()?;
    Ok(copied)
}

/// Per-test isolated variant of [`create_autopilot_circuit`] (issue #1691).
/// The public function locks the process-global writer; this helper
/// takes an explicit `&Connection` so parallel tests can each operate
/// against their own in-memory DB.
pub(crate) fn create_autopilot_circuit_inner(
    db: &Connection,
    mesh_id: i64,
    name: &str,
    description: &str,
    graph_json: &str,
) -> SqlResult<AutopilotCircuit> {
    // Draft-first (issue #1356): new blueprints start disabled so the
    // GitHub/interval pollers cannot fire while the user is still
    // authoring. Trigger Now still mints a run against a disabled row.
    // `enabled` is written explicitly so existing v34 DBs whose column
    // default is still 1 cannot silently enable a fresh circuit.
    db.execute(
        "INSERT INTO autopilot_circuits \
             (mesh_id, name, description, enabled, graph_json) \
         VALUES (?1, ?2, ?3, 0, ?4)",
        params![mesh_id, name, description, graph_json],
    )?;
    get_autopilot_circuit_inner(db, db.last_insert_rowid())?
        .ok_or_else(|| rusqlite::Error::QueryReturnedNoRows)
}

pub(crate) fn get_autopilot_circuit_inner(
    conn: &Connection,
    id: i64,
) -> SqlResult<Option<AutopilotCircuit>> {
    let mut stmt = conn.prepare(
        "SELECT id, mesh_id, name, description, enabled, \
                graph_json, created_at, updated_at, is_preset \
         FROM autopilot_circuits WHERE id = ?1",
    )?;
    let mut rows = stmt.query_map(params![id], map_circuit_row)?;
    rows.next().transpose()
}

pub fn get_autopilot_circuit(id: i64) -> SqlResult<Option<AutopilotCircuit>> {
    let db = crate::db::read_conn()?;
    get_autopilot_circuit_inner(&db, id)
}

fn map_circuit_row(row: &rusqlite::Row<'_>) -> SqlResult<AutopilotCircuit> {
    Ok(AutopilotCircuit {
        id: row.get(0)?,
        mesh_id: row.get(1)?,
        name: row.get(2)?,
        description: row.get(3)?,
        enabled: row.get::<_, i64>(4)? != 0,
        graph_json: row.get(5)?,
        created_at: row.get(6)?,
        updated_at: row.get(7)?,
        is_preset: row.get::<_, i64>(8)? != 0,
    })
}

pub fn list_autopilot_circuits(mesh_id: i64) -> SqlResult<Vec<AutopilotCircuit>> {
    let db = crate::db::read_conn()?;
    list_autopilot_circuits_inner(&db, mesh_id)
}

/// Per-test isolated variant of [`list_autopilot_circuits`] (issue #1691).
pub(crate) fn list_autopilot_circuits_inner(
    db: &Connection,
    mesh_id: i64,
) -> SqlResult<Vec<AutopilotCircuit>> {
    let mut stmt = db.prepare(
        "SELECT id, mesh_id, name, description, enabled, \
                graph_json, created_at, updated_at, is_preset \
         FROM autopilot_circuits WHERE mesh_id = ?1 AND is_preset = 0 ORDER BY id",
    )?;
    let rows = stmt.query_map(params![mesh_id], map_circuit_row)?;
    rows.collect()
}

#[cfg(test)]
// allow-test-in-production: interval tick tests count these reads on the calling thread
thread_local! {
    static LIST_ENABLED_CIRCUITS: std::cell::Cell<u64> = const { std::cell::Cell::new(0) };
    static LATEST_RUN_CREATED_AT: std::cell::Cell<u64> = const { std::cell::Cell::new(0) };
    static LIST_ACTIVE_CIRCUIT_RUNS: std::cell::Cell<u64> = const { std::cell::Cell::new(0) };
}

#[cfg(test)]
// allow-test-in-production: interval tick tests read the enabled-circuit list count
pub(crate) fn list_enabled_circuits_calls() -> u64 {
    LIST_ENABLED_CIRCUITS.with(|count| count.get())
}

#[cfg(test)]
// allow-test-in-production: interval tick tests read the cooldown-anchor read count
pub(crate) fn latest_circuit_run_created_at_calls() -> u64 {
    LATEST_RUN_CREATED_AT.with(|count| count.get())
}

#[cfg(test)]
// allow-test-in-production: the watchdog tick test reads the active-run list count
pub(crate) fn list_active_circuit_runs_calls() -> u64 {
    LIST_ACTIVE_CIRCUIT_RUNS.with(|count| count.get())
}

/// Every enabled circuit across ALL meshes — the GitHub poll and
/// interval trigger passes' input (issue #1208). Circuits are not
/// mesh-scoped at the trigger layer: a circuit carries its own mesh_id,
/// so one query serves the whole worker pass.
pub fn list_enabled_circuits() -> SqlResult<Vec<AutopilotCircuit>> {
    #[cfg(test)]
    // allow-test-in-production: interval tick tests count this list on the calling thread
    LIST_ENABLED_CIRCUITS.with(|count| count.set(count.get() + 1));
    let db = crate::db::read_conn()?;
    list_enabled_circuits_inner(&db)
}

/// Per-test isolated variant of [`list_enabled_circuits`] (issue #1691).
pub(crate) fn list_enabled_circuits_inner(db: &Connection) -> SqlResult<Vec<AutopilotCircuit>> {
    let mut stmt = db.prepare(
        "SELECT id, mesh_id, name, description, enabled, \
                graph_json, created_at, updated_at, is_preset \
         FROM autopilot_circuits WHERE enabled = 1 AND is_preset = 0 ORDER BY id",
    )?;
    let rows = stmt.query_map([], map_circuit_row)?;
    rows.collect()
}

/// `created_at` of the circuit's newest run — the interval trigger's
/// cooldown anchor (issue #1208). `None` when the circuit never fired;
/// SQLite's datetime strings sort lexicographically, so MAX is correct.
/// Deliberately trigger-kind agnostic: ANY run (manual Trigger Now
/// included) restarts the cadence, because the user just intervened.
pub fn latest_circuit_run_created_at(circuit_id: i64) -> SqlResult<Option<String>> {
    #[cfg(test)]
    // allow-test-in-production: interval tick tests count this anchor read on the calling thread
    LATEST_RUN_CREATED_AT.with(|count| count.set(count.get() + 1));
    let db = crate::db::read_conn()?;
    latest_circuit_run_created_at_inner(&db, circuit_id)
}

/// Per-test isolated variant of [`latest_circuit_run_created_at`] (issue #1691).
pub(crate) fn latest_circuit_run_created_at_inner(
    db: &Connection,
    circuit_id: i64,
) -> SqlResult<Option<String>> {
    db.query_row(
        "SELECT MAX(created_at) FROM autopilot_circuit_runs WHERE circuit_id = ?1",
        params![circuit_id],
        |row| row.get(0),
    )
}

/// Every `trigger_identity` ever recorded for this circuit — the GitHub
/// poll pass's pre-filter set (issue #1208). The schema's UNIQUE
/// constraint stays the authoritative backstop; this just keeps the pass
/// from rewriting identical rows every cycle.
pub fn list_circuit_trigger_identities(circuit_id: i64) -> SqlResult<Vec<String>> {
    let db = crate::db::read_conn()?;
    list_circuit_trigger_identities_inner(&db, circuit_id)
}

/// Per-test isolated variant of [`list_circuit_trigger_identities`] (issue #1691).
pub(crate) fn list_circuit_trigger_identities_inner(
    db: &Connection,
    circuit_id: i64,
) -> SqlResult<Vec<String>> {
    let mut stmt =
        db.prepare("SELECT trigger_identity FROM autopilot_circuit_runs WHERE circuit_id = ?1")?;
    let rows = stmt.query_map(params![circuit_id], |row| row.get(0))?;
    rows.collect()
}

pub fn list_circuit_run_identities(circuit_id: i64) -> SqlResult<Vec<(i64, String, String)>> {
    let db = crate::db::read_conn()?;
    list_circuit_run_identities_inner(&db, circuit_id)
}

pub(crate) fn list_circuit_run_identities_inner(
    db: &Connection,
    circuit_id: i64,
) -> SqlResult<Vec<(i64, String, String)>> {
    let mut stmt = db.prepare(
        "SELECT id, trigger_identity, state FROM autopilot_circuit_runs WHERE circuit_id = ?1",
    )?;
    let rows = stmt.query_map(params![circuit_id], |row| {
        Ok((row.get(0)?, row.get(1)?, row.get(2)?))
    })?;
    rows.collect()
}

pub fn circuit_run_context(
    run_id: i64,
) -> SqlResult<Option<crate::circuit::context::CircuitContext>> {
    let db = crate::db::read_conn()?;
    let served = super::context_store::load_served_json_for_runs(&db, &[run_id])?;
    served
        .get(&run_id)
        .map(|json| crate::circuit::context::CircuitContext::from_json(json))
        .transpose()
        .map_err(|error| {
            rusqlite::Error::FromSqlConversionFailure(
                0,
                rusqlite::types::Type::Text,
                format!("circuit run {run_id} has an unreadable context: {error}").into(),
            )
        })
}

/// One run plus its step ledger, as stored.
#[derive(Debug, Clone, PartialEq)]
pub struct CircuitRunLedger {
    pub run: AutopilotCircuitRun,
    pub steps: Vec<AutopilotCircuitRunStep>,
    pub review_round_limit: Option<i32>,
    pub review_continuation: crate::circuit::review_continuation::ReviewContinuation,
}

/// Read recent runs, steps and continuation eligibility from one snapshot.
pub fn list_circuit_run_ledgers(
    circuit_id: i64,
    limit: i64,
) -> Result<Vec<CircuitRunLedger>, DbError> {
    let db = crate::db::read_conn()?;
    let tx = db.unchecked_transaction()?;
    let runs = list_circuit_runs_inner(&tx, circuit_id, limit)?;
    let continuation = super::recovery::ReviewContinuationReader::new(&tx);
    let ledgers = runs
        .into_iter()
        .map(|run| {
            let steps = list_circuit_run_steps_inner(&tx, run.id)?;
            Ok(CircuitRunLedger {
                review_round_limit: super::review_rounds::current_limit(&tx, &run)?,
                review_continuation: continuation.project(&run, &steps)?,
                run,
                steps,
            })
        })
        .collect::<Result<Vec<_>, DbError>>()?;
    drop(continuation);
    tx.commit()?;
    Ok(ledgers)
}

/// Ensure the inspectable built-in exists before any review run is created.
pub(super) fn ensure_review_blueprint(mesh_id: i64) -> SqlResult<()> {
    let db = crate::db::write_conn();
    ensure_review_blueprint_inner(&db, mesh_id)
}

pub(crate) fn ensure_review_blueprint_inner(db: &Connection, mesh_id: i64) -> SqlResult<()> {
    let graph = crate::circuit::model::CircuitGraph::agent_review(None, None, 3)
        .to_json()
        .map_err(rusqlite::Error::InvalidParameterName)?;
    db.execute("INSERT INTO autopilot_circuits(mesh_id,name,description,enabled,graph_json,is_preset)
        SELECT ?1,'Agent review','Review an existing agent and return findings until approved',0,?2,1
        WHERE EXISTS(SELECT 1 FROM meshes WHERE id=?1)
        AND NOT EXISTS(SELECT 1 FROM autopilot_circuits WHERE mesh_id=?1 AND is_preset=1)", params![mesh_id,graph])?;
    Ok(())
}

/// User circuits and the inspectable built-in, with active and bounded terminal history.
pub fn list_circuits_with_recent_runs(
    mesh_id: i64,
    runs_per_circuit: i64,
) -> Result<Vec<(AutopilotCircuit, Vec<CircuitRunLedger>)>, DbError> {
    ensure_review_blueprint(mesh_id)?;
    let db = crate::db::read_conn()?;
    let tx = db.unchecked_transaction()?;
    let result = list_circuits_with_recent_runs_inner(&tx, mesh_id, runs_per_circuit)?;
    tx.commit()?;
    Ok(result)
}

pub(crate) fn list_circuits_with_recent_runs_inner(
    db: &Connection,
    mesh_id: i64,
    runs_per_circuit: i64,
) -> Result<Vec<(AutopilotCircuit, Vec<CircuitRunLedger>)>, DbError> {
    let mut stmt = db.prepare(
        "SELECT id, mesh_id, name, description, enabled, \
                graph_json, created_at, updated_at, is_preset \
         FROM autopilot_circuits
         WHERE mesh_id = ?1
         ORDER BY id",
    )?;
    let circuits: Vec<AutopilotCircuit> = stmt
        .query_map(params![mesh_id], map_circuit_row)?
        .collect::<SqlResult<_>>()?;
    if circuits.is_empty() {
        return Ok(vec![]);
    }
    let ids: Vec<String> = circuits.iter().map(|c| c.id.to_string()).collect();
    // Keep both ordinary history and recovery history bounded in SQLite. A
    // failed run or a node with an outstanding cleanup request gets a small
    // recovery window even when it is older than the ordinary history cap;
    // presets are not an excuse to stream their entire lifetime ledger.
    const RECOVERY_RUNS_PER_CIRCUIT: i64 = 50;
    let mut stmt = db.prepare(&format!(
        "WITH terminal AS ( \
             SELECT r.id, r.circuit_id, r.mesh_id, r.trigger_identity, r.state, \
                    r.context_json, r.source_agent_node_id, r.created_at, r.updated_at, \
                    r.attention_dismissed_at, \
                    c.is_preset, c.graph_json, ROW_NUMBER() OVER (PARTITION BY r.circuit_id ORDER BY r.id DESC) AS history_rank \
             FROM autopilot_circuit_runs r JOIN autopilot_circuits c ON c.id=r.circuit_id \
             WHERE r.circuit_id IN ({}) \
               AND r.state IN ({}) \
         ), attention_candidates AS ( \
             SELECT DISTINCT terminal.id, terminal.circuit_id, terminal.mesh_id, terminal.trigger_identity, terminal.state, \
                    terminal.context_json, terminal.source_agent_node_id, terminal.created_at, terminal.updated_at, \
                    terminal.attention_dismissed_at \
             FROM terminal \
             LEFT JOIN autopilot_circuit_run_steps s ON s.run_id = terminal.id \
             LEFT JOIN agent_node_lifecycle_leases l ON l.node_id = s.agent_node_id \
             LEFT JOIN json_each(CASE WHEN json_valid(terminal.graph_json) THEN terminal.graph_json ELSE '{{}}' END, '$.nodes') review_node ON json_extract(review_node.value, '$.type.type') = 'review_verdict' \
             LEFT JOIN autopilot_circuit_run_steps review_step ON review_step.run_id = terminal.id \
                 AND review_step.node_id = json_extract(review_node.value, '$.id') \
             WHERE terminal.state = 'failed' OR l.cleanup_requested = 1 \
                OR (review_step.id IS NOT NULL AND COALESCE(review_step.outcome, '') <> 'completed') \
         ), attention AS ( \
             SELECT attention_candidates.*, ROW_NUMBER() OVER (PARTITION BY circuit_id ORDER BY id DESC) AS attention_rank \
             FROM attention_candidates \
             WHERE attention_dismissed_at IS NULL \
         ), visible AS ( \
             SELECT id, circuit_id, mesh_id, trigger_identity, state, \
                    context_json, source_agent_node_id, created_at, updated_at, \
                    attention_dismissed_at \
             FROM autopilot_circuit_runs \
             WHERE circuit_id IN ({}) AND state IN ({}) \
             UNION ALL \
             SELECT id, circuit_id, mesh_id, trigger_identity, state, \
                    context_json, source_agent_node_id, created_at, updated_at, \
                    attention_dismissed_at \
             FROM terminal WHERE history_rank <= ?1 \
             UNION \
             SELECT id, circuit_id, mesh_id, trigger_identity, state, \
                    context_json, source_agent_node_id, created_at, updated_at, \
                    attention_dismissed_at \
             FROM attention WHERE attention_rank <= ?2 \
         ) \
         SELECT id, circuit_id, mesh_id, trigger_identity, state, \
                context_json, source_agent_node_id, created_at, updated_at, \
                attention_dismissed_at \
         FROM visible ORDER BY circuit_id, id DESC",
        ids.join(","),
        RunState::SQL_IN_TERMINAL,
        ids.join(","),
        RunState::SQL_IN_ACTIVE
    ))?;
    let visible_runs: Vec<AutopilotCircuitRun> = stmt
        .query_map(
            params![runs_per_circuit.max(0), RECOVERY_RUNS_PER_CIRCUIT],
            |row| {
                Ok(AutopilotCircuitRun {
                    id: row.get(0)?,
                    circuit_id: row.get(1)?,
                    mesh_id: row.get(2)?,
                    trigger_identity: row.get(3)?,
                    state: row.get(4)?,
                    context_json: row.get(5)?,
                    source_agent_node_id: row.get(6)?,
                    created_at: row.get(7)?,
                    updated_at: row.get(8)?,
                    attention_dismissed_at: row.get(9)?,
                })
            },
        )?
        .collect::<SqlResult<_>>()?;

    let mut runs_by_circuit: std::collections::HashMap<i64, Vec<AutopilotCircuitRun>> =
        std::collections::HashMap::new();
    for run in visible_runs {
        runs_by_circuit.entry(run.circuit_id).or_default().push(run);
    }

    let run_ids: Vec<i64> = runs_by_circuit
        .values()
        .flatten()
        .map(|run| run.id)
        .collect();
    // The Probe reads the run's whole context out of its `context_json` —
    // the issue body it searches by, the review report it shows — so the
    // projection serves the joined context. The bulky half is read in one
    // query per chunk of runs, so the projection stays bounded whatever the
    // number of runs.
    let served = super::context_store::load_served_json_for_runs(db, &run_ids)?;
    for runs in runs_by_circuit.values_mut() {
        for run in runs.iter_mut() {
            if let Some(context_json) = served.get(&run.id) {
                run.context_json = context_json.clone();
            }
        }
    }
    let mut steps_by_run: std::collections::HashMap<i64, Vec<AutopilotCircuitRunStep>> =
        std::collections::HashMap::new();
    if !run_ids.is_empty() {
        let placeholders = std::iter::repeat_n("?", run_ids.len())
            .collect::<Vec<_>>()
            .join(",");
        let mut step_stmt = db.prepare(&format!(
            "SELECT id, run_id, node_id, agent_node_id, status, attempt, \
                    outcome, error_message, started_at, completed_at \
             FROM autopilot_circuit_run_steps WHERE run_id IN ({placeholders}) ORDER BY run_id, id"
        ))?;
        let step_rows =
            step_stmt.query_map(rusqlite::params_from_iter(run_ids.iter()), map_step_row)?;
        for step in step_rows {
            let step = step?;
            steps_by_run.entry(step.run_id).or_default().push(step);
        }
    }

    let continuation = super::recovery::ReviewContinuationReader::new(db);
    let mut out = Vec::with_capacity(circuits.len());
    for circuit in circuits {
        let runs = runs_by_circuit.remove(&circuit.id).unwrap_or_default();
        let ledgers = runs
            .into_iter()
            .map(|run| {
                let steps = steps_by_run.remove(&run.id).unwrap_or_default();
                Ok(CircuitRunLedger {
                    review_continuation: continuation.project(&run, &steps)?,
                    review_round_limit: super::review_rounds::current_limit(db, &run)?,
                    steps,
                    run,
                })
            })
            .collect::<Result<Vec<_>, DbError>>()?;
        out.push((circuit, ledgers));
    }
    Ok(out)
}

pub fn set_autopilot_circuit_enabled(id: i64, enabled: bool) -> SqlResult<()> {
    let db = crate::db::write_conn();
    set_autopilot_circuit_enabled_inner(&db, id, enabled)
}

/// Per-test isolated variant of [`set_autopilot_circuit_enabled`] (issue #1691).
pub(crate) fn set_autopilot_circuit_enabled_inner(
    db: &Connection,
    id: i64,
    enabled: bool,
) -> SqlResult<()> {
    let changed = db.execute(
        "UPDATE autopilot_circuits SET enabled = ?2, updated_at = datetime('now') WHERE id = ?1 AND is_preset = 0",
        params![id, i64::from(enabled)],
    )?;
    if changed == 0 {
        return Err(rusqlite::Error::QueryReturnedNoRows);
    }
    Ok(())
}

/// Persist a new blueprint AST for one circuit — the canvas editor's
/// save seam (issue #1209). The IPC boundary validates the JSON parses
/// AND passes semantic checks; this accessor only writes. Errors when
/// the row doesn't exist (a stale editor must not silently no-op).
/// `updated_at` stamps so the Probe list shows fresh edit times.
pub fn update_autopilot_circuit_graph(id: i64, graph_json: &str) -> SqlResult<()> {
    let db = crate::db::write_conn();
    update_autopilot_circuit_graph_inner(&db, id, graph_json)
}

/// Per-test isolated variant of [`update_autopilot_circuit_graph`] (issue #1691).
pub(crate) fn update_autopilot_circuit_graph_inner(
    db: &Connection,
    id: i64,
    graph_json: &str,
) -> SqlResult<()> {
    let changed = db.execute(
        "UPDATE autopilot_circuits SET graph_json = ?2, updated_at = datetime('now') WHERE id = ?1 AND is_preset = 0",
        params![id, graph_json],
    )?;
    if changed == 0 {
        return Err(rusqlite::Error::QueryReturnedNoRows);
    }
    Ok(())
}

/// Delete one circuit and ALL its descendants (runs, steps) in one
/// transaction. Explicit child deletes even though the schema declares
/// `ON DELETE CASCADE`: enforcement depends on the connection's
/// `foreign_keys` pragma, which is on for the bundled SQLite build but
/// off-by-default for a system-libsqlite link — the same defensive rule
/// `delete_mesh` follows for `warm_worktrees`.
pub fn delete_autopilot_circuit(id: i64) -> SqlResult<()> {
    let mut db = crate::db::write_conn();
    delete_autopilot_circuit_locked(&mut db, id)
}

/// Per-test isolated variant of [`delete_autopilot_circuit`] (issue #1691).
pub(crate) fn delete_autopilot_circuit_locked(db: &mut Connection, id: i64) -> SqlResult<()> {
    let tx = db.transaction()?;
    if get_autopilot_circuit_inner(&tx, id)?.is_some_and(|circuit| circuit.is_preset) {
        return Err(rusqlite::Error::InvalidParameterName(
            "Built-in Review Blueprints are read-only".into(),
        ));
    }
    for table in [
        "circuit_run_history",
        "circuit_effects",
        "circuit_run_snapshot_history",
        "circuit_run_snapshots",
    ] {
        tx.execute(&format!("DELETE FROM {table} WHERE run_id IN (SELECT id FROM autopilot_circuit_runs WHERE circuit_id=?1)"), [id])?;
    }
    // The stored half of a run's context (issue #2601) rides with the run.
    // The schema declares `ON DELETE CASCADE` for it, and the same pragma
    // caveat applies.
    super::context_store::delete_stored_values_for_runs(
        &tx,
        "SELECT id FROM autopilot_circuit_runs WHERE circuit_id=?1",
        [id],
    )?;
    tx.execute(
        "DELETE FROM autopilot_circuit_run_steps WHERE run_id IN \
             (SELECT id FROM autopilot_circuit_runs WHERE circuit_id = ?1)",
        params![id],
    )?;
    tx.execute(
        "DELETE FROM autopilot_circuit_run_agent_leases WHERE run_id IN \
             (SELECT id FROM autopilot_circuit_runs WHERE circuit_id = ?1)",
        params![id],
    )?;
    tx.execute(
        "DELETE FROM autopilot_circuit_runs WHERE circuit_id = ?1",
        params![id],
    )?;
    tx.execute("DELETE FROM autopilot_circuits WHERE id = ?1", params![id])?;
    tx.commit()
}

/// Delete every circuit (and its runs/steps) belonging to a mesh.
/// Called from [`super::delete_mesh`] inside ITS mutex acquisition —
/// `_inner(&Connection)` discipline, no second lock.
pub(crate) fn delete_circuits_for_mesh_inner(conn: &Connection, mesh_id: i64) -> SqlResult<()> {
    for table in [
        "circuit_run_history",
        "circuit_effects",
        "circuit_run_snapshot_history",
        "circuit_run_snapshots",
    ] {
        conn.execute(&format!("DELETE FROM {table} WHERE run_id IN (SELECT id FROM autopilot_circuit_runs WHERE mesh_id=?1)"), [mesh_id])?;
    }
    // The stored half of a run's context (issue #2601) rides with the run.
    // The schema declares `ON DELETE CASCADE` for it, and the same pragma
    // caveat applies.
    super::context_store::delete_stored_values_for_runs(
        conn,
        "SELECT id FROM autopilot_circuit_runs WHERE mesh_id=?1",
        [mesh_id],
    )?;
    conn.execute(
        "DELETE FROM autopilot_circuit_run_steps WHERE run_id IN \
             (SELECT id FROM autopilot_circuit_runs WHERE mesh_id = ?1)",
        params![mesh_id],
    )?;
    conn.execute(
        "DELETE FROM autopilot_circuit_run_agent_leases WHERE run_id IN \
             (SELECT id FROM autopilot_circuit_runs WHERE mesh_id = ?1)",
        params![mesh_id],
    )?;
    conn.execute(
        "DELETE FROM autopilot_circuit_runs WHERE mesh_id = ?1",
        params![mesh_id],
    )?;
    conn.execute(
        "DELETE FROM autopilot_circuits WHERE mesh_id = ?1",
        params![mesh_id],
    )?;
    Ok(())
}

// Runs + steps — the execution ledger the circuit worker drives.

/// Create a fresh `pending` run seeded with its template context
/// (`circuit.*`, pre-populated by the caller; see
/// [`CircuitContext::with_circuit`]).
///
/// Deduplication is enforced by the schema: `UNIQUE (circuit_id,
/// trigger_identity)` means re-reporting the same trigger identity
/// returns the EXISTING run id instead of minting a duplicate (spec:
/// dedupe scoped per-circuit, so two circuits may process the same
/// source independently). Manual identities embed a millisecond
/// timestamp, so Trigger Now effectively always mints a fresh run.
pub fn create_circuit_run(
    circuit_id: i64,
    mesh_id: i64,
    trigger_identity: &str,
    context_json: &str,
) -> SqlResult<i64> {
    match crate::preferences::default_store() {
        Some(store) => {
            create_circuit_run_from(&store, circuit_id, mesh_id, trigger_identity, context_json)
        }
        // A build with **no** store installed (a test that never installed one)
        // reads the code-defined defaults (issue #1482).
        None => create_circuit_run_with_preferences(
            circuit_id,
            mesh_id,
            trigger_identity,
            context_json,
            &crate::preferences::AppPreferences::default(),
        ),
    }
}

/// [`create_circuit_run`] against an explicit store.
///
/// The caller owns the store, so the launch configurations this run freezes
/// are the ones the caller set up (issue #1482).
pub fn create_circuit_run_from(
    store: &crate::preferences::PreferencesStore,
    circuit_id: i64,
    mesh_id: i64,
    trigger_identity: &str,
    context_json: &str,
) -> SqlResult<i64> {
    let preferences = store
        .load()
        .map_err(rusqlite::Error::InvalidParameterName)?;
    create_circuit_run_with_preferences(
        circuit_id,
        mesh_id,
        trigger_identity,
        context_json,
        &preferences,
    )
}

/// The run itself, with the preferences already resolved.
fn create_circuit_run_with_preferences(
    circuit_id: i64,
    mesh_id: i64,
    trigger_identity: &str,
    context_json: &str,
    preferences: &crate::preferences::AppPreferences,
) -> SqlResult<i64> {
    let mut db = crate::db::write_conn();
    create_circuit_run_prepared_locked(
        &mut db,
        circuit_id,
        mesh_id,
        trigger_identity,
        context_json,
        preferences,
    )
}

/// Per-test isolated variant of [`create_circuit_run`] (issue #1691).
/// Opens its own transaction on `db`; the `_locked` suffix distinguishes
/// this from the `_inner` helpers that operate inside an externally-managed
/// transaction.
#[cfg(test)]
pub(crate) fn create_circuit_run_locked(
    db: &mut Connection,
    circuit_id: i64,
    mesh_id: i64,
    trigger_identity: &str,
    context_json: &str,
) -> SqlResult<i64> {
    create_circuit_run_prepared_locked(
        db,
        circuit_id,
        mesh_id,
        trigger_identity,
        context_json,
        &crate::preferences::AppPreferences::default(),
    )
}

pub(crate) fn create_circuit_run_prepared_locked(
    db: &mut Connection,
    circuit_id: i64,
    mesh_id: i64,
    trigger_identity: &str,
    context_json: &str,
    preferences: &crate::preferences::AppPreferences,
) -> SqlResult<i64> {
    let tx = db.transaction()?;
    if let Some(id) = tx
        .query_row(
            "SELECT id FROM autopilot_circuit_runs WHERE circuit_id=?1 AND trigger_identity=?2",
            params![circuit_id, trigger_identity],
            |row| row.get::<_, i64>(0),
        )
        .optional()?
    {
        return Ok(id);
    }
    let mut context = crate::circuit::context::CircuitContext::from_json(context_json)
        .map_err(rusqlite::Error::InvalidParameterName)?;
    if let Some(source) = context.source_agent_id() {
        if crate::db::legacy_retirement::pending_inner(&tx, source)? {
            return Err(rusqlite::Error::InvalidQuery);
        }
    }
    let (default_provider, mesh_reviewer): (Option<String>, Option<String>) = tx.query_row(
        "SELECT default_provider, NULLIF(TRIM(reviewer_provider), '') FROM meshes WHERE id=?1",
        [mesh_id],
        |row| Ok((row.get(0)?, row.get(1)?)),
    )?;
    let source_provider = crate::preferences::resolve_default_provider(
        None,
        default_provider,
        preferences.default_provider.clone(),
    );
    if context.get("review.provider").is_none() {
        if let Some(provider) = crate::preferences::resolve_reviewer_provider(
            None,
            mesh_reviewer,
            preferences.reviewer_provider.clone(),
        ) {
            context.set("review.provider", provider);
        }
    }
    // This function reports `SqlResult`, so the launch-pinning and context
    // encoders keep the sentinel this module already uses for a non-SQLite
    // failure — carrying the original message as the sentinel's payload, so
    // what the frontend sees is unchanged — rather than widening the signature.
    pin_review_launches(
        &tx,
        circuit_id,
        &source_provider,
        None,
        preferences,
        &mut context,
    )
    .map_err(|error| rusqlite::Error::InvalidParameterName(error.to_string()))?;
    // The run's context is one logical thing; the store decides which half
    // of it lands in the column and which half in the side table (issue
    // #2601).
    let next_position: i64 = tx.query_row(
        "SELECT COALESCE(MAX(queue_position), 0) + 1 FROM autopilot_circuit_runs WHERE mesh_id = ?1",
        params![mesh_id],
        |row| row.get(0),
    )?;
    let inserted = tx.execute(
        "INSERT OR IGNORE INTO autopilot_circuit_runs \
             (circuit_id, mesh_id, trigger_identity, context_json, queue_position) \
         VALUES (?1, ?2, ?3, ?4, ?5)",
        params![circuit_id, mesh_id, trigger_identity, "{}", next_position],
    )?;
    let id = tx.query_row(
        "SELECT id FROM autopilot_circuit_runs \
         WHERE circuit_id = ?1 AND trigger_identity = ?2",
        params![circuit_id, trigger_identity],
        |row| row.get(0),
    )?;
    if inserted > 0 {
        // The context is a complete replacement: this run holds exactly the
        // values the trigger gave it.
        let replacement =
            super::context_store::ContextReplacement::with_values(context.values().clone());
        let applied = super::context_store::apply_replacement(&tx, id, &replacement)?;
        tx.execute(
            "UPDATE autopilot_circuit_runs SET context_json = ?2 WHERE id = ?1",
            params![id, applied.column_json()],
        )?;
    }
    super::evidence::pin_graph(&tx, id)?;
    tx.commit()?;
    Ok(id)
}
/// Atomically terminalise one active run and return its attached Agent Nodes
/// so the command layer can retire their processes/worktrees after the DB
/// stops the worker from driving the run. A missing row is already gone
/// (deleted between render and click) and returns an empty agent list —
/// callers must not string-match the driver error for this case.
pub fn cancel_circuit_run(run_id: i64) -> SqlResult<Vec<i64>> {
    let mut db = crate::db::write_conn();
    cancel_circuit_run_locked(&mut db, run_id)
}

/// The operator-close path owns this agent's retirement and worktree choice.
/// Exclude it from both immediate retirement and durable cleanup intent, in
/// the transaction that releases capacity, so the cleanup sweep cannot race it.
pub fn cancel_circuit_run_for_agent_close(run_id: i64, agent_id: i64) -> SqlResult<Vec<i64>> {
    let mut db = crate::db::write_conn();
    let tx = db.transaction()?;
    let result = cancel_circuit_run_inner(&tx, run_id, Some(agent_id))?;
    tx.execute(
        "INSERT INTO agent_node_lifecycle_leases (node_id, cleanup_requested)
         SELECT id, 0 FROM agent_nodes WHERE id = ?1
         ON CONFLICT(node_id) DO UPDATE SET
           cleanup_requested = 0, updated_at = unixepoch()",
        params![agent_id],
    )?;
    tx.commit()?;
    Ok(result.agents)
}

/// Per-test isolated variant of [`cancel_circuit_run`] (issue #1691).
/// The public function locks the process-global writer; this helper
/// takes an explicit `&Connection` so parallel tests can each operate
/// against their own in-memory DB.
pub(crate) fn cancel_circuit_run_locked(conn: &mut Connection, run_id: i64) -> SqlResult<Vec<i64>> {
    let tx = conn.transaction()?;
    let result = cancel_circuit_run_inner(&tx, run_id, None)?;
    tx.commit()?;
    Ok(result.agents)
}

/// One run's cancel writes against an already-open transaction. Shared by
/// the single and batch paths so both observe identical state transitions.
struct CancelRunWrite {
    agents: Vec<i64>,
    source: Option<i64>,
    cancelled: bool,
}

fn cancel_circuit_run_inner(
    tx: &Connection,
    run_id: i64,
    closing_agent_id: Option<i64>,
) -> SqlResult<CancelRunWrite> {
    let row: Option<(String, Option<i64>)> = tx
        .query_row(
            "SELECT state, source_agent_node_id FROM autopilot_circuit_runs WHERE id = ?1",
            params![run_id],
            |row| Ok((row.get(0)?, row.get(1)?)),
        )
        .optional()?;
    let Some((state, source)) = row else {
        return Ok(CancelRunWrite {
            agents: vec![],
            source: None,
            cancelled: false,
        });
    };
    // Only helper agents (reviewers) are handed back for retirement; the
    // implementation agent stays open when a run is cancelled.
    let agents = {
        let mut stmt = tx.prepare(&format!(
            "SELECT DISTINCT s.agent_node_id FROM autopilot_circuit_run_steps s \
             WHERE s.run_id = ?1 AND s.agent_node_id IS NOT NULL \
               AND s.agent_node_id IS NOT ?2 AND {} \
             ORDER BY s.agent_node_id",
            super::leases::RETIRABLE_STEP_AGENT
        ))?;
        let rows = stmt
            .query_map(params![run_id, closing_agent_id], |row| row.get(0))?
            .collect::<SqlResult<Vec<i64>>>()?;
        rows
    };
    if RunState::is_live_db_str(&state) {
        tx.execute(
            &format!(
                "UPDATE autopilot_circuit_runs SET state = ?2, context_json = CASE WHEN json_valid(context_json) THEN json_remove(context_json, '$.\"cleanup.pending\"') ELSE context_json END, updated_at = datetime('now') \
                 WHERE id = ?1 AND state IN ({})",
                RunState::SQL_IN_LIVE
            ),
            params![run_id, RunState::Cancelled.as_db_str()],
        )?;
        tx.execute(
            &format!(
                "INSERT INTO agent_node_lifecycle_leases (node_id, cleanup_requested)
             SELECT DISTINCT s.agent_node_id, 1
             FROM autopilot_circuit_run_steps s
             JOIN agent_nodes a ON a.id = s.agent_node_id
             WHERE s.run_id = ?1 AND s.agent_node_id IS NOT NULL
               AND {}
               AND s.agent_node_id IS NOT (SELECT source_agent_node_id FROM autopilot_circuit_runs WHERE id = ?1)
               AND s.agent_node_id IS NOT ?2
             ON CONFLICT(node_id) DO UPDATE SET
               cleanup_requested = 1, retired = 0, updated_at = unixepoch()",
                super::leases::RETIRABLE_STEP_AGENT
            ),
            params![run_id, closing_agent_id],
        )?;
    }
    // Terminalise the ledger in the same transaction as the run state. A
    // stale worker commit is rejected after this point, so incomplete steps
    // must not remain frozen as `running`/`queued` in the audit UI.
    if !RunState::is_terminal_db_str(&state) {
        tx.execute(
            &format!(
                "UPDATE autopilot_circuit_run_steps \
                 SET status = ?2, outcome = ?2, completed_at = datetime('now') \
                 WHERE run_id = ?1 AND status IN ({})",
                StepStatus::SQL_IN_IN_FLIGHT
            ),
            params![run_id, StepStatus::Cancelled.as_db_str()],
        )?;
    }
    tx.execute(
        "DELETE FROM autopilot_circuit_run_agent_leases WHERE run_id = ?1",
        params![run_id],
    )?;
    let cancelled = RunState::is_live_db_str(&state);
    Ok(CancelRunWrite {
        agents,
        source,
        cancelled,
    })
}

/// Batch cancel for queue/activity hygiene: every listed run is
/// terminalised in ONE transaction, so a 50-run "Cancel all" costs one
/// write txn, one worker wake, and one UI event — not an N+1 storm.
/// Missing rows are skipped (already gone between render and click).
/// Returns attached agent ids, source node ids to unregister, and the ids
/// actually transitioned to cancelled.
pub struct BatchCancelResult {
    pub agents: Vec<i64>,
    pub sources: Vec<i64>,
    pub cancelled: Vec<i64>,
}

pub fn cancel_circuit_runs(run_ids: &[i64]) -> SqlResult<BatchCancelResult> {
    let mut db = crate::db::write_conn();
    cancel_circuit_runs_locked(&mut db, run_ids)
}

/// Per-test isolated variant of [`cancel_circuit_runs`] (issue #1691).
/// The public function locks the process-global writer; this helper
/// takes an explicit `&Connection` so parallel tests can each operate
/// against their own in-memory DB.
pub(crate) fn cancel_circuit_runs_locked(
    conn: &mut Connection,
    run_ids: &[i64],
) -> SqlResult<BatchCancelResult> {
    let tx = conn.transaction()?;
    let mut agents: Vec<i64> = Vec::new();
    let mut sources: Vec<i64> = Vec::new();
    let mut cancelled: Vec<i64> = Vec::new();
    // De-duplicate the payload so one id cannot double-count agents.
    let mut seen = std::collections::HashSet::with_capacity(run_ids.len());
    for run_id in run_ids {
        if !seen.insert(run_id) {
            continue;
        }
        let write = cancel_circuit_run_inner(&tx, *run_id, None)?;
        agents.extend(write.agents);
        if let Some(source) = write.source {
            if !sources.contains(&source) {
                sources.push(source);
            }
        }
        if write.cancelled {
            cancelled.push(*run_id);
        }
    }
    agents.sort_unstable();
    agents.dedup();
    sources.sort_unstable();
    sources.dedup();
    cancelled.sort_unstable();
    tx.commit()?;
    Ok(BatchCancelResult {
        agents,
        sources,
        cancelled,
    })
}

/// Runs whose attached agents may still need retiring while a circuit is
/// deleted. Terminal rows are included so a deletion can be retried after a
/// transient process/worktree cleanup failure without orphaning retained
/// agents from a completed or failed run.
pub fn list_circuit_run_ids_for_cleanup(circuit_id: i64) -> SqlResult<Vec<i64>> {
    let db = crate::db::read_conn()?;
    list_circuit_run_ids_for_cleanup_inner(&db, circuit_id)
}

/// Per-test isolated variant of [`list_circuit_run_ids_for_cleanup`] (issue #1691).
pub(crate) fn list_circuit_run_ids_for_cleanup_inner(
    db: &Connection,
    circuit_id: i64,
) -> SqlResult<Vec<i64>> {
    let mut stmt = db.prepare(
        "SELECT id FROM autopilot_circuit_runs \
         WHERE circuit_id = ?1 AND state IN ('pending', 'running', 'paused', 'completed', 'failed', 'cancelled') \
         ORDER BY id",
    )?;
    let ids = stmt
        .query_map(params![circuit_id], |row| row.get(0))?
        .collect();
    ids
}

/// One active (pending/running) run joined with the fields its worker
/// pass needs from the owning circuit.
#[derive(Debug, Clone, PartialEq)]
pub struct ActiveCircuitRun {
    pub run: AutopilotCircuitRun,
    pub circuit_enabled: bool,
    pub circuit_graph_json: String,
    pub circuit_name: String,
}

pub fn list_active_circuit_runs() -> SqlResult<Vec<ActiveCircuitRun>> {
    #[cfg(test)]
    // allow-test-in-production: the watchdog tick test counts this list on the calling thread
    LIST_ACTIVE_CIRCUIT_RUNS.with(|count| count.set(count.get() + 1));
    let db = crate::db::read_conn()?;
    list_active_circuit_runs_inner(&db)
}

/// Per-test isolated variant of [`list_active_circuit_runs`] (issue #1691).
pub(crate) fn list_active_circuit_runs_inner(db: &Connection) -> SqlResult<Vec<ActiveCircuitRun>> {
    let mut stmt = db.prepare(
        "SELECT r.id, r.circuit_id, r.mesh_id, r.trigger_identity, r.state, \
                r.context_json, r.source_agent_node_id, r.created_at, r.updated_at, \
                c.enabled, COALESCE(snapshot.graph_json, c.graph_json), c.name, \
                r.attention_dismissed_at \
         FROM autopilot_circuit_runs r \
         JOIN autopilot_circuits c ON c.id = r.circuit_id \
         LEFT JOIN circuit_run_snapshots snapshot ON snapshot.run_id = r.id \
         WHERE r.state IN ('pending', 'running', 'paused') \
         ORDER BY r.mesh_id, CASE WHEN r.state = 'pending' THEN 1 ELSE 0 END, r.queue_position, r.id",
    )?;
    let rows = stmt.query_map([], |row| {
        Ok(ActiveCircuitRun {
            run: AutopilotCircuitRun {
                id: row.get(0)?,
                circuit_id: row.get(1)?,
                mesh_id: row.get(2)?,
                trigger_identity: row.get(3)?,
                state: row.get(4)?,
                context_json: row.get(5)?,
                source_agent_node_id: row.get(6)?,
                created_at: row.get(7)?,
                updated_at: row.get(8)?,
                attention_dismissed_at: row.get(12)?,
            },
            circuit_enabled: row.get::<_, i64>(9)? != 0,
            circuit_graph_json: row.get(10)?,
            circuit_name: row.get(11)?,
        })
    })?;
    rows.collect()
}

/// Recent run rows with their served logical context.
pub(crate) fn list_circuit_runs_inner(
    db: &Connection,
    circuit_id: i64,
    limit: i64,
) -> SqlResult<Vec<AutopilotCircuitRun>> {
    let mut stmt = db.prepare(
        "SELECT id, circuit_id, mesh_id, trigger_identity, state, \
                context_json, source_agent_node_id, created_at, updated_at, \
                attention_dismissed_at \
         FROM autopilot_circuit_runs WHERE circuit_id = ?1 \
         ORDER BY id DESC LIMIT ?2",
    )?;
    let rows = stmt.query_map(params![circuit_id, limit], |row| {
        Ok(AutopilotCircuitRun {
            id: row.get(0)?,
            circuit_id: row.get(1)?,
            mesh_id: row.get(2)?,
            trigger_identity: row.get(3)?,
            state: row.get(4)?,
            context_json: row.get(5)?,
            source_agent_node_id: row.get(6)?,
            created_at: row.get(7)?,
            updated_at: row.get(8)?,
            attention_dismissed_at: row.get(9)?,
        })
    })?;
    let mut runs: Vec<AutopilotCircuitRun> = rows.collect::<SqlResult<_>>()?;
    // The run card reads the run's whole context out of its `context_json` —
    // the review report it shows — so the projection serves the joined
    // context, in one query per chunk of runs.
    let ids: Vec<i64> = runs.iter().map(|run| run.id).collect();
    let served = super::context_store::load_served_json_for_runs(db, &ids)?;
    for run in runs.iter_mut() {
        if let Some(context_json) = served.get(&run.id) {
            run.context_json = context_json.clone();
        }
    }
    Ok(runs)
}

/// Test helper for direct live-state setup. Production pause/resume uses the
/// compare-and-set transition below.
#[cfg(test)]
pub fn set_circuit_run_state(run_id: i64, state: &str) -> SqlResult<()> {
    let db = crate::db::write_conn();
    set_circuit_run_state_inner(&db, run_id, state)
}

/// Per-test isolated variant of [`set_circuit_run_state`] (issue #1691).
#[cfg(test)]
pub(crate) fn set_circuit_run_state_inner(
    db: &Connection,
    run_id: i64,
    state: &str,
) -> SqlResult<()> {
    db.execute(
        "UPDATE autopilot_circuit_runs SET state = ?2, updated_at = datetime('now') \
         WHERE id = ?1 AND state IN ('pending', 'running', 'paused')",
        params![run_id, state],
    )?;
    Ok(())
}

/// Compare-and-set a live run state. Pause/resume commands use this instead
/// of a read followed by an unconditional write, so cancellation cannot win
/// between those operations and then be overwritten by the stale command.
pub fn transition_circuit_run_state(
    run_id: i64,
    expected_state: &str,
    next_state: &str,
) -> SqlResult<bool> {
    let db = crate::db::write_conn();
    transition_circuit_run_state_inner(&db, run_id, expected_state, next_state)
}

/// Per-test isolated variant of [`transition_circuit_run_state`] (issue #1691).
pub(crate) fn transition_circuit_run_state_inner(
    db: &Connection,
    run_id: i64,
    expected_state: &str,
    next_state: &str,
) -> SqlResult<bool> {
    let updated = db.execute(
        "UPDATE autopilot_circuit_runs SET state = ?3, updated_at = datetime('now') \
         WHERE id = ?1 AND state = ?2 AND state IN ('pending', 'running', 'paused')",
        params![run_id, expected_state, next_state],
    )?;
    Ok(updated > 0)
}

pub fn is_terminal_run_state(state: &str) -> bool {
    crate::circuit::stepper::RunState::from_db_str(state).is_terminal()
}

/// The outstanding-attention predicate, shared by
/// [`count_outstanding_circuit_run_attention`] and
/// [`dismiss_all_circuit_run_attention_inner`].
///
/// Both derive their rows from this one string: a count that did not match the
/// mutation would have the toolbar promising a different number than the command
/// then acknowledges.
///
/// It selects `DISTINCT` run ids. The joins below are one-to-many (a run has
/// many steps, and the review step is joined across every node in the graph), so
/// a plain `SELECT r.id` yields one row per matching join combination and
/// `COUNT(*)` over it would count a three-step run three times. `DISTINCT` keeps
/// this a set of runs, which is what both callers mean.
const OUTSTANDING_ATTENTION_RUNS: &str = "\
             SELECT DISTINCT r.id \
             FROM autopilot_circuit_runs r \
             LEFT JOIN autopilot_circuits c ON c.id = r.circuit_id \
             LEFT JOIN autopilot_circuit_run_steps s ON s.run_id = r.id \
             LEFT JOIN agent_node_lifecycle_leases l ON l.node_id = s.agent_node_id \
             LEFT JOIN json_each(CASE WHEN json_valid(c.graph_json) THEN c.graph_json ELSE '{}' END, '$.nodes') \
                 review_node ON json_extract(review_node.value, '$.type.type') = 'review_verdict' \
             LEFT JOIN autopilot_circuit_run_steps review_step \
                 ON review_step.run_id = r.id \
                AND review_step.node_id = json_extract(review_node.value, '$.id') \
             WHERE r.mesh_id = ?1 \
               AND r.attention_dismissed_at IS NULL \
               AND r.state IN ('completed', 'failed', 'cancelled') \
               AND (r.state = 'failed' OR l.cleanup_requested = 1 \
                    OR (review_step.id IS NOT NULL AND COALESCE(review_step.outcome, '') <> 'completed'))";

/// How many runs on this mesh are still asking for attention, unbounded by the
/// per-circuit history window.
///
/// This exists because the Probe's ledger deliberately truncates (50 attention
/// runs per circuit, so a long-dead circuit cannot stream its whole lifetime),
/// while "Dismiss all" acknowledges every outstanding run on the mesh. Counting
/// the ledger payload would understate the confirmation whenever the cap bites.
pub fn count_outstanding_circuit_run_attention(mesh_id: i64) -> SqlResult<i64> {
    let db = crate::db::read_conn()?;
    count_outstanding_circuit_run_attention_inner(&db, mesh_id)
}

/// Per-test isolated variant of [`count_outstanding_circuit_run_attention`].
pub(crate) fn count_outstanding_circuit_run_attention_inner(
    db: &Connection,
    mesh_id: i64,
) -> SqlResult<i64> {
    db.query_row(
        &format!("SELECT COUNT(*) FROM ({OUTSTANDING_ATTENTION_RUNS})"),
        params![mesh_id],
        |row| row.get(0),
    )
}

/// Dismiss attention on every run on one mesh that the backend considers
/// attention-bearing, returning how many rows changed.
///
/// The mesh-wide "Dismiss all" action. It selects rows in SQL against
/// [`OUTSTANDING_ATTENTION_RUNS`] rather than trusting a caller-supplied id list:
/// a bulk action over ids the UI derived in TypeScript would silently drift from
/// the SQL that decides which runs are surfaced. Runs the predicate no longer
/// matches are left alone, so a run that recovers on its own does not get
/// stamped with an acknowledgement the user never gave.
///
/// Idempotent: already-dismissed runs match no branch and are not re-stamped.
pub fn dismiss_all_circuit_run_attention(mesh_id: i64) -> SqlResult<usize> {
    let db = crate::db::write_conn();
    dismiss_all_circuit_run_attention_inner(&db, mesh_id)
}

/// Per-test isolated variant of [`dismiss_all_circuit_run_attention`].
pub(crate) fn dismiss_all_circuit_run_attention_inner(
    db: &Connection,
    mesh_id: i64,
) -> SqlResult<usize> {
    let now = chrono::Utc::now().timestamp();
    db.execute(
        &format!(
            "UPDATE autopilot_circuit_runs \
             SET attention_dismissed_at = ?2 \
             WHERE id IN ({OUTSTANDING_ATTENTION_RUNS})"
        ),
        params![mesh_id, now],
    )
}

/// One run row by id, or `None` when the id is unknown.
pub fn get_circuit_run(run_id: i64) -> SqlResult<Option<AutopilotCircuitRun>> {
    let db = crate::db::read_conn()?;
    get_circuit_run_inner(&db, run_id)
}

/// Per-test isolated variant of [`get_circuit_run`] (issue #1691).
pub(crate) fn get_circuit_run_inner(
    db: &Connection,
    run_id: i64,
) -> SqlResult<Option<AutopilotCircuitRun>> {
    let mut stmt = db.prepare(
        "SELECT id, circuit_id, mesh_id, trigger_identity, state, \
                context_json, source_agent_node_id, created_at, updated_at, \
                attention_dismissed_at \
         FROM autopilot_circuit_runs WHERE id = ?1",
    )?;
    let mut rows = stmt.query_map(params![run_id], |row| {
        Ok(AutopilotCircuitRun {
            id: row.get(0)?,
            circuit_id: row.get(1)?,
            mesh_id: row.get(2)?,
            trigger_identity: row.get(3)?,
            state: row.get(4)?,
            context_json: row.get(5)?,
            source_agent_node_id: row.get(6)?,
            created_at: row.get(7)?,
            updated_at: row.get(8)?,
            attention_dismissed_at: row.get(9)?,
        })
    })?;
    rows.next().transpose()
}

/// Ids per `IN (...)` query, keeping each statement well under SQLite's bound-variable limit.
const EXISTING_RUN_ID_CHUNK: usize = 500;

/// The subset of `ids` that still has a circuit run row. Used by the handoff
/// folder reconciliation to find folders whose run was deleted.
pub fn existing_circuit_run_ids(ids: &[i64]) -> SqlResult<HashSet<i64>> {
    let db = crate::db::read_conn()?;
    existing_circuit_run_ids_inner(&db, ids)
}

/// Per-test isolated variant of [`existing_circuit_run_ids`] (issue #1691).
pub(crate) fn existing_circuit_run_ids_inner(
    db: &Connection,
    ids: &[i64],
) -> SqlResult<HashSet<i64>> {
    let mut found = HashSet::new();
    for chunk in ids.chunks(EXISTING_RUN_ID_CHUNK) {
        let placeholders = vec!["?"; chunk.len()].join(", ");
        let mut stmt = db.prepare(&format!(
            "SELECT id FROM autopilot_circuit_runs WHERE id IN ({placeholders})"
        ))?;
        let rows = stmt.query_map(rusqlite::params_from_iter(chunk.iter()), |row| {
            row.get::<_, i64>(0)
        })?;
        for id in rows {
            found.insert(id?);
        }
    }
    Ok(found)
}

pub fn list_circuit_run_steps(run_id: i64) -> SqlResult<Vec<AutopilotCircuitRunStep>> {
    let db = crate::db::read_conn()?;
    list_circuit_run_steps_inner(&db, run_id)
}

/// Per-test isolated variant of [`list_circuit_run_steps`] (issue #1691).
pub(crate) fn list_circuit_run_steps_inner(
    db: &Connection,
    run_id: i64,
) -> SqlResult<Vec<AutopilotCircuitRunStep>> {
    let mut stmt = db.prepare(
        "SELECT id, run_id, node_id, agent_node_id, status, attempt, \
                outcome, error_message, started_at, completed_at \
         FROM autopilot_circuit_run_steps WHERE run_id = ?1 ORDER BY id",
    )?;
    let rows = stmt.query_map(params![run_id], map_step_row)?;
    rows.collect()
}

fn map_step_row(row: &rusqlite::Row<'_>) -> SqlResult<AutopilotCircuitRunStep> {
    Ok(AutopilotCircuitRunStep {
        id: row.get(0)?,
        run_id: row.get(1)?,
        node_id: row.get(2)?,
        agent_node_id: row.get(3)?,
        status: row.get(4)?,
        attempt: row.get(5)?,
        outcome: row.get(6)?,
        error_message: row.get(7)?,
        started_at: row.get(8)?,
        completed_at: row.get(9)?,
    })
}

/// One step mutation inside a [`commit_circuit_advance`] transaction.
/// Mirrors the stepper's `StepWrite`; for both `outcome` and `error`, outer
/// `None` means "leave as-is" while `Some(None)` explicitly clears the stored
/// value.
#[derive(Debug, Clone, PartialEq)]
pub struct CircuitStepOp {
    pub node_id: String,
    pub status: String,
    pub outcome: Option<Option<String>>,
    pub error: Option<Option<String>>,
    pub agent_node_id: Option<i64>,
    /// The step's execution count after this write (#1207 retry
    /// bookkeeping). Written on both insert and update.
    pub attempt: i32,
    /// A retried execution: clear outcome/error, restamp started_at.
    pub fresh_attempt: bool,
}

/// The engine's atomic commit point. Applies an optional run-state and/or
/// context update plus any number of step upserts in ONE transaction on
/// ONE mutex acquisition, so a crash mid-apply can never leave a
/// half-applied stepper decision behind. A `context_json` without a
/// `run_state` still persists (the worker's run-id seeding rides any
/// other write).
///
/// Step rows are upserted by `(run_id, node_id)` (UNIQUE constraint);
/// insert stamps `started_at`, terminal statuses stamp `completed_at`,
/// and a `fresh_attempt` op clears the previous round's outcome/error
/// and restamps `started_at` for the retried execution.
///
/// **Terminal-state single-release idempotency (issue #1467, ADR-0028).**
/// When `run_state` is `Some(completed|failed|cancelled)` (per
/// [`is_terminal_run_state`]), the run-state UPDATE uses an extra
/// `WHERE state IN ('pending', 'running', 'paused')` clause. A row
/// already in a terminal state matches zero rows, so the update is a
/// no-op and **no** capacity is double-decremented. Three failure modes
/// this guards against:
///
/// 1. **Concurrent terminal writes** — the stepper's
///    `finish_run_if_done` flushing `completed` racing an effect-
///    failure path to `failed`. The first commit wins (terminal row
///    matches zero rows for the second, so no overwrite).
/// 2. **Crash after commit, before wake** — the next worker pass
///    retries the wake and re-evaluates pending runs cleanly.
/// 3. **Retry path** — a `RetryLimit` reseting a failed step keeps the
///    run's terminal state untouched (the WHERE filter blocks the
///    reschedule from clobbering it to `running`).
///
/// On a successful terminal-state commit (`rows_updated > 0`), this
/// function wakes the circuit worker so the next pass promotes the
/// next FIFO pending run into the freed slot. Wakes are idempotent
/// (condvar-only).
pub fn commit_circuit_advance(
    run_id: i64,
    run_state: Option<&str>,
    context: Option<&super::context_store::ContextChange>,
    step_ops: &[CircuitStepOp],
) -> SqlResult<()> {
    let mut db = crate::db::write_conn();
    let tx = db.transaction()?;
    let result = commit_circuit_advance_inner(&tx, run_id, run_state, context, step_ops)?;
    tx.commit()?;
    drop(db);
    if result.terminal_woke {
        // A terminal state frees a capacity slot, and the pending run behind
        // it must be admitted without waiting out the worker's tick. This is
        // a durable change, so it is never downgraded to self-work.
        crate::services::circuit_worker::wake_circuit_worker_durable();
    }
    Ok(())
}

/// Per-test isolated wrapper of [`commit_circuit_advance`] (issue #1691).
/// Opens a transaction on the supplied `&mut Connection`, runs the
/// atomic commit logic, and commits — all on the test's private
/// in-memory DB. The public function locks the process-global writer;
/// this helper lets parallel tests run without contending on the global
/// mutex.
#[cfg(test)] // allow-test-in-production: this helper is shared by the sibling suites that drive the commit transaction against a private database.
pub(crate) fn commit_circuit_advance_locked(
    conn: &mut Connection,
    run_id: i64,
    run_state: Option<&str>,
    context: Option<&super::context_store::ContextChange>,
    step_ops: &[CircuitStepOp],
) -> SqlResult<()> {
    let tx = conn.transaction()?;
    let _woke = commit_circuit_advance_inner(&tx, run_id, run_state, context, step_ops)?;
    tx.commit()?;
    Ok(())
}

/// Per-test isolated variant of [`commit_circuit_advance`] (issue #1691).
/// The public function locks the process-global writer; this helper
/// takes an explicit `&Connection` so parallel tests can each operate
/// against their own in-memory DB. The result distinguishes a stale
/// terminal/deleted run from an applied transition; `terminal_woke` tells
/// the production wrapper whether it should wake the worker.
///
/// Does NOT commit the transaction — the caller must commit so it can
/// drop the writer guard before waking the circuit worker.
pub(crate) fn commit_circuit_advance_inner(
    tx: &Connection,
    run_id: i64,
    run_state: Option<&str>,
    context: Option<&super::context_store::ContextChange>,
    step_ops: &[CircuitStepOp],
) -> SqlResult<CircuitAdvanceCommit> {
    let durable_state = tx
        .query_row(
            "SELECT state FROM autopilot_circuit_runs WHERE id = ?1",
            params![run_id],
            |row| row.get::<_, String>(0),
        )
        .optional()?;
    // A worker may have loaded this run just before cancellation or circuit
    // deletion. The first transaction to acquire the writer lock wins: once
    // terminal (or deleted), stale context/step writes are discarded together
    // and can never resurrect the run.
    if durable_state
        .as_deref()
        .map(is_terminal_run_state)
        .unwrap_or(true)
    {
        // A crash or an older worker may have left a lease row behind after
        // the run became terminal. It is no longer counted for admission, but
        // remove the durable record while this writer transaction is already
        // holding the run lock.
        tx.execute(
            "DELETE FROM autopilot_circuit_run_agent_leases WHERE run_id = ?1",
            params![run_id],
        )?;
        return Ok(CircuitAdvanceCommit {
            applied: false,
            terminal_woke: false,
        });
    }
    let prior_context_json = if run_state.map(is_terminal_run_state).unwrap_or(false) {
        tx.query_row(
            "SELECT context_json FROM autopilot_circuit_runs WHERE id = ?1",
            params![run_id],
            |row| row.get::<_, String>(0),
        )
        .optional()?
    } else {
        None
    };
    let mut terminal_woke = false;
    if let Some(state) = run_state {
        if durable_state.as_deref() != Some(state) {
            super::evidence::append_history(
                tx,
                super::evidence::HistoryEvent {
                    run_id,
                    node_id: None,
                    attempt: None,
                    kind: "run_transition",
                    detail: state,
                    source: Some(super::evidence::SOURCE_CIRCUIT_WORKER),
                    disposition: Some(super::evidence::DISPOSITION_APPLIED),
                },
            )?;
        }
    }
    // The context change lands inside the engine's single atomic commit
    // point, so a crash can never leave a context half-written. The store
    // owns the split between the decision-relevant column and the bulky side
    // table, so a crash can never leave a context half-split either.
    let persisted_context = match context {
        Some(change) => {
            let applied = super::context_store::apply(tx, run_id, change)?;
            super::evidence::record_wait_changes(tx, run_id, applied.before(), applied.after())?;
            Some(applied.column_json().to_string())
        }
        None => None,
    };
    match (run_state, persisted_context.is_some()) {
        (Some(state), _) => {
            let ctx = persisted_context.as_deref();
            let rows_updated = if is_terminal_run_state(state) {
                tx.execute(
                    "UPDATE autopilot_circuit_runs \
                     SET state = ?2, context_json = CASE WHEN json_valid(COALESCE(?3, context_json)) THEN json_remove(COALESCE(?3, context_json), '$.\"cleanup.pending\"') ELSE context_json END, updated_at = datetime('now') \
                     WHERE id = ?1 AND state IN ('pending', 'running', 'paused')",
                    params![run_id, state, ctx],
                )?
            } else {
                tx.execute(
                    "UPDATE autopilot_circuit_runs \
                     SET state = ?2, context_json = CASE WHEN json_valid(COALESCE(?3, context_json)) THEN json_remove(COALESCE(?3, context_json), '$.\"cleanup.pending\"') ELSE context_json END, updated_at = datetime('now') \
                     WHERE id = ?1",
                    params![run_id, state, ctx],
                )?
            };
            // Terminal committed AT LEAST ONCE this round — wake so the
            // next pass can re-evaluate pending runs against the freed
            // slot (FIFO promotion). The wake is recorded here; the
            // actual call happens after tx.commit() so a crash mid-tx
            // doesn't wake the worker spuriously.
            terminal_woke = is_terminal_run_state(state) && rows_updated > 0;
        }
        (None, true) => {
            tx.execute(
                "UPDATE autopilot_circuit_runs \
                 SET context_json = json_remove(?2, '$.\"cleanup.pending\"'), updated_at = datetime('now') \
                 WHERE id = ?1",
                params![run_id, persisted_context.as_deref()],
            )?;
        }
        (None, false) => {}
    }
    for op in step_ops {
        super::evidence::append_history(
            tx,
            super::evidence::HistoryEvent {
                run_id,
                node_id: Some(&op.node_id),
                attempt: Some(op.attempt),
                kind: "step_transition",
                detail: &op.status,
                source: Some(super::evidence::SOURCE_CIRCUIT_WORKER),
                disposition: Some(super::evidence::DISPOSITION_APPLIED),
            },
        )?;
        if op.status == "unverified" {
            if let Some(Some(reason)) = &op.error {
                // The current error is replaced on recheck/cancellation. Keep
                // the original delivery or evidence failure diagnosable.
                super::evidence::append_history(
                    tx,
                    super::evidence::HistoryEvent {
                        run_id,
                        node_id: Some(&op.node_id),
                        attempt: Some(op.attempt),
                        kind: "checkpoint_reason",
                        detail: &crate::secret_scrubber::SecretScrubber::scrub(reason),
                        source: Some(super::evidence::SOURCE_CIRCUIT_WORKER),
                        disposition: Some("waiting"),
                    },
                )?;
            }
        }
        let effect_state = match op.status.as_str() {
            "completed" => Some("acknowledged"),
            "unverified" => Some("uncertain"),
            _ => None,
        };
        if let Some(state) = effect_state {
            let changed = tx.execute("UPDATE circuit_effects SET state=?4 WHERE run_id=?1 AND node_id=?2 AND attempt=?3 AND state='possible_dispatch'",
                params![run_id, op.node_id, op.attempt, state])?;
            if changed > 0 {
                super::evidence::append_history(
                    tx,
                    super::evidence::HistoryEvent {
                        run_id,
                        node_id: Some(&op.node_id),
                        attempt: Some(op.attempt),
                        kind: "effect_result",
                        detail: state,
                        source: Some(super::evidence::SOURCE_CIRCUIT_WORKER),
                        disposition: Some(state),
                    },
                )?;
            }
        }
        let outcome_val = op.outcome.clone().flatten();
        let outcome_changed = op.outcome.is_some();
        let error_val = op.error.clone().flatten();
        let error_changed = op.error.is_some();
        let terminal = outcome_val
            .as_deref()
            .map(crate::circuit::model::StepOutcome::is_terminal_db_str)
            .unwrap_or(false);
        tx.execute(
            "INSERT INTO autopilot_circuit_run_steps \
                 (run_id, node_id, status, attempt, outcome, error_message, agent_node_id, started_at, completed_at) \
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, datetime('now'), \
                  CASE WHEN ?12 THEN datetime('now') ELSE NULL END) \
             ON CONFLICT(run_id, node_id) DO UPDATE SET \
                 status = excluded.status, \
                 attempt = excluded.attempt, \
                  outcome = CASE WHEN ?9 THEN excluded.outcome \
                      WHEN ?8 THEN NULL \
                      ELSE autopilot_circuit_run_steps.outcome END, \
                   error_message = CASE WHEN ?8 THEN NULL \
                      WHEN ?10 THEN excluded.error_message \
                      ELSE autopilot_circuit_run_steps.error_message END, \
                  agent_node_id = COALESCE(excluded.agent_node_id, autopilot_circuit_run_steps.agent_node_id), \
                  started_at = CASE WHEN ?11 THEN datetime('now') \
                      ELSE autopilot_circuit_run_steps.started_at END, \
                   completed_at = CASE WHEN ?12 THEN datetime('now') WHEN ?11 THEN NULL \
                      ELSE autopilot_circuit_run_steps.completed_at END",
            params![
                run_id,
                op.node_id,
                op.status,
                op.attempt,
                outcome_val,
                error_val,
                op.agent_node_id,
                op.fresh_attempt,
                outcome_changed,
                error_changed,
                op.fresh_attempt,
                terminal,
            ],
        )?;
    }
    if terminal_woke {
        // Cleanup ownership is node-scoped and survives run retention. The
        // legacy context marker is consumed as an input only; it is never
        // persisted back into the historical ledger.
        let state = run_state.unwrap_or_default();
        let cleanup_requested = state == "failed"
            || state == "cancelled"
            || persisted_context
                .as_deref()
                .or(prior_context_json.as_deref())
                .and_then(|ctx| serde_json::from_str::<serde_json::Value>(ctx).ok())
                .and_then(|ctx| {
                    ctx.get("cleanup.pending")
                        .and_then(|v| v.as_str())
                        .map(|v| v == "1")
                })
                .unwrap_or(false);
        if cleanup_requested {
            let retained = if state == "failed" {
                super::recovery::retained_reviewers_inner(tx, run_id)?
            } else {
                Vec::new()
            };
            tx.execute(
                &format!(
                    "INSERT INTO agent_node_lifecycle_leases (node_id, cleanup_requested)
                 SELECT DISTINCT s.agent_node_id, 1
                 FROM autopilot_circuit_run_steps s
                 JOIN autopilot_circuit_runs r ON r.id = s.run_id
                 JOIN agent_nodes a ON a.id = s.agent_node_id
                 WHERE s.run_id = ?1 AND s.agent_node_id IS NOT NULL
                   AND {}
                   AND s.agent_node_id IS NOT r.source_agent_node_id
                   AND s.agent_node_id NOT IN (SELECT value FROM json_each(?2))
                 ON CONFLICT(node_id) DO UPDATE SET
                   cleanup_requested = 1, retired = 0, updated_at = unixepoch()",
                    super::leases::RETIRABLE_STEP_AGENT
                ),
                params![
                    run_id,
                    serde_json::to_string(&retained).map_err(|error| {
                        rusqlite::Error::ToSqlConversionFailure(Box::new(error))
                    })?
                ],
            )?;
        }
        tx.execute(
            "DELETE FROM autopilot_circuit_run_agent_leases WHERE run_id = ?1",
            params![run_id],
        )?;
    }
    Ok(CircuitAdvanceCommit {
        applied: true,
        terminal_woke,
    })
}

pub(crate) struct CircuitAdvanceCommit {
    pub applied: bool,
    pub terminal_woke: bool,
}

/// Attach a spawned agent and its optional presentation parent to a step.
/// Parentage is supplied by the circuit domain/worker at the point the
/// relationship is known; the persistence layer stores it without knowing
/// anything about blueprint names or step roles.
// Reached only from the dev-gated review-continuation fixture.
#[cfg(any(debug_assertions, feature = "dev-tools"))]
pub fn set_circuit_step_agent_node_with_parent(
    run_id: i64,
    node_id: &str,
    agent_node_id: i64,
    parent_agent_node_id: Option<i64>,
) -> SqlResult<bool> {
    let db = crate::db::write_conn();
    set_circuit_step_agent_node_with_parent_inner(
        &db,
        run_id,
        node_id,
        agent_node_id,
        parent_agent_node_id,
    )
}

/// Per-test isolated variant of [`set_circuit_step_agent_node_with_parent`] (issue #1691).
#[cfg(any(test, debug_assertions, feature = "dev-tools"))]
pub(crate) fn set_circuit_step_agent_node_with_parent_inner(
    db: &Connection,
    run_id: i64,
    node_id: &str,
    agent_node_id: i64,
    parent_agent_node_id: Option<i64>,
) -> SqlResult<bool> {
    let updated = db.execute(
        "UPDATE autopilot_circuit_run_steps SET agent_node_id = ?3, parent_agent_node_id = ?4 \
         WHERE run_id = ?1 AND node_id = ?2",
        params![run_id, node_id, agent_node_id, parent_agent_node_id],
    )?;
    Ok(updated > 0)
}
/// Clear an agent association after a CloseAgentNode effect succeeds. The
/// circuit step remains an audit record, but a retired reviewer must no
/// longer consume mesh/global agent capacity on the run's remaining steps.
pub fn clear_circuit_step_agent_node(run_id: i64, node_id: &str) -> SqlResult<()> {
    let db = crate::db::write_conn();
    clear_circuit_step_agent_node_inner(&db, run_id, node_id)
}

/// Per-test isolated variant of [`clear_circuit_step_agent_node`] (issue #1691).
pub(crate) fn clear_circuit_step_agent_node_inner(
    db: &Connection,
    run_id: i64,
    node_id: &str,
) -> SqlResult<()> {
    db.execute(
        "UPDATE autopilot_circuit_run_steps SET agent_node_id = NULL \
         WHERE run_id = ?1 AND node_id = ?2",
        params![run_id, node_id],
    )?;
    Ok(())
}

/// Clear an association by the newly-created Agent Node id. This is the
/// abort seam for an async spawn that loses a cancellation/delete race after
/// the worker has attached the node but before the task has launched it.
pub fn clear_circuit_step_agent_node_by_agent_id(run_id: i64, agent_node_id: i64) -> SqlResult<()> {
    let db = crate::db::write_conn();
    db.execute(
        "UPDATE autopilot_circuit_run_steps SET agent_node_id = NULL \
         WHERE run_id = ?1 AND agent_node_id = ?2",
        params![run_id, agent_node_id],
    )?;
    Ok(())
}
// Concurrency counters — the inputs to the stepper's capacity snapshot.

/// One unit = one admitted run regardless of how many agent nodes the
/// blueprint fans out to. This is the seam that fixes the two-overlap
/// PR-review deadlock (issue #1355 / runs 3+4 of circuit 5) where the
/// agent-node count saturated on the implementation agent and parked
/// the reviewer step in `pending_slot` indefinitely.
///
///   * `running` holds capacity (an admitted run's steps may fan out to
///     many agents; the run keeps its one slot regardless of fan-out).
///   * `pending` does NOT count (not yet admitted; the gate is the
///     admission decision).
///   * Terminal runs (`completed`/`failed`) do NOT count: a terminal
///     `commit_circuit_advance` transitions the row out of this set in a
///     single `UPDATE`, and a repeated terminal signal is a no-op (so we
///     never double-decrement capacity).
pub fn count_active_circuit_runs(mesh_id: i64) -> SqlResult<i64> {
    let db = crate::db::read_conn()?;
    count_active_circuit_runs_inner(&db, mesh_id)
}

/// Per-test isolated variant of [`count_active_circuit_runs`] (issue #1691).
pub(crate) fn count_active_circuit_runs_inner(db: &Connection, mesh_id: i64) -> SqlResult<i64> {
    db.query_row(
        &format!(
            "SELECT COUNT(*) FROM autopilot_circuit_runs \
             WHERE mesh_id = ?1 AND state IN ({})",
            RunState::SQL_IN_ADMITTED
        ),
        params![mesh_id],
        |row| row.get(0),
    )
}

#[cfg(test)]
// allow-test-in-production: this suite predates the sibling-test-file rule; only its Freebuff fixtures change because Freebuff became an eligible reviewer, so moving the suite is out of scope.
mod reviewer_tests {
    use super::*;
    use crate::agent::capabilities::capabilities_for;
    use crate::circuit::compatibility::harness_has_turn_signal;
    use crate::models::Provider;

    #[test]
    fn circuit_review_inherits_source_snapshot_without_a_saved_configuration() {
        use crate::circuit::context::CircuitContext;
        use crate::preferences::launch_configurations::{capture, snapshot};
        for harness in ["codex", "retained-codex"] {
            let mut db = Connection::open_in_memory().unwrap();
            crate::db::init_schema(&db).unwrap();
            let mesh = crate::db::create_mesh_inner(&db, "source snapshot", "/tmp/source-snapshot")
                .unwrap();
            let source = crate::db::create_agent_node_inner(
                &db,
                crate::db::NewAgentNode {
                    mesh_id: mesh.id,
                    name: "Source",
                    path: &mesh.path,
                    branch: "main",
                    env: crate::models::EnvType::Windows,
                    provider: harness,
                    worktree_name: None,
                    source_issue: None,
                    source_pr: None,
                    source_pr_pinned_sha: None,
                    use_worktree: false,
                    head_repo_owner: None,
                    head_repo_clone_url: None,
                    worktree_path: None,
                    spawn_configuration: None,
                },
            )
            .unwrap();
            crate::db::update_agent_node_status_inner(
                &db,
                source.id,
                crate::models::SessionStatus::Ready,
            )
            .unwrap();
            let mut prefs = crate::preferences::AppPreferences::default();
            prefs
                .harness_profiles
                .push(crate::preferences::HarnessProfile {
                    id: harness.into(),
                    name: "Retained Codex".into(),
                    harness: "codex".into(),
                    runtime: None,
                    wsl_distro: None,
                    executable: None,
                });
            let launch = snapshot(
                capture(
                    &prefs,
                    harness,
                    &crate::preferences::launch_configurations::LaunchOverrides {
                        model: Some("gpt-6-luna".into()),
                        effort: Some("low".into()),
                        extra_args: None,
                        agent: None,
                    },
                )
                .unwrap(),
            );
            assert_eq!(launch.id, format!("launch/{harness}"));
            prefs.harness_profiles.clear();
            assert!(prefs.spawn_configurations.is_empty());
            db.execute(
                "UPDATE agent_nodes SET spawn_configuration=?1 WHERE id=?2",
                params![serde_json::to_string(&launch).unwrap(), source.id],
            )
            .unwrap();
            let run = create_node_circuit_run_with_recovery_locked(
                &mut db,
                source.id,
                None,
                2,
                (None, Some(&prefs), None),
                None,
            )
            .unwrap();
            let stored = get_circuit_run_inner(&db, run).unwrap().unwrap();
            let context = CircuitContext::from_json(&stored.context_json).unwrap();
            let configuration: crate::preferences::spawn_configurations::SpawnConfiguration =
                serde_json::from_str(context.get("review.launch.reviewer").unwrap()).unwrap();
            assert_eq!(configuration.model.as_deref(), Some("gpt-6-luna"));
            assert_eq!(configuration.spawn_option_id, harness);
            assert_eq!(
                configuration.resolved.unwrap().harness.name,
                "Retained Codex"
            );
        }
    }

    #[test]
    fn circuit_issue_review_ignores_retired_provider_when_pinning_parent_selection() {
        use crate::circuit::{
            context::CircuitContext,
            model::{CircuitGraph, CircuitNodeKind},
        };
        for explicit in [None, Some("kimi")] {
            let mut db = Connection::open_in_memory().unwrap();
            crate::db::init_schema(&db).unwrap();
            let mesh =
                crate::db::create_mesh_inner(&db, "parent precedence", "/tmp/parent-precedence")
                    .unwrap();
            db.execute("UPDATE meshes SET default_provider='claude', autopilot_provider='codex' WHERE id=?1", [mesh.id]).unwrap();
            let mut graph = CircuitGraph::issue_driven_autopilot_review("autopilot");
            if let CircuitNodeKind::SpawnAgentNode { provider, .. } = &mut graph
                .nodes
                .iter_mut()
                .find(|n| n.id == "implementer")
                .unwrap()
                .kind
            {
                *provider = explicit.map(str::to_string);
            }
            let circuit = create_autopilot_circuit_inner(
                &db,
                mesh.id,
                "Review",
                "",
                &graph.to_json().unwrap(),
            )
            .unwrap();
            let run = create_circuit_run_prepared_locked(
                &mut db,
                circuit.id,
                mesh.id,
                "issue:17",
                "{}",
                &Default::default(),
            )
            .unwrap();
            let stored = get_circuit_run_inner(&db, run).unwrap().unwrap();
            let context = CircuitContext::from_json(&stored.context_json).unwrap();
            let configuration: crate::preferences::spawn_configurations::SpawnConfiguration =
                serde_json::from_str(context.get("review.launch.reviewer").unwrap()).unwrap();
            assert_eq!(configuration.spawn_option_id, explicit.unwrap_or("claude"));
        }
    }

    #[test]
    fn circuit_trigger_snapshot_is_atomic_and_duplicate_trigger_keeps_original_settings() {
        use crate::circuit::{context::CircuitContext, model::CircuitGraph};
        use crate::preferences::spawn_configurations::SpawnConfiguration;
        let mut db = Connection::open_in_memory().unwrap();
        crate::db::init_schema(&db).unwrap();
        let mesh =
            crate::db::create_mesh_inner(&db, "trigger snapshot", "/tmp/trigger-snapshot").unwrap();
        let graph = CircuitGraph::issue_driven_autopilot_review("autopilot");
        let circuit =
            create_autopilot_circuit_inner(&db, mesh.id, "Review", "", &graph.to_json().unwrap())
                .unwrap();
        let mut prefs = crate::preferences::AppPreferences {
            reviewer_provider: Some("codex".into()),
            ..Default::default()
        };
        prefs.harness_defaults.insert(
            "codex".into(),
            crate::preferences::HarnessConfigValue {
                model: Some("gpt-6-luna".into()),
                effort: Some("low".into()),
                permission_mode: None,
                agent: None,
                display_mode: None,
            },
        );
        let run = create_circuit_run_prepared_locked(
            &mut db, circuit.id, mesh.id, "issue:17", "{}", &prefs,
        )
        .unwrap();
        prefs.reviewer_provider = Some("launch/deleted".into());
        assert_eq!(
            create_circuit_run_prepared_locked(
                &mut db, circuit.id, mesh.id, "issue:17", "{}", &prefs
            )
            .unwrap(),
            run
        );
        assert!(create_circuit_run_prepared_locked(
            &mut db, circuit.id, mesh.id, "issue:18", "{}", &prefs
        )
        .is_err());
        let rows: i64 = db
            .query_row("SELECT COUNT(*) FROM autopilot_circuit_runs", [], |r| {
                r.get(0)
            })
            .unwrap();
        assert_eq!(
            rows, 1,
            "invalid configuration must not leave a runnable partial run"
        );
        let stored = get_circuit_run_inner(&db, run).unwrap().unwrap();
        let context = CircuitContext::from_json(&stored.context_json).unwrap();
        let configuration: SpawnConfiguration =
            serde_json::from_str(context.get("review.launch.reviewer").unwrap()).unwrap();
        assert_eq!(configuration.model.as_deref(), Some("gpt-6-luna"));
        assert_eq!(configuration.resolved.unwrap().harness.harness, "codex");
    }

    #[test]
    fn circuit_review_pins_effective_configuration_and_continuation_keeps_it() {
        use crate::circuit::context::CircuitContext;
        use crate::preferences::spawn_configurations::SpawnConfiguration;
        let mut db = Connection::open_in_memory().unwrap();
        crate::db::init_schema(&db).unwrap();
        let mesh =
            crate::db::create_mesh_inner(&db, "frozen review", "/tmp/frozen-review").unwrap();
        let source = crate::db::create_agent_node_inner(
            &db,
            crate::db::NewAgentNode {
                mesh_id: mesh.id,
                name: "Source",
                path: &mesh.path,
                branch: "main",
                env: crate::models::EnvType::Windows,
                provider: "codex",
                worktree_name: None,
                source_issue: None,
                source_pr: None,
                source_pr_pinned_sha: None,
                use_worktree: false,
                head_repo_owner: None,
                head_repo_clone_url: None,
                worktree_path: None,
                spawn_configuration: None,
            },
        )
        .unwrap();
        crate::db::update_agent_node_status_inner(
            &db,
            source.id,
            crate::models::SessionStatus::Ready,
        )
        .unwrap();
        let mut preferences = crate::preferences::AppPreferences {
            reviewer_provider: Some("codex".into()),
            ..Default::default()
        };
        preferences.harness_defaults.insert(
            "codex".into(),
            crate::preferences::HarnessConfigValue {
                model: Some("gpt-6-luna".into()),
                effort: Some("low".into()),
                permission_mode: None,
                agent: None,
                display_mode: None,
            },
        );
        let first = create_node_circuit_run_with_recovery_locked(
            &mut db,
            source.id,
            None,
            2,
            (None, Some(&preferences), None),
            None,
        )
        .unwrap();
        let read_snapshot = |db: &Connection, id| {
            let run = get_circuit_run_inner(db, id).unwrap().unwrap();
            let context = CircuitContext::from_json(&run.context_json).unwrap();
            serde_json::from_str::<SpawnConfiguration>(
                context
                    .get("review.launch.reviewer")
                    .expect("snapshot at run creation"),
            )
            .unwrap()
        };
        let frozen = read_snapshot(&db, first);
        assert_eq!(frozen.model.as_deref(), Some("gpt-6-luna"));
        assert_eq!(frozen.effort.as_deref(), Some("low"));
        assert_eq!(frozen.resolved.as_ref().unwrap().harness.harness, "codex");
        preferences.harness_defaults.get_mut("codex").unwrap().model =
            Some("changed-default".into());
        commit_circuit_advance_locked(
            &mut db,
            first,
            Some("failed"),
            None,
            &[crate::db::CircuitStepOp {
                node_id: "verdict".into(),
                status: "failed".into(),
                outcome: None,
                error: None,
                agent_node_id: None,
                attempt: 1,
                fresh_attempt: false,
            }],
        )
        .unwrap();
        let recovery = super::super::recovery::review_recovery_inner(&db, first, 2).unwrap();
        let successor = create_node_circuit_run_recovery_locked(&mut db, recovery, 2).unwrap();
        // Recovery history (issue #1909): the successor's own history records
        // the continuation as an operator action naming the run it follows.
        let (detail, recorded_source, disposition): (String, Option<String>, Option<String>) = db.query_row(
            "SELECT detail, source, disposition FROM circuit_run_history WHERE run_id=?1 AND kind='review_continuation'",
            params![successor], |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
        ).unwrap();
        assert_eq!(
            (recorded_source.as_deref(), disposition.as_deref()),
            (Some("operator"), Some("applied"))
        );
        assert_eq!(
            serde_json::from_str::<serde_json::Value>(&detail).unwrap()["from_run_id"].as_i64(),
            Some(first)
        );
        let predecessor_rows: i64 = db.query_row(
            "SELECT COUNT(*) FROM circuit_run_history WHERE run_id=?1 AND kind IN ('recovery','review_continuation')",
            params![first], |row| row.get(0),
        ).unwrap();
        assert_eq!(
            predecessor_rows, 0,
            "the failed ancestor's ledger stays immutable"
        );
        let successor_context = CircuitContext::from_json(
            &get_circuit_run_inner(&db, successor)
                .unwrap()
                .unwrap()
                .context_json,
        )
        .unwrap();
        assert_eq!(
            successor_context.get("recovery.from_run_id"),
            Some(first.to_string().as_str())
        );
        assert_eq!(
            serde_json::to_value(read_snapshot(&db, successor)).unwrap(),
            serde_json::to_value(&frozen).unwrap()
        );
        assert_eq!(
            serde_json::to_value(read_snapshot(&db, first)).unwrap(),
            serde_json::to_value(&frozen).unwrap()
        );
        cancel_circuit_run_locked(&mut db, successor).unwrap();
        let fresh = create_node_circuit_run_with_recovery_locked(
            &mut db,
            source.id,
            None,
            2,
            (None, Some(&preferences), None),
            None,
        )
        .unwrap();
        assert_eq!(
            read_snapshot(&db, fresh).model.as_deref(),
            Some("changed-default")
        );
    }

    /// Issue #1909 acceptance: the continuation history survives a restart, and
    /// the reopened successor's recorded lineage still agrees with its context.
    #[test]
    fn circuit_recovery_history_survives_reopen_and_matches_successor_context() {
        use crate::circuit::context::CircuitContext;
        let file = tempfile::NamedTempFile::new().unwrap();
        let mut db = Connection::open(file.path()).unwrap();
        crate::db::init_schema(&db).unwrap();
        let mesh =
            crate::db::create_mesh_inner(&db, "recovery reopen", "/tmp/recovery-reopen").unwrap();
        let source = crate::db::create_agent_node_inner(
            &db,
            crate::db::NewAgentNode {
                mesh_id: mesh.id,
                name: "Source",
                path: &mesh.path,
                branch: "main",
                env: crate::models::EnvType::Windows,
                provider: "codex",
                worktree_name: None,
                source_issue: None,
                source_pr: None,
                source_pr_pinned_sha: None,
                use_worktree: false,
                head_repo_owner: None,
                head_repo_clone_url: None,
                worktree_path: None,
                spawn_configuration: None,
            },
        )
        .unwrap();
        crate::db::update_agent_node_status_inner(
            &db,
            source.id,
            crate::models::SessionStatus::Ready,
        )
        .unwrap();
        let mut preferences = crate::preferences::AppPreferences {
            reviewer_provider: Some("codex".into()),
            ..Default::default()
        };
        preferences.harness_defaults.insert(
            "codex".into(),
            crate::preferences::HarnessConfigValue {
                model: Some("gpt-6-luna".into()),
                effort: Some("low".into()),
                permission_mode: None,
                agent: None,
                display_mode: None,
            },
        );
        let first = create_node_circuit_run_with_recovery_locked(
            &mut db,
            source.id,
            None,
            2,
            (None, Some(&preferences), None),
            None,
        )
        .unwrap();
        commit_circuit_advance_locked(
            &mut db,
            first,
            Some("failed"),
            None,
            &[crate::db::CircuitStepOp {
                node_id: "verdict".into(),
                status: "failed".into(),
                outcome: None,
                error: None,
                agent_node_id: None,
                attempt: 1,
                fresh_attempt: false,
            }],
        )
        .unwrap();
        let recovery = super::super::recovery::review_recovery_inner(&db, first, 2).unwrap();
        db.execute_batch(
            "CREATE TRIGGER reject_recovery_history BEFORE INSERT ON circuit_run_history
            WHEN NEW.kind='review_continuation'
            BEGIN SELECT RAISE(ABORT,'injected continuation history failure'); END;",
        )
        .unwrap();
        assert!(create_node_circuit_run_recovery_locked(&mut db, recovery, 2).is_err());
        assert_eq!(
            db.query_row("SELECT COUNT(*) FROM autopilot_circuit_runs", [], |row| row
                .get::<_, i64>(0))
                .unwrap(),
            1,
            "failed recovery must not leave a successor without its history"
        );
        db.execute_batch("DROP TRIGGER reject_recovery_history")
            .unwrap();
        let recovery = super::super::recovery::review_recovery_inner(&db, first, 2).unwrap();
        let successor = create_node_circuit_run_recovery_locked(&mut db, recovery, 2).unwrap();
        drop(db);

        // Restart: reopen the same file and read the continuation back.
        let mut db = Connection::open(file.path()).unwrap();
        let (detail, recorded_source, disposition): (String, Option<String>, Option<String>) = db.query_row(
            "SELECT detail, source, disposition FROM circuit_run_history WHERE run_id=?1 AND kind='review_continuation'",
            params![successor], |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
        ).unwrap();
        assert_eq!(
            (recorded_source.as_deref(), disposition.as_deref()),
            (Some("operator"), Some("applied"))
        );
        assert_eq!(
            serde_json::from_str::<serde_json::Value>(&detail).unwrap()["from_run_id"].as_i64(),
            Some(first)
        );
        let successor_context = CircuitContext::from_json(
            &get_circuit_run_inner(&db, successor)
                .unwrap()
                .unwrap()
                .context_json,
        )
        .unwrap();
        assert_eq!(
            successor_context.get("recovery.from_run_id"),
            Some(first.to_string().as_str()),
            "reopened successor still points back at its predecessor"
        );
        let retry = super::super::recovery::review_recovery_inner(&db, first, 2).unwrap();
        assert_eq!(
            create_node_circuit_run_recovery_locked(&mut db, retry, 2).unwrap(),
            successor,
            "restarting and repeating Continue review returns the existing successor"
        );
        let graph = super::super::evidence::run_graph(&db, successor).unwrap();
        assert!(
            graph.node("implementer").is_none(),
            "review continuation never replays implementation"
        );
        assert!(
            !graph.nodes.iter().any(|node| matches!(
                node.kind,
                crate::circuit::model::CircuitNodeKind::GithubAction {
                    action: crate::circuit::model::GithubActionKind::OpenPr,
                    ..
                }
            )),
            "review continuation never replays PR publication"
        );
        assert_eq!(
            db.query_row(
                "SELECT COUNT(*) FROM circuit_effects WHERE run_id=?1",
                [successor],
                |row| row.get::<_, i64>(0)
            )
            .unwrap(),
            0,
            "an unopened successor has not dispatched any external effect"
        );
    }

    /// Issue #1816: every harness with neither an attention hook nor a
    /// passive turn watcher is rejected as a reviewer provider, with a
    /// reason naming the harness; every eligible harness is accepted.
    /// The expectation is derived from the live capability descriptors
    /// through the *shared* predicate (not a re-spelled copy) so the test
    /// agrees with the frontend's `blocksReviewCircuit` predicate by
    /// construction — a harness that gains a turn signal flips both sides
    /// together. The hardcoded pins below (not this loop) are what would
    /// catch wrong capability data.
    #[test]
    fn reviewer_gate_matches_attention_compatibility_for_every_harness() {
        for provider in Provider::all() {
            let caps = capabilities_for(provider.adapter());
            let blocked = caps.is_plain_terminal || !harness_has_turn_signal(&caps);
            let id = provider.to_string();
            match normalize_reviewer_provider(Some(id.clone())) {
                Ok(_) => assert!(
                    !blocked,
                    "{id:?} was accepted but has no turn-completion signal"
                ),
                Err(err) => {
                    let err = err.to_string();
                    assert!(blocked, "{id:?} was rejected but can yield a turn: {err:?}");
                    if caps.is_plain_terminal {
                        assert!(
                            err.contains("Terminal"),
                            "{id:?} must keep the distinct Terminal message, got {err:?}"
                        );
                    } else {
                        assert!(
                            err.contains("turn-completion"),
                            "{id:?} must name the missing capability, got {err:?}"
                        );
                    }
                }
            }
        }
    }

    /// Terminal keeps its existing distinct error message (bare, padded,
    /// composite, and case variants all route through the harness half).
    #[test]
    fn reviewer_terminal_keeps_distinct_message() {
        for picked in [
            "terminal",
            "  terminal  ",
            "terminal:minimax",
            "Terminal",
            "TERMINAL:foo",
        ] {
            let err = normalize_reviewer_provider(Some(picked.into()))
                .unwrap_err()
                .to_string();
            assert_eq!(
                err, "Terminal cannot be used as the reviewer provider.",
                "{picked:?} must keep the Terminal message"
            );
        }
    }

    #[test]
    fn reviewer_accepts_result_file_harnesses_and_refuses_freebuff() {
        for picked in ["dsh", "DSH", "perch"] {
            assert_eq!(
                normalize_reviewer_provider(Some(picked.into()))
                    .unwrap()
                    .as_deref(),
                Some(picked),
                "{picked:?} must pass through"
            );
        }
        for picked in ["freebuff", "FREEBUFF", "freebuff:minimax"] {
            assert!(
                normalize_reviewer_provider(Some(picked.into())).is_err(),
                "{picked:?} must be refused"
            );
        }
    }

    /// Eligible harnesses pass through untouched (value preserved), the
    /// `claude` profile alias and the legacy frontend aliases resolve to
    /// eligible adapters, unknown harness profile ids stay permissive
    /// (the spawn seam resolves them; mirrors the frontend gate), and
    /// blanks collapse to `None` (inherit) exactly as before.
    #[test]
    fn reviewer_accepts_eligible_unknown_and_blank() {
        for picked in [
            "claude",
            "anthropic",
            "claude_code",
            "codex",
            "agy",
            "antigravity",
            "opencode",
            "commandcode",
            "cmd",
            "muse",
            "codex:minimax",
            // Issue #1775: Cline now provisions an attention hook.
            "cline",
            "cline:minimax",
        ] {
            let got = normalize_reviewer_provider(Some(picked.into())).unwrap();
            assert_eq!(got.as_deref(), Some(picked), "{picked:?} must pass through");
        }
        // Unknown / user-defined harness profile ids stay permissive.
        for picked in ["my-custom-harness", "made-up:provider"] {
            assert!(
                normalize_reviewer_provider(Some(picked.into())).is_ok(),
                "{picked:?} (unknown) must stay permissive"
            );
        }
        assert_eq!(normalize_reviewer_provider(None).unwrap(), None);
        assert_eq!(
            normalize_reviewer_provider(Some("   ".into())).unwrap(),
            None
        );
    }

    /// Issue #1816 review (inherit path): on a blank override the run
    /// inherits the stored app-wide value, so an ineligible *stored*
    /// value must refuse with Settings guidance instead of minting an
    /// unwinnable run. A non-blank override wins and the stored value is
    /// not consulted; an eligible stored value (or none) inherits
    /// silently. Pure: the stored value is threaded in, no global prefs.
    #[test]
    fn preset_reviewer_gates_override_then_stored_app_wide_value() {
        // Override wins; stored value never consulted.
        assert_eq!(
            resolve_preset_reviewer(
                Some("codex".into()),
                Some("terminal".into()),
                &Default::default()
            )
            .unwrap()
            .as_deref(),
            Some("codex")
        );
        // Ineligible override refused with the harness-named reason.
        let err = resolve_preset_reviewer(Some("terminal".into()), None, &Default::default())
            .unwrap_err()
            .to_string();
        assert!(err.contains("Terminal"), "got {err:?}");
        assert!(
            !err.contains("Settings"),
            "override refusal must not blame Settings, got {err:?}"
        );
        // Blank override + ineligible stored value: refuse with guidance.
        for blank in [None, Some("   ".to_string())] {
            let err = resolve_preset_reviewer(blank, Some("terminal".into()), &Default::default())
                .unwrap_err()
                .to_string();
            assert!(err.contains("Terminal"), "got {err:?}");
            assert!(
                err.contains("Settings"),
                "stale-value refusal must name Settings, got {err:?}"
            );
        }
        // Blank override + eligible stored value: inherit (None).
        assert_eq!(
            resolve_preset_reviewer(Some("  ".into()), Some("codex".into()), &Default::default())
                .unwrap(),
            None
        );
        // Blank override + no stored value: inherit (None).
        assert_eq!(
            resolve_preset_reviewer(None, None, &Default::default()).unwrap(),
            None
        );
    }
}
