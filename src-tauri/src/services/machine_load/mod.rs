//! Machine Load: how much CPU and memory the machine is using, which Mesh and
//! Agent Node accounts for it, and how much headroom is left for more
//! parallel agents.
//!
//! Boundary: one background thread (`machine-load-sampler`) reads the OS
//! through a per-platform `probe_*` module, attributes processes to the live
//! agent and Build/Run roots from the process registries, and keeps a bounded
//! history of derived frames. `model` holds every rule and is pure. The only
//! read is [`snapshot`], behind the `get_machine_load` command.
//!
//! Cost discipline: the sampler wakes every [`IDLE_INTERVAL`] while nobody is
//! looking, and every [`LIVE_INTERVAL`] only while a snapshot was read within
//! [`LIVE_LEASE`]. It reads per-process metrics for Buildmesh's own trees
//! only where the platform charges per process (Windows), and reports its
//! own cost in every snapshot. `BUILDMESH_MACHINE_LOAD=0` turns it off.

mod model;
#[cfg(target_os = "linux")]
#[path = "probe_linux.rs"]
mod probe;
#[cfg(target_os = "macos")]
#[path = "probe_macos.rs"]
mod probe;
#[cfg(windows)]
#[path = "probe_windows.rs"]
mod probe;

use std::sync::{Condvar, Mutex, Once};
use std::time::{Duration, Instant};

use crate::models::{LoadHeadroom, MachineLoad, SamplerCost};

/// Seconds between samples while nobody is looking.
pub(crate) const IDLE_INTERVAL: Duration = Duration::from_secs(10);
/// Seconds between samples while the view is open.
pub(crate) const LIVE_INTERVAL: Duration = Duration::from_secs(2);
/// How long one snapshot read keeps the sampler at the live interval.
pub(crate) const LIVE_LEASE: Duration = Duration::from_secs(6);
/// How much history is kept, and the most frames that can hold.
const RETENTION: Duration = Duration::from_secs(60 * 60);
const MAX_FRAMES: usize = 2_400;
/// The window a snapshot may summarise.
pub(crate) const MIN_WINDOW_SECS: u32 = 60;
pub(crate) const MAX_WINDOW_SECS: u32 = 60 * 60;

const SUPPORTED: bool = cfg!(any(target_os = "linux", target_os = "macos", windows));

struct State {
    history: model::History,
    started: Instant,
    /// Exponential mean of one sample's wall-clock cost.
    sample_ms: f64,
    live_until: Option<Instant>,
    running: bool,
}

static STATE: once_cell::sync::Lazy<(Mutex<State>, Condvar)> = once_cell::sync::Lazy::new(|| {
    (
        Mutex::new(State {
            history: model::History::new(RETENTION.as_millis() as u64, MAX_FRAMES),
            started: Instant::now(),
            sample_ms: 0.0,
            live_until: None,
            running: false,
        }),
        Condvar::new(),
    )
});

fn lock() -> std::sync::MutexGuard<'static, State> {
    STATE.0.lock().unwrap_or_else(|error| error.into_inner())
}

fn interval(state: &State, now: Instant) -> Duration {
    if state.live_until.is_some_and(|until| until > now) {
        LIVE_INTERVAL
    } else {
        IDLE_INTERVAL
    }
}

/// Start the sampler thread once. A failure to start is logged; the view
/// then reports an empty window rather than failing.
pub(crate) fn start() {
    static STARTED: Once = Once::new();
    if !SUPPORTED || matches!(std::env::var("BUILDMESH_MACHINE_LOAD").as_deref(), Ok("0")) {
        return;
    }
    STARTED.call_once(|| {
        let spawned = std::thread::Builder::new()
            .name("machine-load-sampler".to_string())
            .spawn(run);
        match spawned {
            Ok(_) => lock().running = true,
            Err(error) => tracing::warn!("machine load sampler did not start: {error}"),
        }
    });
}

#[cfg(any(target_os = "linux", target_os = "macos", windows))]
fn run() {
    let probe = probe::Probe::new();
    let mut collector = model::Collector::default();
    let mut node_meshes = std::collections::HashMap::new();
    let started = lock().started;
    loop {
        let began = Instant::now();
        // A panicking sample is logged and skipped; the thread keeps going.
        crate::process_util::run_worker_pass("machine-load-sampler", || {
            let reading = read(&probe, &mut node_meshes, started);
            let frame = collector.derive(&reading);
            let cost_ms = began.elapsed().as_secs_f64() * 1000.0;
            let mut state = lock();
            if let Some(frame) = frame {
                state.history.push(frame, &reading.system);
            }
            state.sample_ms = if state.sample_ms == 0.0 {
                cost_ms
            } else {
                state.sample_ms * 0.8 + cost_ms * 0.2
            };
        });
        // A read that starts a live lease notifies the condvar, and the
        // loop re-plans the wait against the shorter interval.
        let mut state = lock();
        loop {
            let now = Instant::now();
            let due = began + interval(&state, now);
            if now >= due {
                break;
            }
            let (next, _) = STATE
                .1
                .wait_timeout(state, due - now)
                .unwrap_or_else(|error| error.into_inner());
            state = next;
        }
    }
}

#[cfg(not(any(target_os = "linux", target_os = "macos", windows)))]
fn run() {}

/// One reading: machine totals, the process table, and the live roots.
#[cfg(any(target_os = "linux", target_os = "macos", windows))]
fn read(
    probe: &probe::Probe,
    node_meshes: &mut std::collections::HashMap<i64, Option<i64>>,
    started: Instant,
) -> model::Reading {
    let self_pid = std::process::id();
    let mut roots: Vec<model::LoadRoot> = crate::agent::process::PROCESS_REGISTRY
        .load_roots()
        .into_iter()
        .map(|root| {
            node_meshes.insert(root.node_id, Some(root.mesh_id));
            model::LoadRoot {
                node_id: root.node_id,
                mesh_id: Some(root.mesh_id),
                pid: root.pid,
                cpu_ns_override: job_cpu_ns(root.job_cpu_time_100ns),
            }
        })
        .collect();
    for (node_id, pid) in crate::commands::build_run::build_run_load_roots() {
        // A Build/Run without a live agent still belongs to its node's Mesh;
        // look it up once and remember the answer.
        let mesh_id = *node_meshes.entry(node_id).or_insert_with(|| {
            crate::db::get_agent_node_by_id(node_id)
                .ok()
                .map(|node| node.mesh_id)
        });
        roots.push(model::LoadRoot {
            node_id,
            mesh_id,
            pid,
            cpu_ns_override: None,
        });
    }
    #[allow(unused_mut)]
    let mut rows = probe.processes(self_pid);
    #[cfg(windows)]
    {
        let owners = model::attribute(&rows, self_pid, &roots);
        probe.fill_metrics(&mut rows, |pid| owners.contains_key(&pid));
    }
    model::Reading {
        at_ms: started.elapsed().as_millis() as u64,
        system: probe.system().unwrap_or_default(),
        rows,
        self_pid,
        roots,
    }
}

#[cfg(windows)]
fn job_cpu_ns(units: Option<u64>) -> Option<u64> {
    units.map(probe::job_cpu_ns)
}

#[cfg(not(windows))]
fn job_cpu_ns(_units: Option<u64>) -> Option<u64> {
    None
}

/// Clamp a requested window to what the history can answer.
pub(crate) fn clamp_window(window_secs: u32) -> u32 {
    window_secs.clamp(MIN_WINDOW_SECS, MAX_WINDOW_SECS)
}

/// Summarise the last `window_secs` and keep the sampler at its live
/// interval for [`LIVE_LEASE`]: reading the view is what makes it fast.
pub(crate) fn snapshot(window_secs: u32) -> MachineLoad {
    let window_secs = clamp_window(window_secs);
    let now = Instant::now();
    let mut state = lock();
    let was_live = state.live_until.is_some_and(|until| until > now);
    state.live_until = Some(now + LIVE_LEASE);
    if !was_live {
        STATE.1.notify_all();
    }
    let cost = SamplerCost {
        sample_ms: state.sample_ms,
        interval_secs: interval(&state, now).as_secs_f64(),
        idle_interval_secs: IDLE_INTERVAL.as_secs_f64(),
    };
    if !state.running {
        return unsupported(window_secs, cost);
    }
    let now_ms = state.started.elapsed().as_millis() as u64;
    model::summarize(
        &state.history,
        u64::from(window_secs) * 1000,
        now_ms,
        cost,
    )
}

fn unsupported(window_secs: u32, sampler: SamplerCost) -> MachineLoad {
    MachineLoad {
        supported: false,
        logical_cores: 0,
        memory_total_bytes: 0.0,
        window_secs,
        covered_secs: 0.0,
        machine: Default::default(),
        buildmesh: Default::default(),
        app: Default::default(),
        wsl_vm: None,
        other: Default::default(),
        meshes: Vec::new(),
        headroom: LoadHeadroom {
            verdict: "warming_up".to_string(),
            spare_cpu_cores: 0.0,
            spare_memory_bytes: 0.0,
            reserve_fraction: model::RESERVE_FRACTION,
            typical_agent_cpu_cores: None,
            typical_agent_memory_bytes: None,
            additional_agents: None,
            limited_by: None,
        },
        sampler,
    }
}

#[cfg(test)]
#[path = "mod_tests.rs"]
mod tests;
