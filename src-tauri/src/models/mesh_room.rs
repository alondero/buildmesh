use serde::{Deserialize, Serialize};
use ts_rs::TS;

use crate::companion::CompanionTask;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[ts(export, export_to = "RoomMessageKind.ts")]
#[serde(rename_all = "snake_case")]
pub enum RoomMessageKind {
    Node,
    User,
    Assistant,
    System,
}

impl RoomMessageKind {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Node => "node",
            Self::User => "user",
            Self::Assistant => "assistant",
            Self::System => "system",
        }
    }

    pub fn parse(value: &str) -> Option<Self> {
        match value {
            "node" => Some(Self::Node),
            "user" => Some(Self::User),
            "assistant" => Some(Self::Assistant),
            "system" => Some(Self::System),
            _ => None,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[ts(export, export_to = "RoomEvent.ts")]
#[serde(rename_all = "snake_case")]
pub enum RoomEvent {
    Status,
    Question,
    Pr,
    Transcript,
    Circuit,
}

impl RoomEvent {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Status => "status",
            Self::Question => "question",
            Self::Pr => "pr",
            Self::Transcript => "transcript",
            Self::Circuit => "circuit",
        }
    }

    pub fn parse(value: &str) -> Option<Self> {
        match value {
            "status" => Some(Self::Status),
            "question" => Some(Self::Question),
            "pr" => Some(Self::Pr),
            "transcript" => Some(Self::Transcript),
            "circuit" => Some(Self::Circuit),
            _ => None,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[ts(export, export_to = "RoomPullRequestState.ts")]
#[serde(rename_all = "snake_case")]
pub enum RoomPullRequestState {
    Open,
    Merged,
    Closed,
}

impl RoomPullRequestState {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Open => "open",
            Self::Merged => "merged",
            Self::Closed => "closed",
        }
    }

    pub fn parse(value: &str) -> Option<Self> {
        match value {
            "open" => Some(Self::Open),
            "merged" => Some(Self::Merged),
            "closed" => Some(Self::Closed),
            _ => None,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[ts(export, export_to = "RoomPullRequest.ts")]
pub struct RoomPullRequest {
    #[ts(as = "i32")]
    pub number: i64,
    pub url: String,
    pub title: String,
    pub state: RoomPullRequestState,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub draft: Option<bool>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[ts(export, export_to = "RoomCircuitRun.ts")]
#[serde(rename_all = "camelCase")]
pub struct RoomCircuitRun {
    #[ts(as = "i32")]
    pub run_id: i64,
    pub name: String,
    pub state: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub subject: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub last_step: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional, as = "Option<i32>")]
    pub node_id: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub node_name: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional, type = "number")]
    pub duration_ms: Option<i64>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[ts(export, export_to = "RoomActionKind.ts")]
#[serde(rename_all = "snake_case")]
pub enum RoomActionKind {
    CreateIssue,
    CommentIssue,
    UpdateIssue,
    MessageNodes,
    SpawnNodes,
    StartCircuitRun,
    ControlCircuitRun,
    StartReview,
    StopNodes,
    ReconfigureReviewers,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[ts(export, export_to = "RoomActionState.ts")]
#[serde(rename_all = "snake_case")]
pub enum RoomActionState {
    Proposed,
    Running,
    Succeeded,
    Partial,
    Failed,
    Cancelled,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[ts(export, export_to = "RoomActionField.ts")]
pub struct RoomActionField {
    pub label: String,
    pub value: String,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize, TS)]
#[ts(export, export_to = "RoomActionResult.ts")]
#[serde(rename_all = "camelCase")]
pub struct RoomActionResult {
    pub label: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub url: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional, as = "Option<i32>")]
    pub node_id: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub note: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub error: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[ts(export, export_to = "RoomAction.ts")]
#[serde(rename_all = "camelCase")]
pub struct RoomAction {
    pub kind: RoomActionKind,
    pub state: RoomActionState,
    pub task_id: String,
    pub summary: String,
    #[serde(default)]
    pub fields: Vec<RoomActionField>,
    #[serde(default)]
    pub results: Vec<RoomActionResult>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub error: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[ts(export, export_to = "RoomMessage.ts")]
#[serde(rename_all = "camelCase")]
pub struct RoomMessage {
    pub id: String,
    pub author: String,
    pub kind: RoomMessageKind,
    pub text: String,
    #[ts(type = "number")]
    pub at: i64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional, as = "Option<i32>")]
    pub node_id: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub recipient: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional, as = "Option<i32>")]
    pub recipient_node_id: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub receipt: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub event: Option<RoomEvent>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub status: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub choices: Option<Vec<String>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub request_key: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub pr: Option<RoomPullRequest>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub circuit: Option<RoomCircuitRun>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub action: Option<RoomAction>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[ts(export, export_to = "RoomRecipientKind.ts")]
#[serde(rename_all = "snake_case")]
pub enum RoomRecipientKind {
    Node,
    Assistant,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[ts(export, export_to = "RoomRecipient.ts")]
#[serde(rename_all = "camelCase")]
pub struct RoomRecipient {
    pub kind: RoomRecipientKind,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional, as = "Option<i32>")]
    pub node_id: Option<i64>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[ts(export, export_to = "RoomSendFailure.ts")]
#[serde(rename_all = "camelCase")]
pub struct RoomSendFailure {
    pub target: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional, as = "Option<i32>")]
    pub node_id: Option<i64>,
    pub message: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[ts(export, export_to = "RoomPostOutcome.ts")]
#[serde(rename_all = "camelCase")]
pub struct RoomPostOutcome {
    pub changed: bool,
    pub dropped: Vec<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
#[ts(export, export_to = "RoomSendOutcome.ts")]
#[serde(rename_all = "camelCase")]
pub struct RoomSendOutcome {
    pub failures: Vec<RoomSendFailure>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub companion_task: Option<CompanionTask>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[ts(export, export_to = "MeshRoomMessageEvent.ts")]
#[serde(rename_all = "camelCase")]
pub struct MeshRoomMessageEvent {
    #[ts(as = "i32")]
    pub mesh_id: i64,
    pub message: RoomMessage,
    #[serde(default)]
    pub dropped: Vec<String>,
}
