use super::*;

#[test]
fn capture_window_extends_past_the_fast_retries() {
    let total_ms: u64 =
        RETRY_DELAYS_MS.iter().sum::<u64>() + EXTENDED_POLL_DELAY_MS * EXTENDED_POLL_COUNT as u64;
    assert!(
        total_ms >= 240_000,
        "capture must outlast a slow first flush; got {total_ms} ms"
    );
    assert!(
        total_ms <= 360_000,
        "the capture window must stay bounded; got {total_ms} ms"
    );
}

#[test]
fn capture_attempt_reports_already_stored_when_identity_present() {
    let _db = crate::db::test_support::isolated();
    let root = tempfile::tempdir().unwrap();
    let mesh =
        crate::db::create_mesh("cline-capture-test", &root.path().to_string_lossy()).unwrap();
    let node = crate::db::create_agent_node(crate::db::NewAgentNode {
        mesh_id: mesh.id,
        name: "cline-node",
        path: &root.path().to_string_lossy(),
        branch: "main",
        env: crate::models::EnvType::Windows,
        provider: "cline",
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
    assert!(
        crate::db::set_cli_session_id_if_missing(node.id, "1789757012702_7of3e").unwrap(),
        "another path stores its identity first"
    );
    let missing_store = root.path().join("missing-sessions.db");
    let attempt =
        capture_attempt(node.id, &missing_store, &root.path().to_string_lossy(), 0).unwrap();
    assert!(
        matches!(attempt, CaptureAttempt::AlreadyStored),
        "a stored identity must complete the attempt, got {attempt:?}"
    );
}

#[test]
fn capture_attempt_stores_the_scanned_id_when_nothing_is_stored_yet() {
    let _db = crate::db::test_support::isolated();
    let root = tempfile::tempdir().unwrap();
    let mesh =
        crate::db::create_mesh("cline-capture-test", &root.path().to_string_lossy()).unwrap();
    let node = crate::db::create_agent_node(crate::db::NewAgentNode {
        mesh_id: mesh.id,
        name: "cline-node",
        path: &root.path().to_string_lossy(),
        branch: "main",
        env: crate::models::EnvType::Windows,
        provider: "cline",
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
    let db_path = root.path().join("sessions.db");
    {
        let conn = rusqlite::Connection::open(&db_path).unwrap();
        conn.execute_batch(
            "CREATE TABLE sessions (session_id TEXT PRIMARY KEY, cwd TEXT NOT NULL, interactive INTEGER NOT NULL)",
        )
        .unwrap();
        conn.execute(
            "INSERT INTO sessions (session_id, cwd, interactive) VALUES ('1789757012702_7of3e', ?1, 1)",
            rusqlite::params![root.path().to_string_lossy().to_string()],
        )
        .unwrap();
    }
    let attempt = capture_attempt(node.id, &db_path, &root.path().to_string_lossy(), 0).unwrap();
    assert_eq!(
        attempt,
        CaptureAttempt::Stored("1789757012702_7of3e".to_string())
    );
    assert_eq!(
        crate::db::get_agent_node_by_id(node.id)
            .unwrap()
            .cli_session_id
            .as_deref(),
        Some("1789757012702_7of3e")
    );
}
