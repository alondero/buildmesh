use serde::{Deserialize, Serialize};
use serde_json::Value;
use ts_rs::TS;

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
#[ts(export, export_to = "ProposedMeshSetting.ts")]
pub struct ProposedMeshSetting {
    pub setting: String,
    #[ts(type = "unknown")]
    pub value: Value,
    pub reason: String,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
#[ts(export, export_to = "MeshSetupProposal.ts")]
pub struct MeshSetupProposal {
    pub summary: String,
    pub proposed_at: String,
    #[ts(as = "Option<i32>")]
    pub node_id: Option<i64>,
    pub changes: Vec<ProposedMeshSetting>,
}

#[derive(Debug, Clone, PartialEq, Serialize, TS)]
#[ts(export, export_to = "MeshSetupReviewItem.ts")]
pub struct MeshSetupReviewItem {
    pub setting: String,
    pub label: String,
    #[ts(type = "unknown")]
    pub current: Value,
    #[ts(type = "unknown")]
    pub proposed: Value,
    pub reason: String,
    pub unchanged: bool,
    pub problem: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize, TS)]
#[ts(export, export_to = "MeshSetupReview.ts")]
pub struct MeshSetupReview {
    #[ts(as = "i32")]
    pub mesh_id: i64,
    pub summary: String,
    pub proposed_at: String,
    #[ts(as = "Option<i32>")]
    pub node_id: Option<i64>,
    pub items: Vec<MeshSetupReviewItem>,
}

#[derive(Debug, Clone, PartialEq, Serialize, TS)]
#[ts(export, export_to = "MeshSetupFailure.ts")]
pub struct MeshSetupFailure {
    pub setting: String,
    pub error: String,
}

#[derive(Debug, Clone, PartialEq, Serialize, TS)]
#[ts(export, export_to = "MeshSetupApplyResult.ts")]
pub struct MeshSetupApplyResult {
    pub applied: Vec<String>,
    pub failed: Vec<MeshSetupFailure>,
    pub review: Option<MeshSetupReview>,
}
