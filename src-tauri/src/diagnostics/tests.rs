//! Tests for the diagnostics sample line and (on Windows) the vitals FFI.

use super::*;
use resources::{ChildCounts, ThreadCpu, WebViewProcess};

fn sample_fixture() -> Sample {
    Sample {
        uptime_secs: 600,
        resources: ResourceSample {
            vitals: ProcessVitals {
                working_set_bytes: 812 * 1024 * 1024,
                private_bytes: 1340 * 1024 * 1024,
                handle_count: 4123,
                thread_count: 210,
                child_process_count: 8,
            },
            children: Some(ChildCounts {
                git: 2,
                pty: 1,
                shell: 1,
                agent: 1,
                webview: 2,
                other: 1,
            }),
            threads: vec![
                ThreadCpu {
                    name: "circuit-worker".into(),
                    tid: Some(42),
                    percent: Some(99.5),
                    lifetime_secs: 259_201.5,
                },
                ThreadCpu {
                    name: "unnamed".into(),
                    tid: None,
                    percent: Some(1.2),
                    lifetime_secs: 35.0,
                },
                ThreadCpu {
                    name: "my thread:0".into(),
                    tid: Some(17),
                    percent: None,
                    lifetime_secs: 0.0,
                },
            ],
            webview: vec![
                WebViewProcess {
                    pid: 31,
                    kind: "browser",
                    percent: Some(2.5),
                    working_set_bytes: Some(128 * 1024 * 1024),
                    compositor_percent: None,
                    renderer_main_percent: None,
                },
                WebViewProcess {
                    pid: 32,
                    kind: "renderer",
                    percent: Some(140.5),
                    working_set_bytes: Some(256 * 1024 * 1024),
                    compositor_percent: Some(90.0),
                    renderer_main_percent: Some(0.0),
                },
            ],
        },
        watchers: 6,
        pty_sessions: 6,
        pty_queue_messages: 0,
        pty_queue_bytes: 0,
        git_changed_total: 142,
        git_changed_delta: 20,
        circuit_passes_delta: 10,
        circuit_admitted_wakes_delta: 23,
        circuit_self_work_delta: 41,
        elapsed_secs: 5.0,
        log_bytes_delta: 1_000,
        bg_sync_attempts: 12,
        bg_sync_advanced: 2,
        bg_sync_permanent_failures: 1,
        bg_sync_transient_failures: 3,
        bg_sync_timeout_failures: 2,
        bg_sync_network_failures: 1,
        bg_sync_last_ms: 430,
        git_timeouts: 0,
        webview2_failures: 1,
        db_pool: Some(crate::db::ReaderPoolStats {
            in_use: 3,
            available: 5,
            checkouts: 412,
            timeouts: 1,
            longest_wait_ms: 980,
            longest_lease_ms: 1_250,
            lease_p99_ms: 420,
        }),
    }
}

/// The line is greppable: a stable `DIAG` prefix and `key=value` fields, with
/// bytes rendered as whole MiB and the GIT_CHANGED rate derived from the delta
/// and interval. Anchoring the exact fields means a field rename/reorder is a
/// visible test change, not a silent break of a log a user is handing back.
#[test]
fn format_line_renders_expected_fields() {
    let line = format_line(&sample_fixture());
    assert!(line.starts_with("DIAG "), "stable grep prefix, got: {line}");
    assert!(line.contains("uptime_s=600"));
    assert!(
        line.contains("rss_mb=812"),
        "working set in whole MiB: {line}"
    );
    assert!(
        line.contains("priv_mb=1340"),
        "private bytes in whole MiB: {line}"
    );
    assert!(line.contains("handles=4123"));
    assert!(line.contains("threads=210"));
    assert!(line.contains("webview2_failures=1"));
    assert!(line.contains("child_procs=8"));
    assert!(line.contains("watchers=6"));
    assert!(line.contains("pty=6"));
    // Issue #1530: the PTY input queue's own depth and bytes are on the line,
    // so a refused prompt is diagnosable after the fact. The fixture is idle,
    // so both read zero and any non-zero here would be a gauge leak.
    assert!(
        line.contains("pty_qmsg=0"),
        "queue depth on the DIAG line: {line}"
    );
    assert!(
        line.contains("pty_qbytes=0"),
        "queue bytes on the DIAG line: {line}"
    );
    // 20 emits over a 5 s interval → 4.0 per second.
    assert!(
        line.contains("git_changed=142(+20/4.0ps)"),
        "git_changed total/delta/rate: {line}"
    );
    // Issue #2832: permanent and transient background-sync failures are
    // counted SEPARATELY. A permanent one (a Mesh whose `base_ref` names a
    // branch the remote does not have) is not self-healing on the retry
    // schedule — the worker pauses that Mesh's sync — so a climbing
    // `fail_perm` is a misconfiguration, while `fail_trans` is the network.
    assert!(line.contains(
        "bg_sync=att:12/adv:2/fail_perm:1/fail_trans:6/fail_timeout:2/fail_net:1/last_ms:430"
    ));
    assert!(line.contains("git_timeouts=0"));
    assert!(line.contains("log_bytes_per_min=12000"));
    // Issue #1533: the reader pool's saturation is on the line, so a pool
    // exhaustion that used to kill the app is diagnosable after the fact.
    assert!(
        line.contains("db_pool=use:3/avail:5/checkouts:412/timeouts:1/wait_ms:980/lease_ms:1250/lease_p99_ms:420"),
        "pool saturation on the DIAG line: {line}"
    );
    assert!(line.contains("child_kinds=git:2/pty:1/shell:1/agent:1/webview:2/other:1"));
    assert!(line.contains(
        "thread_cpu=circuit-worker@42:pct:99.5/cpu_s:259201.5,unnamed:pct:1.2/cpu_s:35.0,my%20thread%3A0@17:pct:na/cpu_s:0.0"
    ));
    assert!(line.contains(
        "webview_cpu=browser@31:pct:2.5/rss_mb:128,renderer@32:pct:140.5/rss_mb:256/Compositor:90.0/CrRendererMain:0.0"
    ));
    assert!(line.contains("circuit_worker=passes_ps:2.0/admitted_wakes_ps:4.6/self_work_ps:8.2"));
}

/// Before the database is initialised there is no pool to report, and the line
/// must say so rather than print a pool that looks perfectly idle.
#[test]
fn format_line_reports_an_uninitialised_pool_as_off() {
    let mut s = sample_fixture();
    s.db_pool = None;
    let line = format_line(&s);
    assert!(line.contains("db_pool=off"), "{line}");
}

/// A zero elapsed must not divide-by-zero into NaN/inf — the rate is 0.
#[test]
fn format_line_handles_zero_elapsed() {
    let mut s = sample_fixture();
    s.elapsed_secs = 0.0;
    let line = format_line(&s);
    assert!(
        line.contains("(+20/0.0ps)"),
        "zero elapsed → 0 rate, got: {line}"
    );
    assert!(line.contains("circuit_worker=passes_ps:0.0/admitted_wakes_ps:0.0/self_work_ps:0.0"));
}

#[test]
fn new_diagnostics_generations_begin_with_the_build_stamp() {
    let stamp = BuildStamp {
        commit: "0123456789012345678901234567890123456789",
        describe: "v1.8.0-4-g0123456-dirty",
        version: "1.8.0-0",
        build_time_unix_s: "1796000000",
        webview2: Some("158.0.4370.45 beta"),
        display_scale: Some(1.25),
        interval: Duration::from_secs(5),
        pid: 1234,
    };
    let fields = stamp.fields();
    assert_eq!(
        fields,
        "git_sha=0123456789012345678901234567890123456789 git_describe=v1.8.0-4-g0123456-dirty version=1.8.0-0 build_time_unix_s=1796000000 webview2=158.0.4370.45%20beta display_scale=1.250 interval_ms=5000 pid=1234"
    );
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("diagnostics.log");
    let mut writer = RotatingWriter::with_limits(path.clone(), 325, 2).unwrap();
    writer.start_session(&fields).unwrap();
    for (number, marker) in [
        (1, "session_start"),
        (2, "build_stamp"),
        (3, "build_stamp"),
        (4, "build_stamp"),
    ] {
        writer.write_line(&format!("DIAG sample={number}")).unwrap();
        let contents = std::fs::read_to_string(&path).unwrap();
        let mut lines = contents
            .lines()
            .filter_map(|line| line.split_once(' '))
            .map(|(_, line)| line);
        assert_eq!(
            lines.next(),
            Some(format!("DIAG {marker} {fields}").as_str())
        );
        assert_eq!(lines.next(), Some(format!("DIAG sample={number}").as_str()));
        assert_eq!(lines.next(), None);
    }
    for (generation, sample) in [(1, 3), (2, 2)] {
        let archive =
            std::fs::read_to_string(dir.path().join(format!("diagnostics.log.{generation}")))
                .unwrap();
        let mut lines = archive.lines();
        assert!(lines
            .next()
            .unwrap()
            .ends_with(&format!("DIAG build_stamp {fields}")));
        assert!(lines
            .next()
            .unwrap()
            .ends_with(&format!("DIAG sample={sample}")));
        assert_eq!(lines.next(), None);
    }
    assert!(!dir.path().join("diagnostics.log.3").exists());
}

#[cfg(windows)]
#[test]
fn a_reader_can_delay_rotation_without_losing_the_session_stamp() {
    use std::os::windows::fs::OpenOptionsExt;
    const FILE_SHARE_READ_WRITE: u32 = 0x1 | 0x2;

    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("diagnostics.log");
    let archives = [
        dir.path().join("diagnostics.log.1"),
        dir.path().join("diagnostics.log.2"),
    ];
    let line = format!("DIAG sample={}", "x".repeat(110));
    {
        let mut writer = RotatingWriter::with_limits(path.clone(), 230, 2).unwrap();
        writer.start_session("git_sha=old").unwrap();
        writer.write_line(&line).unwrap();
        writer.write_line(&line).unwrap();
        writer.write_line(&line).unwrap();
    }
    let retained = archives
        .each_ref()
        .map(|archive| std::fs::read_to_string(archive).unwrap());
    let reader = std::fs::OpenOptions::new()
        .read(true)
        .share_mode(FILE_SHARE_READ_WRITE)
        .open(&path)
        .unwrap();
    let mut writer = RotatingWriter::with_limits(path.clone(), 230, 2).unwrap();
    writer.start_session("git_sha=new").unwrap();
    writer.write_line(&line).unwrap();
    assert_eq!(
        archives
            .each_ref()
            .map(|archive| std::fs::read_to_string(archive).unwrap()),
        retained
    );
    assert!(std::fs::read_to_string(&path)
        .unwrap()
        .contains("DIAG session_start git_sha=new"));
    drop(reader);
    writer.write_line(&line).unwrap();
    assert!(std::fs::read_to_string(&path)
        .unwrap()
        .lines()
        .next()
        .unwrap()
        .contains("DIAG build_stamp git_sha=new"));
    assert_eq!(std::fs::read_to_string(&archives[1]).unwrap(), retained[0]);
}

#[test]
fn opening_a_log_recovers_the_active_generation_after_interrupted_rotation() {
    use std::io::Write;

    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("diagnostics.log");
    let staged = dir.path().join("diagnostics.log.0");
    std::fs::write(&staged, b"retained\n").unwrap();

    let mut writer = RotatingWriter::with_limits(path.clone(), 1024, 2).unwrap();
    writeln!(writer, "resumed").unwrap();
    assert_eq!(
        std::fs::read_to_string(path).unwrap(),
        "retained\nresumed\n"
    );
    assert!(!staged.exists());
}

/// On Windows the vitals FFI must return a plausibly-live process: the working
/// set and thread count of a running test process are always > 0. This guards
/// the struct layout / `cb` sizing — a wrong layout typically returns zeros or
/// is Windows-gated.
#[cfg(target_os = "windows")]
#[test]
fn windows_vitals_report_a_live_process() {
    let v = ResourceSampler::default().sample(0.0).vitals;
    assert!(
        v.working_set_bytes > 0,
        "a live process has a non-zero working set"
    );
    assert!(
        v.thread_count > 0,
        "a live process owns at least one thread"
    );
    // Handle count is virtually always non-zero for a running process, but we
    // don't hard-assert it in case a stripped CI sandbox denies the query.
}

#[cfg(windows)]
#[test]
fn windows_sampler_ranks_a_named_busy_thread_first() {
    let mut command = crate::process_util::command_no_window(std::env::current_exe().unwrap());
    command.args([
        "--exact",
        "diagnostics::tests::named_busy_thread_probe",
        "--ignored",
        "--nocapture",
    ]);
    let output = crate::process_util::run_command_with_timeout(
        command,
        "diagnostics CPU test",
        Duration::from_secs(20),
    )
    .unwrap();
    let stdout = String::from_utf8_lossy(&output.stdout);
    assert!(
        output.status.success() && stdout.contains("1 passed"),
        "{stdout}\n{}",
        String::from_utf8_lossy(&output.stderr)
    );
}

#[cfg(windows)]
#[test]
#[ignore = "run in isolation by windows_sampler_ranks_a_named_busy_thread_first"]
fn named_busy_thread_probe() {
    use std::sync::{atomic::AtomicBool, Arc};

    let (ready_tx, ready_rx) = std::sync::mpsc::channel();
    let (start_tx, start_rx) = std::sync::mpsc::channel();
    let finished = Arc::new(AtomicBool::new(false));
    let worker_finished = Arc::clone(&finished);
    let worker = std::thread::Builder::new()
        .name("diag-cpu-probe".into())
        .spawn(move || {
            ready_tx.send(()).unwrap();
            start_rx.recv().unwrap();
            let end = std::time::Instant::now() + Duration::from_secs(8);
            while !worker_finished.load(Ordering::Relaxed) && std::time::Instant::now() < end {
                std::hint::spin_loop();
            }
        })
        .unwrap();
    ready_rx.recv().unwrap();
    let mut sampler = ResourceSampler::default();
    sampler.sample(0.0);
    let start = std::time::Instant::now();
    start_tx.send(()).unwrap();
    std::thread::sleep(Duration::from_secs(2));
    let sample = sampler.sample(start.elapsed().as_secs_f64());
    finished.store(true, Ordering::Relaxed);
    worker.join().unwrap();
    let first = sample.threads.first().expect("live thread CPU");
    assert_eq!(first.name, "diag-cpu-probe", "{:#?}", sample.threads);
    assert!(first.percent.unwrap() > 0.0);
    assert!(first.lifetime_secs > 0.0);
    println!(
        "{}",
        format_line(&Sample {
            resources: sample,
            ..sample_fixture()
        })
    );
}

/// Retracting with no watchdog started is a safe no-op (issue #1501): the
/// exit-confirmation cancel path must never fail a user action, even when
/// the supervisor handshake never ran (dev profile, `cfg(test)` without
/// `start()`, watchdog disabled).
#[test]
fn clear_expected_exit_without_start_is_noop() {
    clear_expected_exit();
}

/// The kill switch is the one rule that decides whether the diagnostics run
/// at all, and it is also the rule that closes the renderer health line
/// (issue #2833). `BUILDMESH_DIAG=0` turns them off; anything else leaves
/// them on.
#[test]
fn the_kill_switch_turns_the_diagnostics_off() {
    assert!(diagnostics_enabled_for(None));
    assert!(diagnostics_enabled_for(Some("1")));
    assert!(diagnostics_enabled_for(Some("")));
    assert!(!diagnostics_enabled_for(Some("0")));
}

#[cfg(windows)]
#[test]
fn thread_name_cache_hits_only_for_the_same_creation_time() {
    let cache = std::collections::HashMap::from([((7, 42), (100, "worker".to_string()))]);
    let fetches = std::cell::Cell::new(0);
    let name = windows::resolve_thread_name(&cache, 7, 42, 100, || {
        fetches.set(fetches.get() + 1);
        "fetched".to_string()
    });
    assert_eq!(name, "worker");
    assert_eq!(fetches.get(), 0);
    let name = windows::resolve_thread_name(&cache, 7, 42, 101, || {
        fetches.set(fetches.get() + 1);
        "fetched".to_string()
    });
    assert_eq!(name, "fetched");
    assert_eq!(fetches.get(), 1);
}

#[cfg(windows)]
#[test]
fn shared_process_snapshot_is_reused_within_its_ttl() {
    let first = windows::shared_process_entries();
    let second = windows::shared_process_entries();
    assert!(std::sync::Arc::ptr_eq(&first, &second));
    assert!(first.iter().any(|entry| entry.pid == std::process::id()));
}

fn webview_process(kind: &'static str, compositor_percent: Option<f64>) -> WebViewProcess {
    WebViewProcess {
        pid: 7,
        kind,
        percent: None,
        working_set_bytes: None,
        compositor_percent,
        renderer_main_percent: None,
    }
}

#[test]
fn compositor_share_is_the_busiest_renderer_compositor() {
    let webview = vec![
        webview_process("browser", Some(80.0)),
        webview_process("renderer", Some(12.5)),
        webview_process("renderer", Some(41.0)),
        webview_process("renderer", None),
    ];
    assert_eq!(busiest_renderer_compositor_percent(&webview), Some(41.0));
    assert_eq!(
        busiest_renderer_compositor_percent(&[webview_process("renderer", None)]),
        None
    );
    assert_eq!(busiest_renderer_compositor_percent(&[]), None);
}

#[test]
fn compositor_load_reports_its_age_and_window_while_fresh() {
    let at = std::time::Instant::now();
    let window = Duration::from_secs(5);
    let entry = Some(CompositorSample {
        percent: 37.5,
        at,
        window,
    });
    assert_eq!(
        fresh_compositor_load(entry, at + Duration::from_millis(1_250)),
        Some(CompositorLoad {
            percent: 37.5,
            age_ms: 1_250,
            window_ms: 5_000,
        })
    );
    assert!(fresh_compositor_load(entry, at + COMPOSITOR_SAMPLE_MAX_AGE).is_some());
    assert_eq!(
        fresh_compositor_load(
            entry,
            at + COMPOSITOR_SAMPLE_MAX_AGE + Duration::from_millis(1)
        ),
        None
    );
    assert_eq!(fresh_compositor_load(None, at), None);
}

#[test]
fn compositor_load_freshness_scales_with_a_long_sampler_interval() {
    let at = std::time::Instant::now();
    let entry = Some(CompositorSample {
        percent: 30.0,
        at,
        window: Duration::from_secs(20),
    });
    assert!(fresh_compositor_load(entry, at + Duration::from_secs(60)).is_some());
    assert_eq!(
        fresh_compositor_load(entry, at + Duration::from_millis(60_001)),
        None
    );
}

#[test]
fn published_compositor_load_reaches_the_heartbeat_reader() {
    let sample = ResourceSample {
        webview: vec![webview_process("renderer", Some(55.0))],
        ..Default::default()
    };
    publish_renderer_compositor(&sample, std::time::Instant::now(), Duration::from_secs(5));
    let load = renderer_compositor_load().expect("fresh load");
    assert_eq!(load.percent, 55.0);
    assert_eq!(load.window_ms, 5_000);

    publish_renderer_compositor(
        &ResourceSample::default(),
        std::time::Instant::now(),
        Duration::from_secs(5),
    );
    assert_eq!(renderer_compositor_load(), None);
}
