use super::super::CompanionState;
use super::*;

fn finish(state: &CompanionState, response: &str) {
    let mut slot = state.0.lock().unwrap();
    let task = &mut slot.as_mut().unwrap().snapshot;
    task.status = "completed".into();
    task.response = Some(response.into());
}

fn ask(state: &CompanionState, prompt: &str, mesh: Option<i64>, relay: bool) -> CompanionTask {
    state.start_on(prompt.into(), mesh, relay).unwrap().0
}

#[test]
fn a_follow_up_sees_the_earlier_exchanges_and_a_channel_never_does() {
    let state = CompanionState::default();
    let first = ask(&state, "which nodes wait?", None, false);
    assert!(state.earlier(&first.id).is_empty());
    finish(&state, "fix-login waits for you.");

    let room = ask(&state, "secret of the room", Some(7), false);
    assert!(
        state.earlier(&room.id).is_empty(),
        "a Channel has its own record"
    );
    finish(&state, "room answer");

    let next = ask(&state, "tell it yes", None, true);
    let earlier = state.earlier(&next.id);
    let opening = history(&next, Some("baseline".into()), &earlier, None);
    let shown = json!(opening).to_string();
    assert!(shown.contains("which nodes wait?"));
    assert!(shown.contains("fix-login waits for you."));
    assert!(
        !shown.contains("secret of the room") && !shown.contains("room answer"),
        "{shown}"
    );
    assert!(opening[0]["content"]
        .as_str()
        .unwrap()
        .contains("follow-up"));
    assert_eq!(opening[opening.len() - 2]["content"], "baseline");
    assert_eq!(opening[opening.len() - 1]["content"], "tell it yes");
}

#[test]
fn memory_is_bounded_and_keeps_both_ends_of_a_long_answer() {
    let state = CompanionState::default();
    for index in 0..EARLIER_EXCHANGES + 3 {
        ask(&state, &format!("question {index}"), None, false);
        finish(
            &state,
            &format!("start {index} {} end {index}", "x".repeat(20_000)),
        );
    }
    let last = ask(&state, "and now?", None, false);
    let earlier = state.earlier(&last.id);
    assert_eq!(earlier.len(), EARLIER_EXCHANGES);
    assert_eq!(earlier[0].prompt, "question 3");
    let newest = &earlier[EARLIER_EXCHANGES - 1];
    assert!(newest.answer.len() <= EARLIER_ANSWER_BYTES);
    assert!(newest.answer.starts_with("start 8"));
    assert!(newest.answer.ends_with("end 8"));
}

#[test]
fn a_failed_or_cancelled_task_is_remembered_as_such() {
    let state = CompanionState::default();
    ask(&state, "one", None, false);
    {
        let mut slot = state.0.lock().unwrap();
        let task = &mut slot.as_mut().unwrap().snapshot;
        task.status = "error".into();
        task.error = Some("timed out".into());
    }
    ask(&state, "two", None, false);
    state.0.lock().unwrap().as_mut().unwrap().snapshot.status = "cancelled".into();
    let last = ask(&state, "three", None, false);
    let answers: Vec<_> = state
        .earlier(&last.id)
        .into_iter()
        .map(|exchange| exchange.answer)
        .collect();
    assert!(answers[0].contains("timed out"));
    assert!(answers[1].contains("cancelled"));
}

#[test]
fn what_the_user_looks_at_is_named_only_while_it_exists() {
    let _db = crate::db::test_support::isolated();
    let mesh = db::create_mesh("alpha", "C:/focus").unwrap().id;
    let node: i64 = db::write_conn()
        .query_row(
            "INSERT INTO agent_nodes(mesh_id, name, path, branch, env, provider) VALUES (?1,'fix-login','C:/node','main','windows','codex') RETURNING id",
            [mesh],
            |row| row.get(0),
        )
        .unwrap();
    let shown = focused(CompanionFocus {
        mesh_id: None,
        node_id: Some(node),
    })
    .unwrap();
    assert_eq!(shown["node"], "fix-login");
    assert_eq!(shown["mesh"], "alpha");

    let stale = focused(CompanionFocus {
        mesh_id: Some(mesh),
        node_id: Some(node + 100),
    })
    .unwrap();
    assert_eq!(stale["mesh_id"], mesh);
    assert!(stale.get("node_id").is_none());
    let other = db::create_mesh("beta", "C:/beta").unwrap().id;
    let left_behind = focused(CompanionFocus {
        mesh_id: Some(other),
        node_id: Some(node),
    })
    .unwrap();
    assert_eq!(left_behind["mesh"], "beta");
    assert!(left_behind.get("node_id").is_none());
    assert!(focused(CompanionFocus::default()).is_none());

    let state = CompanionState::default();
    let task = ask(&state, "what is this node doing?", None, false);
    let opening = history(&task, None, &[], Some(shown));
    assert_eq!(opening[1]["content"]["user_is_looking_at"]["node_id"], node);
    assert!(!opening[0]["content"]
        .as_str()
        .unwrap()
        .contains("earlier_exchanges"));
}
