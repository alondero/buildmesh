use super::*;

fn record_scan(conn: &Connection, scan: &SourceScan, cutoff: i64) -> SqlResult<()> {
    record_source_scans_inner(conn, std::slice::from_ref(scan), cutoff)
}

fn source_states_of(conn: &Connection, node_id: i64) -> SqlResult<HashMap<String, SourceState>> {
    Ok(source_states_for_nodes_inner(conn, &[node_id])?
        .remove(&node_id)
        .unwrap_or_default())
}

fn db() -> Connection {
    let conn = Connection::open_in_memory().unwrap();
    crate::db::init_schema(&conn).unwrap();
    conn.execute(
        "INSERT INTO meshes (id, name, path) VALUES (1, 'API', 'C:/api'), (2, 'Web', 'C:/web')",
        [],
    )
    .unwrap();
    conn
}

fn insert_node(conn: &Connection, mesh_id: i64, session: Option<&str>) -> i64 {
    conn.execute(
        "INSERT INTO agent_nodes (mesh_id, name, path, provider, cli_session_id) \
         VALUES (?1, 'node', 'C:/api', 'claude', ?2)",
        params![mesh_id, session],
    )
    .unwrap();
    conn.last_insert_rowid()
}

fn session_ids(conn: &Connection, node_id: i64) -> Vec<String> {
    sessions_for_nodes_inner(conn, &[node_id])
        .unwrap()
        .into_iter()
        .map(|session| session.session_id)
        .collect()
}

fn row(key: &str, at: i64, subagent: bool, input: i64, output: i64) -> UsageRow {
    UsageRow {
        key: key.into(),
        occurred_at: at,
        subagent,
        input,
        output,
        cache_read: 100,
        cache_write: 10,
        reasoning: 0,
    }
}

fn scan(node_id: i64, session: &str, path: &str, rows: Vec<UsageRow>) -> SourceScan {
    SourceScan {
        node_id,
        mesh_id: 1,
        session_id: session.into(),
        source_path: path.into(),
        state: SourceState {
            scanned_len: 42,
            scanned_mtime_ms: 7,
            resume_state: None,
        },
        rows,
        context: None,
        model: None,
    }
}

#[test]
fn every_session_a_node_holds_is_recorded_whichever_writer_sets_it() {
    let conn = db();
    let node = insert_node(&conn, 1, Some("first"));
    conn.execute(
        "UPDATE agent_nodes SET cli_session_id = 'second' WHERE id = ?1",
        [node],
    )
    .unwrap();
    crate::db::clear_cli_session_id_inner(&conn, node).unwrap();
    conn.execute(
        "UPDATE agent_nodes SET cli_session_id = '' WHERE id = ?1",
        [node],
    )
    .unwrap();
    conn.execute(
        "UPDATE agent_nodes SET cli_session_id = 'third' WHERE id = ?1",
        [node],
    )
    .unwrap();
    conn.execute(
        "UPDATE agent_nodes SET cli_session_id = 'first' WHERE id = ?1",
        [node],
    )
    .unwrap();

    let mut ids = session_ids(&conn, node);
    ids.sort();
    assert_eq!(ids, vec!["first", "second", "third"]);
    let sessions = sessions_for_nodes_inner(&conn, &[node]).unwrap();
    assert!(sessions
        .iter()
        .all(|s| s.mesh_id == 1 && s.provider == "claude"));
}

#[test]
fn a_node_without_a_session_records_nothing() {
    let conn = db();
    let node = insert_node(&conn, 1, None);
    assert!(session_ids(&conn, node).is_empty());
}

#[test]
fn a_request_read_twice_or_mid_stream_is_counted_once_with_its_final_counters() {
    let conn = db();
    let node = insert_node(&conn, 1, Some("s1"));
    record_scan(
        &conn,
        &scan(
            node,
            "s1",
            "/t/s1.jsonl",
            vec![row("claude:msg_1", 1_000, false, 5, 1)],
        ),
        0,
    )
    .unwrap();
    record_scan(
        &conn,
        &scan(
            node,
            "s1",
            "/t/s1.jsonl",
            vec![row("claude:msg_1", 1_000, false, 5, 400)],
        ),
        0,
    )
    .unwrap();
    record_scan(
        &conn,
        &scan(
            node,
            "s2",
            "/t/s2.jsonl",
            vec![row("claude:msg_1", 1_000, true, 5, 400)],
        ),
        0,
    )
    .unwrap();

    let counts = counts_by_node_inner(&conn, &[node], 0).unwrap();
    let node_counts = &counts[&node];
    assert_eq!(node_counts.totals.requests, 1);
    assert_eq!(node_counts.totals.output_tokens, 400);
    assert_eq!(node_counts.totals.total_tokens, 5 + 400 + 100 + 10);
    assert_eq!(node_counts.subagent.requests, 1);
    assert_eq!(node_counts.last_observed_at, Some(1_000));
}

#[test]
fn counts_split_subagents_filter_by_period_and_skip_rows_outside_retention() {
    let conn = db();
    let node = insert_node(&conn, 1, Some("s1"));
    let other = insert_node(&conn, 1, Some("s9"));
    record_scan(
        &conn,
        &scan(
            node,
            "s1",
            "/t/s1.jsonl",
            vec![
                row("a", 50, false, 1, 1),
                row("b", 1_000, false, 10, 20),
                row("c", 2_000, false, 30, 40),
                row("d", 3_000, true, 50, 60),
            ],
        ),
        100,
    )
    .unwrap();

    let all = counts_by_node_inner(&conn, &[node, other], 0).unwrap();
    assert_eq!(all[&node].totals.requests, 3);
    assert!(
        !all.contains_key(&other),
        "no requests means no entry, not zero"
    );

    let period = counts_by_node_inner(&conn, &[node], 1_500).unwrap();
    let counts = &period[&node];
    assert_eq!(counts.totals.requests, 2);
    assert_eq!(counts.totals.input_tokens, 80);
    assert_eq!(counts.totals.output_tokens, 100);
    assert_eq!(counts.subagent.requests, 1);
    assert_eq!(counts.subagent.input_tokens, 50);
    assert_eq!(counts.last_observed_at, Some(3_000));

    prune_expired_inner(&conn, 2_500).unwrap();
    let pruned = counts_by_node_inner(&conn, &[node], 0).unwrap();
    assert_eq!(pruned[&node].totals.requests, 1);
}

#[test]
fn the_read_offset_is_stored_and_a_chunk_without_context_keeps_the_last_reading() {
    let conn = db();
    let node = insert_node(&conn, 1, Some("s1"));
    let mut first = scan(node, "s1", "/t/s1.jsonl", Vec::new());
    first.context = Some(ContextRow {
        used_tokens: 9_000,
        window_tokens: Some(200_000),
        observed_at: Some(10),
    });
    first.model = Some("claude-opus-5-5".into());
    record_scan(&conn, &first, 0).unwrap();

    let mut second = scan(node, "s1", "/t/s1.jsonl", Vec::new());
    second.state = SourceState {
        scanned_len: 99,
        scanned_mtime_ms: 8,
        resume_state: Some("1:2:3:4".into()),
    };
    record_scan(&conn, &second, 0).unwrap();

    let states = source_states_of(&conn, node).unwrap();
    assert_eq!(states["/t/s1.jsonl"], second.state);
    let (context, model) = session_context_inner(&conn, node, "s1").unwrap();
    assert_eq!(
        context,
        Some(ObservedContextUse {
            used_tokens: 9_000,
            window_tokens: Some(200_000),
            observed_at: Some(10),
        })
    );
    assert_eq!(model.as_deref(), Some("claude-opus-5-5"));
    assert_eq!(
        session_context_inner(&conn, node, "other").unwrap(),
        (None, None)
    );
}

#[test]
fn a_removed_node_keeps_where_its_transcripts_are_and_stays_with_its_mesh() {
    let conn = db();
    let kept = insert_node(&conn, 1, Some("kept"));
    let removed = insert_node(&conn, 1, Some("gone"));
    let never_ran = insert_node(&conn, 1, None);
    let elsewhere = insert_node(&conn, 2, Some("web"));
    conn.execute(
        "UPDATE agent_nodes SET env = 'wsl', use_worktree = 1, worktree_name = 'feat', \
         worktree_path = ' /wt/feat ', project_scope = 'pkg', name = 'Gone' WHERE id = ?1",
        [removed],
    )
    .unwrap();
    conn.execute(
        "DELETE FROM agent_nodes WHERE id IN (?1, ?2, ?3)",
        [removed, never_ran, elsewhere],
    )
    .unwrap();

    let listed = removed_nodes_for_mesh_inner(&conn, 1).unwrap();
    assert_eq!(
        listed.len(),
        1,
        "a node that never held a session leaves nothing"
    );
    assert_eq!(listed[0].node_id, removed);
    assert!(listed[0].removed_at.is_some());
    let node = listed[0].node.as_ref().expect("snapshot taken on delete");
    assert_eq!(node.name, "Gone");
    assert_eq!(node.mesh_id, 1);
    assert_eq!(node.env, EnvType::Wsl);
    assert!(node.use_worktree);
    assert_eq!(node.worktree_name.as_deref(), Some("feat"));
    assert_eq!(node.worktree_path.as_deref(), Some("/wt/feat"));
    assert_eq!(node.project_scope.as_deref(), Some("pkg"));
    assert_eq!(
        removed_nodes_for_mesh_inner(&conn, 2).unwrap()[0].node_id,
        elsewhere
    );
    assert_eq!(session_ids(&conn, kept), vec!["kept"]);
}

#[test]
fn expiry_drops_old_requests_and_a_removed_nodes_bookkeeping_but_never_a_live_session() {
    let conn = db();
    let live = insert_node(&conn, 1, Some("old"));
    conn.execute(
        "UPDATE agent_nodes SET cli_session_id = 'current' WHERE id = ?1",
        [live],
    )
    .unwrap();
    let removed = insert_node(&conn, 1, Some("gone"));
    let recently_removed = insert_node(&conn, 1, Some("recent"));
    conn.execute(
        "DELETE FROM agent_nodes WHERE id IN (?1, ?2)",
        [removed, recently_removed],
    )
    .unwrap();
    for (node, session, path) in [
        (live, "old", "/t/old.jsonl"),
        (live, "current", "/t/current.jsonl"),
        (removed, "gone", "/t/gone.jsonl"),
        (recently_removed, "recent", "/t/recent.jsonl"),
    ] {
        let rows = vec![row(session, 10, false, 1, 1)];
        record_scan(&conn, &scan(node, session, path, rows), 0).unwrap();
    }
    conn.execute("UPDATE agent_node_sessions SET first_seen_at = 0", [])
        .unwrap();
    conn.execute(
        "UPDATE agent_node_usage_removed_nodes SET removed_at = 0 WHERE node_id = ?1",
        [removed],
    )
    .unwrap();

    prune_expired_inner(&conn, 1_000).unwrap();

    assert!(counts_by_node_inner(&conn, &[live, removed], 0)
        .unwrap()
        .is_empty());
    assert_eq!(
        session_ids(&conn, live),
        vec!["current", "old"],
        "a live node's sessions wait for the transcript check"
    );
    assert!(session_ids(&conn, removed).is_empty());
    assert!(source_states_of(&conn, removed).unwrap().is_empty());
    assert_eq!(
        session_ids(&conn, recently_removed),
        vec!["recent"],
        "a node removed inside the period may still have unread usage"
    );
    let left: Vec<i64> = removed_nodes_for_mesh_inner(&conn, 1)
        .unwrap()
        .into_iter()
        .map(|entry| entry.node_id)
        .collect();
    assert_eq!(left, vec![recently_removed]);
}

#[test]
fn stale_candidates_are_old_unheld_sessions_without_requests_and_go_with_their_sources() {
    let conn = db();
    let node = insert_node(&conn, 1, Some("read"));
    for session in ["unread", "counted", "current"] {
        conn.execute(
            "UPDATE agent_nodes SET cli_session_id = ?1 WHERE id = ?2",
            params![session, node],
        )
        .unwrap();
    }
    record_scan(&conn, &scan(node, "read", "/t/read.jsonl", Vec::new()), 0).unwrap();
    record_scan(
        &conn,
        &scan(node, "read", "/t/read/subagents/a.jsonl", Vec::new()),
        0,
    )
    .unwrap();
    record_scan(
        &conn,
        &scan(
            node,
            "counted",
            "/t/counted.jsonl",
            vec![row("c", 5_000, false, 1, 1)],
        ),
        0,
    )
    .unwrap();
    conn.execute("UPDATE agent_node_sessions SET first_seen_at = 0", [])
        .unwrap();

    let candidates = stale_session_candidates_inner(&conn, 1_000).unwrap();
    assert_eq!(
        candidates,
        vec![
            StaleSession {
                node_id: node,
                session_id: "read".into(),
                provider: "claude".into(),
                node_provider: "claude".into(),
                sources: vec!["/t/read.jsonl".into(), "/t/read/subagents/a.jsonl".into()],
            },
            StaleSession {
                node_id: node,
                session_id: "unread".into(),
                provider: "claude".into(),
                node_provider: "claude".into(),
                sources: Vec::new(),
            },
        ]
    );

    delete_sessions_inner(
        &conn,
        &[
            (node, "read".into()),
            (node, "current".into()),
            (node, "counted".into()),
        ],
    )
    .unwrap();
    assert_eq!(
        session_ids(&conn, node),
        vec!["counted", "current", "unread"],
        "a session resumed or counted since it was chosen stays"
    );
    assert_eq!(
        source_states_of(&conn, node)
            .unwrap()
            .keys()
            .collect::<Vec<_>>(),
        vec!["/t/counted.jsonl"]
    );
}

#[test]
fn a_session_records_the_harness_the_node_was_launched_with() {
    let conn = db();
    let launched = r#"{"id":"c","name":"Codex fast","resolved":{"harness":{"id":"work","name":"Work","harness":"codex"}}}"#;
    for (id, provider, configuration, session) in [
        (1, "cursor", Some(launched), "s-launched"),
        (2, "anthropic", Some("not json"), "s-malformed"),
        (
            3,
            "anthropic",
            Some(r#"{"id":"c","resolved":null}"#),
            "s-unresolved",
        ),
        (4, "anthropic", None, "s-plain"),
    ] {
        conn.execute(
            "INSERT INTO agent_nodes (id, mesh_id, name, path, provider, spawn_configuration) \
             VALUES (?1, 1, 'node', 'C:/api', ?2, ?3)",
            params![id, provider, configuration],
        )
        .unwrap();
        conn.execute(
            "UPDATE agent_nodes SET cli_session_id = ?1 WHERE id = ?2",
            params![session, id],
        )
        .unwrap();
    }
    let providers: Vec<(String, String)> = sessions_for_nodes_inner(&conn, &[1, 2, 3, 4])
        .unwrap()
        .into_iter()
        .map(|session| (session.session_id, session.provider))
        .collect();
    assert_eq!(
        providers,
        vec![
            ("s-launched".into(), "codex".into()),
            ("s-malformed".into(), "anthropic".into()),
            ("s-unresolved".into(), "anthropic".into()),
            ("s-plain".into(), "anthropic".into()),
        ]
    );
}

#[test]
fn a_circuit_run_counts_its_nodes_requests_only_while_it_ran_and_in_the_period() {
    let conn = db();
    let start = 1_767_225_600_i64;
    let a = insert_node(&conn, 1, Some("a"));
    let b = insert_node(&conn, 1, Some("b"));
    let idle = insert_node(&conn, 1, Some("idle"));
    let web = insert_node(&conn, 2, Some("web"));
    conn.execute_batch(
        "INSERT INTO autopilot_circuits (id, mesh_id, name) VALUES (1, 1, 'Fix issues'), (2, 2, 'Web');",
    )
    .unwrap();
    for (run, circuit, mesh, state, created, updated, nodes) in [
        (1, 1, 1, "completed", start, start + 1_000, vec![a, b]),
        (2, 1, 1, "running", start + 2_000, start + 2_000, vec![a]),
        (3, 2, 2, "running", start, start, vec![web]),
        (4, 1, 1, "failed", start + 3_000, start + 3_100, vec![idle]),
    ] {
        conn.execute(
            "INSERT INTO autopilot_circuit_runs (id, circuit_id, mesh_id, trigger_identity, state, \
             created_at, updated_at) \
             VALUES (?1, ?2, ?3, ?1, ?4, datetime(?5, 'unixepoch'), datetime(?6, 'unixepoch'))",
            params![run, circuit, mesh, state, created, updated],
        )
        .unwrap();
        for (step, node) in nodes.iter().enumerate() {
            conn.execute(
                "INSERT INTO autopilot_circuit_run_steps (run_id, node_id, agent_node_id) \
                 VALUES (?1, ?2, ?3)",
                params![run, format!("step-{step}"), node],
            )
            .unwrap();
        }
    }
    let record = |node: i64, session: &str, key: &str, at: i64| {
        record_scan(
            &conn,
            &scan(
                node,
                session,
                &format!("/t/{key}"),
                vec![row(key, at, false, 5, 7)],
            ),
            0,
        )
        .unwrap();
    };
    record(a, "a", "before", start - 10);
    record(a, "a", "in-run-1", start + 10);
    record(b, "b", "in-run-1-b", start + 500);
    record(b, "b", "after-run-1", start + 5_000);
    record(a, "a", "in-run-2", start + 2_500);
    record(web, "web", "other-mesh", start + 10);

    let runs = circuit_run_counts_inner(&conn, 1, 0, start + 10_000).unwrap();
    let summary: Vec<(i64, i64, u32, Option<i64>)> = runs
        .iter()
        .map(|run| (run.run_id, run.totals.requests, run.nodes, run.ended_at))
        .collect();
    assert_eq!(
        summary,
        vec![(2, 1, 1, None), (1, 2, 2, Some(start + 1_000))],
        "newest first; a run with no counted requests is not listed"
    );
    assert_eq!(runs[1].circuit_name, "Fix issues");
    assert_eq!(runs[1].totals.input_tokens, 10);
    assert_eq!(runs[1].totals.total_tokens, 2 * (5 + 7 + 100 + 10));

    let recent = circuit_run_counts_inner(&conn, 1, start + 600, start + 10_000).unwrap();
    assert_eq!(
        recent.iter().map(|run| run.run_id).collect::<Vec<_>>(),
        vec![2],
        "requests before the period are not counted"
    );
}

fn plan(conn: &Connection, sql: &str, params: impl rusqlite::Params) -> Vec<String> {
    conn.prepare(&format!("EXPLAIN QUERY PLAN {sql}"))
        .unwrap()
        .query_map(params, |row| row.get::<_, String>(3))
        .unwrap()
        .collect::<SqlResult<Vec<String>>>()
        .unwrap()
}

#[test]
fn the_removed_node_read_seeks_the_mesh_session_index_instead_of_scanning_sessions() {
    let conn = db();
    let plan = plan(&conn, REMOVED_NODES_FOR_MESH_SQL, params![1_i64]);
    assert!(
        plan.iter()
            .any(|line| line.contains("idx_agent_node_sessions_mesh")),
        "removed_nodes_for_mesh must seek idx_agent_node_sessions_mesh, got: {plan:?}"
    );
    assert!(
        !plan.iter().any(|line| line.contains("SCAN")),
        "removed_nodes_for_mesh must not scan a table, got: {plan:?}"
    );
}

#[test]
fn the_run_count_read_deduplicates_only_the_meshs_steps() {
    let conn = db();
    let plan = plan(
        &conn,
        CIRCUIT_RUN_COUNTS_SQL,
        params![1_i64, 0_i64, 9_999_999_999_i64, RUN_LIMIT as i64],
    );
    assert!(
        plan.iter()
            .any(|line| line.contains("idx_circuit_steps_run")),
        "the members CTE must walk the mesh's runs into their steps, got: {plan:?}"
    );
    assert!(
        !plan
            .iter()
            .any(|line| line.contains("SCAN autopilot_circuit_run_steps")),
        "the members CTE must not scan every step row, got: {plan:?}"
    );
}

#[test]
fn source_states_are_read_for_every_listed_node_in_one_map() {
    let conn = db();
    let a = insert_node(&conn, 1, Some("a"));
    let b = insert_node(&conn, 1, Some("b"));
    let idle = insert_node(&conn, 1, Some("idle"));
    record_scan(&conn, &scan(a, "a", "/t/a.jsonl", Vec::new()), 0).unwrap();
    record_scan(
        &conn,
        &scan(a, "a", "/t/a/subagents/x.jsonl", Vec::new()),
        0,
    )
    .unwrap();
    record_scan(&conn, &scan(b, "b", "/t/b.jsonl", Vec::new()), 0).unwrap();

    let states = source_states_for_nodes_inner(&conn, &[a, b, idle]).unwrap();
    assert_eq!(states.len(), 2, "a node with no stored source is absent");
    assert_eq!(
        states[&a].keys().cloned().collect::<Vec<_>>().len(),
        2,
        "both of this node's sources come back"
    );
    assert!(states[&b].contains_key("/t/b.jsonl"));
    assert_eq!(source_states_of(&conn, a).unwrap(), states[&a]);
    assert!(source_states_for_nodes_inner(&conn, &[])
        .unwrap()
        .is_empty());
}

#[test]
fn every_source_scan_of_a_node_is_written_together() {
    let conn = db();
    let node = insert_node(&conn, 1, Some("s1"));
    let mut main = scan(
        node,
        "s1",
        "/t/s1.jsonl",
        vec![row("a", 1_000, false, 5, 1)],
    );
    main.context = Some(ContextRow {
        used_tokens: 10,
        window_tokens: Some(100),
        observed_at: Some(1),
    });
    let sub = scan(
        node,
        "s1",
        "/t/s1/subagents/x.jsonl",
        vec![row("b", 2_000, true, 7, 2)],
    );

    record_source_scans_inner(&conn, &[main, sub], 0).unwrap();

    let counts = counts_by_node_inner(&conn, &[node], 0).unwrap();
    assert_eq!(counts[&node].totals.requests, 2);
    assert_eq!(counts[&node].subagent.requests, 1);
    assert_eq!(
        source_states_of(&conn, node).unwrap().len(),
        2,
        "both sources carry their read offset"
    );
    record_source_scans_inner(&conn, &[], 0).unwrap();
}
