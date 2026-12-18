use serde::{Deserialize, Serialize};
use ts_rs::TS;

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize, TS)]
#[ts(export, export_to = "MeshOverlapReport.ts")]
pub struct MeshOverlapReport {
    #[ts(as = "i32")]
    pub mesh_id: i64,
    pub base_ref: String,
    pub base_ref_available: bool,
    pub nodes: Vec<NodeOverlapStatus>,
    pub files: Vec<OverlapFile>,
    pub pairs: Vec<OverlapPair>,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize, TS)]
#[ts(export, export_to = "NodeOverlapStatus.ts")]
pub struct NodeOverlapStatus {
    #[ts(as = "i32")]
    pub node_id: i64,
    pub node_name: String,
    #[ts(as = "i32")]
    pub changed_files: usize,
    #[ts(as = "i32")]
    pub listed_files: usize,
    pub window_truncated: bool,
    pub overlaps: bool,
    pub stale_base: bool,
    #[ts(as = "i32")]
    pub base_commits_behind: u32,
    pub conflicts_with_base: bool,
    pub error: Option<String>,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize, TS)]
#[ts(export, export_to = "OverlapFile.ts")]
pub struct OverlapFile {
    pub path: String,
    pub node_ids: Vec<i32>,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize, TS)]
#[ts(export, export_to = "OverlapPair.ts")]
pub struct OverlapPair {
    #[ts(as = "i32")]
    pub node_a_id: i64,
    #[ts(as = "i32")]
    pub node_b_id: i64,
    pub shared_paths: Vec<String>,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize, TS)]
#[ts(export, export_to = "OverlapPairConflict.ts")]
pub struct OverlapPairConflict {
    #[ts(as = "i32")]
    pub node_a_id: i64,
    #[ts(as = "i32")]
    pub node_b_id: i64,
    pub conflicts: bool,
    pub conflicting_paths: Vec<String>,
}
