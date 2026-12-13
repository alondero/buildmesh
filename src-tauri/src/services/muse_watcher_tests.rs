//! Tests for `services::muse_watcher`.

use super::*;

#[test]
fn prompt_receipt_requires_a_new_complete_matching_run_start() {
    use std::io::Write;
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("session.jsonl");
    let record = |kind: &str, prompt: &str| {
        serde_json::json!({
            "payload_type":"runtime.session", "payload":{"kind":"run", "event":{"kind":kind,"prompt":prompt}}
        }).to_string()
    };
    std::fs::write(&path, format!("{}\n", record("started", "fix\nreview"))).unwrap();
    let receipt = PromptReceipt::from_log(path.clone(), "fix\r\nreview").unwrap();
    let mut file = std::fs::OpenOptions::new()
        .append(true)
        .open(&path)
        .unwrap();
    for line in [
        "malformed".into(),
        record("terminal", "fix\nreview"),
        record("started", "other task"),
    ] {
        writeln!(file, "{line}").unwrap();
        assert!(!receipt.accepted());
    }
    file.write_all(record("started", "fix\nreview").as_bytes())
        .unwrap();
    assert!(
        !receipt.accepted(),
        "partial publication is not an acknowledgement"
    );
    file.write_all(b"\n").unwrap();
    assert!(receipt.accepted());
    drop(file);
    std::fs::remove_file(path).unwrap();
    assert!(
        !receipt.accepted(),
        "missing native evidence never falls back to redraw"
    );
}

fn run_started(run_id: &str) -> String {
    format!(
        r#"{{"payload_type":"runtime.session","payload":{{"kind":"run","run_id":"{run_id}","event":{{"kind":"started","prompt":"hi"}}}}}}"#
    )
}

fn run_terminal(run_id: &str, terminal: &str, reason: Option<&str>) -> String {
    let reason = match reason {
        Some(r) => format!("\"{r}\""),
        None => "null".to_string(),
    };
    format!(
        r#"{{"payload_type":"runtime.session","payload":{{"kind":"run","run_id":"{run_id}","event":{{"kind":"terminal","terminal":"{terminal}","reason":{reason},"turn_duration_ms":1027}}}}}}"#
    )
}

/// A `request_user_input` question opening, as Muse 1.3.0 records it.
fn prompt_requested(run_id: &str, prompt_id: &str) -> String {
    format!(
        r#"{{"payload_type":"runtime.session","payload":{{"kind":"run","run_id":"{run_id}","event":{{"kind":"user_input_prompt_requested","prompt_id":"{prompt_id}","tool_name":"request_user_input","questions":[{{"id":"scope","header":"Scope","question":"How far?","options":[{{"label":"Parity first"}}]}}]}}}}}}"#
    )
}

/// The user answering that question; the run resumes.
fn prompt_settled(run_id: &str, prompt_id: &str) -> String {
    format!(
        r#"{{"payload_type":"runtime.session","payload":{{"kind":"run","run_id":"{run_id}","event":{{"kind":"user_input_prompt_settled","prompt_id":"{prompt_id}","outcome":"answered","answers":[{{"id":"scope","selected_label":"Parity first"}}]}}}}}}"#
    )
}

fn completed(signal: &TurnSignal) -> &TurnTerminal {
    match signal {
        TurnSignal::Completed(turn) => turn,
        other => panic!("expected a completed turn, got {other:?}"),
    }
}

fn awaiting(signal: &TurnSignal) -> (&str, &str) {
    match signal {
        TurnSignal::AwaitingInput { run_id, prompt_id } => (run_id, prompt_id),
        other => panic!("expected an awaiting-input yield, got {other:?}"),
    }
}

fn resumed(signal: &TurnSignal) -> (&str, &str) {
    match signal {
        TurnSignal::Resumed { run_id, prompt_id } => (run_id, prompt_id),
        other => panic!("expected a resumption, got {other:?}"),
    }
}

/// Append records to a log the watcher is mid-way through tailing.
fn append(path: &std::path::Path, text: &str) {
    use std::io::Write;
    let mut file = std::fs::OpenOptions::new()
        .append(true)
        .open(path)
        .expect("append open");
    file.write_all(text.as_bytes()).expect("append write");
    file.flush().expect("append flush");
}

#[test]
fn watcher_registration_is_idempotent_and_old_teardown_cannot_stop_replacement() {
    let id = crate::db::test_support::unique_synthetic_node_id();
    let watcher = || RecommendedWatcher::new(|_| {}, Config::default()).unwrap();
    activate(id);
    let first = register_watcher(id, "session", watcher(), false)
        .unwrap()
        .unwrap();
    assert!(first.state.lock().unwrap().activated);
    assert!(register_watcher(id, "session", watcher(), false)
        .unwrap()
        .is_none());
    assert!(first.is_active());
    assert!(register_watcher(id, "different", watcher(), false).is_err());
    let replacement = register_watcher(id, "session", watcher(), true)
        .unwrap()
        .unwrap();
    assert!(!first.is_active());
    stop_if_current(id, &first, false);
    assert!(replacement.is_active());
    stop(id);
    assert!(!replacement.is_active());
    assert!(!WATCHERS.lock().unwrap().contains_key(&id));
    assert!(!ACTIVATED_NODES.lock().unwrap().contains(&id));
}

#[test]
fn classifier_emits_a_completed_terminal_once() {
    let mut tracker = MuseTurnTracker::default();
    assert_eq!(
        tracker.observe_session_log_line(&run_started("run-1")),
        None
    );
    let turn = tracker
        .observe_session_log_line(&run_terminal("run-1", "completed", None))
        .expect("terminal emits a turn");
    let turn = completed(&turn);
    assert_eq!(turn.run_id, "run-1");
    assert_eq!(turn.terminal, "completed");
    assert_eq!(turn.reason, None);
    // The same durable record must not publish a second turn.
    assert_eq!(
        tracker.observe_session_log_line(&run_terminal("run-1", "completed", None)),
        None
    );
}

#[test]
fn classifier_ignores_task_and_non_terminal_records() {
    let mut tracker = MuseTurnTracker::default();
    // A task-level terminal is not a run boundary.
    assert_eq!(
            tracker.observe_session_log_line(
                r#"{"payload_type":"runtime.session","payload":{"kind":"task","run_id":"run-1","event":{"kind":"completed","task_id":"t"}}}"#
            ),
            None
        );
    // A metadata record is not a run boundary.
    assert_eq!(
            tracker.observe_session_log_line(
                r#"{"payload_type":"runtime.session.metadata","payload":{"kind":"metadata","record":{}}}"#
            ),
            None
        );
}

#[test]
fn failed_terminal_is_a_turn_carrying_its_reason() {
    let mut tracker = MuseTurnTracker::default();
    tracker.observe_session_log_line(&run_started("run-9"));
    let turn = tracker
        .observe_session_log_line(&run_terminal("run-9", "failed", Some("process exited")))
        .expect("failed terminal yields the node back to the user");
    let turn = completed(&turn);
    assert_eq!(turn.terminal, "failed");
    assert_eq!(turn.reason.as_deref(), Some("process exited"));
}

/// Issue #1709: the durable `userInput/requested` fold. Muse records a
/// `request_user_input` question as a run-scoped event, and it survives
/// `--disable-approval` because it is a question, not a tool approval. This
/// is the only way a Muse node reaches `AwaitingInput`.
#[test]
fn an_open_user_input_question_is_an_awaiting_input_yield() {
    let mut tracker = MuseTurnTracker::default();
    tracker.observe_session_log_line(&run_started("run-1"));
    let signal = tracker
        .observe_session_log_line(&prompt_requested("run-1", "p-1"))
        .expect("a question must reach the user");
    assert_eq!(awaiting(&signal), ("run-1", "p-1"));
    // Idempotent: the same durable record must not publish twice.
    assert_eq!(
        tracker.observe_session_log_line(&prompt_requested("run-1", "p-1")),
        None
    );
    // Answering is a transition in its own right — the clear half of the
    // contract. Emitting nothing here would strand the node in
    // `AwaitingInput` whenever the answer does not clear it by other means.
    let resumed_signal = tracker
        .observe_session_log_line(&prompt_settled("run-1", "p-1"))
        .expect("answering a question must resume the node");
    assert_eq!(resumed(&resumed_signal), ("run-1", "p-1"));
    // A later question in the same run is its own yield.
    let second = tracker
        .observe_session_log_line(&prompt_requested("run-1", "p-2"))
        .expect("a second question is a fresh yield");
    assert_eq!(awaiting(&second), ("run-1", "p-2"));
}

/// F2: a question from a run the node has already moved past is stale, and
/// must be rejected exactly as a stale terminal is. Without this an
/// out-of-order record from an old run would drag a working node back into
/// `AwaitingInput`.
#[test]
fn a_question_from_a_superseded_run_is_rejected() {
    let mut tracker = MuseTurnTracker::default();
    tracker.observe_session_log_line(&run_started("run-2"));
    assert_eq!(
        tracker.observe_session_log_line(&prompt_requested("run-1", "p-old")),
        None,
        "a question from a run the tracker has moved past must not publish"
    );
    // The current run's question still works.
    let signal = tracker
        .observe_session_log_line(&prompt_requested("run-2", "p-new"))
        .expect("the current run's question must publish");
    assert_eq!(awaiting(&signal), ("run-2", "p-new"));
    // ...and a settle for the rejected prompt is not a resumption.
    assert_eq!(
        tracker.observe_session_log_line(&prompt_settled("run-1", "p-old")),
        None
    );
}

/// A settled question is not a completion: the run is still in flight, so
/// the report snapshot must keep refusing to call it a finished turn.
#[test]
fn an_open_question_is_not_a_turn_completion() {
    let mut lines = vec![run_started("run-1"), prompt_requested("run-1", "p-1")];
    assert!(
        !report_turn_finished(&lines),
        "a run blocked on a question has produced no finished turn"
    );
    lines.push(prompt_settled("run-1", "p-1"));
    lines.push(run_terminal("run-1", "completed", None));
    assert!(report_turn_finished(&lines));
}

/// F1: a completed turn followed by a question in a *later* run. The
/// completion is real, but it is no longer the current state — the node is
/// waiting on the user, so reporting "turn finished" here would let a
/// consumer act on stale evidence.
#[test]
fn a_question_after_a_completed_turn_is_not_reported_as_a_finished_turn() {
    let lines = vec![
        run_started("run-1"),
        run_terminal("run-1", "completed", None),
        run_started("run-2"),
        prompt_requested("run-2", "p-1"),
    ];
    assert!(
        !report_turn_finished(&lines),
        "an outstanding question must override an earlier completion"
    );
    // Once answered and that run completes, it is reportable again.
    let mut settled = lines;
    settled.push(prompt_settled("run-2", "p-1"));
    settled.push(run_terminal("run-2", "completed", None));
    assert!(report_turn_finished(&settled));
}

/// A question opened *and* answered before the watcher looked is not a
/// yield: the user is already past it, so the node must not light up — and
/// must not be told to resume from a wait it never entered.
#[test]
fn a_question_answered_within_one_read_batch_publishes_nothing() {
    let temp = tempfile::NamedTempFile::new().unwrap();
    std::fs::write(
        temp.path(),
        format!(
            "{}\n{}\n{}\n",
            run_started("run-1"),
            prompt_requested("run-1", "p-1"),
            prompt_settled("run-1", "p-1"),
        ),
    )
    .unwrap();
    let mut tail = SessionLogTail::default();
    assert!(
        tail.read_turns(temp.path()).unwrap().is_none(),
        "a prompt opened and answered in the same batch is not news either way"
    );
}

/// The resumption is published when the answer arrives in a later batch,
/// which is the case that actually strands a node when it is dropped.
#[test]
fn answering_a_surfaced_question_publishes_the_resumption() {
    let temp = tempfile::NamedTempFile::new().unwrap();
    std::fs::write(
        temp.path(),
        format!(
            "{}\n{}\n",
            run_started("run-1"),
            prompt_requested("run-1", "p-1")
        ),
    )
    .unwrap();
    let mut tail = SessionLogTail::default();
    let surfaced = tail
        .read_turns(temp.path())
        .unwrap()
        .expect("the question is news");
    assert_eq!(awaiting(&surfaced), ("run-1", "p-1"));
    // No new records: nothing re-published.
    assert!(tail.read_turns(temp.path()).unwrap().is_none());

    append(
        temp.path(),
        &format!("{}\n", prompt_settled("run-1", "p-1")),
    );
    let resumed_signal = tail
        .read_turns(temp.path())
        .unwrap()
        .expect("answering a question the user actually saw must resume the node");
    assert_eq!(resumed(&resumed_signal), ("run-1", "p-1"));
}

/// A question asked and then the turn ends in one batch: the node is done,
/// so the completion is the current state and must win.
#[test]
fn a_question_followed_by_a_terminal_in_one_batch_publishes_the_completion() {
    let temp = tempfile::NamedTempFile::new().unwrap();
    std::fs::write(
        temp.path(),
        format!(
            "{}\n{}\n{}\n",
            run_started("run-1"),
            prompt_requested("run-1", "p-1"),
            run_terminal("run-1", "completed", None),
        ),
    )
    .unwrap();
    let mut tail = SessionLogTail::default();
    let turn = tail
        .read_turns(temp.path())
        .unwrap()
        .expect("the terminal is current");
    assert_eq!(completed(&turn).terminal, "completed");
}

/// The open question publishes once, and the run's terminal still reports
/// normally afterwards — the two transitions are independent.
#[test]
fn an_open_question_publishes_and_the_later_terminal_still_completes() {
    let temp = tempfile::NamedTempFile::new().unwrap();
    std::fs::write(
        temp.path(),
        format!(
            "{}\n{}\n",
            run_started("run-1"),
            prompt_requested("run-1", "p-1")
        ),
    )
    .unwrap();
    let mut tail = SessionLogTail::default();
    let question = tail
        .read_turns(temp.path())
        .unwrap()
        .expect("the question is news");
    assert_eq!(awaiting(&question), ("run-1", "p-1"));
    // Re-reading the same records must not republish the question.
    assert!(tail.read_turns(temp.path()).unwrap().is_none());

    append(
        temp.path(),
        &format!(
            "{}\n{}\n",
            prompt_settled("run-1", "p-1"),
            run_terminal("run-1", "completed", None)
        ),
    );
    let turn = tail
        .read_turns(temp.path())
        .unwrap()
        .expect("the completion is the current state");
    assert_eq!(completed(&turn).terminal, "completed");
}

/// A partial `user_input_prompt_requested` record must not be consumed: it
/// could be the question the user is staring at.
#[test]
fn a_partially_written_question_is_not_published() {
    let temp = tempfile::NamedTempFile::new().unwrap();
    std::fs::write(temp.path(), format!("{}\n", run_started("run-1"))).unwrap();
    let mut tail = SessionLogTail::default();
    assert!(tail.read_turns(temp.path()).unwrap().is_none());

    append(temp.path(), prompt_requested("run-1", "p-1").trim_end());
    assert!(
        tail.read_turns(temp.path()).unwrap().is_none(),
        "an unterminated record is not yet a question"
    );

    append(temp.path(), "\n");
    let question = tail
        .read_turns(temp.path())
        .unwrap()
        .expect("the completed record is now a question");
    assert_eq!(awaiting(&question), ("run-1", "p-1"));
}

/// Muse nests each subagent's log under
/// `<session>/subagent/<child-uuid>/session.jsonl`. A node's turn signal must
/// come from its own top-level log only: a child's turn is not the node's,
/// and treating it as one would mark the node ready mid-flight. The lookup
/// reads `…/<day>/<session-id>/session.jsonl` at a fixed depth and does not
/// recurse, so a nested log is unreachable by *any* id — the strongest form
/// of the guarantee. If the lookup ever grows a recursive fallback, this test
/// is what must stop a subagent from hijacking its parent's turn signal.
#[test]
fn a_subagent_log_is_unreachable_so_it_can_never_signal_for_its_parent() {
    const PARENT: &str = "01a0c000-0000-7000-8000-000000000000";
    const CHILD: &str = "01a0d000-0000-7000-8000-000000000000";
    let dir = tempfile::tempdir().unwrap();
    let day = dir.path().join("sessions/2026/10/06");
    let parent_log = day.join(PARENT).join("session.jsonl");
    let child_log = day
        .join(PARENT)
        .join("subagent")
        .join(CHILD)
        .join("session.jsonl");
    std::fs::create_dir_all(child_log.parent().unwrap()).unwrap();
    std::fs::write(&parent_log, format!("{}\n", run_started("run-1"))).unwrap();
    std::fs::write(
        &child_log,
        format!("{}\n", run_terminal("child-run", "completed", None)),
    )
    .unwrap();

    // The node's own session resolves to its own log...
    assert_eq!(session_log_path_in(dir.path(), PARENT), Some(parent_log));
    // ...and a subagent id resolves to nothing at all, so a child's
    // completion can never be published as this node's turn.
    assert_eq!(session_log_path_in(dir.path(), CHILD), None);
    assert!(session_log_path_in(dir.path(), "unknown-session").is_none());
}

#[test]
fn tail_defers_a_partial_suffix_until_the_record_completes() {
    let temp = tempfile::NamedTempFile::new().unwrap();
    std::fs::write(temp.path(), format!("{}\n", run_started("run-1"))).unwrap();
    let mut tail = SessionLogTail::default();
    assert!(tail.read_turns(temp.path()).unwrap().is_none());

    // An unterminated terminal record must not be consumed.
    append(
        temp.path(),
        r#"{"payload_type":"runtime.session","payload":{"kind":"run","run_id":"run-1","event":{"kind":"terminal","terminal":"completed""#,
    );
    assert!(tail.read_turns(temp.path()).unwrap().is_none());

    append(temp.path(), "}}}\n");
    assert!(tail.read_turns(temp.path()).unwrap().is_some());
    // Re-reading the completed log must not re-publish.
    assert!(tail.read_turns(temp.path()).unwrap().is_none());
}

#[test]
fn late_observer_suppresses_an_earlier_turn_when_a_newer_run_is_active() {
    let temp = tempfile::NamedTempFile::new().unwrap();
    std::fs::write(
        temp.path(),
        format!(
            "{}\n{}\n{}\n",
            run_started("run-1"),
            run_terminal("run-1", "completed", None),
            run_started("run-2"),
        ),
    )
    .unwrap();
    let mut tail = SessionLogTail::default();
    assert!(
        tail.read_turns(temp.path()).unwrap().is_none(),
        "run-1's completion must not mark ready while run-2 is live"
    );
}

#[test]
fn tail_publishes_only_the_most_recent_terminal_when_several_are_read_at_once() {
    let temp = tempfile::NamedTempFile::new().unwrap();
    std::fs::write(
        temp.path(),
        format!(
            "{}\n{}\n{}\n{}\n",
            run_started("run-1"),
            run_terminal("run-1", "completed", None),
            run_started("run-2"),
            run_terminal("run-2", "completed", None),
        ),
    )
    .unwrap();
    let mut tail = SessionLogTail::default();
    let turn = tail
        .read_turns(temp.path())
        .unwrap()
        .expect("the current completion is published");
    assert_eq!(completed(&turn).run_id, "run-2");
}

#[test]
fn resume_baseline_ignores_the_pre_spawn_turn_and_reads_the_new_one() {
    let temp = tempfile::NamedTempFile::new().unwrap();
    std::fs::write(
        temp.path(),
        format!(
            "{}\n{}\n",
            run_started("old-run"),
            run_terminal("old-run", "completed", None),
        ),
    )
    .unwrap();
    let baseline = std::fs::metadata(temp.path()).unwrap().len();
    let mut tail = SessionLogTail::from_offset(baseline);
    assert!(tail.read_turns(temp.path()).unwrap().is_none());

    append(
        temp.path(),
        &format!(
            "{}\n{}\n",
            run_started("new-run"),
            run_terminal("new-run", "completed", None)
        ),
    );
    let turn = tail
        .read_turns(temp.path())
        .unwrap()
        .expect("the post-spawn turn is the only one published");
    assert_eq!(completed(&turn).run_id, "new-run");
}

/// Contract guard: the checked-in recorded session log must classify to
/// exactly one final turn completion. A Muse log-shape change turns this
/// red instead of silently degrading to no turn signal.
#[test]
fn checked_in_muse_fixture_has_one_final_turn_completion() {
    let mut tail = SessionLogTail::default();
    let temp = tempfile::NamedTempFile::new().unwrap();
    std::fs::write(
        temp.path(),
        include_str!("../../tests/fixtures/muse_session_log.jsonl"),
    )
    .unwrap();
    let turn = tail
        .read_turns(temp.path())
        .unwrap()
        .expect("the recorded log's final completion must classify");
    assert_eq!(completed(&turn).terminal, "completed");
}

/// The log path comes from Muse's `sessions` index. A schema/column rename
/// would otherwise silently strand every watcher, so pin the lookup: the
/// matching row resolves, an unknown session does not.
#[test]
fn index_lookup_resolves_the_matching_session_log_and_rejects_unknown() {
    const SESSION: &str = "01a08844-cd5c-7f83-8cce-84f84ac52dcf";
    const GUEST_LOG: &str = "/home/u/.local/share/muse/sessions/2026/09/12/01a08844-cd5c-7f83-8cce-84f84ac52dcf/session.jsonl";
    let dir = tempfile::tempdir().unwrap();
    let connection = rusqlite::Connection::open(dir.path().join("session-index.db")).unwrap();
    connection
        .execute_batch("CREATE TABLE sessions (session_id TEXT, session_log_path TEXT);")
        .unwrap();
    connection
        .execute(
            "INSERT INTO sessions VALUES (?1, ?2)",
            rusqlite::params![SESSION, GUEST_LOG],
        )
        .unwrap();
    drop(connection);

    let resolved = session_log_path_in(dir.path(), SESSION).expect("known session resolves");
    assert_eq!(resolved, PathBuf::from(crate::env::to_host_path(GUEST_LOG)));
    assert!(resolved.ends_with("session.jsonl"));
    assert!(session_log_path_in(dir.path(), "different-session").is_none());
}

#[test]
fn index_lookup_returns_none_without_an_index() {
    let dir = tempfile::tempdir().unwrap();
    assert!(session_log_path_in(dir.path(), "01a0").is_none());
}

/// Run 183: a live session is missing from `session-index.db`, so the
/// watcher must resolve its log from the on-disk session tree. Without this
/// the node published no turn signal, which also left the circuit wait
/// unobserved.
#[test]
fn session_log_resolves_from_the_session_tree_without_an_index() {
    const SESSION: &str = "01a0c54b-5ed4-7a61-91d7-a7a72c42fe24";
    let dir = tempfile::tempdir().unwrap();
    let log = dir
        .path()
        .join("sessions/2026/09/21")
        .join(SESSION)
        .join("session.jsonl");
    std::fs::create_dir_all(log.parent().unwrap()).unwrap();
    std::fs::write(&log, format!("{}\n", run_started("run-1"))).unwrap();

    assert_eq!(session_log_path_in(dir.path(), SESSION), Some(log));
    assert!(session_log_path_in(dir.path(), "different-session").is_none());
}

/// Live smoke (issue #1709). Drives the real `muse` binary in a scratch
/// workspace — offline, because the deterministic `echo` provider makes no
/// model call — and then asserts the watcher's *own* classifier consumes the
/// session log that run wrote and emits exactly one completed turn. This
/// exercises the live data path (live Muse → live `session.jsonl` →
/// `SessionLogTail` → Node Turn) rather than a recorded fixture.
///
/// The lookup is scoped to the test's own workspace through the production
/// helpers (`workspace_candidates` + `log_path`, both bounded), and the
/// resolved session must post-date the launch anchor — so the test cannot
/// pass against an unrelated pre-existing session log on the same machine.
///
/// `#[ignore]`d because it spawns an external CLI and appends a session log
/// to the user's real Muse data root. Run it explicitly:
/// `cargo test --lib muse_watcher::tests::live_muse_turn_smoke -- --ignored --nocapture`
#[test]
#[ignore = "spawns the real muse CLI; run explicitly for the #1709 live smoke"]
fn live_muse_turn_smoke() {
    use std::time::SystemTime;

    let binary = ["muse", "muse.exe"]
        .into_iter()
        .find(|candidate| {
            std::process::Command::new(candidate)
                .arg("--version")
                .output()
                .map(|output| output.status.success())
                .unwrap_or(false)
        })
        .expect("the live smoke needs the muse CLI on PATH");

    let workspace = tempfile::tempdir().expect("scratch workspace");
    // Muse records a workspace root; initialise a repository so the metadata
    // frame names this exact directory and the lookup below is unambiguous.
    let _ = std::process::Command::new("git")
        .args(["init", "--quiet"])
        .current_dir(workspace.path())
        .output();

    let anchor_ms = SystemTime::now()
        .duration_since(SystemTime::UNIX_EPOCH)
        .expect("system clock")
        .as_millis() as i64;
    let run = std::process::Command::new(binary)
        .current_dir(workspace.path())
        .args(["exec", "--provider", "echo", "buildmesh live smoke"])
        .output()
        .expect("spawn muse exec");
    assert!(
        run.status.success(),
        "muse exec failed: {}",
        String::from_utf8_lossy(&run.stderr)
    );

    // `output()` returns only once the child has exited, so its log is
    // complete: resolve the session it recorded *for this workspace* rather
    // than reading whichever log happens to be newest on the host.
    let workspace_path = workspace.path().to_string_lossy().to_string();
    let root = crate::services::muse_sessions::data_root(&workspace_path).expect("muse data root");
    let (session_id, recorded_ms) =
        crate::services::muse_sessions::workspace_candidates(&root, &workspace_path, anchor_ms)
            .into_iter()
            .max_by_key(|(_, recorded_ms)| *recorded_ms)
            .expect("muse must record a session for the test workspace");
    assert!(
        recorded_ms >= anchor_ms,
        "resolved a session recorded before this run ({recorded_ms} < {anchor_ms})"
    );

    let log =
        crate::services::muse_sessions::log_path(&root, &session_id).expect("session log path");
    assert!(
        PromptReceipt {
            path: log.clone(),
            offset: 0,
            prompt: "buildmesh live smoke".into()
        }
        .accepted(),
        "the installed Muse must record the exact accepted prompt at its native run boundary"
    );
    assert!(
        !PromptReceipt::from_log(log.clone(), "buildmesh live smoke")
            .unwrap()
            .accepted(),
        "a captured receipt must ignore the already-finished native run"
    );
    let turn = SessionLogTail::default()
        .read_turns(&log)
        .expect("read live session log")
        .expect("the live log must classify exactly one current turn");
    assert_eq!(completed(&turn).terminal, "completed");
}
