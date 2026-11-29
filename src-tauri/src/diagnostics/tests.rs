//! Tests for the diagnostics sample line and (on Windows) the vitals FFI.

use super::*;

fn sample_fixture() -> Sample {
    Sample {
        uptime_secs: 600,
        vitals: ProcessVitals {
            working_set_bytes: 812 * 1024 * 1024,
            private_bytes: 1340 * 1024 * 1024,
            handle_count: 4123,
            thread_count: 210,
            child_process_count: 6,
        },
        watchers: 6,
        pty_sessions: 6,
        pty_queue_messages: 0,
        pty_queue_bytes: 0,
        git_changed_total: 142,
        git_changed_delta: 20,
        elapsed_secs: 5.0,
        log_bytes_delta: 1_000,
        bg_sync_attempts: 12,
        bg_sync_advanced: 2,
        bg_sync_permanent_failures: 1,
        bg_sync_transient_failures: 3,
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
    assert!(line.contains("child_procs=6"));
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
    assert!(line.contains("bg_sync=att:12/adv:2/fail_perm:1/fail_trans:3/last_ms:430"));
    assert!(line.contains("git_timeouts=0"));
    assert!(line.contains("log_bytes_per_min=12000"));
    // Issue #1533: the reader pool's saturation is on the line, so a pool
    // exhaustion that used to kill the app is diagnosable after the fact.
    assert!(
        line.contains("db_pool=use:3/avail:5/checkouts:412/timeouts:1/wait_ms:980/lease_ms:1250"),
        "pool saturation on the DIAG line: {line}"
    );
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
}

/// On Windows the vitals FFI must return a plausibly-live process: the working
/// set and thread count of a running test process are always > 0. This guards
/// the struct layout / `cb` sizing — a wrong layout typically returns zeros or
/// garbage. On non-Windows `sample_vitals` is the zero stub, so the assertion
/// is Windows-gated.
#[cfg(target_os = "windows")]
#[test]
fn windows_vitals_report_a_live_process() {
    let v = sample_vitals();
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
