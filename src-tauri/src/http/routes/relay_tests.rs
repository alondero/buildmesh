use super::*;
use crate::db;
use crate::models::{RelayCategory, RelayMessage, RoomMessage, RoomMessageKind};

fn entry(id: &str, at: i64) -> RelayMessage {
    RelayMessage {
        seq: 0,
        category: RelayCategory::PrMerged,
        mesh_id: Some(3),
        source_message_id: None,
        resolved_at: None,
        message: RoomMessage {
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
        },
    }
}

fn json(response: &Response) -> serde_json::Value {
    serde_json::from_slice(response.body()).unwrap()
}

fn post(path: &str, body: &str) -> ParsedRequest {
    ParsedRequest::test_post(path, body.as_bytes())
}

#[tokio::test]
async fn the_stream_route_pages_by_sequence_so_a_reconnect_fetches_only_what_changed() {
    let _db = db::test_support::isolated();
    db::record_relay_message(&entry("a", 100), false).unwrap();
    db::record_relay_message(&entry("b", 200), false).unwrap();

    let first = stream(&ParsedRequest::test_get("/api/relay")).await;
    assert_eq!(first.status, "200 OK");
    let first = json(&first);
    assert_eq!(first["messages"].as_array().unwrap().len(), 2);
    let seen = first["latestSeq"].as_i64().unwrap();

    db::record_relay_message(&entry("c", 300), false).unwrap();
    let next = json(
        &stream(&ParsedRequest::test_get(&format!(
            "/api/relay?after={seen}"
        )))
        .await,
    );
    assert_eq!(next["messages"].as_array().unwrap().len(), 1);
    assert_eq!(next["messages"][0]["message"]["id"], "c");
    assert_eq!(next["messages"][0]["category"], "pr_merged");
    assert!(next["latestSeq"].as_i64().unwrap() > seen);

    let refused = stream(&ParsedRequest::test_get("/api/relay?after=soon")).await;
    assert_eq!(refused.status, "400 Bad Request");
}

#[tokio::test]
async fn the_rollup_and_unread_routes_answer_for_the_whole_fleet_in_one_request_each() {
    let _db = db::test_support::isolated();
    let mesh = db::create_mesh("relay-route", "C:/relay-route").unwrap();
    db::advance_read_cursor(&db::relay::mesh_scope(mesh.id), 50).unwrap();
    let mut said = entry("said", 100).message;
    said.node_id = Some(1);
    db::append_room_message(mesh.id, &said, false, &[]).unwrap();

    let rollup = json(&rollup(&ParsedRequest::test_get("/api/relay/rollup")).await);
    assert_eq!(rollup["idle"][0]["name"], "relay-route");
    assert_eq!(rollup["idle"][0]["unread"], 1);
    assert_eq!(rollup["needsYou"], serde_json::json!([]));

    let unread = json(&unread(&ParsedRequest::test_get("/api/relay/unread")).await);
    assert_eq!(unread["meshes"][0]["meshId"], mesh.id);
    assert_eq!(unread["meshes"][0]["unread"], 1);
    assert_eq!(unread["meshes"][0]["readAt"], 50);
}

#[tokio::test]
async fn the_digest_route_answers_for_one_mesh_and_refuses_an_unknown_one() {
    let _db = db::test_support::isolated();
    let mesh = db::create_mesh("relay-digest", "C:/relay-digest").unwrap();

    let found = digest(
        &ParsedRequest::test_get(&format!("/api/meshes/{}/room/digest", mesh.id))
            .with_ids(Some(mesh.id), None),
    )
    .await;
    assert_eq!(found.status, "200 OK");
    assert_eq!(json(&found)["turns"], 0);

    let missing = digest(
        &ParsedRequest::test_get("/api/meshes/987654/room/digest").with_ids(Some(987_654), None),
    )
    .await;
    assert_eq!(missing.status, "404 Not Found");
}

#[tokio::test]
async fn malformed_bodies_are_refused_before_any_work() {
    let _db = db::test_support::isolated();

    for response in [
        mark_read(&post("/api/relay/read", "not json")).await,
        mark_read(&post("/api/relay/read", r#"{"read_at":10,"extra":true}"#)).await,
        send(&post("/api/relay/messages", r#"{"targets":[]}"#)).await,
        check_in(&post("/api/relay/check-ins", r#"{"text":"no mesh"}"#)).await,
    ] {
        assert_eq!(response.status, "400 Bad Request");
    }
    assert_eq!(db::relay_unread_count().unwrap(), 0);
}
