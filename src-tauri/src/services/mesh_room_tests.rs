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
        action: None,
    }
}

fn task(mesh_id: Option<i64>) -> CompanionTask {
    CompanionTask {
        id: "task-1".to_string(),
        revision: 3,
        generation: 1,
        prompt: "Catch me up".to_string(),
        mesh_id,
        relay: false,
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

fn context_entries() -> Vec<serde_json::Value> {
    let context = room_context(3).unwrap();
    assert!(
        context.len() <= ROOM_CONTEXT_MAX_BYTES,
        "{} bytes",
        context.len()
    );
    serde_json::from_str(&context).unwrap()
}

#[test]
fn the_room_context_names_a_recipient_and_keeps_a_long_answer_whole() {
    let _db = isolated();
    let mut asked = node_message("q", "fix-login", 1);
    asked.kind = RoomMessageKind::User;
    asked.recipient = Some("diff-panel".to_string());
    asked.text = "y".repeat(9_000);
    db::append_room_message(3, &asked, false, &[]).unwrap();

    let context = context_entries();

    assert_eq!(context[0]["to"], "diff-panel");
    assert_eq!(context[0]["text"], asked.text);
    assert!(context[0].get("shortened").is_none());
}

#[test]
fn the_room_context_shortens_the_oldest_messages_first_and_keeps_both_ends() {
    let _db = isolated();
    for index in 0..4 {
        let mut message = node_message(&format!("m{index}"), "fix-login", index);
        message.text = format!("start-{index} {} end-{index}", "é\n".repeat(3_000));
        db::append_room_message(3, &message, false, &[]).unwrap();
    }

    let context = context_entries();

    assert_eq!(context.len(), 4);
    assert!(context[3].get("shortened").is_none(), "the newest is whole");
    assert_eq!(context[0]["shortened"], true);
    let lengths: Vec<_> = context
        .iter()
        .map(|entry| entry["text"].as_str().unwrap().len())
        .collect();
    assert!(
        lengths.windows(2).all(|pair| pair[0] <= pair[1]),
        "{lengths:?}"
    );
    for (index, entry) in context.iter().enumerate() {
        let text = entry["text"].as_str().unwrap();
        assert!(text.starts_with(&format!("start-{index}")), "{index}");
        assert!(text.ends_with(&format!("end-{index}")), "{index}");
    }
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

    let entries = context_entries();

    assert!(
        entries[entries.len() - 1]["text"].as_str().unwrap().len() > 10_000,
        "the newest message uses the room that is left"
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
fn a_companion_task_reports_its_error_and_cancellation() {
    let mut failed = task(Some(3));
    failed.error = Some("The model refused.".to_string());
    assert_eq!(companion_messages(&failed, 1)[1].text, "The model refused.");

    let mut cancelled = task(Some(3));
    cancelled.status = "cancelled".to_string();
    assert_eq!(companion_messages(&cancelled, 1)[1].text, "Task cancelled.");
}

#[test]
fn a_pending_confirmation_is_shown_by_its_action_card_alone() {
    let mut confirming = task(Some(3));
    confirming.status = "confirming".to_string();
    confirming.confirmation = Some("Stop 1 node\nNodes: 7: fix-login".to_string());
    let messages = companion_messages(&confirming, 1);
    assert_eq!(messages.len(), 1, "{messages:?}");
    assert_eq!(messages[0].id, "prompt/task-1");
}

#[test]
fn an_action_card_keeps_one_room_message_through_every_state() {
    use crate::companion::actions::card;
    use crate::models::{RoomActionKind, RoomActionResult, RoomActionState};
    let mut action = card(
        RoomActionKind::CreateIssue,
        "task-1",
        "Create a GitHub issue in octo/repo",
        vec![
            ("Title", "Flaky retention test".to_string()),
            ("Body", "It fails under load.".to_string()),
        ],
    );
    let proposed = action_message("task-1", 4, 100, &action);
    assert_eq!(proposed.id, "action/task-1/4");
    assert_eq!(proposed.kind, RoomMessageKind::Assistant);
    assert_eq!(proposed.author, "Companion");
    assert!(proposed.text.contains("Title: Flaky retention test"));
    assert!(proposed.text.contains("Body: It fails under load."));

    action.state = RoomActionState::Succeeded;
    action.results = vec![RoomActionResult {
        label: "Issue #12: Flaky retention test".to_string(),
        url: Some("https://github.com/octo/repo/issues/12".to_string()),
        ..Default::default()
    }];
    let settled = action_message("task-1", 4, 100, &action);
    assert_eq!(settled.id, proposed.id);
    assert_eq!(settled.at, proposed.at);
    assert!(settled.text.starts_with("Done: "), "{}", settled.text);
    assert!(settled
        .text
        .contains("https://github.com/octo/repo/issues/12"));
    assert_eq!(settled.action.unwrap().state, RoomActionState::Succeeded);
}

#[test]
fn a_companion_task_outside_every_mesh_writes_nothing() {
    assert!(companion_messages(&task(None), 1).is_empty());
}

#[test]
fn a_delivery_the_room_could_not_record_is_still_a_delivery_for_companion() {
    let unrecorded = || Delivered {
        name: "fix-login".to_string(),
        receipt: Some("Staged; press Enter to submit".to_string()),
        unrecorded: Some(("fix-login".to_string(), "disk full".to_string())),
    };
    assert_eq!(
        unrecorded().note().as_deref(),
        Some("Delivered, but the conversation could not record it")
    );
    assert_eq!(
        unrecorded().recorded(),
        Err((
            "fix-login".to_string(),
            "Delivered, but the room could not record it: disk full".to_string()
        ))
    );
    let recorded = Delivered {
        name: "fix-login".to_string(),
        receipt: Some("Staged; press Enter to submit".to_string()),
        unrecorded: None,
    };
    assert_eq!(
        recorded.note().as_deref(),
        Some("Staged; press Enter to submit")
    );
}
