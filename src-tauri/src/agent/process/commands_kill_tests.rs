use super::*;

fn node_with(provider: &str) -> i64 {
    let mesh = crate::db::create_mesh(&format!("kill-{provider}"), "/tmp/bm-kill").unwrap();
    let node = crate::db::create_agent_node(crate::db::NewAgentNode {
        mesh_id: mesh.id,
        name: provider,
        path: "/tmp/bm-kill",
        branch: "main",
        env: crate::models::EnvType::Windows,
        provider,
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
    crate::db::update_agent_node_status(node.id, crate::models::SessionStatus::Running).unwrap();
    node.id
}

#[test]
fn a_killed_freebuff_node_waits_for_the_person() {
    let _db = crate::db::test_support::isolated();
    let freebuff = node_with("freebuff");
    let codex = node_with("codex");

    kill_agent_blocking(freebuff).unwrap();
    kill_agent_blocking(codex).unwrap();

    let status = |id| crate::db::get_agent_node_by_id(id).unwrap().status;
    assert_eq!(
        status(freebuff),
        crate::models::SessionStatus::Suspended,
        "an idle Freebuff node would be started again by its terminal's auto-spawn"
    );
    assert_eq!(status(codex), crate::models::SessionStatus::Idle);
}
