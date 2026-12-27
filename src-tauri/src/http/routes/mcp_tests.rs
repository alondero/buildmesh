use super::*;
use crate::http::router::{dispatch, DispatchResult};

struct Tokens {
    read: String,
    drive: String,
    root: String,
}

fn enable_coordinator() -> Tokens {
    crate::db::set_coordinator_api_enabled(true).unwrap();
    crate::db::set_coordinator_drive_enabled(true).unwrap();
    let read = crate::db::generate_coordinator_read_token().unwrap();
    let drive = crate::db::generate_coordinator_drive_token().unwrap();
    let root = {
        let conn = crate::db::write_conn();
        crate::db::get_or_create_root_token_inner(&conn).unwrap()
    };
    Tokens { read, drive, root }
}

async fn send(method: &str, path: &str, token: Option<&str>, extra: &str, body: &[u8]) -> Response {
    let mut req = if method == "GET" {
        ParsedRequest::test_get(path)
    } else {
        ParsedRequest::test_post(path, body)
    };
    let auth = token
        .map(|token| format!("Authorization: Bearer {token}\r\n"))
        .unwrap_or_default();
    req.headers = format!(
        "Host: localhost\r\nContent-Length: {}\r\n{auth}{extra}",
        body.len()
    );
    match dispatch(req).await {
        DispatchResult::Http(response) => response,
        DispatchResult::Upgrade(_) => panic!("unexpected upgrade"),
    }
}

async fn rpc(token: &str, message: Value) -> Response {
    send(
        "POST",
        "/mcp",
        Some(token),
        "",
        message.to_string().as_bytes(),
    )
    .await
}

fn json_body(response: &Response) -> Value {
    serde_json::from_slice(response.body()).unwrap_or_else(|error| {
        panic!(
            "expected a JSON body, got {:?}: {error}",
            String::from_utf8_lossy(response.body())
        )
    })
}

async fn call(token: &str, name: &str, arguments: Value) -> Value {
    let response = rpc(
        token,
        json!({
            "jsonrpc": "2.0",
            "id": 7,
            "method": "tools/call",
            "params": { "name": name, "arguments": arguments }
        }),
    )
    .await;
    assert_eq!(response.status, "200 OK");
    let body = json_body(&response);
    assert_eq!(body["id"], 7);
    body["result"].clone()
}

fn result_text(result: &Value) -> String {
    result["content"][0]["text"].as_str().unwrap().to_string()
}

fn result_json(result: &Value) -> Value {
    serde_json::from_str(&result_text(result)).unwrap()
}

fn tool_names(response: &Response) -> Vec<String> {
    json_body(response)["result"]["tools"]
        .as_array()
        .unwrap()
        .iter()
        .map(|tool| tool["name"].as_str().unwrap().to_string())
        .collect()
}

fn seed_terminal_node(name: &str) -> crate::models::AgentNode {
    let mesh = crate::db::create_mesh(&format!("mesh-{name}"), "/tmp/bm-3081-mcp").unwrap();
    crate::db::create_agent_node(crate::db::NewAgentNode {
        mesh_id: mesh.id,
        name,
        path: "/tmp/bm-3081-mcp",
        branch: "main",
        env: crate::models::EnvType::Windows,
        provider: "terminal",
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

fn count(table: &str) -> i64 {
    crate::db::write_conn()
        .query_row(&format!("SELECT COUNT(*) FROM {table}"), [], |row| {
            row.get(0)
        })
        .unwrap()
}

#[tokio::test]
async fn the_endpoint_belongs_to_the_coordinator_surface_only() {
    let _db = crate::db::test_support::isolated();
    let tokens = enable_coordinator();
    let ping = json!({ "jsonrpc": "2.0", "id": 1, "method": "ping" }).to_string();

    let anonymous = send("POST", "/mcp", None, "", ping.as_bytes()).await;
    assert_eq!(anonymous.status_code(), 401);
    let admin = send("POST", "/mcp", Some(&tokens.root), "", ping.as_bytes()).await;
    assert_eq!(admin.status_code(), 403);
    for token in [&tokens.read, &tokens.drive] {
        let response = send("POST", "/mcp", Some(token), "", ping.as_bytes()).await;
        assert_eq!(response.status, "200 OK");
        assert_eq!(json_body(&response)["result"], json!({}));
    }

    let stream = send("GET", "/mcp", Some(&tokens.read), "", b"").await;
    assert_eq!(stream.status_code(), 405);
    assert_eq!(stream.header("Allow"), Some("POST"));
    assert_eq!(send("GET", "/mcp", None, "", b"").await.status_code(), 401);
}

#[tokio::test]
async fn a_disabled_coordinator_api_rejects_the_endpoint() {
    let _db = crate::db::test_support::isolated();
    let tokens = enable_coordinator();
    crate::db::set_coordinator_api_enabled(false).unwrap();
    let ping = json!({ "jsonrpc": "2.0", "id": 1, "method": "ping" });
    assert_eq!(rpc(&tokens.read, ping.clone()).await.status_code(), 401);
    assert_eq!(rpc(&tokens.drive, ping).await.status_code(), 401);
}

#[tokio::test]
async fn initialize_negotiates_a_supported_protocol_version() {
    let _db = crate::db::test_support::isolated();
    let tokens = enable_coordinator();
    let initialize = |version: &str| {
        json!({
            "jsonrpc": "2.0",
            "id": "init",
            "method": "initialize",
            "params": {
                "protocolVersion": version,
                "capabilities": {},
                "clientInfo": { "name": "test", "version": "1" }
            }
        })
    };

    let accepted = json_body(&rpc(&tokens.read, initialize("2025-06-18")).await);
    assert_eq!(accepted["id"], "init");
    assert_eq!(accepted["result"]["protocolVersion"], "2025-06-18");
    assert_eq!(
        accepted["result"]["capabilities"]["tools"]["listChanged"],
        false
    );
    assert_eq!(accepted["result"]["serverInfo"]["name"], SERVER_NAME);

    let countered = json_body(&rpc(&tokens.read, initialize("1999-01-01")).await);
    assert_eq!(
        countered["result"]["protocolVersion"],
        SUPPORTED_PROTOCOL_VERSIONS[0]
    );
}

#[tokio::test]
async fn transport_and_protocol_errors_are_json_rpc_errors() {
    let _db = crate::db::test_support::isolated();
    let tokens = enable_coordinator();

    let notification = rpc(
        &tokens.read,
        json!({ "jsonrpc": "2.0", "method": "notifications/initialized" }),
    )
    .await;
    assert_eq!(notification.status, "202 Accepted");
    assert!(notification.body().is_empty());

    let malformed = send("POST", "/mcp", Some(&tokens.read), "", b"{not json").await;
    assert_eq!(malformed.status_code(), 400);
    assert_eq!(json_body(&malformed)["error"]["code"], PARSE_ERROR);

    let batch = rpc(
        &tokens.read,
        json!([{ "jsonrpc": "2.0", "id": 1, "method": "ping" }]),
    )
    .await;
    assert_eq!(batch.status_code(), 400);
    assert_eq!(json_body(&batch)["error"]["code"], INVALID_REQUEST);

    let unknown = json_body(
        &rpc(
            &tokens.read,
            json!({ "jsonrpc": "2.0", "id": 2, "method": "resources/list" }),
        )
        .await,
    );
    assert_eq!(unknown["id"], 2);
    assert_eq!(unknown["error"]["code"], METHOD_NOT_FOUND);

    let no_tool = json_body(
        &rpc(
            &tokens.read,
            json!({
                "jsonrpc": "2.0",
                "id": 3,
                "method": "tools/call",
                "params": { "name": "delete_everything", "arguments": {} }
            }),
        )
        .await,
    );
    assert_eq!(no_tool["error"]["code"], INVALID_PARAMS);

    for message in [
        json!({ "jsonrpc": "2.0", "id": null, "method": "ping" }),
        json!({ "id": 5, "method": "ping" }),
    ] {
        let invalid = rpc(&tokens.read, message).await;
        assert_eq!(invalid.status_code(), 400);
        assert_eq!(json_body(&invalid)["error"]["code"], INVALID_REQUEST);
    }

    let old_version = send(
        "POST",
        "/mcp",
        Some(&tokens.read),
        "MCP-Protocol-Version: 2024-01-01\r\n",
        json!({ "jsonrpc": "2.0", "id": 4, "method": "ping" })
            .to_string()
            .as_bytes(),
    )
    .await;
    assert_eq!(old_version.status_code(), 400);
}

#[tokio::test]
async fn tools_list_offers_drive_tools_only_to_a_drive_token() {
    let _db = crate::db::test_support::isolated();
    let tokens = enable_coordinator();
    let list = json!({ "jsonrpc": "2.0", "id": 1, "method": "tools/list" });

    let read = tool_names(&rpc(&tokens.read, list.clone()).await);
    assert_eq!(
        read,
        [
            "list_nodes",
            "get_node",
            "get_node_log",
            "get_node_report",
            "get_node_changes",
            "get_node_overlap",
            "list_circuit_runs",
            "list_issues",
            "get_issue",
            "list_pull_requests",
            "get_pull_request",
            "get_machine_load",
            "get_usage_limits",
            "list_launch_configurations",
            "list_meshes"
        ]
    );

    let drive = tool_names(&rpc(&tokens.drive, list).await);
    assert_eq!(drive.len(), read.len() + 2);
    assert!(drive.contains(&"spawn_node".to_string()));
    assert!(drive.contains(&"send_prompt".to_string()));
}

#[tokio::test]
async fn a_read_token_reads_mesh_work_and_an_unknown_target_is_an_error_result() {
    let _db = crate::db::test_support::isolated();
    let tokens = enable_coordinator();
    let node = seed_terminal_node("worker");

    let runs = call(
        &tokens.read,
        "list_circuit_runs",
        json!({ "mesh_id": node.mesh_id }),
    )
    .await;
    assert_eq!(runs["isError"], false, "{runs}");
    assert_eq!(result_json(&runs)["mesh_id"], node.mesh_id);
    let report = call(
        &tokens.read,
        "get_node_report",
        json!({ "node_id": node.id }),
    )
    .await;
    assert_eq!(report["isError"], false);
    assert!(result_json(&report)["last_message"].is_null());
    let load = call(&tokens.read, "get_machine_load", json!({})).await;
    assert_eq!(load["isError"], false);
    assert!(!result_text(&load).contains("history"));

    let usage = call(&tokens.read, "get_usage_limits", json!({})).await;
    assert_eq!(usage["isError"], true);
    assert!(result_text(&usage).contains("Desktop is not ready"));

    let gone = node.id + 1_000;
    for (name, arguments, expected) in [
        (
            "get_node_report",
            json!({ "node_id": gone }),
            "does not exist",
        ),
        (
            "get_node_changes",
            json!({ "node_id": gone }),
            "does not exist",
        ),
        (
            "get_node_overlap",
            json!({ "mesh_id": gone }),
            "does not exist",
        ),
        (
            "list_circuit_runs",
            json!({ "mesh_id": gone }),
            "does not exist",
        ),
        ("list_issues", json!({ "mesh_id": gone }), "does not exist"),
        (
            "get_issue",
            json!({ "mesh_id": gone, "number": 1 }),
            "does not exist",
        ),
        (
            "list_pull_requests",
            json!({ "mesh_id": gone }),
            "does not exist",
        ),
        (
            "get_pull_request",
            json!({ "mesh_id": gone, "number": 1 }),
            "does not exist",
        ),
        (
            "get_issue",
            json!({ "mesh_id": node.mesh_id }),
            "number must be",
        ),
        (
            "list_issues",
            json!({ "mesh_id": node.mesh_id, "state": "merged" }),
            "state must be",
        ),
        (
            "list_issues",
            json!({ "mesh_id": node.mesh_id, "limit": 0 }),
            "limit must be",
        ),
        (
            "get_node_changes",
            json!({ "node_id": node.id, "path": 3 }),
            "path must be",
        ),
    ] {
        let refused = call(&tokens.read, name, arguments.clone()).await;
        assert_eq!(refused["isError"], true, "{name} {arguments}");
        assert!(
            result_text(&refused).contains(expected),
            "{name} {arguments}: {}",
            result_text(&refused)
        );
    }
}

#[tokio::test]
async fn read_tools_answer_what_the_http_routes_answer() {
    let _db = crate::db::test_support::isolated();
    let tokens = enable_coordinator();
    let node = seed_terminal_node("reader");

    let http_nodes = send("GET", "/nodes", Some(&tokens.read), "", b"").await;
    assert_eq!(http_nodes.status, "200 OK");
    let listed = call(&tokens.read, "list_nodes", json!({})).await;
    assert_eq!(listed["isError"], false);
    assert_eq!(
        result_json(&listed),
        json_body(&http_nodes),
        "list_nodes must be the GET /nodes digest list"
    );

    let one = call(&tokens.read, "get_node", json!({ "node_id": node.id })).await;
    assert_eq!(one["isError"], false);
    assert_eq!(result_json(&one), json_body(&http_nodes)[0]);

    let log = call(
        &tokens.read,
        "get_node_log",
        json!({ "node_id": node.id, "tail": 3 }),
    )
    .await;
    assert_eq!(log["isError"], false);
    let http_log = send(
        "GET",
        &format!("/nodes/{}/log?tail=3", node.id),
        Some(&tokens.read),
        "",
        b"",
    )
    .await;
    assert_eq!(result_json(&log), json_body(&http_log));
    assert_eq!(result_json(&log)["status"], "unavailable");

    let http_meshes = send("GET", "/meshes", Some(&tokens.read), "", b"").await;
    assert_eq!(http_meshes.status, "200 OK");
    let meshes = call(&tokens.read, "list_meshes", json!({})).await;
    assert_eq!(result_json(&meshes), json_body(&http_meshes));
    assert_eq!(
        result_json(&meshes),
        json!([{ "id": node.mesh_id, "name": "mesh-reader" }]),
        "a Coordinator sees only a mesh's id and name"
    );
}

#[tokio::test]
async fn a_missing_node_is_an_error_result_not_an_empty_success() {
    let _db = crate::db::test_support::isolated();
    let tokens = enable_coordinator();

    let missing = call(&tokens.read, "get_node", json!({ "node_id": 987_654 })).await;
    assert_eq!(missing["isError"], true);
    assert_eq!(result_json(&missing)["http_status"], 404);

    let bad_argument = call(&tokens.read, "get_node", json!({ "node_id": "seven" })).await;
    assert_eq!(bad_argument["isError"], true);
    assert!(result_text(&bad_argument).contains("node_id must be an integer"));
}

#[tokio::test]
async fn a_failed_inventory_read_is_unavailable_not_an_empty_fleet() {
    let _db = crate::db::test_support::isolated();
    let tokens = enable_coordinator();
    crate::db::write_conn()
        .execute_batch("DROP TABLE agent_nodes;")
        .unwrap();

    let listed = call(&tokens.read, "list_nodes", json!({})).await;
    assert_eq!(listed["isError"], true);
    assert_eq!(result_json(&listed)["http_status"], 503);
}

#[tokio::test]
async fn a_read_token_cannot_drive_through_mcp() {
    let _db = crate::db::test_support::isolated();
    let tokens = enable_coordinator();
    let node = seed_terminal_node("guarded");
    let nodes_before = count("agent_nodes");

    let prompt = call(
        &tokens.read,
        "send_prompt",
        json!({ "node_id": node.id, "prompt": "hello", "idempotency_key": "k-1" }),
    )
    .await;
    assert_eq!(prompt["isError"], true);
    assert!(result_text(&prompt).contains("forbidden"));
    assert_eq!(count("coordinator_drive_prompts"), 0);

    let spawn = call(
        &tokens.read,
        "spawn_node",
        json!({
            "mesh_id": node.mesh_id,
            "configuration_id": "launch/terminal",
            "operation_key": "op-1"
        }),
    )
    .await;
    assert_eq!(spawn["isError"], true);
    assert!(result_text(&spawn).contains("forbidden"));
    assert_eq!(count("agent_nodes"), nodes_before);
}

#[tokio::test]
async fn drive_tools_reach_the_drive_cores() {
    let _serial = crate::db::test_support::shared_global_db();
    let tokens = enable_coordinator();
    let nodes_before = count("agent_nodes");

    let unknown = call(
        &tokens.drive,
        "send_prompt",
        json!({ "node_id": 987_654_321, "prompt": "hello", "idempotency_key": "k-2" }),
    )
    .await;
    assert_eq!(unknown["isError"], true);
    assert_eq!(result_json(&unknown)["http_status"], 404);

    let empty_prompt = call(
        &tokens.drive,
        "send_prompt",
        json!({ "node_id": 1, "prompt": "  ", "idempotency_key": "k-3" }),
    )
    .await;
    assert_eq!(empty_prompt["isError"], true);
    assert_eq!(result_json(&empty_prompt)["http_status"], 400);

    let no_key = call(
        &tokens.drive,
        "spawn_node",
        json!({ "mesh_id": 1, "configuration_id": "launch/terminal" }),
    )
    .await;
    assert_eq!(no_key["isError"], true);
    assert!(result_text(&no_key).contains("operation_key"));

    let row_id = crate::agent::provider_menu::available_providers()
        .into_iter()
        .find(|row| row.configuration.is_none())
        .map(|row| row.id)
        .expect("the menu has a harness default row");
    let bad_mesh = call(
        &tokens.drive,
        "spawn_node",
        json!({ "mesh_id": "one", "configuration_id": row_id, "operation_key": "op-2" }),
    )
    .await;
    assert_eq!(bad_mesh["isError"], true);
    assert_eq!(result_json(&bad_mesh)["http_status"], 400);
    assert_eq!(count("agent_nodes"), nodes_before);
}

#[test]
fn a_retryable_failure_keeps_its_retry_hint() {
    let response = Response::json("409 Conflict", r#"{"error":"in_progress"}"#)
        .with_header("Retry-After", "1");
    let result = tool_result(&response);
    assert_eq!(result["isError"], true);
    let detail = result_json(&result);
    assert_eq!(detail["http_status"], 409);
    assert_eq!(detail["error"], "in_progress");
    assert_eq!(detail["retry_after_seconds"], 1);
}

#[test]
fn a_partial_spawn_outcome_is_not_an_error() {
    let response = Response::json("207 Multi-Status", r#"{"outcome":"start_failed"}"#);
    let result = tool_result(&response);
    assert_eq!(result["isError"], false);
    assert_eq!(result_json(&result)["outcome"], "start_failed");
}

#[test]
fn a_menu_row_becomes_the_launch_fields_the_phone_sends() {
    let native = crate::agent::provider_menu::available_providers()
        .into_iter()
        .find(|row| row.configuration.is_none())
        .expect("the menu has a harness default row");
    let mut saved = native.clone();
    saved.id = "launch/reviewer".to_string();
    saved.configuration = Some(
        crate::preferences::spawn_configurations::SpawnConfiguration {
            id: "launch/reviewer".to_string(),
            name: "Reviewer".to_string(),
            spawn_option_id: native.id.clone(),
            ..Default::default()
        },
    );
    let menu = [native.clone(), saved];

    assert_eq!(
        launch_fields(&menu, &native.id),
        Some(LaunchFields {
            provider: native.id.clone(),
            configuration_id: None,
        })
    );
    assert_eq!(
        launch_fields(&menu, "launch/reviewer"),
        Some(LaunchFields {
            provider: native.id.clone(),
            configuration_id: Some("launch/reviewer".to_string()),
        })
    );
    assert_eq!(launch_fields(&menu, "launch/missing"), None);
}

#[tokio::test]
async fn spawn_node_sends_a_default_menu_row_as_the_phone_does() {
    let _serial = crate::db::test_support::shared_global_db();
    let tokens = enable_coordinator();
    let mesh = crate::db::create_mesh(
        &format!("spawn-{}", std::process::id()),
        "/tmp/bm-3081-spawn",
    )
    .unwrap();
    let row_id = crate::agent::provider_menu::available_providers()
        .into_iter()
        .find(|row| row.configuration.is_none())
        .map(|row| row.id)
        .expect("the menu has a harness default row");

    let arguments = json!({
        "mesh_id": mesh.id,
        "configuration_id": row_id,
        "operation_key": " op-default ",
        "prompt": "fix the build",
        "login_id": "work",
    });
    let body = spawn_body(arguments.as_object().unwrap()).await.unwrap();
    let body: Value = serde_json::from_slice(&body).unwrap();
    assert_eq!(
        body,
        json!({
            "mesh_id": mesh.id,
            "provider": row_id,
            "operation_key": "op-default",
            "prompt": "fix the build",
            "login_id": "work",
        }),
        "a harness default row is sent as its provider, never as a saved configuration id"
    );
    let parsed: crate::http::routes::nodes::CreateNodeRequest =
        serde_json::from_value(body).expect("the create route accepts the body");
    assert_eq!(parsed.configuration_id, None);

    let unknown = call(
        &tokens.drive,
        "spawn_node",
        json!({ "mesh_id": mesh.id, "configuration_id": "launch/missing", "operation_key": "op-x" }),
    )
    .await;
    assert_eq!(unknown["isError"], true);
    assert!(result_text(&unknown).contains("list_launch_configurations"));
}

#[tokio::test]
async fn a_disabled_drive_switch_turns_the_drive_token_away() {
    let _db = crate::db::test_support::isolated();
    let tokens = enable_coordinator();
    crate::db::set_coordinator_drive_enabled(false).unwrap();
    let list = json!({ "jsonrpc": "2.0", "id": 1, "method": "tools/list" });
    assert_eq!(rpc(&tokens.drive, list.clone()).await.status_code(), 401);
    let read = tool_names(&rpc(&tokens.read, list).await);
    assert!(!read.contains(&"send_prompt".to_string()));
}

#[tokio::test]
async fn an_agent_cannot_start_a_freebuff_session() {
    let _serial = crate::db::test_support::shared_global_db();
    let tokens = enable_coordinator();
    let mesh = crate::db::create_mesh(
        &format!("freebuff-agent-{}", std::process::id()),
        "/tmp/bm-freebuff-agent",
    )
    .unwrap();
    let nodes_before = count("agent_nodes");

    let body =
        json!({ "mesh_id": mesh.id, "provider": "freebuff", "operation_key": "op-freebuff" })
            .to_string();
    let response = send(
        "POST",
        "/nodes/create",
        Some(&tokens.drive),
        "",
        body.as_bytes(),
    )
    .await;
    assert_eq!(response.status_code(), 403);
    assert!(String::from_utf8_lossy(response.body()).contains("Freebuff"));
    assert_eq!(count("agent_nodes"), nodes_before);
}

fn seed_setup_node(node_id: i64) -> (i64, String) {
    let mesh = crate::db::create_mesh(
        &format!("setup-{node_id}"),
        &format!("C:/bm-mesh-setup-{node_id}"),
    )
    .unwrap();
    crate::db::write_conn()
        .execute(
            "INSERT INTO agent_nodes (id, mesh_id, name, path, provider, use_worktree, status)
             VALUES (?1, ?2, 'setup', ?3, 'anthropic', 0, 'idle')",
            rusqlite::params![node_id, mesh.id, mesh.path],
        )
        .unwrap();
    let token = mesh_setup::grants::arm(mesh_setup::grants::Grant {
        mesh_id: mesh.id,
        node_id,
    });
    (mesh.id, token)
}

#[tokio::test]
async fn a_setup_token_reaches_only_the_mcp_endpoint_even_with_the_coordinator_off() {
    let _db = crate::db::test_support::isolated();
    let (_, token) = seed_setup_node(760_001);
    let ping = json!({ "jsonrpc": "2.0", "id": 1, "method": "ping" });
    let response = rpc(&token, ping).await;
    assert_eq!(response.status, "200 OK");

    assert_eq!(
        send("GET", "/nodes", Some(&token), "", b"")
            .await
            .status_code(),
        403
    );
    assert_eq!(
        send("GET", "/meshes", Some(&token), "", b"")
            .await
            .status_code(),
        403
    );
    assert_eq!(
        send("POST", "/api/nodes/create", Some(&token), "", b"{}")
            .await
            .status_code(),
        403
    );
    mesh_setup::grants::revoke(760_001);
    let revoked = json!({ "jsonrpc": "2.0", "id": 1, "method": "ping" });
    assert_eq!(rpc(&token, revoked).await.status_code(), 401);
}

#[tokio::test]
async fn a_setup_token_lists_and_calls_only_the_setup_tools() {
    let _db = crate::db::test_support::isolated();
    let tokens = enable_coordinator();
    let (mesh_id, token) = seed_setup_node(760_002);
    let list = json!({ "jsonrpc": "2.0", "id": 1, "method": "tools/list" });
    assert_eq!(
        tool_names(&rpc(&token, list.clone()).await),
        ["get_mesh_setup", "propose_mesh_setup"]
    );
    for coordinator in [&tokens.read, &tokens.drive] {
        let names = tool_names(&rpc(coordinator, list.clone()).await);
        assert!(
            !names.iter().any(|name| name.contains("mesh_setup")),
            "{names:?}"
        );
    }

    let initialize = rpc(
        &token,
        json!({ "jsonrpc": "2.0", "id": 1, "method": "initialize", "params": {} }),
    )
    .await;
    let info = json_body(&initialize)["result"].clone();
    assert_eq!(info["serverInfo"]["name"], "buildmesh-mesh-setup");
    assert!(info["instructions"]
        .as_str()
        .unwrap()
        .contains("get_mesh_setup"));

    let nodes = call(&token, "list_nodes", json!({})).await;
    assert_eq!(nodes["isError"], true);
    assert!(result_text(&nodes).contains("forbidden"));
    let from_coordinator = call(&tokens.drive, "get_mesh_setup", json!({})).await;
    assert_eq!(from_coordinator["isError"], true);
    assert!(result_text(&from_coordinator).contains("Mesh Setup node"));

    let setup = call(&token, "get_mesh_setup", json!({})).await;
    assert_eq!(setup["isError"], false, "{}", result_text(&setup));
    let setup = result_json(&setup);
    assert_eq!(setup["mesh"]["id"], mesh_id);
    let settings: Vec<&str> = setup["settings"]
        .as_array()
        .unwrap()
        .iter()
        .map(|setting| setting["setting"].as_str().unwrap())
        .collect();
    assert!(settings.contains(&"build_command"));
    assert!(settings.contains(&"worktree_environment"));
    assert!(!settings.contains(&"sandbox"));
    let build = setup["settings"]
        .as_array()
        .unwrap()
        .iter()
        .find(|setting| setting["setting"] == "build_command")
        .unwrap();
    assert_eq!(build["current"], Value::Null);
    assert!(!build["description"].as_str().unwrap().is_empty());
    assert!(build["value_schema"].is_object());
    assert!(setup["detected"]["unavailable"]
        .as_str()
        .unwrap()
        .contains("cannot be read"));
    assert_eq!(setup["pending_proposal"], Value::Null);
}

#[tokio::test]
async fn propose_mesh_setup_saves_a_proposal_without_changing_a_setting() {
    let _db = crate::db::test_support::isolated();
    let (mesh_id, token) = seed_setup_node(760_003);
    let invalid = call(
        &token,
        "propose_mesh_setup",
        json!({ "summary": "x", "changes": [{ "setting": "pre_spawn_pool_size", "value": 40, "reason": "fast" }] }),
    )
    .await;
    assert_eq!(invalid["isError"], true);
    assert!(result_text(&invalid).contains("between 0 and 5"));
    assert_eq!(mesh_setup::review(mesh_id).unwrap(), None);

    let saved = call(
        &token,
        "propose_mesh_setup",
        json!({
            "summary": "Rust workspace",
            "changes": [
                { "setting": "build_command", "value": "cargo build", "reason": "Cargo.toml" },
                { "setting": "use_worktree", "value": true, "reason": "already on" }
            ]
        }),
    )
    .await;
    assert_eq!(saved["isError"], false, "{}", result_text(&saved));
    let saved = result_json(&saved);
    assert_eq!(saved["saved"], json!(["build_command"]));
    assert_eq!(saved["unchanged"], json!(["use_worktree"]));
    let review = mesh_setup::review(mesh_id).unwrap().expect("pending");
    assert_eq!(review.node_id, Some(760_003));
    assert_eq!(
        crate::db::get_mesh_by_id(mesh_id).unwrap().build_command,
        None
    );
}

#[tokio::test]
async fn the_setup_agent_is_told_it_cannot_apply_and_where_the_user_does() {
    let _db = crate::db::test_support::isolated();
    let (_, token) = seed_setup_node(760_005);
    let guidance: &str = mesh_setup::apply_guidance!();
    for needle in [
        "cannot apply",
        "Project settings, General, Agent setup",
        "Apply",
        "asks you to apply it or to make the changes",
    ] {
        assert!(guidance.contains(needle), "{needle}: {guidance}");
    }

    let initialize = rpc(
        &token,
        json!({ "jsonrpc": "2.0", "id": 1, "method": "initialize", "params": {} }),
    )
    .await;
    let instructions = json_body(&initialize)["result"]["instructions"].clone();
    assert!(instructions.as_str().unwrap().contains(guidance));

    let list = rpc(
        &token,
        json!({ "jsonrpc": "2.0", "id": 1, "method": "tools/list" }),
    )
    .await;
    let tools = json_body(&list)["result"]["tools"].clone();
    let propose = tools
        .as_array()
        .unwrap()
        .iter()
        .find(|tool| tool["name"] == "propose_mesh_setup")
        .unwrap();
    assert!(propose["description"].as_str().unwrap().contains(guidance));

    let setup = result_json(&call(&token, "get_mesh_setup", json!({})).await);
    assert!(setup["next_step"].as_str().unwrap().contains(guidance));

    let saved = call(
        &token,
        "propose_mesh_setup",
        json!({
            "summary": "Rust workspace",
            "changes": [{ "setting": "build_command", "value": "cargo build", "reason": "Cargo.toml" }]
        }),
    )
    .await;
    assert_eq!(saved["isError"], false, "{}", result_text(&saved));
    let next_step = result_json(&saved)["next_step"].clone();
    assert!(next_step.as_str().unwrap().contains(guidance));
    mesh_setup::grants::revoke(760_005);
}

#[tokio::test]
async fn a_setup_token_ends_when_its_node_is_archived() {
    let _db = crate::db::test_support::isolated();
    let (_, token) = seed_setup_node(760_004);
    crate::db::update_agent_node_status(760_004, crate::models::SessionStatus::Archived).unwrap();
    let result = call(&token, "get_mesh_setup", json!({})).await;
    assert_eq!(result["isError"], true);
    assert!(result_text(&result).contains("ended"));
    mesh_setup::grants::revoke(760_004);
}
