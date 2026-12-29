//! DB schema migration tests
//!
//! Tests that verify incremental migrations add columns without data loss.
//!
//! Run with: cargo test --package buildmesh --lib db::tests::migration

#[cfg(test)]
mod tests {
    use rusqlite::{Connection, Result as SqlResult};

    #[test]
    fn project_scope_upgrade_preserves_legacy_cwd_and_saved_scope_after_reopen() {
        let td = crate::env::test_helpers::TestDir::new("scope-db-upgrade");
        let db_path = td.path().join("scope.sqlite");
        let conn = Connection::open(&db_path).unwrap();
        crate::db::init_schema(&conn).unwrap();
        conn.execute(
            "INSERT INTO meshes(id,name,path) VALUES(1,'scope','/repo/family/parents')",
            [],
        )
        .unwrap();
        conn.execute("INSERT INTO agent_nodes(id,mesh_id,name,path,use_worktree,worktree_name,worktree_path) VALUES(1,1,'legacy','/repo/family/parents',1,'legacy','/owned/legacy')", []).unwrap();
        conn.execute_batch("DROP TRIGGER agent_node_sessions_on_delete; ALTER TABLE agent_nodes DROP COLUMN project_scope; UPDATE app_settings SET value='48' WHERE key='schema_version';").unwrap();
        for _ in 0..2 {
            crate::db::init_schema(&conn).unwrap();
            let node = crate::db::agent_node::get_agent_node_by_id_inner(&conn, 1).unwrap();
            assert_eq!(node.project_scope, None);
            assert_eq!(
                crate::env::node_working_path(&node).raw_path,
                "/owned/legacy"
            );
        }
        conn.execute(
            "UPDATE agent_nodes SET project_scope='family/parents' WHERE id=1",
            [],
        )
        .unwrap();
        drop(conn);
        let conn = Connection::open(db_path).unwrap();
        crate::db::init_schema(&conn).unwrap();
        let node = crate::db::agent_node::get_agent_node_by_id_inner(&conn, 1).unwrap();
        assert_eq!(node.project_scope.as_deref(), Some("family/parents"));
        assert_eq!(
            crate::env::node_working_path(&node).raw_path,
            "/owned/legacy/family/parents"
        );
        assert_eq!(
            crate::env::node_worktree_path(&node).unwrap().raw_path,
            "/owned/legacy"
        );
    }

    #[test]
    fn lifecycle_snapshot_upgrade_preserves_existing_nodes_and_repeats() {
        let conn = Connection::open_in_memory().unwrap();
        crate::db::init_schema(&conn).unwrap();
        conn.execute(
            "INSERT INTO meshes (id,name,path) VALUES (1,'mesh','C:/mesh')",
            [],
        )
        .unwrap();
        conn.execute("INSERT INTO agent_nodes (id,mesh_id,name,path,status) VALUES (1,1,'node','C:/mesh','awaiting_input')", []).unwrap();
        conn.execute_batch(
            "ALTER TABLE agent_nodes DROP COLUMN lifecycle_snapshot;
            UPDATE app_settings SET value='45' WHERE key='schema_version';",
        )
        .unwrap();
        for _ in 0..2 {
            crate::db::init_schema(&conn).unwrap();
            let node = crate::db::agent_node::get_agent_node_by_id_inner(&conn, 1).unwrap();
            assert_eq!(node.status, crate::models::SessionStatus::AwaitingInput);
            assert!(node.lifecycle.is_none());
        }
    }

    #[test]
    fn spawn_configuration_column_upgrade_preserves_existing_nodes() {
        let conn = Connection::open_in_memory().unwrap();
        crate::db::init_schema(&conn).unwrap();
        conn.execute(
            "INSERT INTO meshes (id, name, path) VALUES (1, 'configurations', 'C:/configurations')",
            [],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO agent_nodes (id, mesh_id, name, path, branch, env, provider) VALUES (1, 1, 'existing', 'C:/configurations', 'main', 'windows', 'codex')",
            [],
        )
        .unwrap();
        conn.execute_batch(
            "DROP TRIGGER agent_node_sessions_on_insert;
             DROP TRIGGER agent_node_sessions_on_update;
             DROP TRIGGER agent_node_sessions_on_delete;
             ALTER TABLE agent_nodes DROP COLUMN spawn_configuration;",
        )
        .unwrap();
        crate::db::init_schema(&conn).unwrap();
        let row: (String, Option<String>) = conn
            .query_row(
                "SELECT name, spawn_configuration FROM agent_nodes WHERE id=1",
                [],
                |r| Ok((r.get(0)?, r.get(1)?)),
            )
            .unwrap();
        assert_eq!(row, ("existing".into(), None));
        conn.execute(
            "UPDATE agent_nodes SET spawn_configuration = '{\"model\":\"sol\"}' WHERE id=1",
            [],
        )
        .unwrap();
        crate::db::init_schema(&conn).unwrap();
        assert_eq!(
            conn.query_row(
                "SELECT spawn_configuration FROM agent_nodes WHERE id=1",
                [],
                |r| r.get::<_, String>(0),
            )
            .unwrap(),
            "{\"model\":\"sol\"}"
        );
    }

    #[test]
    fn saved_issue_review_contract_upgrades_stock_preserves_custom_and_defers_active_runs() {
        use crate::circuit::model::{
            CircuitGraph, CircuitNodeKind as K, EdgeCondition, StepOutcome,
        };
        let conn = Connection::open_in_memory().unwrap();
        crate::db::init_schema(&conn).unwrap();
        conn.execute(
            "INSERT INTO meshes (id, name, path) VALUES (1, 'review', 'C:/review')",
            [],
        )
        .unwrap();
        let fixture: CircuitGraph = serde_json::from_str(include_str!(
            "../../tests/fixtures/legacy-issue-review-circuit.json"
        ))
        .unwrap();
        // Keep the recovery/topology migration separate from this prompt
        // migration test by using the current graph with the historically
        // shipped reviewer and feedback text.
        let mut legacy = CircuitGraph::issue_driven_autopilot_review("buildmesh:run");
        for id in ["reviewer", "follow_feedback"] {
            let previous = &fixture.node(id).unwrap().kind;
            legacy
                .nodes
                .iter_mut()
                .find(|node| node.id == id)
                .unwrap()
                .kind = previous.clone();
        }
        legacy.validate().unwrap();
        let mut configured = legacy.clone();
        if let K::SpawnAgentNode {
            provider, model, ..
        } = &mut configured
            .nodes
            .iter_mut()
            .find(|n| n.id == "reviewer")
            .unwrap()
            .kind
        {
            *provider = Some("codex".into());
            *model = Some("review-model".into());
        }
        if let K::RetryLimit { max_retries } = &mut configured
            .nodes
            .iter_mut()
            .find(|n| n.id == "review_retry")
            .unwrap()
            .kind
        {
            *max_retries = 5;
        }
        let mut custom_prompt = legacy.clone();
        if let K::SpawnAgentNode { prompt, .. } = &mut custom_prompt
            .nodes
            .iter_mut()
            .find(|n| n.id == "reviewer")
            .unwrap()
            .kind
        {
            *prompt = "My custom review".into();
        }
        let mut custom_edges = legacy.clone();
        custom_edges.edges.retain(|e| e.to != "close_reviewer");
        for (id, graph) in [
            (1, &configured),
            (2, &custom_prompt),
            (3, &custom_edges),
            (4, &legacy),
        ] {
            conn.execute("INSERT INTO autopilot_circuits (id, mesh_id, name, graph_json) VALUES (?1, 1, 'review', ?2)",
                rusqlite::params![id, graph.to_json().unwrap()]).unwrap();
        }
        conn.execute("INSERT INTO autopilot_circuit_runs (id, circuit_id, mesh_id, state) VALUES (10, 4, 1, 'paused')", []).unwrap();
        let read = |id: i64| -> CircuitGraph {
            let json: String = conn
                .query_row(
                    "SELECT graph_json FROM autopilot_circuits WHERE id=?1",
                    [id],
                    |r| r.get(0),
                )
                .unwrap();
            CircuitGraph::from_json(&json).unwrap()
        };
        crate::db::init_schema(&conn).unwrap();
        let upgraded = read(1);
        upgraded.validate().unwrap();
        assert!(
            matches!(&upgraded.node("review_classifier").unwrap().kind, K::ReviewVerdict { target_node_id } if target_node_id.as_deref() == Some("reviewer"))
        );
        assert!(upgraded.edges.iter().any(|e| e.from == "review_classifier"
            && e.to == "follow_feedback"
            && e.condition == EdgeCondition::OnOutcome(StepOutcome::Working)));
        assert!(upgraded.node("close_approved").is_some());
        assert!(upgraded.node("review_exhausted").is_some());
        assert!(upgraded.node("review_blocked").is_none());
        assert!(!upgraded
            .edges
            .iter()
            .any(|edge| { edge.from == "review_classifier" && edge.to == "review_blocked" }));
        assert!(
            matches!(&upgraded.node("reviewer").unwrap().kind, K::SpawnAgentNode { provider, model, prompt, .. } if provider.as_deref() == Some("codex") && model.as_deref() == Some("review-model") && prompt == &CircuitGraph::pr_review_prompt())
        );
        assert!(matches!(
            &upgraded.node("review_retry").unwrap().kind,
            K::RetryLimit { max_retries: 5 }
        ));
        assert_eq!(
            read(2).node("reviewer").unwrap().kind,
            custom_prompt.node("reviewer").unwrap().kind
        );
        assert_eq!(read(3).edges, custom_edges.edges);
        assert_eq!(read(4), legacy);
        conn.execute(
            "UPDATE autopilot_circuit_runs SET state='completed' WHERE id=10",
            [],
        )
        .unwrap();
        crate::db::init_schema(&conn).unwrap();
        let completed = read(4);
        let canonical = CircuitGraph::issue_driven_autopilot_review("buildmesh:run");
        let expected_feedback = match &canonical.node("follow_feedback").unwrap().kind {
            K::InjectPty { prompt, .. } => prompt,
            _ => unreachable!(),
        };
        assert!(matches!(
            &completed.node("reviewer").unwrap().kind,
            K::SpawnAgentNode { prompt, .. } if prompt == &CircuitGraph::pr_review_prompt()
        ));
        assert!(matches!(
            &completed.node("follow_feedback").unwrap().kind,
            K::InjectPty { prompt, .. } if prompt == expected_feedback
        ));
        assert_eq!(read(1), upgraded);
    }

    #[test]
    fn an_early_upgrade_flag_pins_normalized_runs_before_publication_changes() {
        use crate::circuit::model::{
            CircuitGraph, CircuitNodeKind, EdgeCondition, OpenPrPolicy, StepOutcome,
        };
        let conn = Connection::open_in_memory().unwrap();
        crate::db::init_schema(&conn).unwrap();
        conn.execute(
            "INSERT INTO meshes (id, name, path) VALUES (1, 'early upgrade', 'C:/early-upgrade')",
            [],
        )
        .unwrap();
        let mut legacy = crate::circuit::test_support::pre_publication_issue_review();
        legacy
            .nodes
            .iter_mut()
            .find(|node| node.id == "review_classifier")
            .unwrap()
            .kind = CircuitNodeKind::LlmTurnClassifier {
            target_node_id: Some("reviewer".into()),
        };
        legacy
            .edges
            .iter_mut()
            .find(|edge| edge.from == "review_classifier" && edge.to == "follow_feedback")
            .unwrap()
            .condition = EdgeCondition::OnOutcome(StepOutcome::Completed);
        assert!(legacy.retarget_edge("review_retry", "review_exhausted", "complete"));
        if let CircuitNodeKind::GithubAction { open_pr_policy, .. } = &mut legacy
            .nodes
            .iter_mut()
            .find(|node| node.id == "open_pr")
            .unwrap()
            .kind
        {
            *open_pr_policy = None;
        }
        let original = legacy.to_json().unwrap();
        conn.execute(
            "INSERT INTO autopilot_circuits (id, mesh_id, name, graph_json) VALUES (1, 1, 'legacy', ?1)",
            [&original],
        )
        .unwrap();
        conn.execute_batch(
            "INSERT INTO autopilot_circuit_runs (id, circuit_id, mesh_id, state) VALUES (10, 1, 1, 'running');",
        )
        .unwrap();
        conn.execute(
            "DELETE FROM app_settings WHERE key IN (?1, ?2)",
            rusqlite::params![
                crate::db::migrations::ISSUE_REVIEW_FIRST_TURN_UPGRADE_FLAG,
                crate::db::migrations::ISSUE_REVIEW_VERDICT_UPGRADE_FLAG
            ],
        )
        .unwrap();

        crate::db::migrations::evolve_to(crate::db::migrations::SCHEMA_VERSION, &conn).unwrap();
        let saved: String = conn
            .query_row(
                "SELECT graph_json FROM autopilot_circuits WHERE id = 1",
                [],
                |row| row.get(0),
            )
            .unwrap();
        let upgraded = CircuitGraph::from_json(&saved).unwrap();
        upgraded.validate().unwrap();
        assert!(
            upgraded.has_review_topology_of(&CircuitGraph::issue_driven_autopilot_review(
                "buildmesh:run"
            ))
        );
        assert!(upgraded.node("merge_verify").is_some());
        let snapshot: String = conn
            .query_row(
                "SELECT graph_json FROM circuit_run_snapshots WHERE run_id = 10",
                [],
                |row| row.get(0),
            )
            .unwrap();
        let snapshot = CircuitGraph::from_json(&snapshot).unwrap();
        assert!(matches!(
            &snapshot.node("open_pr").unwrap().kind,
            CircuitNodeKind::GithubAction {
                open_pr_policy: Some(OpenPrPolicy::RequireExisting),
                ..
            }
        ));
        assert!(matches!(
            &snapshot.node("review_classifier").unwrap().kind,
            CircuitNodeKind::ReviewVerdict { .. }
        ));
        assert!(snapshot.node("close_reviewer").is_some());
        assert!(snapshot.node("merge_verify").is_none());
        crate::db::migrations::evolve_to(crate::db::migrations::SCHEMA_VERSION, &conn).unwrap();
        assert_eq!(
            conn.query_row(
                "SELECT graph_json FROM autopilot_circuits WHERE id = 1",
                [],
                |row| row.get::<_, String>(0)
            )
            .unwrap(),
            saved
        );
    }

    #[test]
    fn review_publication_flow_upgrade_pins_runs_and_rewrites_only_stock_server_owned_graphs() {
        use crate::circuit::model::{CircuitGraph, CircuitNode, CircuitNodeKind};
        use crate::circuit::test_support::{
            pre_publication_issue_review, pre_publication_local_review,
        };
        let conn = Connection::open_in_memory().unwrap();
        crate::db::init_schema(&conn).unwrap();
        conn.execute(
            "INSERT INTO meshes (id, name, path) VALUES (1, 'publication', 'C:/publication')",
            [],
        )
        .unwrap();

        let preset = pre_publication_local_review(3).to_json().unwrap();
        let issue = pre_publication_issue_review().to_json().unwrap();
        // A Review-derived copy is user-owned, and a customized issue graph
        // has extra obligations: neither is rewritten.
        let copy = pre_publication_local_review(3).to_json().unwrap();
        let mut customized = pre_publication_issue_review();
        customized.nodes.push(CircuitNode {
            id: "announce".into(),
            kind: CircuitNodeKind::Notify {
                message: "custom".into(),
            },
        });
        let customized = customized.to_json().unwrap();
        for (id, graph, is_preset) in [
            (1, &preset, 1),
            (2, &issue, 0),
            (3, &copy, 0),
            (4, &customized, 0),
        ] {
            conn.execute(
                "INSERT INTO autopilot_circuits (id, mesh_id, name, graph_json, is_preset) VALUES (?1, 1, 'c', ?2, ?3)",
                rusqlite::params![id, graph, is_preset],
            ).unwrap();
        }
        conn.execute_batch(
            "INSERT INTO autopilot_circuit_runs (id, circuit_id, mesh_id, trigger_identity, state) VALUES
                (10, 2, 1, 'issue:7:run', 'running'), (11, 1, 1, 'manual:a', 'failed');",
        ).unwrap();
        conn.execute(
            "DELETE FROM app_settings WHERE key = ?1",
            [crate::db::migrations::REVIEW_PUBLICATION_FLOW_UPGRADE_FLAG],
        )
        .unwrap();

        crate::db::migrations::evolve_to(crate::db::migrations::SCHEMA_VERSION, &conn).unwrap();
        let read = |id: i64| -> String {
            conn.query_row(
                "SELECT graph_json FROM autopilot_circuits WHERE id = ?1",
                [id],
                |row| row.get(0),
            )
            .unwrap()
        };
        let upgraded_preset = CircuitGraph::from_json(&read(1)).unwrap();
        assert!(upgraded_preset.has_review_topology_of(&CircuitGraph::agent_review(None, None, 3)));
        let upgraded_issue = CircuitGraph::from_json(&read(2)).unwrap();
        assert!(upgraded_issue.has_review_topology_of(
            &CircuitGraph::issue_driven_autopilot_review("buildmesh:run")
        ));
        assert_eq!(read(3), copy);
        assert_eq!(read(4), customized);

        let snapshot = |run: i64| -> String {
            conn.query_row(
                "SELECT graph_json FROM circuit_run_snapshots WHERE run_id = ?1",
                [run],
                |row| row.get(0),
            )
            .unwrap()
        };
        assert_eq!(
            snapshot(10),
            issue,
            "an active run keeps executing the graph it started with"
        );
        assert_eq!(
            snapshot(11),
            preset,
            "a failed run keeps its graph for Review again"
        );

        // The flag makes the scan one-shot.
        conn.execute(
            "UPDATE autopilot_circuits SET graph_json = ?1 WHERE id = 2",
            [&issue],
        )
        .unwrap();
        crate::db::migrations::evolve_to(crate::db::migrations::SCHEMA_VERSION, &conn).unwrap();
        assert_eq!(read(2), issue);
    }

    /// Run 340: circuits whose verdict upgrade left a `completed` feedback route
    /// beside the `working` one were skipped by the publication-flow and merge
    /// verification upgrades, which have already recorded themselves as done.
    #[test]
    fn feedback_route_repair_unblocks_stuck_review_circuits_and_pins_run_graphs() {
        use crate::circuit::model::{CircuitGraph, CircuitNode, CircuitNodeKind};
        let conn = Connection::open_in_memory().unwrap();
        crate::db::init_schema(&conn).unwrap();
        conn.execute(
            "INSERT INTO meshes (id, name, path) VALUES (1, 'repair', 'C:/repair')",
            [],
        )
        .unwrap();

        let stuck = CircuitGraph::from_json(include_str!(
            "../../tests/fixtures/stuck-issue-review-circuit.json"
        ))
        .unwrap();
        let stuck_json = stuck.to_json().unwrap();
        // A customized circuit is repaired but its topology is otherwise kept.
        let mut customized = stuck.clone();
        customized.nodes.push(CircuitNode {
            id: "announce".into(),
            kind: CircuitNodeKind::Notify {
                message: "custom".into(),
            },
        });
        let customized_json = customized.to_json().unwrap();
        for (id, graph) in [(1, &stuck_json), (2, &customized_json)] {
            conn.execute(
                "INSERT INTO autopilot_circuits (id, mesh_id, name, graph_json, is_preset) VALUES (?1, 1, 'c', ?2, 0)",
                rusqlite::params![id, graph],
            )
            .unwrap();
        }
        conn.execute_batch(
            "INSERT INTO autopilot_circuit_runs (id, circuit_id, mesh_id, trigger_identity, state) VALUES
                (10, 1, 1, 'issue:7:a', 'running'),
                (11, 1, 1, 'issue:7:b', 'failed'),
                (12, 1, 1, 'issue:7:c', 'completed');",
        )
        .unwrap();
        conn.execute(
            "DELETE FROM app_settings WHERE key = ?1",
            [crate::db::migrations::REVIEW_FEEDBACK_ROUTE_REPAIR_FLAG],
        )
        .unwrap();

        crate::db::migrations::evolve_to(crate::db::migrations::SCHEMA_VERSION, &conn).unwrap();
        let read_circuit = |id: i64| -> CircuitGraph {
            let json: String = conn
                .query_row(
                    "SELECT graph_json FROM autopilot_circuits WHERE id = ?1",
                    [id],
                    |row| row.get(0),
                )
                .unwrap();
            CircuitGraph::from_json(&json).unwrap()
        };
        let read_snapshot = |run: i64| -> String {
            conn.query_row(
                "SELECT graph_json FROM circuit_run_snapshots WHERE run_id = ?1",
                [run],
                |row| row.get(0),
            )
            .unwrap()
        };
        let feedback_edges = |graph: &CircuitGraph| {
            graph
                .edges
                .iter()
                .filter(|edge| edge.from == "review_classifier" && edge.to == "follow_feedback")
                .count()
        };

        // The stock circuit reaches the current flow in one step.
        let repaired = read_circuit(1);
        repaired.validate().unwrap();
        assert!(
            repaired.has_review_topology_of(&CircuitGraph::issue_driven_autopilot_review(
                "buildmesh:run"
            ))
        );
        assert!(repaired.node("merge_verify").is_some());

        let custom = read_circuit(2);
        assert_eq!(feedback_edges(&custom), 1);
        assert!(custom.node("announce").is_some());
        assert!(custom.node("merge_verify").is_none());

        // Unfinished runs lose only the dead route and keep the rest of the
        // graph they started with; a completed run's record is untouched.
        for run in [10, 11] {
            let snapshot = CircuitGraph::from_json(&read_snapshot(run)).unwrap();
            assert_eq!(feedback_edges(&snapshot), 1, "run {run}");
            assert!(snapshot.node("close_reviewer").is_some(), "run {run}");
            assert!(snapshot.node("merge_verify").is_none(), "run {run}");
        }
        assert_eq!(read_snapshot(12), stuck_json);

        // The flag makes the scan one-shot.
        conn.execute(
            "UPDATE autopilot_circuits SET graph_json = ?1 WHERE id = 1",
            [&stuck_json],
        )
        .unwrap();
        crate::db::migrations::evolve_to(crate::db::migrations::SCHEMA_VERSION, &conn).unwrap();
        assert_eq!(feedback_edges(&read_circuit(1)), 2);
    }

    #[test]
    fn merge_verification_upgrade_pins_runs_and_rewrites_only_stock_server_owned_graphs() {
        use crate::circuit::model::{CircuitGraph, CircuitNode, CircuitNodeKind};
        use crate::circuit::test_support::publication_flow_issue_review;
        use crate::review_contract::{branch_sync_merge_prompt, merge_approved_pr};
        let conn = Connection::open_in_memory().unwrap();
        crate::db::init_schema(&conn).unwrap();
        conn.execute(
            "INSERT INTO meshes (id, name, path) VALUES (1, 'merge', 'C:/merge')",
            [],
        )
        .unwrap();

        // The built-in preset, saved with the previous merge hand-off text.
        let mut preset_graph = CircuitGraph::agent_review(None, None, 3);
        preset_graph.replace_stock_text(
            "merge",
            &merge_approved_pr("your pull request for this work", ""),
            &branch_sync_merge_prompt("your pull request for this work", ""),
        );
        let preset = preset_graph.to_json().unwrap();
        let issue = publication_flow_issue_review().to_json().unwrap();
        // A Review-derived copy is user-owned, and a customized issue graph
        // has extra obligations: the copy is not touched at all and the customized
        // graph keeps its topology.
        let copy = preset.clone();
        let mut customized = publication_flow_issue_review();
        customized.nodes.push(CircuitNode {
            id: "announce".into(),
            kind: CircuitNodeKind::Notify {
                message: "custom".into(),
            },
        });
        let customized = customized.to_json().unwrap();
        for (id, graph, is_preset) in [
            (1, &preset, 1),
            (2, &issue, 0),
            (3, &copy, 0),
            (4, &customized, 0),
        ] {
            conn.execute(
                "INSERT INTO autopilot_circuits (id, mesh_id, name, graph_json, is_preset) VALUES (?1, 1, 'c', ?2, ?3)",
                rusqlite::params![id, graph, is_preset],
            )
            .unwrap();
        }
        conn.execute_batch(
            "INSERT INTO autopilot_circuit_runs (id, circuit_id, mesh_id, trigger_identity, state) VALUES
                (10, 2, 1, 'issue:7:run', 'running');",
        )
        .unwrap();
        conn.execute(
            "DELETE FROM app_settings WHERE key = ?1",
            [crate::db::migrations::MERGE_VERIFICATION_UPGRADE_FLAG],
        )
        .unwrap();

        crate::db::migrations::evolve_to(crate::db::migrations::SCHEMA_VERSION, &conn).unwrap();
        let read = |id: i64| -> String {
            conn.query_row(
                "SELECT graph_json FROM autopilot_circuits WHERE id = ?1",
                [id],
                |row| row.get(0),
            )
            .unwrap()
        };

        // The preset keeps its topology and gets the rebase hand-off.
        let upgraded_preset = CircuitGraph::from_json(&read(1)).unwrap();
        assert!(upgraded_preset.has_review_topology_of(&CircuitGraph::agent_review(None, None, 3)));
        assert!(matches!(
            upgraded_preset.node("merge").map(|n| &n.kind),
            Some(CircuitNodeKind::InjectPty { prompt, .. }) if prompt.contains("git rebase origin/<base-branch>")
        ));
        // The stock issue circuit now verifies the merge before closing the implementer.
        let upgraded_issue = CircuitGraph::from_json(&read(2)).unwrap();
        assert!(upgraded_issue.has_review_topology_of(
            &CircuitGraph::issue_driven_autopilot_review("buildmesh:run")
        ));
        assert!(upgraded_issue.node("merge_verify").is_some());
        // A user-owned copy whose merge prompt still matches the legacy stock
        // text gains the rebase hand-off too (its prompt is a literal
        // match, so the upgrade is safe), but its topology is preserved.
        let upgraded_copy = CircuitGraph::from_json(&read(3)).unwrap();
        assert_ne!(
            read(3),
            copy,
            "a non-preset copy with stock merge text is rewritten"
        );
        assert!(upgraded_copy.has_review_topology_of(&CircuitGraph::agent_review(None, None, 3)));
        assert!(matches!(
            upgraded_copy.node("merge").map(|n| &n.kind),
            Some(CircuitNodeKind::InjectPty { prompt, .. }) if prompt.contains("git rebase origin/<base-branch>")
        ));
        // A customized topology is not rewritten; only its still-stock merge
        // prompt gains the rebase step.
        let upgraded_custom = CircuitGraph::from_json(&read(4)).unwrap();
        assert!(upgraded_custom.node("merge_verify").is_none());
        assert!(upgraded_custom.node("announce").is_some());
        assert!(matches!(
            upgraded_custom.node("merge").map(|n| &n.kind),
            Some(CircuitNodeKind::InjectPty { prompt, .. }) if prompt.contains("git rebase origin/<base-branch>")
        ));

        let snapshot: String = conn
            .query_row(
                "SELECT graph_json FROM circuit_run_snapshots WHERE run_id = 10",
                [],
                |row| row.get(0),
            )
            .unwrap();
        assert_eq!(
            snapshot, issue,
            "an active run keeps executing the graph it started with"
        );

        // The flag makes the scan one-shot.
        conn.execute(
            "UPDATE autopilot_circuits SET graph_json = ?1 WHERE id = 2",
            [&issue],
        )
        .unwrap();
        crate::db::migrations::evolve_to(crate::db::migrations::SCHEMA_VERSION, &conn).unwrap();
        assert_eq!(read(2), issue);
    }

    #[test]
    fn review_contract_upgrade_skips_active_rows_retries_and_preserves_custom_prompts() {
        let conn = Connection::open_in_memory().unwrap();
        crate::db::init_schema(&conn).unwrap();
        conn.execute(
            "INSERT INTO meshes (id, name, path) VALUES (1, 'review-migration', 'C:/review-migration'), (2, 'custom-migration', 'C:/custom-migration')",
            [],
        ).unwrap();

        let mut legacy = crate::circuit::model::CircuitGraph::agent_review_with_provider(
            Some("codex"),
            None,
            None,
            3,
        );
        let reviewer_prompt = crate::review_contract::LEGACY_LOCAL_REVIEW_PROMPT;
        let feedback_prompt = crate::review_contract::LEGACY_FEEDBACK_PROMPT;
        for node in &mut legacy.nodes {
            match &mut node.kind {
                crate::circuit::model::CircuitNodeKind::SpawnAgentNode { prompt, .. }
                    if node.id == "reviewer" =>
                {
                    *prompt = reviewer_prompt.to_string()
                }
                crate::circuit::model::CircuitNodeKind::InjectPty { prompt, .. }
                    if node.id == "feedback" =>
                {
                    *prompt = feedback_prompt.to_string()
                }
                _ => {}
            }
        }
        let legacy_json = legacy.to_json().unwrap();
        let mut custom = legacy.clone();
        for node in &mut custom.nodes {
            if let crate::circuit::model::CircuitNodeKind::SpawnAgentNode { prompt, .. } =
                &mut node.kind
            {
                if node.id == "reviewer" {
                    *prompt = "custom reviewer prompt".to_string();
                }
            }
            if let crate::circuit::model::CircuitNodeKind::InjectPty { prompt, .. } = &mut node.kind
            {
                if node.id == "feedback" {
                    *prompt = "custom feedback".to_string();
                }
            }
        }
        let custom_json = custom.to_json().unwrap();
        conn.execute("INSERT INTO autopilot_circuits (id, mesh_id, name, graph_json, is_preset) VALUES (1, 1, 'legacy', ?1, 1)", [legacy_json.clone()]).unwrap();
        conn.execute("INSERT INTO autopilot_circuits (id, mesh_id, name, graph_json, is_preset) VALUES (2, 2, 'custom', ?1, 1)", [custom_json.clone()]).unwrap();
        conn.execute("INSERT INTO autopilot_circuit_runs (id, circuit_id, mesh_id, state) VALUES (10, 1, 1, 'running')", []).unwrap();
        conn.execute(
            "INSERT OR REPLACE INTO app_settings (key, value) VALUES ('schema_version', ?1)",
            [crate::db::migrations::SCHEMA_VERSION.to_string()],
        )
        .unwrap();

        crate::db::migrations::evolve_to(crate::db::migrations::SCHEMA_VERSION, &conn).unwrap();
        let unchanged_active: String = conn
            .query_row(
                "SELECT graph_json FROM autopilot_circuits WHERE id = 1",
                [],
                |row| row.get(0),
            )
            .unwrap();
        assert_eq!(unchanged_active, legacy_json);
        let unchanged_custom: String = conn
            .query_row(
                "SELECT graph_json FROM autopilot_circuits WHERE id = 2",
                [],
                |row| row.get(0),
            )
            .unwrap();
        assert_eq!(unchanged_custom, custom_json);
        assert_eq!(
            conn.query_row(
                "SELECT value FROM app_settings WHERE key = ?1",
                [crate::db::migrations::REVIEW_CONTRACT_PROMPT_UPGRADE_FLAG],
                |row| row.get::<_, String>(0),
            )
            .unwrap(),
            "deferred",
            "an active legacy circuit must defer completion so it can be retried"
        );

        conn.execute(
            "UPDATE autopilot_circuit_runs SET state = 'completed' WHERE id = 10",
            [],
        )
        .unwrap();
        crate::db::migrations::evolve_to(crate::db::migrations::SCHEMA_VERSION, &conn).unwrap();
        let upgraded: String = conn
            .query_row(
                "SELECT graph_json FROM autopilot_circuits WHERE id = 1",
                [],
                |row| row.get(0),
            )
            .unwrap();
        let graph = crate::circuit::model::CircuitGraph::from_json(&upgraded).unwrap();
        assert_eq!(
            graph
                .node("reviewer")
                .and_then(|n| match &n.kind {
                    crate::circuit::model::CircuitNodeKind::SpawnAgentNode { prompt, .. } =>
                        Some(prompt),
                    _ => None,
                })
                .unwrap(),
            &crate::circuit::model::CircuitGraph::local_review_prompt()
        );
        assert_eq!(
            conn.query_row(
                "SELECT value FROM app_settings WHERE key = ?1",
                [crate::db::migrations::REVIEW_CONTRACT_PROMPT_UPGRADE_FLAG],
                |row| row.get::<_, String>(0),
            )
            .unwrap(),
            "complete"
        );

        // Completion is durable for the ordinary startup path, but a cheap SQL probe still
        // notices a legacy-looking graph imported after the original upgrade.
        conn.execute(
            "UPDATE autopilot_circuits SET graph_json = ?1 WHERE id = 2",
            [&legacy_json],
        )
        .unwrap();
        let second = upgraded.clone();
        crate::db::migrations::evolve_to(crate::db::migrations::SCHEMA_VERSION, &conn).unwrap();
        let third: String = conn
            .query_row(
                "SELECT graph_json FROM autopilot_circuits WHERE id = 1",
                [],
                |row| row.get(0),
            )
            .unwrap();
        assert_eq!(second, third);
        let late_legacy: String = conn
            .query_row(
                "SELECT graph_json FROM autopilot_circuits WHERE id = 2",
                [],
                |row| row.get(0),
            )
            .unwrap();
        let late_graph = crate::circuit::model::CircuitGraph::from_json(&late_legacy).unwrap();
        assert_eq!(
            late_graph
                .node("reviewer")
                .and_then(|n| match &n.kind {
                    crate::circuit::model::CircuitNodeKind::SpawnAgentNode { prompt, .. } =>
                        Some(prompt),
                    _ => None,
                })
                .unwrap(),
            &crate::circuit::model::CircuitGraph::local_review_prompt()
        );
    }

    #[test]
    fn review_contract_upgrade_rearms_for_merge_only_legacy_graphs() {
        let conn = Connection::open_in_memory().unwrap();
        crate::db::init_schema(&conn).unwrap();
        conn.execute(
            "INSERT INTO meshes (id, name, path) VALUES (1, 'merge-migration', 'C:/merge-migration')",
            [],
        ).unwrap();

        // Issue-review preset whose only legacy marker is the merge text: the
        // reviewer keeps current stock (which matches no predicate clause)
        // and the feedback is customized (likewise), so only the merge
        // clause can match this row.
        let mut issue =
            crate::circuit::model::CircuitGraph::issue_driven_autopilot_review("buildmesh:run");
        for node in &mut issue.nodes {
            if node.id == "follow_feedback" {
                if let crate::circuit::model::CircuitNodeKind::InjectPty { prompt, .. } =
                    &mut node.kind
                {
                    *prompt = "custom team feedback process".to_string();
                }
            }
            if node.id == "merge" {
                if let crate::circuit::model::CircuitNodeKind::InjectPty { prompt, .. } =
                    &mut node.kind
                {
                    *prompt = crate::review_contract::branch_sync_merge_prompt(
                        "PR #{{pr.number}} ({{pr.url}})",
                        " {{pr.number}}",
                    );
                }
            }
        }
        // Independent review-blueprint copy: non-preset, no blueprint marker,
        // with customized reviewer/feedback and only the local merge text as
        // its legacy marker.
        let mut copy =
            crate::circuit::model::CircuitGraph::agent_review_with_provider(None, None, None, 3);
        assert!(!copy.is_issue_driven_autopilot_review());
        for node in &mut copy.nodes {
            if node.id == "reviewer" {
                if let crate::circuit::model::CircuitNodeKind::SpawnAgentNode { prompt, .. } =
                    &mut node.kind
                {
                    *prompt = "custom reviewer instructions".to_string();
                }
            }
            if node.id == "feedback" {
                if let crate::circuit::model::CircuitNodeKind::InjectPty { prompt, .. } =
                    &mut node.kind
                {
                    *prompt = "custom feedback instructions".to_string();
                }
            }
            if node.id == "merge" {
                if let crate::circuit::model::CircuitNodeKind::InjectPty { prompt, .. } =
                    &mut node.kind
                {
                    *prompt = crate::review_contract::branch_sync_merge_prompt(
                        "your pull request for this work",
                        "",
                    );
                }
            }
        }
        conn.execute(
            "INSERT INTO autopilot_circuits (id, mesh_id, name, graph_json, is_preset) VALUES (1, 1, 'issue-preset', ?1, 1), (2, 1, 'review-copy', ?2, 0)",
            [issue.to_json().unwrap(), copy.to_json().unwrap()],
        ).unwrap();
        conn.execute(
            "INSERT OR REPLACE INTO app_settings (key, value) VALUES ('schema_version', ?1), (?2, 'complete')",
            rusqlite::params![
                crate::db::migrations::SCHEMA_VERSION.to_string(),
                crate::db::migrations::REVIEW_CONTRACT_PROMPT_UPGRADE_FLAG
            ],
        )
        .unwrap();

        crate::db::migrations::evolve_to(crate::db::migrations::SCHEMA_VERSION, &conn).unwrap();

        let upgraded_issue: String = conn
            .query_row(
                "SELECT graph_json FROM autopilot_circuits WHERE id = 1",
                [],
                |row| row.get(0),
            )
            .unwrap();
        let issue_graph = crate::circuit::model::CircuitGraph::from_json(&upgraded_issue).unwrap();
        assert!(
            matches!(
                issue_graph.node("merge").map(|node| &node.kind),
                Some(crate::circuit::model::CircuitNodeKind::InjectPty { prompt, .. })
                    if prompt == &crate::circuit::model::CircuitGraph::pr_merge_prompt()
            ),
            "preset issue-review merge text must upgrade even though the flag was complete"
        );
        let upgraded_copy: String = conn
            .query_row(
                "SELECT graph_json FROM autopilot_circuits WHERE id = 2",
                [],
                |row| row.get(0),
            )
            .unwrap();
        let copy_graph = crate::circuit::model::CircuitGraph::from_json(&upgraded_copy).unwrap();
        assert!(
            matches!(
                copy_graph.node("merge").map(|node| &node.kind),
                Some(crate::circuit::model::CircuitNodeKind::InjectPty { prompt, .. })
                    if prompt.contains("git rebase origin/<base-branch>")
                        && prompt.contains("authorised to rebase the branch")
                        && !prompt.contains("Do not make further changes")
            ),
            "non-preset review copy merge text must upgrade via the local-review path"
        );
        assert_eq!(
            conn.query_row(
                "SELECT value FROM app_settings WHERE key = ?1",
                [crate::db::migrations::REVIEW_CONTRACT_PROMPT_UPGRADE_FLAG],
                |row| row.get::<_, String>(0),
            )
            .unwrap(),
            "complete"
        );

        // No legacy markers remain, so a later startup must not rescan.
        crate::db::migrations::evolve_to(crate::db::migrations::SCHEMA_VERSION, &conn).unwrap();
        let stable_issue: String = conn
            .query_row(
                "SELECT graph_json FROM autopilot_circuits WHERE id = 1",
                [],
                |row| row.get(0),
            )
            .unwrap();
        let stable_copy: String = conn
            .query_row(
                "SELECT graph_json FROM autopilot_circuits WHERE id = 2",
                [],
                |row| row.get(0),
            )
            .unwrap();
        assert_eq!(stable_issue, upgraded_issue);
        assert_eq!(stable_copy, upgraded_copy);
    }

    #[test]
    fn review_contract_upgrade_defers_unreadable_legacy_graphs() {
        let conn = Connection::open_in_memory().unwrap();
        crate::db::init_schema(&conn).unwrap();
        conn.execute(
            "INSERT INTO meshes (id, name, path) VALUES (1, 'malformed-review', 'C:/malformed-review')",
            [],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO autopilot_circuits (id, mesh_id, name, graph_json, is_preset) VALUES (1, 1, 'malformed', ?1, 1)",
            [r#"{"legacy":"Review the work of agent {{source.agent_id}}"#],
        )
        .unwrap();
        conn.execute(
            "INSERT OR REPLACE INTO app_settings (key, value) VALUES ('schema_version', ?1)",
            [crate::db::migrations::SCHEMA_VERSION.to_string()],
        )
        .unwrap();

        crate::db::migrations::evolve_to(crate::db::migrations::SCHEMA_VERSION, &conn).unwrap();
        assert_eq!(
            conn.query_row(
                "SELECT value FROM app_settings WHERE key = ?1",
                [crate::db::migrations::REVIEW_CONTRACT_PROMPT_UPGRADE_FLAG],
                |row| row.get::<_, String>(0),
            )
            .unwrap(),
            "deferred",
            "an unreadable legacy graph must remain retryable"
        );
    }

    #[test]
    fn review_open_pr_policy_migration_is_persistent_and_idempotent() {
        let conn = Connection::open_in_memory().unwrap();
        crate::db::ensure_baseline_tables(&conn).unwrap();
        conn.execute(
            "INSERT INTO meshes (id, name, path) VALUES (1, 'migration-test', 'C:/migration-test')",
            [],
        )
        .unwrap();

        let stale =
            crate::circuit::model::CircuitGraph::issue_driven_autopilot_review("buildmesh:run");
        let mut raw: serde_json::Value = serde_json::from_str(&stale.to_json().unwrap()).unwrap();
        raw["nodes"]
            .as_array_mut()
            .unwrap()
            .iter_mut()
            .find(|node| node["id"] == "open_pr")
            .unwrap()["type"]
            .as_object_mut()
            .unwrap()
            .remove("open_pr_policy");
        let stale_json = serde_json::to_string(&raw).unwrap();

        // An explicitly authored policy must survive the migration unchanged.
        let mut explicit_graph =
            crate::circuit::model::CircuitGraph::issue_driven_autopilot_review("buildmesh:other");
        if let Some(node) = explicit_graph
            .nodes
            .iter_mut()
            .find(|node| node.id == "open_pr")
        {
            if let crate::circuit::model::CircuitNodeKind::GithubAction { open_pr_policy, .. } =
                &mut node.kind
            {
                *open_pr_policy = Some(crate::circuit::model::OpenPrPolicy::CreateIfMissing);
            }
        }
        let explicit = explicit_graph.to_json().unwrap();
        conn.execute(
            "INSERT INTO autopilot_circuits
             (id, mesh_id, name, graph_json, is_preset)
             VALUES (?1, 1, ?2, ?3, 0)",
            rusqlite::params![1, "stale", stale_json],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO autopilot_circuits
             (id, mesh_id, name, graph_json, is_preset)
             VALUES (?1, 1, ?2, ?3, 0)",
            rusqlite::params![2, "explicit", explicit],
        )
        .unwrap();
        conn.execute(
            "INSERT OR REPLACE INTO app_settings (key, value) VALUES
             ('schema_version', ?1),
             ('issue_review_first_turn_upgrade_v1', '1')",
            rusqlite::params![crate::db::migrations::SCHEMA_VERSION.to_string()],
        )
        .unwrap();

        crate::db::migrations::evolve_to(crate::db::migrations::SCHEMA_VERSION, &conn).unwrap();

        let graph_json = |id: i64| {
            conn.query_row(
                "SELECT graph_json FROM autopilot_circuits WHERE id = ?1",
                [id],
                |row| row.get::<_, String>(0),
            )
            .unwrap()
        };
        let migrated = crate::circuit::model::CircuitGraph::from_json(&graph_json(1)).unwrap();
        assert!(matches!(
            migrated.node("open_pr").map(|node| &node.kind),
            Some(crate::circuit::model::CircuitNodeKind::GithubAction {
                open_pr_policy: Some(crate::circuit::model::OpenPrPolicy::RequireExisting),
                ..
            })
        ));
        let explicit_graph =
            crate::circuit::model::CircuitGraph::from_json(&graph_json(2)).unwrap();
        assert!(matches!(
            explicit_graph.node("open_pr").map(|node| &node.kind),
            Some(crate::circuit::model::CircuitNodeKind::GithubAction {
                open_pr_policy: Some(crate::circuit::model::OpenPrPolicy::CreateIfMissing),
                ..
            })
        ));

        let first_json = graph_json(1);
        assert_eq!(
            conn.query_row(
                "SELECT value FROM app_settings WHERE key = ?1",
                [crate::db::migrations::ISSUE_REVIEW_FIRST_TURN_UPGRADE_FLAG],
                |row| row.get::<_, String>(0),
            )
            .unwrap(),
            "1"
        );
        crate::db::migrations::evolve_to(crate::db::migrations::SCHEMA_VERSION, &conn).unwrap();
        assert_eq!(
            graph_json(1),
            first_json,
            "second initializer pass is idempotent"
        );
    }

    fn canonical_index_names(conn: &Connection) -> Vec<String> {
        let mut statement = conn
            .prepare(
                "SELECT name FROM sqlite_master \
                 WHERE type = 'index' AND name GLOB 'idx_*' ORDER BY name",
            )
            .unwrap();
        statement
            .query_map([], |row| row.get(0))
            .unwrap()
            .collect::<SqlResult<Vec<String>>>()
            .unwrap()
    }

    fn index_present(conn: &Connection, name: &str) -> bool {
        conn.query_row(
            "SELECT COUNT(*) > 0 FROM sqlite_master WHERE type = 'index' AND name = ?1",
            [name],
            |row| row.get(0),
        )
        .unwrap()
    }

    /// Creates a v2 schema (before layout column) for migration testing.
    /// This simulates an existing DB that needs migration to v3/v4+.
    fn create_v2_schema(conn: &Connection) -> SqlResult<()> {
        conn.execute_batch(
            "
            CREATE TABLE IF NOT EXISTS app_settings (
                key TEXT PRIMARY KEY,
                value TEXT NOT NULL
            );
            INSERT INTO app_settings (key, value) VALUES ('schema_version', '2');

            CREATE TABLE IF NOT EXISTS meshes (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                name TEXT NOT NULL,
                path TEXT NOT NULL UNIQUE,
                created_at TEXT NOT NULL DEFAULT (datetime('now'))
            );

            CREATE TABLE IF NOT EXISTS agent_nodes (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                mesh_id INTEGER NOT NULL REFERENCES meshes(id),
                name TEXT NOT NULL,
                path TEXT NOT NULL,
                branch TEXT NOT NULL DEFAULT 'main',
                env TEXT NOT NULL DEFAULT 'windows',
                provider TEXT NOT NULL DEFAULT 'anthropic',
                status TEXT NOT NULL DEFAULT 'idle',
                cli_session_id TEXT,
                created_at TEXT NOT NULL DEFAULT (datetime('now'))
            );

            CREATE INDEX IF NOT EXISTS idx_agent_nodes_mesh ON agent_nodes(mesh_id);
            ",
        )?;
        Ok(())
    }

    /// Current schema version — must be updated when schema changes
    const SCHEMA_VERSION: i32 = 6;

    /// Incremental migration: adds layout column to projects if missing.
    /// Returns the number of columns added (0 if already migrated).
    fn migrate_projects_layout(conn: &Connection) -> SqlResult<usize> {
        // Check if layout column exists
        let has_layout: bool = conn
            .query_row(
                "SELECT COUNT(*) > 0 FROM pragma_table_info('meshes') WHERE name = 'layout'",
                [],
                |row| row.get(0),
            )
            .unwrap_or(false);

        if has_layout {
            return Ok(0);
        }

        // Add layout column with default
        conn.execute(
            "ALTER TABLE meshes ADD COLUMN layout TEXT NOT NULL DEFAULT 'grid'",
            [],
        )?;
        Ok(1)
    }

    /// Migrate app_settings version marker
    fn set_schema_version(conn: &Connection, version: i32) -> SqlResult<()> {
        conn.execute(
            "INSERT OR REPLACE INTO app_settings (key, value) VALUES ('schema_version', ?1)",
            [version.to_string()],
        )?;
        Ok(())
    }

    #[test]
    fn test_migration_adds_layout_column_incrementally() {
        let temp_dir = std::env::temp_dir();
        let db_path = temp_dir.join(format!(
            "buildmesh_migration_test_{}.db",
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_millis()
        ));

        let conn = Connection::open(&db_path).unwrap();

        // Arrange: create v2 schema (no layout column)
        create_v2_schema(&conn).unwrap();

        // Verify v2: layout column does NOT exist
        let has_layout_before: bool = conn
            .query_row(
                "SELECT COUNT(*) > 0 FROM pragma_table_info('meshes') WHERE name = 'layout'",
                [],
                |row| row.get(0),
            )
            .unwrap();
        assert!(
            !has_layout_before,
            "layout column should NOT exist in v2 schema"
        );

        // Insert a test project before migration
        conn.execute(
            "INSERT INTO meshes (name, path) VALUES ('test-project', '/tmp/test')",
            [],
        )
        .unwrap();

        // Act: run incremental migration
        migrate_projects_layout(&conn).unwrap();
        set_schema_version(&conn, SCHEMA_VERSION).unwrap();

        // Assert: layout column now exists
        let has_layout_after: bool = conn
            .query_row(
                "SELECT COUNT(*) > 0 FROM pragma_table_info('meshes') WHERE name = 'layout'",
                [],
                |row| row.get(0),
            )
            .unwrap();
        assert!(has_layout_after, "layout column MUST exist after migration");

        // Assert: existing project got default 'grid' value
        let layout_value: String = conn
            .query_row(
                "SELECT layout FROM meshes WHERE name = 'test-project'",
                [],
                |row| row.get(0),
            )
            .unwrap();
        assert_eq!(
            layout_value, "grid",
            "existing project should get default 'grid' layout"
        );

        // Assert: new projects can override the default
        conn.execute(
            "INSERT INTO meshes (name, path, layout) VALUES ('another', '/tmp/another', 'single')",
            [],
        )
        .unwrap();
        let single_layout: String = conn
            .query_row(
                "SELECT layout FROM meshes WHERE name = 'another'",
                [],
                |row| row.get(0),
            )
            .unwrap();
        assert_eq!(
            single_layout, "single",
            "explicit layout value should be respected"
        );

        // Cleanup
        drop(conn);
        std::fs::remove_file(&db_path).ok();
    }

    /// v12→v13: `ensure_agent_node_position` must add the `position` column and
    /// backfill each node's position as its 0-based rank by `created_at` WITHIN
    /// its own mesh — so existing nodes keep the order they already render in
    /// (lists used to sort purely by `created_at ASC`). Ranks restart per mesh.
    #[test]
    fn ensure_agent_node_position_backfills_per_mesh_rank() {
        let conn = Connection::open_in_memory().unwrap();
        // v12-shape agent_nodes: everything except the new `position` column.
        conn.execute_batch(
            "
            CREATE TABLE agent_nodes (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                mesh_id INTEGER NOT NULL,
                name TEXT NOT NULL,
                path TEXT NOT NULL,
                created_at TEXT NOT NULL
            );
            -- Interleave meshes and insert out of created_at order so the test
            -- proves we rank by created_at, not by insert/id order.
            INSERT INTO agent_nodes (mesh_id, name, path, created_at) VALUES
                (1, 'm1-b', '/b', '2020-01-02T00:00:00Z'),
                (2, 'm2-a', '/d', '2020-01-01T00:00:00Z'),
                (1, 'm1-a', '/a', '2020-01-01T00:00:00Z'),
                (1, 'm1-c', '/c', '2020-01-03T00:00:00Z'),
                (2, 'm2-b', '/e', '2020-01-02T00:00:00Z');
            ",
        )
        .unwrap();

        // Precondition: no position column yet.
        let has_before: bool = conn
            .query_row(
                "SELECT COUNT(*) > 0 FROM pragma_table_info('agent_nodes') WHERE name = 'position'",
                [],
                |row| row.get(0),
            )
            .unwrap();
        assert!(
            !has_before,
            "PRECONDITION: position column must not exist in v12 schema"
        );

        // Act
        crate::db::migrations::evolve_to(crate::db::migrations::SCHEMA_VERSION, &conn).unwrap();

        // Assert: column exists and ranks are per-mesh, ordered by created_at.
        let pos = |name: &str| -> i64 {
            conn.query_row(
                "SELECT position FROM agent_nodes WHERE name = ?1",
                [name],
                |row| row.get(0),
            )
            .unwrap()
        };
        assert_eq!(pos("m1-a"), 0, "mesh 1, earliest");
        assert_eq!(pos("m1-b"), 1, "mesh 1, middle");
        assert_eq!(pos("m1-c"), 2, "mesh 1, latest");
        assert_eq!(pos("m2-a"), 0, "mesh 2 ranks restart at 0");
        assert_eq!(pos("m2-b"), 1, "mesh 2, second");

        // Idempotent: a second call (column present) must not renumber anything.
        crate::db::migrations::evolve_to(crate::db::migrations::SCHEMA_VERSION, &conn).unwrap();
        assert_eq!(pos("m1-c"), 2, "second call must be a no-op");
    }

    /// v15→v16: `ensure_agent_node_source_pr_pinned_sha` must add the new
    /// `source_pr_pinned_sha` column to a v15-shape `agent_nodes` table
    /// (one with `source_pr` but no SHA), and a second call must be a no-op
    /// (idempotent). This is the safety-net path that fixes DBs that skipped
    /// the version-gated migration (see `ensure_agent_node_source_issue`
    /// for the same pattern in v9).
    #[test]
    fn ensure_agent_node_source_pr_pinned_sha_adds_column_idempotently() {
        let conn = Connection::open_in_memory().unwrap();
        // v15-shape agent_nodes: has `source_pr` (issue #420) but NOT
        // `source_pr_pinned_sha` (issue #444).
        conn.execute_batch(
            "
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
                use_worktree INTEGER NOT NULL DEFAULT 1,
                position INTEGER NOT NULL DEFAULT 0,
                created_at TEXT NOT NULL,
                source_issue INTEGER,
                source_pr INTEGER
            );
            -- Pre-existing v15 row that the safety net must not break.
            -- Its `source_pr` is set; the new SHA column must default to NULL
            -- and the row must remain queryable.
            INSERT INTO agent_nodes (mesh_id, name, path, source_pr, created_at)
                VALUES (1, 'preexisting', '/p', 420, '2020-01-01T00:00:00Z');
            ",
        )
        .unwrap();

        // Precondition: column does not exist yet.
        let has_before: bool = conn.query_row(
            "SELECT COUNT(*) > 0 FROM pragma_table_info('agent_nodes') WHERE name = 'source_pr_pinned_sha'",
            [], |row| row.get(0),
        ).unwrap();
        assert!(
            !has_before,
            "PRECONDITION: source_pr_pinned_sha must not exist in v15 schema"
        );

        // Act — first call adds the column.
        crate::db::migrations::evolve_to(crate::db::migrations::SCHEMA_VERSION, &conn).unwrap();

        // Assert: column now exists and is nullable (no NOT NULL constraint).
        let has_after: bool = conn.query_row(
            "SELECT COUNT(*) > 0 FROM pragma_table_info('agent_nodes') WHERE name = 'source_pr_pinned_sha'",
            [], |row| row.get(0),
        ).unwrap();
        assert!(
            has_after,
            "source_pr_pinned_sha column must exist after safety-net call"
        );

        let notnull: i64 = conn.query_row(
            "SELECT \"notnull\" FROM pragma_table_info('agent_nodes') WHERE name = 'source_pr_pinned_sha'",
            [], |row| row.get(0),
        ).unwrap();
        assert_eq!(
            notnull, 0,
            "source_pr_pinned_sha must be NULLable — backfill of pre-existing rows is impossible"
        );

        // Pre-existing v15 row survives: source_pr is intact, SHA defaults to NULL.
        let (source_pr, source_pr_pinned_sha): (Option<i64>, Option<String>) = conn.query_row(
            "SELECT source_pr, source_pr_pinned_sha FROM agent_nodes WHERE name = 'preexisting'",
            [], |row| Ok((row.get(0)?, row.get(1)?)),
        ).unwrap();
        assert_eq!(source_pr, Some(420), "pre-existing source_pr must survive");
        assert_eq!(
            source_pr_pinned_sha, None,
            "new column must default to NULL for v15 rows"
        );

        // A new row can store a SHA. Issue #444 — the SHA is the exact-pinning
        // handle that the spawn path verifies against `origin/<head_ref>`.
        conn.execute(
            "INSERT INTO agent_nodes (mesh_id, name, path, source_pr, source_pr_pinned_sha, created_at)
             VALUES (1, 'pinned', '/p2', 421, '0123456789abcdef0123456789abcdef01234567', '2020-01-02T00:00:00Z')",
            [],
        ).unwrap();
        let sha: Option<String> = conn
            .query_row(
                "SELECT source_pr_pinned_sha FROM agent_nodes WHERE name = 'pinned'",
                [],
                |row| row.get(0),
            )
            .unwrap();
        assert_eq!(
            sha.as_deref(),
            Some("0123456789abcdef0123456789abcdef01234567")
        );

        // Idempotent: a second call must not error (the column already exists).
        crate::db::migrations::evolve_to(crate::db::migrations::SCHEMA_VERSION, &conn).unwrap();

        // The pinned row is still queryable after the second call.
        let sha_after: Option<String> = conn
            .query_row(
                "SELECT source_pr_pinned_sha FROM agent_nodes WHERE name = 'pinned'",
                [],
                |row| row.get(0),
            )
            .unwrap();
        assert_eq!(
            sha_after.as_deref(),
            Some("0123456789abcdef0123456789abcdef01234567"),
            "second safety-net call must not corrupt existing data"
        );
    }

    #[test]
    fn test_migration_is_idempotent_when_column_exists() {
        let temp_dir = std::env::temp_dir();
        let db_path = temp_dir.join(format!(
            "buildmesh_migration_idempotent_{}.db",
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_millis()
        ));

        let conn = Connection::open(&db_path).unwrap();

        // Arrange: create schema directly with layout column (already migrated)
        conn.execute_batch(
            "
            CREATE TABLE IF NOT EXISTS meshes (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                name TEXT NOT NULL,
                path TEXT NOT NULL UNIQUE,
                layout TEXT NOT NULL DEFAULT 'grid',
                created_at TEXT NOT NULL DEFAULT (datetime('now'))
            );
            ",
        )
        .unwrap();

        // Act: run migration twice
        let first = migrate_projects_layout(&conn).unwrap();
        let second = migrate_projects_layout(&conn).unwrap();

        // Assert: both calls report 0 columns added
        assert_eq!(first, 0, "should report 0 on already-migrated schema");
        assert_eq!(second, 0, "second call should also report 0 (idempotent)");

        drop(conn);
        std::fs::remove_file(&db_path).ok();
    }

    /// Issue #456 (post-#249 reformulation): the runner's always-pass
    /// column walk must (a) add a missing column with the requested
    /// type/default, (b) be a no-op on a second call (column already
    /// present), and (c) be a no-op when the table itself is missing
    /// (mirrors the table-exists guard the shared `ensure_column` helper
    /// used to provide). The helper is now private to `db::migrations`;
    /// this test pins the runner-level invariant by exercising a fresh
    /// connection against a non-registry table (so the always-pass walk
    /// can't accidentally mutate it) and a registry table (so the walk
    /// adds the column).
    #[test]
    fn evolve_to_column_walk_is_idempotent_and_table_aware() {
        // --- Case 1: a fresh in-memory connection with a non-registry
        // table. The runner's always-pass walk must NOT touch the table
        // (no entry for it in the registry) and must NOT error on a
        // missing-table situation when its own walks hit a registry entry
        // whose table isn't present.
        let conn = Connection::open_in_memory().unwrap();
        conn.execute_batch(
            "CREATE TABLE widgets (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL);",
        )
        .unwrap();

        // Pre-state: only the inline CREATE columns are present.
        let before: Vec<String> = conn
            .prepare("SELECT name FROM pragma_table_info('widgets') ORDER BY name")
            .unwrap()
            .query_map([], |row| row.get::<_, String>(0))
            .unwrap()
            .map(|r| r.unwrap())
            .collect();
        assert_eq!(
            before,
            vec!["id".to_string(), "name".to_string()],
            "PRECONDITION: widgets has only its inline columns before evolve_to"
        );

        // Act: call evolve_to. The always-pass walk runs every entry in
        // the column registry; none of them target `widgets`, so the
        // table is untouched. The walk also hits registry entries for
        // tables that don't exist (e.g. `autopilot_runs`) — the
        // `table_present` guard makes those a no-op rather than an error.
        crate::db::migrations::evolve_to(crate::db::migrations::SCHEMA_VERSION, &conn).unwrap();

        // Assert: `widgets` is still untouched (the runner must not
        // mutate tables that aren't in the registry).
        let after_first: Vec<String> = conn
            .prepare("SELECT name FROM pragma_table_info('widgets') ORDER BY name")
            .unwrap()
            .query_map([], |row| row.get::<_, String>(0))
            .unwrap()
            .map(|r| r.unwrap())
            .collect();
        assert_eq!(
            after_first,
            vec!["id".to_string(), "name".to_string()],
            "evolve_to must not mutate tables outside its column registry"
        );

        // --- Case 2: idempotent — a second call must not error and must
        // not change anything. (Every column ALTER is gated on
        // `pragma_table_info`; every backfill on its app_settings flag;
        // every AlwaysStep is naturally idempotent.)
        crate::db::migrations::evolve_to(crate::db::migrations::SCHEMA_VERSION, &conn).unwrap();
        let after_second: Vec<String> = conn
            .prepare("SELECT name FROM pragma_table_info('widgets') ORDER BY name")
            .unwrap()
            .query_map([], |row| row.get::<_, String>(0))
            .unwrap()
            .map(|r| r.unwrap())
            .collect();
        assert_eq!(
            after_second, after_first,
            "second evolve_to call must be a no-op"
        );

        // Pre-existing semantics on the un-touched table: a fresh INSERT
        // reads back the inserted value (the runner's no-mutation
        // guarantee is end-to-end, not just for the column-projection).
        conn.execute("INSERT INTO widgets (name) VALUES ('alpha')", [])
            .unwrap();
        let name: String = conn
            .query_row("SELECT name FROM widgets WHERE name = 'alpha'", [], |row| {
                row.get(0)
            })
            .unwrap();
        assert_eq!(name, "alpha");

        // --- Case 3: a registry target. Stamp `mesh_id` on `widgets`
        // (a registry column for `meshes`) so we can prove the walk
        // adds it when the table exists — closes the loop with the
        // shared `ensure_column` "added on present table" property the
        // pre-#249 helper covered.
        // `evolve_to` now materialises baseline tables first (#1565), so the
        // earlier call already created a full `meshes`. Drop it and
        // recreate the skinny shape the walk is supposed to thicken.
        conn.execute("DROP TABLE IF EXISTS meshes", []).unwrap();
        conn.execute(
            "CREATE TABLE meshes (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            name TEXT NOT NULL,
            path TEXT NOT NULL UNIQUE
         );",
            [],
        )
        .unwrap();
        crate::db::migrations::evolve_to(crate::db::migrations::SCHEMA_VERSION, &conn).unwrap();
        let meshes_cols: Vec<String> = conn
            .prepare("SELECT name FROM pragma_table_info('meshes') ORDER BY name")
            .unwrap()
            .query_map([], |row| row.get::<_, String>(0))
            .unwrap()
            .map(|r| r.unwrap())
            .collect();
        // Every registry entry for `meshes` must now be present (the
        // fresh-table CREATE above deliberately omitted the
        // registry-only columns so the walk has work to do).
        let registry_cols: Vec<String> = crate::db::migrations::mesh_column_specs()
            .iter()
            .map(|c| c.column.to_string())
            .collect();
        for col in &registry_cols {
            assert!(
                meshes_cols.contains(col),
                "registry column {col} must exist on meshes after evolve_to (got: {:?})",
                meshes_cols
            );
        }
    }

    /// Issue #495 (post-#249 reformulation): a DB created before token
    /// hashing stores the coordinator tokens as 32-char cleartext.
    /// The runner's `AlwaysStep::HashCoordinatorTokens` rehashes them
    /// in place so a DB dump no longer exposes the secret, while the
    /// raw token the user already holds keeps validating. The root
    /// token is deliberately left cleartext (Option 3 — the QR
    /// re-reads its raw value). Re-running must be idempotent (never
    /// hash an already-hashed value).
    #[test]
    fn evolve_to_rehashes_cleartext_coordinator_tokens_idempotently() {
        let conn = Connection::open_in_memory().unwrap();
        conn.execute_batch(
            "CREATE TABLE app_settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);",
        )
        .unwrap();
        // Pre-hashing shape: 32-char cleartext tokens.
        let raw_read = "0123456789abcdef0123456789abcdef";
        let raw_drive = "fedcba9876543210fedcba9876543210";
        let raw_root = "aaaabbbbccccddddeeeeffff00001111";
        conn.execute(
            "INSERT INTO app_settings (key, value) VALUES
                ('coordinator_read_token', ?1),
                ('coordinator_drive_token', ?2),
                ('remote_access_token', ?3)",
            rusqlite::params![raw_read, raw_drive, raw_root],
        )
        .unwrap();

        crate::db::migrations::evolve_to(crate::db::migrations::SCHEMA_VERSION, &conn).unwrap();

        let stored = |key: &str| -> String {
            conn.query_row(
                "SELECT value FROM app_settings WHERE key = ?1",
                [key],
                |r| r.get(0),
            )
            .unwrap()
        };

        // Both coordinator tokens are now their SHA-256 hash.
        assert_eq!(
            stored("coordinator_read_token"),
            crate::db::hash_token(raw_read)
        );
        assert_eq!(
            stored("coordinator_drive_token"),
            crate::db::hash_token(raw_drive)
        );
        assert_ne!(
            stored("coordinator_read_token"),
            raw_read,
            "cleartext must be gone"
        );

        // The root token is intentionally NOT hashed (Option 3, issue #495).
        assert_eq!(
            stored("remote_access_token"),
            raw_root,
            "root token stays cleartext"
        );

        // The raw token the user already configured still validates after migration.
        crate::db::set_coordinator_api_enabled_inner(&conn, true).unwrap();
        assert!(crate::db::validate_coordinator_read_token_inner(&conn, raw_read).unwrap());

        // Idempotent: a second run must not hash the hash.
        let after_first = stored("coordinator_read_token");
        crate::db::migrations::evolve_to(crate::db::migrations::SCHEMA_VERSION, &conn).unwrap();
        assert_eq!(
            stored("coordinator_read_token"),
            after_first,
            "must not double-hash"
        );
    }

    /// LAN exposure (issue #496) must default OFF so a fresh install binds only
    /// loopback, and must round-trip once flipped on/off.
    #[test]
    fn lan_exposure_defaults_off_and_round_trips() {
        let conn = Connection::open_in_memory().unwrap();
        conn.execute_batch(
            "CREATE TABLE app_settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);",
        )
        .unwrap();

        // Unset key → loopback-only default.
        assert!(!crate::db::lan_exposure_enabled_inner(&conn).unwrap());

        crate::db::set_lan_exposure_enabled_inner(&conn, true).unwrap();
        assert!(crate::db::lan_exposure_enabled_inner(&conn).unwrap());

        crate::db::set_lan_exposure_enabled_inner(&conn, false).unwrap();
        assert!(!crate::db::lan_exposure_enabled_inner(&conn).unwrap());
    }

    /// Issue #37 retirement — vestigial-column compat + wire-shape pin.
    ///
    /// A user DB created at v28 carries a `pr_url TEXT` column on
    /// `agent_nodes` that the captured-PR feature used to write. The
    /// retirement strategy is "drop the field, keep the column vestigial"
    /// (no destructive migration; the `agent_nodes.pr_url` column is left
    /// physically on disk and ignored), so a v28-shaped DB must remain
    /// queryable through the post-retirement `AgentNode` projection —
    /// AND the `AgentNode` wire shape must omit `pr_url`, so historical
    /// false-positive URLs cannot leak back to the frontend over IPC.
    ///
    /// Before the retirement, this test fails on the wire-shape assertion
    /// (`AgentNode` still serializes `pr_url: null`). After the retirement,
    /// it pins both invariants:
    ///   - The JOIN through `list_coordinator_node_rows_inner` reads the
    ///     row successfully even though the on-disk table carries a column
    ///     not in the projection.
    ///   - Serializing the returned `AgentNode` does NOT include a
    ///     `pr_url` key.
    #[test]
    fn legacy_v28_pr_url_column_is_ignored_by_agent_node_wire_shape() {
        let conn = Connection::open_in_memory().unwrap();
        // v28-shaped schema, post-v29 safety-net (so the AGENT_NODE_COLUMNS
        // projection has the columns it references). A real v28 DB upgrades
        // to v29 via `ensure_agent_node_is_pinned` on next launch; this
        // fixture mirrors the migrated shape directly. The legacy
        // `pr_url TEXT` column that the captured-PR feature used to write
        // is still present. The projection's read code (which omits
        // `pr_url`) must still succeed: the SELECT lists the projection's
        // columns by name, so a table carrying an extra column simply
        // isn't queried for it.
        conn.execute_batch(
            "
            CREATE TABLE meshes (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                name TEXT NOT NULL,
                path TEXT NOT NULL UNIQUE,
                created_at TEXT NOT NULL DEFAULT (datetime('now'))
            );
            CREATE TABLE agent_nodes (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                mesh_id INTEGER NOT NULL REFERENCES meshes(id),
                name TEXT NOT NULL,
                path TEXT NOT NULL,
                branch TEXT NOT NULL DEFAULT 'main',
                env TEXT NOT NULL DEFAULT 'windows',
                provider TEXT NOT NULL DEFAULT 'anthropic',
                status TEXT NOT NULL DEFAULT 'idle',
                cli_session_id TEXT,
                worktree_name TEXT,
                use_worktree INTEGER NOT NULL DEFAULT 1,
                is_pinned INTEGER NOT NULL DEFAULT 0,
                position INTEGER NOT NULL DEFAULT 0,
                created_at TEXT NOT NULL DEFAULT (datetime('now')),
                source_issue INTEGER,
                source_pr INTEGER,
                head_repo_owner TEXT,
                head_repo_clone_url TEXT,
                source_pr_pinned_sha TEXT,
                status_changed_at TEXT,
                signal_health TEXT,
                worktree_path TEXT,
                spawn_configuration TEXT,
                lifecycle_snapshot TEXT,
                project_scope TEXT,
                pr_url TEXT
            );
            INSERT INTO meshes (id, name, path) VALUES (1, 'm', '/m');
            -- Pre-existing row carrying a legacy captured URL — exactly the
            -- false-positive pattern the user reported. The assertion below
            -- proves this value cannot leak across the wire boundary.
            INSERT INTO agent_nodes (mesh_id, name, path, status, pr_url)
                VALUES (1, 'legacy', '/m/n', 'idle',
                        'https://github.com/other-org/other-repo/pull/9999');
            ",
        )
        .unwrap();

        let rows = crate::db::list_coordinator_node_rows_inner(&conn).unwrap();
        assert_eq!(rows.len(), 1, "v28-shaped DB must yield exactly one row");
        let (node, mesh_name, _status_changed_at) = rows.into_iter().next().unwrap();

        assert_eq!(mesh_name, "m", "JOIN-read mesh name must survive");
        assert_eq!(
            node.name, "legacy",
            "row must read under post-retirement projection"
        );
        assert_eq!(node.id, 1, "id column must read");

        // The wire shape must omit `pr_url`, even though the underlying row
        // carries one. This is the regression pin: a future PR that
        // re-adds `pr_url` to `AgentNode` (and re-introduces the false-
        // positive chip) trips this assertion.
        let value = serde_json::to_value(&node).unwrap();
        assert!(
            value.get("pr_url").is_none(),
            "AgentNode wire shape must not expose pr_url (got: {value})"
        );
    }

    /// v28→v29: `migrations::evolve_to` must add the new `is_pinned`
    /// column to a v28-shape `agent_nodes` table via its always-pass
    /// column walk, and a second call must be a no-op (idempotent).
    /// Same structural shape as `test_v8_to_v9_adds_source_issue_via_safety_net`
    /// above — the runner's always-pass column walk replaces every
    /// per-column `ensure_*` wrapper. The v15→v16 test for
    /// `source_pr_pinned_sha` (#444) exercises the same path.
    #[test]
    fn evolve_to_adds_v29_is_pinned_column_idempotently() {
        let conn = Connection::open_in_memory().unwrap();
        // v28-shape agent_nodes: everything except the new `is_pinned`
        // column. Mirrors the inline CREATE in db::init up to v28.
        conn.execute_batch(
            "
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
                use_worktree INTEGER NOT NULL DEFAULT 1,
                position INTEGER NOT NULL DEFAULT 0,
                created_at TEXT NOT NULL,
                source_issue INTEGER,
                source_pr INTEGER,
                head_repo_owner TEXT,
                head_repo_clone_url TEXT,
                source_pr_pinned_sha TEXT
            );
            -- Pre-existing v28 row that the safety net must not break. It
            -- reads back as `is_pinned = false` via the ALTER-added default,
            -- and the user can opt-in row-by-row from the UI (#985).
            INSERT INTO agent_nodes (mesh_id, name, path, created_at)
                VALUES (1, 'preexisting', '/p', '2020-01-01T00:00:00Z');
            ",
        )
        .unwrap();

        // Precondition: column does not exist yet.
        let has_before: bool = conn.query_row(
            "SELECT COUNT(*) > 0 FROM pragma_table_info('agent_nodes') WHERE name = 'is_pinned'",
            [], |row| row.get(0),
        ).unwrap();
        assert!(
            !has_before,
            "PRECONDITION: is_pinned must not exist in v28 schema"
        );

        // Act — first call adds the column.
        crate::db::migrations::evolve_to(crate::db::migrations::SCHEMA_VERSION, &conn).unwrap();

        // Assert: column now exists and is NOT NULL with default 0.
        let has_after: bool = conn.query_row(
            "SELECT COUNT(*) > 0 FROM pragma_table_info('agent_nodes') WHERE name = 'is_pinned'",
            [], |row| row.get(0),
        ).unwrap();
        assert!(
            has_after,
            "is_pinned column must exist after safety-net call"
        );

        let notnull: i64 = conn
            .query_row(
                "SELECT \"notnull\" FROM pragma_table_info('agent_nodes') WHERE name = 'is_pinned'",
                [],
                |row| row.get(0),
            )
            .unwrap();
        assert_eq!(
            notnull, 1,
            "is_pinned must be NOT NULL — pinning is a known boolean state"
        );

        let default_value: Option<String> = conn.query_row(
            "SELECT \"dflt_value\" FROM pragma_table_info('agent_nodes') WHERE name = 'is_pinned'",
            [], |row| row.get(0),
        ).unwrap();
        assert_eq!(
            default_value.as_deref(),
            Some("0"),
            "is_pinned default must be 0 so pre-v29 rows read back as unpinned"
        );

        // Pre-existing v28 row survives and reads back as unpinned.
        let pinned_existing: i64 = conn
            .query_row(
                "SELECT is_pinned FROM agent_nodes WHERE name = 'preexisting'",
                [],
                |row| row.get(0),
            )
            .unwrap();
        assert_eq!(pinned_existing, 0, "v28 row must default to is_pinned = 0");

        // A new row can be pinned explicitly via the column writer (ticket
        // #985's UI affordance wires through `set_agent_node_pinned`).
        conn.execute(
            "INSERT INTO agent_nodes (mesh_id, name, path, is_pinned, created_at)
             VALUES (1, 'pinned', '/p2', 1, '2020-01-02T00:00:00Z')",
            [],
        )
        .unwrap();
        let pinned: i64 = conn
            .query_row(
                "SELECT is_pinned FROM agent_nodes WHERE name = 'pinned'",
                [],
                |row| row.get(0),
            )
            .unwrap();
        assert_eq!(pinned, 1, "explicit is_pinned = 1 must persist");

        // Idempotent: a second call must not error (the column already
        // exists) and must not corrupt existing data.
        crate::db::migrations::evolve_to(crate::db::migrations::SCHEMA_VERSION, &conn).unwrap();
        let pinned_after: i64 = conn
            .query_row(
                "SELECT is_pinned FROM agent_nodes WHERE name = 'pinned'",
                [],
                |row| row.get(0),
            )
            .unwrap();
        assert_eq!(
            pinned_after, 1,
            "second safety-net call must not flip existing data"
        );
    }

    /// `set_agent_node_pinned` must (a) flip the column, (b) round-trip
    /// through `get_agent_node_by_id_inner`, (c) be idempotent on a no-op
    /// write, and (d) report zero rows for an unknown node id so the
    /// `#[command]` wrapper can surface "node not found".
    #[test]
    fn set_agent_node_pinned_round_trips_and_reports_unknown_id() {
        let conn = Connection::open_in_memory().unwrap();
        conn.execute_batch(
            "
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
                use_worktree INTEGER NOT NULL DEFAULT 1,
                is_pinned INTEGER NOT NULL DEFAULT 0,
                position INTEGER NOT NULL DEFAULT 0,
                created_at TEXT NOT NULL,
                source_issue INTEGER,
                source_pr INTEGER,
                head_repo_owner TEXT,
                head_repo_clone_url TEXT,
                source_pr_pinned_sha TEXT,
                signal_health TEXT,
                worktree_path TEXT,
                spawn_configuration TEXT,
                lifecycle_snapshot TEXT,
                status_changed_at TEXT,
                project_scope TEXT
            );
            INSERT INTO agent_nodes (mesh_id, name, path, created_at)
                VALUES (1, 'n', '/n', '2020-01-01T00:00:00Z');
            ",
        )
        .unwrap();
        let id: i64 = conn
            .query_row("SELECT id FROM agent_nodes WHERE name = 'n'", [], |row| {
                row.get(0)
            })
            .unwrap();

        // Pin → returns 1, node reads back as pinned.
        let updated = crate::db::set_agent_node_pinned_inner(&conn, id, true).unwrap();
        assert_eq!(
            updated, 1,
            "set_agent_node_pinned must report 1 row updated"
        );
        let node = crate::db::get_agent_node_by_id_inner(&conn, id).unwrap();
        assert!(node.is_pinned, "post-write is_pinned must be true");

        // Unpin → returns 1, node reads back as unpinned.
        let updated = crate::db::set_agent_node_pinned_inner(&conn, id, false).unwrap();
        assert_eq!(updated, 1, "unpin must also report 1 row updated");
        let node = crate::db::get_agent_node_by_id_inner(&conn, id).unwrap();
        assert!(!node.is_pinned, "post-write is_pinned must be false");

        // Idempotent: re-pinning with the same value still succeeds.
        let updated = crate::db::set_agent_node_pinned_inner(&conn, id, false).unwrap();
        assert_eq!(updated, 1, "idempotent no-op write must still report 1 row");

        // Unknown id → 0 rows. The `#[command]` wrapper surfaces this as
        // an error string rather than silently no-op'ing.
        let updated = crate::db::set_agent_node_pinned_inner(&conn, 99999, true).unwrap();
        assert_eq!(updated, 0, "unknown id must report zero rows updated");
    }

    /// `toggle_agent_node_pinned` must (a) flip the column and return the
    /// new value, (b) toggle a second time back to the original, and
    /// (c) report `None` for an unknown id so the `#[command]` wrapper can
    /// surface "node not found" without faking a flipped boolean.
    #[test]
    fn toggle_agent_node_pinned_flips_and_reports_unknown_id() {
        let conn = Connection::open_in_memory().unwrap();
        conn.execute_batch(
            "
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
                use_worktree INTEGER NOT NULL DEFAULT 1,
                is_pinned INTEGER NOT NULL DEFAULT 0,
                position INTEGER NOT NULL DEFAULT 0,
                created_at TEXT NOT NULL,
                source_issue INTEGER,
                source_pr INTEGER,
                head_repo_owner TEXT,
                head_repo_clone_url TEXT,
                source_pr_pinned_sha TEXT,
                signal_health TEXT,
                worktree_path TEXT,
                spawn_configuration TEXT,
                lifecycle_snapshot TEXT,
                status_changed_at TEXT,
                project_scope TEXT
            );
            INSERT INTO agent_nodes (mesh_id, name, path, created_at)
                VALUES (1, 'n', '/n', '2020-01-01T00:00:00Z');
            ",
        )
        .unwrap();
        let id: i64 = conn
            .query_row("SELECT id FROM agent_nodes WHERE name = 'n'", [], |row| {
                row.get(0)
            })
            .unwrap();

        // First toggle: 0 → 1, returns Some(true).
        let after_first = crate::db::toggle_agent_node_pinned_inner(&conn, id).unwrap();
        assert_eq!(after_first, Some(true), "first toggle must flip to true");
        let node = crate::db::get_agent_node_by_id_inner(&conn, id).unwrap();
        assert!(node.is_pinned, "post-toggle row must read as pinned");

        // Second toggle: 1 → 0, returns Some(false).
        let after_second = crate::db::toggle_agent_node_pinned_inner(&conn, id).unwrap();
        assert_eq!(
            after_second,
            Some(false),
            "second toggle must flip back to false"
        );
        let node = crate::db::get_agent_node_by_id_inner(&conn, id).unwrap();
        assert!(
            !node.is_pinned,
            "post-second-toggle row must read as unpinned"
        );

        // Unknown id → None. The `#[command]` wrapper surfaces this as
        // an error string rather than fabricating a flip.
        let after_unknown = crate::db::toggle_agent_node_pinned_inner(&conn, 99999).unwrap();
        assert_eq!(
            after_unknown, None,
            "unknown id must return None, not Some(false)"
        );
    }

    /// v35 — `agent_nodes.signal_health` (issue #1364 §3): a v34-shaped DB
    /// gains the nullable TEXT column via `evolve_to`, existing rows read
    /// back as `None`, and the column writer round-trips through
    /// `get_agent_node_by_id_inner`.
    #[test]
    fn evolve_to_adds_v35_signal_health_column() {
        let conn = Connection::open_in_memory().unwrap();
        conn.execute_batch(
            "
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
                use_worktree INTEGER NOT NULL DEFAULT 1,
                is_pinned INTEGER NOT NULL DEFAULT 0,
                position INTEGER NOT NULL DEFAULT 0,
                created_at TEXT NOT NULL,
                source_issue INTEGER,
                source_pr INTEGER,
                head_repo_owner TEXT,
                head_repo_clone_url TEXT,
                source_pr_pinned_sha TEXT
            );
            INSERT INTO agent_nodes (mesh_id, name, path, created_at)
                VALUES (1, 'pre-v35', '/p', '2020-01-01T00:00:00Z');
            ",
        )
        .unwrap();

        // Precondition: column does not exist yet.
        let has_before: bool = conn.query_row(
            "SELECT COUNT(*) > 0 FROM pragma_table_info('agent_nodes') WHERE name = 'signal_health'",
            [], |row| row.get(0),
        )
        .unwrap();
        assert!(
            !has_before,
            "PRECONDITION: signal_health must not exist in v34 schema"
        );

        // Act — the always-run column walk adds it.
        crate::db::migrations::evolve_to(crate::db::migrations::SCHEMA_VERSION, &conn).unwrap();

        let has_after: bool = conn.query_row(
            "SELECT COUNT(*) > 0 FROM pragma_table_info('agent_nodes') WHERE name = 'signal_health'",
            [], |row| row.get(0),
        )
        .unwrap();
        assert!(has_after, "signal_health must exist after evolve_to");

        // A pre-v35 row reads back as None (no provisioning outcome yet).
        let node = crate::db::get_agent_node_by_id_inner(&conn, 1).unwrap();
        assert_eq!(
            node.signal_health, None,
            "pre-v35 row must read as None health"
        );

        // The writer round-trips ok/degraded/unavailable and clears to None.
        use crate::agent::session_lifecycle::SignalHealth;
        crate::db::update_agent_node_signal_health_inner(&conn, 1, Some(SignalHealth::Ok)).unwrap();
        assert_eq!(
            crate::db::get_agent_node_by_id_inner(&conn, 1)
                .unwrap()
                .signal_health,
            Some(SignalHealth::Ok)
        );
        crate::db::update_agent_node_signal_health_inner(&conn, 1, Some(SignalHealth::Degraded))
            .unwrap();
        assert_eq!(
            crate::db::get_agent_node_by_id_inner(&conn, 1)
                .unwrap()
                .signal_health,
            Some(SignalHealth::Degraded)
        );
        crate::db::update_agent_node_signal_health_inner(&conn, 1, Some(SignalHealth::Unavailable))
            .unwrap();
        assert_eq!(
            crate::db::get_agent_node_by_id_inner(&conn, 1)
                .unwrap()
                .signal_health,
            Some(SignalHealth::Unavailable)
        );
        crate::db::update_agent_node_signal_health_inner(&conn, 1, None).unwrap();
        assert_eq!(
            crate::db::get_agent_node_by_id_inner(&conn, 1)
                .unwrap()
                .signal_health,
            None,
            "clearing to None must round-trip"
        );

        // Idempotent: a second evolve_to call must not error.
        crate::db::migrations::evolve_to(crate::db::migrations::SCHEMA_VERSION, &conn).unwrap();
    }

    /// v37 — configurable Worktree Node directories (issue #1519): a
    /// pre-v37 DB gains `meshes.worktree_directory` and
    /// `agent_nodes.worktree_path`; existing rows read back as `None`
    /// (legacy `<mesh>/.claude/worktrees/<name>` fallback) and the narrow
    /// writers round-trip.
    /// The same upgrade also adds v38 queue positions and backfills existing
    /// rows in FIFO order.
    #[test]
    fn evolve_v37_to_v38_preserves_worktree_columns_and_backfills_queue() {
        let conn = Connection::open_in_memory().unwrap();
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
                use_worktree INTEGER NOT NULL DEFAULT 1,
                is_pinned INTEGER NOT NULL DEFAULT 0,
                position INTEGER NOT NULL DEFAULT 0,
                created_at TEXT NOT NULL,
                source_issue INTEGER,
                source_pr INTEGER,
                head_repo_owner TEXT,
                head_repo_clone_url TEXT,
                source_pr_pinned_sha TEXT,
                signal_health TEXT
            );
            INSERT INTO meshes (name, path) VALUES ('m', '/repo/m');
            INSERT INTO agent_nodes (mesh_id, name, path, worktree_name, created_at)
                VALUES (1, 'n', '/repo/m', 'n', '2020-01-01T00:00:00Z');
            INSERT INTO app_settings (key, value) VALUES ('schema_version', '36');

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
                circuit_id INTEGER NOT NULL REFERENCES autopilot_circuits(id) ON DELETE CASCADE,
                mesh_id INTEGER NOT NULL,
                trigger_identity TEXT NOT NULL DEFAULT '',
                state TEXT NOT NULL DEFAULT 'pending',
                context_json TEXT NOT NULL DEFAULT '{}',
                created_at TEXT NOT NULL DEFAULT (datetime('now')),
                updated_at TEXT NOT NULL DEFAULT (datetime('now')),
                UNIQUE (circuit_id, trigger_identity)
            );
            INSERT INTO autopilot_circuits
                (id, mesh_id, name, graph_json)
                VALUES (1, 7, 'legacy queue', '{\"version\":1,\"nodes\":[],\"edges\":[]}');
            INSERT INTO autopilot_circuit_runs
                (id, circuit_id, mesh_id, trigger_identity)
                VALUES (4, 1, 7, 'oldest'), (9, 1, 7, 'newest');
            ",
        )
        .unwrap();

        let has_mesh_before: bool = conn
            .query_row(
                "SELECT COUNT(*) > 0 FROM pragma_table_info('meshes') WHERE name = 'worktree_directory'",
                [],
                |row| row.get(0),
            )
            .unwrap();
        let has_node_before: bool = conn
            .query_row(
                "SELECT COUNT(*) > 0 FROM pragma_table_info('agent_nodes') WHERE name = 'worktree_path'",
                [],
                |row| row.get(0),
            )
            .unwrap();
        assert!(
            !has_mesh_before,
            "PRECONDITION: meshes.worktree_directory must not exist"
        );
        assert!(
            !has_node_before,
            "PRECONDITION: agent_nodes.worktree_path must not exist"
        );

        crate::db::migrations::evolve_to(crate::db::migrations::SCHEMA_VERSION, &conn).unwrap();

        let has_mesh_after: bool = conn
            .query_row(
                "SELECT COUNT(*) > 0 FROM pragma_table_info('meshes') WHERE name = 'worktree_directory'",
                [],
                |row| row.get(0),
            )
            .unwrap();
        let has_node_after: bool = conn
            .query_row(
                "SELECT COUNT(*) > 0 FROM pragma_table_info('agent_nodes') WHERE name = 'worktree_path'",
                [],
                |row| row.get(0),
            )
            .unwrap();
        assert!(
            has_mesh_after,
            "meshes.worktree_directory must exist after evolve_to"
        );
        assert!(
            has_node_after,
            "agent_nodes.worktree_path must exist after evolve_to"
        );

        // Pre-v37 rows read back as None (inherit / legacy fallback).
        let mesh = crate::db::get_mesh_by_id_inner(&conn, 1).unwrap();
        assert_eq!(mesh.worktree_directory, None);
        let node = crate::db::get_agent_node_by_id_inner(&conn, 1).unwrap();
        assert_eq!(node.worktree_path, None);

        // Narrow writers round-trip + blank clears to None.
        crate::db::set_mesh_worktree_directory_inner(&conn, 1, Some("custom-wt")).unwrap();
        assert_eq!(
            crate::db::get_mesh_by_id_inner(&conn, 1)
                .unwrap()
                .worktree_directory
                .as_deref(),
            Some("custom-wt")
        );
        crate::db::set_mesh_worktree_directory_inner(&conn, 1, Some("   ")).unwrap();
        assert_eq!(
            crate::db::get_mesh_by_id_inner(&conn, 1)
                .unwrap()
                .worktree_directory,
            None,
            "blank clears to inherit"
        );
        crate::db::adopt_manual_pool_slug_with_path_inner(
            &conn,
            1,
            "n",
            Some("/repo/m/custom-wt/n"),
        )
        .unwrap();
        assert_eq!(
            crate::db::get_agent_node_by_id_inner(&conn, 1)
                .unwrap()
                .worktree_path
                .as_deref(),
            Some("/repo/m/custom-wt/n")
        );

        // Idempotent.
        crate::db::migrations::evolve_to(crate::db::migrations::SCHEMA_VERSION, &conn).unwrap();

        let mut stmt = conn
            .prepare("SELECT id, queue_position FROM autopilot_circuit_runs ORDER BY id")
            .unwrap();
        let positions = stmt
            .query_map([], |row| Ok((row.get::<_, i64>(0)?, row.get::<_, i64>(1)?)))
            .unwrap()
            .collect::<SqlResult<Vec<_>>>()
            .unwrap();
        assert_eq!(positions, vec![(4, 4), (9, 9)]);
        assert_eq!(
            conn.query_row(
                "SELECT value FROM app_settings WHERE key = 'schema_version'",
                [],
                |row| row.get::<_, String>(0),
            )
            .unwrap(),
            crate::db::migrations::SCHEMA_VERSION.to_string()
        );

        crate::db::migrations::evolve_to(crate::db::migrations::SCHEMA_VERSION, &conn).unwrap();
    }

    #[test]
    fn init_schema_upgrades_legacy_circuit_runs_before_creating_the_queue_index() {
        // This is the production schema sequence without the process-global
        // database lifecycle, so it is safe to exercise in parallel tests.
        let conn = Connection::open_in_memory().unwrap();
        conn.execute_batch(
            "
            CREATE TABLE app_settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);
            INSERT INTO app_settings (key, value) VALUES ('schema_version', '37');
            CREATE TABLE meshes (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                name TEXT NOT NULL,
                path TEXT NOT NULL UNIQUE
            );
            CREATE TABLE agent_nodes (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                mesh_id INTEGER NOT NULL,
                name TEXT NOT NULL,
                path TEXT NOT NULL
            );
            CREATE TABLE autopilot_circuit_runs (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                circuit_id INTEGER NOT NULL,
                mesh_id INTEGER NOT NULL,
                trigger_identity TEXT NOT NULL DEFAULT '',
                state TEXT NOT NULL DEFAULT 'pending',
                context_json TEXT NOT NULL DEFAULT '{}',
                created_at TEXT NOT NULL DEFAULT (datetime('now')),
                updated_at TEXT NOT NULL DEFAULT (datetime('now')),
                UNIQUE (circuit_id, trigger_identity)
            );
            INSERT INTO autopilot_circuit_runs (id, circuit_id, mesh_id, trigger_identity)
                VALUES (4, 1, 7, 'legacy-run');
            ",
        )
        .unwrap();
        super::super::init_schema(&conn).unwrap();
        let has_queue_column: bool = conn
            .query_row(
                "SELECT COUNT(*) > 0 FROM pragma_table_info('autopilot_circuit_runs') WHERE name = 'queue_position'",
                [],
                |row| row.get(0),
            )
            .unwrap();
        assert!(has_queue_column);
        assert_eq!(
            conn.query_row(
                "SELECT queue_position FROM autopilot_circuit_runs WHERE id = 4",
                [],
                |row| row.get::<_, i64>(0),
            )
            .unwrap(),
            4,
            "legacy runs retain FIFO order when the queue column is added"
        );
        let has_queue_index: bool = conn
            .query_row(
                "SELECT COUNT(*) > 0 FROM sqlite_master WHERE type = 'index' AND name = 'idx_circuit_runs_mesh_queue'",
                [],
                |row| row.get(0),
            )
            .unwrap();
        assert!(has_queue_index);

        let fresh = Connection::open_in_memory().unwrap();
        super::super::init_schema(&fresh).unwrap();
        assert_eq!(
            canonical_index_names(&conn),
            canonical_index_names(&fresh),
            "legacy and fresh databases must converge on the canonical indexes"
        );
    }

    #[test]
    fn init_schema_creates_canonical_indexes_after_evolution() {
        let conn = Connection::open_in_memory().unwrap();

        super::super::init_schema(&conn).unwrap();

        for index in [
            "idx_coordinator_drive_prompts_created_at",
            "idx_warm_worktrees_status",
            "idx_agent_nodes_mesh",
            "idx_autopilot_circuits_mesh",
            "idx_autopilot_circuit_runs_circuit",
            "idx_autopilot_circuit_runs_state",
            "idx_circuit_runs_mesh_queue",
            "idx_circuit_steps_run",
            "idx_agent_nodes_status",
            "idx_agent_nodes_cli_session",
            "idx_autopilot_runs_state",
            "idx_autopilot_runs_mesh_state",
            "idx_warm_worktrees_mesh_status_created",
        ] {
            assert!(
                index_present(&conn, index),
                "{index} must exist after schema initialization"
            );
        }

        // Issue #2410 — a fresh database never creates the superseded
        // single-column indexes in the first place.
        for dropped in ["idx_autopilot_runs_mesh", "idx_warm_worktrees_mesh"] {
            assert!(
                !index_present(&conn, dropped),
                "{dropped} is a redundant prefix of its composite and must not be created"
            );
        }
    }

    /// Issue #1747 — the hot-filter indexes must reach a database that is
    /// already at the current schema version but predates them. The change is
    /// index-only (no version bump), so the faithful simulation is a populated
    /// current-schema DB with just those indexes dropped: the always-run
    /// canonical index pass must restore them and leave the rows untouched.
    #[test]
    fn init_schema_adds_hot_filter_indexes_to_legacy_dbs() {
        let conn = Connection::open_in_memory().unwrap();
        super::super::init_schema(&conn).unwrap();
        conn.execute_batch(
            "
            DROP INDEX idx_agent_nodes_status;
            DROP INDEX idx_agent_nodes_cli_session;
            DROP INDEX idx_autopilot_runs_state;
            DROP INDEX idx_autopilot_runs_mesh_state;
            DROP INDEX idx_warm_worktrees_mesh_status_created;
            INSERT INTO meshes (id, name, path) VALUES (1, 'legacy', 'C:/legacy');
            INSERT INTO agent_nodes (id, mesh_id, name, path, status)
                VALUES (1, 1, 'suspended-node', 'C:/legacy', 'suspended');
            INSERT INTO autopilot_runs (node_id, mesh_id, issue_number, state)
                VALUES (1, 1, 1747, 'implementing');
            INSERT INTO warm_worktrees (mesh_id, path, preassigned_name, status)
                VALUES (1, 'C:/legacy/warm', 'warm-one', 'available');
            ",
        )
        .unwrap();
        // The scenario only means anything if the connection really is at the
        // current version with the indexes absent.
        assert_eq!(
            conn.query_row(
                "SELECT value FROM app_settings WHERE key = 'schema_version'",
                [],
                |row| row.get::<_, String>(0),
            )
            .unwrap(),
            crate::db::migrations::SCHEMA_VERSION.to_string()
        );

        super::super::init_schema(&conn).unwrap();

        for index in [
            "idx_agent_nodes_status",
            "idx_agent_nodes_cli_session",
            "idx_autopilot_runs_state",
            "idx_autopilot_runs_mesh_state",
            "idx_warm_worktrees_mesh_status_created",
        ] {
            assert!(
                index_present(&conn, index),
                "{index} must exist after re-running the initializer"
            );
        }

        // Additive DDL: rows written before the indexes exist stay put.
        assert_eq!(
            conn.query_row(
                "SELECT COUNT(*) FROM agent_nodes WHERE id = 1 AND status = 'suspended'",
                [],
                |row| row.get::<_, i64>(0),
            )
            .unwrap(),
            1
        );
        assert_eq!(
            conn.query_row(
                "SELECT COUNT(*) FROM autopilot_runs WHERE node_id = 1 AND state = 'implementing'",
                [],
                |row| row.get::<_, i64>(0),
            )
            .unwrap(),
            1
        );
        assert_eq!(
            conn.query_row(
                "SELECT COUNT(*) FROM warm_worktrees WHERE preassigned_name = 'warm-one'",
                [],
                |row| row.get::<_, i64>(0),
            )
            .unwrap(),
            1
        );

        let fresh = Connection::open_in_memory().unwrap();
        super::super::init_schema(&fresh).unwrap();
        assert_eq!(
            canonical_index_names(&conn),
            canonical_index_names(&fresh),
            "legacy and fresh databases must converge on the canonical indexes"
        );
    }

    /// Issue #2410 — the removal half of the #1747 pass. A database created
    /// before it still carries both single-column indexes, and the drop is
    /// index-only DDL with no `SCHEMA_VERSION` bump, so the faithful simulation
    /// is that shape: a current-schema database holding the superseded indexes
    /// plus the rows its readers answer from. The always-run migration step must
    /// drop the pair on the next launch, leave the rows and the composites
    /// alone, and stay dropped on a second pass.
    #[test]
    fn init_schema_drops_the_superseded_single_column_indexes_from_legacy_dbs() {
        let conn = Connection::open_in_memory().unwrap();
        super::super::init_schema(&conn).unwrap();
        conn.execute_batch(
            "
            CREATE INDEX idx_autopilot_runs_mesh ON autopilot_runs(mesh_id);
            CREATE INDEX idx_warm_worktrees_mesh ON warm_worktrees(mesh_id);
            INSERT INTO meshes (id, name, path) VALUES (1, 'legacy', 'C:/legacy');
            INSERT INTO agent_nodes (id, mesh_id, name, path, status)
                VALUES (1, 1, 'legacy-node', 'C:/legacy', 'awaiting_input');
            INSERT INTO autopilot_runs (node_id, mesh_id, issue_number, state)
                VALUES (1, 1, 2410, 'implementing');
            INSERT INTO warm_worktrees (mesh_id, path, preassigned_name, status)
                VALUES (1, 'C:/legacy/warm', 'warm-one', 'available');
            ",
        )
        .unwrap();
        // The scenario only means anything if the connection really is at the
        // current version with the superseded indexes present.
        assert_eq!(
            conn.query_row(
                "SELECT value FROM app_settings WHERE key = 'schema_version'",
                [],
                |row| row.get::<_, String>(0),
            )
            .unwrap(),
            crate::db::migrations::SCHEMA_VERSION.to_string()
        );
        for superseded in ["idx_autopilot_runs_mesh", "idx_warm_worktrees_mesh"] {
            assert!(
                index_present(&conn, superseded),
                "{superseded} must be present before the upgrade or this proves nothing"
            );
        }

        for pass in 1..=2 {
            super::super::init_schema(&conn).unwrap();

            for superseded in ["idx_autopilot_runs_mesh", "idx_warm_worktrees_mesh"] {
                assert!(
                    !index_present(&conn, superseded),
                    "{superseded} must be gone after initializer pass {pass}"
                );
            }
            for composite in [
                "idx_autopilot_runs_mesh_state",
                "idx_warm_worktrees_mesh_status_created",
            ] {
                assert!(
                    index_present(&conn, composite),
                    "{composite} must survive initializer pass {pass}"
                );
            }
            // DROP INDEX only removes the index — the rows its readers answer
            // from must still be there after every pass.
            assert_eq!(
                conn.query_row(
                    "SELECT COUNT(*) FROM autopilot_runs WHERE node_id = 1 AND mesh_id = 1",
                    [],
                    |row| row.get::<_, i64>(0),
                )
                .unwrap(),
                1,
                "autopilot_runs rows must survive pass {pass}"
            );
            assert_eq!(
                conn.query_row(
                    "SELECT COUNT(*) FROM warm_worktrees \
                     WHERE mesh_id = 1 AND preassigned_name = 'warm-one'",
                    [],
                    |row| row.get::<_, i64>(0),
                )
                .unwrap(),
                1,
                "warm_worktrees rows must survive pass {pass}"
            );
        }

        let fresh = Connection::open_in_memory().unwrap();
        super::super::init_schema(&fresh).unwrap();
        assert_eq!(
            canonical_index_names(&conn),
            canonical_index_names(&fresh),
            "upgraded and fresh databases must converge on the canonical indexes"
        );
    }

    /// Issue #2410 — dropping the prefix indexes is only safe while the readers
    /// that filtered on `mesh_id` alone still seek an index. These are the
    /// production statements (`db::mesh`'s mesh delete,
    /// list_warm_paths_for_mesh_inner, delete_warm_worktrees_for_mesh_inner,
    /// list_warm_paths_for_mesh_droppable_inner); the `status !=` form cannot
    /// use the composite's second column but still rides its `mesh_id` prefix.
    /// The plan must name the composite, never a scan — a scan here means the
    /// removal traded a redundant index for a full scan of the whole table.
    #[test]
    fn mesh_id_only_readers_keep_seeking_an_index_after_the_prefix_drop() {
        let conn = Connection::open_in_memory().unwrap();
        super::super::init_schema(&conn).unwrap();
        conn.execute_batch(
            "
            INSERT INTO meshes (id, name, path) VALUES (1, 'mesh', 'C:/mesh');
            INSERT INTO agent_nodes (id, mesh_id, name, path, status)
                VALUES (1, 1, 'node', 'C:/mesh', 'awaiting_input');
            INSERT INTO autopilot_runs (node_id, mesh_id, issue_number, state)
                VALUES (1, 1, 2410, 'implementing');
            INSERT INTO warm_worktrees (mesh_id, path, preassigned_name, status)
                VALUES (1, 'C:/mesh/warm', 'warm-one', 'available');
            ",
        )
        .unwrap();

        for (reader, sql, expected_index) in [
            (
                "delete_mesh",
                "DELETE FROM autopilot_runs WHERE mesh_id = ?1",
                "idx_autopilot_runs_mesh_state",
            ),
            (
                "list_warm_paths_for_mesh_inner",
                "SELECT path FROM warm_worktrees WHERE mesh_id = ?1",
                "idx_warm_worktrees_mesh_status_created",
            ),
            (
                "delete_warm_worktrees_for_mesh_inner",
                "DELETE FROM warm_worktrees WHERE mesh_id = ?1",
                "idx_warm_worktrees_mesh_status_created",
            ),
            (
                "list_warm_paths_for_mesh_droppable_inner",
                "SELECT path FROM warm_worktrees WHERE mesh_id = ?1 AND status != 'claimed'",
                "idx_warm_worktrees_mesh_status_created",
            ),
        ] {
            let mut statement = conn.prepare(&format!("EXPLAIN QUERY PLAN {sql}")).unwrap();
            let plan = statement
                .query_map(rusqlite::params![1_i64], |row| row.get::<_, String>(3))
                .unwrap()
                .collect::<SqlResult<Vec<String>>>()
                .unwrap();
            assert!(
                plan.iter().any(|line| line.contains(expected_index)),
                "{reader} must seek {expected_index}, got plan: {plan:?}"
            );
            assert!(
                !plan.iter().any(|line| line.contains("SCAN")),
                "{reader} must not scan its table, got plan: {plan:?}"
            );
        }
    }

    /// Issue #1932 — the submission-ordinal index is index-only DDL with no
    /// `SCHEMA_VERSION` bump, so it has to reach a database that is already at
    /// the current version but predates it. The faithful simulation is that
    /// shape: a current-schema database whose index is absent, holding the
    /// submissions an upgrade must keep answering for.
    #[test]
    fn init_schema_adds_the_submission_index_to_a_current_schema_database() {
        let conn = Connection::open_in_memory().unwrap();
        super::super::init_schema(&conn).unwrap();
        conn.execute_batch(
            "
            DROP INDEX idx_circuit_history_submission;
            INSERT INTO meshes (id, name, path) VALUES (1, 'legacy', '/repo');
            INSERT INTO autopilot_circuits (id, mesh_id, name) VALUES (1, 1, 'legacy');
            INSERT INTO autopilot_circuit_runs (id, circuit_id, mesh_id, state)
                VALUES (1, 1, 1, 'running');
            INSERT INTO circuit_run_history (run_id, node_id, attempt, kind, detail)
                VALUES (1, 'spawn', 1, 'prompt_submitted',
                        '{\"agent_node_id\":9,\"submission_seq\":4}');
            ",
        )
        .unwrap();
        assert!(
            !index_present(&conn, "idx_circuit_history_submission"),
            "the scenario only means something if the index really is absent"
        );

        super::super::init_schema(&conn).unwrap();

        assert!(
            index_present(&conn, "idx_circuit_history_submission"),
            "the baseline DDL runs on every launch, so the index must be restored"
        );
        // Additive DDL: the submissions recorded before the index existed stay
        // queryable, which is the ordinal fence #1898 depends on.
        assert_eq!(
            conn.query_row(
                "SELECT COALESCE(MAX(json_extract(detail,'$.submission_seq')),0)
                 FROM circuit_run_history
                 WHERE kind='prompt_submitted' AND json_extract(detail,'$.agent_node_id')=9",
                [],
                |row| row.get::<_, i64>(0),
            )
            .unwrap(),
            4
        );
    }

    #[test]
    fn init_schema_adds_the_token_use_and_circuit_step_indexes_to_a_current_schema_database() {
        let indexes = ["idx_agent_node_sessions_mesh", "idx_circuit_steps_agent"];
        let conn = Connection::open_in_memory().unwrap();
        super::super::init_schema(&conn).unwrap();
        conn.execute_batch(
            "
            DROP INDEX idx_agent_node_sessions_mesh;
            DROP INDEX idx_circuit_steps_agent;
            INSERT INTO meshes (id, name, path) VALUES (1, 'perf', 'C:/perf');
            INSERT INTO agent_nodes (id, mesh_id, name, path, status, provider, cli_session_id)
                VALUES (1, 1, 'live', 'C:/perf', 'running', 'claude', 'sess-live');
            INSERT INTO autopilot_circuits (id, mesh_id, name) VALUES (1, 1, 'Triage');
            INSERT INTO autopilot_circuit_runs (id, circuit_id, mesh_id, state)
                VALUES (1, 1, 1, 'running');
            INSERT INTO autopilot_circuit_run_steps (run_id, node_id, agent_node_id)
                VALUES (1, 'fix', 1);
            ",
        )
        .unwrap();
        for index in indexes {
            assert!(
                !index_present(&conn, index),
                "the scenario only means something if {index} really is absent"
            );
        }

        for _ in 0..2 {
            super::super::init_schema(&conn).unwrap();
            for index in indexes {
                assert!(
                    index_present(&conn, index),
                    "{index} must exist after every launch, a repeat included"
                );
            }
            assert_eq!(
                conn.query_row(
                    "SELECT COUNT(*) FROM agent_node_sessions WHERE mesh_id = 1",
                    [],
                    |row| row.get::<_, i64>(0),
                )
                .unwrap(),
                1
            );
            assert_eq!(
                conn.query_row(
                    "SELECT COUNT(*) FROM autopilot_circuit_run_steps WHERE agent_node_id = 1",
                    [],
                    |row| row.get::<_, i64>(0),
                )
                .unwrap(),
                1
            );
        }
    }
}
#[test]
fn historic_continued_review_circuits_collapse_into_the_original_circuit() {
    let conn = rusqlite::Connection::open_in_memory().unwrap();
    crate::db::init_schema(&conn).unwrap();
    conn.execute(
        "INSERT INTO meshes (id,name,path) VALUES (900,'review migration','/tmp/review-migration')",
        [],
    )
    .unwrap();
    conn.execute("INSERT INTO autopilot_circuits (id,mesh_id,name,graph_json,is_preset) VALUES (901,900,'Review','{}',1)", []).unwrap();
    for id in [902, 903] {
        conn.execute("INSERT INTO autopilot_circuits (id,mesh_id,name,description,graph_json,is_preset)
            VALUES (?1,900,'Continued review','Continue a failed review on its retained worktree','{}',0)", [id]).unwrap();
    }
    conn.execute("INSERT INTO autopilot_circuit_runs (id,circuit_id,mesh_id,trigger_identity,state,context_json)
        VALUES (911,901,900,'manual:root','failed','{}')", []).unwrap();
    conn.execute("INSERT INTO autopilot_circuit_runs (id,circuit_id,mesh_id,trigger_identity,state,context_json)
        VALUES (912,902,900,'manual:second','failed',?1)",
        [r#"{"recovery.from_run_id":"911"}"#]).unwrap();
    conn.execute("INSERT INTO autopilot_circuit_runs (id,circuit_id,mesh_id,trigger_identity,state,context_json)
        VALUES (913,903,900,'manual:third','completed',?1)",
        [r#"{"recovery.from_run_id":"912"}"#]).unwrap();
    conn.execute("INSERT INTO circuit_run_snapshots (run_id,graph_json,behavior_revision) VALUES (913,'{\"frozen\":true}',1)", []).unwrap();
    crate::db::migrations::evolve_to(crate::db::migrations::SCHEMA_VERSION, &conn).unwrap();
    crate::db::migrations::evolve_to(crate::db::migrations::SCHEMA_VERSION, &conn).unwrap();
    for id in [911, 912, 913] {
        let circuit_id: i64 = conn
            .query_row(
                "SELECT circuit_id FROM autopilot_circuit_runs WHERE id=?1",
                [id],
                |row| row.get(0),
            )
            .unwrap();
        assert_eq!(circuit_id, 901);
    }
    assert_eq!(
        conn.query_row(
            "SELECT COUNT(*) FROM autopilot_circuits WHERE mesh_id=900",
            [],
            |row| row.get::<_, i64>(0)
        )
        .unwrap(),
        1
    );
    assert_eq!(
        conn.query_row(
            "SELECT graph_json FROM circuit_run_snapshots WHERE run_id=913",
            [],
            |row| row.get::<_, String>(0)
        )
        .unwrap(),
        "{\"frozen\":true}"
    );
    let context: String = conn
        .query_row(
            "SELECT context_json FROM autopilot_circuit_runs WHERE id=913",
            [],
            |row| row.get(0),
        )
        .unwrap();
    assert_eq!(
        serde_json::from_str::<serde_json::Value>(&context).unwrap()["recovery.from_run_id"],
        "912"
    );
}

#[test]
fn continued_review_migration_skips_runs_with_a_missing_original_circuit() {
    let conn = rusqlite::Connection::open_in_memory().unwrap();
    crate::db::init_schema(&conn).unwrap();
    conn.execute(
        "INSERT INTO meshes (id,name,path) VALUES (920,'orphaned review','/tmp/orphaned-review')",
        [],
    )
    .unwrap();
    conn.execute("INSERT INTO autopilot_circuits (id,mesh_id,name,description,graph_json,is_preset)
        VALUES (921,920,'Continued review','Continue a failed review on its retained worktree','{}',0)", []).unwrap();
    conn.pragma_update(None, "foreign_keys", "OFF").unwrap();
    conn.execute("INSERT INTO autopilot_circuit_runs (id,circuit_id,mesh_id,trigger_identity,state,context_json)
        VALUES (922,999,920,'manual:orphaned-root','failed','{}')", []).unwrap();
    conn.execute("INSERT INTO autopilot_circuit_runs (id,circuit_id,mesh_id,trigger_identity,state,context_json)
        VALUES (923,921,920,'manual:orphaned-review','failed',?1)",
        [r#"{"recovery.from_run_id":"922"}"#]).unwrap();

    crate::db::migrations::evolve_to(crate::db::migrations::SCHEMA_VERSION, &conn).unwrap();
    crate::db::migrations::evolve_to(crate::db::migrations::SCHEMA_VERSION, &conn).unwrap();

    let circuit_id: i64 = conn
        .query_row(
            "SELECT circuit_id FROM autopilot_circuit_runs WHERE id=923",
            [],
            |row| row.get(0),
        )
        .unwrap();
    assert_eq!(
        circuit_id, 921,
        "the run stays on its legacy circuit when the original circuit row is gone"
    );
}

#[test]
fn v53_restores_mesh_custom_commands_as_an_empty_ordered_list() {
    let _db = crate::db::test_support::isolated();
    let conn = crate::db::write_conn();
    let unique = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap()
        .as_nanos();
    let mesh_name = format!("v53-{unique}");
    conn.execute(
        "INSERT INTO meshes (name, path) VALUES (?1, ?2)",
        rusqlite::params![&mesh_name, format!("/tmp/{mesh_name}")],
    )
    .expect("the fixture mesh");
    conn.execute("ALTER TABLE meshes DROP COLUMN custom_commands", [])
        .expect("simulating a v52 database requires dropping the column");

    crate::db::migrations::evolve_to(crate::db::migrations::SCHEMA_VERSION, &conn)
        .expect("the runner must restore the column");
    crate::db::migrations::evolve_to(crate::db::migrations::SCHEMA_VERSION, &conn)
        .expect("the migration is idempotent");

    let stored: String = conn
        .query_row(
            "SELECT custom_commands FROM meshes WHERE name = ?1",
            [&mesh_name],
            |row| row.get(0),
        )
        .expect("the upgraded database must expose the column");
    assert_eq!(stored, "[]");
}

#[test]
fn v57_marks_every_existing_mesh_as_not_temporary() {
    let conn = rusqlite::Connection::open_in_memory().unwrap();
    crate::db::init_schema(&conn).unwrap();
    conn.execute_batch(
        "INSERT INTO meshes (id, name, path) VALUES (1, 'API', 'C:/api');
         ALTER TABLE meshes DROP COLUMN temporary;
         UPDATE app_settings SET value = '56' WHERE key = 'schema_version';",
    )
    .unwrap();

    crate::db::init_schema(&conn).unwrap();
    crate::db::init_schema(&conn).unwrap();

    let mesh = crate::db::mesh::get_mesh_by_id_inner(&conn, 1).unwrap();
    assert_eq!((mesh.name.as_str(), mesh.temporary), ("API", false));
}

#[test]
fn v59_never_discards_an_existing_mesh_on_close() {
    let conn = rusqlite::Connection::open_in_memory().unwrap();
    crate::db::init_schema(&conn).unwrap();
    conn.execute_batch(
        "INSERT INTO meshes (id, name, path, temporary) VALUES (1, 'scratch', 'C:/s', 1);
         ALTER TABLE meshes DROP COLUMN discard_on_close;
         UPDATE app_settings SET value = '58' WHERE key = 'schema_version';",
    )
    .unwrap();

    crate::db::init_schema(&conn).unwrap();
    crate::db::init_schema(&conn).unwrap();

    let mesh = crate::db::mesh::get_mesh_by_id_inner(&conn, 1).unwrap();
    assert_eq!((mesh.temporary, mesh.discard_on_close), (true, false));
}

#[test]
fn v54_adds_node_usage_tables_and_backfills_current_sessions() {
    let conn = rusqlite::Connection::open_in_memory().unwrap();
    crate::db::init_schema(&conn).unwrap();
    conn.execute_batch(
        "INSERT INTO meshes (id, name, path) VALUES (1, 'API', 'C:/api');
         INSERT INTO agent_nodes (id, mesh_id, name, path, provider, cli_session_id)
             VALUES (10, 1, 'live', 'C:/api', 'codex', 'sess-live'),
                    (11, 1, 'fresh', 'C:/api', 'claude', NULL);
         DROP TRIGGER agent_node_sessions_on_insert;
         DROP TRIGGER agent_node_sessions_on_update;
         DROP TRIGGER agent_node_sessions_on_delete;
         DROP TABLE agent_node_sessions;
         DROP TABLE agent_node_usage_sources;
         DROP TABLE agent_node_usage_records;
         DROP TABLE agent_node_usage_removed_nodes;
         UPDATE app_settings SET value = '53' WHERE key = 'schema_version';",
    )
    .unwrap();

    crate::db::init_schema(&conn).unwrap();
    let snapshot = |conn: &rusqlite::Connection| -> Vec<(i64, String, i64, String)> {
        let mut stmt = conn
            .prepare(
                "SELECT node_id, session_id, mesh_id, provider FROM agent_node_sessions \
                 ORDER BY node_id, session_id",
            )
            .unwrap();
        stmt.query_map([], |row| {
            Ok((row.get(0)?, row.get(1)?, row.get(2)?, row.get(3)?))
        })
        .unwrap()
        .collect::<Result<_, _>>()
        .unwrap()
    };
    assert_eq!(
        snapshot(&conn),
        vec![(10, "sess-live".to_string(), 1, "codex".to_string())],
        "the current session is backfilled; a node without one adds nothing"
    );
    let version: String = conn
        .query_row(
            "SELECT value FROM app_settings WHERE key = 'schema_version'",
            [],
            |row| row.get(0),
        )
        .unwrap();
    assert_eq!(version, crate::db::migrations::SCHEMA_VERSION.to_string());
    for table in [
        "agent_node_usage_sources",
        "agent_node_usage_records",
        "agent_node_usage_removed_nodes",
    ] {
        let present: bool = conn
            .query_row(
                "SELECT COUNT(*) > 0 FROM sqlite_master WHERE type = 'table' AND name = ?1",
                [table],
                |row| row.get(0),
            )
            .unwrap();
        assert!(present, "{table} must exist after the upgrade");
    }

    conn.execute(
        "UPDATE agent_nodes SET cli_session_id = 'sess-next' WHERE id = 10",
        [],
    )
    .unwrap();
    let after_resume = snapshot(&conn);
    assert_eq!(after_resume.len(), 2);

    crate::db::init_schema(&conn).unwrap();
    assert_eq!(
        snapshot(&conn),
        after_resume,
        "a second initialisation changes nothing"
    );

    conn.execute("DELETE FROM agent_nodes WHERE id = 10", [])
        .unwrap();
    let removed: String = conn
        .query_row(
            "SELECT name FROM agent_node_usage_removed_nodes WHERE node_id = 10",
            [],
            |row| row.get(0),
        )
        .unwrap();
    assert_eq!(
        removed, "live",
        "a removed node keeps where its transcripts are"
    );
}

#[test]
fn v55_adds_worktree_environment_columns_with_empty_settings() {
    let _db = crate::db::test_support::isolated();
    let conn = crate::db::write_conn();
    conn.execute_batch(
        "INSERT INTO meshes (id, name, path) VALUES (9055, 'v55', 'C:/v55');
         INSERT INTO agent_nodes (id, mesh_id, name, path, provider, use_worktree, worktree_name)
             VALUES (9055, 9055, 'existing', 'C:/v55', 'claude', 1, 'existing');
         INSERT INTO warm_worktrees (id, mesh_id, path, preassigned_name, status)
             VALUES (9055, 9055, 'C:/v55/.worktrees/warm', 'warm', 'available');
         ALTER TABLE meshes DROP COLUMN worktree_environment;
         ALTER TABLE agent_nodes DROP COLUMN worktree_slot;
         ALTER TABLE agent_nodes DROP COLUMN worktree_setup_pending;
         ALTER TABLE warm_worktrees DROP COLUMN setup_fingerprint;",
    )
    .expect("a v54 database with a mesh, a node and a pool entry");

    crate::db::migrations::evolve_to(crate::db::migrations::SCHEMA_VERSION, &conn)
        .expect("the runner adds the columns");
    crate::db::migrations::evolve_to(crate::db::migrations::SCHEMA_VERSION, &conn)
        .expect("the migration is idempotent");

    let environment: String = conn
        .query_row(
            "SELECT worktree_environment FROM meshes WHERE id = 9055",
            [],
            |row| row.get(0),
        )
        .unwrap();
    assert_eq!(environment, "{}");
    let (slot, pending): (Option<i64>, i64) = conn
        .query_row(
            "SELECT worktree_slot, worktree_setup_pending FROM agent_nodes WHERE id = 9055",
            [],
            |row| Ok((row.get(0)?, row.get(1)?)),
        )
        .unwrap();
    assert_eq!(slot, None);
    assert_eq!(pending, 0, "an existing node must not owe a setup run");
    let fingerprint: Option<String> = conn
        .query_row(
            "SELECT setup_fingerprint FROM warm_worktrees WHERE id = 9055",
            [],
            |row| row.get(0),
        )
        .unwrap();
    assert_eq!(fingerprint, None);
    drop(conn);
    assert_eq!(
        crate::db::worktree_env::mesh_worktree_environment(9055).unwrap(),
        crate::models::WorktreeEnvironment::default()
    );
}

#[test]
fn v56_adds_an_empty_setup_proposal_to_existing_meshes() {
    let _db = crate::db::test_support::isolated();
    let conn = crate::db::write_conn();
    conn.execute_batch(
        "INSERT INTO meshes (id, name, path, build_command) VALUES (9056, 'v56', 'C:/v56', 'make');
         ALTER TABLE meshes DROP COLUMN setup_proposal;",
    )
    .expect("a v55 database with a configured mesh");

    crate::db::migrations::evolve_to(crate::db::migrations::SCHEMA_VERSION, &conn)
        .expect("the runner adds the column");
    crate::db::migrations::evolve_to(crate::db::migrations::SCHEMA_VERSION, &conn)
        .expect("the migration is idempotent");

    let (proposal, build): (String, String) = conn
        .query_row(
            "SELECT setup_proposal, build_command FROM meshes WHERE id = 9056",
            [],
            |row| Ok((row.get(0)?, row.get(1)?)),
        )
        .unwrap();
    assert_eq!(proposal, "");
    assert_eq!(build, "make", "existing settings survive");
    drop(conn);
    assert_eq!(crate::db::mesh_setup::setup_proposal(9056).unwrap(), None);
    assert_eq!(
        crate::db::get_mesh_by_id(9056)
            .unwrap()
            .build_command
            .as_deref(),
        Some("make")
    );
}

#[test]
fn v58_adds_a_nullable_reviewer_provider_to_existing_meshes() {
    let _db = crate::db::test_support::isolated();
    let conn = crate::db::write_conn();
    conn.execute_batch(
        "INSERT INTO meshes (id, name, path, build_command, default_provider)
             VALUES (9058, 'v58', 'C:/v58', 'make', 'codex');
         ALTER TABLE meshes DROP COLUMN reviewer_provider;",
    )
    .expect("a v57 database with a configured mesh and default provider");

    crate::db::migrations::evolve_to(crate::db::migrations::SCHEMA_VERSION, &conn)
        .expect("the runner adds the column");
    crate::db::migrations::evolve_to(crate::db::migrations::SCHEMA_VERSION, &conn)
        .expect("the migration is idempotent");

    let (reviewer, default, build): (Option<String>, Option<String>, String) = conn
        .query_row(
            "SELECT reviewer_provider, default_provider, build_command FROM meshes WHERE id = 9058",
            [],
            |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
        )
        .unwrap();
    assert_eq!(reviewer, None);
    assert_eq!(default.as_deref(), Some("codex"));
    assert_eq!(build, "make", "existing settings survive");
    drop(conn);
    let mesh = crate::db::get_mesh_by_id(9058).unwrap();
    assert_eq!(mesh.reviewer_provider, None);
    assert_eq!(mesh.default_provider.as_deref(), Some("codex"));
}

#[test]
fn a_database_without_the_mesh_room_gets_it_on_the_next_launch() {
    let conn = rusqlite::Connection::open_in_memory().unwrap();
    crate::db::init_schema(&conn).unwrap();
    conn.execute_batch(
        "INSERT INTO meshes (id, name, path) VALUES (9060, 'room', 'C:/room');
         DROP TABLE mesh_room_messages;",
    )
    .expect("a database from before the room existed");

    crate::db::init_schema(&conn).unwrap();

    let present = |kind: &str, name: &str| -> bool {
        conn.query_row(
            "SELECT COUNT(*) > 0 FROM sqlite_master WHERE type = ?1 AND name = ?2",
            [kind, name],
            |row| row.get(0),
        )
        .unwrap()
    };
    assert!(present("table", "mesh_room_messages"));
    assert!(present("index", "idx_mesh_room_messages_mesh_at"));
    let mesh: String = conn
        .query_row("SELECT name FROM meshes WHERE id = 9060", [], |row| {
            row.get(0)
        })
        .expect("the mesh the room belongs to survives the upgrade");
    assert_eq!(mesh, "room");

    conn.execute(
        "INSERT INTO mesh_room_messages (mesh_id, message_id, author, kind, text, at)
         VALUES (9060, 'kept', 'fix-login', 'node', 'Still here', 1)",
        [],
    )
    .unwrap();
    crate::db::init_schema(&conn).unwrap();
    let kept: i64 = conn
        .query_row(
            "SELECT COUNT(*) FROM mesh_room_messages WHERE message_id = 'kept'",
            [],
            |row| row.get(0),
        )
        .unwrap();
    assert_eq!(kept, 1, "a second initialisation changes nothing");
}

#[test]
fn a_database_without_relay_gets_it_on_the_next_launch() {
    let conn = rusqlite::Connection::open_in_memory().unwrap();
    crate::db::init_schema(&conn).unwrap();
    conn.execute_batch(
        "INSERT INTO meshes (id, name, path) VALUES (9061, 'relay', 'C:/relay');
         INSERT INTO mesh_room_messages (mesh_id, message_id, author, kind, text, at)
         VALUES (9061, 'said', 'fix-login', 'node', 'Before Relay', 1);
         DROP TABLE relay_messages;
         DROP TABLE relay_read_cursors;",
    )
    .expect("a database from before Relay existed");

    crate::db::init_schema(&conn).unwrap();

    let present = |kind: &str, name: &str| -> bool {
        conn.query_row(
            "SELECT COUNT(*) > 0 FROM sqlite_master WHERE type = ?1 AND name = ?2",
            [kind, name],
            |row| row.get(0),
        )
        .unwrap()
    };
    assert!(present("table", "relay_messages"));
    assert!(present("table", "relay_read_cursors"));
    assert!(present("index", "idx_relay_messages_at"));
    assert!(present("index", "idx_relay_messages_open"));
    let said: i64 = conn
        .query_row(
            "SELECT COUNT(*) FROM mesh_room_messages WHERE mesh_id = 9061",
            [],
            |row| row.get(0),
        )
        .unwrap();
    assert_eq!(said, 1, "the Channel record survives the upgrade");

    conn.execute_batch(
        "INSERT INTO relay_messages (message_id, category, mesh_id, author, kind, text, at)
         VALUES ('kept', 'pr_merged', 9061, 'fix-login', 'node', 'Merged', 2);
         INSERT INTO relay_read_cursors (scope, read_at) VALUES ('relay', 2);",
    )
    .unwrap();
    crate::db::init_schema(&conn).unwrap();
    let kept: i64 = conn
        .query_row(
            "SELECT (SELECT COUNT(*) FROM relay_messages WHERE message_id = 'kept')
                  + (SELECT COUNT(*) FROM relay_read_cursors WHERE scope = 'relay')",
            [],
            |row| row.get(0),
        )
        .unwrap();
    assert_eq!(kept, 2, "a second initialisation changes nothing");
}

#[test]
fn a_relay_from_before_issue_rows_gains_the_column_and_keeps_its_messages() {
    let conn = rusqlite::Connection::open_in_memory().unwrap();
    crate::db::init_schema(&conn).unwrap();
    conn.execute_batch(
        "ALTER TABLE relay_messages DROP COLUMN issue;
         INSERT INTO relay_messages (message_id, category, author, kind, text, at)
         VALUES ('kept', 'pr_merged', 'fix-login', 'node', 'Merged', 2);",
    )
    .expect("a Relay from before issue rows existed");

    for _ in 0..2 {
        crate::db::init_schema(&conn).unwrap();
        let kept: (String, Option<String>) = conn
            .query_row("SELECT message_id, issue FROM relay_messages", [], |row| {
                Ok((row.get(0)?, row.get(1)?))
            })
            .unwrap();
        assert_eq!(kept, ("kept".to_string(), None));
    }
}

#[test]
fn a_room_from_before_action_cards_gains_the_column_and_keeps_its_messages() {
    let conn = rusqlite::Connection::open_in_memory().unwrap();
    crate::db::init_schema(&conn).unwrap();
    conn.execute_batch(
        "DROP TABLE mesh_room_messages;
         CREATE TABLE mesh_room_messages (
             id INTEGER PRIMARY KEY AUTOINCREMENT,
             mesh_id INTEGER NOT NULL,
             message_id TEXT NOT NULL,
             author TEXT NOT NULL,
             kind TEXT NOT NULL,
             text TEXT NOT NULL,
             at INTEGER NOT NULL,
             node_id INTEGER,
             recipient TEXT,
             recipient_node_id INTEGER,
             receipt TEXT,
             event TEXT,
             status TEXT,
             choices TEXT,
             request_key TEXT,
             pr TEXT,
             circuit TEXT,
             UNIQUE (mesh_id, message_id)
         );
         INSERT INTO mesh_room_messages (mesh_id, message_id, author, kind, text, at)
         VALUES (9061, 'kept', 'fix-login', 'node', 'Still here', 1);",
    )
    .expect("a room table from before action cards");

    crate::db::init_schema(&conn).unwrap();
    crate::db::init_schema(&conn).unwrap();

    let columns: i64 = conn
        .query_row(
            "SELECT COUNT(*) FROM pragma_table_info('mesh_room_messages') WHERE name = 'action'",
            [],
            |row| row.get(0),
        )
        .unwrap();
    assert_eq!(columns, 1, "added once, and a second launch adds nothing");
    let kept = crate::db::mesh_room::list_room_messages_inner(&conn, 9061).unwrap();
    assert_eq!(kept.len(), 1);
    assert_eq!(kept[0].text, "Still here");
    assert_eq!(kept[0].action, None);
}
