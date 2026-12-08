//! Machine Load wire types: how much CPU and memory the machine is using,
//! and how much of it each Mesh and Agent Node accounts for.
//!
//! Produced by `services::machine_load` and read by the Machine Probe
//! destination. CPU is reported in **cores** (1.0 = one logical core fully
//! busy) because "how many cores is this using" answers a parallelism
//! question directly; the UI derives percentages from `logical_cores`.

use serde::{Deserialize, Serialize};
use ts_rs::TS;

/// One measured quantity summarised over the requested window.
///
/// `history` is the window divided into equal time bins (oldest first); a bin
/// with no sample is `null`, so a gap in sampling reads as a gap rather than
/// as zero use.
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize, TS)]
#[ts(export, export_to = "LoadStat.ts")]
pub struct LoadStat {
    pub now: f64,
    pub avg: f64,
    pub p95: f64,
    pub peak: f64,
    pub history: Vec<Option<f64>>,
}

/// CPU (in cores) and resident memory (in bytes) of one attributed group.
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize, TS)]
#[ts(export, export_to = "LoadUsage.ts")]
pub struct LoadUsage {
    pub cpu_cores: LoadStat,
    pub memory_bytes: LoadStat,
}

/// One live Agent Node's process tree: its agent and any Build/Run activity.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
#[ts(export, export_to = "AgentNodeLoad.ts")]
pub struct AgentNodeLoad {
    #[ts(as = "i32")]
    pub node_id: i64,
    #[ts(as = "Option<i32>")]
    pub mesh_id: Option<i64>,
    /// Processes in the node's tree at the latest sample.
    pub process_count: u32,
    /// The tree launches `wsl.exe`: the agent's real work runs inside the
    /// WSL virtual machine, which Windows reports as one process, so the
    /// figures here understate it and the VM appears under `wsl_vm`.
    pub inside_wsl_vm: bool,
    pub usage: LoadUsage,
}

/// The sum of a Mesh's Agent Nodes, including nodes that exited during the
/// window (they count while they ran).
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
#[ts(export, export_to = "MeshLoad.ts")]
pub struct MeshLoad {
    #[ts(as = "i32")]
    pub mesh_id: i64,
    pub usage: LoadUsage,
    /// Live Agent Nodes in this Mesh at the latest sample.
    pub agents: Vec<AgentNodeLoad>,
}

/// How much more work the machine can take, from the window's measurements.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
#[ts(export, export_to = "LoadHeadroom.ts")]
pub struct LoadHeadroom {
    /// `warming_up` (too little history to judge), `comfortable`, `busy`
    /// or `saturated`.
    pub verdict: String,
    /// Cores left at the window's 95th-percentile machine CPU, after the
    /// reserve.
    pub spare_cpu_cores: f64,
    /// Memory left at the window's lowest available memory, after the
    /// reserve.
    pub spare_memory_bytes: f64,
    /// The share of CPU and memory kept back from the estimate (0.1 = 10%).
    pub reserve_fraction: f64,
    /// A typical live Agent Node's p95 CPU over the window.
    pub typical_agent_cpu_cores: Option<f64>,
    /// A typical live Agent Node's peak memory over the window.
    pub typical_agent_memory_bytes: Option<f64>,
    /// How many more agents like the typical one fit in the spare capacity.
    pub additional_agents: Option<u32>,
    /// `cpu` or `memory`: the resource that runs out first.
    pub limited_by: Option<String>,
}

/// The sampler's own cost, so the view can show it is not the problem.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
#[ts(export, export_to = "SamplerCost.ts")]
pub struct SamplerCost {
    /// Mean wall-clock milliseconds one sample takes.
    pub sample_ms: f64,
    /// Current seconds between samples (faster while the view is open).
    pub interval_secs: f64,
    /// Seconds between samples while nobody is looking.
    pub idle_interval_secs: f64,
}

/// The Machine Load snapshot returned by `get_machine_load`.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
#[ts(export, export_to = "MachineLoad.ts")]
pub struct MachineLoad {
    /// `false` when this platform has no sampler; every figure is then empty.
    pub supported: bool,
    pub logical_cores: u32,
    pub memory_total_bytes: f64,
    /// The window the statistics cover, as requested.
    pub window_secs: u32,
    /// How much of that window has samples (less after a fresh start).
    pub covered_secs: f64,
    /// Everything running on the machine.
    pub machine: LoadUsage,
    /// Buildmesh plus every Agent Node.
    pub buildmesh: LoadUsage,
    /// Buildmesh's own processes: the app, its webview, git helpers, PTY hosts.
    pub app: LoadUsage,
    /// The WSL virtual machine, when one is running (Windows only).
    pub wsl_vm: Option<LoadUsage>,
    /// Everything that is neither Buildmesh nor the WSL VM.
    pub other: LoadUsage,
    /// Meshes with any agent activity in the window, busiest first.
    pub meshes: Vec<MeshLoad>,
    pub headroom: LoadHeadroom,
    pub sampler: SamplerCost,
}
