use super::*;
use crate::db;

fn node(provider: &str) -> i64 {
    let root = tempfile::tempdir().unwrap();
    let path = root.path().to_string_lossy().to_string();
    let mesh = db::create_mesh(provider, &path).unwrap();
    db::create_agent_node(db::NewAgentNode {
        mesh_id: mesh.id,
        name: "node",
        path: &path,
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
    .id
}

fn get(id: i64, query: &str) -> ParsedRequest {
    ParsedRequest::test_get(&format!("/api/nodes/{id}/uplink{query}")).with_ids(Some(id), None)
}

fn post(id: i64, body: serde_json::Value) -> ParsedRequest {
    let mut request = ParsedRequest::test_get(&format!("/api/nodes/{id}/uplink/prompts"))
        .with_ids(Some(id), None);
    request.body = body.to_string().into_bytes();
    request
}

fn json(response: &Response) -> serde_json::Value {
    serde_json::from_slice(response.body()).unwrap()
}

#[tokio::test]
async fn an_uplink_answers_its_tier_and_why_it_has_no_entries() {
    let _db = db::test_support::isolated();
    let terminal = json(&read(&get(node("terminal"), "")).await);
    assert_eq!(terminal["structured_chat"], "none");
    assert_eq!(terminal["unavailable"], "unsupported");

    let claude = json(&read(&get(node("anthropic"), "?turns=10")).await);
    assert_eq!(claude["structured_chat"], "projected");
    assert_eq!(claude["unavailable"], "no_session");
    assert_eq!(claude["read_only"], serde_json::Value::Null);

    let freebuff = json(&read(&get(node("freebuff"), "")).await);
    assert!(freebuff["read_only"].as_str().unwrap().contains("Freebuff"));
}

#[tokio::test]
async fn missing_malformed_and_failed_reads_are_told_apart() {
    let _db = db::test_support::isolated();
    assert_eq!(read(&get(4242, "")).await.status_code(), 404);
    assert_eq!(read(&get(4242, "?turns=many")).await.status_code(), 400);
    db::write_conn()
        .execute_batch("DROP TABLE agent_nodes")
        .unwrap();
    assert_eq!(read(&get(4242, "")).await.status_code(), 503);
}

#[tokio::test]
async fn files_of_a_missing_node_are_404() {
    let _db = db::test_support::isolated();
    let request =
        ParsedRequest::test_get("/api/nodes/4242/uplink/files?q=app").with_ids(Some(4242), None);
    assert_eq!(files(&request).await.status_code(), 404);
}

#[tokio::test]
async fn a_prompt_is_refused_before_anything_is_written() {
    let _db = db::test_support::isolated();
    let id = node("anthropic");
    for body in [
        serde_json::json!({"text": "  ", "key": "k1"}),
        serde_json::json!({"text": "hello", "key": " "}),
        serde_json::json!({"text": "x".repeat(node_uplink::MAX_PROMPT_BYTES + 1), "key": "k2"}),
        serde_json::json!({"text": "hello"}),
    ] {
        assert_eq!(prompt(&post(id, body)).await.status_code(), 400);
    }
    let response = prompt(&post(id, serde_json::json!({"text": "hello", "key": "k3"}))).await;
    assert_eq!(response.status_code(), 409);
    assert!(json(&response)["error"]
        .as_str()
        .unwrap()
        .contains("not running"));
}

#[tokio::test]
async fn commands_come_from_the_folder_of_the_node_that_is_asked() {
    let _db = db::test_support::isolated();
    let id = node("opencode");
    let path = db::get_agent_node_by_id(id).unwrap().path;
    let skill = std::path::Path::new(&path).join(".opencode/skills/check-it");
    std::fs::create_dir_all(&skill).unwrap();
    std::fs::write(skill.join("SKILL.md"), "---\ndescription: Checks it\n---\n").unwrap();

    let found = json(&commands(&get(id, "/commands")).await);
    std::fs::remove_dir_all(&path).unwrap();

    assert_eq!(found["reported"], false);
    assert_eq!(found["menu_keys"], "/");
    let listed = found["commands"]
        .as_array()
        .unwrap()
        .iter()
        .find(|command| command["name"] == "check-it")
        .unwrap();
    assert_eq!(listed["insert"], "/check-it");
    assert_eq!(listed["origin"], "project");

    let missing = commands(&get(4242, "/commands")).await;
    assert_eq!(missing.status_code(), 404);
}
