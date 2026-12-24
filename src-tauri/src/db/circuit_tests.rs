//! Autopilot Circuits ledger tests (spec #1205 / walking skeleton #1206).
//!
//! Exercises the three v34 tables through the `db::circuit` accessors
//! against per-test private in-memory SQLite databases. Every test
//! calls [`isolated_test_conn`] to obtain a fresh `Connection`, runs the
//! full schema evolution on it, and threads it through the per-test
//! `_inner` / `_locked` helpers (the process-global DB singleton stays
//! untouched, so parallel test threads cannot interfere with each
//! other's rows).
//!
//! Issue #1691: the previous shared-process-global-DB layout made
//! default `cargo test --lib` runs flaky — delta-asserting tests saw
//! counts inflated by other tests' rows. The in-memory + per-test
//! helper pattern is parallel-safe; the same shape is used by
//! `db::circuit_prune_tests::prune_db`.
//!
//! Helper naming convention (per the round-2 review):
//! - `_inner(&Connection)`: read-only or single-statement helpers that
//!   trust the caller to manage transactions.
//! - `_inner(&Connection)` taking a `Transaction`-shaped `&Connection`
//!   from a parent helper: operates inside an externally-managed
//!   transaction.
//! - `_locked(&mut Connection)`: opens its own transaction on the
//!   supplied connection. The `_locked` suffix signals the
//!   transactional boundary so the caller can drop the writer guard
//!   before any condvar signal / IO.

use super::*;
use crate::circuit::model::CircuitGraph;
use crate::circuit::vocabulary::StepStatus;
use crate::models::{EnvType, SessionStatus};
use rusqlite::{params, Connection};

/// Fresh in-memory SQLite database with the full Buildmesh schema
/// applied. Each test calls this once at the top, then passes the
/// returned `&Connection` through every `*_inner` call. `Connection::open_in_memory`
/// gives each Connection its own private database (no shared-cache
/// cross-pollination), so two parallel test threads cannot see each
/// other's writes — fixing the parallel-unsafe count assertions
/// (issue #1691).
fn isolated_test_conn() -> Connection {
    let conn = Connection::open_in_memory().unwrap();
    super::init_schema(&conn).unwrap();
    conn
}

fn sample_graph_json() -> String {
    CircuitGraph::walking_skeleton("fix the flaky test")
        .to_json()
        .unwrap()
}

#[test]
fn review_blueprint_is_available_without_runs_and_ensure_preserves_its_identity() {
    let mut conn = isolated_test_conn();
    let mesh = create_mesh_inner(&conn, "fresh blueprint", "/tmp/fresh-blueprint").unwrap();
    circuit::ledger::ensure_review_blueprint_inner(&conn, mesh.id).unwrap();
    let rows = list_circuits_with_recent_runs_inner(&conn, mesh.id, 10).unwrap();
    assert_eq!(rows.len(), 1);
    assert!(rows[0].0.is_preset);
    assert_eq!(rows[0].0.name, "Agent review");
    assert!(!rows[0].0.enabled);
    assert!(rows[0].1.is_empty());
    let id = rows[0].0.id;
    let graph = rows[0].0.graph_json.clone();
    assert!(CircuitGraph::from_json(&graph)
        .unwrap()
        .has_local_review_contract());
    circuit::ledger::ensure_review_blueprint_inner(&conn, mesh.id).unwrap();
    let again = list_circuits_with_recent_runs_inner(&conn, mesh.id, 10).unwrap();
    assert_eq!(again.len(), 1);
    assert_eq!(again[0].0.id, id);
    assert_eq!(again[0].0.graph_json, graph);
    let copy = circuit::ledger::copy_review_blueprint_locked(&mut conn, id, "My review").unwrap();
    assert!(!copy.is_preset);
    assert!(!copy.enabled);
    circuit::ledger::delete_circuits_for_mesh_inner(&conn, mesh.id).unwrap();
    assert!(get_autopilot_circuit_inner(&conn, id).unwrap().is_none());
}

#[test]
fn review_preset_name_upgrade_preserves_runs_and_authored_circuits() {
    let conn = isolated_test_conn();
    let mesh = create_mesh_inner(&conn, "review names", "/tmp/review-names").unwrap();
    circuit::ledger::ensure_review_blueprint_inner(&conn, mesh.id).unwrap();
    let preset = list_circuits_with_recent_runs_inner(&conn, mesh.id, 10)
        .unwrap()
        .remove(0)
        .0;
    let custom = create_autopilot_circuit_inner(
        &conn,
        mesh.id,
        "Review agent 3991",
        "My custom workflow",
        &sample_graph_json(),
    )
    .unwrap();
    let context = r#"{"source.name":"Fix parser","source.review_preset":"1"}"#;
    conn.execute(
        "INSERT INTO autopilot_circuit_runs (circuit_id,mesh_id,trigger_identity,state,context_json)
         VALUES (?1,?2,'manual:naming','completed',?3)",
        params![preset.id, mesh.id, context],
    )
    .unwrap();
    let run_id = conn.last_insert_rowid();
    for old_name in ["Review agent 3991", "Built-in Review Blueprint"] {
        conn.execute(
            "UPDATE autopilot_circuits SET name=?2 WHERE id=?1",
            params![preset.id, old_name],
        )
        .unwrap();
        for _ in 0..2 {
            super::init_schema(&conn).unwrap();
            let upgraded = get_autopilot_circuit_inner(&conn, preset.id)
                .unwrap()
                .unwrap();
            assert_eq!(upgraded.name, "Agent review");
            assert_eq!(upgraded.graph_json, preset.graph_json);
            let run = get_circuit_run_inner(&conn, run_id).unwrap().unwrap();
            assert_eq!(run.circuit_id, preset.id);
            assert_eq!(run.context_json, context);
            assert_eq!(run.state, "completed");
            assert_eq!(
                get_autopilot_circuit_inner(&conn, custom.id)
                    .unwrap()
                    .unwrap()
                    .name,
                custom.name
            );
        }
    }
}

#[test]
fn review_blueprint_copy_is_manual_disabled_independent_and_has_no_transferred_runs() {
    let mut conn = isolated_test_conn();
    let mesh = create_mesh_inner(&conn, "blueprint", "/tmp/blueprint").unwrap();
    let original = sample_graph_json();
    let blueprint =
        create_autopilot_circuit_inner(&conn, mesh.id, "Review Blueprint", "", &original).unwrap();
    conn.execute(
        "UPDATE autopilot_circuits SET is_preset=1 WHERE id=?1",
        [blueprint.id],
    )
    .unwrap();
    let run = create_circuit_run_locked(&mut conn, blueprint.id, mesh.id, "manual:original", "{}")
        .unwrap();
    assert!(
        update_autopilot_circuit_graph_inner(&conn, blueprint.id, &sample_graph_json()).is_err()
    );
    assert!(set_autopilot_circuit_enabled_inner(&conn, blueprint.id, true).is_err());
    assert!(
        delete_autopilot_circuit_locked(&mut conn, blueprint.id).is_err(),
        "built-in blueprint deletion is forbidden at the mutation boundary"
    );
    let copy = circuit::ledger::copy_review_blueprint_locked(
        &mut conn,
        blueprint.id,
        "Independent review",
    )
    .unwrap();
    assert_ne!(copy.id, blueprint.id);
    assert!(!copy.is_preset);
    assert!(!copy.enabled);
    let graph = CircuitGraph::from_json(&copy.graph_json).unwrap();
    assert!(graph
        .roots()
        .iter()
        .all(|node| matches!(node.kind, crate::circuit::model::CircuitNodeKind::Manual)));
    assert_eq!(
        conn.query_row(
            "SELECT COUNT(*) FROM autopilot_circuit_runs WHERE circuit_id=?1",
            [copy.id],
            |row| row.get::<_, i64>(0)
        )
        .unwrap(),
        0
    );
    let changed = CircuitGraph::walking_skeleton("Independent changes")
        .to_json()
        .unwrap();
    update_autopilot_circuit_graph_inner(&conn, copy.id, &changed).unwrap();
    assert_eq!(
        get_autopilot_circuit_inner(&conn, blueprint.id)
            .unwrap()
            .unwrap()
            .graph_json,
        original
    );
    assert!(get_circuit_run_inner(&conn, run).unwrap().is_some());
}

#[test]
fn copied_review_continuation_requires_the_frozen_review_contract() {
    use super::circuit::{ledger::copy_review_blueprint_locked, recovery::review_recovery_inner};
    use crate::circuit::model::{CircuitNodeKind, EdgeCondition};
    let mut conn = isolated_test_conn();
    let mesh = create_mesh_inner(&conn, "copy continuation", "/tmp/copy-continuation").unwrap();
    let source = create_agent_node_inner(
        &conn,
        NewAgentNode {
            mesh_id: mesh.id,
            name: "Source",
            path: &mesh.path,
            branch: "main",
            env: EnvType::Windows,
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
    update_agent_node_status_inner(&conn, source.id, SessionStatus::Ready).unwrap();
    let blueprint = create_autopilot_circuit_inner(
        &conn,
        mesh.id,
        "Review Blueprint",
        "",
        &CircuitGraph::agent_review(None, None, 2).to_json().unwrap(),
    )
    .unwrap();
    conn.execute(
        "UPDATE autopilot_circuits SET is_preset=1 WHERE id=?1",
        [blueprint.id],
    )
    .unwrap();
    let copy = copy_review_blueprint_locked(&mut conn, blueprint.id, "My review").unwrap();
    let mut graph = CircuitGraph::from_json(&copy.graph_json).unwrap();
    if let CircuitNodeKind::SpawnAgentNode { prompt, .. } = &mut graph
        .nodes
        .iter_mut()
        .find(|n| n.id == "reviewer")
        .unwrap()
        .kind
    {
        *prompt = "Review the security boundary".into();
    }
    update_autopilot_circuit_graph_inner(&conn, copy.id, &graph.to_json().unwrap()).unwrap();
    let run = create_node_circuit_run_locked(&mut conn, source.id, Some(copy.id), 2, None).unwrap();
    commit_circuit_advance_locked(
        &mut conn,
        run,
        Some("failed"),
        None,
        &[CircuitStepOp {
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
    let plan = review_recovery_inner(&conn, run, 2).unwrap();
    assert_eq!(plan.source_id, source.id);
    assert!(
        matches!(&plan.graph.node("reviewer").unwrap().kind, CircuitNodeKind::SpawnAgentNode { prompt, .. } if prompt == "Review the security boundary")
    );
    graph
        .edges
        .iter_mut()
        .find(|edge| edge.to == "close_approved")
        .unwrap()
        .condition = EdgeCondition::Always;
    update_autopilot_circuit_graph_inner(&conn, copy.id, &graph.to_json().unwrap()).unwrap();
    assert!(
        review_recovery_inner(&conn, run, 2).is_ok(),
        "later edits cannot change the retained run"
    );
    let changed =
        create_node_circuit_run_locked(&mut conn, source.id, Some(copy.id), 2, None).unwrap();
    commit_circuit_advance_locked(
        &mut conn,
        changed,
        Some("failed"),
        None,
        &[CircuitStepOp {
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
    assert!(review_recovery_inner(&conn, changed, 2)
        .unwrap_err()
        .to_string()
        .contains("manual recovery"));
}

/// #1910 audit: only the built-in Review Blueprint is copyable, and
/// disabling, rewriting or deleting the copy a run was started from must not
/// reach back into that run's pinned graph or frozen reviewer launch plan.
#[test]
fn review_blueprint_copy_is_authorized_only_from_the_built_in_and_survives_source_disable() {
    use super::circuit::{ledger::copy_review_blueprint_locked, recovery::review_recovery_inner};
    use crate::circuit::context::CircuitContext;
    use crate::circuit::model::CircuitNodeKind;
    let mut conn = isolated_test_conn();
    let mesh = create_mesh_inner(&conn, "blueprint-audit", "/tmp/blueprint-audit").unwrap();
    let source = create_agent_node_inner(
        &conn,
        NewAgentNode {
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
        },
    )
    .unwrap();
    update_agent_node_status_inner(&conn, source.id, SessionStatus::Ready).unwrap();
    circuit::ledger::ensure_review_blueprint_inner(&conn, mesh.id).unwrap();
    let blueprint = list_circuits_with_recent_runs_inner(&conn, mesh.id, 10).unwrap()[0]
        .0
        .id;

    assert_eq!(
        copy_review_blueprint_locked(&mut conn, blueprint, "   ")
            .unwrap_err()
            .to_string(),
        "Give the Circuit a name."
    );
    let copy = copy_review_blueprint_locked(&mut conn, blueprint, "Independent review").unwrap();
    assert_eq!(
        copy_review_blueprint_locked(&mut conn, copy.id, "Second copy")
            .unwrap_err()
            .to_string(),
        "Select a built-in Review Blueprint to copy.",
        "a user Circuit is not a copyable source"
    );

    let run = create_node_circuit_run_locked(&mut conn, source.id, Some(copy.id), 2, None).unwrap();
    let context = CircuitContext::from_json(
        &get_circuit_run_inner(&conn, run)
            .unwrap()
            .unwrap()
            .context_json,
    )
    .unwrap();
    let pinned_launch = context.get("review.launch.reviewer").map(str::to_string);
    assert!(
        pinned_launch
            .as_deref()
            .is_some_and(|plan| !plan.is_empty()),
        "the effective reviewer launch plan is pinned when the run is created"
    );
    commit_circuit_advance_locked(
        &mut conn,
        run,
        Some("failed"),
        None,
        &[CircuitStepOp {
            node_id: "verdict".into(),
            status: "failed".into(),
            outcome: Some(Some("working".into())),
            error: Some(Some("One more pass is needed".into())),
            agent_node_id: None,
            attempt: 2,
            fresh_attempt: false,
        }],
    )
    .unwrap();

    set_autopilot_circuit_enabled_inner(&conn, copy.id, false).unwrap();
    let mut edited = CircuitGraph::from_json(&copy.graph_json).unwrap();
    if let CircuitNodeKind::SpawnAgentNode { prompt, .. } = &mut edited
        .nodes
        .iter_mut()
        .find(|node| node.id == "reviewer")
        .unwrap()
        .kind
    {
        *prompt = "A later, unrelated review instruction".into();
    }
    update_autopilot_circuit_graph_inner(&conn, copy.id, &edited.to_json().unwrap()).unwrap();

    let plan = review_recovery_inner(&conn, run, 1).unwrap();
    assert_eq!(plan.source_id, source.id);
    assert!(
        matches!(&plan.graph.node("reviewer").unwrap().kind,
            CircuitNodeKind::SpawnAgentNode { prompt, .. } if !prompt.contains("A later, unrelated review instruction")),
        "continuation reads the pinned reviewer scope, not the disabled copy's current graph"
    );
    assert_eq!(
        plan.frozen_launches,
        vec![(
            "review.launch.reviewer".to_string(),
            pinned_launch.clone().unwrap()
        )],
        "the pinned reviewer configuration survives disabling and rewriting the source Circuit"
    );
    let successor = create_node_circuit_run_recovery_locked(&mut conn, plan, 1).unwrap();
    assert_ne!(
        get_circuit_run_inner(&conn, successor)
            .unwrap()
            .unwrap()
            .circuit_id,
        copy.id,
        "continuation never reuses the disabled source Circuit"
    );
    assert_eq!(
        CircuitContext::from_json(
            &get_circuit_run_inner(&conn, successor)
                .unwrap()
                .unwrap()
                .context_json
        )
        .unwrap()
        .get("review.launch.reviewer"),
        pinned_launch.as_deref(),
        "the successor carries the frozen reviewer configuration forward"
    );

    // Deleting the source Circuit removes its own ledger; the retained
    // successor keeps its pinned graph and configuration.
    let successor_graph: String = conn
        .query_row(
            "SELECT graph_json FROM circuit_run_snapshots WHERE run_id=?1",
            [successor],
            |row| row.get(0),
        )
        .unwrap();
    delete_autopilot_circuit_locked(&mut conn, copy.id).unwrap();
    assert!(get_circuit_run_inner(&conn, run).unwrap().is_none());
    assert_eq!(
        conn.query_row(
            "SELECT graph_json FROM circuit_run_snapshots WHERE run_id=?1",
            [successor],
            |row| row.get::<_, String>(0)
        )
        .unwrap(),
        successor_graph
    );
    assert_eq!(
        CircuitContext::from_json(
            &get_circuit_run_inner(&conn, successor)
                .unwrap()
                .unwrap()
                .context_json
        )
        .unwrap()
        .get("review.launch.reviewer"),
        pinned_launch.as_deref(),
    );
}

/// #1910 audit: a Review Successor dispatches review work only. The failed
/// run it continues owned an implementation step and an OpenPr publication
/// step; neither may reappear in the follow-up's plan, snapshot, effect
/// journal or ownership ledger.
#[test]
fn continued_review_dispatches_only_review_work_and_records_the_run_it_continues() {
    use super::circuit::ledger::create_node_circuit_run_recovery_locked;
    use super::circuit::recovery::review_recovery_inner;
    use crate::circuit::model::{CircuitNodeKind, GithubActionKind};
    let mut conn = isolated_test_conn();
    let mesh = create_mesh_inner(&conn, "review-only", "/tmp/review-only").unwrap();
    let source = create_agent_node_inner(
        &conn,
        NewAgentNode {
            mesh_id: mesh.id,
            name: "PR fixes",
            path: &mesh.path,
            branch: "pr-head",
            env: EnvType::Windows,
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
        },
    )
    .unwrap();
    update_agent_node_status_inner(&conn, source.id, SessionStatus::Ready).unwrap();
    let original = CircuitGraph::issue_driven_autopilot_review("ready-for-agent");
    let published = |graph: &CircuitGraph| {
        graph.nodes.iter().any(|node| {
            matches!(
                &node.kind,
                CircuitNodeKind::GithubAction {
                    action: GithubActionKind::OpenPr,
                    ..
                }
            )
        })
    };
    assert!(
        published(&original),
        "the continued run really did own a PR publication step"
    );
    let circuit = create_autopilot_circuit_inner(
        &conn,
        mesh.id,
        "PR review",
        "",
        &original.to_json().unwrap(),
    )
    .unwrap();
    let parent = create_circuit_run_locked(
        &mut conn,
        circuit.id,
        mesh.id,
        "issue:7",
        r#"{"pr.number":"7","pr.url":"https://github.com/test/repo/pull/7"}"#,
    )
    .unwrap();
    let op = |node_id: &str, agent_node_id| CircuitStepOp {
        node_id: node_id.into(),
        status: "completed".into(),
        outcome: Some(Some("working".into())),
        error: None,
        agent_node_id,
        attempt: 3,
        fresh_attempt: false,
    };
    commit_circuit_advance_locked(
        &mut conn,
        parent,
        Some("failed"),
        None,
        &[
            op("implementer", Some(source.id)),
            op("review_classifier", None),
        ],
    )
    .unwrap();
    let parent_history: Vec<(i64, String)> = conn
        .prepare("SELECT id,kind FROM circuit_run_history WHERE run_id=?1 ORDER BY id")
        .unwrap()
        .query_map(params![parent], |row| Ok((row.get(0)?, row.get(1)?)))
        .unwrap()
        .collect::<Result<_, _>>()
        .unwrap();

    let plan = review_recovery_inner(&conn, parent, 1).unwrap();
    assert!(
        !published(&plan.graph),
        "continuation drops the PR publication step"
    );
    assert!(
        !plan.graph.nodes.iter().any(|node| node.id == "implementer"),
        "continuation drops the implementation step"
    );
    let spawns: Vec<&str> = plan
        .graph
        .nodes
        .iter()
        .filter(|node| matches!(node.kind, CircuitNodeKind::SpawnAgentNode { .. }))
        .map(|node| node.id.as_str())
        .collect();
    assert_eq!(
        spawns,
        ["reviewer"],
        "the reviewer is the only agent a follow-up may spawn"
    );
    let successor = create_node_circuit_run_recovery_locked(&mut conn, plan, 1).unwrap();
    let snapshot = CircuitGraph::from_json(
        &conn
            .query_row(
                "SELECT graph_json FROM circuit_run_snapshots WHERE run_id=?1",
                [successor],
                |row| row.get::<_, String>(0),
            )
            .unwrap(),
    )
    .unwrap();
    assert!(
        !published(&snapshot) && !snapshot.nodes.iter().any(|node| node.id == "open_pr"),
        "the pinned snapshot of the follow-up cannot publish a pull request"
    );
    assert_eq!(
        conn.query_row(
            "SELECT COUNT(*) FROM circuit_effects WHERE run_id=?1",
            [successor],
            |row| row.get::<_, i64>(0)
        )
        .unwrap(),
        0,
        "a fresh follow-up has claimed no external effect"
    );
    assert!(
        list_circuit_run_steps_inner(&conn, successor)
            .unwrap()
            .iter()
            .all(|step| step.agent_node_id != Some(source.id)),
        "the implementation agent is borrowed by the follow-up, never owned by it"
    );
    let borrowed = list_circuit_agent_ownerships_inner(&conn)
        .unwrap()
        .into_iter()
        .find(|row| row.0 == source.id)
        .expect("the source is still visible as a borrowed run");
    assert_eq!(borrowed.1, successor);
    assert_eq!(
        borrowed.5, None,
        "the implementation agent is not an owned step of the follow-up"
    );

    let continuation: String = conn
        .query_row(
            "SELECT detail FROM circuit_run_history WHERE run_id=?1 AND kind='review_continuation'",
            [successor],
            |row| row.get(0),
        )
        .expect("the follow-up's own history names the run it continues");
    assert_eq!(
        serde_json::from_str::<serde_json::Value>(&continuation).unwrap()["from_run_id"].as_i64(),
        Some(parent)
    );
    let after: Vec<(i64, String)> = conn
        .prepare("SELECT id,kind FROM circuit_run_history WHERE run_id=?1 ORDER BY id")
        .unwrap()
        .query_map(params![parent], |row| Ok((row.get(0)?, row.get(1)?)))
        .unwrap()
        .collect::<Result<_, _>>()
        .unwrap();
    assert_eq!(
        after, parent_history,
        "the failed ancestor's ledger stays immutable"
    );

    cancel_circuit_run_locked(&mut conn, successor).unwrap();
    assert_eq!(
        get_circuit_run_inner(&conn, successor)
            .unwrap()
            .unwrap()
            .state,
        "cancelled"
    );
    let retry = review_recovery_inner(&conn, parent, 1).unwrap();
    assert!(
        create_node_circuit_run_recovery_locked(&mut conn, retry, 1)
            .unwrap_err()
            .to_string()
            .contains("cancelled"),
        "a cancelled successor closes the lineage; the ancestor cannot mint around it"
    );
}

#[test]
fn circuit_run_pins_its_blueprint_before_later_edits() {
    let mut conn = isolated_test_conn();
    let mesh = create_mesh_inner(&conn, "snapshot", "/tmp/snapshot").unwrap();
    let original = sample_graph_json();
    let circuit =
        create_autopilot_circuit_inner(&conn, mesh.id, "original", "", &original).unwrap();
    let id = create_circuit_run_locked(&mut conn, circuit.id, mesh.id, "manual:one", "{}").unwrap();
    conn.execute(
        "UPDATE autopilot_circuits SET graph_json=?1 WHERE id=?2",
        params![
            CircuitGraph::walking_skeleton("different work")
                .to_json()
                .unwrap(),
            circuit.id
        ],
    )
    .unwrap();
    let active = list_active_circuit_runs_inner(&conn).unwrap();
    assert_eq!(
        active
            .iter()
            .find(|r| r.run.id == id)
            .unwrap()
            .circuit_graph_json,
        original
    );
}

/// The circuit worker counts retained agents twice per 2-second pass
/// (`run_pass` and `admission::observe_capacity`). The review-source branch
/// filters on a key inside `context_json`, which no index can serve, so a plan
/// that starts from `autopilot_circuit_runs` parses each run's context. On a
/// hub with 546 runs that was about 23 MB per count and kept the worker near
/// half a core. Only a run whose source agent is still live can count, so the
/// plan must start from the agents and reach runs through
/// `idx_circuit_runs_source_agent`.
#[test]
fn retained_agent_count_reaches_runs_through_live_source_agents() {
    let conn = isolated_test_conn();
    conn.execute_batch("INSERT INTO meshes (id, name, path) VALUES (1, 'retained', '/repo');
        INSERT INTO agent_nodes (id, mesh_id, name, path, status) VALUES
            (1,1,'review-source','/repo','running'), (2,1,'archived-source','/repo','archived'),
            (3,1,'step-agent','/repo','ready'), (4,1,'borrowed','/repo','ready');
        INSERT INTO autopilot_circuits (id, mesh_id, name, graph_json) VALUES (1,1,'retained','{}');
        INSERT INTO autopilot_circuit_runs (id,circuit_id,mesh_id,trigger_identity,state,context_json,source_agent_node_id) VALUES
            (1,1,1,'a','running','{\"review.source_was_circuit_owned\":\"1\"}',1),
            (2,1,1,'b','failed','{\"review.source_was_circuit_owned\":\"1\"}',2),
            (3,1,1,'c','completed','{}',NULL),
            (4,1,1,'d','failed','{}',4),
            (5,1,1,'e','failed','not json',4);
        INSERT INTO autopilot_circuit_run_steps (run_id,node_id,agent_node_id,status) VALUES (3,'implementer',3,'completed');").unwrap();

    let mut stmt = conn
        .prepare(&format!(
            "EXPLAIN QUERY PLAN {}",
            super::circuit::leases::RETAINED_CIRCUIT_AGENT_NODES_SQL
        ))
        .unwrap();
    let plan: Vec<String> = stmt
        .query_map([], |row| row.get::<_, String>(3))
        .unwrap()
        .collect::<rusqlite::Result<Vec<_>>>()
        .unwrap();
    assert!(
        !plan.iter().any(|step| step.starts_with("SCAN r")),
        "the retained-agent count must not scan every run's context, got: {plan:?}"
    );
    assert!(
        plan.iter()
            .any(|step| step.contains("idx_circuit_runs_source_agent")),
        "the review-source branch must reach runs through their source agent, got: {plan:?}"
    );

    assert_eq!(
        count_retained_circuit_agent_nodes_total_inner(&conn).unwrap(),
        2,
        "the live review source and the terminal run's step agent count; archived, unflagged and malformed sources do not"
    );
}

#[test]
fn circuit_cleanup_retry_is_durable_and_excludes_borrowed_and_live_owners() {
    let conn = Connection::open_in_memory().unwrap();
    super::init_schema(&conn).unwrap();
    conn.execute_batch("INSERT INTO meshes (id, name, path) VALUES (1, 'cleanup', '/repo');
        INSERT INTO agent_nodes (id, mesh_id, name, path) VALUES (1,1,'owned','/repo'), (2,1,'borrowed','/repo'), (3,1,'active','/repo'), (4,1,'historic','/repo');
        INSERT INTO autopilot_circuits (id, mesh_id, name, graph_json) VALUES (1,1,'cleanup','{}');
        INSERT INTO autopilot_circuit_runs (id,circuit_id,mesh_id,trigger_identity,state,context_json,source_agent_node_id)
            VALUES (1,1,1,'a','failed','{\"cleanup.pending\":\"1\"}',2), (2,1,1,'b','running','{}',NULL), (3,1,1,'c','failed','{}',NULL);
        INSERT INTO autopilot_circuit_run_steps (run_id,node_id,agent_node_id,parent_agent_node_id,status) VALUES
            (1,'owned',1,2,'failed'),(1,'borrowed',2,NULL,'failed'),(1,'shared',3,2,'failed'),(2,'active',3,2,'running'),(3,'historic',4,2,'failed');").unwrap();
    assert_eq!(
        super::circuit::failed_circuit_agents_for_cleanup_inner(&conn).unwrap(),
        vec![1]
    );
    // A failed deletion leaves the association for the next pass/restart.
    assert_eq!(
        super::circuit::failed_circuit_agents_for_cleanup_inner(&conn).unwrap(),
        vec![1]
    );
    conn.execute(
        "UPDATE autopilot_circuit_runs SET source_agent_node_id = 1 WHERE id = 2",
        [],
    )
    .unwrap();
    assert!(
        super::circuit::failed_circuit_agents_for_cleanup_inner(&conn)
            .unwrap()
            .is_empty(),
        "another run borrows this agent"
    );
    conn.execute(
        "UPDATE autopilot_circuit_runs SET source_agent_node_id = NULL WHERE id = 2",
        [],
    )
    .unwrap();
    let stale_claim = super::circuit::claim_circuit_agent_cleanup_inner(&conn, 1)
        .unwrap()
        .unwrap();
    super::circuit::release_circuit_agent_cleanup_inner(&conn, 1, &stale_claim).unwrap();
    let newer_claim = super::circuit::claim_circuit_agent_cleanup_inner(&conn, 1)
        .unwrap()
        .unwrap();
    assert!(
        !super::circuit::archive_circuit_agent_inner(&conn, 1, &stale_claim)
            .unwrap()
            .archived
    );
    assert_ne!(
        conn.query_row("SELECT status FROM agent_nodes WHERE id=1", [], |r| r
            .get::<_, String>(0))
            .unwrap(),
        "archived"
    );
    let outcome = super::circuit::archive_circuit_agent_inner(&conn, 1, &newer_claim).unwrap();
    assert!(outcome.archived);
    assert_eq!(outcome.terminal_runs, vec![(1, "failed".into())]);
    assert!(
        super::circuit::failed_circuit_agents_for_cleanup_inner(&conn)
            .unwrap()
            .is_empty()
    );
    assert_eq!(conn.query_row("SELECT agent_node_id FROM autopilot_circuit_run_steps WHERE run_id=1 AND node_id='owned'", [], |r| r.get::<_, i64>(0)).unwrap(), 1);
    conn.execute("UPDATE agent_nodes SET status = 'running' WHERE id = 1", [])
        .unwrap();
    assert!(
        super::circuit::failed_circuit_agents_for_cleanup_inner(&conn)
            .unwrap()
            .is_empty(),
        "resumed sessions must not be reaped by old cleanup intent"
    );
}

/// One run whose implementation agent (1, no parent) was reviewed by a helper
/// reviewer (2, parented to it). Only the reviewer is Autopilot's to retire.
fn implementer_and_reviewer_run(conn: &Connection, run_state: &str) {
    conn.execute_batch(&format!(
        "INSERT INTO meshes (id, name, path) VALUES (1, 'keep-open', '/repo');
        INSERT INTO agent_nodes (id, mesh_id, name, path, status) VALUES
            (1,1,'implementer','/repo','ready'), (2,1,'reviewer','/repo','ready');
        INSERT INTO autopilot_circuits (id, mesh_id, name, graph_json) VALUES (1,1,'keep-open','{{}}');
        INSERT INTO autopilot_circuit_runs (id,circuit_id,mesh_id,trigger_identity,state,context_json)
            VALUES (1,1,1,'issue:9','{run_state}','{{}}');
        INSERT INTO autopilot_circuit_run_steps (run_id,node_id,agent_node_id,parent_agent_node_id,status)
            VALUES (1,'implementer',1,NULL,'completed'), (1,'reviewer',2,1,'running');"
    ))
    .unwrap();
}

fn cleanup_requested(conn: &Connection, node_id: i64) -> i64 {
    conn.query_row(
        "SELECT COALESCE((SELECT cleanup_requested FROM agent_node_lifecycle_leases WHERE node_id=?1), 0)",
        [node_id],
        |row| row.get(0),
    )
    .unwrap()
}

#[test]
fn a_failed_run_retires_its_reviewer_but_never_the_implementation_agent() {
    let mut conn = isolated_test_conn();
    implementer_and_reviewer_run(&conn, "running");

    commit_circuit_advance_locked(&mut conn, 1, Some("failed"), None, &[]).unwrap();

    assert_eq!(
        cleanup_requested(&conn, 2),
        1,
        "the reviewer is still retired"
    );
    assert_eq!(
        cleanup_requested(&conn, 1),
        0,
        "the implementation agent stays open after a failed run"
    );
    assert_eq!(
        super::circuit::failed_circuit_agents_for_cleanup_inner(&conn).unwrap(),
        vec![2]
    );
    assert!(super::circuit::claim_circuit_agent_cleanup_inner(&conn, 1)
        .unwrap()
        .is_none());
}

#[test]
fn cancelling_a_run_leaves_the_implementation_agent_open() {
    let mut conn = isolated_test_conn();
    implementer_and_reviewer_run(&conn, "running");

    conn.execute_batch(
        "INSERT INTO agent_nodes (id, mesh_id, name, path, status) VALUES
            (3,1,'implementer-2','/repo','ready'), (4,1,'reviewer-2','/repo','ready');
        INSERT INTO autopilot_circuit_runs (id,circuit_id,mesh_id,trigger_identity,state,context_json)
            VALUES (2,1,1,'issue:10','running','{}');
        INSERT INTO autopilot_circuit_run_steps (run_id,node_id,agent_node_id,parent_agent_node_id,status)
            VALUES (2,'implementer',3,NULL,'completed'), (2,'reviewer',4,3,'running');",
    )
    .unwrap();

    let retired = cancel_circuit_run_locked(&mut conn, 1).unwrap();
    assert_eq!(
        retired,
        vec![2],
        "only the reviewer is handed back for retirement"
    );
    assert_eq!(cleanup_requested(&conn, 1), 0);

    let batch = cancel_circuit_runs_locked(&mut conn, &[2]).unwrap();
    assert_eq!(batch.agents, vec![4], "batch cancel applies the same rule");
    assert_eq!(cleanup_requested(&conn, 3), 0);
}

#[test]
fn a_helper_agent_is_told_apart_from_the_implementation_agent() {
    let conn = isolated_test_conn();
    implementer_and_reviewer_run(&conn, "running");

    assert!(super::circuit::agent_is_circuit_helper_inner(&conn, 2).unwrap());
    assert!(
        !super::circuit::agent_is_circuit_helper_inner(&conn, 1).unwrap(),
        "the implementation agent has no parent"
    );
    assert!(
        !super::circuit::agent_is_circuit_helper_inner(&conn, 999).unwrap(),
        "an agent no circuit step knows is not a helper"
    );
}

#[test]
fn a_cleanup_request_recorded_for_an_implementation_agent_is_never_actioned_and_is_cleared() {
    let conn = isolated_test_conn();
    implementer_and_reviewer_run(&conn, "failed");
    // Stale intent, as written by builds that retired every owned agent.
    conn.execute(
        "INSERT INTO agent_node_lifecycle_leases (node_id, cleanup_requested) VALUES (1, 1)",
        [],
    )
    .unwrap();

    assert!(
        super::circuit::failed_circuit_agents_for_cleanup_inner(&conn)
            .unwrap()
            .is_empty()
    );
    assert!(super::circuit::claim_circuit_agent_cleanup_inner(&conn, 1)
        .unwrap()
        .is_none());
    super::circuit::clear_finished_circuit_cleanup_inner(&conn).unwrap();
    assert_eq!(cleanup_requested(&conn, 1), 0);
}

#[test]
fn a_truncated_run_context_blocks_neither_a_launch_nor_an_agent_spawn() {
    let conn = Connection::open_in_memory().unwrap();
    super::init_schema(&conn).unwrap();
    conn.execute_batch("INSERT INTO meshes (id, name, path) VALUES (1, 'truncated', '/repo');
        INSERT INTO agent_nodes (id, mesh_id, name, path, status) VALUES (1,1,'owned','/repo','ready'), (2,1,'legacy','/repo','ready');
        INSERT INTO autopilot_circuits (id, mesh_id, name, graph_json) VALUES (1,1,'truncated','{}');
        INSERT INTO autopilot_circuit_runs (id,circuit_id,mesh_id,trigger_identity,state,context_json)
            VALUES (1,1,1,'truncated','running','{'), (2,1,1,'legacy','failed','{\"cleanup.pending\":\"1\"}');
        INSERT INTO autopilot_circuit_run_steps (run_id,node_id,agent_node_id,parent_agent_node_id,status)
            VALUES (1,'owned',1,2,'running'), (2,'legacy',2,1,'failed');").unwrap();

    super::init_schema(&conn).unwrap();
    assert_eq!(cleanup_requested(&conn, 2), 1);

    conn.execute("DELETE FROM agent_node_lifecycle_leases", [])
        .unwrap();
    assert!(super::circuit::claim_circuit_agent_spawn_inner(&conn, 1)
        .unwrap()
        .is_some());
    assert_eq!(cleanup_requested(&conn, 2), 1);
}

#[test]
fn circuit_spawn_generation_wins_cleanup_race_and_releases_for_retry() {
    let conn = Connection::open_in_memory().unwrap();
    super::init_schema(&conn).unwrap();
    conn.execute_batch("INSERT INTO meshes (id, name, path) VALUES (1, 'spawn-race', '/repo');
        INSERT INTO agent_nodes (id, mesh_id, name, path, status) VALUES (1,1,'owned','/repo','ready'), (2,1,'parent','/repo','ready');
        INSERT INTO autopilot_circuits (id, mesh_id, name, graph_json) VALUES (1,1,'spawn-race','{}');
        INSERT INTO autopilot_circuit_runs (id,circuit_id,mesh_id,trigger_identity,state,context_json)
            VALUES (1,1,1,'race','failed','{\"cleanup.pending\":\"1\"}');
        INSERT INTO autopilot_circuit_run_steps (run_id,node_id,agent_node_id,parent_agent_node_id,status)
            VALUES (1,'owned',1,2,'failed');").unwrap();

    let cleanup_generation = super::circuit::claim_circuit_agent_cleanup_inner(&conn, 1)
        .unwrap()
        .expect("cleanup should initially own the terminal node");
    conn.execute(
        "UPDATE agent_node_lifecycle_leases SET cleanup_expires_at = unixepoch() - 1 WHERE node_id = 1",
        [],
    ).unwrap();
    let generation = super::circuit::claim_circuit_agent_spawn_inner(&conn, 1)
        .unwrap()
        .expect("the resume must claim the durable spawn generation");
    assert!(
        !super::circuit::archive_circuit_agent_inner(&conn, 1, &cleanup_generation)
            .unwrap()
            .archived
    );
    assert_ne!(
        conn.query_row("SELECT status FROM agent_nodes WHERE id=1", [], |row| {
            row.get::<_, String>(0)
        })
        .unwrap(),
        "archived"
    );
    assert!(super::circuit::claim_circuit_agent_cleanup_inner(&conn, 1)
        .unwrap()
        .is_none());
    assert!(
        super::circuit::failed_circuit_agents_for_cleanup_inner(&conn)
            .unwrap()
            .is_empty()
    );
    assert_eq!(
        super::circuit::circuit_agent_spawn_claim_inner(&conn, 1).unwrap(),
        Some(generation.clone())
    );
    assert_eq!(
        conn.query_row(
            "SELECT spawn_generation FROM agent_node_lifecycle_leases WHERE node_id=1",
            [],
            |row| row.get::<_, String>(0),
        )
        .unwrap(),
        generation
    );

    super::circuit::release_circuit_agent_spawn_inner(&conn, 1, &generation).unwrap();
    assert!(super::circuit::claim_circuit_agent_cleanup_inner(&conn, 1)
        .unwrap()
        .is_none());
    assert!(super::circuit::circuit_agent_spawn_claim_inner(&conn, 1)
        .unwrap()
        .is_none());
    super::circuit::clear_finished_circuit_cleanup_inner(&conn).unwrap();
    assert_eq!(
        conn.query_row(
            "SELECT cleanup_requested FROM agent_node_lifecycle_leases WHERE node_id=1",
            [],
            |row| row.get::<_, i64>(0)
        )
        .unwrap(),
        0
    );
}

#[test]
fn expired_spawn_lease_keeps_cleanup_request_for_the_next_sweep() {
    let conn = Connection::open_in_memory().unwrap();
    super::init_schema(&conn).unwrap();
    conn.execute_batch("INSERT INTO meshes (id, name, path) VALUES (1, 'lease-expiry', '/repo');
        INSERT INTO agent_nodes (id, mesh_id, name, path, status) VALUES (1,1,'owned','/repo','ready'), (2,1,'parent','/repo','ready');
        INSERT INTO autopilot_circuits (id, mesh_id, name, graph_json) VALUES (1,1,'lease-expiry','{}');
        INSERT INTO autopilot_circuit_runs (id,circuit_id,mesh_id,trigger_identity,state,context_json)
            VALUES (1,1,1,'expiry','failed','{\"cleanup.pending\":\"1\"}');
        INSERT INTO autopilot_circuit_run_steps (run_id,node_id,agent_node_id,parent_agent_node_id,status)
            VALUES (1,'owned',1,2,'failed');").unwrap();

    let first = super::circuit::claim_circuit_agent_spawn_inner(&conn, 1)
        .unwrap()
        .unwrap();
    conn.execute(
        "UPDATE agent_node_lifecycle_leases SET spawn_expires_at = unixepoch() - 1 WHERE node_id = 1",
        [],
    ).unwrap();
    let second = super::circuit::claim_circuit_agent_spawn_inner(&conn, 1)
        .unwrap()
        .unwrap();
    assert_ne!(first, second, "an expired spawn lease must be replaceable");
    assert_eq!(
        conn.query_row(
            "SELECT cleanup_requested FROM agent_node_lifecycle_leases WHERE node_id=1",
            [],
            |row| row.get::<_, i64>(0)
        )
        .unwrap(),
        1
    );
}

#[test]
fn circuit_review_verdict_upgrade_preserves_saved_overrides_and_is_repeatable() {
    let conn = Connection::open_in_memory().unwrap();
    super::init_schema(&conn).unwrap();
    let legacy = include_str!("../../tests/fixtures/legacy-issue-review-circuit.json");
    let mut graph = CircuitGraph::from_json(legacy).unwrap();
    let reviewer = graph.nodes.iter_mut().find(|n| n.id == "reviewer").unwrap();
    if let crate::circuit::model::CircuitNodeKind::SpawnAgentNode { model, prompt, .. } =
        &mut reviewer.kind
    {
        *model = Some("saved-model".into());
        *prompt = "custom reviewer instructions".into();
    } else {
        panic!("fixture must contain a reviewer spawn");
    }
    conn.execute_batch(
        "INSERT INTO meshes (id,name,path) VALUES (1,'review','/repo');
        DELETE FROM app_settings WHERE key='issue_review_verdict_upgrade_v1';",
    )
    .unwrap();
    conn.execute("INSERT INTO autopilot_circuits (id,mesh_id,name,graph_json) VALUES (1,1,'custom title',?1)", [graph.to_json().unwrap()]).unwrap();
    super::init_schema(&conn).unwrap();
    let upgraded: String = conn
        .query_row(
            "SELECT graph_json FROM autopilot_circuits WHERE id=1",
            [],
            |r| r.get(0),
        )
        .unwrap();
    let upgraded_graph = CircuitGraph::from_json(&upgraded).unwrap();
    upgraded_graph.validate().unwrap();
    assert!(matches!(
        upgraded_graph.node("review_classifier").map(|n| &n.kind),
        Some(crate::circuit::model::CircuitNodeKind::ReviewVerdict { .. })
    ));
    assert!(matches!(upgraded_graph.node("reviewer").map(|n| &n.kind),
        Some(crate::circuit::model::CircuitNodeKind::SpawnAgentNode { model, prompt, .. })
            if model.as_deref() == Some("saved-model") && prompt == "custom reviewer instructions"));
    super::init_schema(&conn).unwrap();
    assert_eq!(
        conn.query_row(
            "SELECT graph_json FROM autopilot_circuits WHERE id=1",
            [],
            |r| r.get::<_, String>(0)
        )
        .unwrap(),
        upgraded
    );
}

/// Dismissal is an acknowledgement, not a rewrite: the run keeps its failure and
/// its ledger row, and only stops being *outstanding*.
#[test]
fn dismissing_attention_leaves_the_failed_run_intact_and_is_idempotent() {
    let mut conn = isolated_test_conn();
    let mesh = create_mesh_inner(&conn, "dismiss", "/tmp/dismiss").unwrap();
    let circuit =
        create_autopilot_circuit_inner(&conn, mesh.id, "attn", "", &sample_graph_json()).unwrap();
    let run =
        create_circuit_run_locked(&mut conn, circuit.id, mesh.id, "manual:one", "{}").unwrap();
    commit_circuit_advance_locked(
        &mut conn,
        run,
        Some("failed"),
        Some(&crate::db::circuit::context_store::ContextChange::from(
            crate::db::circuit::context_store::ContextReplacement::whole("{}"),
        )),
        &[],
    )
    .unwrap();

    let stored = |conn: &Connection| get_circuit_run_inner(conn, run).unwrap().unwrap();
    assert_eq!(
        stored(&conn).attention_dismissed_at,
        None,
        "a fresh run has never been acknowledged"
    );

    assert_eq!(
        dismiss_all_circuit_run_attention_inner(&conn, mesh.id).unwrap(),
        1
    );
    let dismissed = stored(&conn);
    assert!(
        dismissed.attention_dismissed_at.is_some(),
        "the acknowledgement is persisted, not just held in the UI"
    );
    assert_eq!(
        (
            dismissed.state.as_str(),
            dismissed.trigger_identity.as_str()
        ),
        ("failed", "manual:one"),
        "dismissing attention must not touch the run's state or identity"
    );

    // Idempotent: a second pass must not move the original "first seen" stamp,
    // so the recorded acknowledgement stays meaningful.
    let first = dismissed.attention_dismissed_at;
    assert_eq!(
        dismiss_all_circuit_run_attention_inner(&conn, mesh.id).unwrap(),
        0,
        "an already-acknowledged run matches no branch"
    );
    assert_eq!(stored(&conn).attention_dismissed_at, first);
    assert_eq!(
        stored(&conn).state,
        "failed",
        "the run is still failed after the round trip"
    );
}

/// The bulk action picks its own rows from the same SQL predicate History counts
/// with, so "Dismiss all (N)" covers the set the label promised.
#[test]
fn bulk_dismissal_covers_exactly_the_attention_runs_on_the_mesh() {
    let mut conn = isolated_test_conn();
    let mesh = create_mesh_inner(&conn, "bulk", "/tmp/bulk").unwrap();
    let circuit =
        create_autopilot_circuit_inner(&conn, mesh.id, "attn", "", &sample_graph_json()).unwrap();
    let other = create_mesh_inner(&conn, "bulk-other", "/tmp/bulk-other").unwrap();
    let foreign =
        create_autopilot_circuit_inner(&conn, other.id, "attn", "", &sample_graph_json()).unwrap();

    let failed =
        create_circuit_run_locked(&mut conn, circuit.id, mesh.id, "manual:failed", "{}").unwrap();
    commit_circuit_advance_locked(
        &mut conn,
        failed,
        Some("failed"),
        Some(&crate::db::circuit::context_store::ContextChange::from(
            crate::db::circuit::context_store::ContextReplacement::whole("{}"),
        )),
        &[],
    )
    .unwrap();
    let clean =
        create_circuit_run_locked(&mut conn, circuit.id, mesh.id, "manual:clean", "{}").unwrap();
    commit_circuit_advance_locked(
        &mut conn,
        clean,
        Some("completed"),
        Some(&crate::db::circuit::context_store::ContextChange::from(
            crate::db::circuit::context_store::ContextReplacement::whole("{}"),
        )),
        &[],
    )
    .unwrap();
    let elsewhere =
        create_circuit_run_locked(&mut conn, foreign.id, other.id, "manual:elsewhere", "{}")
            .unwrap();
    commit_circuit_advance_locked(
        &mut conn,
        elsewhere,
        Some("failed"),
        Some(&crate::db::circuit::context_store::ContextChange::from(
            crate::db::circuit::context_store::ContextReplacement::whole("{}"),
        )),
        &[],
    )
    .unwrap();

    let dismissed_at = |conn: &Connection, id: i64| {
        get_circuit_run_inner(conn, id)
            .unwrap()
            .unwrap()
            .attention_dismissed_at
    };

    assert_eq!(
        dismiss_all_circuit_run_attention_inner(&conn, mesh.id).unwrap(),
        1
    );
    assert!(
        dismissed_at(&conn, failed).is_some(),
        "the failed run is acknowledged"
    );
    assert_eq!(
        dismissed_at(&conn, clean),
        None,
        "a completed run with no attention must not be stamped with an acknowledgement the user never gave"
    );
    assert_eq!(
        dismissed_at(&conn, elsewhere),
        None,
        "bulk dismissal is scoped to the mesh it was asked about"
    );

    assert_eq!(
        dismiss_all_circuit_run_attention_inner(&conn, mesh.id).unwrap(),
        0,
        "re-running the bulk action changes nothing (idempotent)"
    );
}

/// The outstanding predicate joins steps one-to-many, so counting joined rows
/// instead of distinct runs would inflate the confirmation: a run with three
/// steps would be counted three times and the label would promise more runs than
/// exist. The count must be a count of runs.
#[test]
fn the_attention_count_counts_runs_not_joined_step_rows() {
    let mut conn = isolated_test_conn();
    let mesh = create_mesh_inner(&conn, "multi-step", "/tmp/multi-step").unwrap();
    let circuit =
        create_autopilot_circuit_inner(&conn, mesh.id, "attn", "", &sample_graph_json()).unwrap();

    // One failed run carrying several step rows — each one joins in.
    let run = create_circuit_run_locked(&mut conn, circuit.id, mesh.id, "issue:1", "{}").unwrap();
    let step = |node_id: &str| CircuitStepOp {
        node_id: node_id.into(),
        status: "completed".into(),
        outcome: Some(Some("completed".into())),
        error: None,
        agent_node_id: None,
        attempt: 1,
        fresh_attempt: false,
    };
    commit_circuit_advance_locked(
        &mut conn,
        run,
        Some("running"),
        None,
        &[
            step("implementer"),
            step("review_classifier"),
            step("verdict"),
        ],
    )
    .unwrap();
    commit_circuit_advance_locked(
        &mut conn,
        run,
        Some("failed"),
        None,
        &[
            step("implementer"),
            step("review_classifier"),
            step("verdict"),
        ],
    )
    .unwrap();

    let steps: i64 = conn
        .query_row(
            "SELECT COUNT(*) FROM autopilot_circuit_run_steps WHERE run_id = ?1",
            params![run],
            |row| row.get(0),
        )
        .unwrap();
    assert!(steps > 1, "this test needs a multi-step run (got {steps})");

    assert_eq!(
        count_outstanding_circuit_run_attention_inner(&conn, mesh.id).unwrap(),
        1,
        "one run needing attention is one run, however many steps it has"
    );
    assert_eq!(
        dismiss_all_circuit_run_attention_inner(&conn, mesh.id).unwrap(),
        1,
        "the mutation agrees with the count"
    );
}

/// The toolbar's confirmation count must equal what "Dismiss all" actually
/// acknowledges.
///
/// The Probe's ledger deliberately surfaces at most `RECOVERY_RUNS_PER_CIRCUIT`
/// (50) attention runs per circuit, while the bulk update reaches every
/// outstanding run on the mesh. Counting the ledger payload therefore
/// understates the confirmation exactly when it matters most: 75 failed runs in
/// one circuit would read "Dismiss 50" and then clear 75 — including 25 the
/// user never saw. This pins the count to the mutation's own predicate.
#[test]
fn the_attention_count_names_every_run_dismiss_all_will_touch_past_the_ledger_window() {
    let mut conn = isolated_test_conn();
    let mesh = create_mesh_inner(&conn, "over-cap", "/tmp/over-cap").unwrap();
    let circuit =
        create_autopilot_circuit_inner(&conn, mesh.id, "attn", "", &sample_graph_json()).unwrap();

    // 75 failed runs in ONE circuit: past the 50-per-circuit recovery window.
    let outstanding = 75;
    for index in 0..outstanding {
        let run = create_circuit_run_locked(
            &mut conn,
            circuit.id,
            mesh.id,
            &format!("manual:fail{index}"),
            "{}",
        )
        .unwrap();
        commit_circuit_advance_locked(
            &mut conn,
            run,
            Some("failed"),
            Some(&crate::db::circuit::context_store::ContextChange::from(
                crate::db::circuit::context_store::ContextReplacement::whole("{}"),
            )),
            &[],
        )
        .unwrap();
    }

    // The ledger really is capped — this is what made the old label wrong.
    let surfaced = list_circuits_with_recent_runs_inner(&conn, mesh.id, 10)
        .unwrap()
        .into_iter()
        .flat_map(|(_, runs)| runs.into_iter().map(|detail| detail.run.id))
        .filter(|id| (1..=(outstanding as i64)).contains(id))
        .count();
    assert!(
        surfaced < outstanding as usize,
        "this test is only meaningful while the ledger window is narrower than the real backlog (surfaced {surfaced} of {outstanding})"
    );

    // The number the confirmation shows, and the number the command changes.
    let counted = count_outstanding_circuit_run_attention_inner(&conn, mesh.id).unwrap();
    assert_eq!(
        counted, outstanding as i64,
        "the count is unbounded by the ledger window, so the label cannot understate"
    );
    let changed = dismiss_all_circuit_run_attention_inner(&conn, mesh.id).unwrap();
    assert_eq!(
        changed as i64, counted,
        "the confirmation names exactly the runs that are acknowledged"
    );
    assert_eq!(
        count_outstanding_circuit_run_attention_inner(&conn, mesh.id).unwrap(),
        0,
        "everything the confirmation promised is now acknowledged"
    );
}

/// A dismissed run must stop being force-surfaced by the 50-per-circuit recovery
/// window, or the UI would drop it from the count while the ledger kept pulling
/// it back over the ordinary history cap.
#[test]
fn dismissed_attention_stops_outranking_the_ordinary_history_window() {
    let mut conn = isolated_test_conn();
    let mesh = create_mesh_inner(&conn, "window", "/tmp/window").unwrap();
    let circuit =
        create_autopilot_circuit_inner(&conn, mesh.id, "attn", "", &sample_graph_json()).unwrap();
    let old =
        create_circuit_run_locked(&mut conn, circuit.id, mesh.id, "manual:old", "{}").unwrap();
    commit_circuit_advance_locked(
        &mut conn,
        old,
        Some("failed"),
        Some(&crate::db::circuit::context_store::ContextChange::from(
            crate::db::circuit::context_store::ContextReplacement::whole("{}"),
        )),
        &[],
    )
    .unwrap();
    // Push it far past a one-run history window with newer, clean runs.
    for index in 0..3 {
        let fresh = create_circuit_run_locked(
            &mut conn,
            circuit.id,
            mesh.id,
            &format!("manual:fresh{index}"),
            "{}",
        )
        .unwrap();
        commit_circuit_advance_locked(
            &mut conn,
            fresh,
            Some("completed"),
            Some(&crate::db::circuit::context_store::ContextChange::from(
                crate::db::circuit::context_store::ContextReplacement::whole("{}"),
            )),
            &[],
        )
        .unwrap();
    }

    let visible_ids = |conn: &Connection| -> Vec<i64> {
        list_circuits_with_recent_runs_inner(conn, mesh.id, 1)
            .unwrap()
            .into_iter()
            .flat_map(|(_, runs)| runs.into_iter().map(|detail| detail.run.id))
            .collect()
    };

    assert!(
        visible_ids(&conn).contains(&old),
        "an undismissed failed run is force-surfaced beyond the ordinary window"
    );

    dismiss_all_circuit_run_attention_inner(&conn, mesh.id).unwrap();

    assert!(
        !visible_ids(&conn).contains(&old),
        "an acknowledged run yields the recovery window slot back to newer runs"
    );
}

#[test]
fn circuit_failure_atomically_records_cleanup_and_releases_admission_lease() {
    let mut conn = isolated_test_conn();
    let mesh = create_mesh_inner(&conn, "failure-cleanup", "/tmp/failure-cleanup").unwrap();
    let circuit =
        create_autopilot_circuit_inner(&conn, mesh.id, "cleanup", "", &sample_graph_json())
            .unwrap();
    let run =
        create_circuit_run_locked(&mut conn, circuit.id, mesh.id, "manual:cleanup", "{}").unwrap();
    set_circuit_run_state_inner(&conn, run, "running").unwrap();
    assert!(reserve_circuit_agent_slots_locked(&mut conn, run, 2).unwrap());
    assert_eq!(count_active_circuit_runs_inner(&conn, mesh.id).unwrap(), 1);
    commit_circuit_advance_locked(
        &mut conn,
        run,
        Some("failed"),
        Some(&crate::db::circuit::context_store::ContextChange::from(
            crate::db::circuit::context_store::ContextReplacement::whole("{}"),
        )),
        &[],
    )
    .unwrap();
    // No worker cleanup was called: inspect the terminal transaction itself.
    let stored = get_circuit_run_inner(&conn, run).unwrap().unwrap();
    let context: serde_json::Value = serde_json::from_str(&stored.context_json).unwrap();
    assert!(context.get("cleanup.pending").is_none());
    assert_eq!(circuit_agent_slots_reserved_inner(&conn, run).unwrap(), 0);
    assert_eq!(count_active_circuit_runs_inner(&conn, mesh.id).unwrap(), 0);
}

#[test]
fn node_review_borrows_source_deduplicates_and_cancels_only_reviewer() {
    let mut conn = isolated_test_conn();
    let mesh = create_mesh_inner(&conn, "node-review-mesh", "/tmp/node-review").unwrap();
    let source = create_agent_node_inner(
        &conn,
        NewAgentNode {
            mesh_id: mesh.id,
            name: "Fix parser",
            path: &mesh.path,
            branch: "pr-head",
            env: EnvType::Windows,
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
        },
    )
    .unwrap();
    update_agent_node_status_inner(&conn, source.id, SessionStatus::Ready).unwrap();
    let run_id =
        create_node_circuit_run_locked(&mut conn, source.id, None, 3, Some("codex".into()))
            .unwrap();
    // First writer wins: a retry passing no pick, or a different one, gets the
    // existing run back untouched — neither the provider nor the round limit
    // from the later calls is applied.
    assert_eq!(
        create_node_circuit_run_locked(&mut conn, source.id, None, 3, None).unwrap(),
        run_id
    );
    assert_eq!(
        create_node_circuit_run_locked(&mut conn, source.id, None, 5, Some("anthropic".into()))
            .unwrap(),
        run_id
    );
    assert!(
        list_autopilot_circuits_inner(&conn, mesh.id)
            .unwrap()
            .is_empty(),
        "preset is hidden from user blueprints"
    );
    let preset_count: i64 = conn
        .query_row(
            "SELECT COUNT(*) FROM autopilot_circuits WHERE mesh_id = ?1 AND is_preset = 1",
            rusqlite::params![mesh.id],
            |row| row.get(0),
        )
        .unwrap();
    assert_eq!(preset_count, 1);
    let run = get_circuit_run_inner(&conn, run_id).unwrap().unwrap();
    assert_eq!(run.source_agent_node_id, Some(source.id));
    assert_eq!(
        get_autopilot_circuit_inner(&conn, run.circuit_id)
            .unwrap()
            .unwrap()
            .name,
        "Agent review"
    );
    let ctx = crate::circuit::context::CircuitContext::from_json(&run.context_json).unwrap();
    assert_eq!(ctx.source_agent_id(), Some(source.id));
    assert_eq!(ctx.get("source.base_ref"), Some(mesh.base_ref.as_str()));
    assert_eq!(
        ctx.get("review.provider"),
        Some("codex"),
        "the first picked reviewer provider survives the dedup re-creates"
    );
    assert_eq!(
        ctx.get("retry.max_retries"),
        Some("3"),
        "and so does the first round limit"
    );
    assert!(list_circuit_agent_ownerships_inner(&conn,)
        .unwrap()
        .iter()
        .any(|row| row.0 == source.id && row.1 == run_id));
    commit_circuit_advance_locked(
        &mut conn,
        run_id,
        Some("running"),
        None,
        &[CircuitStepOp {
            node_id: "reviewer".into(),
            status: "running".into(),
            outcome: None,
            error: None,
            agent_node_id: Some(123456),
            attempt: 1,
            fresh_attempt: false,
        }],
    )
    .unwrap();
    // The reviewer is launched for the borrowed source, as the spawn seam records.
    conn.execute(
        "UPDATE autopilot_circuit_run_steps SET parent_agent_node_id = ?2 WHERE run_id = ?1 AND node_id = 'reviewer'",
        params![run_id, source.id],
    )
    .unwrap();
    assert_eq!(
        cancel_circuit_run_locked(&mut conn, run_id).unwrap(),
        vec![123456]
    );
    assert!(get_agent_node_by_id_inner(&conn, source.id).is_ok());
    assert_eq!(
        list_circuit_agent_ownerships_inner(&conn, ).unwrap().iter().find(|row| row.0 == source.id).map(|row| row.4.as_str()),
        Some("cancelled"),
        "terminal source ownership remains durable; the UI mapper intentionally hides cancelled runs"
    );
    let history = list_circuits_with_recent_runs_inner(&conn, mesh.id, 10).unwrap();
    assert_eq!(
        history.len(),
        1,
        "the preset is history-visible after completion"
    );
    assert!(history[0].0.is_preset);
    assert_eq!(history[0].1[0].run.state, "cancelled");
}

#[test]
fn failed_review_continuation_keeps_history_and_borrows_the_same_worktree() {
    use super::circuit::ledger::create_node_circuit_run_recovery_locked;
    use super::circuit::recovery::review_recovery_inner;
    use crate::circuit::{context::CircuitContext, model::CircuitNodeKind};
    let mut conn = isolated_test_conn();
    let mesh = create_mesh_inner(&conn, "recovery", "/tmp/recovery").unwrap();
    let source = create_agent_node_inner(
        &conn,
        NewAgentNode {
            mesh_id: mesh.id,
            name: "Fix parser",
            path: &mesh.path,
            branch: "pr-head",
            env: EnvType::Windows,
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
        },
    )
    .unwrap();
    update_agent_node_status_inner(&conn, source.id, SessionStatus::Ready).unwrap();
    let old = create_node_circuit_run_locked(&mut conn, source.id, None, 3, Some("codex".into()))
        .unwrap();
    assert!(review_recovery_inner(&conn, old, 1)
        .unwrap_err()
        .to_string()
        .contains("Only failed"));
    commit_circuit_advance_locked(
        &mut conn,
        old,
        Some("failed"),
        None,
        &[CircuitStepOp {
            node_id: "verdict".into(),
            status: "completed".into(),
            outcome: Some(Some("working".into())),
            error: Some(Some("Latest findings".into())),
            agent_node_id: None,
            attempt: 3,
            fresh_attempt: false,
        }],
    )
    .unwrap();
    let history = get_circuit_run_inner(&conn, old).unwrap().unwrap();
    let steps = list_circuit_run_steps_inner(&conn, old).unwrap();
    assert!(review_recovery_inner(&conn, old, 0).is_err());
    let plan = review_recovery_inner(&conn, old, 1).unwrap();
    assert_eq!(plan.source_id, source.id);
    let next = create_node_circuit_run_recovery_locked(&mut conn, plan, 1).unwrap();
    let plan = review_recovery_inner(&conn, old, 1).unwrap();
    assert_eq!(
        create_node_circuit_run_recovery_locked(&mut conn, plan, 1).unwrap(),
        next,
        "double clicks reuse the active follow-up"
    );
    let new_run = get_circuit_run_inner(&conn, next).unwrap().unwrap();
    assert_eq!(new_run.state, "pending");
    assert_eq!(new_run.source_agent_node_id, Some(source.id));
    let ctx = CircuitContext::from_json(&new_run.context_json).unwrap();
    assert_eq!(
        ctx.get("recovery.from_run_id"),
        Some(old.to_string().as_str())
    );
    assert_eq!(ctx.get("retry.max_retries"), Some("1"));
    assert_eq!(get_circuit_run_inner(&conn, old).unwrap().unwrap(), history);
    assert_eq!(list_circuit_run_steps_inner(&conn, old).unwrap(), steps);
    let graph = CircuitGraph::from_json(
        &get_autopilot_circuit_inner(&conn, new_run.circuit_id)
            .unwrap()
            .unwrap()
            .graph_json,
    )
    .unwrap();
    assert!(
        matches!(&graph.node("reviewer").unwrap().kind, CircuitNodeKind::SpawnAgentNode { provider: Some(p), .. } if p == "codex")
    );
    if let CircuitNodeKind::SpawnAgentNode { prompt, .. } = &graph.node("reviewer").unwrap().kind {
        assert!(prompt.contains("{{source.output}}"));
        assert!(prompt.contains("{{retry.attempt}} of {{retry.max_retries}}"));
    }
    assert!(matches!(
        &graph.node("retry").unwrap().kind,
        CircuitNodeKind::RetryLimit { max_retries: 1 }
    ));
    assert!(
        cancel_circuit_run_locked(&mut conn, next)
            .unwrap()
            .is_empty(),
        "cancellation never owns the borrowed implementation agent"
    );
    let plan = review_recovery_inner(&conn, old, 1).unwrap();
    assert!(
        create_node_circuit_run_recovery_locked(&mut conn, plan, 1)
            .unwrap_err()
            .to_string()
            .contains("cancelled"),
        "requesting the ancestor again cannot bypass cancellation of its successor"
    );
    assert_eq!(
        get_agent_node_by_id_inner(&conn, source.id).unwrap().branch,
        source.branch
    );
}

#[test]
fn extending_legacy_local_review_accepts_the_run_482_topology() {
    use super::circuit::recovery::{extend_failed_review_locked, review_recovery_inner};
    use crate::circuit::context::CircuitContext;
    use crate::circuit::model::EdgeCondition;
    let mut conn = isolated_test_conn();
    let mesh = create_mesh_inner(&conn, "legacy review", "/tmp/legacy-review").unwrap();
    let source = create_agent_node_inner(
        &conn,
        NewAgentNode {
            mesh_id: mesh.id,
            name: "Review source",
            path: &mesh.path,
            branch: "work",
            env: EnvType::Windows,
            provider: "codex",
            worktree_name: None,
            source_issue: None,
            source_pr: None,
            source_pr_pinned_sha: None,
            use_worktree: true,
            head_repo_owner: None,
            head_repo_clone_url: None,
            worktree_path: None,
            spawn_configuration: None,
        },
    )
    .unwrap();
    update_agent_node_status_inner(&conn, source.id, SessionStatus::Ready).unwrap();
    let run_id = create_node_circuit_run_locked(&mut conn, source.id, None, 3, None).unwrap();
    let graph_json = include_str!("../../tests/fixtures/legacy-local-review-circuit.json");
    conn.execute(
        "UPDATE circuit_run_snapshots SET graph_json=?2 WHERE run_id=?1",
        params![run_id, graph_json],
    )
    .unwrap();
    commit_circuit_advance_locked(
        &mut conn,
        run_id,
        Some("failed"),
        None,
        &[CircuitStepOp {
            node_id: "verdict".into(),
            status: "completed".into(),
            outcome: Some(Some("working".into())),
            error: None,
            agent_node_id: None,
            attempt: 3,
            fresh_attempt: false,
        }],
    )
    .unwrap();
    let original = get_circuit_run_inner(&conn, run_id).unwrap().unwrap();
    let history_before: i64 = conn
        .query_row(
            "SELECT COUNT(*) FROM circuit_run_history WHERE run_id=?1",
            [run_id],
            |row| row.get(0),
        )
        .unwrap();

    assert_eq!(
        extend_failed_review_locked(&mut conn, run_id, 1).unwrap(),
        run_id
    );
    let extended = get_circuit_run_inner(&conn, run_id).unwrap().unwrap();
    assert_eq!(extended.circuit_id, original.circuit_id);
    assert_eq!(extended.source_agent_node_id, Some(source.id));
    assert_eq!(extended.state, "pending");
    let context = CircuitContext::from_json(&extended.context_json).unwrap();
    assert_eq!(context.get("retry.max_retries"), Some("4"));
    assert_eq!(context.get("retry.attempt"), Some("4"));
    let archived: String = conn
        .query_row(
            "SELECT graph_json FROM circuit_run_snapshot_history WHERE run_id=?1 AND attempt=4",
            [run_id],
            |row| row.get(0),
        )
        .unwrap();
    assert_eq!(archived, graph_json);
    assert_eq!(
        conn.query_row(
            "SELECT COUNT(*) FROM circuit_run_history WHERE run_id=?1",
            [run_id],
            |row| row.get::<_, i64>(0),
        )
        .unwrap(),
        history_before + 1
    );
    let steps = list_circuit_run_steps_inner(&conn, run_id).unwrap();
    assert_eq!(
        steps
            .iter()
            .find(|step| step.node_id == "reviewer")
            .unwrap()
            .status,
        "pending_slot"
    );
    assert!(steps
        .iter()
        .filter(|step| step.node_id != "reviewer")
        .all(|step| step.status == "completed"));

    // A near-stock graph must still be rejected if approval can be bypassed.
    set_circuit_run_state_inner(&conn, run_id, "failed").unwrap();
    let mut bypassed = CircuitGraph::from_json(graph_json).unwrap();
    bypassed
        .edges
        .iter_mut()
        .find(|edge| edge.to == "close_approved")
        .unwrap()
        .condition = EdgeCondition::Always;
    conn.execute(
        "UPDATE circuit_run_snapshots SET graph_json=?2 WHERE run_id=?1",
        params![run_id, bypassed.to_json().unwrap()],
    )
    .unwrap();
    assert!(review_recovery_inner(&conn, run_id, 5)
        .unwrap_err()
        .to_string()
        .contains("custom circuit needs manual recovery"));
}

#[test]
fn extending_failed_review_reuses_its_run_and_circuit_with_a_fresh_attempt() {
    use super::circuit::recovery::extend_failed_review_locked;
    use crate::circuit::context::CircuitContext;
    let mut conn = isolated_test_conn();
    let mesh = create_mesh_inner(&conn, "same review", "/tmp/same-review").unwrap();
    let source = create_agent_node_inner(
        &conn,
        NewAgentNode {
            mesh_id: mesh.id,
            name: "Fix parser",
            path: &mesh.path,
            branch: "work",
            env: EnvType::Windows,
            provider: "codex",
            worktree_name: None,
            source_issue: None,
            source_pr: None,
            source_pr_pinned_sha: None,
            use_worktree: true,
            head_repo_owner: None,
            head_repo_clone_url: None,
            worktree_path: None,
            spawn_configuration: None,
        },
    )
    .unwrap();
    update_agent_node_status_inner(&conn, source.id, SessionStatus::Ready).unwrap();
    let run_id =
        create_node_circuit_run_locked(&mut conn, source.id, None, 3, Some("codex".into()))
            .unwrap();
    let before = get_circuit_run_inner(&conn, run_id).unwrap().unwrap();
    commit_circuit_advance_locked(
        &mut conn,
        run_id,
        Some("failed"),
        None,
        &[CircuitStepOp {
            node_id: "verdict".into(),
            status: "completed".into(),
            outcome: Some(Some("working".into())),
            error: Some(Some("Latest findings".into())),
            agent_node_id: None,
            attempt: 3,
            fresh_attempt: false,
        }],
    )
    .unwrap();
    let prior_history: i64 = conn
        .query_row(
            "SELECT COUNT(*) FROM circuit_run_history WHERE run_id=?1",
            [run_id],
            |r| r.get(0),
        )
        .unwrap();
    let original_graph: String = conn
        .query_row(
            "SELECT graph_json FROM circuit_run_snapshots WHERE run_id=?1",
            [run_id],
            |r| r.get(0),
        )
        .unwrap();
    conn.execute(
        "DELETE FROM circuit_run_snapshots WHERE run_id=?1",
        [run_id],
    )
    .unwrap();
    assert_eq!(
        extend_failed_review_locked(&mut conn, run_id, 1).unwrap(),
        run_id
    );
    let after = get_circuit_run_inner(&conn, run_id).unwrap().unwrap();
    assert_eq!(after.circuit_id, before.circuit_id);
    assert_eq!(after.state, "pending");
    assert_eq!(
        CircuitContext::from_json(&after.context_json)
            .unwrap()
            .get("retry.max_retries"),
        Some("4")
    );
    assert_eq!(
        conn.query_row("SELECT COUNT(*) FROM autopilot_circuits", [], |r| r
            .get::<_, i64>(0))
            .unwrap(),
        1
    );
    assert_eq!(
        conn.query_row("SELECT COUNT(*) FROM autopilot_circuit_runs", [], |r| r
            .get::<_, i64>(0))
            .unwrap(),
        1
    );
    let archived_graph: String = conn
        .query_row(
            "SELECT graph_json FROM circuit_run_snapshot_history WHERE run_id=?1 AND attempt=4",
            [run_id],
            |r| r.get(0),
        )
        .unwrap();
    assert_eq!(
        archived_graph, original_graph,
        "the replaced graph must survive without an existing snapshot row"
    );
    assert!(
        conn.query_row(
            "SELECT EXISTS(SELECT 1 FROM circuit_run_snapshots WHERE run_id=?1)",
            [run_id],
            |r| r.get::<_, bool>(0)
        )
        .unwrap(),
        "the review-only snapshot must be upserted for legacy runs"
    );
    assert_eq!(
        count_retained_circuit_agent_nodes_total_inner(&conn).unwrap(),
        0,
        "a manually borrowed source is not an Autopilot pool agent"
    );
    let steps = list_circuit_run_steps_inner(&conn, run_id).unwrap();
    assert_eq!(
        steps
            .iter()
            .find(|s| s.node_id == "reviewer")
            .unwrap()
            .attempt,
        4
    );
    assert!(steps
        .iter()
        .all(|s| s.node_id != "implementer" && s.node_id != "open_pr"));
    let mut view = crate::circuit::stepper::RunView {
        run_id,
        graph: CircuitGraph::from_json(
            &conn
                .query_row(
                    "SELECT graph_json FROM circuit_run_snapshots WHERE run_id=?1",
                    [run_id],
                    |row| row.get::<_, String>(0),
                )
                .unwrap(),
        )
        .unwrap(),
        state: crate::circuit::stepper::RunState::Pending,
        context: CircuitContext::from_json(&after.context_json).unwrap(),
        steps: steps
            .into_iter()
            .map(|step| crate::circuit::stepper::StepView {
                node_id: step.node_id,
                status: crate::circuit::stepper::StepStatus::from_db_str(&step.status),
                outcome: step
                    .outcome
                    .as_deref()
                    .and_then(crate::circuit::model::StepOutcome::from_db_str),
                error: step.error_message,
                agent_node_id: step.agent_node_id,
                attempt: step.attempt,
            })
            .collect(),
    };
    use crate::circuit::stepper::{advance, Capacity, CircuitEvent, Effect, StepStatus};
    advance(&mut view, &CircuitEvent::Triggered);
    let tick = advance(
        &mut view,
        &CircuitEvent::Tick(Capacity {
            agent_free_slots: 2,
        }),
    );
    assert_eq!(view.step("reviewer").unwrap().status, StepStatus::Running);
    assert!(tick.effects.iter().any(
        |effect| matches!(effect, Effect::SpawnAgentNode { node_id } if node_id == "reviewer")
    ));
    for already_published in ["publish", "await_publish", "publish_ready"] {
        assert_eq!(
            view.step(already_published).unwrap().status,
            StepStatus::Completed,
            "an extension reviews the retained work without asking the source to publish again"
        );
    }
    assert_eq!(view.step("reviewer").unwrap().attempt, 4);
    assert!(
        conn.query_row(
            "SELECT COUNT(*) FROM circuit_run_history WHERE run_id=?1",
            [run_id],
            |r| r.get::<_, i64>(0)
        )
        .unwrap()
            > prior_history
    );
    assert_eq!(
        extend_failed_review_locked(&mut conn, run_id, 1).unwrap(),
        run_id
    );
    assert_eq!(
        CircuitContext::from_json(
            &get_circuit_run_inner(&conn, run_id)
                .unwrap()
                .unwrap()
                .context_json
        )
        .unwrap()
        .get("retry.max_retries"),
        Some("4")
    );
    commit_circuit_advance_locked(
        &mut conn,
        run_id,
        Some("failed"),
        None,
        &[CircuitStepOp {
            node_id: "verdict".into(),
            status: "completed".into(),
            outcome: Some(Some("working".into())),
            error: Some(Some("More findings".into())),
            agent_node_id: None,
            attempt: 4,
            fresh_attempt: false,
        }],
    )
    .unwrap();
    assert_eq!(
        extend_failed_review_locked(&mut conn, run_id, 1).unwrap(),
        run_id
    );
    let final_context = CircuitContext::from_json(
        &get_circuit_run_inner(&conn, run_id)
            .unwrap()
            .unwrap()
            .context_json,
    )
    .unwrap();
    assert_eq!(final_context.get("retry.max_retries"), Some("5"));
    assert_eq!(
        list_circuit_run_steps_inner(&conn, run_id)
            .unwrap()
            .iter()
            .find(|s| s.node_id == "reviewer")
            .unwrap()
            .attempt,
        5
    );
    assert_eq!(
        conn.query_row("SELECT COUNT(*) FROM autopilot_circuit_runs", [], |r| r
            .get::<_, i64>(0))
            .unwrap(),
        1
    );
    cancel_circuit_run_locked(&mut conn, run_id).unwrap();
    assert!(extend_failed_review_locked(&mut conn, run_id, 1)
        .unwrap_err()
        .to_string()
        .contains("Cancelled reviews require a fresh review"));
}

#[test]
fn extending_issue_review_replays_neither_implementation_nor_publication() {
    use super::circuit::recovery::extend_failed_review_locked;
    use crate::circuit::model::{CircuitNodeKind, GithubActionKind};
    let mut conn = isolated_test_conn();
    let mesh = create_mesh_inner(&conn, "issue extension", "/tmp/issue-extension").unwrap();
    let source = create_agent_node_inner(
        &conn,
        NewAgentNode {
            mesh_id: mesh.id,
            name: "PR fixes",
            path: &mesh.path,
            branch: "work",
            env: EnvType::Windows,
            provider: "codex",
            worktree_name: None,
            source_issue: None,
            source_pr: None,
            source_pr_pinned_sha: None,
            use_worktree: true,
            head_repo_owner: None,
            head_repo_clone_url: None,
            worktree_path: None,
            spawn_configuration: None,
        },
    )
    .unwrap();
    update_agent_node_status_inner(&conn, source.id, SessionStatus::Ready).unwrap();
    let graph = CircuitGraph::issue_driven_autopilot_review("ready-for-agent");
    let circuit =
        create_autopilot_circuit_inner(&conn, mesh.id, "PR review", "", &graph.to_json().unwrap())
            .unwrap();
    let run_id = create_circuit_run_locked(
        &mut conn,
        circuit.id,
        mesh.id,
        "issue:9",
        r#"{"pr.number":"9","pr.url":"https://github.com/test/repo/pull/9"}"#,
    )
    .unwrap();
    commit_circuit_advance_locked(
        &mut conn,
        run_id,
        Some("failed"),
        None,
        &[
            CircuitStepOp {
                node_id: "implementer".into(),
                status: "completed".into(),
                outcome: Some(Some("completed".into())),
                error: None,
                agent_node_id: Some(source.id),
                attempt: 1,
                fresh_attempt: false,
            },
            CircuitStepOp {
                node_id: "review_classifier".into(),
                status: "completed".into(),
                outcome: Some(Some("working".into())),
                error: None,
                agent_node_id: None,
                attempt: 3,
                fresh_attempt: false,
            },
        ],
    )
    .unwrap();
    assert_eq!(
        extend_failed_review_locked(&mut conn, run_id, 1).unwrap(),
        run_id
    );
    let run = get_circuit_run_inner(&conn, run_id).unwrap().unwrap();
    assert_eq!(run.circuit_id, circuit.id);
    assert_eq!(run.source_agent_node_id, Some(source.id));
    assert_eq!(
        count_retained_circuit_agent_nodes_total_inner(&conn).unwrap(),
        1,
        "the borrowed former circuit agent still counts against the optional global pool"
    );
    conn.execute(
        "UPDATE autopilot_circuit_runs SET state='failed' WHERE id=?1",
        [run_id],
    )
    .unwrap();
    assert_eq!(
        count_retained_circuit_agent_nodes_total_inner(&conn).unwrap(),
        1,
        "terminal extended runs still count their retained Circuit-owned source agent"
    );
    assert!(run
        .context_json
        .contains("https://github.com/test/repo/pull/9"));
    let snapshot = CircuitGraph::from_json(
        &conn
            .query_row(
                "SELECT graph_json FROM circuit_run_snapshots WHERE run_id=?1",
                [run_id],
                |row| row.get::<_, String>(0),
            )
            .unwrap(),
    )
    .unwrap();
    assert!(snapshot.node("implementer").is_none());
    assert!(!snapshot.nodes.iter().any(|node| matches!(
        node.kind,
        CircuitNodeKind::GithubAction {
            action: GithubActionKind::OpenPr,
            ..
        }
    )));
    assert_eq!(
        list_circuit_run_steps_inner(&conn, run_id)
            .unwrap()
            .iter()
            .find(|s| s.node_id == "reviewer")
            .unwrap()
            .attempt,
        4
    );
    assert_eq!(
        conn.query_row("SELECT COUNT(*) FROM autopilot_circuit_runs", [], |r| r
            .get::<_, i64>(0))
            .unwrap(),
        1
    );
}

#[test]
fn review_continuation_follows_failed_generations_and_reuses_success() {
    use super::circuit::ledger::create_node_circuit_run_recovery_locked;
    use super::circuit::recovery::review_recovery_inner;
    use crate::circuit::context::CircuitContext;
    let mut conn = isolated_test_conn();
    let mesh = create_mesh_inner(&conn, "review-lineage", "/tmp/review-lineage").unwrap();
    let source = create_agent_node_inner(
        &conn,
        NewAgentNode {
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
        },
    )
    .unwrap();
    update_agent_node_status_inner(&conn, source.id, SessionStatus::Ready).unwrap();
    let root = create_node_circuit_run_locked(&mut conn, source.id, None, 3, Some("codex".into()))
        .unwrap();
    let fail = |conn: &mut Connection, id| {
        commit_circuit_advance_locked(
            conn,
            id,
            Some("failed"),
            None,
            &[CircuitStepOp {
                node_id: "verdict".into(),
                status: "failed".into(),
                outcome: Some(Some("failed".into())),
                error: Some(Some("Needs another review".into())),
                agent_node_id: None,
                attempt: 1,
                fresh_attempt: false,
            }],
        )
        .unwrap()
    };
    fail(&mut conn, root);
    let plan = review_recovery_inner(&conn, root, 1).unwrap();
    let second = create_node_circuit_run_recovery_locked(&mut conn, plan, 1).unwrap();
    fail(&mut conn, second);
    let plan = review_recovery_inner(&conn, root, 1).unwrap();
    let third = create_node_circuit_run_recovery_locked(&mut conn, plan, 1).unwrap();
    assert_ne!(third, second);
    let run = get_circuit_run_inner(&conn, third).unwrap().unwrap();
    assert_eq!(
        CircuitContext::from_json(&run.context_json)
            .unwrap()
            .get("recovery.from_run_id"),
        Some(second.to_string().as_str())
    );
    commit_circuit_advance_locked(&mut conn, third, Some("completed"), None, &[]).unwrap();
    let plan = review_recovery_inner(&conn, root, 1).unwrap();
    assert_eq!(
        create_node_circuit_run_recovery_locked(&mut conn, plan, 1).unwrap(),
        third
    );
    assert_eq!(
        conn.query_row("SELECT COUNT(*) FROM autopilot_circuit_runs", [], |r| r
            .get::<_, i64>(0))
            .unwrap(),
        3
    );
}

#[test]
fn failed_pr_review_continuation_preserves_scope_and_fences_cleanup() {
    use super::circuit::ledger::create_node_circuit_run_recovery_locked;
    use super::circuit::recovery::review_recovery_inner;
    use crate::circuit::{context::CircuitContext, model::CircuitNodeKind};
    let mut conn = isolated_test_conn();
    let mesh = create_mesh_inner(&conn, "pr-recovery", "/tmp/pr-recovery").unwrap();
    let source = create_agent_node_inner(
        &conn,
        NewAgentNode {
            mesh_id: mesh.id,
            name: "PR fixes",
            path: &mesh.path,
            branch: "pr-head",
            env: EnvType::Windows,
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
        },
    )
    .unwrap();
    update_agent_node_status_inner(&conn, source.id, SessionStatus::Ready).unwrap();
    let graph = CircuitGraph::issue_driven_autopilot_review("autopilot");
    let circuit =
        create_autopilot_circuit_inner(&conn, mesh.id, "PR review", "", &graph.to_json().unwrap())
            .unwrap();
    let old = create_circuit_run_locked(&mut conn, circuit.id, mesh.id, "issue:7", r#"{"pr.number":"7","pr.url":"https://github.com/test/repo/pull/7","node.reviewer.output":"OLD REPORT"}"#).unwrap();
    assert!(review_recovery_inner(&conn, old, 1).is_err());
    let op = |node_id: &str, agent_node_id| CircuitStepOp {
        node_id: node_id.into(),
        status: "completed".into(),
        outcome: Some(Some("working".into())),
        error: None,
        agent_node_id,
        attempt: 3,
        fresh_attempt: false,
    };
    commit_circuit_advance_locked(
        &mut conn,
        old,
        Some("failed"),
        None,
        &[
            op("implementer", Some(source.id)),
            op("review_classifier", None),
        ],
    )
    .unwrap();
    let plan = review_recovery_inner(&conn, old, 1).unwrap();
    if let CircuitNodeKind::SpawnAgentNode { prompt, .. } =
        &plan.graph.node("reviewer").unwrap().kind
    {
        assert!(prompt.contains("https://github.com/test/repo/pull/7"));
    } else {
        panic!("missing reviewer");
    }
    if let CircuitNodeKind::InjectPty {
        prompt,
        target_node_id,
    } = &plan.graph.node("feedback").unwrap().kind
    {
        assert_eq!(target_node_id.as_deref(), Some("$source"));
        assert!(prompt.contains("update the PR"));
        let mut context = CircuitContext::new();
        context.set("node.reviewer.output", "NEW REPORT");
        assert!(context.resolve(prompt).contains("NEW REPORT"));
        assert!(!prompt.contains("OLD REPORT"));
    } else {
        panic!("missing feedback");
    }
    // The implementation agent is never claimed by new cleanup, but a request
    // recorded by an older build can still be mid-flight when the user asks
    // for another review; the recovery must wait for it rather than race it.
    let cleanup = "legacy-cleanup".to_string();
    conn.execute(
        "INSERT INTO agent_node_lifecycle_leases (node_id, cleanup_requested, cleanup_generation, cleanup_expires_at)
         VALUES (?1, 1, ?2, unixepoch() + 300)",
        params![source.id, cleanup],
    )
    .unwrap();
    assert!(create_node_circuit_run_recovery_locked(&mut conn, plan, 1)
        .unwrap_err()
        .to_string()
        .contains("still being stopped"));
    assert_eq!(count_active_circuit_runs_inner(&conn, mesh.id).unwrap(), 0);
    release_circuit_agent_cleanup_inner(&conn, source.id, &cleanup).unwrap();
    let plan = review_recovery_inner(&conn, old, 1).unwrap();
    let next = create_node_circuit_run_recovery_locked(&mut conn, plan, 1).unwrap();
    assert_eq!(
        get_circuit_run_inner(&conn, next).unwrap().unwrap().state,
        "pending"
    );
    assert!(
        claim_circuit_agent_cleanup_inner(&conn, source.id)
            .unwrap()
            .is_none(),
        "new borrower fences subsequent cleanup"
    );
}

#[test]
fn node_circuit_rejects_other_mesh_and_nonmanual_blueprints() {
    let mut conn = isolated_test_conn();
    let mesh = create_mesh_inner(&conn, "node-workflow-mesh", "/tmp/node-workflow").unwrap();
    let other = create_mesh_inner(&conn, "node-other-mesh", "/tmp/node-other").unwrap();
    let source = create_agent_node_inner(
        &conn,
        NewAgentNode {
            mesh_id: mesh.id,
            name: "Source",
            path: &mesh.path,
            branch: "main",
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
        },
    )
    .unwrap();
    update_agent_node_status_inner(&conn, source.id, SessionStatus::Ready).unwrap();
    let foreign =
        create_autopilot_circuit_inner(&conn, other.id, "foreign", "", &sample_graph_json())
            .unwrap();
    assert!(
        create_node_circuit_run_locked(&mut conn, source.id, Some(foreign.id), 3, None)
            .unwrap_err()
            .to_string()
            .contains("manual Circuit")
    );
    let interval = CircuitGraph::triggered_skeleton(
        "task",
        crate::circuit::model::CircuitNodeKind::Interval {
            interval_seconds: 60,
        },
    );
    let timed =
        create_autopilot_circuit_inner(&conn, mesh.id, "timed", "", &interval.to_json().unwrap())
            .unwrap();
    assert!(create_node_circuit_run_locked(&mut conn, source.id, Some(timed.id), 3, None).is_err());
    let manual =
        create_autopilot_circuit_inner(&conn, mesh.id, "manual", "", &sample_graph_json()).unwrap();
    let run =
        create_node_circuit_run_locked(&mut conn, source.id, Some(manual.id), 3, None).unwrap();
    assert_eq!(
        get_circuit_run_inner(&conn, run)
            .unwrap()
            .unwrap()
            .circuit_id,
        manual.id
    );
    cancel_circuit_run_locked(&mut conn, run).unwrap();
    // An authored Circuit carries its reviewer provider in its graph, so the
    // title-bar override must not leak into the run context. Assert the exact
    // preserved value (not merely "not codex"): with the override the context
    // must equal the same no-override run's context, so "ignored" is
    // distinguishable from "clobbered with an empty string".
    let expected_reviewer = crate::preferences::reviewer_provider().unwrap_or_default();
    let run_context = crate::circuit::context::CircuitContext::from_json(
        &get_circuit_run_inner(&conn, run)
            .unwrap()
            .unwrap()
            .context_json,
    )
    .unwrap();
    let rerun = create_node_circuit_run_locked(
        &mut conn,
        source.id,
        Some(manual.id),
        3,
        Some("codex".into()),
    )
    .unwrap();
    let rerun_context = crate::circuit::context::CircuitContext::from_json(
        &get_circuit_run_inner(&conn, rerun)
            .unwrap()
            .unwrap()
            .context_json,
    )
    .unwrap();
    assert!(rerun != run, "the cancelled run was replaced");
    assert_eq!(
        run_context.get("review.provider"),
        Some(expected_reviewer.as_str())
    );
    assert_eq!(
        rerun_context.get("review.provider"),
        Some(expected_reviewer.as_str()),
        "the authored-Circuit override is ignored, not applied",
    );
}

#[test]
fn node_review_rejects_terminal_reviewer_and_collapses_blank() {
    let mut conn = isolated_test_conn();
    let mesh = create_mesh_inner(
        &conn,
        "node-review-validation-mesh",
        "/tmp/node-review-validation",
    )
    .unwrap();
    let source = create_agent_node_inner(
        &conn,
        NewAgentNode {
            mesh_id: mesh.id,
            name: "Validated",
            path: &mesh.path,
            branch: "main",
            env: EnvType::Windows,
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
        },
    )
    .unwrap();
    update_agent_node_status_inner(&conn, source.id, SessionStatus::Ready).unwrap();
    // The picker disables ineligible harnesses, but the backend holds its
    // own invariant: the spawn cascade treats any non-empty string as the
    // preset winner, so an unchecked invoke would otherwise spawn the
    // "reviewer" on a harness that can never yield a turn. Bare, padded,
    // and composite (the harness segment decides) all reject.
    for picked in ["terminal", "  terminal  ", "terminal:minimax"] {
        let err =
            create_node_circuit_run_locked(&mut conn, source.id, None, 3, Some(picked.into()))
                .unwrap_err()
                .to_string();
        assert!(
            err.contains("Terminal"),
            "{picked:?} must be rejected, got {err:?}"
        );
    }
    // Issue #1816 also refused `dsh` and `freebuff` here for lacking a hook
    // or watcher. They now hand off through their result file and pass the
    // same gate as any eligible harness (`ledger::reviewer_tests`), so only
    // the plain shell is refused.
    // A blank pick is not an error — it means "inherit", so the run keeps the
    // app-wide Reviewer provider snapshot it would have had anyway.
    let run =
        create_node_circuit_run_locked(&mut conn, source.id, None, 3, Some("   ".into())).unwrap();
    let ctx = crate::circuit::context::CircuitContext::from_json(
        &get_circuit_run_inner(&conn, run)
            .unwrap()
            .unwrap()
            .context_json,
    )
    .unwrap();
    assert_eq!(
        ctx.get("review.provider"),
        Some(
            crate::preferences::reviewer_provider()
                .unwrap_or_default()
                .as_str()
        ),
        "a blank pick collapses to the app-wide snapshot",
    );
}

/// Issue #1816 review: an authored Circuit ignores the per-run reviewer
/// override, so validation must not reject an authored call over a value
/// it never uses — even a stale ineligible one.
#[test]
fn node_review_ignores_ineligible_override_for_authored_circuit() {
    let mut conn = isolated_test_conn();
    let mesh =
        create_mesh_inner(&conn, "authored-override-mesh", "/tmp/authored-override").unwrap();
    let source = create_agent_node_inner(
        &conn,
        NewAgentNode {
            mesh_id: mesh.id,
            name: "Authored",
            path: &mesh.path,
            branch: "main",
            env: EnvType::Windows,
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
        },
    )
    .unwrap();
    update_agent_node_status_inner(&conn, source.id, SessionStatus::Ready).unwrap();
    let manual =
        create_autopilot_circuit_inner(&conn, mesh.id, "manual", "", &sample_graph_json()).unwrap();
    // Would be refused on the built-in preset path; the authored path
    // ignores the value entirely, so the run mints.
    let run = create_node_circuit_run_locked(
        &mut conn,
        source.id,
        Some(manual.id),
        3,
        Some("freebuff".into()),
    )
    .unwrap();
    let ctx = crate::circuit::context::CircuitContext::from_json(
        &get_circuit_run_inner(&conn, run)
            .unwrap()
            .unwrap()
            .context_json,
    )
    .unwrap();
    assert_eq!(
        ctx.get("review.provider"),
        Some(
            crate::preferences::reviewer_provider()
                .unwrap_or_default()
                .as_str()
        ),
        "the authored-Circuit override is ignored, not applied",
    );
}

/// Issue #1816 review (inherit path): on a blank per-run override the run
/// snapshots the stored app-wide Reviewer provider, so a stale ineligible
/// value stored there (e.g. before the settings gate existed) must refuse
/// the mint with Settings guidance instead of producing a run whose
/// reviewer can never yield. The store below is this test's own, so the
/// stored value never reaches the real `preferences.json` (issue #1482).
#[test]
fn node_review_refuses_stale_ineligible_app_wide_reviewer_on_inherit() {
    let store = crate::preferences::PreferencesStore::new(std::env::temp_dir().join(format!(
        "buildmesh-circuit-reviewer-inherit-{}-{}",
        std::process::id(),
        chrono::Utc::now().timestamp_nanos_opt().unwrap_or(0),
    )));
    // Store the stale value directly, bypassing the now-validating
    // settings command — that is exactly the pre-gate state under test.
    store
        .save(crate::preferences::AppPreferences {
            reviewer_provider: Some("terminal".to_string()),
            ..Default::default()
        })
        .expect("store stale app-wide reviewer");
    let mut conn = isolated_test_conn();
    let mesh = create_mesh_inner(&conn, "inherit-gate-mesh", "/tmp/inherit-gate").unwrap();
    let source = create_agent_node_inner(
        &conn,
        NewAgentNode {
            mesh_id: mesh.id,
            name: "Inherit",
            path: &mesh.path,
            branch: "main",
            env: EnvType::Windows,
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
        },
    )
    .unwrap();
    update_agent_node_status_inner(&conn, source.id, SessionStatus::Ready).unwrap();
    let err = create_node_circuit_run_locked_from(&mut conn, &store, source.id, None, 3, None)
        .unwrap_err()
        .to_string();
    assert!(
        err.contains("Terminal"),
        "stale value must name the harness, got {err:?}"
    );
    assert!(
        err.contains("Settings"),
        "stale value must point at Settings, got {err:?}"
    );
    // An eligible stored value still inherits silently.
    store
        .save(crate::preferences::AppPreferences {
            reviewer_provider: Some("codex".to_string()),
            ..Default::default()
        })
        .expect("store eligible app-wide reviewer");
    let run =
        create_node_circuit_run_locked_from(&mut conn, &store, source.id, None, 3, None).unwrap();
    let ctx = crate::circuit::context::CircuitContext::from_json(
        &get_circuit_run_inner(&conn, run)
            .unwrap()
            .unwrap()
            .context_json,
    )
    .unwrap();
    assert_eq!(ctx.get("review.provider"), Some("codex"));
}

#[test]
fn node_review_uses_mesh_reviewer_provider_over_app_wide() {
    let dir = tempfile::tempdir().unwrap();
    let store = crate::preferences::PreferencesStore::new(dir.path().to_path_buf());
    store
        .save(crate::preferences::AppPreferences {
            reviewer_provider: Some("codex".to_string()),
            ..Default::default()
        })
        .expect("store app-wide reviewer");
    let mut conn = isolated_test_conn();
    let mesh = create_mesh_inner(
        &conn,
        "mesh-reviewer-override",
        "/tmp/mesh-reviewer-override",
    )
    .unwrap();
    conn.execute(
        "UPDATE meshes SET reviewer_provider = ?1 WHERE id = ?2",
        rusqlite::params!["cline", mesh.id],
    )
    .unwrap();
    let source = create_agent_node_inner(
        &conn,
        NewAgentNode {
            mesh_id: mesh.id,
            name: "Mesh Reviewer",
            path: &mesh.path,
            branch: "main",
            env: EnvType::Windows,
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
        },
    )
    .unwrap();
    update_agent_node_status_inner(&conn, source.id, SessionStatus::Ready).unwrap();
    let run =
        create_node_circuit_run_locked_from(&mut conn, &store, source.id, None, 3, None).unwrap();
    let ctx = crate::circuit::context::CircuitContext::from_json(
        &get_circuit_run_inner(&conn, run)
            .unwrap()
            .unwrap()
            .context_json,
    )
    .unwrap();
    assert_eq!(
        ctx.get("review.provider"),
        Some("cline"),
        "the Mesh Reviewer provider overrides the app-wide Reviewer provider"
    );
}

// Circuit CRUD + persistence across "restarts" (re-open reads).

#[test]
fn circuit_crud_round_trips_all_fields() {
    let mut conn = isolated_test_conn();
    let mesh = create_mesh_inner(&conn, "circuit-crud-mesh", "/tmp/circuit-crud").unwrap();

    let created = create_autopilot_circuit_inner(
        &conn,
        mesh.id,
        "nightly-sweep",
        "desc",
        &sample_graph_json(),
    )
    .unwrap();
    assert_eq!(created.mesh_id, mesh.id);
    assert_eq!(created.name, "nightly-sweep");
    assert_eq!(created.description, "desc");
    assert!(
        !created.enabled,
        "circuits default to disabled (draft-first, issue #1356)"
    );
    // graph_json round-trips back into the parsed AST.
    let parsed = CircuitGraph::from_json(&created.graph_json).unwrap();
    assert_eq!(parsed.nodes.len(), 4);

    let listed = list_autopilot_circuits_inner(&conn, mesh.id).unwrap();
    assert_eq!(listed.len(), 1);
    assert_eq!(listed[0].id, created.id);

    // Enable/disable round-trips (the Probe tab's toggle).
    assert!(!listed[0].enabled);
    set_autopilot_circuit_enabled_inner(&conn, created.id, true).unwrap();
    let enabled = get_autopilot_circuit_inner(&conn, created.id)
        .unwrap()
        .unwrap();
    assert!(enabled.enabled);
    set_autopilot_circuit_enabled_inner(&conn, created.id, false).unwrap();
    let disabled = get_autopilot_circuit_inner(&conn, created.id)
        .unwrap()
        .unwrap();
    assert!(!disabled.enabled);

    delete_autopilot_circuit_locked(&mut conn, created.id).unwrap();
    assert!(get_autopilot_circuit_inner(&conn, created.id)
        .unwrap()
        .is_none());
    assert!(list_autopilot_circuits_inner(&conn, mesh.id)
        .unwrap()
        .is_empty());
}

#[test]
fn create_autopilot_circuit_is_draft_first_disabled() {
    let mut conn = isolated_test_conn();
    let mesh = create_mesh_inner(&conn, "circuit-draft-mesh", "/tmp/circuit-draft").unwrap();
    let created =
        create_autopilot_circuit_inner(&conn, mesh.id, "still-authoring", "", &sample_graph_json())
            .unwrap();
    assert!(!created.enabled);

    // Fresh-DB column default matches the INSERT (issue #1356).
    let dflt: Option<String> = {
        let db = &conn;
        db.query_row(
            "SELECT dflt_value FROM pragma_table_info('autopilot_circuits') WHERE name = 'enabled'",
            [],
            |row| row.get(0),
        )
        .unwrap()
    };
    assert_eq!(dflt.as_deref(), Some("0"));

    // Trigger Now is the dry-run seam and must mint a run while disabled.
    let run_id =
        crate::commands::circuit::trigger_circuit_now_locked(&mut conn, created.id).unwrap();
    let run = get_circuit_run_inner(&conn, run_id).unwrap().unwrap();
    assert_eq!(run.circuit_id, created.id);
    assert_eq!(run.state, "pending");
    assert!(
        run.trigger_identity.starts_with("manual:"),
        "manual identity, got {}",
        run.trigger_identity
    );
}

#[test]
fn update_autopilot_circuit_graph_persists_a_new_blueprint() {
    // Issue #1209: the canvas editor's save seam. The whole graph_json
    // is replaced and round-trips back into the AST; other columns
    // (name, enabled) are untouched.
    let conn = isolated_test_conn();
    let mesh = create_mesh_inner(
        &conn,
        "circuit-update-graph-mesh",
        "/tmp/circuit-update-graph",
    )
    .unwrap();
    let created =
        create_autopilot_circuit_inner(&conn, mesh.id, "editable", "desc", &sample_graph_json())
            .unwrap();

    let new_graph = CircuitGraph {
        version: 1,
        blueprint: None,
        nodes: vec![
            crate::circuit::model::CircuitNode {
                id: "trigger".into(),
                kind: crate::circuit::model::CircuitNodeKind::Manual,
            },
            crate::circuit::model::CircuitNode {
                id: "verify".into(),
                kind: crate::circuit::model::CircuitNodeKind::DeterministicVerification {
                    command: "cargo test".into(),
                    target_node_id: None,
                    timeout_seconds: None,
                },
            },
        ],
        edges: vec![crate::circuit::model::CircuitEdge {
            from: "trigger".into(),
            to: "verify".into(),
            condition: crate::circuit::model::EdgeCondition::OnOutcome(
                crate::circuit::model::StepOutcome::Green,
            ),
        }],
    };
    update_autopilot_circuit_graph_inner(&conn, created.id, &new_graph.to_json().unwrap()).unwrap();

    let reloaded = get_autopilot_circuit_inner(&conn, created.id)
        .unwrap()
        .unwrap();
    assert_eq!(reloaded.name, "editable");
    assert!(
        !reloaded.enabled,
        "graph save must not flip the draft-first enabled flag"
    );
    let parsed = CircuitGraph::from_json(&reloaded.graph_json).unwrap();
    assert_eq!(parsed, new_graph);

    // A stale editor saving against a deleted circuit must error, not
    // silently no-op (review finding: rows_affected == 0 returned Ok).
    let missing = update_autopilot_circuit_graph_inner(&conn, 999_999, &sample_graph_json());
    assert!(missing.is_err());
}

#[test]
fn circuits_persist_across_a_restart_equivalent_evolution_rerun() {
    let conn = isolated_test_conn();
    // Every app start runs `db::init` → `evolve_to` against the existing
    // file. Simulate that on the live global DB: the migration rerun
    // must be a no-op for circuit rows (no drops, no resets), so an
    // enabled circuit survives restarts.
    let mesh = create_mesh_inner(&conn, "circuit-persist-mesh", "/tmp/circuit-persist").unwrap();
    let created =
        create_autopilot_circuit_inner(&conn, mesh.id, "survivor", "", &sample_graph_json())
            .unwrap();
    set_autopilot_circuit_enabled_inner(&conn, created.id, true).unwrap();

    {
        // Re-running the migration against the in-memory DB must be a no-op
        // for circuit rows (no drops, no resets), so an enabled circuit
        // survives restarts.
        crate::db::migrations::evolve_to(crate::db::migrations::SCHEMA_VERSION, &conn).unwrap();
    }

    let after = get_autopilot_circuit_inner(&conn, created.id)
        .unwrap()
        .unwrap();
    assert_eq!(after.name, "survivor");
    assert!(
        after.enabled,
        "an explicitly enabled circuit must survive evolve_to"
    );
}

// Runs + steps ledger.

#[test]
fn run_and_step_ledger_records_status_outcome_and_timestamps() {
    let mut conn = isolated_test_conn();
    let mesh = create_mesh_inner(&conn, "circuit-ledger-mesh", "/tmp/circuit-ledger").unwrap();
    let circuit =
        create_autopilot_circuit_inner(&conn, mesh.id, "ledgered", "", &sample_graph_json())
            .unwrap();

    let run_id = create_circuit_run_locked(
        &mut conn,
        circuit.id,
        mesh.id,
        "manual:1234",
        r#"{"circuit.name":"ledgered"}"#,
    )
    .unwrap();
    let runs = list_circuit_runs_inner(&conn, circuit.id, 10).unwrap();
    assert_eq!(runs.len(), 1);
    assert_eq!(runs[0].state, "pending");
    assert_eq!(runs[0].trigger_identity, "manual:1234");
    // The run's seeded template context round-trips (Trigger Now writes
    // `circuit.*` before the worker ever sees the row).
    assert_eq!(runs[0].context_json, r#"{"circuit.name":"ledgered"}"#);

    // One atomic advance: trigger completes, spawn starts.
    commit_circuit_advance_locked(
        &mut conn,
        run_id,
        Some("running"),
        Some(&crate::db::circuit::context_store::ContextChange::from(
            crate::db::circuit::context_store::ContextReplacement::whole(
                r#"{"circuit.name":"ledgered"}"#,
            ),
        )),
        &[
            CircuitStepOp {
                node_id: "trigger".into(),
                status: "completed".into(),
                outcome: Some(Some("completed".into())),
                error: None,
                agent_node_id: None,
                attempt: 1,
                fresh_attempt: false,
            },
            CircuitStepOp {
                node_id: "spawn".into(),
                status: "running".into(),
                outcome: None,
                error: None,
                agent_node_id: None,
                attempt: 1,
                fresh_attempt: false,
            },
        ],
    )
    .unwrap();

    let steps = list_circuit_run_steps_inner(&conn, run_id).unwrap();
    assert_eq!(steps.len(), 2);
    let spawn_step = steps.iter().find(|s| s.node_id == "spawn").unwrap();
    assert_eq!(spawn_step.status, "running");
    assert!(spawn_step.outcome.is_none());
    assert!(spawn_step.started_at.is_some(), "insert stamps started_at");
    assert!(
        spawn_step.completed_at.is_none(),
        "non-terminal step has no completed_at"
    );
    assert_eq!(spawn_step.attempt, 1);

    // A stale worker association is a harmless no-op, not a rusqlite
    // QueryReturnedNoRows sentinel from an UPDATE with zero matches.
    assert!(
        !set_circuit_step_agent_node_with_parent_inner(&conn, run_id, "missing", 899, None)
            .unwrap()
    );
    // Attach the spawned agent node, then finish the step.
    set_circuit_step_agent_node_with_parent_inner(&conn, run_id, "spawn", 900, None).unwrap();
    commit_circuit_advance_locked(
        &mut conn,
        run_id,
        Some("completed"),
        None,
        &[CircuitStepOp {
            node_id: "spawn".into(),
            status: "completed".into(),
            outcome: Some(Some("completed".into())),
            error: None,
            agent_node_id: None,
            attempt: 1,
            fresh_attempt: false,
        }],
    )
    .unwrap();

    let steps = list_circuit_run_steps_inner(&conn, run_id).unwrap();
    let spawn_step = steps.iter().find(|s| s.node_id == "spawn").unwrap();
    assert_eq!(spawn_step.agent_node_id, Some(900));
    assert_eq!(spawn_step.outcome.as_deref(), Some("completed"));
    assert!(
        spawn_step.completed_at.is_some(),
        "terminal status stamps completed_at"
    );
    let runs = list_circuit_runs_inner(&conn, circuit.id, 10).unwrap();
    assert_eq!(runs[0].state, "completed");
}

#[test]
fn pending_run_queue_is_oldest_first_and_can_be_reordered() {
    let mut conn = isolated_test_conn();
    let mesh = create_mesh_inner(&conn, "circuit-queue-mesh", "/tmp/circuit-queue").unwrap();
    let circuit =
        create_autopilot_circuit_inner(&conn, mesh.id, "queue", "", &sample_graph_json()).unwrap();

    let first =
        create_circuit_run_locked(&mut conn, circuit.id, mesh.id, "manual:1", "{}").unwrap();
    let second =
        create_circuit_run_locked(&mut conn, circuit.id, mesh.id, "manual:2", "{}").unwrap();
    let third =
        create_circuit_run_locked(&mut conn, circuit.id, mesh.id, "manual:3", "{}").unwrap();

    let ids = list_queued_circuit_runs_inner(&conn, mesh.id)
        .unwrap()
        .into_iter()
        .map(|(run, _)| run.id)
        .collect::<Vec<_>>();
    assert_eq!(ids, vec![first, second, third]);

    move_queued_circuit_run_locked(&mut conn, third, true).unwrap();
    let ids = list_queued_circuit_runs_inner(&conn, mesh.id)
        .unwrap()
        .into_iter()
        .map(|(run, _)| run.id)
        .collect::<Vec<_>>();
    assert_eq!(ids, vec![first, third, second]);

    move_queued_circuit_run_locked(&mut conn, third, true).unwrap();
    let ids = list_queued_circuit_runs_inner(&conn, mesh.id)
        .unwrap()
        .into_iter()
        .map(|(run, _)| run.id)
        .collect::<Vec<_>>();
    assert_eq!(ids, vec![third, first, second]);
}

#[test]
fn pending_run_queue_supports_jump_to_edge_and_explicit_reorder() {
    let mut conn = isolated_test_conn();
    let mesh = create_mesh_inner(&conn, "circuit-queue-edge", "/tmp/circuit-queue-edge").unwrap();
    let circuit =
        create_autopilot_circuit_inner(&conn, mesh.id, "queue-edge", "", &sample_graph_json())
            .unwrap();

    let first =
        create_circuit_run_locked(&mut conn, circuit.id, mesh.id, "manual:1", "{}").unwrap();
    let second =
        create_circuit_run_locked(&mut conn, circuit.id, mesh.id, "manual:2", "{}").unwrap();
    let third =
        create_circuit_run_locked(&mut conn, circuit.id, mesh.id, "manual:3", "{}").unwrap();

    // Jump to front/back.
    assert!(move_queued_circuit_run_to_edge_locked(&mut conn, third, true).unwrap());
    let ids = list_queued_circuit_runs_inner(&conn, mesh.id)
        .unwrap()
        .into_iter()
        .map(|(run, _)| run.id)
        .collect::<Vec<_>>();
    assert_eq!(ids, vec![third, first, second]);

    // Already at edge is a no-op.
    assert!(!move_queued_circuit_run_to_edge_locked(&mut conn, third, true).unwrap());

    assert!(move_queued_circuit_run_to_edge_locked(&mut conn, third, false).unwrap());
    let ids = list_queued_circuit_runs_inner(&conn, mesh.id)
        .unwrap()
        .into_iter()
        .map(|(run, _)| run.id)
        .collect::<Vec<_>>();
    assert_eq!(ids, vec![first, second, third]);

    // Explicit drag-drop order.
    let reordered =
        reorder_queued_circuit_runs_locked(&mut conn, mesh.id, &[third, second, first]).unwrap();
    assert_eq!(reordered, 3);
    let ids = list_queued_circuit_runs_inner(&conn, mesh.id)
        .unwrap()
        .into_iter()
        .map(|(run, _)| run.id)
        .collect::<Vec<_>>();
    assert_eq!(ids, vec![third, second, first]);

    // Stale payload (unknown id) aborts with a domain error the UI can show,
    // never a raw SQLite syntax error.
    let err = reorder_queued_circuit_runs_locked(&mut conn, mesh.id, &[first, 999_999])
        .unwrap_err()
        .to_string();
    assert!(
        err.contains("refresh and retry"),
        "unexpected error: {}",
        err
    );
    assert!(
        !err.contains("not valid"),
        "raw SQLite error leaked: {}",
        err
    );

    // Partial subset aborts: reordering 2 of 3 would collide positions with
    // the unpassed row.
    let err = reorder_queued_circuit_runs_locked(&mut conn, mesh.id, &[first, second])
        .unwrap_err()
        .to_string();
    assert!(
        err.contains("expected 3 pending runs"),
        "unexpected error: {}",
        err
    );
    // Queue order is unchanged after both aborts.
    let ids = list_queued_circuit_runs_inner(&conn, mesh.id)
        .unwrap()
        .into_iter()
        .map(|(run, _)| run.id)
        .collect::<Vec<_>>();
    assert_eq!(ids, vec![third, second, first]);

    // Duplicate ids abort.
    let err = reorder_queued_circuit_runs_locked(&mut conn, mesh.id, &[first, first, second])
        .unwrap_err()
        .to_string();
    assert!(err.contains("duplicate"), "unexpected error: {}", err);
}

fn create_pending_queue(conn: &mut Connection, count: usize) -> (i64, Vec<i64>) {
    let mesh = create_mesh_inner(conn, "queue-bulk", "/tmp/queue-bulk").unwrap();
    let circuit =
        create_autopilot_circuit_inner(conn, mesh.id, "queue-bulk", "", &sample_graph_json())
            .unwrap();
    let mut ids = Vec::with_capacity(count);
    for i in 0..count {
        ids.push(
            create_circuit_run_locked(conn, circuit.id, mesh.id, &format!("manual:{i}"), "{}")
                .unwrap(),
        );
    }
    (mesh.id, ids)
}

fn read_queue_positions(conn: &Connection, ids: &[i64]) -> Vec<i64> {
    ids.iter()
        .map(|id| {
            conn.query_row(
                "SELECT queue_position FROM autopilot_circuit_runs WHERE id = ?1",
                params![id],
                |row| row.get(0),
            )
            .unwrap()
        })
        .collect()
}

#[test]
fn reorder_queued_circuit_runs_locked_zero_rows_is_noop_and_single_row() {
    let mut conn = isolated_test_conn();
    let (mesh_id, ids) = create_pending_queue(&mut conn, 1);

    assert_eq!(
        reorder_queued_circuit_runs_locked(&mut conn, mesh_id, &[]).unwrap(),
        0
    );
    let before = read_queue_positions(&conn, &ids);
    assert_eq!(
        reorder_queued_circuit_runs_locked(&mut conn, mesh_id, &ids).unwrap(),
        1
    );
    assert_eq!(read_queue_positions(&conn, &ids), before);
}

#[test]
fn reorder_queued_circuit_runs_locked_six_hundred_rows_spans_chunks() {
    let mut conn = isolated_test_conn();
    let (mesh_id, ids) = create_pending_queue(&mut conn, 600);
    let base = *read_queue_positions(&conn, &ids).iter().min().unwrap();

    let mut reversed = ids.clone();
    reversed.reverse();
    assert_eq!(
        reorder_queued_circuit_runs_locked(&mut conn, mesh_id, &reversed).unwrap(),
        600
    );

    let listed = list_queued_circuit_runs_inner(&conn, mesh_id)
        .unwrap()
        .into_iter()
        .map(|(run, _)| run.id)
        .collect::<Vec<_>>();
    assert_eq!(listed, reversed);
    assert_eq!(
        read_queue_positions(&conn, &reversed),
        (0..600).map(|i| base + i).collect::<Vec<_>>()
    );
}

#[test]
fn reorder_queued_circuit_runs_locked_matches_per_row_baseline() {
    let mut conn_new = isolated_test_conn();
    let (mesh_new, ids_new) = create_pending_queue(&mut conn_new, 50);
    let mut reversed_new = ids_new.clone();
    reversed_new.reverse();
    reorder_queued_circuit_runs_locked(&mut conn_new, mesh_new, &reversed_new).unwrap();

    let mut conn_old = isolated_test_conn();
    let (mesh_old, ids_old) = create_pending_queue(&mut conn_old, 50);
    let mut reversed_old = ids_old.clone();
    reversed_old.reverse();
    let base_old: i64 = conn_old
        .query_row(
            "SELECT COALESCE(MIN(queue_position), 0) FROM autopilot_circuit_runs \
             WHERE mesh_id = ?1 AND state = 'pending'",
            params![mesh_old],
            |row| row.get(0),
        )
        .unwrap();
    {
        let tx = conn_old.transaction().unwrap();
        for (index, run_id) in reversed_old.iter().enumerate() {
            tx.execute(
                "UPDATE autopilot_circuit_runs SET queue_position = ?2 \
                 WHERE id = ?1 AND state = 'pending'",
                params![run_id, base_old + index as i64],
            )
            .unwrap();
        }
        tx.commit().unwrap();
    }

    assert_eq!(
        read_queue_positions(&conn_new, &ids_new),
        read_queue_positions(&conn_old, &ids_old)
    );
}

#[test]
fn reorder_queue_bulk_update_query_plan_uses_primary_key() {
    let conn = isolated_test_conn();
    let mut stmt = conn
        .prepare(
            "EXPLAIN QUERY PLAN UPDATE autopilot_circuit_runs \
             SET queue_position = CASE id WHEN ?1 THEN ?2 WHEN ?3 THEN ?4 END \
             WHERE state = 'pending' AND id IN (?1, ?3)",
        )
        .unwrap();
    let plan = stmt
        .query_map(params![1_i64, 10_i64, 2_i64, 20_i64], |row| {
            row.get::<_, String>(3)
        })
        .unwrap()
        .collect::<Result<Vec<_>, _>>()
        .unwrap();
    assert!(
        plan.iter()
            .any(|line| line.contains("PRIMARY KEY") || line.contains("rowid")),
        "bulk UPDATE must use the INTEGER PRIMARY KEY index, got plan: {plan:?}"
    );
}

#[test]
fn reorder_queued_circuit_runs_locked_rolls_back_on_trigger_error() {
    let mut conn = isolated_test_conn();
    let (mesh_id, ids) = create_pending_queue(&mut conn, 3);
    let sentinel = ids[1];
    let before = read_queue_positions(&conn, &ids);

    conn.execute_batch(&format!(
        "CREATE TRIGGER abort_on_sentinel BEFORE UPDATE ON autopilot_circuit_runs \
         WHEN OLD.id = {sentinel} \
         BEGIN SELECT RAISE(ABORT, 'sentinel'); END;"
    ))
    .unwrap();

    let mut reversed = ids.clone();
    reversed.reverse();
    let err = reorder_queued_circuit_runs_locked(&mut conn, mesh_id, &reversed)
        .expect_err("trigger must abort the reorder");
    assert!(
        err.to_string().contains("sentinel"),
        "error must surface the trigger's message, got {err}"
    );
    assert_eq!(
        read_queue_positions(&conn, &ids),
        before,
        "every row must survive the rollback at its original position"
    );
}

#[test]
fn update_pending_queue_positions_inner_skips_non_pending_rows() {
    let mut conn = isolated_test_conn();
    let (_mesh_id, ids) = create_pending_queue(&mut conn, 3);
    conn.execute(
        "UPDATE autopilot_circuit_runs SET state = 'running' WHERE id = ?1",
        params![ids[2]],
    )
    .unwrap();
    let before = read_queue_positions(&conn, &ids);

    assert_eq!(
        circuit::queue::update_pending_queue_positions_inner(&conn, &[]).unwrap(),
        0
    );
    let updated = circuit::queue::update_pending_queue_positions_inner(
        &conn,
        &[(ids[0], 900), (ids[1], 901), (ids[2], 902)],
    )
    .unwrap();
    assert_eq!(updated, 2);
    assert_eq!(read_queue_positions(&conn, &ids), vec![900, 901, before[2]]);
}

#[test]
fn reorder_queued_circuit_runs_locked_including_non_pending_run_aborts() {
    let mut conn = isolated_test_conn();
    let (mesh_id, ids) = create_pending_queue(&mut conn, 3);
    conn.execute(
        "UPDATE autopilot_circuit_runs SET state = 'running' WHERE id = ?1",
        params![ids[2]],
    )
    .unwrap();
    let before = read_queue_positions(&conn, &ids);

    let err = reorder_queued_circuit_runs_locked(&mut conn, mesh_id, &ids)
        .unwrap_err()
        .to_string();
    assert!(
        err.contains("expected 2 pending runs"),
        "unexpected error: {}",
        err
    );
    assert_eq!(read_queue_positions(&conn, &ids), before);
}

#[test]
#[ignore = "issue #1841 bench; run with --ignored --nocapture to print before/after numbers"]
fn reorder_queued_circuit_runs_bench_500_rows() {
    let _db = crate::db::test_support::isolated_file();
    let run_id = uuid::Uuid::new_v4();
    let mesh = crate::db::create_mesh(&format!("bench-{run_id}"), &format!("/tmp/bench-{run_id}"))
        .unwrap();
    let circuit = crate::db::create_autopilot_circuit(
        mesh.id,
        &format!("bench-{run_id}"),
        "",
        &sample_graph_json(),
    )
    .unwrap();
    let mut ids = Vec::with_capacity(500);
    for i in 0..500 {
        ids.push(
            crate::db::create_circuit_run(
                circuit.id,
                mesh.id,
                &format!("manual:bench-{run_id}-{i}"),
                "{}",
            )
            .unwrap(),
        );
    }
    let base: i64 = crate::db::write_conn()
        .query_row(
            "SELECT COALESCE(MIN(queue_position), 0) FROM autopilot_circuit_runs \
             WHERE mesh_id = ?1 AND state = 'pending'",
            params![mesh.id],
            |row| row.get(0),
        )
        .unwrap();
    let mut reversed = ids.clone();
    reversed.reverse();

    crate::db::reorder_queued_circuit_runs(mesh.id, &reversed).unwrap();

    let started = std::time::Instant::now();
    crate::db::reorder_queued_circuit_runs(mesh.id, &ids).unwrap();
    let bulk_elapsed = started.elapsed();

    let started = std::time::Instant::now();
    {
        let db = crate::db::write_conn();
        let tx = db.unchecked_transaction().unwrap();
        for (index, id) in reversed.iter().enumerate() {
            tx.execute(
                "UPDATE autopilot_circuit_runs SET queue_position = ?2 \
                 WHERE id = ?1 AND state = 'pending'",
                params![id, base + index as i64],
            )
            .unwrap();
        }
        tx.commit().unwrap();
    }
    let per_row_elapsed = started.elapsed();

    eprintln!(
        "[bench #1841] reorder_queued_circuit_runs x500 rows (WAL, global DB): \
         bulk={bulk_elapsed:?}, per_row={per_row_elapsed:?}, \
         speedup={speedup:.1}x",
        speedup = per_row_elapsed.as_secs_f64() / bulk_elapsed.as_secs_f64(),
    );
    assert!(
        per_row_elapsed.as_secs_f64() / bulk_elapsed.as_secs_f64() >= 1.0,
        "bulk form regressed below 1x: bulk={bulk_elapsed:?}, per_row={per_row_elapsed:?}",
    );
}

#[test]
fn cancelling_a_missing_run_is_a_quiet_noop_not_an_error() {
    let mut conn = isolated_test_conn();
    let mesh = create_mesh_inner(
        &conn,
        "circuit-cancel-missing",
        "/tmp/circuit-cancel-missing",
    )
    .unwrap();
    let circuit =
        create_autopilot_circuit_inner(&conn, mesh.id, "cancel-missing", "", &sample_graph_json())
            .unwrap();
    let run_id =
        create_circuit_run_locked(&mut conn, circuit.id, mesh.id, "manual:gone", "{}").unwrap();
    // Single cancel of a live run works, second cancel of the now-terminal
    // row still succeeds, and an unknown id returns empty without error.
    let agents = cancel_circuit_run_locked(&mut conn, run_id).unwrap();
    assert!(agents.is_empty());
    let agents = cancel_circuit_run_locked(&mut conn, run_id).unwrap();
    assert!(agents.is_empty());
    let agents = cancel_circuit_run_locked(&mut conn, 999_999).unwrap();
    assert!(agents.is_empty());

    // Batch skips missing rows and dedupes without failing.
    let batch = cancel_circuit_runs_locked(&mut conn, &[run_id, 999_999, run_id]).unwrap();
    assert!(batch.agents.is_empty());
    assert!(batch.cancelled.is_empty());
}

#[test]
fn batch_cancel_terminalises_every_run_in_one_transaction() {
    let mut conn = isolated_test_conn();
    let mesh =
        create_mesh_inner(&conn, "circuit-batch-cancel", "/tmp/circuit-batch-cancel").unwrap();
    let circuit =
        create_autopilot_circuit_inner(&conn, mesh.id, "batch", "", &sample_graph_json()).unwrap();
    let first =
        create_circuit_run_locked(&mut conn, circuit.id, mesh.id, "manual:1", "{}").unwrap();
    let second =
        create_circuit_run_locked(&mut conn, circuit.id, mesh.id, "manual:2", "{}").unwrap();
    let third =
        create_circuit_run_locked(&mut conn, circuit.id, mesh.id, "manual:3", "{}").unwrap();

    let batch = cancel_circuit_runs_locked(&mut conn, &[first, second, third]).unwrap();
    assert_eq!(batch.cancelled, vec![first, second, third]);
    assert!(list_queued_circuit_runs_inner(&conn, mesh.id)
        .unwrap()
        .is_empty());
    for run_id in [first, second, third] {
        let run = get_circuit_run_inner(&conn, run_id)
            .unwrap()
            .expect("run row survives as ledger");
        assert_eq!(run.state, "cancelled");
    }
}

#[test]
fn circuit_ledger_keeps_older_active_runs_outside_the_history_limit() {
    let mut conn = isolated_test_conn();
    let mesh =
        create_mesh_inner(&conn, "circuit-active-ledger", "/tmp/circuit-active-ledger").unwrap();
    let circuit =
        create_autopilot_circuit_inner(&conn, mesh.id, "active ledger", "", &sample_graph_json())
            .unwrap();

    let older_active =
        create_circuit_run_locked(&mut conn, circuit.id, mesh.id, "active", "{}").unwrap();
    set_circuit_run_state_inner(&conn, older_active, "running").unwrap();
    let mut terminal_ids = Vec::new();
    for index in 0..11 {
        let run_id = create_circuit_run_locked(
            &mut conn,
            circuit.id,
            mesh.id,
            &format!("terminal:{}", index),
            "{}",
        )
        .unwrap();
        commit_circuit_advance_locked(&mut conn, run_id, Some("completed"), None, &[]).unwrap();
        terminal_ids.push(run_id);
    }

    let rows = list_circuits_with_recent_runs_inner(&conn, mesh.id, 10).unwrap();
    let visible_ids = rows[0]
        .1
        .iter()
        .map(|ledger| ledger.run.id)
        .collect::<Vec<_>>();
    assert_eq!(visible_ids.len(), 11, "one active plus ten terminal rows");
    assert!(visible_ids.contains(&older_active));
    assert!(
        !visible_ids.contains(&terminal_ids[0]),
        "oldest terminal row is bounded out"
    );
}

#[test]
fn review_preset_history_keeps_a_bounded_recovery_window() {
    let mut conn = isolated_test_conn();
    let mesh = create_mesh_inner(&conn, "review-history", "/tmp/review-history").unwrap();
    let circuit =
        create_autopilot_circuit_inner(&conn, mesh.id, "review history", "", &sample_graph_json())
            .unwrap();
    {
        // (using outer conn)
        conn.execute(
            "UPDATE autopilot_circuits SET is_preset = 1 WHERE id = ?1",
            [circuit.id],
        )
        .unwrap();
    }
    for index in 0..60 {
        let run_id = create_circuit_run_locked(
            &mut conn,
            circuit.id,
            mesh.id,
            &format!("review:{index}"),
            "{}",
        )
        .unwrap();
        commit_circuit_advance_locked(&mut conn, run_id, Some("failed"), None, &[]).unwrap();
    }
    let rows = list_circuits_with_recent_runs_inner(&conn, mesh.id, 10).unwrap();
    assert_eq!(rows[0].1.len(), 50);
    assert!(!rows[0]
        .1
        .iter()
        .any(|ledger| ledger.run.trigger_identity == "review:0"));
    assert!(rows[0]
        .1
        .iter()
        .any(|ledger| ledger.run.trigger_identity == "review:59"));
}

#[test]
fn completed_review_verdict_needing_attention_stays_in_the_recovery_window() {
    let mut conn = isolated_test_conn();
    let mesh = create_mesh_inner(&conn, "review-attention", "/tmp/review-attention").unwrap();
    let graph = CircuitGraph::issue_driven_autopilot_review("buildmesh:review");
    let circuit = create_autopilot_circuit_inner(
        &conn,
        mesh.id,
        "review attention",
        "",
        &graph.to_json().unwrap(),
    )
    .unwrap();
    let run = create_circuit_run_locked(&mut conn, circuit.id, mesh.id, "review:attention", "{}")
        .unwrap();
    commit_circuit_advance_locked(
        &mut conn,
        run,
        Some("completed"),
        None,
        &[CircuitStepOp {
            node_id: "review_classifier".into(),
            status: "completed".into(),
            outcome: Some(Some("working".into())),
            error: None,
            agent_node_id: None,
            attempt: 1,
            fresh_attempt: false,
        }],
    )
    .unwrap();

    let rows = list_circuits_with_recent_runs_inner(&conn, mesh.id, 0).unwrap();
    assert_eq!(
        rows[0]
            .1
            .iter()
            .map(|ledger| ledger.run.id)
            .collect::<Vec<_>>(),
        vec![run]
    );
}

#[test]
fn cancelling_a_run_is_terminal_and_returns_only_helper_agents_for_cleanup() {
    let mut conn = isolated_test_conn();
    let mesh = create_mesh_inner(&conn, "circuit-cancel-mesh", "/tmp/circuit-cancel").unwrap();
    let circuit =
        create_autopilot_circuit_inner(&conn, mesh.id, "cancel", "", &sample_graph_json()).unwrap();
    let run_id =
        create_circuit_run_locked(&mut conn, circuit.id, mesh.id, "manual:cancel", "{}").unwrap();
    set_circuit_run_state_inner(&conn, run_id, "running").unwrap();
    let step = |node_id: &str, agent_node_id| CircuitStepOp {
        node_id: node_id.into(),
        status: "running".into(),
        outcome: None,
        error: None,
        agent_node_id: Some(agent_node_id),
        attempt: 1,
        fresh_attempt: false,
    };
    commit_circuit_advance_locked(
        &mut conn,
        run_id,
        None,
        None,
        &[step("spawn", 991), step("reviewer", 992)],
    )
    .unwrap();
    // 991 is the implementation agent; 992 was launched to review it.
    conn.execute(
        "INSERT INTO agent_nodes (id, mesh_id, name, path) VALUES (991, ?1, 'implementer', '/repo')",
        [mesh.id],
    )
    .unwrap();
    conn.execute(
        "UPDATE autopilot_circuit_run_steps SET parent_agent_node_id = 991 WHERE node_id = 'reviewer'",
        [],
    )
    .unwrap();

    assert!(reserve_circuit_agent_slots_locked(&mut conn, run_id, 2).unwrap());
    assert_eq!(
        circuit_agent_slots_reserved_inner(&conn, run_id).unwrap(),
        2
    );

    let agents = cancel_circuit_run_locked(&mut conn, run_id).unwrap();
    assert_eq!(
        agents,
        vec![992],
        "the implementation agent (991) stays open; only its reviewer is retired"
    );
    assert_eq!(
        get_circuit_run_inner(&conn, run_id).unwrap().unwrap().state,
        "cancelled"
    );
    let cancelled_step = list_circuit_run_steps_inner(&conn, run_id).unwrap();
    assert_eq!(cancelled_step[0].status, "cancelled");
    assert_eq!(cancelled_step[0].outcome.as_deref(), Some("cancelled"));
    assert_eq!(count_active_circuit_runs_inner(&conn, mesh.id).unwrap(), 0);
    assert_eq!(
        circuit_agent_slots_reserved_inner(&conn, run_id).unwrap(),
        0
    );
    assert_eq!(
        cancel_circuit_run_locked(&mut conn, run_id).unwrap(),
        vec![992],
        "cleanup retries must retain the ledger's attached helper agents"
    );
    assert_eq!(
        list_circuit_run_ids_for_cleanup_inner(&conn, circuit.id).unwrap(),
        vec![run_id]
    );
}

#[test]
fn stale_worker_and_pause_writes_cannot_resurrect_a_cancelled_run() {
    let mut conn = isolated_test_conn();
    let mesh = create_mesh_inner(&conn, "circuit-cancel-race", "/tmp/circuit-cancel-race").unwrap();
    let circuit =
        create_autopilot_circuit_inner(&conn, mesh.id, "cancel race", "", &sample_graph_json())
            .unwrap();
    let run_id =
        create_circuit_run_locked(&mut conn, circuit.id, mesh.id, "manual:cancel-race", "{}")
            .unwrap();

    cancel_circuit_run_locked(&mut conn, run_id).unwrap();
    commit_circuit_advance_locked(
        &mut conn,
        run_id,
        Some("running"),
        Some(&crate::db::circuit::context_store::ContextChange::from(
            crate::db::circuit::context_store::ContextReplacement::whole(r#"{"stale":true}"#),
        )),
        &[CircuitStepOp {
            node_id: "spawn".into(),
            status: "running".into(),
            outcome: None,
            error: None,
            agent_node_id: None,
            attempt: 1,
            fresh_attempt: false,
        }],
    )
    .unwrap();
    set_circuit_run_state_inner(&conn, run_id, "paused").unwrap();

    let run = get_circuit_run_inner(&conn, run_id).unwrap().unwrap();
    assert_eq!(run.state, "cancelled");
    assert_eq!(run.context_json, "{}");
    assert!(list_circuit_run_steps_inner(&conn, run_id)
        .unwrap()
        .is_empty());
    assert!(!transition_circuit_run_state_inner(&conn, run_id, "running", "paused").unwrap());
}

#[test]
fn circuit_agent_ownership_comes_from_the_step_ledger() {
    let mut conn = isolated_test_conn();
    let mesh = create_mesh_inner(&conn, "circuit-owner-mesh", "/tmp/circuit-owner").unwrap();
    let circuit =
        create_autopilot_circuit_inner(&conn, mesh.id, "issue autopilot", "", &sample_graph_json())
            .unwrap();
    let run_id =
        create_circuit_run_locked(&mut conn, circuit.id, mesh.id, "issue:42:run", "{}").unwrap();
    commit_circuit_advance_locked(
        &mut conn,
        run_id,
        Some("running"),
        None,
        &[CircuitStepOp {
            node_id: "spawn".into(),
            status: "running".into(),
            outcome: None,
            error: None,
            agent_node_id: None,
            attempt: 1,
            fresh_attempt: false,
        }],
    )
    .unwrap();
    let agent = create_agent_node_inner(
        &conn,
        NewAgentNode {
            mesh_id: mesh.id,
            name: "implementer",
            path: "/tmp/circuit-owner-node",
            branch: "main",
            env: EnvType::Windows,
            provider: "claude",
            worktree_name: None,
            source_issue: Some(42),
            source_pr: None,
            source_pr_pinned_sha: None,
            use_worktree: true,
            head_repo_owner: None,
            head_repo_clone_url: None,
            worktree_path: None,
            spawn_configuration: None,
        },
    )
    .unwrap();
    // Both helpers below are global (not mesh-scoped). With the
    // per-test in-memory DB (issue #1691), this test's own rows are
    // the only ones visible to it, so the delta equals the absolute
    // count this test contributes.
    let active_before = count_active_circuit_agent_nodes_total_inner(&conn).unwrap();
    set_circuit_step_agent_node_with_parent_inner(&conn, run_id, "spawn", agent.id, None).unwrap();
    assert_eq!(
        count_active_circuit_agent_nodes_total_inner(&conn,).unwrap(),
        active_before + 1,
        "setting the spawn step's agent_node_id increments the active count by 1"
    );
    let retained_before = count_retained_circuit_agent_nodes_total_inner(&conn).unwrap();
    commit_circuit_advance_locked(&mut conn, run_id, Some("completed"), None, &[]).unwrap();
    assert_eq!(
        count_retained_circuit_agent_nodes_total_inner(&conn,).unwrap(),
        retained_before + 1,
        "moving the run to `completed` shifts our agent from active to retained"
    );

    let ownerships = list_circuit_agent_ownerships_inner(&conn).unwrap();
    assert!(
        ownerships.iter().any(|row| {
            row.0 == agent.id
                && row.1 == run_id
                && row.2 == circuit.id
                && row.3 == "issue autopilot"
                && row.4 == "completed"
                && row.5.is_none()
        }),
        "ownerships for THIS test's run include our agent; saw {ownerships:?}"
    );

    clear_circuit_step_agent_node_inner(&conn, run_id, "spawn").unwrap();
    assert!(
        list_circuit_agent_ownerships_inner(&conn, )
            .unwrap()
            .iter()
            .all(|(owned_agent_id, ..)| *owned_agent_id != agent.id),
        "clearing this step removes this agent's ownership without assuming other parallel tests are idle"
    );
    assert_eq!(
        count_retained_circuit_agent_nodes_total_inner(&conn,).unwrap(),
        retained_before,
        "clearing the step drops the retained count back to the pre-terminal baseline"
    );
}

#[test]
fn step_upsert_never_duplicates_a_node_row() {
    let mut conn = isolated_test_conn();
    let mesh = create_mesh_inner(&conn, "circuit-upsert-mesh", "/tmp/circuit-upsert").unwrap();
    let circuit =
        create_autopilot_circuit_inner(&conn, mesh.id, "dup", "", &sample_graph_json()).unwrap();
    let run_id = create_circuit_run_locked(&mut conn, circuit.id, mesh.id, "", "{}").unwrap();

    for _ in 0..3 {
        commit_circuit_advance_locked(
            &mut conn,
            run_id,
            None,
            None,
            &[CircuitStepOp {
                node_id: "spawn".into(),
                status: "running".into(),
                outcome: None,
                error: None,
                agent_node_id: Some(7),
                attempt: 1,
                fresh_attempt: false,
            }],
        )
        .unwrap();
    }
    let steps = list_circuit_run_steps_inner(&conn, run_id).unwrap();
    assert_eq!(steps.len(), 1, "UNIQUE(run_id, node_id) must dedupe");
    assert_eq!(steps[0].agent_node_id, Some(7));
}

#[test]
fn deleting_a_circuit_explicitly_removes_runs_and_steps() {
    // The schema declares ON DELETE CASCADE, but enforcement depends on
    // the connection's foreign_keys pragma (on for bundled SQLite,
    // off for a system-libsqlite link) — so delete_autopilot_circuit
    // removes descendants explicitly. This test must stay honest about
    // WHICH mechanism it pins: the explicit deletes.
    let mut conn = isolated_test_conn();
    let mesh = create_mesh_inner(&conn, "circuit-cascade-mesh", "/tmp/circuit-cascade").unwrap();
    let circuit =
        create_autopilot_circuit_inner(&conn, mesh.id, "doomed", "", &sample_graph_json()).unwrap();
    let run_id = create_circuit_run_locked(&mut conn, circuit.id, mesh.id, "", "{}").unwrap();
    commit_circuit_advance_locked(
        &mut conn,
        run_id,
        None,
        None,
        &[CircuitStepOp {
            node_id: "trigger".into(),
            status: "completed".into(),
            outcome: Some(Some("completed".into())),
            error: None,
            agent_node_id: None,
            attempt: 1,
            fresh_attempt: false,
        }],
    )
    .unwrap();

    delete_autopilot_circuit_locked(&mut conn, circuit.id).unwrap();
    // With the per-test in-memory DB (issue #1691), the only rows
    // visible to this test are the ones it created — so counting
    // `this circuit's descendants` is just counting all descendants.
    let remaining_runs: i64 = {
        // (using outer conn)
        conn.query_row(
            "SELECT COUNT(*) FROM autopilot_circuit_runs WHERE circuit_id = ?1",
            params![circuit.id],
            |row| row.get(0),
        )
        .unwrap()
    };
    let remaining_steps: i64 = {
        // (using outer conn)
        conn.query_row(
            "SELECT COUNT(*) FROM autopilot_circuit_run_steps s \
             JOIN autopilot_circuit_runs r ON r.id = s.run_id \
             WHERE r.circuit_id = ?1",
            params![circuit.id],
            |row| row.get(0),
        )
        .unwrap()
    };
    assert_eq!(remaining_runs, 0, "runs must cascade with their circuit");
    assert_eq!(remaining_steps, 0, "steps must cascade with their run");
}

#[test]
fn deleting_a_mesh_removes_its_circuits_runs_and_steps() {
    // delete_mesh must not leave circuit-ledger orphans behind.
    let mut conn = isolated_test_conn();
    let mesh =
        create_mesh_inner(&conn, "circuit-mesh-cascade", "/tmp/circuit-mesh-cascade").unwrap();
    let circuit = create_autopilot_circuit_inner(
        &conn,
        mesh.id,
        "doomed-with-mesh",
        "",
        &sample_graph_json(),
    )
    .unwrap();
    let run_id = create_circuit_run_locked(&mut conn, circuit.id, mesh.id, "", "{}").unwrap();
    commit_circuit_advance_locked(
        &mut conn,
        run_id,
        None,
        None,
        &[CircuitStepOp {
            node_id: "trigger".into(),
            status: "completed".into(),
            outcome: Some(Some("completed".into())),
            error: None,
            agent_node_id: None,
            attempt: 1,
            fresh_attempt: false,
        }],
    )
    .unwrap();

    delete_mesh_inner(&conn, mesh.id).unwrap();

    assert!(list_autopilot_circuits_inner(&conn, mesh.id)
        .unwrap()
        .is_empty());
    let remaining_runs: i64 = {
        // (using outer conn)
        conn.query_row(
            "SELECT COUNT(*) FROM autopilot_circuit_runs WHERE mesh_id = ?1",
            params![mesh.id],
            |row| row.get(0),
        )
        .unwrap()
    };
    assert_eq!(remaining_runs, 0);
}

// Concurrency counters.

#[test]
fn concurrency_counters_count_only_running_work() {
    let mut conn = isolated_test_conn();
    let mesh_a = create_mesh_inner(&conn, "circuit-count-a", "/tmp/circuit-count-a").unwrap();
    let mesh_b = create_mesh_inner(&conn, "circuit-count-b", "/tmp/circuit-count-b").unwrap();
    let c1 =
        create_autopilot_circuit_inner(&conn, mesh_a.id, "one", "", &sample_graph_json()).unwrap();
    let c2 =
        create_autopilot_circuit_inner(&conn, mesh_a.id, "two", "", &sample_graph_json()).unwrap();
    let cb =
        create_autopilot_circuit_inner(&conn, mesh_b.id, "bee", "", &sample_graph_json()).unwrap();

    // `count_active_circuit_agent_nodes_total` is global. With the
    // per-test in-memory DB (issue #1691), this test's rows are the
    // only ones visible to it, so the delta equals the absolute count
    // we just contributed (3 distinct agents — 101, 102, 999).
    // buildmesh-gh1655-circuit-tests-isolation.
    let active_before = count_active_circuit_agent_nodes_total_inner(&conn).unwrap();

    // Circuit one: one completed step + one running step piloting agent
    // 101 + one queued step (must not count).
    let r1 = create_circuit_run_locked(&mut conn, c1.id, mesh_a.id, "", "{}").unwrap();
    commit_circuit_advance_locked(
        &mut conn,
        r1,
        Some("running"),
        None,
        &[
            CircuitStepOp {
                node_id: "trigger".into(),
                status: "completed".into(),
                outcome: Some(Some("completed".into())),
                error: None,
                agent_node_id: None,
                attempt: 1,
                fresh_attempt: false,
            },
            CircuitStepOp {
                node_id: "spawn".into(),
                status: "running".into(),
                outcome: None,
                error: None,
                agent_node_id: Some(101),
                attempt: 1,
                fresh_attempt: false,
            },
            CircuitStepOp {
                node_id: "second-spawn".into(),
                status: StepStatus::Queued.as_db_str().into(),
                outcome: None,
                error: None,
                agent_node_id: None,
                attempt: 1,
                fresh_attempt: false,
            },
        ],
    )
    .unwrap();

    // Circuit two (same mesh): running step piloting agent 102.
    let r2 = create_circuit_run_locked(&mut conn, c2.id, mesh_a.id, "", "{}").unwrap();
    commit_circuit_advance_locked(
        &mut conn,
        r2,
        Some("running"),
        None,
        &[CircuitStepOp {
            node_id: "spawn".into(),
            status: "running".into(),
            outcome: None,
            error: None,
            agent_node_id: Some(102),
            attempt: 1,
            fresh_attempt: false,
        }],
    )
    .unwrap();

    // Mesh B contributes to the app-wide active circuit-agent count.
    let rb = create_circuit_run_locked(&mut conn, cb.id, mesh_b.id, "", "{}").unwrap();
    commit_circuit_advance_locked(
        &mut conn,
        rb,
        Some("running"),
        None,
        &[CircuitStepOp {
            node_id: "spawn".into(),
            status: "running".into(),
            outcome: None,
            error: None,
            agent_node_id: Some(999),
            attempt: 1,
            fresh_attempt: false,
        }],
    )
    .unwrap();

    assert_eq!(
        count_active_circuit_agent_nodes_total_inner(&conn,).unwrap(),
        active_before + 3,
        "three distinct piloted agents (101, 102, 999) appear across all active circuit runs"
    );
}

// Run-level admission gate (issue #1467).

#[test]
fn count_active_circuit_runs_counts_running_only_and_pause_releases_slot() {
    let mut conn = isolated_test_conn();
    let mesh = create_mesh_inner(&conn, "circuit-run-count", "/tmp/circuit-run-count").unwrap();
    let c1 =
        create_autopilot_circuit_inner(&conn, mesh.id, "c1", "", &sample_graph_json()).unwrap();
    let c2 =
        create_autopilot_circuit_inner(&conn, mesh.id, "c2", "", &sample_graph_json()).unwrap();
    let c3 =
        create_autopilot_circuit_inner(&conn, mesh.id, "c3", "", &sample_graph_json()).unwrap();

    let r_pending = create_circuit_run_locked(&mut conn, c1.id, mesh.id, "", "{}").unwrap();
    let r_running = create_circuit_run_locked(&mut conn, c2.id, mesh.id, "", "{}").unwrap();
    let r_paused = create_circuit_run_locked(&mut conn, c3.id, mesh.id, "", "{}").unwrap();
    set_circuit_run_state_inner(&conn, r_running, "running").unwrap();
    set_circuit_run_state_inner(&conn, r_paused, "running").unwrap();
    set_circuit_run_state_inner(&conn, r_paused, "paused").unwrap();
    // r_pending stays at default "pending" — must NOT count.

    assert_eq!(
        count_active_circuit_runs_inner(&conn, mesh.id).unwrap(),
        1,
        "only running holds a slot; pending and paused do not count toward the gate's input"
    );

    // Sanity: the pending run still exists in the run ledger
    // (gated, not deleted — the next pass re-evaluates it).
    let still_there = get_circuit_run_inner(&conn, r_pending).unwrap().unwrap();
    assert_eq!(still_there.state, "pending");
}

#[test]
fn count_active_circuit_runs_excludes_terminal_states() {
    let mut conn = isolated_test_conn();
    let mesh = create_mesh_inner(
        &conn,
        "circuit-run-count-terminal",
        "/tmp/circuit-run-count-terminal",
    )
    .unwrap();
    let c1 =
        create_autopilot_circuit_inner(&conn, mesh.id, "c1", "", &sample_graph_json()).unwrap();
    let c2 =
        create_autopilot_circuit_inner(&conn, mesh.id, "c2", "", &sample_graph_json()).unwrap();
    let c3 =
        create_autopilot_circuit_inner(&conn, mesh.id, "c3", "", &sample_graph_json()).unwrap();

    let r_done = create_circuit_run_locked(&mut conn, c1.id, mesh.id, "", "{}").unwrap();
    commit_circuit_advance_locked(&mut conn, r_done, Some("completed"), None, &[]).unwrap();
    let r_dead = create_circuit_run_locked(&mut conn, c2.id, mesh.id, "", "{}").unwrap();
    commit_circuit_advance_locked(&mut conn, r_dead, Some("failed"), None, &[]).unwrap();
    // r_pending stays non-terminal; per the FIFO gate shape, pending
    // does NOT count toward admission input either.
    let r_pending = create_circuit_run_locked(&mut conn, c3.id, mesh.id, "", "{}").unwrap();

    assert_eq!(
        count_active_circuit_runs_inner(&conn, mesh.id).unwrap(),
        0,
        "only running holds a slot; pending and terminal both excluded"
    );

    // Sanity: the terminal commits didn't wipe rows. r_pending is
    // still there pending (will be re-evaluated next worker pass);
    // r_done and r_dead are terminal in DB.
    assert_eq!(
        get_circuit_run_inner(&conn, r_done).unwrap().unwrap().state,
        "completed"
    );
    assert_eq!(
        get_circuit_run_inner(&conn, r_dead).unwrap().unwrap().state,
        "failed"
    );
    assert_eq!(
        get_circuit_run_inner(&conn, r_pending)
            .unwrap()
            .unwrap()
            .state,
        "pending"
    );
}

/// Single-release idempotency lives inside `commit_circuit_advance`'s
/// terminal-state branch (issue #1467, ADR-0028). A second commit
/// against an already-terminal row is a no-op (the `WHERE state IN
/// ('pending','running','paused')` filter matches zero rows), so the
/// capacity count is never double-decremented.
#[test]
fn commit_circuit_advance_terminal_state_is_idempotent_under_double_signal() {
    let mut conn = isolated_test_conn();
    let mesh = create_mesh_inner(
        &conn,
        "circuit-commit-term-idem",
        "/tmp/circuit-commit-term-idem",
    )
    .unwrap();
    let c1 =
        create_autopilot_circuit_inner(&conn, mesh.id, "c1", "", &sample_graph_json()).unwrap();
    let r1 = create_circuit_run_locked(&mut conn, c1.id, mesh.id, "", "{}").unwrap();
    set_circuit_run_state_inner(&conn, r1, "running").unwrap();

    // First terminal commit: 1 → 0 admitted runs on the mesh.
    commit_circuit_advance_locked(&mut conn, r1, Some("completed"), None, &[]).unwrap();
    assert_eq!(count_active_circuit_runs_inner(&conn, mesh.id).unwrap(), 0);
    let row = get_circuit_run_inner(&conn, r1).unwrap().unwrap();
    assert_eq!(row.state, "completed");

    // Second terminal commit (a different terminal value): the WHERE
    // filter excludes the already-terminal row, so the state stays at
    // "completed" — the first commit's outcome wins.
    commit_circuit_advance_locked(&mut conn, r1, Some("failed"), None, &[]).unwrap();
    assert_eq!(count_active_circuit_runs_inner(&conn, mesh.id).unwrap(), 0);
    let row = get_circuit_run_inner(&conn, r1).unwrap().unwrap();
    assert_eq!(
        row.state, "completed",
        "second terminal commit must not overwrite the first"
    );
}

/// A commit against a row that's already in a terminal state (e.g.
/// crash-recovery picked it up as `failed` already) must not flip the
/// state — same idempotency key as the previous test, pinned
/// separately so the test failure message points at the right case.
#[test]
fn commit_circuit_advance_terminal_state_skips_already_terminal_runs() {
    let mut conn = isolated_test_conn();
    let mesh = create_mesh_inner(
        &conn,
        "circuit-commit-term-skip",
        "/tmp/circuit-commit-term-skip",
    )
    .unwrap();
    let c1 =
        create_autopilot_circuit_inner(&conn, mesh.id, "c1", "", &sample_graph_json()).unwrap();
    let r1 = create_circuit_run_locked(&mut conn, c1.id, mesh.id, "", "{}").unwrap();
    set_circuit_run_state_inner(&conn, r1, "failed").unwrap();

    // Attempt to commit `completed` against an already-failed row:
    // the WHERE filter blocks the row, no write happens.
    commit_circuit_advance_locked(&mut conn, r1, Some("completed"), None, &[]).unwrap();
    let row = get_circuit_run_inner(&conn, r1).unwrap().unwrap();
    assert_eq!(
        row.state, "failed",
        "must not overwrite an existing terminal state"
    );
}

// Active-run listing (the worker pass's input).

#[test]
fn active_run_listing_joins_circuit_fields_and_skips_terminal_runs() {
    let mut conn = isolated_test_conn();
    let mesh = create_mesh_inner(&conn, "circuit-active-mesh", "/tmp/circuit-active").unwrap();
    let circuit =
        create_autopilot_circuit_inner(&conn, mesh.id, "watched", "", &sample_graph_json())
            .unwrap();
    set_autopilot_circuit_enabled_inner(&conn, circuit.id, true).unwrap();

    let done = create_circuit_run_locked(&mut conn, circuit.id, mesh.id, "manual:1", "{}").unwrap();
    commit_circuit_advance_locked(
        &mut conn,
        done,
        Some("completed"),
        Some(&crate::db::circuit::context_store::ContextChange::from(
            crate::db::circuit::context_store::ContextReplacement::whole("{}"),
        )),
        &[],
    )
    .unwrap();
    let live = create_circuit_run_locked(&mut conn, circuit.id, mesh.id, "manual:2", "{}").unwrap();

    // With the per-test in-memory DB (issue #1691), the only runs
    // visible to this test are the two we just created — the
    // scope-to-this-circuit filter is now belt-and-suspenders.
    let active = list_active_circuit_runs_inner(&conn)
        .unwrap()
        .into_iter()
        .filter(|r| r.run.circuit_id == circuit.id)
        .collect::<Vec<_>>();
    assert_eq!(active.len(), 1);
    assert_eq!(active[0].run.id, live);
    assert_eq!(active[0].run.state, "pending");
    assert_eq!(active[0].circuit_name, "watched");
    assert!(active[0].circuit_enabled);
    assert_eq!(
        CircuitGraph::from_json(&active[0].circuit_graph_json)
            .unwrap()
            .nodes
            .len(),
        4
    );
}

#[test]
fn duplicate_trigger_identity_replays_the_existing_run() {
    // The spec's dedupe: re-reporting the same (circuit, identity)
    // replays the original run instead of minting a duplicate — but a
    // DIFFERENT circuit reacting to the same identity is independent.
    let mut conn = isolated_test_conn();
    let mesh = create_mesh_inner(&conn, "circuit-dedupe-mesh", "/tmp/circuit-dedupe").unwrap();
    let c1 =
        create_autopilot_circuit_inner(&conn, mesh.id, "one", "", &sample_graph_json()).unwrap();
    let c2 =
        create_autopilot_circuit_inner(&conn, mesh.id, "two", "", &sample_graph_json()).unwrap();

    let first =
        create_circuit_run_locked(&mut conn, c1.id, mesh.id, "issue:42:buildmesh:run", "{}")
            .unwrap();
    let replay =
        create_circuit_run_locked(&mut conn, c1.id, mesh.id, "issue:42:buildmesh:run", "{}")
            .unwrap();
    assert_eq!(
        first, replay,
        "same circuit + identity must dedupe to one run"
    );
    let independent =
        create_circuit_run_locked(&mut conn, c2.id, mesh.id, "issue:42:buildmesh:run", "{}")
            .unwrap();
    assert_ne!(
        first, independent,
        "a second circuit may process the same source independently"
    );
}

// Trigger-pass inputs (issue #1208): enabled circuits across meshes and
// the interval cooldown anchor.

#[test]
fn enabled_circuits_listing_spans_meshes_and_skips_disabled() {
    let conn = isolated_test_conn();
    let mesh_a = create_mesh_inner(&conn, "circuit-enabled-a", "/tmp/circuit-enabled-a").unwrap();
    let mesh_b = create_mesh_inner(&conn, "circuit-enabled-b", "/tmp/circuit-enabled-b").unwrap();
    let on_a =
        create_autopilot_circuit_inner(&conn, mesh_a.id, "on-a", "", &sample_graph_json()).unwrap();
    let on_b =
        create_autopilot_circuit_inner(&conn, mesh_b.id, "on-b", "", &sample_graph_json()).unwrap();
    let off =
        create_autopilot_circuit_inner(&conn, mesh_a.id, "off", "", &sample_graph_json()).unwrap();
    set_autopilot_circuit_enabled_inner(&conn, on_a.id, true).unwrap();
    set_autopilot_circuit_enabled_inner(&conn, on_b.id, true).unwrap();

    // With the per-test in-memory DB (issue #1691), the only circuits
    // visible to this test are the three we just created. The id
    // filter is now belt-and-suspenders against future test additions
    // that might inadvertently create a fourth enabled circuit.
    let listed: Vec<i64> = list_enabled_circuits_inner(&conn)
        .unwrap()
        .into_iter()
        .map(|c| c.id)
        .filter(|id| [on_a.id, on_b.id, off.id].contains(id))
        .collect();
    assert_eq!(listed.len(), 2, "disabled circuits must not appear");
    assert!(
        listed.contains(&on_a.id) && listed.contains(&on_b.id),
        "listing spans meshes"
    );
}

#[test]
fn latest_run_created_at_tracks_the_newest_run_and_none_before_any() {
    let mut conn = isolated_test_conn();
    let mesh = create_mesh_inner(&conn, "circuit-cooldown-mesh", "/tmp/circuit-cooldown").unwrap();
    let circuit =
        create_autopilot_circuit_inner(&conn, mesh.id, "paced", "", &sample_graph_json()).unwrap();

    assert!(
        latest_circuit_run_created_at_inner(&conn, circuit.id)
            .unwrap()
            .is_none(),
        "a never-fired circuit has no cooldown anchor"
    );

    create_circuit_run_locked(&mut conn, circuit.id, mesh.id, "interval:1000", "{}").unwrap();
    std::thread::sleep(std::time::Duration::from_millis(1100));
    create_circuit_run_locked(&mut conn, circuit.id, mesh.id, "interval:2500", "{}").unwrap();

    let latest = latest_circuit_run_created_at_inner(&conn, circuit.id)
        .unwrap()
        .unwrap();
    // MAX(created_at) must be the SECOND run's timestamp — the sleep
    // guarantees SQLite's datetime strings differ and sort correctly.
    let runs = list_circuit_runs_inner(&conn, circuit.id, 10).unwrap();
    let newest = runs
        .iter()
        .map(|r| r.created_at.as_str())
        .max()
        .unwrap()
        .to_string();
    assert_eq!(latest, newest);

    // The identity set the GitHub poll pass pre-filters against.
    let identities = list_circuit_trigger_identities_inner(&conn, circuit.id).unwrap();
    assert_eq!(identities.len(), 2);
    assert!(identities.contains(&"interval:1000".to_string()));
    assert!(identities.contains(&"interval:2500".to_string()));
}

// Migration pin: a v33 database receives the circuit tables during the
// migration runner's baseline-table phase.

#[test]
fn evolve_to_v34_creates_circuit_tables_and_queue_index_from_a_v33_db() {
    let conn = Connection::open_in_memory().unwrap();
    // Hand-rolled v33-shape DB: app_settings pinned at version 33 plus
    // just enough of meshes for the column walk to find its tables. No
    // circuit tables — a v33 build predates them.
    conn.execute_batch(
        "
        CREATE TABLE app_settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);
        CREATE TABLE meshes (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            name TEXT NOT NULL,
            path TEXT NOT NULL UNIQUE,
            layout TEXT NOT NULL DEFAULT 'grid',
            position INTEGER NOT NULL DEFAULT 0,
            created_at TEXT NOT NULL DEFAULT (datetime('now'))
        );
        INSERT OR REPLACE INTO app_settings (key, value) VALUES ('schema_version', '33');
        ",
    )
    .unwrap();

    crate::db::migrations::evolve_to(crate::db::migrations::SCHEMA_VERSION, &conn).unwrap();

    for table in [
        "autopilot_circuits",
        "autopilot_circuit_runs",
        "autopilot_circuit_run_steps",
        "autopilot_circuit_run_agent_leases",
    ] {
        let present: bool = conn
            .query_row(
                "SELECT COUNT(*) FROM sqlite_master WHERE type='table' AND name=?1",
                [table],
                |row| row.get::<_, i64>(0).map(|c| c > 0),
            )
            .unwrap();
        assert!(present, "table {table} must exist after schema evolution");
    }

    // The UNIQUE(run_id, node_id) constraint is load-bearing for the
    // engine's upsert commit — pin it directly.
    let dupes_rejected = conn
        .execute_batch(
            "
            INSERT INTO autopilot_circuits (mesh_id, name) VALUES (1, 'pin');
            INSERT INTO autopilot_circuit_runs (circuit_id, mesh_id) VALUES (1, 1);
            INSERT INTO autopilot_circuit_run_steps (run_id, node_id, status)
                VALUES (1, 'spawn', 'running');
            ",
        )
        .and_then(|_| {
            conn.execute(
                "INSERT INTO autopilot_circuit_run_steps (run_id, node_id, status) \
                 VALUES (1, 'spawn', 'completed')",
                [],
            )
        })
        .is_err();
    assert!(
        dupes_rejected,
        "a second (run_id, node_id) row must violate the UNIQUE constraint"
    );

    let queue_index: bool = conn
        .query_row(
            "SELECT COUNT(*) FROM sqlite_master WHERE type='index' AND name='idx_circuit_runs_mesh_queue'",
            [],
            |row| row.get::<_, i64>(0).map(|c| c > 0),
        )
        .unwrap();
    assert!(
        queue_index,
        "queue ordering must have a composite mesh/state/position index"
    );

    // Idempotent: re-running the migration must not error or duplicate.
    crate::db::migrations::evolve_to(crate::db::migrations::SCHEMA_VERSION, &conn).unwrap();
}

#[test]
fn review_preset_migration_collapses_duplicates_and_backfills_source_binding() {
    let conn = Connection::open_in_memory().unwrap();
    conn.execute_batch(
        "
        PRAGMA foreign_keys = ON;
        CREATE TABLE app_settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);
        INSERT INTO app_settings (key, value) VALUES ('schema_version', '39');
        CREATE TABLE meshes (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            name TEXT NOT NULL,
            path TEXT NOT NULL UNIQUE,
            layout TEXT NOT NULL DEFAULT 'grid',
            position INTEGER NOT NULL DEFAULT 0,
            created_at TEXT NOT NULL DEFAULT (datetime('now'))
        );
        INSERT INTO meshes (name, path) VALUES ('mesh', '/tmp/review-migration');
        CREATE TABLE agent_nodes (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            mesh_id INTEGER NOT NULL,
            name TEXT NOT NULL,
            path TEXT NOT NULL,
            branch TEXT NOT NULL DEFAULT 'main',
            env TEXT NOT NULL DEFAULT 'windows',
            provider TEXT NOT NULL DEFAULT 'anthropic',
            status TEXT NOT NULL DEFAULT 'idle',
            cli_session_id TEXT,
            worktree_name TEXT,
            created_at TEXT NOT NULL DEFAULT (datetime('now'))
        );
        INSERT INTO agent_nodes (id, mesh_id, name, path) VALUES (7, 1, 'source', '/tmp/source');
        CREATE TABLE autopilot_circuits (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            mesh_id INTEGER NOT NULL,
            name TEXT NOT NULL,
            description TEXT NOT NULL DEFAULT '',
            enabled INTEGER NOT NULL DEFAULT 0,
            concurrency_limit INTEGER NOT NULL DEFAULT 1,
            graph_json TEXT NOT NULL DEFAULT '{}',
            created_at TEXT NOT NULL DEFAULT (datetime('now')),
            updated_at TEXT NOT NULL DEFAULT (datetime('now'))
        );
        CREATE TABLE autopilot_circuit_runs (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            circuit_id INTEGER NOT NULL,
            mesh_id INTEGER NOT NULL,
            trigger_identity TEXT NOT NULL DEFAULT '',
            state TEXT NOT NULL DEFAULT 'pending',
            context_json TEXT NOT NULL DEFAULT '{}',
            queue_position INTEGER NOT NULL DEFAULT 0,
            created_at TEXT NOT NULL DEFAULT (datetime('now')),
            updated_at TEXT NOT NULL DEFAULT (datetime('now')),
            UNIQUE (circuit_id, trigger_identity)
        );
        INSERT INTO autopilot_circuits (mesh_id, name, description, graph_json)
            VALUES (1, 'Review agent 7', 'Review an existing agent and return findings until approved', '{}');
        INSERT INTO autopilot_circuits (mesh_id, name, description, graph_json)
            VALUES (1, 'Review agent 7', 'Review an existing agent and return findings until approved', '{}');
        INSERT INTO autopilot_circuit_runs (circuit_id, mesh_id, trigger_identity, context_json)
            VALUES (2, 1, 'manual:agent:7:old', '{\"source.agent_id\":\"7\"}');
        INSERT INTO autopilot_circuit_runs (circuit_id, mesh_id, trigger_identity, context_json)
            VALUES (1, 1, 'manual:agent:999:old', '{\"source.agent_id\":\"999\"}');
        ",
    )
    .unwrap();

    crate::db::migrations::evolve_to(crate::db::migrations::SCHEMA_VERSION, &conn).unwrap();

    let preset_count: i64 = conn
        .query_row(
            "SELECT COUNT(*) FROM autopilot_circuits WHERE mesh_id = 1 AND is_preset = 1",
            [],
            |row| row.get(0),
        )
        .unwrap();
    assert_eq!(preset_count, 1);
    let (circuit_id, source_id): (i64, Option<i64>) = conn
        .query_row(
            "SELECT circuit_id, source_agent_node_id FROM autopilot_circuit_runs WHERE id = 1",
            [],
            |row| Ok((row.get(0)?, row.get(1)?)),
        )
        .unwrap();
    assert_eq!(
        circuit_id, 1,
        "run history moves to the canonical preset row"
    );
    assert_eq!(source_id, Some(7));
    let missing_source: Option<i64> = conn
        .query_row(
            "SELECT source_agent_node_id FROM autopilot_circuit_runs WHERE id = 2",
            [],
            |row| row.get(0),
        )
        .unwrap();
    assert_eq!(
        missing_source, None,
        "deleted historical sources remain nullable during migration"
    );
    let unique_preset_index: bool = conn
        .query_row(
            "SELECT COUNT(*) FROM sqlite_master WHERE type = 'index' AND name = 'uq_autopilot_circuits_preset_mesh'",
            [],
            |row| row.get::<_, i64>(0).map(|count| count > 0),
        )
        .unwrap();
    assert!(
        unique_preset_index,
        "each mesh can have only one review preset row"
    );
}

// Milestone 2 (#1207): pause/resume, retry attempts, gate outcomes.

#[test]
fn paused_runs_stay_active_and_counters_count_them() {
    let mut conn = isolated_test_conn();
    let mesh = create_mesh_inner(&conn, "circuit-pause-mesh", "/tmp/circuit-pause").unwrap();
    let circuit =
        create_autopilot_circuit_inner(&conn, mesh.id, "pausable", "", &sample_graph_json())
            .unwrap();

    // A running step on a RUNNING run occupies one slot.
    let r1 = create_circuit_run_locked(&mut conn, circuit.id, mesh.id, "manual:1", "{}").unwrap();
    commit_circuit_advance_locked(
        &mut conn,
        r1,
        Some("running"),
        None,
        &[CircuitStepOp {
            node_id: "spawn".into(),
            status: "running".into(),
            outcome: None,
            error: None,
            agent_node_id: Some(900),
            attempt: 1,
            fresh_attempt: false,
        }],
    )
    .unwrap();

    // Pause the run: it must stay in the active list.
    // With the per-test in-memory DB (issue #1691), the only run visible
    // to this test is `r1`; the circuit-scoped filter is belt-and-suspenders.
    set_circuit_run_state_inner(&conn, r1, "paused").unwrap();
    let active = list_active_circuit_runs_inner(&conn).unwrap();
    let mine: Vec<_> = active
        .iter()
        .filter(|a| a.run.circuit_id == circuit.id)
        .collect();
    assert_eq!(
        mine.len(),
        1,
        "a paused run stays active (it resumes later)"
    );
    assert_eq!(mine[0].run.state, "paused");

    // Resume flips the state back through the same setter.
    set_circuit_run_state_inner(&conn, r1, "running").unwrap();
    let active = list_active_circuit_runs_inner(&conn).unwrap();
    let mine: Vec<_> = active
        .iter()
        .filter(|a| a.run.circuit_id == circuit.id)
        .collect();
    assert_eq!(mine[0].run.state, "running");
}

#[test]
fn requeueing_a_paused_run_preserves_progress_and_returns_it_to_the_mesh_queue() {
    let mut conn = isolated_test_conn();
    let mesh = create_mesh_inner(&conn, "circuit-requeue", "/tmp/circuit-requeue").unwrap();
    let circuit =
        create_autopilot_circuit_inner(&conn, mesh.id, "pause-resume", "", &sample_graph_json())
            .unwrap();
    let run = create_circuit_run_locked(
        &mut conn,
        circuit.id,
        mesh.id,
        "manual:requeue",
        r#"{"operator.admit_now":"1"}"#,
    )
    .unwrap();
    commit_circuit_advance_locked(
        &mut conn,
        run,
        Some("running"),
        None,
        &[CircuitStepOp {
            node_id: "spawn".into(),
            status: "completed".into(),
            outcome: Some(Some("completed".into())),
            error: None,
            agent_node_id: Some(901),
            attempt: 1,
            fresh_attempt: false,
        }],
    )
    .unwrap();
    set_circuit_run_state_inner(&conn, run, "paused").unwrap();
    let existing =
        create_circuit_run_locked(&mut conn, circuit.id, mesh.id, "manual:existing", "{}").unwrap();

    circuit::queue::requeue_paused_circuit_run_locked(&mut conn, run).unwrap();

    let row = get_circuit_run_inner(&conn, run).unwrap().unwrap();
    assert_eq!(row.state, "pending");
    let stored = circuit::context_store::StoredContext::of_column(&row.context_json);
    assert_eq!(stored.get("operator.resumed"), Some("1"));
    assert_eq!(stored.get("operator.admit_now"), None);
    let step = list_circuit_run_steps_inner(&conn, run)
        .unwrap()
        .into_iter()
        .find(|step| step.node_id == "spawn")
        .unwrap();
    assert_eq!(step.status, "completed");
    assert_eq!(step.agent_node_id, Some(901));
    let queued: Vec<i64> = list_queued_circuit_runs_inner(&conn, mesh.id)
        .unwrap()
        .into_iter()
        .map(|(run, _)| run.id)
        .collect();
    assert_eq!(
        queued,
        vec![existing, run],
        "resume joins the back of the queue"
    );
    let (kind, detail, source): (String, String, String) = conn
        .query_row(
            "SELECT kind, detail, source FROM circuit_run_history
             WHERE run_id = ?1 ORDER BY id DESC LIMIT 1",
            params![run],
            |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
        )
        .unwrap();
    assert_eq!(
        (kind.as_str(), detail.as_str(), source.as_str()),
        ("run_transition", "pending", "operator")
    );
}

#[test]
fn starting_a_queued_run_now_marks_it_durably_and_refuses_non_queued_runs() {
    let mut conn = isolated_test_conn();
    let mesh = create_mesh_inner(&conn, "circuit-start-now", "/tmp/circuit-start-now").unwrap();
    let circuit =
        create_autopilot_circuit_inner(&conn, mesh.id, "start-now", "", &sample_graph_json())
            .unwrap();
    let pending =
        create_circuit_run_locked(&mut conn, circuit.id, mesh.id, "manual:now", "{}").unwrap();
    let running =
        create_circuit_run_locked(&mut conn, circuit.id, mesh.id, "manual:running", "{}").unwrap();
    set_circuit_run_state_inner(&conn, running, "running").unwrap();

    circuit::queue::admit_circuit_run_now_locked(&mut conn, pending).unwrap();

    let row = get_circuit_run_inner(&conn, pending).unwrap().unwrap();
    let stored = circuit::context_store::StoredContext::of_column(&row.context_json);
    assert_eq!(stored.get("operator.admit_now"), Some("1"));
    let (kind, source): (String, String) = conn
        .query_row(
            "SELECT kind, source FROM circuit_run_history
             WHERE run_id = ?1 ORDER BY id DESC LIMIT 1",
            params![pending],
            |row| Ok((row.get(0)?, row.get(1)?)),
        )
        .unwrap();
    assert_eq!(
        (kind.as_str(), source.as_str()),
        ("operator_start_now", "operator")
    );

    let error = circuit::queue::admit_circuit_run_now_locked(&mut conn, running)
        .unwrap_err()
        .to_string();
    assert!(
        error.contains("only queued runs can be started now"),
        "{error}"
    );
    let missing = circuit::queue::admit_circuit_run_now_locked(&mut conn, 999_999)
        .unwrap_err()
        .to_string();
    assert!(missing.contains("does not exist"), "{missing}");
}

#[test]
fn requeueing_requires_a_paused_run() {
    let mut conn = isolated_test_conn();
    let mesh =
        create_mesh_inner(&conn, "circuit-requeue-state", "/tmp/circuit-requeue-state").unwrap();
    let circuit =
        create_autopilot_circuit_inner(&conn, mesh.id, "pause-state", "", &sample_graph_json())
            .unwrap();
    let run =
        create_circuit_run_locked(&mut conn, circuit.id, mesh.id, "manual:state", "{}").unwrap();
    let error = circuit::queue::requeue_paused_circuit_run_locked(&mut conn, run)
        .unwrap_err()
        .to_string();
    assert!(error.contains("only paused runs can be resumed"), "{error}");
}

#[test]
fn fresh_attempt_ops_clear_the_previous_round_and_bump_attempt() {
    let mut conn = isolated_test_conn();
    let mesh = create_mesh_inner(&conn, "circuit-retry-mesh", "/tmp/circuit-retry").unwrap();
    let circuit =
        create_autopilot_circuit_inner(&conn, mesh.id, "flaky", "", &sample_graph_json()).unwrap();
    let run_id =
        create_circuit_run_locked(&mut conn, circuit.id, mesh.id, "manual:1", "{}").unwrap();

    // Round 1 fails with an error.
    commit_circuit_advance_locked(
        &mut conn,
        run_id,
        None,
        None,
        &[CircuitStepOp {
            node_id: "work".into(),
            status: "failed".into(),
            outcome: Some(Some("failed".into())),
            error: Some(Some("boom".into())),
            agent_node_id: None,
            attempt: 1,
            fresh_attempt: false,
        }],
    )
    .unwrap();

    // Retry reset: fresh_attempt clears outcome/error and stamps attempt 2.
    commit_circuit_advance_locked(
        &mut conn,
        run_id,
        None,
        None,
        &[CircuitStepOp {
            node_id: "work".into(),
            status: StepStatus::Queued.as_db_str().into(),
            outcome: Some(None),
            error: None,
            agent_node_id: None,
            attempt: 2,
            fresh_attempt: true,
        }],
    )
    .unwrap();

    let steps = list_circuit_run_steps_inner(&conn, run_id).unwrap();
    let work = steps.iter().find(|s| s.node_id == "work").unwrap();
    assert_eq!(work.status, StepStatus::Queued.as_db_str());
    assert_eq!(work.attempt, 2, "the retry's execution count persists");
    assert_eq!(work.outcome, None, "fresh attempt clears the stale outcome");
    assert_eq!(
        work.error_message, None,
        "fresh attempt clears the stale error"
    );
    assert!(work.started_at.is_some());
    assert!(
        work.completed_at.is_none(),
        "a reset step is back in flight"
    );
}

#[test]
fn explicit_error_clear_works_for_running_and_completed_steps() {
    let mut conn = isolated_test_conn();
    let mesh = create_mesh_inner(&conn, "classifier recovery", "/tmp/classifier-recovery").unwrap();
    let circuit =
        create_autopilot_circuit_inner(&conn, mesh.id, "gated", "", &sample_graph_json()).unwrap();
    let run_id =
        create_circuit_run_locked(&mut conn, circuit.id, mesh.id, "manual:1", "{}").unwrap();
    let mut op = CircuitStepOp {
        node_id: "classifier".into(),
        status: "running".into(),
        outcome: None,
        error: Some(Some("Classifier unavailable; retrying".into())),
        agent_node_id: None,
        attempt: 2,
        fresh_attempt: false,
    };
    commit_circuit_advance_locked(&mut conn, run_id, None, None, &[op.clone()]).unwrap();
    assert!(list_circuit_run_steps_inner(&conn, run_id).unwrap()[0]
        .error_message
        .is_some());
    op.error = Some(None);
    commit_circuit_advance_locked(&mut conn, run_id, None, None, &[op.clone()]).unwrap();
    assert_eq!(
        list_circuit_run_steps_inner(&conn, run_id).unwrap()[0].error_message,
        None
    );
    op.error = Some(Some("stale again".into()));
    commit_circuit_advance_locked(&mut conn, run_id, None, None, &[op.clone()]).unwrap();
    op.status = "completed".into();
    op.outcome = Some(Some("completed".into()));
    op.error = Some(None);
    commit_circuit_advance_locked(&mut conn, run_id, None, None, &[op]).unwrap();
    let step = list_circuit_run_steps_inner(&conn, run_id)
        .unwrap()
        .remove(0);
    assert_eq!(step.error_message, None);
    assert_eq!(step.attempt, 2);
    assert!(step.completed_at.is_some());
}

#[test]
fn gate_outcomes_stamp_completed_at_and_round_trip() {
    let mut conn = isolated_test_conn();
    let mesh = create_mesh_inner(&conn, "circuit-gate-mesh", "/tmp/circuit-gate").unwrap();
    let circuit =
        create_autopilot_circuit_inner(&conn, mesh.id, "gated", "", &sample_graph_json()).unwrap();
    let run_id =
        create_circuit_run_locked(&mut conn, circuit.id, mesh.id, "manual:1", "{}").unwrap();

    for outcome in ["blocked", "working", "green", "red"] {
        commit_circuit_advance_locked(
            &mut conn,
            run_id,
            None,
            None,
            &[CircuitStepOp {
                node_id: format!("gate-{outcome}"),
                status: "completed".into(),
                outcome: Some(Some(outcome.into())),
                error: None,
                agent_node_id: None,
                attempt: 1,
                fresh_attempt: false,
            }],
        )
        .unwrap();
    }

    // A blocked STATUS (collaborator approval parking) is not terminal.
    commit_circuit_advance_locked(
        &mut conn,
        run_id,
        None,
        None,
        &[CircuitStepOp {
            node_id: "approval".into(),
            status: "blocked".into(),
            outcome: None,
            error: None,
            agent_node_id: None,
            attempt: 1,
            fresh_attempt: false,
        }],
    )
    .unwrap();

    let steps = list_circuit_run_steps_inner(&conn, run_id).unwrap();
    for outcome in ["blocked", "working", "green", "red"] {
        let step = steps
            .iter()
            .find(|s| s.node_id == format!("gate-{outcome}"))
            .unwrap();
        assert_eq!(step.outcome.as_deref(), Some(outcome));
        assert!(
            step.completed_at.is_some(),
            "gate outcome {outcome} is terminal and stamps completed_at"
        );
    }
    let parked = steps.iter().find(|s| s.node_id == "approval").unwrap();
    assert!(
        parked.completed_at.is_none(),
        "a blocked status parks without completing"
    );
}

#[test]
fn existing_circuit_run_ids_reports_only_rows_that_still_exist() {
    let mut conn = isolated_test_conn();
    let mesh = create_mesh_inner(&conn, "handoff gc", "/tmp/handoff-gc").unwrap();
    let circuit =
        create_autopilot_circuit_inner(&conn, mesh.id, "gc", "", &sample_graph_json()).unwrap();
    let kept =
        create_circuit_run_locked(&mut conn, circuit.id, mesh.id, "manual:kept", "{}").unwrap();
    let deleted =
        create_circuit_run_locked(&mut conn, circuit.id, mesh.id, "manual:gone", "{}").unwrap();
    conn.execute(
        "DELETE FROM autopilot_circuit_runs WHERE id = ?1",
        [deleted],
    )
    .unwrap();

    let existing = existing_circuit_run_ids_inner(&conn, &[kept, deleted, kept + 1000]).unwrap();
    assert_eq!(existing, std::collections::HashSet::from([kept]));

    assert!(existing_circuit_run_ids_inner(&conn, &[])
        .unwrap()
        .is_empty());
}

#[test]
fn existing_circuit_run_ids_finds_a_live_run_across_the_query_chunk_boundary() {
    let mut conn = isolated_test_conn();
    let mesh = create_mesh_inner(&conn, "handoff chunks", "/tmp/handoff-chunks").unwrap();
    let circuit =
        create_autopilot_circuit_inner(&conn, mesh.id, "chunks", "", &sample_graph_json()).unwrap();
    let run =
        create_circuit_run_locked(&mut conn, circuit.id, mesh.id, "manual:chunk", "{}").unwrap();
    // The live run lands in the second chunk: 1,000 ids is two queries of 500.
    let mut ids: Vec<i64> = (1_000_000..1_000_000 + 999).collect();
    ids.push(run);

    let existing = existing_circuit_run_ids_inner(&conn, &ids).unwrap();

    assert_eq!(existing, std::collections::HashSet::from([run]));
}
