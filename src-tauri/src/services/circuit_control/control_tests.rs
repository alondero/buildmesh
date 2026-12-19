//! The control module's own interface suite (issue #2673).
//!
//! The operations are driven here against an isolated database, with the same
//! records the desktop run card and the phone see. The point of the suite is
//! the *interface*: the operation is what persists the change, decides what
//! the worker is told, and refuses what must be refused — whichever transport
//! asked for it.

use crate::db::circuit::evidence::{CheckpointAction, CheckpointRequest};
use crate::db::circuit::step_recovery::{RecoveryAction, RecoveryRequest};
use crate::db::circuit::CircuitStepOp;
use crate::models::{EnvType, SessionStatus};

use super::{
    approve_step, cancel_run, pause_run, queue_prompt, record_outcome, recover_run, resume_run,
    start_review, start_run_now,
};

/// A step write, in the shape the worker's commit takes.
fn step(node_id: &str, status: &str, attempt: i32, error: Option<&str>) -> CircuitStepOp {
    CircuitStepOp {
        node_id: node_id.into(),
        status: status.into(),
        outcome: None,
        error: error.map(|text| Some(text.to_string())),
        agent_node_id: None,
        attempt,
        fresh_attempt: false,
    }
}

/// An implementation node with a node-started review run.
///
/// The run id is reserved before the run exists. Cancelling a run writes to the
/// worker's process-wide cancellation registry, which is keyed by run id, so a
/// run id another database could also hand out would let this file's
/// cancellation invalidate another test's effect batch (issue #2663).
fn review_run() -> (i64, i64) {
    crate::db::test_support::seed_unique_circuit_run_ids();
    let mesh = crate::db::create_mesh(
        "circuit-control",
        &format!("/tmp/circuit-control-{}", std::process::id()),
    )
    .unwrap();
    let node = crate::db::create_agent_node(crate::db::NewAgentNode {
        mesh_id: mesh.id,
        name: "Implementation",
        path: &mesh.path,
        branch: "work",
        env: EnvType::Windows,
        provider: "claude",
        worktree_name: None,
        source_issue: None,
        source_pr: None,
        source_pr_pinned_sha: None,
        use_worktree: false,
        head_repo_owner: None,
        head_repo_clone_url: None,
        worktree_path: None,
        spawn_configuration: None,
    })
    .unwrap();
    crate::db::update_agent_node_status(node.id, SessionStatus::Ready).unwrap();
    let run = crate::db::create_node_circuit_run(node.id, None, 3, None).unwrap();
    let floor = crate::db::test_support::reserved_run_id_floor();
    assert!(
        run >= floor,
        "this file cancels the run id in a process-wide registry, so it must be one no other \
         database holds: {run} < {floor}"
    );
    (node.id, run)
}

fn advance(run: i64, state: &str, steps: &[CircuitStepOp]) {
    crate::db::commit_circuit_advance(run, Some(state), None, steps).unwrap();
}

fn revision(run: i64) -> i64 {
    crate::db::circuit::evidence::attention(run)
        .unwrap()
        .revision
}

fn step_status(run: i64, node_id: &str) -> String {
    crate::db::list_circuit_run_steps(run)
        .unwrap()
        .into_iter()
        .find(|step| step.node_id == node_id)
        .unwrap()
        .status
}

#[test]
fn pausing_releases_the_mesh_slot_and_resuming_requeues_progress() {
    let _db = crate::db::test_support::isolated();
    let (_, run) = review_run();
    advance(run, "running", &[step("trigger", "completed", 1, None)]);
    let mesh_id = crate::db::get_circuit_run(run).unwrap().unwrap().mesh_id;
    assert_eq!(crate::db::count_active_circuit_runs(mesh_id).unwrap(), 1);

    pause_run(None, run).unwrap();
    assert_eq!(
        crate::db::get_circuit_run(run).unwrap().unwrap().state,
        "paused"
    );
    assert_eq!(
        crate::db::count_active_circuit_runs(mesh_id).unwrap(),
        0,
        "pause yields the mesh run slot"
    );

    resume_run(None, run).unwrap();
    assert_eq!(
        crate::db::get_circuit_run(run).unwrap().unwrap().state,
        "pending"
    );
    assert!(crate::db::list_queued_circuit_runs(mesh_id)
        .unwrap()
        .iter()
        .any(|(queued, _)| queued.id == run));
    let context = serde_json::from_str::<std::collections::BTreeMap<String, String>>(
        &crate::db::get_circuit_run(run)
            .unwrap()
            .unwrap()
            .context_json,
    )
    .unwrap();
    assert_eq!(
        context.get("operator.resumed").map(String::as_str),
        Some("1")
    );
    assert_eq!(step_status(run, "trigger"), "completed");
}

#[test]
fn starting_a_queued_run_now_marks_it_and_refuses_running_runs() {
    let _db = crate::db::test_support::isolated();
    let (_, run) = review_run();

    start_run_now(None, run).unwrap();
    let context = serde_json::from_str::<std::collections::BTreeMap<String, String>>(
        &crate::db::get_circuit_run(run)
            .unwrap()
            .unwrap()
            .context_json,
    )
    .unwrap();
    assert_eq!(
        context.get("operator.admit_now").map(String::as_str),
        Some("1")
    );

    advance(run, "running", &[]);
    let refused = start_run_now(None, run).unwrap_err().to_string();
    assert!(refused.contains("only queued runs"), "{refused}");
}

#[test]
fn recording_an_outcome_persists_it_and_leaves_the_step_to_the_worker() {
    let _db = crate::db::test_support::isolated();
    let (_, run) = review_run();
    advance(run, "running", &[step("verdict", "unverified", 1, None)]);

    let request = CheckpointRequest {
        run_id: run,
        node_id: "verdict".into(),
        attempt: 1,
        expected_revision: revision(run),
        action: CheckpointAction::Recheck,
        reason: "Checked again.".into(),
    };
    record_outcome(None, &request).expect("the outcome is accepted");

    assert_eq!(step_status(run, "verdict"), "running");
}

#[test]
fn a_stale_revision_is_refused_and_writes_nothing() {
    let _db = crate::db::test_support::isolated();
    let (_, run) = review_run();
    advance(run, "running", &[step("verdict", "unverified", 1, None)]);

    let request = CheckpointRequest {
        run_id: run,
        node_id: "verdict".into(),
        attempt: 1,
        expected_revision: -5,
        action: CheckpointAction::Recheck,
        reason: "Checked again.".into(),
    };
    let error = record_outcome(None, &request).expect_err("a stale revision is refused");

    assert!(
        error.to_string().contains("changed"),
        "{}",
        error.to_string()
    );
    assert_eq!(
        step_status(run, "verdict"),
        "unverified",
        "a refused outcome must leave the step where it was"
    );
}

#[test]
fn recovering_a_failed_run_reopens_it() {
    let _db = crate::db::test_support::isolated();
    let (_, run) = review_run();
    advance(
        run,
        "failed",
        &[step("publish", "failed", 1, Some("prompt delivery failed"))],
    );

    let request = RecoveryRequest {
        run_id: run,
        node_id: "publish".into(),
        attempt: 1,
        expected_revision: revision(run),
        action: RecoveryAction::Retry,
        reason: "Tried again.".into(),
    };
    recover_run(None, &request).expect("the recovery is accepted");

    assert_eq!(
        crate::db::get_circuit_run(run).unwrap().unwrap().state,
        "pending"
    );
}

#[test]
fn approving_a_parked_gate_queues_the_approval_for_the_worker() {
    let _db = crate::db::test_support::isolated();
    // The worker's approval queue is process-wide and keyed by run id. `review_run`
    // reserves this database's run ids in the band above every other database's,
    // so the approval queued here is keyed by an id no other database hands out
    // and this test cannot drain another test's approval (issue #2663).
    let (_, run) = review_run();
    advance(
        run,
        "running",
        &[step("confirm_source", "blocked", 1, None)],
    );

    approve_step(run, "confirm_source".into()).expect("the gate is parked");

    assert_eq!(
        crate::services::circuit_worker::drain_approvals_for(run),
        vec!["confirm_source".to_string()]
    );
}

#[test]
fn approving_a_step_that_is_not_waiting_is_refused() {
    let _db = crate::db::test_support::isolated();
    let (_, run) = review_run();
    advance(
        run,
        "running",
        &[step("confirm_source", "running", 1, None)],
    );

    let error = approve_step(run, "confirm_source".into())
        .expect_err("a running step is not waiting for approval");

    assert!(
        error.to_string().contains("not waiting for approval"),
        "{}",
        error.to_string()
    );
}

#[test]
fn cancelling_a_run_terminalises_it() {
    let _db = crate::db::test_support::isolated();
    let (_, run) = review_run();
    advance(run, "running", &[step("verdict", "running", 1, None)]);

    cancel_run(None, run).expect("the run is cancelled");

    assert_eq!(
        crate::db::get_circuit_run(run).unwrap().unwrap().state,
        "cancelled"
    );
}

#[test]
fn starting_a_review_refuses_an_agent_that_is_not_alive() {
    let _db = crate::db::test_support::isolated();
    let (node, _) = review_run();

    let error = start_review(None, None, node, None, 3, None, None)
        .expect_err("a stopped agent cannot start a review");

    assert!(error.contains("Resume the agent"), "{error}");
}

fn create_mesh(label: &str) -> crate::models::Mesh {
    crate::db::create_mesh(label, &format!("/tmp/{}-{}", label, std::process::id())).unwrap()
}

fn enabled_review_circuit(mesh_id: i64, name: &str) -> crate::models::AutopilotCircuit {
    let graph =
        crate::circuit::model::CircuitGraph::issue_driven_autopilot_review("ready-for-agent");
    let circuit =
        crate::db::create_autopilot_circuit(mesh_id, name, "", &graph.to_json().unwrap()).unwrap();
    crate::db::set_autopilot_circuit_enabled(circuit.id, true).unwrap();
    crate::db::get_autopilot_circuit(circuit.id)
        .unwrap()
        .unwrap()
}

#[test]
fn queueing_a_prompt_uses_the_sole_enabled_review_circuit_and_joins_the_mesh_queue() {
    let _db = crate::db::test_support::isolated();
    let mesh = create_mesh("prompt-queue");
    let review = enabled_review_circuit(mesh.id, "Autopilot review");
    let preferences = crate::preferences::AppPreferences::default();

    let graph = crate::circuit::model::CircuitGraph::walking_skeleton("summarise");
    let other = crate::db::create_autopilot_circuit(
        mesh.id,
        "Walking skeleton",
        "",
        &graph.to_json().unwrap(),
    )
    .unwrap();
    crate::services::circuit_trigger::trigger_circuit_now(other.id, &preferences).unwrap();

    let prompt = "Add a small undo button to the Queue tab.";
    let run = queue_prompt(None, mesh.id, prompt, None, &preferences)
        .expect("the sole enabled review circuit is selected automatically");

    assert_eq!(run.circuit_id, review.id);
    assert_eq!(run.mesh_id, mesh.id);
    assert_eq!(run.state, "pending");
    assert!(
        run.trigger_identity.starts_with("prompt:"),
        "queued prompts need their own dedupe identity: {}",
        run.trigger_identity
    );

    let queue = crate::db::list_queued_circuit_runs(mesh.id).unwrap();
    assert_eq!(queue.len(), 2);
    assert_eq!(
        queue[1].0.id, run.id,
        "the prompt queues behind existing work"
    );

    let context = crate::circuit::context::CircuitContext::from_json(&run.context_json).unwrap();
    assert_eq!(context.get("prompt.text"), Some(prompt));
    assert_eq!(context.get("issue.prefill"), Some(prompt));
    assert_eq!(context.get("issue.body"), Some(prompt));
    assert_eq!(context.get("issue.number"), None);
    assert_eq!(
        context.get("autopilot.collaborator_gate"),
        Some("auto"),
        "a user-authored prompt is already trusted and must not park on the GitHub gate"
    );
    let finish = context.get("autopilot.finish_prompt").unwrap_or("");
    assert!(
        !finish.is_empty(),
        "the run carries the full review wrap-up"
    );
    assert!(
        !finish.contains("Closes #"),
        "a prompt has no GitHub issue to close: {finish}"
    );

    let overview = crate::db::circuit::overview::overview(run.id).unwrap();
    assert!(
        overview.graph.is_issue_driven_autopilot_review(),
        "the run pins the full implement/review circuit graph"
    );
}

#[test]
fn queueing_a_blank_prompt_is_refused() {
    let _db = crate::db::test_support::isolated();
    let mesh = create_mesh("prompt-blank");
    enabled_review_circuit(mesh.id, "Autopilot review");
    let preferences = crate::preferences::AppPreferences::default();

    let error = queue_prompt(None, mesh.id, "  \n\t", None, &preferences)
        .expect_err("blank prompts cannot become circuit work");

    assert!(error.contains("prompt"), "{error}");
    assert!(crate::db::list_queued_circuit_runs(mesh.id)
        .unwrap()
        .is_empty());
}

#[test]
fn queueing_requires_an_enabled_issue_review_circuit() {
    let _db = crate::db::test_support::isolated();
    let mesh = create_mesh("prompt-none");
    let preferences = crate::preferences::AppPreferences::default();

    let error = queue_prompt(None, mesh.id, "Do work", None, &preferences)
        .expect_err("there is no eligible review circuit");

    assert!(error.contains("no enabled"), "{error}");
}

#[test]
fn queueing_with_multiple_review_circuits_requires_an_explicit_choice() {
    let _db = crate::db::test_support::isolated();
    let mesh = create_mesh("prompt-many");
    let first = enabled_review_circuit(mesh.id, "Review one");
    enabled_review_circuit(mesh.id, "Review two");
    let preferences = crate::preferences::AppPreferences::default();

    let error = queue_prompt(None, mesh.id, "Do work", None, &preferences)
        .expect_err("automatic assignment is ambiguous");
    assert!(error.contains("more than one"), "{error}");

    let run = queue_prompt(None, mesh.id, "Do work", Some(first.id), &preferences)
        .expect("an explicit eligible circuit resolves the ambiguity");
    assert_eq!(run.circuit_id, first.id);
}

#[test]
fn queueing_rejects_disabled_non_review_and_foreign_circuits() {
    let _db = crate::db::test_support::isolated();
    let mesh = create_mesh("prompt-target");
    let foreign_mesh = create_mesh("prompt-foreign");
    let disabled = enabled_review_circuit(mesh.id, "Disabled review");
    crate::db::set_autopilot_circuit_enabled(disabled.id, false).unwrap();
    let foreign = enabled_review_circuit(foreign_mesh.id, "Foreign review");
    let graph = crate::circuit::model::CircuitGraph::walking_skeleton("summarise");
    let non_review = crate::db::create_autopilot_circuit(
        mesh.id,
        "Walking skeleton",
        "",
        &graph.to_json().unwrap(),
    )
    .unwrap();
    crate::db::set_autopilot_circuit_enabled(non_review.id, true).unwrap();
    let preferences = crate::preferences::AppPreferences::default();

    for (circuit, expected) in [
        (disabled.id, "disabled"),
        (foreign.id, "does not belong"),
        (non_review.id, "issue review"),
    ] {
        let error = queue_prompt(None, mesh.id, "Do work", Some(circuit), &preferences)
            .expect_err("the explicit circuit must be eligible for prompt automation");
        assert!(
            error.contains(expected),
            "expected {expected:?} in {error:?}"
        );
    }
}

#[test]
fn queueing_a_prompt_validates_and_reloads_on_the_writer_connection() {
    let _db = crate::db::test_support::isolated();
    let mesh = create_mesh("prompt-writer");
    enabled_review_circuit(mesh.id, "Autopilot review");
    let preferences = crate::preferences::AppPreferences::default();
    let before = crate::db::reader_pool_stats().unwrap().checkouts;

    queue_prompt(None, mesh.id, "Do work", None, &preferences)
        .expect("the sole enabled review circuit accepts the prompt");

    let after = crate::db::reader_pool_stats().unwrap().checkouts;
    assert_eq!(
        before, after,
        "circuit validation and the run reload must stay on the writer connection"
    );
}

#[test]
fn queueing_rejects_preset_and_deleted_explicit_circuits_by_name() {
    let _db = crate::db::test_support::isolated();
    let mesh = create_mesh("prompt-explicit-state");
    let preset = enabled_review_circuit(mesh.id, "Preset review");
    crate::db::write_conn()
        .execute(
            "UPDATE autopilot_circuits SET is_preset = 1 WHERE id = ?1",
            [preset.id],
        )
        .unwrap();
    let deleted = enabled_review_circuit(mesh.id, "Deleted review");
    crate::db::delete_autopilot_circuit(deleted.id).unwrap();
    let preferences = crate::preferences::AppPreferences::default();

    let preset_error = queue_prompt(None, mesh.id, "Do work", Some(preset.id), &preferences)
        .expect_err("a preset circuit is not user-authored review automation");
    assert!(
        preset_error.contains("user-authored"),
        "expected the preset refusal in {preset_error:?}"
    );

    let deleted_error = queue_prompt(None, mesh.id, "Do work", Some(deleted.id), &preferences)
        .expect_err("a deleted circuit cannot accept new work");
    assert!(
        deleted_error.contains("no longer exists"),
        "expected the deletion refusal in {deleted_error:?}"
    );
    assert!(crate::db::list_queued_circuit_runs(mesh.id)
        .unwrap()
        .is_empty());
}
