use std::cell::RefCell;
use std::time::{Duration, Instant};

use super::*;
use crate::agent::session_lifecycle::{
    HookSignalDetail, InputRequest, LifecycleKind, SemanticTurnKind, SemanticTurnPayload,
};
use crate::db::test_support::isolated;
use crate::models::{RoomEvent, RoomMessageKind, RoomPullRequestState, SessionStatus};
use crate::services::transcript_reader::TranscriptGlance;

const REPO: &str = "https://github.com/alondero/buildmesh";

type Post = (i64, RoomMessage, bool, Vec<String>);

#[derive(Default)]
struct Recorded {
    posts: RefCell<Vec<Post>>,
}

impl RoomWriter for Recorded {
    fn post(
        &self,
        mesh_id: i64,
        message: RoomMessage,
        replace: bool,
        drop_ids: Vec<String>,
    ) -> Result<(), RoomError> {
        db::append_room_message(mesh_id, &message, replace, &drop_ids)
            .map_err(|error| RoomError::Internal(error.to_string()))?;
        self.posts
            .borrow_mut()
            .push((mesh_id, message, replace, drop_ids));
        Ok(())
    }
}

impl Recorded {
    fn count(&self) -> usize {
        self.posts.borrow().len()
    }
}

fn room(mesh_id: i64) -> Vec<RoomMessage> {
    db::list_room_messages(mesh_id).unwrap()
}

fn ids(mesh_id: i64) -> Vec<String> {
    room(mesh_id)
        .into_iter()
        .map(|message| message.id)
        .collect()
}

fn node(id: i64, mesh_id: i64, name: &str) -> AgentNode {
    AgentNode {
        id,
        mesh_id,
        name: name.to_string(),
        status: SessionStatus::Running,
        ..AgentNode::default()
    }
}

fn seeded_node(mesh_id: i64, name: &str) -> AgentNode {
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
    db::get_agent_node_by_id(created.id).unwrap()
}

fn line(id: &str, author: &str, node_id: i64, at: i64, text: &str) -> RoomMessage {
    RoomMessage {
        id: id.to_string(),
        author: author.to_string(),
        kind: RoomMessageKind::Node,
        text: text.to_string(),
        at,
        node_id: Some(node_id),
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

fn lifecycle(
    node_id: i64,
    kind: LifecycleKind,
    status: SessionStatus,
    message: &str,
    timestamp: &str,
) -> LifecycleChangedPayload {
    let detail = HookSignalDetail {
        message: Some(message.to_string()),
        ..Default::default()
    };
    let mut payload = LifecycleChangedPayload::new(node_id, kind, status, &detail, "");
    payload.timestamp = timestamp.to_string();
    payload
}

fn glance(node_id: i64, last: Option<&str>, after_prompt: bool, updated_at: i64) -> NodeGlance {
    NodeGlance {
        node_id,
        status: SessionStatus::Ready,
        observed_at_ms: updated_at + 500,
        status_since_ms: None,
        session_started_at_ms: None,
        created_at_ms: 0,
        transcript: Some(TranscriptGlance {
            last_prompt: Some("Fix the parser".to_string()),
            last_message: last.map(str::to_string),
            message_after_prompt: after_prompt,
            activity: Vec::new(),
            tool_calls_since_prompt: 0,
            updated_at_ms: Some(updated_at),
            said: Vec::new(),
        }),
        transcript_unavailable: None,
    }
}

fn open_pull(number: i64, title: &str, draft: bool) -> OpenPullRequest {
    OpenPullRequest {
        number,
        url: format!("{REPO}/pull/{number}"),
        title: title.to_string(),
        draft,
    }
}

fn closed_pull(number: i64, merged_at: Option<&str>, author: &str) -> ClosedPullRequest {
    ClosedPullRequest {
        number,
        url: format!("{REPO}/pull/{number}"),
        title: format!("PR {number}"),
        author: author.to_string(),
        merged_at: merged_at.map(str::to_string),
    }
}

fn feed_pull(
    number: i64,
    head_ref: &str,
    head_owner: &str,
    merged_at: Option<&str>,
) -> GitHubPullRequest {
    GitHubPullRequest {
        number,
        title: format!("PR {number}"),
        body: String::new(),
        url: format!("{REPO}/pull/{number}"),
        state: if merged_at.is_some() {
            "closed"
        } else {
            "open"
        }
        .to_string(),
        draft: false,
        merged_at: merged_at.map(str::to_string),
        head_ref: head_ref.to_string(),
        head_repo_owner: head_owner.to_string(),
        head_repo_clone_url: String::new(),
        head_sha: String::new(),
        author: "alondero".to_string(),
        mergeable: None,
        mergeable_state: "unknown".to_string(),
        checks_state: None,
        review_decision: None,
    }
}

fn record_open_pull_request(
    writer: &dyn RoomWriter,
    node: &AgentNode,
    pr: &OpenPullRequest,
    now_ms: i64,
) -> Result<bool, RoomError> {
    let mut room = db::list_room_messages(node.mesh_id).unwrap();
    post_open_pull_request(writer, node, pr, &mut room, now_ms)
}

fn record_closed_pull_request(
    writer: &dyn RoomWriter,
    mesh_id: i64,
    pr: &ClosedPullRequest,
    observed_at_ms: i64,
) -> Result<bool, RoomError> {
    let mut room = db::list_room_messages(mesh_id).unwrap();
    post_closed_pull_request(writer, mesh_id, pr, &mut room, observed_at_ms)
}

fn on_branch(node: AgentNode, branch: &str) -> NodeBranch {
    NodeBranch {
        node,
        branch: branch.to_string(),
        owner: Some("alondero".to_string()),
    }
}

fn check_pull_requests(
    writer: &dyn RoomWriter,
    mesh_id: i64,
    branches: &[NodeBranch],
    open: &[GitHubPullRequest],
    closed: &[GitHubPullRequest],
    now_ms: i64,
) {
    let lookup = |number: i64| -> Result<PullRequestMergeState, String> {
        panic!("a listed pull request was looked up: #{number}")
    };
    let mut cursor = None;
    record_pull_requests(
        writer,
        mesh_id,
        branches,
        open,
        closed,
        &mut cursor,
        lookup,
        now_ms,
    )
    .unwrap();
}

fn merge_state(state: &str, merged_at: Option<&str>) -> PullRequestMergeState {
    PullRequestMergeState {
        merged: merged_at.is_some(),
        state: state.to_string(),
        merged_at: merged_at.map(str::to_string),
    }
}

fn open_cards(writer: &dyn RoomWriter, numbers: std::ops::RangeInclusive<i64>) {
    for number in numbers {
        let opener = node(number, 1, &format!("node-{number}"));
        let pr = open_pull(number, &format!("PR {number}"), false);
        record_open_pull_request(writer, &opener, &pr, 1_000).unwrap();
    }
}

fn graph_json() -> String {
    crate::circuit::model::CircuitGraph::walking_skeleton("fix the flaky test")
        .to_json()
        .unwrap()
}

fn ms(value: &str) -> i64 {
    chrono::DateTime::parse_from_rfc3339(value)
        .unwrap()
        .timestamp_millis()
}

#[test]
fn a_question_carries_its_answers_and_the_identity_of_the_request() {
    let mut payload = lifecycle(
        3,
        LifecycleKind::QuestionRequested,
        SessionStatus::AwaitingInput,
        "Which parser should I use?",
        "2026-12-14T10:00:00Z",
    );
    payload.request = Some(InputRequest {
        choices: vec!["Existing parser".to_string(), "New parser".to_string()],
    });

    let message = status_message(&node(3, 1, "diff-panel-refactor"), &payload, 1);

    assert_eq!(message.id, "status/3/2026-12-14T10:00:00Z/awaiting_input");
    assert_eq!(message.event, Some(RoomEvent::Question));
    assert_eq!(message.status.as_deref(), Some("awaiting_input"));
    assert_eq!(message.node_id, Some(3));
    assert_eq!(message.author, "diff-panel-refactor");
    assert_eq!(message.kind, RoomMessageKind::Node);
    assert_eq!(message.at, ms("2026-12-14T10:00:00Z"));
    assert_eq!(
        message.choices,
        Some(vec![
            "Existing parser".to_string(),
            "New parser".to_string()
        ])
    );
    assert_eq!(
        message.request_key.as_deref(),
        Some("question_requested@2026-12-14T10:00:00Z")
    );
    assert_eq!(
        message.text,
        "Which parser should I use?\n- Existing parser\n- New parser"
    );
}

#[test]
fn a_permission_prompt_is_a_question_without_answer_choices() {
    let payload = lifecycle(
        3,
        LifecycleKind::PermissionRequested,
        SessionStatus::AwaitingInput,
        "Allow Bash?",
        "2026-12-14T10:00:00Z",
    );

    let message = status_message(&node(3, 1, "n"), &payload, 1);

    assert_eq!(message.event, Some(RoomEvent::Question));
    assert_eq!(message.choices, None);
    assert_eq!(
        message.request_key.as_deref(),
        Some("permission_requested@2026-12-14T10:00:00Z")
    );
}

#[test]
fn a_status_line_reads_the_turn_description_then_the_message_then_a_label() {
    let mut payload = lifecycle(
        2,
        LifecycleKind::TurnCompleted,
        SessionStatus::Ready,
        "Turn finished",
        "2026-12-14T10:00:00Z",
    );
    payload.semantic_turn = Some(SemanticTurnPayload {
        node_id: 2,
        kind: SemanticTurnKind::PermissionRequest,
        description: "Wants to run the tests".to_string(),
    });
    let described = status_message(&node(2, 1, "n"), &payload, 1);
    assert_eq!(described.text, "Wants to run the tests");
    assert_eq!(described.event, Some(RoomEvent::Status));
    assert_eq!(described.request_key, None);

    payload.semantic_turn = None;
    assert_eq!(
        status_message(&node(2, 1, "n"), &payload, 1).text,
        "Turn finished"
    );

    payload.message = Some(String::new());
    assert_eq!(status_message(&node(2, 1, "n"), &payload, 1).text, "Ready");

    payload.kind = LifecycleKind::BackgroundRunning;
    payload.status = SessionStatus::Running;
    assert_eq!(
        status_message(&node(2, 1, "n"), &payload, 1).text,
        "Waiting for background work"
    );
}

#[test]
fn a_status_line_with_an_unreadable_timestamp_is_placed_now() {
    let payload = lifecycle(
        2,
        LifecycleKind::TurnCompleted,
        SessionStatus::Ready,
        "Done",
        "not a time",
    );
    assert_eq!(status_message(&node(2, 1, "n"), &payload, 4242).at, 4242);
}

#[test]
fn only_a_lifecycle_event_that_ends_a_turn_reads_the_transcript() {
    for kind in [
        LifecycleKind::TurnCompleted,
        LifecycleKind::InputRequired,
        LifecycleKind::PermissionRequested,
        LifecycleKind::QuestionRequested,
        LifecycleKind::BackgroundRunning,
        LifecycleKind::SessionExited,
        LifecycleKind::ProcessIdle,
        LifecycleKind::Error,
    ] {
        assert!(ends_turn(kind), "{kind:?} ends a turn");
    }
    for kind in [
        LifecycleKind::WorkResumed,
        LifecycleKind::ProcessRunning,
        LifecycleKind::SignalUnavailable,
        LifecycleKind::Archived,
        LifecycleKind::Lost,
    ] {
        assert!(!ends_turn(kind), "{kind:?} does not end a turn");
    }
}

#[test]
fn a_lifecycle_event_is_recorded_in_its_node_mesh_room_once() {
    let _db = isolated();
    let mesh = db::create_mesh("room", "C:/room-activity").unwrap();
    let asking = seeded_node(mesh.id, "fix-terminal-blank");
    let writer = Recorded::default();
    let payload = lifecycle(
        asking.id,
        LifecycleKind::QuestionRequested,
        SessionStatus::AwaitingInput,
        "Which parser?",
        "2026-12-14T10:00:00Z",
    );

    assert_eq!(
        record_lifecycle(&writer, &payload, 1).unwrap(),
        Some(mesh.id)
    );
    record_lifecycle(&writer, &payload, 1).unwrap();

    let stored = room(mesh.id);
    assert_eq!(stored.len(), 1);
    assert_eq!(stored[0].event, Some(RoomEvent::Question));
    assert_eq!(stored[0].author, "fix-terminal-blank");
}

#[test]
fn a_lifecycle_event_for_a_node_that_is_gone_records_nothing() {
    let _db = isolated();
    let writer = Recorded::default();
    let payload = lifecycle(
        987_654,
        LifecycleKind::TurnCompleted,
        SessionStatus::Ready,
        "Done",
        "2026-12-14T10:00:00Z",
    );
    assert_eq!(record_lifecycle(&writer, &payload, 1).unwrap(), None);
    assert_eq!(writer.count(), 0);
}

#[test]
fn a_finished_turn_posts_what_the_node_last_said_once() {
    let _db = isolated();
    let mesh = db::create_mesh("room", "C:/room-activity").unwrap();
    let worker = seeded_node(mesh.id, "fix-terminal-blank");
    let writer = Recorded::default();
    let said = glance(
        worker.id,
        Some("## Done\nRepainted the terminal."),
        true,
        5_000,
    );

    assert!(record_transcript(&writer, &worker, &said, None).unwrap());
    assert!(!record_transcript(&writer, &worker, &said, None).unwrap());
    let later = glance(
        worker.id,
        Some("## Done\nRepainted the terminal."),
        true,
        9_000,
    );
    assert!(!record_transcript(&writer, &worker, &later, None).unwrap());

    let stored = room(mesh.id);
    assert_eq!(stored.len(), 1);
    assert_eq!(stored[0].id, format!("transcript/{}/5000", worker.id));
    assert_eq!(stored[0].at, 5_000);
    assert_eq!(stored[0].event, Some(RoomEvent::Transcript));
    assert_eq!(stored[0].node_id, Some(worker.id));
    assert_eq!(stored[0].text, "## Done\nRepainted the terminal.");

    let next = glance(worker.id, Some("Opened the pull request."), true, 12_000);
    assert!(record_transcript(&writer, &worker, &next, None).unwrap());
    assert_eq!(room(mesh.id).len(), 2);
}

#[test]
fn a_transcript_with_no_answer_since_the_prompt_is_not_posted() {
    let worker = node(2, 1, "n");
    assert!(transcript_message(&worker, &glance(2, Some("old"), false, 1), None, None).is_none());
    assert!(transcript_message(&worker, &glance(2, None, true, 1), None, None).is_none());
    assert!(transcript_message(&worker, &glance(2, Some(""), true, 1), None, None).is_none());
    let mut unreadable = glance(2, Some("x"), true, 1);
    unreadable.transcript = None;
    assert!(transcript_message(&worker, &unreadable, None, None).is_none());
}

#[test]
fn an_archived_node_and_an_old_transcript_are_left_out() {
    let mut archived = node(2, 1, "n");
    archived.status = SessionStatus::Archived;
    assert!(transcript_message(&archived, &glance(2, Some("x"), true, 10), None, None).is_none());

    let worker = node(2, 1, "n");
    assert!(transcript_message(&worker, &glance(2, Some("x"), true, 10), None, Some(11)).is_none());
    assert!(transcript_message(&worker, &glance(2, Some("x"), true, 11), None, Some(11)).is_some());
}

#[test]
fn a_transcript_without_a_write_time_is_placed_when_it_was_read() {
    let mut read = glance(2, Some("x"), true, 0);
    read.transcript.as_mut().unwrap().updated_at_ms = None;
    read.observed_at_ms = 7_000;
    let message = transcript_message(&node(2, 1, "n"), &read, None, None).unwrap();
    assert_eq!(message.id, "transcript/2/7000");
    assert_eq!(message.at, 7_000);
}

#[test]
fn a_merged_pull_request_is_credited_to_the_node_that_opened_it_at_the_time_it_merged() {
    let _db = isolated();
    let writer = Recorded::default();
    let opener = node(2, 1, "fix-terminal-blank");
    let merged = closed_pull(42, Some("2026-12-14T09:30:00Z"), "alondero");

    record_open_pull_request(
        &writer,
        &opener,
        &open_pull(42, "Fix the parser", false),
        1_000,
    )
    .unwrap();
    assert_eq!(ids(1), vec!["pr/2/42".to_string()]);
    let opened = &room(1)[0];
    assert_eq!(
        opened.text,
        format!("Pull request #42 is open: Fix the parser — {REPO}/pull/42")
    );
    assert_eq!(
        opened.pr.as_ref().unwrap().state,
        RoomPullRequestState::Open
    );

    record_closed_pull_request(&writer, 1, &merged, 2_000).unwrap();
    record_closed_pull_request(&writer, 1, &merged, 3_000).unwrap();

    let stored = room(1);
    assert_eq!(stored.len(), 1);
    assert_eq!(stored[0].id, "pr-merged/42");
    assert_eq!(stored[0].node_id, Some(2));
    assert_eq!(stored[0].author, "fix-terminal-blank");
    assert_eq!(stored[0].kind, RoomMessageKind::Node);
    assert_eq!(stored[0].at, ms("2026-12-14T09:30:00Z"));
    assert_eq!(
        stored[0].pr.as_ref().unwrap().state,
        RoomPullRequestState::Merged
    );

    record_open_pull_request(
        &writer,
        &opener,
        &open_pull(42, "Fix the parser", false),
        4_000,
    )
    .unwrap();
    assert_eq!(ids(1), vec!["pr-merged/42".to_string()]);
}

#[test]
fn an_open_pull_request_is_one_card_that_follows_its_draft_state() {
    let _db = isolated();
    let writer = Recorded::default();
    let opener = node(2, 1, "fix-terminal-blank");

    record_open_pull_request(&writer, &opener, &open_pull(42, "Fix", true), 1_000).unwrap();
    assert_eq!(
        room(1)[0].text,
        format!("Pull request #42 is open (draft): Fix — {REPO}/pull/42")
    );
    record_open_pull_request(&writer, &opener, &open_pull(42, "Fix", true), 2_000).unwrap();
    assert_eq!(writer.count(), 1);

    record_open_pull_request(&writer, &opener, &open_pull(42, "Fix", false), 3_000).unwrap();
    let stored = room(1);
    assert_eq!(stored.len(), 1);
    assert_eq!(stored[0].at, 1_000);
    assert_eq!(stored[0].pr.as_ref().unwrap().draft, Some(false));
}

#[test]
fn a_pull_request_line_saved_by_an_earlier_version_is_upgraded_in_place() {
    let _db = isolated();
    let writer = Recorded::default();
    let legacy = line(
        "pr/2/50",
        "fix-terminal-blank",
        2,
        1_000,
        "Pull request #50 is open: Old line",
    );
    db::append_room_message(1, &legacy, false, &[]).unwrap();

    record_open_pull_request(
        &writer,
        &node(2, 1, "fix-terminal-blank"),
        &open_pull(50, "Old line", true),
        9_000,
    )
    .unwrap();

    let stored = room(1);
    assert_eq!(stored.len(), 1);
    assert_eq!(stored[0].at, 1_000);
    assert_eq!(stored[0].pr.as_ref().unwrap().draft, Some(true));
}

#[test]
fn a_merge_drops_every_open_card_for_that_pull_request() {
    let _db = isolated();
    let writer = Recorded::default();
    for (node_id, name) in [(3, "diff-panel-refactor"), (2, "fix-terminal-blank")] {
        let open = line(
            &format!("pr/{node_id}/51"),
            name,
            node_id,
            1_000 + node_id,
            "Pull request #51 is open",
        );
        db::append_room_message(1, &open, false, &[]).unwrap();
    }

    record_closed_pull_request(
        &writer,
        1,
        &closed_pull(51, Some("2026-12-14T09:30:00Z"), "alondero"),
        5_000,
    )
    .unwrap();

    let stored = room(1);
    assert_eq!(ids(1), vec!["pr-merged/51".to_string()]);
    assert_eq!(stored[0].kind, RoomMessageKind::Node);
    assert!(stored[0].node_id.is_some());
}

#[test]
fn a_merge_nobody_in_the_mesh_opened_is_reported_under_its_github_author() {
    let _db = isolated();
    let writer = Recorded::default();
    record_closed_pull_request(
        &writer,
        1,
        &closed_pull(7, Some("2026-12-14T09:30:00Z"), "dependabot"),
        5_000,
    )
    .unwrap();
    let stored = room(1);
    assert_eq!(stored[0].id, "pr-merged/7");
    assert_eq!(stored[0].author, "dependabot");
    assert_eq!(stored[0].kind, RoomMessageKind::System);
    assert_eq!(stored[0].node_id, None);

    record_closed_pull_request(
        &writer,
        1,
        &closed_pull(8, Some("2026-12-14T09:30:00Z"), ""),
        5_000,
    )
    .unwrap();
    assert_eq!(room(1)[1].author, "GitHub");
}

#[test]
fn a_pull_request_closed_without_merging_is_reported_only_when_a_node_raised_it() {
    let _db = isolated();
    let writer = Recorded::default();
    record_closed_pull_request(&writer, 1, &closed_pull(8, None, "stranger"), 5_000).unwrap();
    assert!(room(1).is_empty());

    record_open_pull_request(
        &writer,
        &node(3, 1, "diff-panel-refactor"),
        &open_pull(9, "Abandoned", false),
        1_000,
    )
    .unwrap();
    record_closed_pull_request(&writer, 1, &closed_pull(9, None, "alondero"), 5_000).unwrap();

    let stored = room(1);
    assert_eq!(ids(1), vec!["pr-closed/9".to_string()]);
    assert_eq!(stored[0].node_id, Some(3));
    assert_eq!(stored[0].at, 5_000);
    assert_eq!(
        stored[0].pr.as_ref().unwrap().state,
        RoomPullRequestState::Closed
    );
}

#[test]
fn a_node_is_matched_to_the_open_pull_request_for_its_branch_and_origin_owner() {
    let open = vec![
        feed_pull(10, "main", "alondero", None),
        feed_pull(11, "fix-parser", "someone", None),
        feed_pull(12, "fix-parser", "alondero", None),
        feed_pull(13, "same-repo", "", None),
    ];
    assert_eq!(
        node_pull_request("fix-parser", Some("Alondero"), &open).map(|pr| pr.number),
        Some(12)
    );
    assert_eq!(
        node_pull_request("same-repo", Some("alondero"), &open).map(|pr| pr.number),
        Some(13)
    );
    assert_eq!(
        node_pull_request("", Some("alondero"), &open).map(|pr| pr.number),
        None
    );
    assert_eq!(
        node_pull_request("fix-parser", None, &open).map(|pr| pr.number),
        None
    );
}

#[test]
fn a_repository_check_reports_openings_and_recent_merges_only() {
    let _db = isolated();
    let writer = Recorded::default();
    let now = ms("2026-12-14T12:00:00Z");
    let opener = node(2, 1, "fix-terminal-blank");
    let branches = vec![NodeBranch {
        node: opener,
        branch: "fix-parser".to_string(),
        owner: Some("alondero".to_string()),
    }];
    let open = vec![feed_pull(42, "fix-parser", "alondero", None)];
    let closed = vec![
        feed_pull(10, "x", "alondero", Some("2026-12-14T11:00:00Z")),
        feed_pull(11, "x", "alondero", Some("2026-12-01T11:00:00Z")),
        feed_pull(12, "x", "alondero", None),
    ];

    check_pull_requests(&writer, 1, &branches, &open, &closed, now);

    let mut stored = ids(1);
    stored.sort();
    assert_eq!(
        stored,
        vec!["pr-merged/10".to_string(), "pr/2/42".to_string()]
    );
}

#[test]
fn an_old_merge_settles_the_open_cards_it_left_behind_and_adds_no_others() {
    let _db = isolated();
    let writer = Recorded::default();
    let merged_at = "2026-12-01T11:00:00Z";
    let branches = [
        on_branch(node(2, 1, "fix-terminal-blank"), "fix-parser"),
        on_branch(node(3, 1, "diff-panel-refactor"), "fix-parser"),
    ];
    let open = [feed_pull(42, "fix-parser", "alondero", None)];
    let closed = [
        feed_pull(42, "fix-parser", "alondero", Some(merged_at)),
        feed_pull(11, "x", "alondero", Some(merged_at)),
    ];

    let opened_at = ms("2026-12-01T09:00:00Z");
    check_pull_requests(&writer, 1, &branches, &open, &[], opened_at);
    assert_eq!(ids(1), vec!["pr/2/42".to_string(), "pr/3/42".to_string()]);
    let now = ms("2026-12-14T12:00:00Z");
    check_pull_requests(&writer, 1, &branches, &[], &closed, now);

    let stored = room(1);
    assert_eq!(ids(1), vec!["pr-merged/42".to_string()]);
    assert_eq!(stored[0].node_id, Some(2));
    assert_eq!(stored[0].author, "fix-terminal-blank");
    assert_eq!(stored[0].at, ms(merged_at));
}

#[test]
fn a_reopened_pull_request_is_open_again_for_every_node_on_its_branch() {
    let _db = isolated();
    let writer = Recorded::default();
    let branches = [
        on_branch(node(2, 1, "fix-terminal-blank"), "fix-parser"),
        on_branch(node(3, 1, "diff-panel-refactor"), "fix-parser"),
    ];
    let pull = [feed_pull(42, "fix-parser", "alondero", None)];

    check_pull_requests(&writer, 1, &branches, &pull, &[], 1_000);
    check_pull_requests(&writer, 1, &branches, &[], &pull, 2_000);
    assert_eq!(ids(1), vec!["pr-closed/42".to_string()]);
    check_pull_requests(&writer, 1, &branches, &pull, &[], 3_000);

    assert_eq!(ids(1), vec!["pr/2/42".to_string(), "pr/3/42".to_string()]);
    for card in room(1) {
        assert_eq!(card.at, 3_000);
        assert_eq!(card.pr.unwrap().state, RoomPullRequestState::Open);
    }
}

#[test]
fn a_reopened_pull_request_that_closes_again_has_one_card_for_the_latest_close() {
    let _db = isolated();
    let writer = Recorded::default();
    let branches = [on_branch(node(2, 1, "fix-terminal-blank"), "fix-parser")];
    let pull = [feed_pull(42, "fix-parser", "alondero", None)];

    check_pull_requests(&writer, 1, &branches, &pull, &[], 1_000);
    check_pull_requests(&writer, 1, &branches, &[], &pull, 2_000);
    check_pull_requests(&writer, 1, &branches, &pull, &[], 3_000);
    check_pull_requests(&writer, 1, &branches, &[], &pull, 4_000);

    let stored = room(1);
    assert_eq!(ids(1), vec!["pr-closed/42".to_string()]);
    assert_eq!(stored[0].node_id, Some(2));
    assert_eq!(stored[0].at, 4_000);
}

#[test]
fn a_reopened_pull_request_that_merges_is_credited_to_its_node_and_stays_merged() {
    let _db = isolated();
    let writer = Recorded::default();
    let branches = [on_branch(node(2, 1, "fix-terminal-blank"), "fix-parser")];
    let pull = [feed_pull(42, "fix-parser", "alondero", None)];
    let merged_at = "2026-12-14T09:30:00Z";
    let merged = [feed_pull(42, "fix-parser", "alondero", Some(merged_at))];

    check_pull_requests(&writer, 1, &branches, &pull, &[], 1_000);
    check_pull_requests(&writer, 1, &branches, &[], &pull, 2_000);
    check_pull_requests(&writer, 1, &branches, &pull, &[], 3_000);
    check_pull_requests(&writer, 1, &branches, &[], &merged, 4_000);
    check_pull_requests(&writer, 1, &branches, &pull, &[], 5_000);

    let stored = room(1);
    assert_eq!(ids(1), vec!["pr-merged/42".to_string()]);
    assert_eq!(stored[0].node_id, Some(2));
    assert_eq!(stored[0].at, ms(merged_at));
}

#[test]
fn a_merge_replaces_the_closed_card_when_the_reopening_was_never_seen() {
    let _db = isolated();
    let writer = Recorded::default();
    let now = ms("2026-12-14T12:00:00Z");
    for (mesh_id, merged_at) in [(1, "2026-12-14T09:30:00Z"), (2, "2026-12-01T09:30:00Z")] {
        let opener = node(2, mesh_id, "fix-terminal-blank");
        let branches = [on_branch(opener, "fix-parser")];
        let pull = [feed_pull(42, "fix-parser", "alondero", None)];
        let merged = [feed_pull(42, "fix-parser", "alondero", Some(merged_at))];

        check_pull_requests(&writer, mesh_id, &branches, &pull, &[], 1_000);
        check_pull_requests(&writer, mesh_id, &branches, &[], &pull, 2_000);
        check_pull_requests(&writer, mesh_id, &branches, &[], &merged, now);

        let stored = room(mesh_id);
        assert_eq!(ids(mesh_id), vec!["pr-merged/42".to_string()]);
        assert_eq!(stored[0].node_id, Some(2));
        assert_eq!(stored[0].author, "fix-terminal-blank");
        assert_eq!(stored[0].at, ms(merged_at));
    }
}

#[test]
fn a_closed_pull_request_is_not_posted_again_while_the_closed_feed_lists_it() {
    let _db = isolated();
    let writer = Recorded::default();
    let branches = [on_branch(node(2, 1, "fix-terminal-blank"), "fix-parser")];
    let pull = [feed_pull(42, "fix-parser", "alondero", None)];

    check_pull_requests(&writer, 1, &branches, &pull, &pull, 1_000);
    assert_eq!(ids(1), vec!["pr-closed/42".to_string()]);
    let posted = writer.count();

    check_pull_requests(&writer, 1, &branches, &pull, &pull, 2_000);
    check_pull_requests(&writer, 1, &branches, &[], &pull, 3_000);

    assert_eq!(writer.count(), posted);
    assert_eq!(room(1)[0].at, 1_000);
}

#[test]
fn a_card_no_feed_lists_is_settled_only_when_github_says_its_pull_request_is_closed() {
    let _db = isolated();
    let writer = Recorded::default();
    let merged_at = "2026-12-01T09:30:00Z";
    let now = ms("2026-12-14T12:00:00Z");
    open_cards(&writer, 41..=45);
    let lookup = |number| match number {
        41 => Err("GitHub did not answer".to_string()),
        42 => Ok(merge_state("closed", Some(merged_at))),
        43 => Ok(merge_state("closed", None)),
        44 => Ok(merge_state("open", None)),
        _ => Ok(merge_state("", None)),
    };

    let mut cursor = None;
    record_pull_requests(&writer, 1, &[], &[], &[], &mut cursor, lookup, now).unwrap();

    let stored = room(1);
    assert_eq!(
        ids(1),
        vec![
            "pr/41/41".to_string(),
            "pr/44/44".to_string(),
            "pr/45/45".to_string(),
            "pr-merged/42".to_string(),
            "pr-closed/43".to_string(),
        ]
    );
    assert_eq!(stored[3].node_id, Some(42));
    assert_eq!(stored[3].at, ms(merged_at));
    assert_eq!(
        stored[3].text,
        format!("Pull request #42 merged: PR 42 — {REPO}/pull/42")
    );
    assert_eq!(stored[4].node_id, Some(43));
    assert_eq!(stored[4].at, now);
}

#[test]
fn a_check_looks_up_at_most_five_pull_requests_and_none_a_feed_lists() {
    let _db = isolated();
    let writer = Recorded::default();
    open_cards(&writer, 41..=43);
    let second_card = open_pull(43, "PR 43", false);
    let second_node = node(2, 1, "diff-panel-refactor");
    record_open_pull_request(&writer, &second_node, &second_card, 1_000).unwrap();
    open_cards(&writer, 44..=49);
    let open = [feed_pull(41, "x", "alondero", None)];
    let closed = [feed_pull(42, "x", "alondero", None)];
    let asked = RefCell::new(Vec::new());
    let lookup = |number| {
        asked.borrow_mut().push(number);
        Ok(merge_state("open", None))
    };

    let mut cursor = None;
    record_pull_requests(&writer, 1, &[], &open, &closed, &mut cursor, lookup, 2_000).unwrap();

    assert_eq!(asked.into_inner(), vec![43, 44, 45, 46, 47]);
}

#[test]
fn subsequent_checks_rotate_past_five_open_or_failing_unlisted_cards() {
    let _db = isolated();
    let writer = Recorded::default();
    open_cards(&writer, 41..=47);
    let asked = RefCell::new(Vec::new());
    let mut cursor = None;
    let mut lookup = |number| {
        asked.borrow_mut().push(number);
        match number {
            41..=43 => Err("not found".to_string()),
            44 | 45 => Ok(merge_state("open", None)),
            _ => Ok(merge_state("closed", Some("2026-12-01T09:30:00Z"))),
        }
    };

    record_pull_requests(&writer, 1, &[], &[], &[], &mut cursor, &mut lookup, 2_000).unwrap();
    assert_eq!(asked.borrow().as_slice(), &[41, 42, 43, 44, 45]);
    asked.borrow_mut().clear();

    record_pull_requests(&writer, 1, &[], &[], &[], &mut cursor, &mut lookup, 3_000).unwrap();
    assert_eq!(asked.into_inner(), vec![46, 47, 41, 42, 43]);
    assert!(ids(1).contains(&"pr-merged/46".to_string()));
    assert!(ids(1).contains(&"pr-merged/47".to_string()));
}

#[test]
fn a_finished_circuit_run_is_reported_once_and_a_running_or_old_one_is_not() {
    let _db = isolated();
    let mesh = db::create_mesh("room", "C:/room-activity").unwrap();
    let circuit = db::create_autopilot_circuit(mesh.id, "Issue loop", "", &graph_json()).unwrap();
    let run = |identity: &str, state: &str| {
        let id = db::create_circuit_run(circuit.id, mesh.id, identity, "{}").unwrap();
        db::set_circuit_run_state(id, state).unwrap();
        id
    };
    let done = run("manual:1", "completed");
    let failed = run("manual:2", "failed");
    let running = run("manual:3", "running");
    let old = run("manual:4", "completed");
    db::write_conn()
        .execute(
            "UPDATE autopilot_circuit_runs SET updated_at = '2026-11-01 10:00:00' WHERE id = ?1",
            [old],
        )
        .unwrap();
    let writer = Recorded::default();
    let horizon = chrono::Utc::now().timestamp_millis() - ACTIVITY_BACKFILL_MS;

    assert!(record_circuit_run(&writer, done, None).unwrap());
    assert!(!record_circuit_run(&writer, running, None).unwrap());
    record_mesh_circuit_runs(&writer, mesh.id, horizon).unwrap();
    record_mesh_circuit_runs(&writer, mesh.id, horizon).unwrap();

    let mut stored = ids(mesh.id);
    stored.sort();
    assert_eq!(
        stored,
        vec![
            format!("circuit/{done}/completed"),
            format!("circuit/{failed}/failed")
        ]
    );
    let reported = room(mesh.id)
        .into_iter()
        .find(|message| message.id == format!("circuit/{done}/completed"))
        .unwrap();
    assert_eq!(reported.author, "Circuits");
    assert_eq!(reported.kind, RoomMessageKind::System);
    assert_eq!(reported.text, "Issue loop finished");
    assert_eq!(reported.circuit.unwrap().name, "Issue loop");
}

#[test]
fn a_cancelled_circuit_run_names_its_work_the_step_it_stopped_at_and_how_long_it_ran() {
    let _db = isolated();
    let mesh = db::create_mesh("room", "C:/room-activity-subject").unwrap();
    let circuit =
        db::create_autopilot_circuit(mesh.id, "Implementation", "", &graph_json()).unwrap();
    let run = db::create_circuit_run(
        circuit.id,
        mesh.id,
        "issue:7:ready",
        r#"{"issue.number":"7","issue.title":"Fix the login parser"}"#,
    )
    .unwrap();
    db::set_circuit_run_state(run, "cancelled").unwrap();
    let conn = db::write_conn();
    conn.execute(
        "UPDATE autopilot_circuit_runs
         SET created_at = '2026-12-14 10:00:00', updated_at = '2026-12-14 10:42:00' WHERE id = ?1",
        [run],
    )
    .unwrap();
    conn.execute(
        "INSERT INTO autopilot_circuit_run_steps (run_id, node_id, status, started_at)
         VALUES (?1, 'plan', 'completed', '2026-12-14 10:00:05'),
                (?1, 'agent_review', 'cancelled', '2026-12-14 10:30:00')",
        [run],
    )
    .unwrap();
    drop(conn);
    let writer = Recorded::default();

    assert!(record_circuit_run(&writer, run, None).unwrap());

    let reported = room(mesh.id).pop().unwrap();
    assert_eq!(
        reported.text,
        "Implementation was cancelled: Fix the login parser"
    );
    let circuit = reported.circuit.unwrap();
    assert_eq!(circuit.subject.as_deref(), Some("Fix the login parser"));
    assert_eq!(circuit.last_step.as_deref(), Some("agent_review"));
    assert_eq!(circuit.duration_ms, Some(42 * 60_000));
}

#[test]
fn a_ledger_timestamp_is_read_with_or_without_a_zone() {
    assert_eq!(
        ledger_timestamp_ms("2026-12-14 10:00:00"),
        Some(ms("2026-12-14T10:00:00Z"))
    );
    assert_eq!(
        ledger_timestamp_ms("2026-12-14T09:00:00Z"),
        Some(ms("2026-12-14T09:00:00Z"))
    );
    assert_eq!(ledger_timestamp_ms("yesterday"), None);
}

#[test]
fn a_migrated_local_room_gets_no_duplicate_cards_from_the_recorder() {
    let _db = isolated();
    let mesh = db::create_mesh("room", "C:/room-activity").unwrap();
    let fixer = seeded_node(mesh.id, "fix-terminal-blank");
    let refactor = seeded_node(mesh.id, "diff-panel-refactor");
    let circuit = db::create_autopilot_circuit(mesh.id, "Issue loop", "", &graph_json()).unwrap();
    let run_id = db::create_circuit_run(circuit.id, mesh.id, "manual:1", "{}").unwrap();
    db::set_circuit_run_state(run_id, "completed").unwrap();
    let mut legacy =
        include_str!("mesh_room_activity_fixtures/pre_migration_local_room.json").to_string();
    for (placeholder, id) in [
        ("__FIX__", fixer.id),
        ("__REFACTOR__", refactor.id),
        ("__RUN__", run_id),
    ] {
        legacy = legacy
            .replace(&format!("\"{placeholder}\""), &id.to_string())
            .replace(placeholder, &id.to_string());
    }
    let saved: Vec<RoomMessage> = serde_json::from_str(&legacy).unwrap();
    for message in &saved {
        db::append_room_message(mesh.id, message, false, &[]).unwrap();
    }
    let before = room(mesh.id);
    assert_eq!(before.len(), saved.len());
    let writer = Recorded::default();

    let mut question = lifecycle(
        refactor.id,
        LifecycleKind::QuestionRequested,
        SessionStatus::AwaitingInput,
        "Which parser should I use?",
        "2026-12-14T10:00:00Z",
    );
    question.request = Some(InputRequest {
        choices: vec!["Existing parser".to_string(), "New parser".to_string()],
    });
    record_lifecycle(&writer, &question, 1).unwrap();
    record_transcript(
        &writer,
        &fixer,
        &glance(
            fixer.id,
            Some("Repainted the terminal."),
            true,
            1_797_242_400_000,
        ),
        None,
    )
    .unwrap();
    record_circuit_run(&writer, run_id, None).unwrap();
    let branches = vec![
        NodeBranch {
            node: fixer.clone(),
            branch: "fix-terminal".to_string(),
            owner: Some("alondero".to_string()),
        },
        NodeBranch {
            node: refactor.clone(),
            branch: "diff-panel".to_string(),
            owner: Some("alondero".to_string()),
        },
    ];
    let mut open = feed_pull(44, "diff-panel", "alondero", None);
    open.title = "Split the diff panel".to_string();
    let mut merged = feed_pull(42, "fix-terminal", "alondero", Some("2026-12-14T09:30:00Z"));
    merged.title = "Fix the parser".to_string();
    check_pull_requests(
        &writer,
        mesh.id,
        &branches,
        &[open],
        &[merged],
        ms("2026-12-14T12:00:00Z"),
    );

    let after = room(mesh.id);
    assert_eq!(
        writer.count(),
        0,
        "the recorder re-posted {:?}",
        writer.posts.borrow()
    );
    assert_eq!(after, before);
}

#[test]
fn github_checks_are_spaced_per_mesh_and_swept_on_a_slow_cadence() {
    let start = Instant::now();
    let mut schedule = GithubSchedule::new(Duration::from_secs(60), Duration::from_secs(600));
    let meshes = || vec![1, 2];

    assert_eq!(schedule.take_due(start, &meshes), vec![1, 2]);
    schedule.want(1);
    assert!(schedule
        .take_due(start + Duration::from_secs(10), &meshes)
        .is_empty());
    assert_eq!(
        schedule.next_wake(start + Duration::from_secs(10)),
        Duration::from_secs(50)
    );
    assert_eq!(
        schedule.take_due(start + Duration::from_secs(60), &meshes),
        vec![1]
    );
    assert_eq!(
        schedule.next_wake(start + Duration::from_secs(60)),
        Duration::from_secs(540)
    );
    assert_eq!(
        schedule.take_due(start + Duration::from_secs(600), &meshes),
        vec![1, 2]
    );
}

#[test]
fn github_requests_per_minute_stay_bounded_for_many_busy_meshes() {
    let start = Instant::now();
    let spacing = Duration::from_secs(60);
    let sweep = Duration::from_secs(600);
    for (mesh_count, turn_every) in [(1_i64, None), (10, None), (10, Some(5_u64)), (40, Some(1))] {
        let mut schedule = GithubSchedule::new(spacing, sweep);
        let all: Vec<i64> = (1..=mesh_count).collect();
        let meshes = || all.clone();
        let mut checks = 0_usize;
        let minutes = 60_u64;
        for second in 0..minutes * 60 {
            let now = start + Duration::from_secs(second);
            if let Some(every) = turn_every {
                if second % every == 0 {
                    for mesh in &all {
                        schedule.want(*mesh);
                    }
                }
            }
            checks += schedule.take_due(now, &meshes).len();
        }
        let requests_per_minute = (checks * PULL_REQUEST_FEEDS.len()) as f64 / minutes as f64;
        let bound = mesh_count as f64
            * PULL_REQUEST_FEEDS.len() as f64
            * if turn_every.is_some() {
                1.0
            } else {
                0.1 + 1.0 / minutes as f64
            };
        let activity = turn_every.map_or("quiet".to_string(), |seconds| {
            format!("a turn ends every {seconds} s")
        });
        println!(
            "{mesh_count} meshes, {activity}: {requests_per_minute:.2} GitHub requests per minute"
        );
        assert!(
            requests_per_minute <= bound + f64::EPSILON,
            "{mesh_count} meshes made {requests_per_minute} requests per minute, over {bound}"
        );
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn the_recorder_hears_lifecycle_and_circuit_events_from_the_shared_bus() {
    let (work, queue) = mpsc::channel();
    let forwarder = tokio::spawn(forward_events(crate::http::events::subscribe(), work));
    let node_id = db::test_support::unique_synthetic_node_id();
    let run_id = db::test_support::unique_synthetic_node_id();
    crate::http::events::emit(EventMsg::LifecycleChanged(Box::new(lifecycle(
        node_id,
        LifecycleKind::TurnCompleted,
        SessionStatus::Ready,
        "Done",
        "2026-12-14T10:00:00Z",
    ))));
    crate::http::events::emit(EventMsg::CircuitRunUpdated {
        run_id: Some(run_id),
    });

    let (mut heard_turn, mut heard_run) = (false, false);
    let deadline = Instant::now() + Duration::from_secs(30);
    while !(heard_turn && heard_run) && Instant::now() < deadline {
        match queue.recv_timeout(deadline.saturating_duration_since(Instant::now())) {
            Ok(Work::Lifecycle(event)) if event.session_id == node_id => {
                assert_eq!(event.kind, LifecycleKind::TurnCompleted);
                heard_turn = true;
            }
            Ok(Work::CircuitRun(id)) if id == run_id => heard_run = true,
            Ok(_) => {}
            Err(_) => break,
        }
    }
    forwarder.abort();
    assert!(heard_turn, "the lifecycle event reached the recorder");
    assert!(heard_run, "the Circuit Run update reached the recorder");
}

fn node_in(mesh_id: i64, status: SessionStatus) -> AgentNode {
    let mut node = node(mesh_id * 100, mesh_id, "worker");
    node.status = status;
    node
}

#[test]
fn a_periodic_sweep_reads_only_meshes_with_live_work() {
    let nodes = [
        node_in(1, SessionStatus::Running),
        node_in(2, SessionStatus::Idle),
        node_in(3, SessionStatus::Completed),
        node_in(4, SessionStatus::AwaitingInput),
    ];
    let all = [1, 2, 3, 4, 5, 6];

    assert_eq!(sweep_scope(&nodes, &[6], &all, false), [1, 4, 6]);
    assert_eq!(
        sweep_scope(&nodes, &[6], &all, true),
        all,
        "the first sweep after a start catches every Mesh up"
    );
    assert_eq!(
        sweep_scope(&nodes[1..3], &[], &all, false),
        Vec::<i64>::new()
    );
}

#[test]
fn pull_request_feeds_are_fetched_only_for_live_nodes_and_open_cards() {
    let nodes = [
        node_in(1, SessionStatus::Running),
        node_in(2, SessionStatus::Idle),
        node_in(3, SessionStatus::Completed),
    ];

    assert_eq!(github_sweep_scope(&nodes, &[3, 9]), [1, 3, 9]);
    assert_eq!(github_sweep_scope(&nodes[1..], &[]), Vec::<i64>::new());
}

#[test]
fn a_finished_review_run_names_its_work_after_its_source_node_is_deleted() {
    let _db = isolated();
    let mesh = db::create_mesh("room", "C:/room-activity-source").unwrap();
    let circuit = db::create_autopilot_circuit(mesh.id, "Agent review", "", &graph_json()).unwrap();
    let run = db::create_circuit_run(
        circuit.id,
        mesh.id,
        "manual:agent:8834:780453a2",
        r#"{"source.agent_id":"8834","source.name":"fix-login"}"#,
    )
    .unwrap();
    db::set_circuit_run_state(run, "completed").unwrap();
    let writer = Recorded::default();

    assert!(record_circuit_run(&writer, run, None).unwrap());

    let reported = room(mesh.id).pop().unwrap();
    assert_eq!(reported.text, "Agent review finished: fix-login");
    assert_eq!(
        reported.circuit.unwrap().subject.as_deref(),
        Some("fix-login")
    );
}

#[test]
fn a_finished_run_prefers_its_nodes_pull_request_title_and_keeps_the_node() {
    let _db = isolated();
    let mesh = db::create_mesh("room", "C:/room-activity-run-pr").unwrap();
    let circuit = db::create_autopilot_circuit(mesh.id, "Agent review", "", &graph_json()).unwrap();
    let source = seeded_node(mesh.id, "fix-login");
    let run = db::create_circuit_run(
        circuit.id,
        mesh.id,
        "manual:agent:1:a",
        &format!(
            r#"{{"source.agent_id":"{}","source.name":"fix-login"}}"#,
            source.id
        ),
    )
    .unwrap();
    db::set_circuit_run_state(run, "completed").unwrap();
    let writer = Recorded::default();
    record_open_pull_request(
        &writer,
        &source,
        &open_pull(42, "fix(auth): keep the session", false),
        1_000,
    )
    .unwrap();

    record_circuit_run(&writer, run, None).unwrap();

    let reported = db::room_message(mesh.id, &format!("circuit/{run}/completed"))
        .unwrap()
        .unwrap()
        .circuit
        .unwrap();
    assert_eq!(
        reported.subject.as_deref(),
        Some("fix(auth): keep the session")
    );
    assert_eq!(reported.node_id, Some(source.id));
    assert_eq!(reported.node_name.as_deref(), Some("fix-login"));
}

#[test]
fn a_run_stored_without_its_work_gains_it_once_on_a_later_sweep() {
    let _db = isolated();
    let mesh = db::create_mesh("room", "C:/room-activity-upgrade").unwrap();
    let circuit = db::create_autopilot_circuit(mesh.id, "Agent review", "", &graph_json()).unwrap();
    let run = db::create_circuit_run(
        circuit.id,
        mesh.id,
        "manual:agent:9:a",
        r#"{"source.agent_id":"9","source.name":"fix-login"}"#,
    )
    .unwrap();
    db::set_circuit_run_state(run, "completed").unwrap();
    let mut old = circuit_message(&db::finished_circuit_run(run).unwrap().unwrap(), 1_000);
    old.text = format!("Circuit run #{run} completed: Agent review");
    let circuit = old.circuit.as_mut().unwrap();
    circuit.subject = None;
    circuit.node_id = None;
    circuit.node_name = None;
    db::append_room_message(mesh.id, &old, false, &[]).unwrap();
    let writer = Recorded::default();

    assert!(record_circuit_run(&writer, run, None).unwrap());
    assert!(!record_circuit_run(&writer, run, None).unwrap());

    let stored = room(mesh.id);
    assert_eq!(stored.len(), 1);
    assert_eq!(stored[0].text, "Agent review finished: fix-login");
}

#[test]
fn a_run_with_nothing_to_name_it_is_written_once() {
    let _db = isolated();
    let mesh = db::create_mesh("room", "C:/room-activity-nameless").unwrap();
    let circuit = db::create_autopilot_circuit(mesh.id, "Nightly", "", &graph_json()).unwrap();
    let run = db::create_circuit_run(circuit.id, mesh.id, "manual:1", "{}").unwrap();
    db::set_circuit_run_state(run, "failed").unwrap();
    let writer = Recorded::default();

    assert!(record_circuit_run(&writer, run, None).unwrap());
    assert!(!record_circuit_run(&writer, run, None).unwrap());
    assert_eq!(room(mesh.id)[0].text, "Nightly failed");
}

#[test]
fn findings_and_longer_messages_are_substantive_and_lead_ins_are_not() {
    for text in [
        "I've spotted the issue: the cookie expires early.",
        "Root cause: two writers share one temporary file.",
        &"The rerun passed 14 of 15 gates. ".repeat(4),
    ] {
        assert!(is_substantive(text), "{text}");
    }
    for text in [
        "",
        "Found it.",
        "Running the first parity comparison now.",
        "Laying the foundation for the new parser module",
        &format!("{}:", "Converting the slot struct to locals ".repeat(5)),
    ] {
        assert!(!is_substantive(text), "{text}");
    }
}

fn said(node_id: i64, messages: &[&str], updated_at: i64) -> NodeGlance {
    let last = messages.last().unwrap();
    let preview = if last.len() > 600 {
        format!("{}…", &last[..600])
    } else {
        last.to_string()
    };
    let mut read = glance(node_id, Some(&preview), true, updated_at);
    read.transcript.as_mut().unwrap().said = messages.iter().map(|text| text.to_string()).collect();
    read
}

fn texts(mesh_id: i64) -> Vec<String> {
    room(mesh_id)
        .into_iter()
        .map(|message| message.text)
        .collect()
}

#[test]
fn substantive_messages_written_between_two_reads_are_recorded_in_order() {
    let _db = isolated();
    let mesh = db::create_mesh("room", "C:/room-activity-between").unwrap();
    let worker = seeded_node(mesh.id, "fix-login");
    let writer = Recorded::default();
    let first = "Reading the session code.";
    let spotted = "I've spotted the issue: the cookie is set in two places.";
    let filler = "Let me check:";
    let plan = "Fixed the gateway, and the auth service now reads one expiry.";
    let last = "Running the tests.";

    record_transcript(&writer, &worker, &said(worker.id, &[first], 60_000), None).unwrap();
    let read = said(worker.id, &[first, spotted, filler, plan, last], 180_000);
    assert!(record_transcript(&writer, &worker, &read, None).unwrap());
    assert!(!record_transcript(&writer, &worker, &read, None).unwrap());

    assert_eq!(texts(mesh.id), [first, spotted, plan, last]);
    let at: Vec<i64> = room(mesh.id).iter().map(|message| message.at).collect();
    assert_eq!(at, [60_000, 179_998, 179_999, 180_000]);
    assert!(room(mesh.id)
        .iter()
        .all(|message| message.node_id == Some(worker.id)));
}

#[test]
fn one_read_catches_up_on_a_bounded_number_of_messages() {
    let _db = isolated();
    let mesh = db::create_mesh("room", "C:/room-activity-bounded").unwrap();
    let worker = seeded_node(mesh.id, "fix-login");
    let messages: Vec<String> = (0..20)
        .map(|index| format!("Found defect number {index} in the parser and noted it."))
        .collect();
    let refs: Vec<&str> = messages.iter().map(String::as_str).collect();

    record_transcript(
        &Recorded::default(),
        &worker,
        &said(worker.id, &refs, 60_000),
        None,
    )
    .unwrap();

    assert_eq!(texts(mesh.id), messages[11..]);
}

#[test]
fn a_long_message_is_kept_whole_and_not_repeated_after_a_cut_copy() {
    let _db = isolated();
    let mesh = db::create_mesh("room", "C:/room-activity-long").unwrap();
    let worker = seeded_node(mesh.id, "fix-login");
    let writer = Recorded::default();
    let report = "All checks pass. ".repeat(80);
    let report = report.trim();
    record_transcript(
        &writer,
        &worker,
        &glance(
            worker.id,
            Some(&format!("{}…", &report[..600])),
            true,
            1_000,
        ),
        None,
    )
    .unwrap();

    assert!(
        !record_transcript(&writer, &worker, &said(worker.id, &[report], 2_000), None).unwrap()
    );

    let next = format!("Second report. {report}");
    record_transcript(
        &writer,
        &worker,
        &said(worker.id, &[report, &next], 3_000),
        None,
    )
    .unwrap();
    assert_eq!(texts(mesh.id).last(), Some(&next));
    assert_eq!(texts(mesh.id).len(), 2);
}

#[test]
fn a_run_is_named_for_its_deleted_source_and_not_for_a_surviving_reviewer() {
    let _db = isolated();
    let mesh = db::create_mesh("room", "C:/room-activity-reviewer").unwrap();
    let circuit = db::create_autopilot_circuit(mesh.id, "Agent review", "", &graph_json()).unwrap();
    let reviewer = seeded_node(mesh.id, "reviewer");
    let context = r#"{"source.agent_id":"8834","source.name":"fix-login"}"#;
    let reviewed =
        db::create_circuit_run(circuit.id, mesh.id, "manual:agent:8834:a", context).unwrap();
    let issue = db::create_circuit_run(circuit.id, mesh.id, "issue:7:ready", "{}").unwrap();
    for run in [reviewed, issue] {
        db::set_circuit_run_state(run, "completed").unwrap();
        db::write_conn()
            .execute(
                "INSERT INTO autopilot_circuit_run_steps
                     (run_id, node_id, agent_node_id, status, started_at)
                 VALUES (?1, 'reviewer', ?2, 'completed', '2026-12-14 10:00:05')",
                [run, reviewer.id],
            )
            .unwrap();
    }
    let work = |run| db::finished_circuit_run(run).unwrap().unwrap().work;

    assert_eq!(work(reviewed).node_id, Some(8834));
    assert_eq!(work(reviewed).subject(), Some("fix-login"));
    assert_eq!(work(issue).node_id, Some(reviewer.id));
    assert_eq!(work(issue).subject(), Some("reviewer"));
}
