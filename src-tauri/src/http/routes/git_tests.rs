use super::*;
use crate::db;

fn github_url_request(mesh_id: i64) -> ParsedRequest {
    ParsedRequest::test_get(&format!("/api/meshes/{mesh_id}/github-url"))
        .with_ids(Some(mesh_id), None)
}

fn json(response: &Response) -> serde_json::Value {
    serde_json::from_slice(response.body()).unwrap()
}

#[tokio::test]
async fn an_unknown_mesh_has_no_github_url_to_answer() {
    let _db = db::test_support::isolated();

    let response = github_url(&github_url_request(4242)).await;

    assert_eq!(response.status_code(), 404);
    assert!(json(&response)["error"].is_string());
}

#[tokio::test]
async fn a_failed_mesh_read_is_unavailable_rather_than_a_server_error() {
    let _db = db::test_support::isolated();
    let mesh = db::create_mesh("github-url-route", "C:/github-url-route").unwrap();
    db::write_conn().execute_batch("DROP TABLE meshes").unwrap();

    let response = github_url(&github_url_request(mesh.id)).await;

    assert_eq!(response.status_code(), 503);
    assert!(json(&response)["error"].is_string());
}
