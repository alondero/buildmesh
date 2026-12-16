use super::*;
use crate::db::test_support::isolated;
use crate::models::{RoomEvent, RoomPullRequest};

fn node_message(id: &str, author: &str, at: i64) -> RoomMessage {
    RoomMessage {
        id: id.to_string(),
        author: author.to_string(),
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
    }
}

fn task(mesh_id: Option<i64>) -> CompanionTask {
    CompanionTask {
        id: "task-1".to_string(),
        revision: 3,
        generation: 1,
        prompt: "Catch me up".to_string(),
        mesh_id,
        status: "running".to_string(),
        steps: vec!["Running list nodes".to_string()],
        confirmation: None,
        response: None,
        error: None,
        navigation: None,
    }
}

#[test]
fn a_message_without_an_id_is_refused() {
    let mut message = node_message("", "fix-login", 1);
    assert!(matches!(validate(&message), Err(RoomError::Invalid(_))));
    message.id = "x".repeat(ROOM_MESSAGE_ID_MAX_BYTES + 1);
    assert!(matches!(validate(&message), Err(RoomError::Invalid(_))));
}

#[test]
fn an_oversized_message_is_refused() {
    let mut message = node_message("m", "fix-login", 1);
    message.text = "x".repeat(ROOM_TEXT_MAX_BYTES + 1);
    assert!(matches!(validate(&message), Err(RoomError::Invalid(_))));

    message.text = "short".to_string();
    message.choices = Some(vec!["a".repeat(ROOM_CHOICE_MAX_BYTES + 1)]);
    assert!(matches!(validate(&message), Err(RoomError::Invalid(_))));
}

#[test]
fn a_fully_populated_message_is_accepted() {
    let mut message = node_message("question/7/req", "fix-login", 1);
    message.event = Some(RoomEvent::Question);
    message.status = Some("awaiting_input".to_string());
    message.choices = Some(vec!["Existing parser".to_string()]);
    message.request_key = Some("req".to_string());
    message.pr = Some(RoomPullRequest {
        number: 42,
        url: "https://github.com/octo/repo/pull/42".to_string(),
        title: "Fix".to_string(),
        state: crate::models::RoomPullRequestState::Open,
        draft: None,
    });
    assert_eq!(validate(&message), Ok(()));
}

#[test]
fn a_send_needs_text_and_a_recipient() {
    let node = RoomRecipient {
        kind: RoomRecipientKind::Node,
        node_id: Some(7),
    };
    assert!(matches!(
        validate_send("   ", std::slice::from_ref(&node)),
        Err(RoomError::Invalid(_))
    ));
    assert!(matches!(
        validate_send("hello", &[]),
        Err(RoomError::Invalid(_))
    ));
    let many = vec![node.clone(); ROOM_SEND_MAX_RECIPIENTS + 1];
    assert!(matches!(
        validate_send("hello", &many),
        Err(RoomError::Invalid(_))
    ));
    assert_eq!(validate_send("  hello  ", &[node]), Ok("hello".to_string()));
}

#[test]
fn sending_to_a_mesh_that_is_gone_is_not_found() {
    let _db = isolated();
    assert!(matches!(require_mesh(4242), Err(RoomError::NotFound(_))));
    let mesh = crate::db::create_mesh("room", "C:/room-service").unwrap();
    assert_eq!(require_mesh(mesh.id), Ok(()));
}

#[test]
fn the_room_context_is_the_latest_messages_oldest_first() {
    let _db = isolated();
    for index in 0..(ROOM_CONTEXT_MESSAGES + 3) {
        let message = node_message(&format!("m{index}"), "fix-login", index as i64);
        db::append_room_message(3, &message, false, &[]).unwrap();
    }

    let context: Vec<serde_json::Value> = serde_json::from_str(&room_context(3).unwrap()).unwrap();

    assert_eq!(context.len(), ROOM_CONTEXT_MESSAGES);
    assert_eq!(context[0]["text"], "Report m3");
    assert_eq!(context[ROOM_CONTEXT_MESSAGES - 1]["text"], "Report m14");
    assert!(
        context[0].get("to").is_none(),
        "a node report names no recipient"
    );
}

#[test]
fn the_room_context_names_a_recipient_and_truncates_long_text() {
    let _db = isolated();
    let mut asked = node_message("q", "fix-login", 1);
    asked.kind = RoomMessageKind::User;
    asked.recipient = Some("diff-panel".to_string());
    asked.text = "y".repeat(ROOM_CONTEXT_TEXT_LIMIT + 50);
    db::append_room_message(3, &asked, false, &[]).unwrap();

    let context: Vec<serde_json::Value> = serde_json::from_str(&room_context(3).unwrap()).unwrap();

    assert_eq!(context[0]["to"], "diff-panel");
    let text = context[0]["text"].as_str().unwrap();
    assert_eq!(
        text.chars().count(),
        ROOM_CONTEXT_TEXT_HEAD + 3 + ROOM_CONTEXT_TEXT_TAIL
    );
    assert!(text.starts_with(&"y".repeat(ROOM_CONTEXT_TEXT_HEAD)));
    assert!(text.ends_with(&"y".repeat(ROOM_CONTEXT_TEXT_TAIL)));
}

#[test]
fn the_room_context_stays_under_the_cap_companion_accepts() {
    let _db = isolated();
    for index in 0..ROOM_CONTEXT_MESSAGES {
        let mut message = node_message(
            &format!("m{index}"),
            &"n".repeat(ROOM_AUTHOR_MAX_BYTES),
            index as i64,
        );
        message.text = "z".repeat(ROOM_TEXT_MAX_BYTES);
        db::append_room_message(3, &message, false, &[]).unwrap();
    }

    let context = room_context(3).unwrap();

    assert!(
        context.len() <= ROOM_CONTEXT_MAX_BYTES,
        "{} bytes",
        context.len()
    );
    let entries: Vec<serde_json::Value> = serde_json::from_str(&context).unwrap();
    assert_eq!(
        entries[entries.len() - 1]["text"].as_str().unwrap().len(),
        ROOM_CONTEXT_TEXT_HEAD + 5 + ROOM_CONTEXT_TEXT_TAIL
    );
}

#[test]
fn a_companion_task_contributes_its_prompt_once_and_its_answer_per_revision() {
    let running = task(Some(3));
    let prompt_only = companion_messages(&running, 10);
    assert_eq!(prompt_only.len(), 1);
    assert_eq!(prompt_only[0].id, "prompt/task-1");
    assert_eq!(prompt_only[0].kind, RoomMessageKind::User);
    assert_eq!(prompt_only[0].recipient.as_deref(), Some("Companion"));

    let mut answered = task(Some(3));
    answered.status = "completed".to_string();
    answered.response = Some("Two nodes are waiting.".to_string());
    let both = companion_messages(&answered, 20);
    assert_eq!(both.len(), 2);
    assert_eq!(both[1].id, "companion/task-1/3");
    assert_eq!(both[1].kind, RoomMessageKind::Assistant);
    assert_eq!(both[1].text, "Two nodes are waiting.");
}

#[test]
fn a_companion_task_reports_its_error_confirmation_and_cancellation() {
    let mut failed = task(Some(3));
    failed.error = Some("The model refused.".to_string());
    assert_eq!(companion_messages(&failed, 1)[1].text, "The model refused.");

    let mut confirming = task(Some(3));
    confirming.status = "confirming".to_string();
    confirming.confirmation = Some("Close node fix-login?".to_string());
    assert_eq!(
        companion_messages(&confirming, 1)[1].text,
        "Close node fix-login?"
    );

    let mut cancelled = task(Some(3));
    cancelled.status = "cancelled".to_string();
    assert_eq!(companion_messages(&cancelled, 1)[1].text, "Task cancelled.");
}

#[test]
fn a_companion_task_outside_every_mesh_writes_nothing() {
    assert!(companion_messages(&task(None), 1).is_empty());
}
