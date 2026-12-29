use super::*;
use crate::circuit::model::CircuitGraph;
use crate::services::claude_cloud::pull_requests::tests::pull;
use crate::services::github::tests::{fake_server, Scripted};

const ID: &str = "session_01AbCdEfGhJkLmNpQrStUvWx";

fn circuit() -> (db::test_support::IsolatedDbGuard, AutopilotCircuit) {
    let guard = db::test_support::isolated();
    let mesh =
        db::create_mesh("cloud", &format!("/buildmesh-cloud-{}", std::process::id())).unwrap();
    let graph = CircuitGraph::cloud_session_pr_review(2).to_json().unwrap();
    let circuit = db::create_autopilot_circuit(mesh.id, "cloud review", "", &graph).unwrap();
    (guard, circuit)
}

fn open(sha: &str) -> Scripted {
    let link = crate::services::claude_cloud::session_url(ID);
    let body = serde_json::json!([pull(7, "acme/demo", "claude/x", sha, &link)]).to_string();
    Scripted::Status(200, Box::leak(body.into_boxed_str()))
}

fn permission(level: &'static str) -> Scripted {
    Scripted::Status(200, level)
}

fn poll(circuit: &AutopilotCircuit, script: Vec<Scripted>, settled: bool) {
    let (base, _, server) = fake_server(script);
    let client = GitHubClient::for_test(&base, "fake-token").unwrap();
    mint_cloud_runs(circuit, 2, "acme", "demo", &client, |_, _, _| settled).unwrap();
    server.join().unwrap();
}

fn runs(circuit: &AutopilotCircuit) -> Vec<(i64, String, String)> {
    db::circuit::list_circuit_run_identities(circuit.id).unwrap()
}

#[test]
fn a_settled_head_starts_one_run_that_knows_its_session() {
    let (_guard, circuit) = circuit();
    poll(&circuit, vec![open("a")], false);
    assert!(runs(&circuit).is_empty(), "the head may still be moving");

    poll(
        &circuit,
        vec![open("a"), permission(r#"{"permission":"admin"}"#)],
        true,
    );
    poll(&circuit, vec![open("a")], true);
    let started = runs(&circuit);
    assert_eq!(started.len(), 1);
    assert_eq!(started[0].1, "cloud-pr:7:a");

    let context = db::circuit::circuit_run_context(started[0].0)
        .unwrap()
        .unwrap();
    assert_eq!(context.get("cloud.provider"), Some("claude"));
    assert_eq!(context.get("cloud.session_id"), Some(ID));
    assert_eq!(context.get("cloud.round"), Some("1"));
    assert_eq!(context.get("pr.head_sha"), Some("a"));
}

#[test]
fn a_head_reviewed_by_a_run_that_started_earlier_is_not_reviewed_again() {
    let (_guard, circuit) = circuit();
    poll(
        &circuit,
        vec![open("a"), permission(r#"{"permission":"admin"}"#)],
        true,
    );
    let run_id = runs(&circuit)[0].0;
    let mut context = db::circuit::circuit_run_context(run_id).unwrap().unwrap();
    context.set("pr.head_sha", "b");
    db::write_conn()
        .execute(
            "UPDATE autopilot_circuit_runs SET context_json = ?1 WHERE id = ?2",
            rusqlite::params![context.to_json().unwrap(), run_id],
        )
        .unwrap();
    db::set_circuit_run_state(run_id, "completed").unwrap();
    poll(&circuit, vec![open("b")], true);
    assert_eq!(runs(&circuit).len(), 1);
}

#[test]
fn the_next_push_waits_for_the_review_and_then_carries_its_report() {
    let (_guard, circuit) = circuit();
    let admin = r#"{"permission":"admin"}"#;
    poll(&circuit, vec![open("a"), permission(admin)], true);
    poll(&circuit, vec![open("b")], true);
    let first = runs(&circuit);
    assert_eq!(first.len(), 1, "the first review is still running");

    let mut context = db::circuit::circuit_run_context(first[0].0)
        .unwrap()
        .unwrap();
    context.set("review.previous_report", "Fix the lock.");
    db::write_conn()
        .execute(
            "UPDATE autopilot_circuit_runs SET context_json = ?1 WHERE id = ?2",
            rusqlite::params![context.to_json().unwrap(), first[0].0],
        )
        .unwrap();
    db::set_circuit_run_state(first[0].0, "completed").unwrap();
    poll(&circuit, vec![open("b"), permission(admin)], true);
    let second = runs(&circuit)
        .into_iter()
        .find(|(_, identity, _)| identity == "cloud-pr:7:b")
        .unwrap();
    let context = db::circuit::circuit_run_context(second.0).unwrap().unwrap();
    assert_eq!(context.get("cloud.round"), Some("2"));
    assert_eq!(context.get("review.previous_report"), Some("Fix the lock."));

    db::set_circuit_run_state(second.0, "completed").unwrap();
    poll(&circuit, vec![open("c")], true);
    assert_eq!(runs(&circuit).len(), 2, "the round limit is 2");
}

#[test]
fn an_unreadable_previous_run_is_reported_and_starts_nothing() {
    let (_guard, circuit) = circuit();
    let admin = r#"{"permission":"admin"}"#;
    poll(&circuit, vec![open("a"), permission(admin)], true);
    let run_id = runs(&circuit)[0].0;
    db::write_conn()
        .execute(
            "UPDATE autopilot_circuit_runs SET context_json = '{broken' WHERE id = ?1",
            [run_id],
        )
        .unwrap();
    let error = db::circuit::circuit_run_context(run_id).unwrap_err();
    assert!(error.to_string().contains("unreadable context"), "{error}");
    db::set_circuit_run_state(run_id, "completed").unwrap();
    poll(&circuit, vec![open("b")], true);
    assert_eq!(runs(&circuit).len(), 1);
}

const DEVIN_URL: &str = "https://app.devin.ai/sessions/163cab1c510f4c9e95f41bcac368287e";

fn open_devin(author: &str) -> Scripted {
    let mut devin = pull(8, "acme/demo", "devin/1796751788-x", "d", DEVIN_URL);
    devin["user"]["login"] = author.into();
    let body = serde_json::json!([devin]).to_string();
    Scripted::Status(200, Box::leak(body.into_boxed_str()))
}

fn only_run_context(circuit: &AutopilotCircuit) -> CircuitContext {
    let started = runs(circuit);
    assert_eq!(started.len(), 1);
    assert_eq!(started[0].1, "cloud-pr:8:d");
    db::circuit::circuit_run_context(started[0].0)
        .unwrap()
        .unwrap()
}

#[test]
fn a_devin_pull_request_starts_a_run_from_the_list_request_alone() {
    let (_guard, circuit) = circuit();
    poll(
        &circuit,
        vec![open_devin("devin-ai-integration[bot]")],
        true,
    );
    let context = only_run_context(&circuit);
    assert_eq!(context.get("cloud.provider"), Some("devin"));
    assert_eq!(context.get("cloud.session_url"), Some(DEVIN_URL));
    assert_eq!(context.get("autopilot.collaborator_gate"), Some("auto"));
}

#[test]
fn a_devin_pull_request_in_a_persons_name_keeps_the_collaborator_check() {
    let (_guard, circuit) = circuit();
    let read = permission(r#"{"permission":"read"}"#);
    poll(&circuit, vec![open_devin("visitor"), read], true);
    let context = only_run_context(&circuit);
    assert_eq!(context.get("autopilot.collaborator_gate"), Some("approval"));
}
