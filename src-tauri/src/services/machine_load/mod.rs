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

#[cfg(any(target_os = "linux", target_os = "macos", windows))]
use std::collections::HashMap;
use std::sync::{Condvar, Mutex, Once};
use std::time::{Duration, Instant};

use crate::models::{LoadHeadroom, MachineLoad, SamplerCost};

pub(crate) const IDLE_INTERVAL: Duration = Duration::from_secs(10);
pub(crate) const LIVE_INTERVAL: Duration = Duration::from_secs(2);
pub(crate) const LIVE_LEASE: Duration = Duration::from_secs(6);
const RETENTION: Duration = Duration::from_secs(60 * 60);
const MAX_FRAMES: usize = 2_400;
pub(crate) const MIN_WINDOW_SECS: u32 = 60;
pub(crate) const MAX_WINDOW_SECS: u32 = 60 * 60;

const SUPPORTED: bool = cfg!(any(target_os = "linux", target_os = "macos", windows));

struct State {
    history: model::History,
    started: Instant,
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
    let mut known = KnownRoots::default();
    let started = lock().started;
    loop {
        let began = Instant::now();
        crate::process_util::run_worker_pass("machine-load-sampler", || {
            let reading = read(&probe, &mut known, started);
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

#[cfg(any(target_os = "linux", target_os = "macos", windows))]
#[derive(Default)]
struct KnownRoots {
    meshes: HashMap<i64, Option<i64>>,
    agent_pids: HashMap<i64, u32>,
    build_run_pids: HashMap<i64, u32>,
}

#[cfg(any(target_os = "linux", target_os = "macos", windows))]
impl KnownRoots {
    fn mesh_of(&mut self, node_id: i64) -> Option<i64> {
        if let Some(mesh_id) = self.meshes.get(&node_id) {
            return *mesh_id;
        }
        match crate::db::get_agent_node_by_id(node_id) {
            Ok(node) => {
                self.meshes.insert(node_id, Some(node.mesh_id));
                Some(node.mesh_id)
            }
            Err(rusqlite::Error::QueryReturnedNoRows) => {
                self.meshes.insert(node_id, None);
                None
            }
            Err(error) => {
                tracing::debug!("machine load: mesh of node {node_id} unknown this pass: {error}");
                None
            }
        }
    }
}

#[cfg(any(target_os = "linux", target_os = "macos", windows))]
fn resolve_pid(
    node_id: i64,
    pid: Option<u32>,
    last: &HashMap<i64, u32>,
    next: &mut HashMap<i64, u32>,
) -> Option<u32> {
    let pid = pid.or_else(|| last.get(&node_id).copied())?;
    next.insert(node_id, pid);
    Some(pid)
}

#[cfg(any(target_os = "linux", target_os = "macos", windows))]
fn read(probe: &probe::Probe, known: &mut KnownRoots, started: Instant) -> model::Reading {
    let self_pid = std::process::id();
    let mut roots: Vec<model::LoadRoot> = Vec::new();
    let mut agent_pids = HashMap::new();
    for root in crate::agent::process::PROCESS_REGISTRY.load_roots() {
        known.meshes.insert(root.node_id, Some(root.mesh_id));
        let Some(pid) = resolve_pid(root.node_id, root.pid, &known.agent_pids, &mut agent_pids)
        else {
            continue;
        };
        roots.push(model::LoadRoot {
            node_id: root.node_id,
            mesh_id: Some(root.mesh_id),
            pid,
            cpu_ns_override: job_cpu_ns(root.job_cpu_time_100ns),
        });
    }
    let mut build_run_pids = HashMap::new();
    for (node_id, pid) in crate::commands::build_run::build_run_load_roots() {
        let Some(pid) = resolve_pid(node_id, pid, &known.build_run_pids, &mut build_run_pids)
        else {
            continue;
        };
        roots.push(model::LoadRoot {
            node_id,
            mesh_id: known.mesh_of(node_id),
            pid,
            cpu_ns_override: None,
        });
    }
    known.agent_pids = agent_pids;
    known.build_run_pids = build_run_pids;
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
        reaped_children_counted: cfg!(target_os = "linux"),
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

pub(crate) fn clamp_window(window_secs: u32) -> u32 {
    window_secs.clamp(MIN_WINDOW_SECS, MAX_WINDOW_SECS)
}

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
    model::summarize(&state.history, u64::from(window_secs) * 1000, now_ms, cost)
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
