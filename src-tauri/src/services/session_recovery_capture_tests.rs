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
