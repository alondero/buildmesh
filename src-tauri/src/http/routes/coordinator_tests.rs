use super::{validate_drive_request, MAX_IDEMPOTENCY_KEY_LEN};
use crate::http::response::Response;
use crate::read_outcome::Unavailable;
use std::time::Duration;

#[test]
fn rejects_empty_or_whitespace_prompt() {
    assert_eq!(
        validate_drive_request("", "k").unwrap_err().0,
        "400 Bad Request"
    );
    assert_eq!(
        validate_drive_request("   ", "k").unwrap_err().1,
        "Prompt must not be empty"
    );
}

#[test]
fn rejects_empty_or_whitespace_key() {
    assert_eq!(
        validate_drive_request("hi", "").unwrap_err().1,
        "idempotency_key must not be empty"
    );
    assert_eq!(
        validate_drive_request("hi", "  \t ").unwrap_err().1,
        "idempotency_key must not be empty"
    );
}

#[test]
fn rejects_oversized_key() {
    let big = "x".repeat(MAX_IDEMPOTENCY_KEY_LEN + 1);
    assert_eq!(
        validate_drive_request("hi", &big).unwrap_err().1,
        "idempotency_key is too long"
    );
}

#[test]
fn normalizes_by_trimming_surrounding_whitespace() {
    assert_eq!(validate_drive_request("hi", " abc ").unwrap(), "abc");
    assert_eq!(validate_drive_request("hi", "abc").unwrap(), "abc");
}

#[test]
fn accepts_a_normal_key_at_the_length_boundary() {
    let max = "x".repeat(MAX_IDEMPOTENCY_KEY_LEN);
    assert_eq!(validate_drive_request("hi", &max).unwrap(), max);
}

#[tokio::test]
async fn an_empty_database_is_still_a_successful_empty_array() {
    let _db = crate::db::test_support::isolated();
    let resp = super::list_nodes_json()
        .await
        .expect("an empty read is a success");
    assert_eq!(resp.status, "200 OK");
    assert_eq!(String::from_utf8_lossy(resp.body()), "[]");
}

#[tokio::test]
async fn a_failed_query_is_unavailable_not_an_empty_fleet() {
    let _db = crate::db::test_support::isolated();
    crate::db::write_conn()
        .execute_batch("DROP TABLE agent_nodes;")
        .unwrap();

    match super::list_nodes_json().await {
        Ok(resp) => panic!(
            "a failed inventory read must not answer a successful empty fleet: {} {:?}",
            resp.status,
            String::from_utf8_lossy(resp.body())
        ),
        Err(failure) => assert_eq!(
            crate::http::read_status::read_status(&failure),
            "503 Service Unavailable"
        ),
    }
}

#[tokio::test]
async fn an_unreadable_node_is_not_reported_as_a_deleted_one() {
    let _db = crate::db::test_support::isolated();
    crate::db::write_conn()
        .execute_batch("DROP TABLE agent_nodes;")
        .unwrap();

    match super::log_json(1, 5).await {
        Ok(resp) => panic!(
            "an unreadable node must not answer as a transcript: {} {:?}",
            resp.status,
            String::from_utf8_lossy(resp.body())
        ),
        Err(failure) => assert_eq!(
            crate::http::read_status::read_status(&failure),
            "503 Service Unavailable"
        ),
    }
}

#[tokio::test]
async fn an_unknown_node_is_still_a_404() {
    let _db = crate::db::test_support::isolated();
    match super::log_json(987_654_321, 5).await {
        Ok(_) => panic!("an unknown node id must not resolve to a transcript"),
        Err(failure) => assert_eq!(
            crate::http::read_status::read_status(&failure),
            "404 Not Found"
        ),
    }
}

#[tokio::test]
async fn an_unreadable_transcript_stays_a_200_unavailable_envelope() {
    let _db = crate::db::test_support::isolated();
    let mesh = crate::db::create_mesh("demo", "/tmp/bm-2330-coord").unwrap();
    let node = crate::db::create_agent_node(crate::db::NewAgentNode {
        mesh_id: mesh.id,
        name: "agent-1",
        path: "/tmp/bm-2330-coord",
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
    .unwrap();

    let resp = super::log_json(node.id, 5)
        .await
        .expect("the node resolved, so this is not absence");
    assert_eq!(
        resp.status, "200 OK",
        "a missing transcript is content degradation, not a storage fault"
    );
    let body = String::from_utf8_lossy(resp.body());
    assert!(
        body.contains("unavailable"),
        "expected the typed unavailable envelope; got: {body:?}"
    );
}

#[tokio::test]
async fn a_populated_inventory_carries_digest_fields() {
    let _db = crate::db::test_support::isolated();
    let mesh = crate::db::create_mesh("demo", "/tmp/bm-2329-coord").unwrap();
    let node = crate::db::create_agent_node(crate::db::NewAgentNode {
        mesh_id: mesh.id,
        name: "agent-1",
        path: "/tmp/bm-2329-coord",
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
    .unwrap();

    let resp = super::list_nodes_json()
        .await
        .expect("a populated read is a success");
    assert_eq!(resp.status, "200 OK");
    let parsed: serde_json::Value =
        serde_json::from_slice(resp.body()).expect("the digest list is JSON");
    let digests = parsed.as_array().expect("a JSON array of digests");
    assert_eq!(digests.len(), 1, "one seeded node, one digest: {parsed}");
    let digest = &digests[0];
    assert_eq!(digest["id"], node.id);
    assert_eq!(digest["name"], "agent-1");
    assert_eq!(digest["mesh"], "demo");
    assert_eq!(digest["provider"], "terminal");
    assert_eq!(digest["needs_feedback"], false);
    assert_eq!(
        digest["enrichment"],
        serde_json::json!({"status": "unavailable", "reason": "unsupported"}),
        "a terminal node flags its enrichment unsupported, never silently quiet: {parsed}"
    );
}

const RENDEZVOUS_TIMEOUT: Duration = Duration::from_secs(5);

fn rendezvous_core(
    ticker_done: std::sync::mpsc::Receiver<()>,
) -> impl FnOnce() -> Result<Response, Unavailable> {
    move || match ticker_done.recv_timeout(RENDEZVOUS_TIMEOUT) {
        Ok(()) => Ok(Response::json("200 OK", "[]")),
        Err(_) => Err(Unavailable::Read(
            "runtime never polled the concurrent task".to_string(),
        )),
    }
}

async fn ticker(tx: std::sync::mpsc::Sender<()>) -> usize {
    let mut ticks = 0;
    for _ in 0..100 {
        tokio::task::yield_now().await;
        ticks += 1;
    }
    let _ = tx.send(());
    ticks
}

#[test]
fn a_blocked_list_read_does_not_stall_the_async_runtime() {
    let rt = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
        .unwrap();
    let (tx, ticker_done) = std::sync::mpsc::channel();

    let (outcome, ticks) = rt.block_on(async move {
        let read = super::list_nodes_off_runtime(rendezvous_core(ticker_done));
        tokio::join!(read, ticker(tx))
    });

    assert_eq!(ticks, 100, "the concurrent task did not run to completion");
    let resp = outcome.expect("the runtime worker was pinned by the list read");
    assert_eq!(resp.status, "200 OK");
}

#[test]
fn a_blocked_log_read_does_not_stall_the_async_runtime() {
    let rt = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
        .unwrap();
    let (tx, ticker_done) = std::sync::mpsc::channel();

    let (outcome, ticks) = rt.block_on(async move {
        let read = super::log_off_runtime(rendezvous_core(ticker_done));
        tokio::join!(read, ticker(tx))
    });

    assert_eq!(ticks, 100, "the concurrent task did not run to completion");
    let resp = outcome.expect("the runtime worker was pinned by the log read");
    assert_eq!(resp.status, "200 OK");
}

#[tokio::test]
async fn a_panicking_blocking_read_is_unavailable_not_absent() {
    let outcome = super::list_nodes_off_runtime(|| -> Result<Response, Unavailable> {
        panic!("simulated blocking-task failure")
    })
    .await;
    match outcome {
        Ok(resp) => panic!(
            "a failed blocking task must not answer a successful payload: {} {:?}",
            resp.status,
            String::from_utf8_lossy(resp.body())
        ),
        Err(failure) => {
            assert_eq!(
                crate::http::read_status::read_status(&failure),
                "503 Service Unavailable"
            );
            assert_ne!(failure, Unavailable::Absent);
        }
    }
}
