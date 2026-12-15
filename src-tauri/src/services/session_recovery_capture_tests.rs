use super::*;

#[tokio::test]
async fn identity_visibility_reports_an_identity_stored_by_another_path() {
    let _db = crate::db::test_support::isolated();
    let root = tempfile::tempdir().unwrap();
    let mesh =
        crate::db::create_mesh("capture-visibility", &root.path().to_string_lossy()).unwrap();
    let node = crate::db::create_agent_node(crate::db::NewAgentNode {
        mesh_id: mesh.id,
        name: "visibility-node",
        path: &root.path().to_string_lossy(),
        branch: "main",
        env: crate::models::EnvType::Windows,
        provider: "devin",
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
        !identity_already_stored(node.id).await,
        "a fresh node has no stored identity yet"
    );
    assert!(
        crate::db::set_cli_session_id_if_missing(node.id, "webhook-slug").unwrap(),
        "the other authoritative path stores its identity"
    );
    assert!(
        identity_already_stored(node.id).await,
        "the stored identity must be visible to the capture completion check"
    );
}

#[test]
fn legacy_generation_accepts_the_single_candidate_in_window() {
    assert_eq!(
        select_recovery_identity(vec![("only".into(), 10_005)], 10_000, false),
        Some("only".into())
    );
}

#[tokio::test]
async fn missing_session_start_is_recoverable_not_a_sqlite_error_on_startup_path() {
    let _db = crate::db::test_support::isolated();
    let root = tempfile::tempdir().unwrap();
    let mesh =
        crate::db::create_mesh("missing-generation", &root.path().to_string_lossy()).unwrap();
    let node = crate::db::create_agent_node(crate::db::NewAgentNode {
        mesh_id: mesh.id,
        name: "legacy-node",
        path: &root.path().to_string_lossy(),
        branch: "main",
        env: crate::models::EnvType::Windows,
        provider: "anthropic",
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
    crate::db::write_conn()
        .execute(
            "UPDATE agent_nodes SET status = 'suspended' WHERE id = ?1",
            rusqlite::params![node.id],
        )
        .unwrap();

    assert_eq!(
        crate::db::session_started_at_ms(node.id).unwrap(),
        None,
        "a NULL session_started_at is the legacy/missing-generation state, \
         not a read failure"
    );
    assert!(
        !recover_suspended_node(node.clone()).await.unwrap(),
        "with no recoverable candidate, startup recovery completes without \
         writing an identity"
    );
    let stored = crate::db::get_agent_node_by_id(node.id).unwrap();
    assert_eq!(stored.status, crate::models::SessionStatus::Suspended);
    assert!(stored
        .cli_session_id
        .as_deref()
        .unwrap_or_default()
        .is_empty());
}

#[tokio::test]
async fn valid_session_start_reads_back_and_startup_recovery_completes() {
    let _db = crate::db::test_support::isolated();
    let root = tempfile::tempdir().unwrap();
    let mesh = crate::db::create_mesh("valid-generation", &root.path().to_string_lossy()).unwrap();
    let node = crate::db::create_agent_node(crate::db::NewAgentNode {
        mesh_id: mesh.id,
        name: "recorded-node",
        path: &root.path().to_string_lossy(),
        branch: "main",
        env: crate::models::EnvType::Windows,
        provider: "anthropic",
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
    crate::db::write_conn()
        .execute(
            "UPDATE agent_nodes SET status = 'suspended', session_started_at = 1234 WHERE id = ?1",
            rusqlite::params![node.id],
        )
        .unwrap();

    assert_eq!(
        crate::db::session_started_at_ms(node.id).unwrap(),
        Some(1234),
        "a recorded generation reads back unchanged"
    );
    assert_eq!(
        crate::db::session_started_at_ms(node.id + 999_999).unwrap(),
        None,
        "a missing row is absence (`None`), never a type error"
    );
    assert!(
        !recover_suspended_node(node).await.unwrap(),
        "startup recovery completes for a valid-generation node"
    );
}

#[test]
fn startup_recovers_the_identity_of_a_harness_a_person_resumes() {
    let descriptor = |provider: crate::models::Provider| provider.adapter().descriptor();
    assert!(recovers_identity_at_startup(descriptor(
        crate::models::Provider::from_db_str("freebuff")
    )));
    assert!(recovers_identity_at_startup(descriptor(
        crate::models::Provider::from_db_str("codex")
    )));
    assert!(!recovers_identity_at_startup(descriptor(
        crate::models::Provider::from_db_str("dsh")
    )));
}
