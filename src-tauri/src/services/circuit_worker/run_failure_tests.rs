use super::super::restart::{reconcile_active_run, StartupReconcile};
use super::*;
use crate::circuit::context::CircuitContext;
use crate::circuit::stepper::StepView;
use crate::db::circuit::context_store::{ContextChange, ContextMutation, ContextRevision};
use crate::db::circuit::evidence::{
    claim_effect, commit_transition, observation_revision, EffectIntent, EffectKind, EvidenceWrite,
};
use crate::db::circuit::step_recovery::{recover_failed_run, RecoveryAction, RecoveryRequest};

fn running_run(attempt: i32) -> RunView {
    let mesh = db::create_mesh("run-failure", "/tmp/run-failure").unwrap();
    let graph = CircuitGraph::walking_skeleton("work");
    let circuit =
        db::create_autopilot_circuit(mesh.id, "run-failure", "", &graph.to_json().unwrap())
            .unwrap();
    let run_id = db::create_circuit_run(circuit.id, mesh.id, "manual", "{}").unwrap();
    db::commit_circuit_advance(
        run_id,
        Some("running"),
        None,
        &[CircuitStepOp {
            node_id: "spawn".into(),
            status: "running".into(),
            outcome: None,
            error: None,
            agent_node_id: None,
            attempt,
            fresh_attempt: false,
        }],
    )
    .unwrap();
    RunView {
        run_id,
        graph,
        state: RunState::Running,
        context: CircuitContext::new(),
        steps: vec![StepView {
            node_id: "spawn".into(),
            status: StepStatus::Running,
            outcome: None,
            error: None,
            agent_node_id: None,
            attempt,
        }],
    }
}

fn active(run_id: i64) -> db::ActiveCircuitRun {
    db::list_active_circuit_runs()
        .unwrap()
        .into_iter()
        .find(|active| active.run.id == run_id)
        .expect("the run is active")
}

fn step(run_id: i64, node_id: &str) -> crate::models::AutopilotCircuitRunStep {
    db::list_circuit_run_steps(run_id)
        .unwrap()
        .into_iter()
        .find(|step| step.node_id == node_id)
        .expect("the step is in the ledger")
}

fn state(run_id: i64) -> String {
    db::get_circuit_run(run_id).unwrap().unwrap().state
}

fn dispatch_spawn(run_id: i64, attempt: i32) -> bool {
    let intent = EffectIntent {
        node_id: "spawn".into(),
        attempt,
        kind: EffectKind::Spawn,
    };
    commit_transition(
        run_id,
        Some("running"),
        &ContextChange::from(ContextMutation::new()),
        &[CircuitStepOp {
            node_id: "spawn".into(),
            status: "running".into(),
            outcome: None,
            error: None,
            agent_node_id: None,
            attempt,
            fresh_attempt: false,
        }],
        EvidenceWrite {
            intents: std::slice::from_ref(&intent),
            ..Default::default()
        },
    )
    .unwrap();
    claim_effect(run_id, &intent).unwrap().is_some()
}

fn retry_spawn(run_id: i64) -> i32 {
    let run = db::get_circuit_run(run_id).unwrap().unwrap();
    let revision = observation_revision(
        run_id,
        &run.state,
        &ContextRevision::of_column(&run.context_json),
    )
    .unwrap();
    recover_failed_run(&RecoveryRequest {
        run_id,
        node_id: "spawn".into(),
        attempt: step(run_id, "spawn").attempt,
        expected_revision: revision,
        action: RecoveryAction::Retry,
        reason: String::new(),
    })
    .unwrap();
    step(run_id, "spawn").attempt
}

#[test]
fn a_retry_after_a_second_lost_agent_can_still_dispatch() {
    let _db = db::test_support::isolated();
    let mut view = running_run(1);
    assert!(dispatch_spawn(view.run_id, 1));

    for lost_attempt in 1..=2 {
        view.steps[0].attempt = lost_attempt;
        fail_run_with_lost_agent(&view, "spawn", "the agent was lost offline").unwrap();
        let retried = retry_spawn(view.run_id);
        assert!(
            dispatch_spawn(view.run_id, retried),
            "retry {retried} found its effect already claimed, so no agent would start"
        );
        assert_eq!(retried, lost_attempt + 1);
    }
}

#[test]
fn a_dispatch_error_keeps_the_attempt_that_failed() {
    let _db = db::test_support::isolated();
    let view = running_run(3);

    fail_run_steps(&view, ["spawn", "spawn"], "no worktree").unwrap();

    let failed = step(view.run_id, "spawn");
    assert_eq!(
        (failed.status.as_str(), failed.attempt, failed.error_message),
        ("failed", 3, Some("no worktree".to_string()))
    );
    assert_eq!(state(view.run_id), "failed");
}

#[test]
fn a_busy_database_does_not_make_a_run_corrupt() {
    let _db = db::test_support::isolated();
    let view = running_run(1);
    let active = active(view.run_id);

    let held = db::test_support::saturate_readers();
    let payload = load_run_payload(&active);
    drop(held);

    assert!(matches!(payload, RunPayload::Unavailable(_)));
    assert!(matches!(
        load_run_payload(&active),
        RunPayload::Ready { .. }
    ));
}

fn store_raw_context(run_id: i64, raw: &str) {
    db::write_conn()
        .execute(
            "UPDATE autopilot_circuit_runs SET context_json=?2 WHERE id=?1",
            rusqlite::params![run_id, raw],
        )
        .unwrap();
}

#[test]
fn an_undecodable_context_fails_the_run_with_its_reason() {
    for raw in ["[1]", "{", ""] {
        let _db = db::test_support::isolated();
        let view = running_run(1);
        store_raw_context(view.run_id, raw);

        let RunPayload::Corrupt(payload) = load_run_payload(&active(view.run_id)) else {
            panic!("a context of {raw:?} cannot be driven");
        };
        fail_corrupt_run(view.run_id, &payload).unwrap();

        assert_eq!(state(view.run_id), "failed", "{raw:?}");
        let marker = step(view.run_id, "__context__");
        assert_eq!(marker.status, "failed");
        assert_eq!(
            marker.error_message.as_deref(),
            Some(payload.reason.as_str())
        );
    }
}

#[test]
fn a_run_with_a_truncated_context_can_be_cancelled() {
    let _db = db::test_support::isolated();
    let view = running_run(1);
    store_raw_context(view.run_id, "{");

    db::cancel_circuit_run(view.run_id).unwrap();

    assert_eq!(state(view.run_id), "cancelled");
}

#[test]
fn an_undecodable_graph_fails_the_run_even_while_reads_are_busy() {
    let _db = db::test_support::isolated();
    let view = running_run(1);
    let mut active = active(view.run_id);
    active.circuit_graph_json = "{".into();

    let held = db::test_support::saturate_readers();
    let payload = load_run_payload(&active);
    drop(held);

    let RunPayload::Corrupt(payload) = payload else {
        panic!("an unreadable graph cannot be driven");
    };
    fail_corrupt_run(view.run_id, &payload).unwrap();
    assert_eq!(step(view.run_id, "__graph__").status, "failed");
}

fn attach_agent_without_a_worktree(view: &RunView) {
    let missing = "/tmp/run-failure/vanished-worktree";
    let node = db::create_agent_node(db::NewAgentNode {
        mesh_id: active(view.run_id).run.mesh_id,
        name: "vanished",
        path: missing,
        branch: "main",
        env: crate::models::EnvType::Windows,
        provider: "claude",
        worktree_name: None,
        source_issue: None,
        source_pr: None,
        source_pr_pinned_sha: None,
        use_worktree: true,
        head_repo_owner: None,
        head_repo_clone_url: None,
        worktree_path: None,
        spawn_configuration: None,
    })
    .unwrap();
    db::write_conn()
        .execute(
            "UPDATE autopilot_circuit_run_steps SET agent_node_id=?2 WHERE run_id=?1",
            [view.run_id, node.id],
        )
        .unwrap();
}

#[test]
fn a_startup_check_that_could_not_read_is_retried_before_the_run_is_driven() {
    let _db = db::test_support::isolated();
    let view = running_run(1);
    attach_agent_without_a_worktree(&view);
    let runs = [active(view.run_id)];
    let mut startup = StartupReconcile::default();
    assert!(startup.holds(view.run_id));

    let held = db::test_support::saturate_readers();
    startup.settle(&runs, |active| reconcile_active_run(None, active));
    drop(held);
    assert!(startup.holds(view.run_id));
    assert!(!startup.is_settled());
    assert_eq!(state(view.run_id), "running");

    startup.settle(&runs, |active| reconcile_active_run(None, active));
    assert!(startup.is_settled());
    assert!(!startup.holds(view.run_id));
    assert_eq!(state(view.run_id), "failed");
    assert_eq!(step(view.run_id, "spawn").status, "cancelled");
}

#[test]
fn a_run_that_starts_after_launch_is_not_judged_by_the_startup_check() {
    let _db = db::test_support::isolated();
    let deferred = running_run(1);
    let mut startup = StartupReconcile::default();
    startup.settle(&[active(deferred.run_id)], |_| false);

    let started_later = running_run(1);
    let mut checked = Vec::new();
    startup.settle(
        &[active(deferred.run_id), active(started_later.run_id)],
        |active| {
            checked.push(active.run.id);
            true
        },
    );

    assert_eq!(checked, [deferred.run_id]);
    assert!(!startup.holds(started_later.run_id));
}
