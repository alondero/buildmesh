use super::*;

fn request(id: i64, body: &str) -> ParsedRequest {
    ParsedRequest::test_post(&format!("/api/nodes/{id}/rename"), body.as_bytes())
        .with_ids(Some(id), None)
}

fn restart_request(id: i64) -> ParsedRequest {
    ParsedRequest::test_post(&format!("/api/nodes/{id}/restart"), b"{}").with_ids(Some(id), None)
}

fn make_node(mesh_id: i64, name: &str, provider: &str) -> crate::models::AgentNode {
    db::create_agent_node(db::NewAgentNode {
        mesh_id,
        name,
        path: "/tmp/mobile-controls",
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
    .unwrap()
}

fn body_text(response: &Response) -> String {
    String::from_utf8_lossy(response.body()).to_string()
}

#[tokio::test]
async fn rename_validates_with_the_desktop_sentences_and_returns_the_updated_node() {
    let _db = db::test_support::isolated();
    let mesh = db::create_mesh("rename-mesh", "/tmp/mobile-controls").unwrap();
    let node = make_node(mesh.id, "Old name", "claude");

    assert_eq!(
        rename(&request(0, r#"{"name":"New name"}"#))
            .await
            .status_code(),
        400
    );
    assert_eq!(
        rename(&request(node.id, "not json")).await.status_code(),
        400
    );

    let empty = rename(&request(node.id, r#"{"name":"   "}"#)).await;
    assert_eq!(empty.status_code(), 400);
    assert!(
        body_text(&empty).contains("name cannot be empty"),
        "expected the desktop validation sentence; got: {}",
        body_text(&empty)
    );

    let long = format!(r#"{{"name":"{}"}}"#, "x".repeat(81));
    let too_long = rename(&request(node.id, &long)).await;
    assert_eq!(too_long.status_code(), 400);
    assert!(
        body_text(&too_long).contains("name too long (max 80 chars)"),
        "expected the desktop validation sentence; got: {}",
        body_text(&too_long)
    );

    let renamed = rename(&request(node.id, r#"{"name":"  New name  "}"#)).await;
    assert_eq!(renamed.status_code(), 200);
    let parsed: serde_json::Value =
        serde_json::from_str(&body_text(&renamed)).expect("rename returns the updated node");
    assert_eq!(parsed["name"], "New name");
    assert_eq!(parsed["id"], node.id);
    assert_eq!(
        db::get_agent_node_by_id(node.id).unwrap().name,
        "New name",
        "the trimmed name is persisted"
    );

    let missing = rename(&request(9_999_999, r#"{"name":"Any"}"#)).await;
    assert_eq!(missing.status_code(), 404);
    assert!(body_text(&missing).contains("Node not found"));
}

#[tokio::test]
async fn restart_refuses_non_resumable_harnesses_with_the_desktop_sentence() {
    let _db = db::test_support::isolated();
    let mesh = db::create_mesh("restart-mesh", "/tmp/mobile-controls").unwrap();
    let terminal = make_node(mesh.id, "Terminal node", "terminal");

    assert_eq!(restart(&restart_request(0)).await.status_code(), 400);

    let missing = restart(&restart_request(9_999_999)).await;
    assert_eq!(missing.status_code(), 404);
    assert!(body_text(&missing).contains("Node not found"));

    let refused = restart(&restart_request(terminal.id)).await;
    assert_eq!(refused.status_code(), 409);
    assert!(
        body_text(&refused).contains("Terminal cannot resume an archived conversation."),
        "expected the desktop sentence; got: {}",
        body_text(&refused)
    );

    let unknown = make_node(mesh.id, "Future node", "harness-from-the-future");
    let refused = restart(&restart_request(unknown.id)).await;
    assert_eq!(refused.status_code(), 409);
    assert!(
        body_text(&refused).contains("does not know which agent harness"),
        "expected the desktop sentence; got: {}",
        body_text(&refused)
    );

    let claude = make_node(mesh.id, "Claude node", "claude");
    let unready = restart(&restart_request(claude.id)).await;
    assert_eq!(unready.status_code(), 503);
    assert!(body_text(&unready).contains("App not ready"));
}

#[tokio::test]
async fn restart_reports_a_failed_node_read_as_unavailable() {
    let _db = db::test_support::isolated();
    db::write_conn()
        .execute_batch("DROP TABLE agent_nodes")
        .unwrap();
    assert_eq!(restart(&restart_request(1)).await.status_code(), 503);
}
