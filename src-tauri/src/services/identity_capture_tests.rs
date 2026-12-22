use super::*;
use crate::agent::process::testing::insert_standin;
use crate::models::{EnvType, SessionStatus};
use std::sync::Mutex;

const SCHEDULE: CaptureSchedule = CaptureSchedule {
    fast_ms: &[1, 2, 3],
    then_every_ms: 10,
    slow_polls: Some(2),
};

struct Node {
    _db: crate::db::test_support::IsolatedDbGuard,
    _root: tempfile::TempDir,
    id: i64,
}

fn running_node() -> Node {
    let db = crate::db::test_support::isolated();
    let root = tempfile::tempdir().unwrap();
    let path = root.path().to_string_lossy().into_owned();
    let mesh = crate::db::create_mesh("identity-capture", &path).unwrap();
    let node = crate::db::create_agent_node(crate::db::NewAgentNode {
        mesh_id: mesh.id,
        name: "capture-node",
        path: &path,
        branch: "main",
        env: EnvType::Windows,
        provider: "cline",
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
    crate::db::update_agent_node_status(node.id, SessionStatus::Running).unwrap();
    launch_at(node.id, 1_000);
    insert_standin(&PROCESS_REGISTRY, node.id);
    Node {
        _db: db,
        _root: root,
        id: node.id,
    }
}

impl Drop for Node {
    fn drop(&mut self) {
        PROCESS_REGISTRY.kill_session(self.id);
    }
}

fn launch_at(node_id: i64, generation_ms: i64) {
    crate::db::write_conn()
        .execute(
            "UPDATE agent_nodes SET cli_session_id = NULL, session_started_at = ?1 WHERE id = ?2",
            [generation_ms, node_id],
        )
        .unwrap();
}

fn stored_id(node_id: i64) -> Option<String> {
    crate::db::get_agent_node_by_id(node_id)
        .unwrap()
        .cli_session_id
}

fn capture(
    node_id: i64,
    find: impl Fn(Launch) -> Result<Option<String>, String> + Send + Sync + 'static,
    on_identity: impl Fn(&str) -> Result<(), String> + Send + Sync + 'static,
) -> Capture {
    Capture::of_running_process(node_id, "test", find, on_identity)
}

async fn run(capture: Capture) -> (Outcome, Vec<u64>) {
    let slept = Mutex::new(Vec::new());
    let outcome = capture
        .run(&SCHEDULE, |ms| {
            slept.lock().unwrap().push(ms);
            async {}
        })
        .await;
    (outcome, slept.into_inner().unwrap())
}

fn counter() -> (Arc<Mutex<usize>>, impl Fn() -> usize + Send + Sync) {
    let calls = Arc::new(Mutex::new(0));
    let counted = Arc::clone(&calls);
    (calls, move || {
        let mut calls = counted.lock().unwrap();
        *calls += 1;
        *calls
    })
}

#[tokio::test]
async fn polls_until_the_harness_publishes_its_session_and_stores_it() {
    let node = running_node();
    let (_, call) = counter();
    let (outcome, slept) = run(capture(
        node.id,
        move |launch| {
            assert_eq!(launch.generation_ms, Some(1_000));
            Ok((call() == 4).then(|| "published".to_string()))
        },
        |_| Ok(()),
    ))
    .await;

    assert_eq!(outcome, Outcome::Captured);
    assert_eq!(slept, [1, 2, 3, 10]);
    assert_eq!(stored_id(node.id).as_deref(), Some("published"));
}

#[tokio::test]
async fn an_identity_stored_by_another_path_ends_capture_without_a_scan() {
    let node = running_node();
    assert!(crate::db::set_cli_session_id_if_missing(node.id, "from-webhook").unwrap());
    let seen = Arc::new(Mutex::new(None));
    let seen_by_hook = Arc::clone(&seen);
    let (outcome, _) = run(capture(
        node.id,
        |_| panic!("a stored identity must not be scanned for again"),
        move |id| {
            *seen_by_hook.lock().unwrap() = Some(id.to_string());
            Ok(())
        },
    ))
    .await;

    assert_eq!(outcome, Outcome::Captured);
    assert_eq!(seen.lock().unwrap().as_deref(), Some("from-webhook"));
}

#[tokio::test]
async fn a_scan_that_outlives_its_launch_cannot_name_the_replacement() {
    let node = running_node();
    let node_id = node.id;
    let (outcome, _) = run(capture(
        node_id,
        move |_| {
            launch_at(node_id, 2_000);
            Ok(Some("retired-conversation".to_string()))
        },
        |_| panic!("a refused identity must not be announced"),
    ))
    .await;

    assert_eq!(outcome, Outcome::Replaced);
    assert_eq!(stored_id(node_id), None);
}

#[tokio::test]
async fn a_launch_without_a_recorded_start_is_still_captured() {
    let node = running_node();
    crate::db::write_conn()
        .execute(
            "UPDATE agent_nodes SET session_started_at = NULL WHERE id = ?1",
            [node.id],
        )
        .unwrap();
    let (outcome, _) = run(capture(
        node.id,
        |launch| {
            assert_eq!(launch.generation_ms, None);
            Ok(Some("legacy".to_string()))
        },
        |_| Ok(()),
    ))
    .await;

    assert_eq!(outcome, Outcome::Captured);
    assert_eq!(stored_id(node.id).as_deref(), Some("legacy"));
}

#[tokio::test]
async fn a_failed_attempt_is_retried() {
    let node = running_node();
    let (_, call) = counter();
    let (outcome, slept) = run(capture(
        node.id,
        move |_| match call() {
            1 => Err("store is locked".to_string()),
            _ => Ok(Some("after-retry".to_string())),
        },
        |_| Ok(()),
    ))
    .await;

    assert_eq!(outcome, Outcome::Captured);
    assert_eq!(slept, [1, 2]);
    assert_eq!(stored_id(node.id).as_deref(), Some("after-retry"));
}

#[tokio::test]
async fn a_failed_follow_up_is_retried_with_the_stored_identity() {
    let node = running_node();
    let (scans, scan) = counter();
    let (follow_ups, follow_up) = counter();
    let (outcome, _) = run(capture(
        node.id,
        move |_| {
            scan();
            Ok(Some("captured".to_string()))
        },
        move |id| {
            assert_eq!(id, "captured");
            match follow_up() {
                1 => Err("log not visible yet".to_string()),
                _ => Ok(()),
            }
        },
    ))
    .await;

    assert_eq!(outcome, Outcome::Captured);
    assert_eq!(*scans.lock().unwrap(), 1);
    assert_eq!(*follow_ups.lock().unwrap(), 2);
}

#[tokio::test]
async fn an_identity_another_node_owns_is_not_taken_and_polling_continues() {
    let node = running_node();
    let owned = crate::db::get_agent_node_by_id(node.id).unwrap();
    let sibling = crate::db::create_agent_node(crate::db::NewAgentNode {
        mesh_id: owned.mesh_id,
        name: "sibling",
        path: &owned.path,
        branch: "main",
        env: EnvType::Windows,
        provider: "cline",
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
    assert!(crate::db::set_cli_session_id_if_missing(sibling.id, "sibling-session").unwrap());
    let (_, call) = counter();
    let (outcome, slept) = run(capture(
        node.id,
        move |_| {
            Ok(Some(match call() {
                1 => "sibling-session".to_string(),
                _ => "own-session".to_string(),
            }))
        },
        |_| Ok(()),
    ))
    .await;

    assert_eq!(outcome, Outcome::Captured);
    assert_eq!(slept, [1, 2]);
    assert_eq!(stored_id(node.id).as_deref(), Some("own-session"));
}

#[tokio::test]
async fn capture_stops_when_its_process_exits_or_is_replaced() {
    let exit: fn(i64) = |id| {
        PROCESS_REGISTRY
            .get(&id)
            .unwrap()
            .reader_alive
            .store(false, Ordering::SeqCst)
    };
    let kill: fn(i64) = |id| {
        PROCESS_REGISTRY.kill_session(id);
    };
    let respawn: fn(i64) = |id| {
        PROCESS_REGISTRY.kill_session(id);
        insert_standin(&PROCESS_REGISTRY, id);
    };
    for (ending, end_process) in [("exit", exit), ("kill", kill), ("respawn", respawn)] {
        let node = running_node();
        let (scans, scan) = counter();
        let mut polls = 0;
        let outcome = capture(
            node.id,
            move |_| {
                scan();
                Ok(None)
            },
            |_| Ok(()),
        )
        .run(&SCHEDULE, |_| {
            polls += 1;
            if polls == 2 {
                end_process(node.id);
            }
            async {}
        })
        .await;

        assert_eq!(outcome, Outcome::ProcessGone, "{ending}");
        assert_eq!(*scans.lock().unwrap(), 1, "{ending}");
    }
}

#[tokio::test]
async fn a_capture_task_that_starts_late_still_dates_sessions_from_the_launch() {
    let node = running_node();
    let mut pending = capture(
        node.id,
        |launch| Ok(Some(launch.polling_since_ms.to_string())),
        |_| Ok(()),
    );
    pending.polling_since_ms = 1_234;
    run(pending).await;

    assert_eq!(stored_id(node.id).as_deref(), Some("1234"));
}

#[tokio::test]
async fn the_launch_is_recorded_before_the_capture_task_runs() {
    let node = running_node();
    let (scans, scan) = counter();
    let waiting = capture_launch(
        node.id,
        "test",
        CaptureSchedule {
            fast_ms: &[0],
            then_every_ms: 0,
            slow_polls: Some(0),
        },
        move |_| {
            scan();
            Ok(None)
        },
        |_| Ok(()),
    );
    PROCESS_REGISTRY.kill_session(node.id);
    insert_standin(&PROCESS_REGISTRY, node.id);

    assert_eq!(waiting.await, Outcome::ProcessGone);
    assert_eq!(*scans.lock().unwrap(), 0);
}

#[derive(Clone, Default)]
struct Warnings(Arc<Mutex<Vec<String>>>);

impl std::io::Write for Warnings {
    fn write(&mut self, line: &[u8]) -> std::io::Result<usize> {
        let text = String::from_utf8_lossy(line).into_owned();
        self.0.lock().unwrap().push(text);
        Ok(line.len())
    }
    fn flush(&mut self) -> std::io::Result<()> {
        Ok(())
    }
}

impl<'a> tracing_subscriber::fmt::MakeWriter<'a> for Warnings {
    type Writer = Warnings;
    fn make_writer(&'a self) -> Warnings {
        self.clone()
    }
}

async fn warnings_from_endless_polling(capture: Capture, polls: usize) -> Vec<String> {
    let warnings = Warnings::default();
    let _logging = tracing::subscriber::set_default(
        tracing_subscriber::fmt()
            .with_writer(warnings.clone())
            .with_max_level(tracing::Level::WARN)
            .with_ansi(false)
            .finish(),
    );
    tracing::callsite::rebuild_interest_cache();
    let node_id = capture.node_id;
    let mut slept = 0;
    let endless = CaptureSchedule {
        fast_ms: &[],
        then_every_ms: 1,
        slow_polls: None,
    };
    let outcome = capture
        .run(&endless, |_| {
            slept += 1;
            if slept > polls {
                PROCESS_REGISTRY.kill_session(node_id);
            }
            async {}
        })
        .await;
    assert_eq!(outcome, Outcome::ProcessGone);
    let lines = warnings.0.lock().unwrap();
    lines
        .iter()
        .filter(|line| line.contains("test session capture"))
        .cloned()
        .collect()
}

#[tokio::test]
async fn an_endless_schedule_warns_once_while_the_launch_cannot_be_read() {
    let node = running_node();
    crate::db::write_conn()
        .execute(
            "UPDATE agent_nodes SET session_started_at = 'unreadable' WHERE id = ?1",
            [node.id],
        )
        .unwrap();
    let (scans, scan) = counter();
    let polling = capture(
        node.id,
        move |_| {
            scan();
            Ok(None)
        },
        |_| Ok(()),
    );

    let warnings = warnings_from_endless_polling(polling, 4).await;

    assert_eq!(warnings.len(), 1, "{warnings:?}");
    assert!(warnings[0].contains("session_started_at"), "{warnings:?}");
    assert_eq!(*scans.lock().unwrap(), 0);
}

#[tokio::test]
async fn an_endless_schedule_warns_at_the_start_of_each_run_of_failures() {
    let node = running_node();
    let (_, call) = counter();
    let polling = capture(
        node.id,
        move |_| match call() {
            3 => Ok(None),
            poll => Err(format!("failure at poll {poll}")),
        },
        |_| Ok(()),
    );

    let warnings = warnings_from_endless_polling(polling, 5).await;

    assert_eq!(warnings.len(), 2, "{warnings:?}");
    assert!(warnings[0].contains("failure at poll 1"), "{warnings:?}");
    assert!(warnings[1].contains("failure at poll 4"), "{warnings:?}");
}

#[tokio::test]
async fn capture_gives_up_when_the_schedule_is_spent() {
    let node = running_node();
    let (outcome, slept) = run(capture(node.id, |_| Ok(None), |_| Ok(()))).await;

    assert_eq!(outcome, Outcome::GaveUp);
    assert_eq!(slept, [1, 2, 3, 10, 10]);
    assert_eq!(stored_id(node.id), None);
}

#[test]
fn a_schedule_without_a_slow_limit_keeps_polling() {
    let schedule = CaptureSchedule {
        fast_ms: &[],
        then_every_ms: 7,
        slow_polls: None,
    };
    assert_eq!(schedule.delays().take(1_000).last(), Some(7));
}

#[tokio::test]
async fn capture_tells_the_terminal_reader_that_the_identity_is_known() {
    for stored_elsewhere in [false, true] {
        let node = running_node();
        if stored_elsewhere {
            assert!(crate::db::set_cli_session_id_if_missing(node.id, "from-webhook").unwrap());
        }
        run(capture(
            node.id,
            |_| Ok(Some("published".to_string())),
            |_| Ok(()),
        ))
        .await;

        let known = PROCESS_REGISTRY
            .get(&node.id)
            .unwrap()
            .cli_session_id_known
            .load(std::sync::atomic::Ordering::SeqCst);
        assert!(known, "stored elsewhere: {stored_elsewhere}");
    }
}

#[tokio::test]
async fn an_identity_stored_during_the_last_scan_is_not_a_give_up() {
    for scan_finds in [None, Some("published")] {
        let node = running_node();
        let node_id = node.id;
        let (_, call) = counter();
        let (outcome, _) = run(capture(
            node_id,
            move |_| {
                if call() < 5 {
                    return Ok(None);
                }
                crate::db::set_cli_session_id_if_missing(node_id, "published").unwrap();
                Ok(scan_finds.map(str::to_string))
            },
            |_| Ok(()),
        ))
        .await;

        assert_eq!(outcome, Outcome::Captured, "scan finds {scan_finds:?}");
    }
}

#[test]
fn every_harness_keeps_its_polling_schedule() {
    use crate::agent::provider::adapters::{freebuff, muse};
    use crate::services::{
        agy_session, cline_session, codex_session, commandcode_session, devin_session,
    };

    let pinned = |schedule: CaptureSchedule| {
        (
            schedule.fast_ms,
            schedule.then_every_ms,
            schedule.slow_polls,
        )
    };
    let agy: &[u64] = &[500, 1_000, 2_000, 4_000];
    let cline: &[u64] = &[400, 800, 1_600, 2_500, 4_000];
    let codex: &[u64] = &[500, 1_000, 2_000, 4_000, 6_000];
    let commandcode: &[u64] = &[400, 800, 1_600, 2_500, 4_000, 6_000];
    let muse_fast: &[u64] = &[200, 500, 1_000, 2_000, 4_000, 8_000, 15_000, 30_000];
    let none: &[u64] = &[];
    for (harness, schedule, expected) in [
        (
            "agy",
            agy_session::CAPTURE_SCHEDULE,
            (agy, 10_000, Some(30)),
        ),
        (
            "cline",
            cline_session::CAPTURE_SCHEDULE,
            (cline, 10_000, Some(30)),
        ),
        (
            "codex",
            codex_session::CAPTURE_SCHEDULE,
            (codex, 10_000, Some(30)),
        ),
        (
            "commandcode",
            commandcode_session::CAPTURE_SCHEDULE,
            (commandcode, 10_000, Some(60)),
        ),
        (
            "devin",
            devin_session::CAPTURE_SCHEDULE,
            (cline, 10_000, Some(30)),
        ),
        ("muse", muse::CAPTURE_SCHEDULE, (muse_fast, 60_000, Some(3))),
        ("freebuff", freebuff::CAPTURE_SCHEDULE, (none, 10_000, None)),
    ] {
        assert_eq!(pinned(schedule), expected, "{harness}");
    }
}
