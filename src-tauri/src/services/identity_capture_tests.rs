use super::*;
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
    Node {
        _db: db,
        _root: root,
        id: node.id,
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
    Capture {
        node_id,
        harness: "test",
        find: Box::new(find),
        on_identity: Box::new(on_identity),
    }
}

async fn run(capture: Capture) -> (Outcome, Vec<u64>) {
    let slept = Mutex::new(Vec::new());
    let outcome = capture
        .run(
            &SCHEDULE,
            |ms| {
                slept.lock().unwrap().push(ms);
                async {}
            },
            || true,
        )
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
async fn capture_stops_when_the_process_is_gone() {
    let node = running_node();
    let outcome = capture(
        node.id,
        |_| panic!("a dead process must not be scanned for"),
        |_| Ok(()),
    )
    .run(&SCHEDULE, |_| async {}, || false)
    .await;

    assert_eq!(outcome, Outcome::ProcessGone);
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

#[test]
fn a_respawned_process_is_not_the_launch_that_started_polling() {
    let node = running_node();
    crate::agent::process::testing::insert_standin(&PROCESS_REGISTRY, node.id);
    let launched = process_incarnation(node.id);
    PROCESS_REGISTRY.kill_session(node.id);
    assert_eq!(process_incarnation(node.id), None);

    crate::agent::process::testing::insert_standin(&PROCESS_REGISTRY, node.id);
    assert_ne!(process_incarnation(node.id), launched);
    PROCESS_REGISTRY.kill_session(node.id);
}

#[tokio::test]
async fn capture_tells_the_terminal_reader_that_the_identity_is_known() {
    for stored_elsewhere in [false, true] {
        let node = running_node();
        crate::agent::process::testing::insert_standin(&PROCESS_REGISTRY, node.id);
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
        PROCESS_REGISTRY.kill_session(node.id);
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
fn every_harness_keeps_polling_past_a_slow_first_prompt() {
    use crate::agent::provider::adapters::{freebuff, muse};
    use crate::services::{
        agy_session, cline_session, codex_session, commandcode_session, devin_session,
    };

    for (harness, schedule, window_ms) in [
        ("agy", agy_session::CAPTURE_SCHEDULE, 307_500),
        ("cline", cline_session::CAPTURE_SCHEDULE, 309_300),
        ("codex", codex_session::CAPTURE_SCHEDULE, 313_500),
        (
            "commandcode",
            commandcode_session::CAPTURE_SCHEDULE,
            615_300,
        ),
        ("devin", devin_session::CAPTURE_SCHEDULE, 309_300),
        ("muse", muse::CAPTURE_SCHEDULE, 240_700),
    ] {
        assert_eq!(schedule.delays().sum::<u64>(), window_ms, "{harness}");
    }
    assert_eq!(freebuff::CAPTURE_SCHEDULE.slow_polls, None);
}
