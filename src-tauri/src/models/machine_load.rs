use serde::{Deserialize, Serialize};
use ts_rs::TS;

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize, TS)]
#[ts(export, export_to = "LoadStat.ts")]
pub struct LoadStat {
    pub now: f64,
    pub avg: f64,
    pub p95: f64,
    pub peak: f64,
    pub history: Vec<Option<f64>>,
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize, TS)]
#[ts(export, export_to = "LoadUsage.ts")]
pub struct LoadUsage {
    pub cpu_cores: LoadStat,
    pub memory_bytes: LoadStat,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
#[ts(export, export_to = "AgentNodeLoad.ts")]
pub struct AgentNodeLoad {
    #[ts(as = "i32")]
    pub node_id: i64,
    #[ts(as = "Option<i32>")]
    pub mesh_id: Option<i64>,
    pub process_count: u32,
    pub inside_wsl_vm: bool,
    pub usage: LoadUsage,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
#[ts(export, export_to = "MeshLoad.ts")]
pub struct MeshLoad {
    #[ts(as = "i32")]
    pub mesh_id: i64,
    pub usage: LoadUsage,
    pub agents: Vec<AgentNodeLoad>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
#[ts(export, export_to = "LoadHeadroom.ts")]
pub struct LoadHeadroom {
    pub verdict: String,
    pub spare_cpu_cores: f64,
    pub spare_memory_bytes: f64,
    pub reserve_fraction: f64,
    pub typical_agent_cpu_cores: Option<f64>,
    pub typical_agent_memory_bytes: Option<f64>,
    pub additional_agents: Option<u32>,
    pub limited_by: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
#[ts(export, export_to = "SamplerCost.ts")]
pub struct SamplerCost {
    pub sample_ms: f64,
    pub interval_secs: f64,
    pub idle_interval_secs: f64,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
#[ts(export, export_to = "MachineLoad.ts")]
pub struct MachineLoad {
    pub supported: bool,
    pub logical_cores: u32,
    pub memory_total_bytes: f64,
    pub window_secs: u32,
    pub covered_secs: f64,
    pub machine: LoadUsage,
    pub buildmesh: LoadUsage,
    pub app: LoadUsage,
    pub wsl_vm: Option<LoadUsage>,
    pub other: LoadUsage,
    pub meshes: Vec<MeshLoad>,
    pub headroom: LoadHeadroom,
    pub sampler: SamplerCost,
}
