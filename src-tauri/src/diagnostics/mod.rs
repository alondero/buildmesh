//! Always-on resource diagnostics.
//!
//! Why this exists
//! ---------------
//! Background node/mesh refresh (ADR 0020) plus a **per-node recursive file
//! watcher** (`commands::file_watcher`) are suspected of leaking memory,
//! handles, and git subprocesses as the open-node count grows — the app
//! grinds the whole machine down after a handful of agents are running, and
//! nothing previously recorded a resource *timeline*, so a post-lockup
//! investigation had no data to work from.
//!
//! This module closes that gap. A low-frequency sampler thread writes one
//! structured line every few seconds to a dedicated, size-bounded rolling log
//! (`logs/diagnostics.log`) the user can hand back after a bad session. Each
//! line pairs OS process vitals (working set, private bytes, handle count,
//! thread count, live direct-child-process count) with cheap in-process
//! counters bumped at existing emit sites (GIT_CHANGED fan-out, background
//! sync attempts/advances/failures, git-subprocess timeouts) and live gauges
//! (active file watchers, live PTY sessions).
//!
//! Design constraints:
//! * **Can't fill the disk.** The writer self-rotates at a byte cap and keeps
//!   a bounded number of generations, so the diagnostics that exist to
//!   *diagnose* a disk-fill can never *cause* one.
//! * **Survives the lockup.** Every line is flushed to the OS immediately and
//!   `sync_all`'d periodically, so the timeline right up to a hard reboot is
//!   recoverable.

use std::fmt::Write;
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::Duration;

pub mod cdp;
pub(crate) mod flood;
pub(crate) mod heartbeat;
pub(crate) mod ipc;
mod renderer;
mod resources;
pub(crate) mod slow;
mod stamp;
mod watchdog;
#[cfg(windows)]
pub(crate) mod webview2;
#[cfg(windows)]
pub(crate) mod windows;
mod writer;
pub(crate) use renderer::{is_renderer_health_line, write_renderer_line, RendererLineOutcome};
pub(crate) use watchdog::{clear_expected_exit, mark_expected_exit, ExpectedExitReason};
#[cfg(not(target_os = "windows"))]
pub(crate) use watchdog::{relaunch_detached, AUTO_RELAUNCH_COOLDOWN_SECS};
pub use watchdog::{
    run_if_requested as run_crash_watchdog_if_requested, start as start_crash_watchdog,
};
pub(crate) use writer::RotatingWriter;

use resources::ResourceSample;
use stamp::BuildStamp;
#[cfg(windows)]
use windows::ResourceSampler;

#[cfg(test)]
mod tests;

const COMPOSITOR_SAMPLE_MAX_AGE: Duration = Duration::from_secs(15);
static RENDERER_COMPOSITOR: std::sync::Mutex<Option<CompositorSample>> =
    std::sync::Mutex::new(None);

#[derive(Debug, Clone, Copy, PartialEq)]
struct CompositorSample {
    percent: f64,
    at: std::time::Instant,
    window: Duration,
}

#[derive(Debug, Clone, Copy, PartialEq, serde::Serialize, ts_rs::TS)]
#[serde(rename_all = "camelCase")]
#[ts(export, export_to = "CompositorLoad.ts")]
pub struct CompositorLoad {
    pub percent: f64,
    pub age_ms: u32,
    pub window_ms: u32,
}

fn busiest_renderer_compositor_percent(webview: &[resources::WebViewProcess]) -> Option<f64> {
    webview
        .iter()
        .filter(|process| process.kind == "renderer")
        .filter_map(|process| process.compositor_percent)
        .max_by(f64::total_cmp)
}

fn millis(duration: Duration) -> u32 {
    u32::try_from(duration.as_millis()).unwrap_or(u32::MAX)
}

fn fresh_compositor_load(
    entry: Option<CompositorSample>,
    now: std::time::Instant,
) -> Option<CompositorLoad> {
    let sample = entry?;
    let age = now.saturating_duration_since(sample.at);
    (age <= COMPOSITOR_SAMPLE_MAX_AGE.max(sample.window * 3)).then(|| CompositorLoad {
        percent: sample.percent,
        age_ms: millis(age),
        window_ms: millis(sample.window),
    })
}

fn publish_renderer_compositor(sample: &ResourceSample, at: std::time::Instant, window: Duration) {
    if let Ok(mut slot) = RENDERER_COMPOSITOR.lock() {
        *slot =
            busiest_renderer_compositor_percent(&sample.webview).map(|percent| CompositorSample {
                percent,
                at,
                window,
            });
    }
}

pub(crate) fn renderer_compositor_load() -> Option<CompositorLoad> {
    let entry = *RENDERER_COMPOSITOR.lock().ok()?;
    fresh_compositor_load(entry, std::time::Instant::now())
}

// ---- Main tracing-log writer -------------------------------------------

/// Byte cap / retention for the main `buildmesh.log`. Larger than the
/// diagnostics log because `debug`-level tracing is far chattier; 64 MiB × 4
/// generations bounds total on-disk size to 256 MiB.
const MAIN_LOG_MAX_BYTES: u64 = 64 * 1024 * 1024;
const MAIN_LOG_KEEP: usize = 3;
static MAIN_LOG_BYTES: AtomicU64 = AtomicU64::new(0);

/// Open the size-bounded, **fixed-name** `buildmesh.log` writer for the tracing
/// subscriber. Keeping the filename stable matters: the `/use`, `/verify`,
/// `/verify-ui` skills and `scripts/*log*.ps1` tail that exact path. Bounding
/// by bytes (not time) closes the unbounded-log disk-fill risk that a
/// `debug`-level build storm would otherwise reopen within a single hour.
pub(crate) fn main_log_writer(log_dir: &std::path::Path) -> std::io::Result<RotatingWriter> {
    RotatingWriter::with_limits(
        log_dir.join("buildmesh.log"),
        MAIN_LOG_MAX_BYTES,
        MAIN_LOG_KEEP,
    )
    .map(|writer| writer.with_byte_counter(&MAIN_LOG_BYTES))
}

// ---- Per-subsystem counters --------------------------------------------
//
// Monotonic unless noted. Bumped at existing emit sites; read (and delta'd
// for rates) by the sampler. `Relaxed` is correct: we only need eventual
// visibility of an approximate count, never ordering against other memory.

/// GIT_CHANGED events emitted to the frontend by the file watcher. Every emit
/// fans out to diff/status/health/open-PR refetches app-wide, so a runaway
/// here is the "build-storm amplification" signature — a recursive watcher
/// over `target/` / `node_modules/` firing on every write of a build.
pub static GIT_CHANGED_EMITS: AtomicU64 = AtomicU64::new(0);

/// Background mesh-sync fetch attempts (`pool_worker`, ADR 0020).
pub static BG_SYNC_ATTEMPTS: AtomicU64 = AtomicU64::new(0);
/// Background syncs that advanced the base ref (triggering a warm-pool reset).
pub static BG_SYNC_ADVANCED: AtomicU64 = AtomicU64::new(0);
/// Background syncs that failed **permanently** (issue #2832) — the remote
/// lacks the branch the Mesh asked for, the remote is gone, or the
/// credentials are refused. These are NOT self-healing on the retry schedule:
/// the pool worker pauses the Mesh's sync for at least an hour, so a climbing
/// count here is the signature of a Mesh whose `base_ref` names a branch the
/// remote does not have.
pub static BG_SYNC_PERMANENT_FAILURES: AtomicU64 = AtomicU64::new(0);
/// Background syncs that failed **transiently** (offline / timeout / network).
/// Self-healing — the next attempt on the normal schedule may well succeed —
/// but a climbing count while the machine grinds points at the network path.
pub static BG_SYNC_TRANSIENT_FAILURES: AtomicU64 = AtomicU64::new(0);
pub static BG_SYNC_TIMEOUT_FAILURES: AtomicU64 = AtomicU64::new(0);
pub static BG_SYNC_NETWORK_FAILURES: AtomicU64 = AtomicU64::new(0);
/// Wall-clock of the most recent background sync fetch, in milliseconds
/// (gauge, not monotonic — overwritten each sync).
pub static BG_SYNC_LAST_MS: AtomicU64 = AtomicU64::new(0);

pub static GIT_SUBPROCESS_TIMEOUTS: AtomicU64 = AtomicU64::new(0);

/// Record one GIT_CHANGED emit (file-watcher fan-out driver).
#[inline]
pub fn record_git_changed_emit() {
    GIT_CHANGED_EMITS.fetch_add(1, Ordering::Relaxed);
}

/// Common to every background-sync outcome: it was an attempt, and it took
/// `elapsed`. Split out so `record_bg_sync` / `record_bg_sync_permanent_failure`
/// / `record_bg_sync_transient_failure` differ only in the outcome counter
/// they bump.
#[inline]
fn stamp_bg_sync_attempt(elapsed: Duration) {
    BG_SYNC_ATTEMPTS.fetch_add(1, Ordering::Relaxed);
    BG_SYNC_LAST_MS.store(elapsed.as_millis() as u64, Ordering::Relaxed);
}

/// Record a background-sync outcome. `advanced` ⇒ the fetch moved the base ref.
#[inline]
pub fn record_bg_sync(advanced: bool, elapsed: Duration) {
    stamp_bg_sync_attempt(elapsed);
    if advanced {
        BG_SYNC_ADVANCED.fetch_add(1, Ordering::Relaxed);
    }
}

/// Record a background-sync failure classified as permanent (issue #2832):
/// the remote lacks the branch, the remote is gone, or the credentials are
/// refused. Counted separately from the transient failures so the DIAG line
/// separates "the network is flaky" from "this Mesh is configured wrong".
#[inline]
pub fn record_bg_sync_permanent_failure(elapsed: Duration) {
    stamp_bg_sync_attempt(elapsed);
    BG_SYNC_PERMANENT_FAILURES.fetch_add(1, Ordering::Relaxed);
}

/// Record a background-sync failure that the next attempt may fix (offline,
/// timeout, network). Kept on the normal retry schedule.
#[inline]
pub fn record_bg_sync_transient_failure(elapsed: Duration) {
    stamp_bg_sync_attempt(elapsed);
    BG_SYNC_TRANSIENT_FAILURES.fetch_add(1, Ordering::Relaxed);
}

#[inline]
pub fn record_bg_sync_timeout_failure(elapsed: Duration) {
    stamp_bg_sync_attempt(elapsed);
    BG_SYNC_TIMEOUT_FAILURES.fetch_add(1, Ordering::Relaxed);
}

#[inline]
pub fn record_bg_sync_network_failure(elapsed: Duration) {
    stamp_bg_sync_attempt(elapsed);
    BG_SYNC_NETWORK_FAILURES.fetch_add(1, Ordering::Relaxed);
}

pub(crate) fn record_git_subprocess_timeout(operation: &'static str, timeout: Duration) {
    GIT_SUBPROCESS_TIMEOUTS.fetch_add(1, Ordering::Relaxed);
    tracing::warn!(
        operation,
        timeout_ms = timeout.as_millis(),
        "Git subprocess deadline exceeded"
    );
}

// ---- OS process vitals --------------------------------------------------

/// A point-in-time snapshot of this process's OS-level resource use. All
/// fields are 0 on non-Windows (the vitals FFI is Windows-only; the sampler
/// still runs and records counters/gauges).
#[derive(Debug, Default, Clone, Copy, PartialEq, Eq)]
pub struct ProcessVitals {
    /// Physical memory currently mapped (WorkingSetSize).
    pub working_set_bytes: u64,
    /// Committed private memory (PROCESS_MEMORY_COUNTERS_EX.PrivateUsage) —
    /// the number that climbs on a true leak even when the working set is
    /// trimmed by the OS.
    pub private_bytes: u64,
    /// Open kernel handles. Climbs on a watcher/child-process handle leak.
    pub handle_count: u32,
    /// OS threads owned by this process. Climbs on a thread leak (nodes closed
    /// but coalescer / exit-poller / reader threads never joined).
    pub thread_count: u32,
    /// Live processes in our whole descendant *tree* at sample time — not just
    /// direct children. Agents run as grandchildren (`buildmesh → powershell →
    /// claude.exe`, or under `wsl.exe`) and git spawns helpers, so a
    /// direct-child-only count would undercount exactly the tree a leak grows.
    /// Approximate: Windows recycles PIDs, so a reused parent PID can
    /// transiently mis-attribute a process — fine for a leak *signature*, not
    /// an exact census.
    pub child_process_count: u32,
}

#[cfg(not(windows))]
#[derive(Default)]
struct ResourceSampler {}

#[cfg(not(windows))]
impl ResourceSampler {
    fn sample(&mut self, _: f64) -> ResourceSample {
        ResourceSample::default()
    }
}

// ---- The formatted sample line (pure, unit-testable) --------------------

/// Everything one diagnostics line reports, gathered so `format_line` is a
/// pure function of its inputs (no FFI / clock / statics) and can be tested.
#[derive(Debug)]
struct Sample {
    pub uptime_secs: u64,
    pub resources: ResourceSample,
    pub watchers: usize,
    pub pty_sessions: usize,
    /// PTY input queue depth and buffered bytes across every live agent
    /// (issue #1530). Together with the writer bounds (64 messages,
    /// `PTY_INPUT_QUEUE_BYTE_CAPACITY` bytes) these are what make a refused
    /// prompt diagnosable after the fact: a `pty_qbytes` that climbs and then
    /// returns to zero is a transient stall, one that stays high is a wedged
    /// writer, and a non-zero baseline with no refusals logged is a counter bug.
    pub pty_queue_messages: usize,
    pub pty_queue_bytes: u64,
    pub git_changed_total: u64,
    pub git_changed_delta: u64,
    pub circuit_passes_delta: u64,
    pub circuit_admitted_wakes_delta: u64,
    pub circuit_self_work_delta: u64,
    /// **Measured** wall-clock seconds since the previous sample, used to turn
    /// the delta into a rate. Deliberately not the nominal interval: under the
    /// very pathology being diagnosed (machine grinding, scheduler starved) the
    /// sampler thread wakes late, so dividing by the nominal interval would
    /// *overstate* the rate exactly when it matters most.
    pub elapsed_secs: f64,
    pub log_bytes_delta: u64,
    pub bg_sync_attempts: u64,
    pub bg_sync_advanced: u64,
    /// Background-sync failures classified as permanent (issue #2832): the remote
    /// lacks the branch the Mesh asked for, the remote is gone, or the
    /// credentials are refused.
    pub bg_sync_permanent_failures: u64,
    /// Background-sync failures the next attempt may fix (offline / timeout).
    pub bg_sync_transient_failures: u64,
    pub bg_sync_timeout_failures: u64,
    pub bg_sync_network_failures: u64,
    pub bg_sync_last_ms: u64,
    pub git_timeouts: u64,
    pub webview2_failures: u64,
    /// The SQLite reader pool's saturation (issue #1533).
    ///
    /// This is the gauge that turns "the app died of a reader-pool timeout"
    /// into a diagnosable event: `in_use` sitting at the pool size means
    /// every reader was held, `timeouts` counts the checkouts that gave up,
    /// and `longest_lease_ms` names how long the slowest holder kept its
    /// connection — which is where a read held across slow work shows up.
    ///
    /// `None` before the database is initialised, so a pre-`db::init` sample
    /// reports "no pool" instead of a pool that looks perfectly idle.
    pub db_pool: Option<crate::db::ReaderPoolStats>,
}

/// Format one diagnostics line. Stable, greppable `DIAG` prefix and
/// `key=value` fields so a handed-back log can be scanned with plain `grep`.
/// The `{ts}` timestamp is prepended by the writer, not here.
fn format_line(s: &Sample) -> String {
    let rate = |delta| {
        if s.elapsed_secs > 0.0 {
            delta as f64 / s.elapsed_secs
        } else {
            0.0
        }
    };
    let log_bytes_per_min = if s.elapsed_secs > 0.0 {
        s.log_bytes_delta as f64 * 60.0 / s.elapsed_secs
    } else {
        0.0
    };
    // The pool block is one field so a grep for `db_pool=` finds the whole
    // saturation picture, and so an uninitialised pool reads as `off` rather
    // than as a healthy pool of zeroes.
    let db_pool = match s.db_pool {
        Some(pool) => format!(
            "use:{}/avail:{}/checkouts:{}/timeouts:{}/wait_ms:{}/lease_ms:{}/lease_p99_ms:{}",
            pool.in_use,
            pool.available,
            pool.checkouts,
            pool.timeouts,
            pool.longest_wait_ms,
            pool.longest_lease_ms,
            pool.lease_p99_ms
        ),
        None => "off".to_string(),
    };
    let vitals = &s.resources.vitals;
    let mut line = format!(
        "DIAG uptime_s={} rss_mb={} priv_mb={} handles={} threads={} child_procs={} \
         watchers={} pty={} pty_qmsg={} pty_qbytes={} git_changed={}(+{}/{:.1}ps) \
         bg_sync=att:{}/adv:{}/fail_perm:{}/fail_trans:{}/fail_timeout:{}/fail_net:{}/last_ms:{} git_timeouts={} db_pool={} \
         webview2_failures={} log_bytes_per_min={:.0}",
        s.uptime_secs,
        vitals.working_set_bytes / (1024 * 1024),
        vitals.private_bytes / (1024 * 1024),
        vitals.handle_count,
        vitals.thread_count,
        vitals.child_process_count,
        s.watchers,
        s.pty_sessions,
        s.pty_queue_messages,
        s.pty_queue_bytes,
        s.git_changed_total,
        s.git_changed_delta,
        rate(s.git_changed_delta),
        s.bg_sync_attempts,
        s.bg_sync_advanced,
        s.bg_sync_permanent_failures,
        s.bg_sync_transient_failures
            + s.bg_sync_timeout_failures
            + s.bg_sync_network_failures,
        s.bg_sync_timeout_failures,
        s.bg_sync_network_failures,
        s.bg_sync_last_ms,
        s.git_timeouts,
        db_pool,
        s.webview2_failures,
        log_bytes_per_min,
    );
    s.resources.append_fields(&mut line);
    let _ = write!(
        line,
        " circuit_worker=passes_ps:{:.1}/admitted_wakes_ps:{:.1}/self_work_ps:{:.1}",
        rate(s.circuit_passes_delta),
        rate(s.circuit_admitted_wakes_delta),
        rate(s.circuit_self_work_delta),
    );
    line
}

// ---- The sampler thread -------------------------------------------------

/// Default seconds between samples. Overridable via `BUILDMESH_DIAG_INTERVAL_MS`
/// so a user chasing a fast grind can crank the resolution for one session.
const DEFAULT_INTERVAL: Duration = Duration::from_secs(5);

/// Env kill-switch. Diagnostics are on by default (the user opted into
/// always-on); set `BUILDMESH_DIAG=0` to disable the sampler entirely.
///
/// It also closes the renderer diagnostics sink (issue #2833): the renderer
/// health line is a diagnostic, and a user who turned diagnostics off should
/// not get one line every ten seconds in the main log either.
pub(crate) fn diagnostics_enabled() -> bool {
    diagnostics_enabled_for(std::env::var("BUILDMESH_DIAG").ok().as_deref())
}

/// The kill switch as a rule over the environment value.
///
/// The value is passed in rather than read here so the rule can be tested
/// without touching the process environment: the environment is global state
/// that parallel tests share, so a test that set it would change the
/// behaviour of every other test running at the same time.
fn diagnostics_enabled_for(value: Option<&str>) -> bool {
    !matches!(value, Some("0"))
}

fn sample_interval() -> Duration {
    std::env::var("BUILDMESH_DIAG_INTERVAL_MS")
        .ok()
        .and_then(|s| s.parse::<u64>().ok())
        .filter(|ms| *ms >= 250) // floor: never busier than 4 Hz
        .map(Duration::from_millis)
        .unwrap_or(DEFAULT_INTERVAL)
}

/// Start the diagnostics sampler on a dedicated OS thread. Best-effort: a
/// failure to open the log is logged and the sampler simply doesn't run — it
/// must never take down the app it exists to observe. `log_dir` is the same
/// `logs/` directory the tracing appender uses.
pub(crate) fn start_sampler(log_dir: std::path::PathBuf, window: Option<tauri::WebviewWindow>) {
    // Issue #2833 — open the renderer diagnostics sink first, and before the
    // kill-switch check. The sink shares this `logs/` directory, and it must
    // exist even when the native sampler is switched off: the renderer line
    // is then *dropped* rather than redirected, and the decision is made by
    // the sink itself.
    renderer::install_log_dir(log_dir.clone());
    if !diagnostics_enabled() {
        tracing::info!("diagnostics sampler disabled via BUILDMESH_DIAG=0");
        return;
    }
    let interval = sample_interval();
    let display_scale = window
        .as_ref()
        .and_then(|window| window.scale_factor().ok());
    let (runtime_tx, runtime_rx) = std::sync::mpsc::channel();
    #[cfg(windows)]
    if let Some(window) = window {
        let _ = window.with_webview(move |webview| {
            let _ = runtime_tx.send(stamp::webview2_version(webview));
        });
    } else {
        drop(runtime_tx);
    }
    #[cfg(not(windows))]
    drop(runtime_tx);

    let started = std::thread::Builder::new()
        .name("diagnostics-sampler".to_string())
        .spawn(move || {
            let webview2: Option<String> = runtime_rx
                .recv_timeout(Duration::from_secs(5))
                .ok()
                .flatten();
            let stamp = BuildStamp {
                commit: env!("BUILDMESH_GIT_COMMIT"),
                describe: env!("GIT_SHA"),
                version: env!("CARGO_PKG_VERSION"),
                build_time_unix_s: env!("BUILDMESH_BUILD_TIME_UNIX_S"),
                webview2: webview2.as_deref(),
                display_scale,
                interval,
                pid: std::process::id(),
            };
            run_sampler(log_dir, interval, &stamp.fields());
        });
    if let Err(e) = started {
        tracing::warn!("failed to spawn diagnostics sampler: {e}");
    } else {
        tracing::info!(
            "diagnostics sampler started (interval {}ms) → logs/diagnostics.log",
            interval.as_millis()
        );
    }
}

fn run_sampler(log_dir: std::path::PathBuf, interval: Duration, build_fields: &str) {
    let path = log_dir.join("diagnostics.log");
    let mut writer = match RotatingWriter::open_session(path, build_fields) {
        Ok(w) => w,
        Err(e) => {
            tracing::warn!("diagnostics sampler: cannot open log ({e}); not sampling");
            return;
        }
    };
    let start = std::time::Instant::now();
    let mut prev_git_changed: u64 = GIT_CHANGED_EMITS.load(Ordering::Relaxed);
    let mut prev_log_bytes = MAIN_LOG_BYTES.load(Ordering::Relaxed);
    let mut prev_circuit = crate::services::circuit_worker::diagnostic_counts();
    let mut resources = ResourceSampler::default();
    resources.sample(0.0);
    let mut prev_sample_at = start;
    let mut prev_ipc_at = start;
    let ipc_interval = Duration::from_secs(60);

    loop {
        let sample_wait = interval.saturating_sub(prev_sample_at.elapsed());
        let ipc_wait = ipc_interval.saturating_sub(prev_ipc_at.elapsed());
        std::thread::sleep(sample_wait.min(ipc_wait));

        // Measured, not nominal: the sampler wakes late when the machine is
        // grinding, so the rate must divide by real elapsed time.
        let now = std::time::Instant::now();
        if now.duration_since(prev_ipc_at) >= ipc_interval {
            prev_ipc_at = now;
            if let Err(e) = writer.write_line(&ipc::take_summary()) {
                tracing::warn!("diagnostics sampler: IPC summary write failed: {e}");
            }
        }
        let elapsed = now.duration_since(prev_sample_at);
        if elapsed < interval {
            continue;
        }
        let elapsed_secs = elapsed.as_secs_f64();
        prev_sample_at = now;

        let git_changed_total = GIT_CHANGED_EMITS.load(Ordering::Relaxed);
        let log_bytes = MAIN_LOG_BYTES.load(Ordering::Relaxed);
        let circuit = crate::services::circuit_worker::diagnostic_counts();
        let resource_sample = resources.sample(elapsed_secs);
        publish_renderer_compositor(&resource_sample, now, elapsed);
        let (pty_queue_messages, pty_queue_bytes) =
            crate::agent::process::PROCESS_REGISTRY.input_queue_totals();
        let sample = Sample {
            uptime_secs: start.elapsed().as_secs(),
            resources: resource_sample,
            // Live gauges, read directly at sample time (no counter plumbing).
            watchers: crate::commands::file_watcher::active_watcher_count(),
            pty_sessions: crate::agent::process::PROCESS_REGISTRY.len(),
            pty_queue_messages,
            pty_queue_bytes,
            git_changed_total,
            git_changed_delta: git_changed_total.saturating_sub(prev_git_changed),
            circuit_passes_delta: circuit.0.saturating_sub(prev_circuit.0),
            circuit_admitted_wakes_delta: circuit.1.saturating_sub(prev_circuit.1),
            circuit_self_work_delta: circuit.2.saturating_sub(prev_circuit.2),
            elapsed_secs,
            log_bytes_delta: log_bytes.saturating_sub(prev_log_bytes),
            bg_sync_attempts: BG_SYNC_ATTEMPTS.load(Ordering::Relaxed),
            bg_sync_advanced: BG_SYNC_ADVANCED.load(Ordering::Relaxed),
            bg_sync_permanent_failures: BG_SYNC_PERMANENT_FAILURES.load(Ordering::Relaxed),
            bg_sync_transient_failures: BG_SYNC_TRANSIENT_FAILURES.load(Ordering::Relaxed),
            bg_sync_timeout_failures: BG_SYNC_TIMEOUT_FAILURES.load(Ordering::Relaxed),
            bg_sync_network_failures: BG_SYNC_NETWORK_FAILURES.load(Ordering::Relaxed),
            bg_sync_last_ms: BG_SYNC_LAST_MS.load(Ordering::Relaxed),
            git_timeouts: GIT_SUBPROCESS_TIMEOUTS.load(Ordering::Relaxed),
            #[cfg(windows)]
            webview2_failures: webview2::failure_count(),
            #[cfg(not(windows))]
            webview2_failures: 0,
            db_pool: crate::db::reader_pool_stats(),
        };
        prev_git_changed = git_changed_total;
        prev_circuit = circuit;
        prev_log_bytes = log_bytes;

        if let Err(e) = writer.write_line(&format_line(&sample)) {
            // Don't spin logging on a failing disk; one warn then keep trying.
            tracing::warn!("diagnostics sampler: write failed: {e}");
        }
    }
}
