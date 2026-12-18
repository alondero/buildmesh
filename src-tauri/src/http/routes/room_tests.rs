use super::*;
use crate::db;
use crate::models::{RoomMessage, RoomMessageKind};

fn list_request(mesh_id: i64) -> ParsedRequest {
    ParsedRequest::test_get(&format!("/api/meshes/{mesh_id}/room")).with_ids(Some(mesh_id), None)
}

fn send_request(mesh_id: i64, body: &str) -> ParsedRequest {
    ParsedRequest::test_post(
        &format!("/api/meshes/{mesh_id}/room/messages"),
        body.as_bytes(),
    )
    .with_ids(Some(mesh_id), None)
}

fn message(id: &str, at: i64) -> RoomMessage {
    RoomMessage {
        id: id.to_string(),
        author: "fix-login".to_string(),
        kind: RoomMessageKind::Node,
        text: format!("Report {id}"),
        at,
        node_id: None,
        recipient: None,
        recipient_node_id: None,
        receipt: None,
        event: None,
        status: None,
        choices: None,
        request_key: None,
        pr: None,
        circuit: None,
        action: None,
    }
}

fn json(response: &Response) -> serde_json::Value {
    serde_json::from_slice(response.body()).unwrap()
}

#[tokio::test]
async fn the_room_route_answers_the_stored_messages_oldest_first() {
    let _db = db::test_support::isolated();
    let mesh = db::create_mesh("room-route", "C:/room-route").unwrap();
    db::append_room_message(mesh.id, &message("second", 200), false, &[]).unwrap();
    db::append_room_message(mesh.id, &message("first", 100), false, &[]).unwrap();

    let response = list(&list_request(mesh.id)).await;

    assert_eq!(response.status_code(), 200);
    let body = json(&response);
    assert_eq!(body.as_array().unwrap().len(), 2);
    assert_eq!(body[0]["id"], "first");
    assert_eq!(body[1]["id"], "second");
    assert_eq!(body[1]["text"], "Report second");
}

#[tokio::test]
async fn an_unknown_mesh_is_a_404_and_a_failed_read_is_not_an_empty_room() {
    let _db = db::test_support::isolated();
    assert_eq!(list(&list_request(4242)).await.status_code(), 404);

    let mesh = db::create_mesh("room-route-failure", "C:/room-route-failure").unwrap();
    db::append_room_message(mesh.id, &message("kept", 100), false, &[]).unwrap();
    db::write_conn()
        .execute_batch("DROP TABLE mesh_room_messages")
        .unwrap();

    let response = list(&list_request(mesh.id)).await;

    assert_eq!(response.status_code(), 500);
    assert!(json(&response)["error"].is_string());
}

#[tokio::test]
async fn a_malformed_send_body_is_refused_before_the_desktop_is_consulted() {
    for body in [
        "",
        "{}",
        r#"{"text":"hello"}"#,
        r#"{"recipients":[{"kind":"node","nodeId":7}]}"#,
        r#"{"text":"hello","recipients":[],"extra":true}"#,
        r#"{"text":"hello","recipients":[{"kind":"nobody"}]}"#,
    ] {
        let response = send(&send_request(1, body)).await;
        assert_eq!(response.status_code(), 400, "body: {body}");
        assert!(json(&response)["error"].is_string(), "body: {body}");
    }
}

#[tokio::test]
async fn a_well_formed_send_is_unavailable_until_the_desktop_is_ready() {
    let response = send(&send_request(
        1,
        r#"{"text":"hello","recipients":[{"kind":"node","nodeId":7},{"kind":"assistant"}]}"#,
    ))
    .await;

    assert_eq!(response.status_code(), 503);
}
