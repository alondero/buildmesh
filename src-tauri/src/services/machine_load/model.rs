//! The pure core of Machine Load: attribute a process table to Agent Nodes,
//! turn cumulative counters into per-interval rates, keep a bounded history,
//! and summarise a window into the wire snapshot.
//!
//! Nothing here reads the OS or a clock. The platform probes produce a
//! [`Reading`]; the sampler supplies monotonic milliseconds. That split keeps
//! every rule below unit-testable on any platform.

use std::collections::{BTreeMap, HashMap, HashSet, VecDeque};

use crate::models::{
    AgentNodeLoad, LoadHeadroom, LoadStat, LoadUsage, MachineLoad, MeshLoad, SamplerCost,
};

/// Equal time bins each history is divided into.
pub(crate) const HISTORY_BINS: usize = 60;
/// Share of CPU and memory kept back from the headroom estimate, so "room
/// for N more" never means "run the machine at 100%".
pub(crate) const RESERVE_FRACTION: f64 = 0.10;
/// Less covered time than this and the verdict is `warming_up`.
const WARM_UP_SECS: f64 = 60.0;
/// Floors on a typical agent's cost, so an idle agent cannot imply room for
/// hundreds more.
const MIN_AGENT_CORES: f64 = 0.05;
const MIN_AGENT_MEMORY: f64 = 64.0 * 1024.0 * 1024.0;
const MAX_ADDITIONAL_AGENTS: u32 = 99;

/// One process as the platform probe reports it.
#[derive(Debug, Clone, Default)]
pub(crate) struct ProcessRow {
    pub pid: u32,
    pub ppid: u32,
    /// Unix session id. PTY children lead their own session, so a process
    /// that outlived its parent can still be traced to its agent.
    pub session: Option<u32>,
    /// Executable or command name, as the OS reports it.
    pub name: String,
    /// Cumulative CPU time. On Linux this includes reaped children, so time
    /// spent in short-lived build steps is not lost between samples.
    pub cpu_ns: Option<u64>,
    /// Resident memory (working set on Windows).
    pub memory_bytes: Option<u64>,
}

/// The root process of one Agent Node activity: the agent's PTY shell or a
/// Build/Run process.
#[derive(Debug, Clone)]
pub(crate) struct LoadRoot {
    pub node_id: i64,
    pub mesh_id: Option<i64>,
    pub pid: u32,
    /// Cumulative CPU from a containment boundary that also counts exited
    /// processes (the Windows Job Object). Replaces the tree sum when set.
    pub cpu_ns_override: Option<u64>,
}

/// Machine-wide counters.
#[derive(Debug, Clone, Copy, Default)]
pub(crate) struct SystemReading {
    pub logical_cores: u32,
    /// Cumulative busy and total CPU time across all cores, in any unit.
    pub cpu_busy: u64,
    pub cpu_total: u64,
    pub memory_total: u64,
    pub memory_available: u64,
}

/// Everything one sample observed.
#[derive(Debug, Clone, Default)]
pub(crate) struct Reading {
    /// Monotonic milliseconds since the sampler started.
    pub at_ms: u64,
    pub system: SystemReading,
    pub rows: Vec<ProcessRow>,
    pub self_pid: u32,
    pub roots: Vec<LoadRoot>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub(crate) enum Owner {
    Root(usize),
    App,
    WslVm,
}

/// Whether a process name is the WSL 2 virtual machine's host process.
pub(crate) fn is_wsl_vm(name: &str) -> bool {
    let name = name.to_ascii_lowercase();
    let stem = name.strip_suffix(".exe").unwrap_or(&name);
    matches!(stem, "vmmem" | "vmmemwsl")
}

fn is_wsl_launcher(name: &str) -> bool {
    name.eq_ignore_ascii_case("wsl.exe")
}

/// Assign each process to at most one owner.
///
/// Agent Node roots claim their descendant trees first (in root order), then
/// any unclaimed process in a root's Unix session, so an orphaned dev server
/// still counts against the agent that started it. The WSL VM is its own
/// owner. Whatever else descends from Buildmesh is Buildmesh's own overhead.
/// Everything unclaimed belongs to the rest of the machine.
pub(crate) fn attribute(
    rows: &[ProcessRow],
    self_pid: u32,
    roots: &[LoadRoot],
) -> HashMap<u32, Owner> {
    let mut children: HashMap<u32, Vec<u32>> = HashMap::new();
    for row in rows {
        if row.pid != row.ppid && row.pid != 0 {
            children.entry(row.ppid).or_default().push(row.pid);
        }
    }
    let present: HashSet<u32> = rows.iter().map(|row| row.pid).collect();
    let mut owners = HashMap::new();
    let claim_tree = |start: u32, owner: Owner, owners: &mut HashMap<u32, Owner>| {
        let mut stack = vec![start];
        while let Some(pid) = stack.pop() {
            if owners.contains_key(&pid) || !present.contains(&pid) {
                continue;
            }
            owners.insert(pid, owner);
            if let Some(kids) = children.get(&pid) {
                stack.extend(kids.iter().copied());
            }
        }
    };
    for (index, root) in roots.iter().enumerate() {
        claim_tree(root.pid, Owner::Root(index), &mut owners);
    }
    let session_roots: HashMap<u32, usize> = roots
        .iter()
        .enumerate()
        .map(|(index, root)| (root.pid, index))
        .collect();
    for row in rows {
        if owners.contains_key(&row.pid) {
            continue;
        }
        if let Some(index) = row.session.and_then(|sid| session_roots.get(&sid)) {
            owners.insert(row.pid, Owner::Root(*index));
        } else if is_wsl_vm(&row.name) {
            owners.insert(row.pid, Owner::WslVm);
        }
    }
    claim_tree(self_pid, Owner::App, &mut owners);
    owners
}

/// CPU in cores and memory in bytes for one group in one interval.
#[derive(Debug, Clone, Copy, Default, PartialEq)]
pub(crate) struct Usage {
    pub cores: f64,
    pub memory: f64,
}

impl Usage {
    fn add(self, other: Usage) -> Usage {
        Usage {
            cores: self.cores + other.cores,
            memory: self.memory + other.memory,
        }
    }
}

#[derive(Debug, Clone, PartialEq)]
pub(crate) struct NodeFrame {
    pub node_id: i64,
    pub mesh_id: Option<i64>,
    pub usage: Usage,
    pub processes: u32,
    pub inside_wsl_vm: bool,
}

/// One interval's derived figures.
#[derive(Debug, Clone, PartialEq)]
pub(crate) struct Frame {
    pub at_ms: u64,
    pub dt_secs: f64,
    /// Machine CPU busy and memory in use.
    pub machine: Usage,
    pub app: Usage,
    pub wsl_vm: Option<Usage>,
    pub nodes: Vec<NodeFrame>,
}

impl Frame {
    fn buildmesh(&self) -> Usage {
        self.nodes
            .iter()
            .fold(self.app, |sum, node| sum.add(node.usage))
    }

    fn other(&self) -> Usage {
        let mut used = self.buildmesh();
        if let Some(vm) = self.wsl_vm {
            used = used.add(vm);
        }
        Usage {
            cores: (self.machine.cores - used.cores).max(0.0),
            memory: (self.machine.memory - used.memory).max(0.0),
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
enum CounterKey {
    Root(i64, u32),
    App,
    WslVm,
}

/// Turns successive cumulative readings into per-interval frames.
#[derive(Debug, Default)]
pub(crate) struct Collector {
    previous: Option<(u64, SystemReading)>,
    counters: HashMap<CounterKey, u64>,
}

impl Collector {
    /// Derive the frame for the interval ending at `reading`. Returns `None`
    /// for the first reading (no interval yet) or a non-advancing clock.
    pub(crate) fn derive(&mut self, reading: &Reading) -> Option<Frame> {
        let owners = attribute(&reading.rows, reading.self_pid, &reading.roots);
        let mut cpu: HashMap<CounterKey, u64> = HashMap::new();
        let mut memory: HashMap<Owner, u64> = HashMap::new();
        let mut processes: HashMap<usize, u32> = HashMap::new();
        let mut wsl_launchers: HashSet<usize> = HashSet::new();
        let mut vm_seen = false;
        for row in &reading.rows {
            let Some(owner) = owners.get(&row.pid).copied() else {
                continue;
            };
            *memory.entry(owner).or_default() += row.memory_bytes.unwrap_or(0);
            let key = match owner {
                Owner::Root(index) => {
                    *processes.entry(index).or_default() += 1;
                    if is_wsl_launcher(&row.name) {
                        wsl_launchers.insert(index);
                    }
                    let root = &reading.roots[index];
                    if root.cpu_ns_override.is_some() {
                        continue;
                    }
                    CounterKey::Root(root.node_id, root.pid)
                }
                Owner::App => CounterKey::App,
                Owner::WslVm => {
                    vm_seen = true;
                    CounterKey::WslVm
                }
            };
            *cpu.entry(key).or_default() += row.cpu_ns.unwrap_or(0);
        }
        for root in &reading.roots {
            if let Some(total) = root.cpu_ns_override {
                cpu.insert(CounterKey::Root(root.node_id, root.pid), total);
            }
        }

        let previous = self.previous.replace((reading.at_ms, reading.system));
        let previous_counters = std::mem::replace(&mut self.counters, cpu);
        let (previous_at, previous_system) = previous?;
        let dt_ms = reading.at_ms.checked_sub(previous_at).filter(|dt| *dt > 0)?;
        let dt_secs = dt_ms as f64 / 1000.0;
        let cores = f64::from(reading.system.logical_cores.max(1));
        let rate = |key: CounterKey| -> f64 {
            let Some(now) = self.counters.get(&key) else {
                return 0.0;
            };
            // A key with no previous total is new this interval: its
            // lifetime CPU is not this interval's work, so it starts at zero.
            let Some(before) = previous_counters.get(&key) else {
                return 0.0;
            };
            let used = now.saturating_sub(*before) as f64 / 1e9;
            (used / dt_secs).clamp(0.0, cores)
        };

        let busy = reading
            .system
            .cpu_busy
            .saturating_sub(previous_system.cpu_busy) as f64;
        let total = reading
            .system
            .cpu_total
            .saturating_sub(previous_system.cpu_total) as f64;
        let machine_cores = if total > 0.0 {
            (busy / total * cores).clamp(0.0, cores)
        } else {
            0.0
        };
        let machine = Usage {
            cores: machine_cores,
            memory: reading
                .system
                .memory_total
                .saturating_sub(reading.system.memory_available) as f64,
        };
        let usage_of = |owner: Owner, key: CounterKey| Usage {
            cores: rate(key),
            memory: memory.get(&owner).copied().unwrap_or(0) as f64,
        };

        let mut nodes: BTreeMap<i64, NodeFrame> = BTreeMap::new();
        for (index, root) in reading.roots.iter().enumerate() {
            let usage = usage_of(Owner::Root(index), CounterKey::Root(root.node_id, root.pid));
            let entry = nodes.entry(root.node_id).or_insert_with(|| NodeFrame {
                node_id: root.node_id,
                mesh_id: None,
                usage: Usage::default(),
                processes: 0,
                inside_wsl_vm: false,
            });
            entry.mesh_id = entry.mesh_id.or(root.mesh_id);
            entry.usage = entry.usage.add(usage);
            entry.processes += processes.get(&index).copied().unwrap_or(0);
            entry.inside_wsl_vm |= wsl_launchers.contains(&index);
        }

        Some(Frame {
            at_ms: reading.at_ms,
            dt_secs,
            machine,
            app: usage_of(Owner::App, CounterKey::App),
            wsl_vm: vm_seen.then(|| usage_of(Owner::WslVm, CounterKey::WslVm)),
            nodes: nodes.into_values().collect(),
        })
    }
}

/// A bounded, time-ordered history of frames.
#[derive(Debug)]
pub(crate) struct History {
    frames: VecDeque<Frame>,
    retention_ms: u64,
    max_frames: usize,
    pub logical_cores: u32,
    pub memory_total: u64,
}

impl History {
    pub(crate) fn new(retention_ms: u64, max_frames: usize) -> Self {
        Self {
            frames: VecDeque::new(),
            retention_ms,
            max_frames,
            logical_cores: 0,
            memory_total: 0,
        }
    }

    pub(crate) fn push(&mut self, frame: Frame, system: &SystemReading) {
        self.logical_cores = system.logical_cores;
        self.memory_total = system.memory_total;
        let oldest_kept = frame.at_ms.saturating_sub(self.retention_ms);
        self.frames.push_back(frame);
        while self
            .frames
            .front()
            .is_some_and(|frame| frame.at_ms < oldest_kept)
            || self.frames.len() > self.max_frames
        {
            self.frames.pop_front();
        }
    }
}

/// Accumulates one series' samples and summarises them.
struct Series {
    start_ms: u64,
    bin_ms: f64,
    weighted: f64,
    weight: f64,
    values: Vec<f64>,
    last: Option<(u64, f64)>,
    bins: Vec<(f64, u32)>,
}

impl Series {
    fn new(start_ms: u64, window_ms: u64) -> Self {
        Self {
            start_ms,
            bin_ms: (window_ms as f64 / HISTORY_BINS as f64).max(1.0),
            weighted: 0.0,
            weight: 0.0,
            values: Vec::new(),
            last: None,
            bins: vec![(0.0, 0); HISTORY_BINS],
        }
    }

    fn add(&mut self, frame: &Frame, value: f64) {
        self.weighted += value * frame.dt_secs;
        self.weight += frame.dt_secs;
        self.values.push(value);
        self.last = Some((frame.at_ms, value));
        let offset = frame.at_ms.saturating_sub(self.start_ms) as f64;
        let bin = ((offset / self.bin_ms) as usize).min(HISTORY_BINS - 1);
        self.bins[bin].0 += value;
        self.bins[bin].1 += 1;
    }

    /// `latest_ms` is the newest frame in the window: a series absent from
    /// it is not running now, so its `now` is zero.
    fn finish(mut self, latest_ms: Option<u64>) -> LoadStat {
        if self.values.is_empty() {
            return LoadStat {
                history: vec![None; HISTORY_BINS],
                ..LoadStat::default()
            };
        }
        self.values.sort_by(f64::total_cmp);
        let rank = ((self.values.len() as f64 * 0.95).ceil() as usize).saturating_sub(1);
        LoadStat {
            now: match self.last {
                Some((at, value)) if Some(at) == latest_ms => value,
                _ => 0.0,
            },
            avg: if self.weight > 0.0 {
                self.weighted / self.weight
            } else {
                0.0
            },
            p95: self.values[rank.min(self.values.len() - 1)],
            peak: self.values[self.values.len() - 1],
            history: self
                .bins
                .iter()
                .map(|(sum, count)| (*count > 0).then(|| sum / f64::from(*count)))
                .collect(),
        }
    }
}

struct UsageSeries {
    cpu: Series,
    memory: Series,
}

impl UsageSeries {
    fn new(start_ms: u64, window_ms: u64) -> Self {
        Self {
            cpu: Series::new(start_ms, window_ms),
            memory: Series::new(start_ms, window_ms),
        }
    }

    fn add(&mut self, frame: &Frame, usage: Usage) {
        self.cpu.add(frame, usage.cores);
        self.memory.add(frame, usage.memory);
    }

    fn finish(self, latest_ms: Option<u64>) -> LoadUsage {
        LoadUsage {
            cpu_cores: self.cpu.finish(latest_ms),
            memory_bytes: self.memory.finish(latest_ms),
        }
    }
}

struct NodeSeries {
    mesh_id: Option<i64>,
    usage: UsageSeries,
    /// The same usage plus an equal share of the WSL VM when the node runs
    /// inside it, for the headroom estimate only.
    estimate: UsageSeries,
    processes: u32,
    inside_wsl_vm: bool,
    last_ms: u64,
}

/// Summarise the frames within `window_ms` of `now_ms` into the snapshot.
pub(crate) fn summarize(
    history: &History,
    window_ms: u64,
    now_ms: u64,
    sampler: SamplerCost,
) -> MachineLoad {
    let start_ms = now_ms.saturating_sub(window_ms);
    let frames: Vec<&Frame> = history
        .frames
        .iter()
        .filter(|frame| frame.at_ms >= start_ms && frame.at_ms <= now_ms)
        .collect();
    let latest_ms = frames.last().map(|frame| frame.at_ms);
    let new_usage = || UsageSeries::new(start_ms, window_ms);

    let mut machine = new_usage();
    let mut buildmesh = new_usage();
    let mut app = new_usage();
    let mut other = new_usage();
    let mut wsl_vm: Option<UsageSeries> = None;
    let mut meshes: BTreeMap<i64, UsageSeries> = BTreeMap::new();
    let mut nodes: BTreeMap<i64, NodeSeries> = BTreeMap::new();
    let mut available_min = f64::INFINITY;
    let total_memory = history.memory_total as f64;

    let mesh_ids: Vec<i64> = {
        let mut ids: Vec<i64> = frames
            .iter()
            .flat_map(|frame| frame.nodes.iter().filter_map(|node| node.mesh_id))
            .collect();
        ids.sort_unstable();
        ids.dedup();
        ids
    };

    for frame in &frames {
        machine.add(frame, frame.machine);
        buildmesh.add(frame, frame.buildmesh());
        app.add(frame, frame.app);
        other.add(frame, frame.other());
        available_min = available_min.min(total_memory - frame.machine.memory);
        if let Some(vm) = frame.wsl_vm {
            wsl_vm.get_or_insert_with(new_usage).add(frame, vm);
        }
        for mesh_id in &mesh_ids {
            let sum = frame
                .nodes
                .iter()
                .filter(|node| node.mesh_id == Some(*mesh_id))
                .fold(Usage::default(), |sum, node| sum.add(node.usage));
            meshes.entry(*mesh_id).or_insert_with(new_usage).add(frame, sum);
        }
        let vm_share = frame.wsl_vm.and_then(|vm| {
            let inside = frame.nodes.iter().filter(|node| node.inside_wsl_vm).count();
            (inside > 0).then(|| Usage {
                cores: vm.cores / inside as f64,
                memory: vm.memory / inside as f64,
            })
        });
        for node in &frame.nodes {
            let series = nodes.entry(node.node_id).or_insert_with(|| NodeSeries {
                mesh_id: node.mesh_id,
                usage: new_usage(),
                estimate: new_usage(),
                processes: 0,
                inside_wsl_vm: false,
                last_ms: 0,
            });
            series.mesh_id = node.mesh_id.or(series.mesh_id);
            series.usage.add(frame, node.usage);
            let share = vm_share
                .filter(|_| node.inside_wsl_vm)
                .unwrap_or_default();
            series.estimate.add(frame, node.usage.add(share));
            series.processes = node.processes;
            series.inside_wsl_vm = node.inside_wsl_vm;
            series.last_ms = frame.at_ms;
        }
    }

    let machine = machine.finish(latest_ms);
    let mut estimates: Vec<LoadUsage> = Vec::new();
    let mut agents_by_mesh: BTreeMap<i64, Vec<AgentNodeLoad>> = BTreeMap::new();
    for (node_id, series) in nodes {
        estimates.push(series.estimate.finish(latest_ms));
        if Some(series.last_ms) != latest_ms {
            continue;
        }
        let Some(mesh_id) = series.mesh_id else {
            continue;
        };
        agents_by_mesh.entry(mesh_id).or_default().push(AgentNodeLoad {
            node_id,
            mesh_id: Some(mesh_id),
            process_count: series.processes,
            inside_wsl_vm: series.inside_wsl_vm,
            usage: series.usage.finish(latest_ms),
        });
    }

    let busiest_first = |a: &LoadUsage, b: &LoadUsage| {
        b.cpu_cores
            .avg
            .total_cmp(&a.cpu_cores.avg)
            .then(b.memory_bytes.now.total_cmp(&a.memory_bytes.now))
    };
    let mut mesh_loads: Vec<MeshLoad> = meshes
        .into_iter()
        .map(|(mesh_id, series)| {
            let mut agents = agents_by_mesh.remove(&mesh_id).unwrap_or_default();
            agents.sort_by(|a, b| busiest_first(&a.usage, &b.usage));
            MeshLoad {
                mesh_id,
                usage: series.finish(latest_ms),
                agents,
            }
        })
        .collect();
    mesh_loads.sort_by(|a, b| busiest_first(&a.usage, &b.usage));

    let covered_secs = frames
        .iter()
        .map(|frame| frame.dt_secs)
        .sum::<f64>()
        .min(window_ms as f64 / 1000.0);
    let available_min = if available_min.is_finite() {
        available_min.max(0.0)
    } else {
        0.0
    };
    let headroom = headroom(
        history.logical_cores,
        total_memory,
        covered_secs,
        machine.cpu_cores.p95,
        available_min,
        &estimates,
    );

    MachineLoad {
        supported: true,
        logical_cores: history.logical_cores,
        memory_total_bytes: total_memory,
        window_secs: u32::try_from(window_ms / 1000).unwrap_or(u32::MAX),
        covered_secs,
        machine,
        buildmesh: buildmesh.finish(latest_ms),
        app: app.finish(latest_ms),
        wsl_vm: wsl_vm.map(|series| series.finish(latest_ms)),
        other: other.finish(latest_ms),
        meshes: mesh_loads,
        headroom,
        sampler,
    }
}

/// How much more work fits, and what runs out first.
///
/// Spare CPU is measured against the window's p95 rather than its average, so
/// a machine that spikes during builds is not reported as idle. Spare memory
/// is measured against the window's lowest available memory for the same
/// reason. A typical agent is the mean of the window's agents' p95 CPU and
/// peak memory, each agent including its builds and dev servers.
pub(crate) fn headroom(
    logical_cores: u32,
    memory_total: f64,
    covered_secs: f64,
    machine_cpu_p95: f64,
    memory_available_min: f64,
    agents: &[LoadUsage],
) -> LoadHeadroom {
    let cores = f64::from(logical_cores);
    let spare_cpu_cores = (cores * (1.0 - RESERVE_FRACTION) - machine_cpu_p95).max(0.0);
    let spare_memory_bytes = (memory_available_min - memory_total * RESERVE_FRACTION).max(0.0);

    let count = agents.len() as f64;
    let (typical_cpu, typical_memory) = if agents.is_empty() {
        (None, None)
    } else {
        (
            Some(agents.iter().map(|a| a.cpu_cores.p95).sum::<f64>() / count),
            Some(agents.iter().map(|a| a.memory_bytes.peak).sum::<f64>() / count),
        )
    };
    let (additional_agents, limited_by) = match (typical_cpu, typical_memory) {
        (Some(cpu), Some(memory)) => {
            // The epsilon keeps an exact fit (6 GiB / 2 GiB) from flooring
            // to one fewer through rounding in the subtraction above.
            let fit = |spare: f64, each: f64| (spare / each + 1e-9).floor();
            let by_cpu = fit(spare_cpu_cores, cpu.max(MIN_AGENT_CORES));
            let by_memory = fit(spare_memory_bytes, memory.max(MIN_AGENT_MEMORY));
            let (fit, limit) = if by_memory < by_cpu {
                (by_memory, "memory")
            } else {
                (by_cpu, "cpu")
            };
            (
                Some((fit as u32).min(MAX_ADDITIONAL_AGENTS)),
                Some(limit.to_string()),
            )
        }
        _ => (None, None),
    };

    let pressure = if cores > 0.0 && memory_total > 0.0 {
        (machine_cpu_p95 / cores).max((memory_total - memory_available_min) / memory_total)
    } else {
        0.0
    };
    let verdict = if covered_secs < WARM_UP_SECS {
        "warming_up"
    } else if pressure >= 0.9 {
        "saturated"
    } else if pressure >= 0.7 {
        "busy"
    } else {
        "comfortable"
    };

    LoadHeadroom {
        verdict: verdict.to_string(),
        spare_cpu_cores,
        spare_memory_bytes,
        reserve_fraction: RESERVE_FRACTION,
        typical_agent_cpu_cores: typical_cpu,
        typical_agent_memory_bytes: typical_memory,
        additional_agents,
        limited_by,
    }
}

#[cfg(test)]
#[path = "model_tests.rs"]
mod tests;
