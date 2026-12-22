use super::*;
use crate::db::test_support::isolated;
use crate::models::{RoomCircuitRun, RoomPullRequest, RoomPullRequestState};

fn pull_request_card(number: i64, state: RoomPullRequestState) -> RoomPullRequest {
    RoomPullRequest {
        number,
        url: format!("https://github.com/octo/repo/pull/{number}"),
        title: format!("Pull request {number}"),
        state,
        draft: None,
    }
}

fn circuit_run(run_id: i64) -> RoomCircuitRun {
    RoomCircuitRun {
        run_id,
        name: "Review".to_string(),
        state: "completed".to_string(),
        subject: None,
        node_id: None,
        node_name: None,
        last_step: None,
        duration_ms: None,
    }
}

fn message(id: &str, at: i64) -> RoomMessage {
    RoomMessage {
        id: id.to_string(),
        author: "fix-login".to_string(),
        kind: RoomMessageKind::Node,
        text: format!("Report {id}"),
        at,
        node_id: Some(7),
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

fn ids(messages: &[RoomMessage]) -> Vec<&str> {
    messages.iter().map(|message| message.id.as_str()).collect()
}

#[test]
fn messages_read_back_oldest_first() {
    let _db = isolated();
    append_room_message(3, &message("third", 300), false, &[]).unwrap();
    append_room_message(3, &message("first", 100), false, &[]).unwrap();
    append_room_message(3, &message("second", 200), false, &[]).unwrap();

    assert_eq!(
        ids(&list_room_messages(3).unwrap()),
        ["first", "second", "third"]
    );
}

#[test]
fn rooms_do_not_share_messages() {
    let _db = isolated();
    append_room_message(3, &message("only-three", 100), false, &[]).unwrap();
    append_room_message(4, &message("only-four", 100), false, &[]).unwrap();

    assert_eq!(ids(&list_room_messages(3).unwrap()), ["only-three"]);
    assert_eq!(ids(&list_room_messages(4).unwrap()), ["only-four"]);
}

#[test]
fn a_known_id_is_not_stored_twice() {
    let _db = isolated();
    let mut second = message("status/7/1", 100);
    second.text = "A later wording".to_string();
    append_room_message(3, &message("status/7/1", 100), false, &[]).unwrap();
    let outcome = append_room_message(3, &second, false, &[]).unwrap();

    assert!(!outcome.changed, "a message the room holds changes nothing");
    let stored = list_room_messages(3).unwrap();
    assert_eq!(stored.len(), 1);
    assert_eq!(stored[0].text, "Report status/7/1");
}

#[test]
fn a_replacement_supersedes_the_stored_message() {
    let _db = isolated();
    append_room_message(3, &message("pr/7/42", 100), false, &[]).unwrap();
    let mut replacement = message("pr/7/42", 100);
    replacement.text = "Now a draft".to_string();
    let outcome = append_room_message(3, &replacement, true, &[]).unwrap();

    assert!(outcome.changed);
    let stored = list_room_messages(3).unwrap();
    assert_eq!(stored.len(), 1);
    assert_eq!(stored[0].text, "Now a draft");
}

#[test]
fn dropped_ids_leave_the_room() {
    let _db = isolated();
    append_room_message(3, &message("pr/7/42", 100), false, &[]).unwrap();
    append_room_message(3, &message("pr/8/43", 110), false, &[]).unwrap();

    let outcome = append_room_message(
        3,
        &message("pr-merged/42", 200),
        false,
        &["pr/7/42".to_string(), "pr/9/44".to_string()],
    )
    .unwrap();

    assert!(outcome.changed);
    assert_eq!(
        outcome.dropped,
        ["pr/7/42"],
        "only ids the room held are reported"
    );
    assert_eq!(
        ids(&list_room_messages(3).unwrap()),
        ["pr/8/43", "pr-merged/42"]
    );
}

#[test]
fn a_known_message_that_displaces_another_still_changes_the_room() {
    let _db = isolated();
    append_room_message(3, &message("pr/7/42", 100), false, &[]).unwrap();
    append_room_message(3, &message("pr-merged/42", 200), false, &[]).unwrap();

    let outcome = append_room_message(
        3,
        &message("pr-merged/42", 200),
        false,
        &["pr/7/42".to_string()],
    )
    .unwrap();

    assert!(outcome.changed);
    assert_eq!(ids(&list_room_messages(3).unwrap()), ["pr-merged/42"]);
}

#[test]
fn the_room_keeps_its_newest_messages() {
    let _db = isolated();
    for index in 0..(ROOM_RETENTION + 5) {
        append_room_message(3, &message(&format!("m{index}"), index as i64), false, &[]).unwrap();
    }

    let stored = list_room_messages(3).unwrap();
    assert_eq!(stored.len(), ROOM_RETENTION);
    assert_eq!(stored[0].id, "m5", "the five oldest messages are gone");
    assert_eq!(
        stored[ROOM_RETENTION - 1].id,
        format!("m{}", ROOM_RETENTION + 4)
    );
}

#[test]
fn every_optional_field_survives_the_round_trip() {
    let _db = isolated();
    let full = RoomMessage {
        id: "question/7/req-1".to_string(),
        author: "fix-login".to_string(),
        kind: RoomMessageKind::User,
        text: "Which parser?".to_string(),
        at: 1_793_793_600_000,
        node_id: Some(7),
        recipient: Some("fix-login".to_string()),
        recipient_node_id: Some(7),
        receipt: Some("Staged; press Enter to submit".to_string()),
        event: Some(RoomEvent::Question),
        status: Some("awaiting_input".to_string()),
        choices: Some(vec![
            "Existing parser".to_string(),
            "New parser".to_string(),
        ]),
        request_key: Some("req-1".to_string()),
        pr: Some(pull_request_card(42, RoomPullRequestState::Merged)),
        circuit: Some(circuit_run(9)),
        action: Some(crate::models::RoomAction {
            kind: crate::models::RoomActionKind::CreateIssue,
            state: crate::models::RoomActionState::Succeeded,
            task_id: "task-1".to_string(),
            summary: "Create a GitHub issue in octo/repo".to_string(),
            fields: vec![crate::models::RoomActionField {
                label: "Title".to_string(),
                value: "Flaky retention test".to_string(),
            }],
            results: vec![crate::models::RoomActionResult {
                label: "Issue #12: Flaky retention test".to_string(),
                url: Some("https://github.com/octo/repo/issues/12".to_string()),
                node_id: Some(7),
                note: Some("queued".to_string()),
                error: Some("partial".to_string()),
            }],
            error: Some("One step failed".to_string()),
        }),
    };
    append_room_message(3, &full, false, &[]).unwrap();

    assert_eq!(list_room_messages(3).unwrap(), vec![full]);
}

#[test]
fn deleting_a_mesh_removes_its_room() {
    let _db = isolated();
    let mesh = crate::db::create_mesh("room", "C:/room-mesh").unwrap();
    append_room_message(mesh.id, &message("kept", 100), false, &[]).unwrap();

    crate::db::delete_mesh_returning_node_ids(mesh.id).unwrap();

    assert!(list_room_messages(mesh.id).unwrap().is_empty());
}
