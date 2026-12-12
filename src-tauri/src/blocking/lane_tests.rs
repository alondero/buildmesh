use super::*;

/// The lanes are process-wide statics, so a test that saturates one must not
/// overlap another that measures it. The saturating tests in this module hold this lock.
static LANE_SATURATION: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn expensive_git_work_cannot_starve_control_plane_offloads() {
    let _lane_saturation = LANE_SATURATION.lock().await;
    use std::sync::{
        atomic::{AtomicBool, Ordering},
        Arc,
    };
    use std::time::{Duration, Instant};

    const BURST: usize = 520;
    const TOKIO_BLOCKING_THREADS: usize = 512;
    const CONTROL_BUDGET: Duration = Duration::from_millis(250);

    run_blocking("write_to_agent_signal", || Ok::<(), String>(()))
        .await
        .unwrap();

    let release = Arc::new(AtomicBool::new(false));
    let (started_tx, mut started_rx) = tokio::sync::mpsc::unbounded_channel();
    let mut burst = Vec::new();
    for _ in 0..BURST {
        let release = Arc::clone(&release);
        let started_tx = started_tx.clone();
        burst.push(tokio::spawn(async move {
            let _ = run_blocking("get_git_summary", move || {
                let _ = started_tx.send(());
                while !release.load(Ordering::SeqCst) {
                    std::thread::sleep(Duration::from_millis(5));
                }
                Ok::<(), String>(())
            })
            .await;
        }));
    }

    let mut running = 0usize;
    let mut last_started = Instant::now();
    let wait_started = Instant::now();
    while running < TOKIO_BLOCKING_THREADS {
        if running >= GIT_WORKERS && last_started.elapsed() >= Duration::from_millis(200) {
            break;
        }
        if wait_started.elapsed() >= Duration::from_secs(3) {
            panic!("only {running} saturated Git workers started");
        }
        match tokio::time::timeout(Duration::from_millis(25), started_rx.recv()).await {
            Ok(Some(())) => {
                running += 1;
                last_started = Instant::now();
            }
            Ok(None) => panic!("the Git worker channel closed after {running} starts"),
            Err(_) if running < GIT_WORKERS => continue,
            Err(_) => {}
        }
    }

    let mut samples = Vec::new();
    let mut starved = false;
    for _ in 0..12 {
        let direct_started = Instant::now();
        crate::commands::pty_output::acknowledge_pty_output(0, 0, 0, false);
        crate::diagnostics::heartbeat::receive(true, Vec::new());
        assert!(
            direct_started.elapsed() < CONTROL_BUDGET,
            "heartbeat/acknowledgement fast paths took {:?}",
            direct_started.elapsed()
        );
        let started = Instant::now();
        let control = run_blocking("write_to_agent_signal", || Ok::<(), String>(()));
        match tokio::time::timeout(CONTROL_BUDGET, control).await {
            Ok(result) => {
                result.unwrap();
                samples.push(started.elapsed());
            }
            Err(_) => {
                starved = true;
                break;
            }
        }
    }
    let worst = samples.iter().copied().max().unwrap_or(CONTROL_BUDGET);

    release.store(true, Ordering::SeqCst);
    for task in burst {
        let _ = task.await;
    }

    if starved {
        panic!(
            "control-plane offload waited at least {:?} behind saturated Git work",
            CONTROL_BUDGET
        );
    }
    assert!(
        worst < CONTROL_BUDGET,
        "worst control-plane offload waited {:?}, exceeding the {:?} budget across {} samples",
        worst,
        CONTROL_BUDGET,
        samples.len()
    );
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn expensive_git_offloads_are_bounded_instead_of_using_every_shared_slot() {
    let _lane_saturation = LANE_SATURATION.lock().await;
    use std::sync::{
        atomic::{AtomicUsize, Ordering},
        Arc,
    };
    use std::time::Duration;

    const TASKS: usize = 20;
    const MAX_BULK_WORKERS: usize = 4;

    let in_flight = Arc::new(AtomicUsize::new(0));
    let peak = Arc::new(AtomicUsize::new(0));
    let mut tasks = Vec::new();
    for _ in 0..TASKS {
        let in_flight = Arc::clone(&in_flight);
        let peak = Arc::clone(&peak);
        tasks.push(tokio::spawn(async move {
            run_blocking("get_git_summary", move || {
                let current = in_flight.fetch_add(1, Ordering::SeqCst) + 1;
                peak.fetch_max(current, Ordering::SeqCst);
                std::thread::sleep(Duration::from_millis(25));
                in_flight.fetch_sub(1, Ordering::SeqCst);
                Ok::<(), String>(())
            })
            .await
            .unwrap();
        }));
    }
    for task in tasks {
        task.await.unwrap();
    }

    assert!(
        peak.load(Ordering::SeqCst) <= MAX_BULK_WORKERS,
        "Git burst reached {} concurrent workers; the bulk lane is capped at {}",
        peak.load(Ordering::SeqCst),
        MAX_BULK_WORKERS
    );
}

#[test]
fn github_feed_and_git_mutation_labels_stay_out_of_the_shared_pool() {
    for label in [
        "companion_create_node",
        "cross_runtime_git",
        "create_agent_node",
        "drain_pending_removals",
        "get_git_status",
        "get_mesh_git_state_batch",
        "http_create_node",
        "http_spawn_pull_request",
        "import_discovered_agent_node",
    ] {
        assert!(
            matches!(lane_for(label), BlockingLane::Git),
            "{label} must use the bounded Git lane"
        );
    }
    assert!(matches!(
        lane_for("write_to_agent_signal"),
        BlockingLane::Control
    ));
}

#[test]
fn github_api_reads_use_the_network_lane_not_the_git_lane() {
    for label in [
        "companion_issues",
        "companion_open_issues",
        "companion_pulls",
        "get_mesh_git_static",
        "get_open_pr_for_node",
        "get_open_pr_remote_state_for_node",
        "get_pr_mergeability",
        "get_prs_mergeability",
        "get_repo_issues",
        "get_repo_labels",
        "get_repo_open_counts",
        "get_repo_pulls",
        "http_list_pulls",
    ] {
        assert!(
            matches!(lane_for(label), BlockingLane::Network),
            "{label} must use the network lane so GitHub waits cannot occupy git workers"
        );
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn github_network_waits_do_not_delay_git_jobs() {
    let _lane_saturation = LANE_SATURATION.lock().await;
    use std::sync::{
        atomic::{AtomicBool, AtomicUsize, Ordering},
        Arc,
    };
    use std::time::{Duration, Instant};

    let release = Arc::new(AtomicBool::new(false));
    let parked = Arc::new(AtomicUsize::new(0));
    let mut network = Vec::new();
    for _ in 0..NETWORK_WORKERS {
        let release = Arc::clone(&release);
        let parked = Arc::clone(&parked);
        network.push(tokio::spawn(async move {
            run_blocking("get_repo_pulls", move || {
                parked.fetch_add(1, Ordering::SeqCst);
                while !release.load(Ordering::SeqCst) {
                    std::thread::sleep(Duration::from_millis(5)); // allow-timing-assertion: release-flag poll; no assertion depends on its duration
                }
                Ok::<(), String>(())
            })
            .await
        }));
    }

    let wait_started = Instant::now();
    while parked.load(Ordering::SeqCst) < NETWORK_WORKERS {
        // allow-timing-assertion: saturation watchdog so a broken lane fails instead of hanging
        assert!(
            wait_started.elapsed() < Duration::from_secs(3),
            "the network lane never saturated"
        );
        tokio::time::sleep(Duration::from_millis(5)).await;
    }

    // allow-timing-assertion: watchdog bound; the git job must start while the network workers are parked, and 500 ms is far above a healthy queue wait
    let git = tokio::time::timeout(
        Duration::from_millis(500),
        run_blocking("get_git_status", || Ok::<(), String>(())),
    )
    .await;

    release.store(true, Ordering::SeqCst);
    for handle in network {
        handle.await.unwrap().unwrap();
    }
    assert!(
        matches!(git, Ok(Ok(()))),
        "a local git read must start while every network worker is waiting on GitHub"
    );
}
