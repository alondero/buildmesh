use super::*;
use crate::db::test_support::isolated;
use crate::models::{RoomActionKind, RoomActionState, RoomPullRequest};

fn node_line(id: &str, node_id: i64, at: i64) -> RoomMessage {
    let mut message = line(
        id.to_string(),
        "fix-login",
        RoomMessageKind::Node,
        format!("Report {id}"),
        at,
    );
    message.node_id = Some(node_id);
    message
}

fn status(node_id: i64, status: &str, at: i64) -> RoomMessage {
    let mut message = node_line(&format!("status/{node_id}/{at}/{status}"), node_id, at);
    message.status = Some(status.to_string());
    message.event = Some(if status == "awaiting_input" {
        RoomEvent::Question
    } else {
        RoomEvent::Status
    });
    message
}

fn transcript(node_id: i64, at: i64) -> RoomMessage {
    let mut message = node_line(&format!("transcript/{node_id}/{at}"), node_id, at);
    message.event = Some(RoomEvent::Transcript);
    message
}

fn pull_request(id: &str, state: RoomPullRequestState) -> RoomMessage {
    let mut message = node_line(id, 7, 100);
    message.event = Some(RoomEvent::Pr);
    message.pr = Some(RoomPullRequest {
        number: 12,
        url: "https://github.com/octo/repo/pull/12".to_string(),
        title: "Fix login".to_string(),
        state,
        draft: None,
    });
    message
}

fn circuit(state: &str) -> RoomMessage {
    let mut message = line(
        format!("circuit/5/{state}"),
        "Circuits",
        RoomMessageKind::System,
        format!("Review {state}"),
        100,
    );
    message.event = Some(RoomEvent::Circuit);
    message.circuit = Some(RoomCircuitRun {
        run_id: 5,
        name: "Review".to_string(),
        state: state.to_string(),
        subject: None,
        last_step: None,
        node_id: None,
        node_name: None,
        duration_ms: None,
    });
    message
}

fn stream_all() -> Vec<RelayMessage> {
    stream(0, None).unwrap().messages
}

fn seeded_node(mesh_id: i64, name: &str, status: SessionStatus) -> AgentNode {
    let created = db::create_agent_node(db::NewAgentNode {
        mesh_id,
        name,
        path: "C:/repo/buildmesh",
        branch: "main",
        env: crate::models::EnvType::Windows,
        provider: "claude",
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
    db::update_agent_node_status(created.id, status).unwrap();
    db::get_agent_node_by_id(created.id).unwrap()
}

#[test]
fn only_exceptions_and_hard_outcomes_are_promoted() {
    let promoted = |message: &RoomMessage| category_of(message, false);

    assert_eq!(
        promoted(&status(7, "awaiting_input", 1)),
        Some(RelayCategory::NeedsYou)
    );
    assert_eq!(
        promoted(&status(7, "error", 1)),
        Some(RelayCategory::Failed)
    );
    assert_eq!(promoted(&status(7, "lost", 1)), Some(RelayCategory::Failed));
    assert_eq!(
        promoted(&pull_request("pr-merged/12", RoomPullRequestState::Merged)),
        Some(RelayCategory::PrMerged)
    );
    for state in ["completed", "failed", "cancelled"] {
        assert_eq!(
            promoted(&circuit(state)),
            Some(RelayCategory::CircuitOutcome)
        );
    }
    assert_eq!(
        promoted(&node_line("checkin/abc", 7, 1)),
        Some(RelayCategory::CheckIn)
    );

    for routine in [
        "running",
        "idle",
        "completed",
        "ready",
        "spawning",
        "suspended",
    ] {
        assert_eq!(
            promoted(&status(7, routine, 1)),
            None,
            "{routine} stays in the Channel"
        );
    }
    assert_eq!(
        promoted(&pull_request("pr/7/12", RoomPullRequestState::Open)),
        None
    );
    assert_eq!(
        promoted(&pull_request("pr-closed/12", RoomPullRequestState::Closed)),
        None
    );
    assert_eq!(promoted(&transcript(7, 1)), None);
    assert_eq!(promoted(&node_line("some-uuid", 7, 1)), None);
}

#[test]
fn a_question_is_promoted_and_stays_as_history_once_the_node_moves_on() {
    let _db = isolated();
    let waiters = ReplyWaiters::default();

    let asked = observe(&waiters, 3, &status(7, "awaiting_input", 100)).unwrap();
    assert_eq!(asked.len(), 1);
    assert_eq!(asked[0].category, RelayCategory::NeedsYou);
    assert_eq!(asked[0].mesh_id, Some(3));
    assert_eq!(
        asked[0].source_message_id.as_deref(),
        Some("status/7/100/awaiting_input")
    );
    assert_eq!(asked[0].resolved_at, None);
    assert_eq!(db::open_relay_messages().unwrap().len(), 1);

    let unrelated = observe(&waiters, 3, &status(8, "running", 150)).unwrap();
    assert_eq!(unrelated, [], "another node's status settles nothing");

    let resumed = observe(&waiters, 3, &status(7, "running", 200)).unwrap();
    assert_eq!(
        resumed.len(),
        1,
        "the routine status itself is not promoted"
    );
    assert_eq!(resumed[0].resolved_at, Some(200));
    assert!(resumed[0].seq > asked[0].seq);

    let history = stream_all();
    assert_eq!(history.len(), 1);
    assert_eq!(history[0].message.id, asked[0].message.id);
    assert_eq!(history[0].resolved_at, Some(200));
    assert_eq!(db::open_relay_messages().unwrap(), []);
}

#[test]
fn a_newer_question_from_the_same_node_settles_the_older_one() {
    let _db = isolated();
    let waiters = ReplyWaiters::default();
    observe(&waiters, 3, &status(7, "awaiting_input", 100)).unwrap();

    let changed = observe(&waiters, 3, &status(7, "awaiting_input", 300)).unwrap();

    assert_eq!(changed.len(), 2);
    let open = db::open_relay_messages().unwrap();
    assert_eq!(open.len(), 1);
    assert_eq!(open[0].message.at, 300);
}

#[test]
fn recording_the_same_channel_message_twice_promotes_it_once() {
    let _db = isolated();
    let waiters = ReplyWaiters::default();
    let merged = pull_request("pr-merged/12", RoomPullRequestState::Merged);

    assert_eq!(observe(&waiters, 3, &merged).unwrap().len(), 1);
    assert_eq!(observe(&waiters, 3, &merged).unwrap(), []);
    assert_eq!(stream_all().len(), 1);
}

#[test]
fn the_same_pull_request_number_in_two_meshes_is_two_milestones() {
    let _db = isolated();
    let waiters = ReplyWaiters::default();
    let merged = pull_request("pr-merged/12", RoomPullRequestState::Merged);

    observe(&waiters, 3, &merged).unwrap();
    observe(&waiters, 4, &merged).unwrap();

    let meshes: Vec<_> = stream_all().iter().map(|row| row.mesh_id).collect();
    assert_eq!(meshes, [Some(3), Some(4)]);
}

#[test]
fn only_the_next_reply_after_a_direct_message_flows_back() {
    let _db = isolated();
    let waiters = ReplyWaiters::default();

    assert_eq!(observe(&waiters, 3, &transcript(7, 50)).unwrap(), []);

    waiters.expect(7, 100);
    assert_eq!(
        observe(&waiters, 3, &transcript(7, 90)).unwrap(),
        [],
        "what the node said before the message was sent is not the reply"
    );
    assert_eq!(observe(&waiters, 3, &transcript(8, 150)).unwrap(), []);

    let reply = observe(&waiters, 3, &transcript(7, 200)).unwrap();
    assert_eq!(reply.len(), 1);
    assert_eq!(reply[0].category, RelayCategory::Reply);
    assert_eq!(reply[0].message.node_id, Some(7));

    assert_eq!(
        observe(&waiters, 3, &transcript(7, 300)).unwrap(),
        [],
        "later unprompted turns stay in the Channel"
    );
}

#[test]
fn a_paused_circuit_run_is_promoted_as_blocked_and_settles_when_it_moves_on() {
    let _db = isolated();
    let mesh = db::create_mesh("relay-run", "C:/relay-run").unwrap();
    let graph = crate::circuit::model::CircuitGraph::walking_skeleton("fix the flaky test")
        .to_json()
        .unwrap();
    let circuit = db::create_autopilot_circuit(mesh.id, "Issue loop", "", &graph).unwrap();
    let run_id = db::create_circuit_run(circuit.id, mesh.id, "manual:1", "{}").unwrap();

    db::set_circuit_run_state(run_id, "running").unwrap();
    assert_eq!(observe_circuit_run(run_id, 100).unwrap(), []);

    db::set_circuit_run_state(run_id, "paused").unwrap();
    let blocked = observe_circuit_run(run_id, 200).unwrap();
    assert_eq!(blocked.len(), 1);
    assert_eq!(blocked[0].category, RelayCategory::Blocked);
    assert_eq!(blocked[0].mesh_id, Some(mesh.id));
    assert_eq!(
        blocked[0].message.text,
        "Issue loop is paused and waiting for you"
    );
    assert_eq!(
        observe_circuit_run(run_id, 250).unwrap(),
        [],
        "promoted once"
    );

    db::set_circuit_run_state(run_id, "running").unwrap();
    let resumed = observe_circuit_run(run_id, 300).unwrap();
    assert_eq!(resumed.len(), 1);
    assert_eq!(resumed[0].resolved_at, Some(300));
    assert_eq!(
        stream_all().len(),
        1,
        "the settled card stays in the stream"
    );

    db::set_circuit_run_state(run_id, "paused").unwrap();
    let again = observe_circuit_run(run_id, 400).unwrap();
    assert_eq!(again.len(), 1, "a second pause reopens the card");
    assert_eq!(again[0].resolved_at, None);
    assert!(again[0].seq > resumed[0].seq);
    assert_eq!(observe_circuit_run(run_id, 450).unwrap(), []);
    let stream = stream_all();
    assert_eq!(stream.len(), 1);
    assert_eq!(stream[0].resolved_at, None);
}

#[test]
fn reconcile_settles_cards_whose_node_no_longer_waits() {
    let _db = isolated();
    let mesh = db::create_mesh("relay-reconcile", "C:/relay-reconcile").unwrap();
    let waiting = seeded_node(mesh.id, "waiting", SessionStatus::AwaitingInput);
    let resumed = seeded_node(mesh.id, "resumed", SessionStatus::Running);
    let waiters = ReplyWaiters::default();
    observe(
        &waiters,
        mesh.id,
        &status(waiting.id, "awaiting_input", 100),
    )
    .unwrap();
    observe(
        &waiters,
        mesh.id,
        &status(resumed.id, "awaiting_input", 110),
    )
    .unwrap();
    observe(&waiters, mesh.id, &status(999_001, "awaiting_input", 120)).unwrap();

    let settled = reconcile(&[waiting.clone(), resumed.clone()], 500).unwrap();

    let mut settled_nodes: Vec<_> = settled.iter().map(|row| row.message.node_id).collect();
    settled_nodes.sort();
    let mut expected = [Some(resumed.id), Some(999_001)];
    expected.sort();
    assert_eq!(settled_nodes, expected);
    let open = db::open_relay_messages().unwrap();
    assert_eq!(open.len(), 1);
    assert_eq!(open[0].message.node_id, Some(waiting.id));
    assert_eq!(reconcile(&[waiting, resumed], 600).unwrap(), []);
}

fn target(kind: RelayTargetKind, mesh_id: i64, node_id: Option<i64>) -> RelayTarget {
    RelayTarget {
        kind,
        mesh_id,
        node_id,
    }
}

#[test]
fn the_composer_routes_by_who_is_addressed() {
    use RelayTargetKind::{Mesh, Node};

    assert_eq!(route(&[]).unwrap(), Route::Companion(None));
    assert_eq!(
        route(&[target(Mesh, 3, None)]).unwrap(),
        Route::Companion(Some(3))
    );
    assert_eq!(
        route(&[
            target(Node, 3, Some(7)),
            target(Node, 4, Some(9)),
            target(Node, 3, Some(7)),
        ])
        .unwrap(),
        Route::Nodes(vec![(3, 7), (4, 9)])
    );

    for refused in [
        vec![target(Mesh, 3, None), target(Mesh, 4, None)],
        vec![target(Mesh, 3, None), target(Node, 3, Some(7))],
        vec![target(Node, 3, None)],
        (0..RELAY_SEND_MAX_TARGETS as i64 + 1)
            .map(|id| target(Node, 3, Some(id)))
            .collect(),
    ] {
        assert!(matches!(route(&refused), Err(RoomError::Invalid(_))));
    }
}

fn task(mesh_id: Option<i64>, relay: bool) -> CompanionTask {
    CompanionTask {
        id: "task-1".to_string(),
        revision: 3,
        generation: 1,
        prompt: "Catch me up".to_string(),
        mesh_id,
        relay,
        status: "running".to_string(),
        steps: Vec::new(),
        confirmation: None,
        response: None,
        error: None,
        navigation: None,
    }
}

#[test]
fn an_omnibar_ask_stays_out_of_relay_until_it_is_surfaced_there() {
    let state = CompanionState::default();
    let (started, _cancel) = state
        .start_on("Catch me up".to_string(), None, false)
        .unwrap();
    assert_eq!(companion_entries(&started, 100), []);

    let surfaced = state
        .surface_in_relay(&started.id)
        .expect("the first surfacing reports the task");
    assert!(surfaced.relay);
    assert_eq!(surfaced.revision, started.revision + 1);
    assert_eq!(
        state.surface_in_relay(&started.id).map(|task| task.id),
        None
    );

    let entries = companion_entries(&surfaced, 100);
    assert_eq!(entries.len(), 1);
    assert_eq!(entries[0].category, RelayCategory::Directive);
    assert_eq!(entries[0].message.kind, RoomMessageKind::User);
    assert_eq!(entries[0].message.text, "Catch me up");
}

#[test]
fn a_relay_task_records_the_question_then_the_answer_or_the_failure() {
    let mut answered = task(Some(3), true);
    answered.response = Some("Two nodes need you.".to_string());
    let entries = companion_entries(&answered, 100);
    assert_eq!(
        entries.iter().map(|row| row.category).collect::<Vec<_>>(),
        [RelayCategory::Directive, RelayCategory::Companion]
    );
    assert_eq!(entries[1].mesh_id, Some(3));
    assert_eq!(entries[1].message.kind, RoomMessageKind::Assistant);
    assert_eq!(entries[1].message.status, None);

    let mut failed = task(None, true);
    failed.status = "error".to_string();
    failed.error = Some("Companion CLI timed out after 180 seconds".to_string());
    let entries = companion_entries(&failed, 100);
    assert_eq!(
        entries[1].message.text,
        "Companion CLI timed out after 180 seconds"
    );
    assert_eq!(
        entries[1].message.status.as_deref(),
        Some("error"),
        "a runner failure is marked so the stream can show it as one"
    );
}

#[test]
fn a_cross_mesh_action_card_persists_without_a_mesh_and_updates_in_place() {
    let _db = isolated();
    let mut card = crate::companion::actions::card(
        RoomActionKind::MessageNodes,
        "task-1",
        "Send a message to 2 nodes",
        vec![("Recipients", "api / fix-login, web / fix-nav".to_string())],
    );
    let proposed = action_entry("task-1", 0, 100, None, &card);
    assert_eq!(proposed.mesh_id, None);
    let first = db::record_relay_message(&proposed, true).unwrap().unwrap();

    card.state = RoomActionState::Partial;
    let settled = db::record_relay_message(&action_entry("task-1", 0, 100, None, &card), true)
        .unwrap()
        .unwrap();

    let rows = stream_all();
    assert_eq!(rows.len(), 1, "one card, updated in place");
    assert_eq!(rows[0].category, RelayCategory::Action);
    assert_eq!(rows[0].mesh_id, None);
    assert_eq!(
        rows[0].message.action.as_ref().map(|action| action.state),
        Some(RoomActionState::Partial)
    );
    assert!(settled.seq > first.seq);
}

#[test]
fn a_read_position_must_be_real_and_never_moves_back() {
    let _db = isolated();

    assert!(matches!(
        advance_cursor(None, 0),
        Err(RoomError::Invalid(_))
    ));
    assert!(matches!(
        advance_cursor(Some(987_654), 100),
        Err(RoomError::NotFound(_))
    ));

    let first = advance_cursor(None, 500)
        .unwrap()
        .expect("the cursor moved");
    assert_eq!((first.scope.as_str(), first.read_at), ("relay", 500));
    assert_eq!(advance_cursor(None, 400).unwrap(), None);

    let mesh = db::create_mesh("relay-read", "C:/relay-read").unwrap();
    let moved = advance_cursor(Some(mesh.id), 700).unwrap().unwrap();
    assert_eq!(moved.scope, format!("mesh/{}", mesh.id));
    let unread = unread().unwrap();
    assert_eq!(unread.meshes.len(), 1);
    assert_eq!(
        (unread.meshes[0].mesh_id, unread.meshes[0].read_at),
        (mesh.id, 700)
    );
}

#[test]
fn a_check_in_is_validated_and_promoted_from_the_channel() {
    let _db = isolated();
    let mesh = db::create_mesh("relay-checkin", "C:/relay-checkin").unwrap();
    let other = db::create_mesh("relay-checkin-other", "C:/relay-checkin-other").unwrap();
    let node = seeded_node(mesh.id, "fix-login", SessionStatus::Running);

    assert!(matches!(
        check_in_message(mesh.id, None, "   ", 100),
        Err(RoomError::Invalid(_))
    ));
    assert!(matches!(
        check_in_message(other.id, Some(node.id), "Phase one is done", 100),
        Err(RoomError::NotFound(_))
    ));

    let from_node = check_in_message(mesh.id, Some(node.id), " Phase one is done ", 100).unwrap();
    assert_eq!(from_node.text, "Phase one is done");
    assert_eq!(from_node.author, "fix-login");
    assert_eq!(from_node.node_id, Some(node.id));
    let from_operator = check_in_message(mesh.id, None, "Paused for the release", 110).unwrap();
    assert_eq!(from_operator.kind, RoomMessageKind::User);

    let promoted = observe(&ReplyWaiters::default(), mesh.id, &from_node).unwrap();
    assert_eq!(promoted.len(), 1);
    assert_eq!(promoted[0].category, RelayCategory::CheckIn);
}

#[test]
fn a_directive_that_reached_the_terminal_but_not_its_channel_is_reported_against_its_node() {
    let delivered = mesh_room::Delivered {
        name: "fix-login".to_string(),
        receipt: Some("Staged; press Enter to submit".to_string()),
        unrecorded: Some(("fix-login".to_string(), "disk full".to_string())),
    };

    let failure = channel_copy_failure(&delivered, 7).expect("the Channel copy failed");

    assert_eq!(failure.target, "fix-login");
    assert_eq!(failure.node_id, Some(7));
    assert_eq!(
        failure.message,
        "Delivered, but the room could not record it: disk full"
    );
}

#[test]
fn a_directive_whose_channel_copy_was_recorded_reports_nothing() {
    let delivered = mesh_room::Delivered {
        name: "fix-login".to_string(),
        receipt: None,
        unrecorded: None,
    };

    assert!(channel_copy_failure(&delivered, 7).is_none());
}

#[test]
fn a_substantive_message_is_promoted_as_progress_and_a_short_one_is_not() {
    let _db = isolated();
    let waiters = ReplyWaiters::default();
    let mut finding = transcript(7, 100);
    finding.text = "I've spotted the issue: the cookie expires early.".to_string();

    assert_eq!(observe(&waiters, 3, &transcript(7, 90)).unwrap(), []);
    let promoted = observe(&waiters, 3, &finding).unwrap();
    assert_eq!(promoted.len(), 1);
    assert_eq!(promoted[0].category, RelayCategory::Progress);

    waiters.expect(7, 150);
    finding.id = "transcript/7/200".to_string();
    finding.at = 200;
    assert_eq!(
        observe(&waiters, 3, &finding).unwrap()[0].category,
        RelayCategory::Reply,
        "an awaited answer stays a reply"
    );
    assert_eq!(db::recent_relay_milestones(30).unwrap(), []);
}

#[test]
fn a_run_outcome_that_gains_its_name_replaces_the_promoted_row() {
    let _db = isolated();
    let waiters = ReplyWaiters::default();
    let mut outcome = circuit("completed");
    observe(&waiters, 3, &outcome).unwrap();

    outcome.text = "Review finished: fix-login".to_string();
    assert_eq!(observe(&waiters, 3, &outcome).unwrap().len(), 1);
    assert_eq!(observe(&waiters, 3, &outcome).unwrap(), []);

    let stream = stream_all();
    assert_eq!(stream.len(), 1);
    assert_eq!(stream[0].message.text, "Review finished: fix-login");
}
