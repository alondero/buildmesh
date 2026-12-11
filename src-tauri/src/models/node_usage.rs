use serde::{Deserialize, Serialize};
use ts_rs::TS;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
#[ts(export, export_to = "ObservedTokenUse.ts")]
pub enum ObservedTokenUseKind {
    ObservedTokenUse,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize, TS)]
#[ts(export, export_to = "ObservedTokenUse.ts")]
pub struct ObservedTokenCounts {
    #[ts(as = "i32")]
    pub requests: i64,
    #[ts(as = "i32")]
    pub input_tokens: i64,
    #[ts(as = "i32")]
    pub output_tokens: i64,
    #[ts(as = "i32")]
    pub cache_read_tokens: i64,
    #[ts(as = "i32")]
    pub cache_write_tokens: i64,
    #[ts(as = "i32")]
    pub reasoning_tokens: i64,
    #[ts(as = "i32")]
    pub total_tokens: i64,
}

impl ObservedTokenCounts {
    pub fn add(&mut self, other: &Self) {
        self.requests += other.requests;
        self.input_tokens += other.input_tokens;
        self.output_tokens += other.output_tokens;
        self.cache_read_tokens += other.cache_read_tokens;
        self.cache_write_tokens += other.cache_write_tokens;
        self.reasoning_tokens += other.reasoning_tokens;
        self.total_tokens += other.total_tokens;
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[ts(export, export_to = "ObservedTokenUse.ts")]
pub struct ObservedContextUse {
    #[ts(as = "i32")]
    pub used_tokens: i64,
    #[ts(as = "Option<i32>")]
    pub window_tokens: Option<i64>,
    #[ts(as = "Option<i32>")]
    pub observed_at: Option<i64>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
#[ts(export, export_to = "ObservedTokenUse.ts")]
pub enum TokenUseAvailability {
    Observed,
    NoSession,
    TranscriptMissing,
    TranscriptUnreadable,
    Unsupported,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[ts(export, export_to = "ObservedTokenUse.ts")]
pub struct NodeTokenUse {
    pub kind: ObservedTokenUseKind,
    #[ts(as = "i32")]
    pub node_id: i64,
    #[ts(as = "i32")]
    pub mesh_id: i64,
    pub node_name: Option<String>,
    pub removed: bool,
    pub harness: Option<String>,
    pub availability: TokenUseAvailability,
    pub totals: ObservedTokenCounts,
    pub subagent: ObservedTokenCounts,
    pub context: Option<ObservedContextUse>,
    pub model: Option<String>,
    pub sessions: u32,
    #[ts(as = "Option<i32>")]
    pub last_observed_at: Option<i64>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[ts(export, export_to = "ObservedTokenUse.ts")]
pub struct NodeTokenUseReport {
    pub period_days: u32,
    #[ts(as = "i32")]
    pub since: i64,
    pub node: NodeTokenUse,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[ts(export, export_to = "ObservedTokenUse.ts")]
pub struct MeshTokenUseReport {
    pub kind: ObservedTokenUseKind,
    #[ts(as = "i32")]
    pub mesh_id: i64,
    pub period_days: u32,
    #[ts(as = "i32")]
    pub since: i64,
    pub totals: ObservedTokenCounts,
    pub subagent: ObservedTokenCounts,
    pub nodes: Vec<NodeTokenUse>,
    pub circuit_runs: Vec<CircuitRunTokenUse>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[ts(export, export_to = "ObservedTokenUse.ts")]
pub struct CircuitRunTokenUse {
    #[ts(as = "i32")]
    pub run_id: i64,
    #[ts(as = "i32")]
    pub circuit_id: i64,
    pub circuit_name: String,
    pub state: String,
    #[ts(as = "i32")]
    pub started_at: i64,
    #[ts(as = "Option<i32>")]
    pub ended_at: Option<i64>,
    pub nodes: u32,
    pub totals: ObservedTokenCounts,
}
