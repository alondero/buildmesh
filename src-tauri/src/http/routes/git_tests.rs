use super::*;
use crate::db;

fn github_url_request(mesh_id: i64) -> ParsedRequest {
    ParsedRequest::test_get(&format!("/api/meshes/{mesh_id}/github-url"))
        .with_ids(Some(mesh_id), None)
}

fn json(response: &Response) -> serde_json::Value {
    serde_json::from_slice(response.body()).unwrap()
}

#[test]
fn status_response_keeps_the_array_body_and_sizes_the_review_in_headers() {
    let list = crate::commands::git::ChangedFileList {
        files: vec![crate::commands::git::GitStatus {
            project_path: None,
            path: "src/app.ts".to_string(),
            status: "modified".to_string(),
            additions: 7,
            deletions: 2,
            review_group: Some(crate::models::ReviewGroup::Source),
            review_reason: Some("hand-written source or configuration".to_string()),
        }],
        total: 1,
        summary: crate::commands::git::GitSummary {
            total: 1,
            added: 0,
            modified: 1,
            deleted: 0,
        },
        review: Some(crate::models::ChangeSetReview {
            reading_files: 1,
            reading_additions: 7,
            reading_deletions: 2,
            mechanical_files: 3,
            mechanical_additions: 90,
            mechanical_deletions: 1,
            suggest_split: true,
            split_prompt: "Please split this change set.".to_string(),
        }),
    };

    let response = status_response(list);

    assert_eq!(response.status_code(), 200);
    assert!(json(&response).is_array());
    assert_eq!(
        response.header("X-Buildmesh-Changed-Files-Total"),
        Some("1")
    );
    assert_eq!(
        response.header("X-Buildmesh-Changed-Files-Truncated"),
        Some("false")
    );
    assert_eq!(
        response.header("X-Buildmesh-Review-Reading-Files"),
        Some("1")
    );
    assert_eq!(
        response.header("X-Buildmesh-Review-Reading-Additions"),
        Some("7")
    );
    assert_eq!(
        response.header("X-Buildmesh-Review-Reading-Deletions"),
        Some("2")
    );
    assert_eq!(
        response.header("X-Buildmesh-Review-Mechanical-Files"),
        Some("3")
    );
    assert_eq!(
        response.header("X-Buildmesh-Review-Mechanical-Additions"),
        Some("90")
    );
    assert_eq!(
        response.header("X-Buildmesh-Review-Mechanical-Deletions"),
        Some("1")
    );
    assert_eq!(
        response.header("X-Buildmesh-Review-Suggest-Split"),
        Some("true")
    );
    assert_eq!(
        response.header("X-Buildmesh-Review-Split-Prompt"),
        Some("Please split this change set.")
    );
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
