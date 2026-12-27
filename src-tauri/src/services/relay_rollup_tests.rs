use super::*;
use crate::agent::session_lifecycle::{HookSignalDetail, InputRequest, LifecycleChangedPayload};
use crate::db::relay::LiveCircuitRun;
use crate::db::test_support::isolated;
use crate::models::{RelayCategory, RoomMessageKind, RoomPullRequest, RoomPullRequestState};

const NOW: i64 = 1_800_000_000_000;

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
    let mut node = db::get_agent_node_by_id(created.id).unwrap();
    node.status = status;
    node.status_changed_at = chrono::DateTime::from_timestamp_millis(NOW - 60_000);
    node
}

fn asked(node: &mut AgentNode, kind: LifecycleKind, text: &str, choices: &[&str]) {
    let detail = HookSignalDetail {
        message: Some(text.to_string()),
        ..Default::default()
    };
    let mut payload =
        LifecycleChangedPayload::new(node.id, kind, SessionStatus::AwaitingInput, &detail, "");
    payload.request = Some(InputRequest {
        choices: choices.iter().map(|choice| choice.to_string()).collect(),
    });
    node.lifecycle = Some(payload);
}

fn one_mesh(nodes: Vec<AgentNode>) -> RollupInputs {
    RollupInputs {
        meshes: vec![(nodes[0].mesh_id, "api".to_string())],
        nodes,
        ..RollupInputs::default()
    }
}

fn names(meshes: &[RollupMesh]) -> Vec<&str> {
    meshes.iter().map(|mesh| mesh.name.as_str()).collect()
}

#[test]
fn a_fleet_of_fifty_meshes_shows_the_active_ones_and_lists_the_rest_as_idle() {
    let _db = isolated();
    let mut inputs = RollupInputs::default();
    for index in 0..50 {
        let mesh =
            db::create_mesh(&format!("mesh-{index:02}"), &format!("C:/fleet/{index}")).unwrap();
        inputs.meshes.push((mesh.id, mesh.name.clone()));
        let status = match index {
            0..=14 => SessionStatus::Running,
            15..=17 => SessionStatus::AwaitingInput,
            18..=30 => SessionStatus::Idle,
            31..=40 => SessionStatus::Completed,
            _ => continue,
        };
        inputs.nodes.push(seeded_node(mesh.id, "worker", status));
    }
    inputs.unread.insert(inputs.meshes[40].0, 4);

    let rollup = project(&inputs, &ActivityTracker::default(), NOW);

    assert_eq!(rollup.active.len(), 18);
    assert_eq!(rollup.idle.len(), 32);
    assert_eq!(rollup.needs_you.len(), 3);
    assert_eq!(rollup.stalled, []);
    assert_eq!(names(&rollup.active)[0], "mesh-00");
    assert_eq!(names(&rollup.idle)[0], "mesh-18");
    assert_eq!(
        rollup.idle.iter().map(|mesh| mesh.unread).sum::<u32>(),
        4,
        "an idle Mesh still carries its unread count"
    );
    assert_eq!(rollup.active[0].nodes[0].status, "running");
}

#[test]
fn working_lists_running_nodes_and_live_circuit_runs_with_what_they_do_and_since_when() {
    let _db = isolated();
    let mesh = db::create_mesh("api", "C:/rollup-working").unwrap();
    let running = seeded_node(mesh.id, "fix-login", SessionStatus::Running);
    let waiting = seeded_node(mesh.id, "asks", SessionStatus::AwaitingInput);
    let done = seeded_node(mesh.id, "done", SessionStatus::Completed);
    let mut inputs = one_mesh(vec![running.clone(), waiting, done]);
    let run = |run_id, state: &str| LiveCircuitRun {
        run_id,
        mesh_id: mesh.id,
        name: "Implementation".to_string(),
        state: state.to_string(),
        created_at: "2027-01-15 07:40:00".to_string(),
        work: db::CircuitRunWork {
            title: Some("Fix the login parser".to_string()),
            ..Default::default()
        },
        last_step: Some("agent_review".to_string()),
    };
    inputs.live_runs = vec![run(7, "running"), run(8, "paused")];

    let working = project(&inputs, &ActivityTracker::default(), NOW).working;

    assert_eq!(
        working
            .iter()
            .map(|work| work.key.as_str())
            .collect::<Vec<_>>(),
        ["run/7", format!("node/{}", running.id).as_str()],
        "oldest first; a waiting node and a paused run are in Needs You, not here"
    );
    assert_eq!(working[0].kind, RollupWorkKind::CircuitRun);
    assert_eq!(working[0].name, "Implementation");
    assert_eq!(
        working[0].text,
        "Fix the login parser, at step agent review"
    );
    assert_eq!(working[0].mesh_name, "api");
    assert_eq!(working[1].since_ms, NOW - 60_000);
    assert_eq!(working[1].status, "running");
}

#[test]
fn live_circuit_runs_read_the_work_and_the_latest_step_from_the_ledger() {
    let _db = isolated();
    let mesh = db::create_mesh("api", "C:/rollup-live-runs").unwrap();
    let circuit = db::create_autopilot_circuit(
        mesh.id,
        "Implementation",
        "",
        &crate::circuit::model::CircuitGraph::walking_skeleton("fix it")
            .to_json()
            .unwrap(),
    )
    .unwrap();
    let live = db::create_circuit_run(
        circuit.id,
        mesh.id,
        "pr:9:review",
        r#"{"pr.title":"Tidy the parser"}"#,
    )
    .unwrap();
    db::set_circuit_run_state(live, "running").unwrap();
    let finished = db::create_circuit_run(circuit.id, mesh.id, "manual:2", "{}").unwrap();
    db::set_circuit_run_state(finished, "completed").unwrap();
    db::write_conn()
        .execute(
            "INSERT INTO autopilot_circuit_run_steps (run_id, node_id, status, started_at)
             VALUES (?1, 'plan', 'completed', '2026-12-14 10:00:05'),
                    (?1, 'implement', 'running', '2026-12-14 10:30:00')",
            [live],
        )
        .unwrap();

    let runs = db::live_circuit_runs().unwrap();

    assert_eq!(runs.len(), 1);
    assert_eq!(runs[0].run_id, live);
    assert_eq!(runs[0].work.subject(), Some("Tidy the parser"));
    assert_eq!(runs[0].last_step.as_deref(), Some("implement"));
}

#[test]
fn a_mesh_with_a_live_circuit_run_is_active_even_with_no_live_node() {
    let _db = isolated();
    let mesh = db::create_mesh("api", "C:/rollup-run").unwrap();
    let mut inputs = one_mesh(vec![seeded_node(mesh.id, "done", SessionStatus::Completed)]);
    assert_eq!(
        project(&inputs, &ActivityTracker::default(), NOW).active,
        []
    );

    inputs.live_run_meshes = vec![mesh.id];

    assert_eq!(
        names(&project(&inputs, &ActivityTracker::default(), NOW).active),
        ["api"]
    );
}

#[test]
fn a_question_card_carries_what_was_asked_and_the_offered_answers() {
    let _db = isolated();
    let mesh = db::create_mesh("api", "C:/rollup-question").unwrap();
    let mut question = seeded_node(mesh.id, "fix-login", SessionStatus::AwaitingInput);
    asked(
        &mut question,
        LifecycleKind::QuestionRequested,
        "Which parser should I use?",
        &["Existing parser", "New parser"],
    );
    let mut permission = seeded_node(mesh.id, "fix-nav", SessionStatus::AwaitingInput);
    asked(
        &mut permission,
        LifecycleKind::PermissionRequested,
        "Run npm install?",
        &[],
    );
    let bare = seeded_node(mesh.id, "fix-css", SessionStatus::AwaitingInput);

    let rollup = project(
        &one_mesh(vec![question.clone(), permission, bare]),
        &ActivityTracker::default(),
        NOW,
    );

    let card = &rollup.needs_you[0];
    assert_eq!(card.key, format!("needs-you/{}", question.id));
    assert_eq!(
        (card.mesh_name.as_str(), card.node_name.as_str()),
        ("api", "fix-login")
    );
    assert_eq!(card.signal, RollupSignal::Question);
    assert_eq!(card.text, "Which parser should I use?");
    assert_eq!(card.choices, ["Existing parser", "New parser"]);
    assert_eq!(rollup.needs_you[1].signal, RollupSignal::Permission);
    assert_eq!(rollup.needs_you[1].choices, Vec::<String>::new());
    assert_eq!(rollup.needs_you[2].signal, RollupSignal::Input);
    assert_eq!(rollup.needs_you[2].text, "Needs attention");
}

#[test]
fn a_node_that_stops_waiting_leaves_the_queue_on_the_next_projection() {
    let _db = isolated();
    let mesh = db::create_mesh("api", "C:/rollup-resolve").unwrap();
    let mut node = seeded_node(mesh.id, "fix-login", SessionStatus::AwaitingInput);
    let tracker = ActivityTracker::default();
    assert_eq!(
        project(&one_mesh(vec![node.clone()]), &tracker, NOW)
            .needs_you
            .len(),
        1
    );

    node.status = SessionStatus::Running;

    let rollup = project(&one_mesh(vec![node]), &tracker, NOW);
    assert_eq!(rollup.needs_you, []);
    assert_eq!(rollup.stalled, []);
}

#[test]
fn a_running_node_is_stalled_only_after_the_quiet_threshold() {
    let _db = isolated();
    let mesh = db::create_mesh("api", "C:/rollup-quiet").unwrap();
    let mut node = seeded_node(mesh.id, "fix-login", SessionStatus::Running);
    node.status_changed_at = chrono::DateTime::from_timestamp_millis(NOW - 3 * STALL_AFTER_MS);
    let inputs = one_mesh(vec![node.clone()]);
    let tracker = ActivityTracker::default();

    tracker.saw_activity(node.id, NOW - STALL_AFTER_MS + 1);
    assert_eq!(project(&inputs, &tracker, NOW).stalled, []);

    let later = NOW + 5 * 60_000;
    let stalled = project(&inputs, &tracker, later).stalled;
    assert_eq!(stalled.len(), 1);
    assert_eq!(stalled[0].signal, RollupSignal::Quiet);
    assert_eq!(stalled[0].key, format!("stalled/{}", node.id));
    assert_eq!(
        stalled[0].text,
        "Running with no turn, transcript or status change for 24 min"
    );

    tracker.saw_lifecycle(node.id, LifecycleKind::TurnCompleted, later);
    assert_eq!(project(&inputs, &tracker, later).stalled, []);
}

#[test]
fn only_a_running_node_can_be_quiet() {
    let _db = isolated();
    let mesh = db::create_mesh("api", "C:/rollup-idle").unwrap();
    let nodes: Vec<AgentNode> = [
        SessionStatus::Idle,
        SessionStatus::Completed,
        SessionStatus::Suspended,
        SessionStatus::AwaitingInput,
    ]
    .into_iter()
    .map(|status| {
        let mut node = seeded_node(mesh.id, status.to_db_str(), status);
        node.status_changed_at = chrono::DateTime::from_timestamp_millis(NOW - 9 * STALL_AFTER_MS);
        node
    })
    .collect();

    let rollup = project(&one_mesh(nodes), &ActivityTracker::default(), NOW);

    assert_eq!(rollup.stalled, []);
    assert_eq!(rollup.needs_you.len(), 1);
}

#[test]
fn three_errors_in_a_row_are_an_error_loop_until_a_turn_finishes() {
    let _db = isolated();
    let mesh = db::create_mesh("api", "C:/rollup-errors").unwrap();
    let node = seeded_node(mesh.id, "fix-login", SessionStatus::Running);
    let inputs = one_mesh(vec![node.clone()]);
    let tracker = ActivityTracker::default();

    tracker.saw_lifecycle(node.id, LifecycleKind::Error, NOW - 3_000);
    tracker.saw_lifecycle(node.id, LifecycleKind::Error, NOW - 2_000);
    assert_eq!(project(&inputs, &tracker, NOW).stalled, []);

    tracker.saw_lifecycle(node.id, LifecycleKind::Error, NOW - 1_000);
    let stalled = project(&inputs, &tracker, NOW).stalled;
    assert_eq!(stalled.len(), 1);
    assert_eq!(stalled[0].signal, RollupSignal::ErrorLoop);
    assert_eq!(stalled[0].text, "3 errors in a row without a finished turn");

    tracker.saw_lifecycle(node.id, LifecycleKind::TurnCompleted, NOW);
    assert_eq!(project(&inputs, &tracker, NOW).stalled, []);
}

#[test]
fn the_tracker_forgets_nodes_that_no_longer_exist() {
    let tracker = ActivityTracker::default();
    tracker.saw_activity(1, 100);
    tracker.saw_activity(2, 200);

    tracker.keep_only(&[2]);

    assert_eq!(tracker.of(1), NodeActivity::default());
    assert_eq!(tracker.of(2).last_activity_ms, 200);
}

#[test]
fn a_paused_circuit_run_is_a_blocked_card_in_the_needs_you_queue() {
    let _db = isolated();
    let mesh = db::create_mesh("api", "C:/rollup-paused").unwrap();
    let graph = crate::circuit::model::CircuitGraph::walking_skeleton("fix the flaky test")
        .to_json()
        .unwrap();
    let circuit = db::create_autopilot_circuit(mesh.id, "Issue loop", "", &graph).unwrap();
    let run_id = db::create_circuit_run(
        circuit.id,
        mesh.id,
        "manual:1",
        r#"{"issue.title":"Fix the login parser"}"#,
    )
    .unwrap();
    db::set_circuit_run_state(run_id, "paused").unwrap();

    let rollup = rollup(NOW).unwrap();

    assert_eq!(rollup.needs_you.len(), 1);
    let card = &rollup.needs_you[0];
    assert_eq!(card.key, format!("blocked/run/{run_id}"));
    assert_eq!(card.signal, RollupSignal::Blocked);
    assert_eq!(card.node_id, None);
    assert_eq!(card.node_name, "Issue loop");
    assert_eq!(card.run_id, Some(run_id));
    assert_eq!(
        card.text,
        "Paused and waiting for you: Fix the login parser"
    );
    assert_eq!(
        names(&rollup.active),
        ["api"],
        "a Mesh with a run in flight is shown with the active Meshes"
    );

    db::set_circuit_run_state(run_id, "running").unwrap();
    let resumed = super::rollup(NOW).unwrap();
    assert_eq!(resumed.needs_you, []);
    assert_eq!(names(&resumed.active), ["api"]);

    db::set_circuit_run_state(run_id, "completed").unwrap();
    assert_eq!(names(&super::rollup(NOW).unwrap().idle), ["api"]);
}

fn said(id: &str, at: i64, text: &str) -> RoomMessage {
    RoomMessage {
        id: id.to_string(),
        author: "fix-login".to_string(),
        kind: RoomMessageKind::Node,
        text: text.to_string(),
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

#[test]
fn a_digest_counts_the_last_day_from_the_channel_record() {
    let hour = 60 * 60 * 1000;
    let mut merged = said("pr-merged/12", NOW - hour, "Merged");
    merged.pr = Some(RoomPullRequest {
        number: 12,
        url: "https://github.com/octo/repo/pull/12".to_string(),
        title: "Fix login".to_string(),
        state: RoomPullRequestState::Merged,
        draft: None,
    });
    let mut failed = said("status/7/t/error", NOW - 2 * hour, "Crashed");
    failed.status = Some("error".to_string());
    let long = "x".repeat(600);
    let messages = vec![
        said("transcript/7/old", NOW - 30 * hour, "Yesterday's turn"),
        said("transcript/7/1", NOW - 5 * hour, "Parsed the config"),
        said("transcript/7/2", NOW - 4 * hour, &long),
        merged,
        failed,
        said("status/7/t/awaiting_input", NOW - 3 * hour, "Which parser?"),
    ];

    let digest = digest_of(9, &messages, NOW);

    assert_eq!(digest.mesh_id, 9);
    assert_eq!(digest.turns, 2);
    assert_eq!(digest.merged.len(), 1);
    assert_eq!(digest.merged[0].text, "#12 Fix login");
    assert_eq!(
        digest.merged[0].url.as_deref(),
        Some("https://github.com/octo/repo/pull/12")
    );
    assert_eq!(digest.failed.len(), 1);
    assert_eq!(digest.questions.len(), 1);
    let latest = digest.latest.expect("the newest turn is quoted");
    assert_eq!(latest.at, NOW - 4 * hour);
    assert_eq!(latest.text.chars().count(), 280);
    assert!(latest.text.ends_with('…'));
}

#[test]
fn the_companion_baseline_names_the_fleet_and_stays_inside_its_size_limit() {
    let _db = isolated();
    let mesh = db::create_mesh("api", "C:/rollup-baseline").unwrap();
    let mut node = seeded_node(mesh.id, "fix-login", SessionStatus::AwaitingInput);
    asked(
        &mut node,
        LifecycleKind::QuestionRequested,
        "Which parser?",
        &["A", "B"],
    );
    let mut inputs = one_mesh(vec![node]);
    inputs
        .meshes
        .push((mesh.id + 1000, "quiet-mesh".to_string()));
    let rollup = project(&inputs, &ActivityTracker::default(), NOW);
    let milestone = RelayMessage {
        seq: 1,
        category: RelayCategory::PrMerged,
        mesh_id: Some(mesh.id),
        source_message_id: None,
        resolved_at: None,
        issue: None,
        message: said("m/1/pr-merged/12", NOW, "Merged #12"),
    };
    let digest = digest_of(
        mesh.id,
        &[said("transcript/7/1", NOW - 1000, "Parsed")],
        NOW,
    );

    let small = baseline_of(
        &rollup,
        std::slice::from_ref(&milestone),
        std::slice::from_ref(&digest),
    );
    let value: serde_json::Value = serde_json::from_str(&small).unwrap();
    assert_eq!(
        value["fleet_rollup"]["needs_you"][0]["text"],
        "Which parser?"
    );
    assert_eq!(value["fleet_rollup"]["idle"][0]["name"], "quiet-mesh");
    assert_eq!(value["recent_milestones"][0]["category"], "pr_merged");
    assert_eq!(value["active_mesh_digests"][0]["turns"], 1);

    let flood: Vec<RelayDigest> = (0..2_000).map(|_| digest.clone()).collect();
    let bounded = baseline_of(&rollup, &[milestone], &flood);
    assert!(bounded.len() <= BASELINE_MAX_BYTES);
    let value: serde_json::Value = serde_json::from_str(&bounded).unwrap();
    assert!(value["active_mesh_digests"].is_string());
    assert_eq!(
        value["fleet_rollup"]["needs_you"][0]["text"],
        "Which parser?"
    );
}

fn word(at: i64, text: &str) -> LastWord {
    LastWord {
        message_id: format!("transcript/1/{at}"),
        text: text.to_string(),
        at,
    }
}

#[test]
fn a_stopped_node_is_listed_with_its_last_message_and_when_it_said_it() {
    let _db = isolated();
    let mesh = db::create_mesh("api", "C:/rollup-finished").unwrap();
    let old = seeded_node(mesh.id, "waits-a-week", SessionStatus::Ready);
    let recent = seeded_node(mesh.id, "just-done", SessionStatus::Ready);
    let silent = seeded_node(mesh.id, "never-spoke", SessionStatus::Ready);
    let busy = seeded_node(mesh.id, "busy", SessionStatus::Running);
    let piloted = seeded_node(mesh.id, "in-a-run", SessionStatus::Ready);
    let week = 7 * 24 * 60 * 60 * 1000;
    let mut inputs = one_mesh(vec![
        old.clone(),
        recent.clone(),
        silent,
        busy.clone(),
        piloted.clone(),
    ]);
    for (node, at) in [
        (&old, NOW - week),
        (&recent, NOW - 5 * 60_000),
        (&busy, NOW),
        (&piloted, NOW),
    ] {
        inputs.last_words.insert(node.id, word(at, "Done."));
    }
    inputs.live_run_nodes = vec![piloted.id];

    let finished = project(&inputs, &ActivityTracker::default(), NOW).finished;

    assert_eq!(
        finished
            .iter()
            .map(|finish| (finish.node_id, finish.since_ms))
            .collect::<Vec<_>>(),
        [(recent.id, NOW - 5 * 60_000), (old.id, NOW - week)],
        "newest first; a status written a minute ago does not make the old node recent"
    );
    assert_eq!(finished[0].text, "Done.");
    assert_eq!(
        finished[0].message_id.as_deref(),
        Some(format!("m/{}/transcript/1/{}", mesh.id, NOW - 5 * 60_000).as_str())
    );
}

#[test]
fn a_failed_node_is_listed_with_its_error_not_its_last_message() {
    let _db = isolated();
    let mesh = db::create_mesh("api", "C:/rollup-failed").unwrap();
    let mut node = seeded_node(mesh.id, "broke", SessionStatus::Error);
    let detail = HookSignalDetail {
        message: Some("The login expired".to_string()),
        ..Default::default()
    };
    node.lifecycle = Some(LifecycleChangedPayload::new(
        node.id,
        LifecycleKind::Error,
        SessionStatus::Error,
        &detail,
        "",
    ));
    let mut inputs = one_mesh(vec![node.clone()]);
    inputs
        .last_words
        .insert(node.id, word(NOW - 600_000, "Working on it"));

    let finished = project(&inputs, &ActivityTracker::default(), NOW).finished;

    assert_eq!(finished[0].text, "The login expired");
    assert_eq!(finished[0].status, "error");
    assert_eq!(finished[0].since_ms, NOW - 60_000);
    assert_eq!(finished[0].message_id, None);
}

#[test]
fn the_rollup_reads_last_messages_and_live_run_nodes_from_the_database() {
    let _db = isolated();
    let mesh = db::create_mesh("api", "C:/rollup-finished-db").unwrap();
    let done = seeded_node(mesh.id, "done", SessionStatus::Ready);
    let piloted = seeded_node(mesh.id, "piloted", SessionStatus::Ready);
    let source = seeded_node(mesh.id, "source", SessionStatus::Ready);
    for node in [&done, &piloted, &source] {
        db::update_agent_node_status(node.id, SessionStatus::Ready).unwrap();
        for at in [NOW - 2000, NOW - 1000] {
            let mut message = said(
                &format!("transcript/{}/{at}", node.id),
                at,
                &format!("Said at {at}"),
            );
            message.node_id = Some(node.id);
            db::append_room_message(mesh.id, &message, false, &[]).unwrap();
        }
    }
    let circuit = db::create_autopilot_circuit(
        mesh.id,
        "Review",
        "",
        &crate::circuit::model::CircuitGraph::walking_skeleton("review")
            .to_json()
            .unwrap(),
    )
    .unwrap();
    let live = db::create_circuit_run(circuit.id, mesh.id, "manual:1", "{}").unwrap();
    db::set_circuit_run_state(live, "running").unwrap();
    db::write_conn()
        .execute(
            "INSERT INTO autopilot_circuit_run_steps (run_id, node_id, agent_node_id, status)
             VALUES (?1, 'review', ?2, 'running')",
            [live, piloted.id],
        )
        .unwrap();
    db::write_conn()
        .execute(
            "UPDATE autopilot_circuit_runs SET source_agent_node_id = ?2 WHERE id = ?1",
            [live, source.id],
        )
        .unwrap();

    let finished = rollup(NOW).unwrap().finished;

    assert_eq!(finished.len(), 1);
    assert_eq!(finished[0].node_id, done.id);
    assert_eq!(finished[0].text, format!("Said at {}", NOW - 1000));
    assert_eq!(finished[0].since_ms, NOW - 1000);
}

#[test]
fn a_turn_that_ended_dates_a_finish_and_an_enter_that_started_none_does_not() {
    let _db = isolated();
    let mesh = db::create_mesh("api", "C:/rollup-turn-ended").unwrap();
    let node = seeded_node(mesh.id, "node", SessionStatus::Ready);
    let since = |message: &str| {
        let mut node = node.clone();
        let mut event = LifecycleChangedPayload::new(
            node.id,
            LifecycleKind::TurnCompleted,
            SessionStatus::Ready,
            &HookSignalDetail::default(),
            message,
        );
        event.timestamp = chrono::DateTime::from_timestamp_millis(NOW - 5000)
            .unwrap()
            .to_rfc3339();
        node.lifecycle = Some(event);
        let mut inputs = one_mesh(vec![node.clone()]);
        inputs
            .last_words
            .insert(node.id, word(NOW - 600_000, "Done."));
        project(&inputs, &ActivityTracker::default(), NOW).finished[0].since_ms
    };

    assert_eq!(since("Turn completed"), NOW - 5000);
    assert_eq!(since(NO_TURN_STARTED), NOW - 600_000);
}

#[test]
fn last_words_keeps_nodes_with_a_common_id_prefix_apart() {
    let _db = isolated();
    let mesh = db::create_mesh("api", "C:/rollup-prefix").unwrap();
    for (node, at) in [(5, 1), (5, 2), (50, 3), (51, 4)] {
        let message = said(&format!("transcript/{node}/{at}"), at, &format!("{node}"));
        db::append_room_message(mesh.id, &message, false, &[]).unwrap();
    }
    let words = db::last_words(&[(mesh.id, 5), (mesh.id, 50), (mesh.id, 6)]).unwrap();
    assert_eq!((words[&5].at, words[&50].at, words.len()), (2, 3, 2));
}
