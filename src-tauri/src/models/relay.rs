use serde::{Deserialize, Serialize};
use ts_rs::TS;

use super::{RoomMessage, RoomSendFailure};
use crate::companion::CompanionTask;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize, TS)]
#[ts(export, export_to = "RelayCategory.ts")]
#[serde(rename_all = "snake_case")]
pub enum RelayCategory {
    NeedsYou,
    Blocked,
    Failed,
    PrMerged,
    PrOpened,
    PrClosed,
    IssueOpened,
    IssueClosed,
    CircuitOutcome,
    CheckIn,
    Progress,
    Directive,
    Reply,
    Companion,
    Action,
}

impl RelayCategory {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::NeedsYou => "needs_you",
            Self::Blocked => "blocked",
            Self::Failed => "failed",
            Self::PrMerged => "pr_merged",
            Self::PrOpened => "pr_opened",
            Self::PrClosed => "pr_closed",
            Self::IssueOpened => "issue_opened",
            Self::IssueClosed => "issue_closed",
            Self::CircuitOutcome => "circuit_outcome",
            Self::CheckIn => "check_in",
            Self::Progress => "progress",
            Self::Directive => "directive",
            Self::Reply => "reply",
            Self::Companion => "companion",
            Self::Action => "action",
        }
    }

    pub fn parse(value: &str) -> Option<Self> {
        Some(match value {
            "needs_you" => Self::NeedsYou,
            "blocked" => Self::Blocked,
            "failed" => Self::Failed,
            "pr_merged" => Self::PrMerged,
            "pr_opened" => Self::PrOpened,
            "pr_closed" => Self::PrClosed,
            "issue_opened" => Self::IssueOpened,
            "issue_closed" => Self::IssueClosed,
            "circuit_outcome" => Self::CircuitOutcome,
            "check_in" => Self::CheckIn,
            "progress" => Self::Progress,
            "directive" => Self::Directive,
            "reply" => Self::Reply,
            "companion" => Self::Companion,
            "action" => Self::Action,
            _ => return None,
        })
    }

    pub fn resolvable(self) -> bool {
        matches!(self, Self::NeedsYou | Self::Blocked)
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[ts(export, export_to = "RelayIssue.ts")]
#[serde(rename_all = "camelCase")]
pub struct RelayIssue {
    #[ts(as = "i32")]
    pub number: i64,
    pub url: String,
    pub title: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub state_reason: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[ts(export, export_to = "RelayMessage.ts")]
#[serde(rename_all = "camelCase")]
pub struct RelayMessage {
    #[ts(type = "number")]
    pub seq: i64,
    pub category: RelayCategory,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional, as = "Option<i32>")]
    pub mesh_id: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub source_message_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional, type = "number")]
    pub resolved_at: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub issue: Option<RelayIssue>,
    pub message: RoomMessage,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[ts(export, export_to = "RelayStreamPage.ts")]
#[serde(rename_all = "camelCase")]
pub struct RelayStreamPage {
    pub messages: Vec<RelayMessage>,
    #[ts(type = "number")]
    pub latest_seq: i64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[ts(export, export_to = "RoomPage.ts")]
#[serde(rename_all = "camelCase")]
pub struct RoomPage {
    pub messages: Vec<RoomMessage>,
    #[ts(type = "number")]
    pub cursor: i64,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[ts(export, export_to = "RollupSignal.ts")]
#[serde(rename_all = "snake_case")]
pub enum RollupSignal {
    Question,
    Permission,
    Input,
    Blocked,
    Quiet,
    ErrorLoop,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[ts(export, export_to = "RollupCard.ts")]
#[serde(rename_all = "camelCase")]
pub struct RollupCard {
    pub key: String,
    #[ts(as = "i32")]
    pub mesh_id: i64,
    pub mesh_name: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional, as = "Option<i32>")]
    pub node_id: Option<i64>,
    pub node_name: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional, as = "Option<i32>")]
    pub run_id: Option<i64>,
    pub signal: RollupSignal,
    pub text: String,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub choices: Vec<String>,
    #[ts(type = "number")]
    pub since_ms: i64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[ts(export, export_to = "RollupNode.ts")]
#[serde(rename_all = "camelCase")]
pub struct RollupNode {
    #[ts(as = "i32")]
    pub node_id: i64,
    pub name: String,
    pub status: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[ts(export, export_to = "RollupMesh.ts")]
#[serde(rename_all = "camelCase")]
pub struct RollupMesh {
    #[ts(as = "i32")]
    pub mesh_id: i64,
    pub name: String,
    pub nodes: Vec<RollupNode>,
    pub unread: u32,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[ts(export, export_to = "RollupWorkKind.ts")]
#[serde(rename_all = "snake_case")]
pub enum RollupWorkKind {
    Node,
    CircuitRun,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[ts(export, export_to = "RollupWork.ts")]
#[serde(rename_all = "camelCase")]
pub struct RollupWork {
    pub key: String,
    pub kind: RollupWorkKind,
    #[ts(as = "i32")]
    pub mesh_id: i64,
    pub mesh_name: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional, as = "Option<i32>")]
    pub node_id: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional, as = "Option<i32>")]
    pub run_id: Option<i64>,
    pub name: String,
    pub status: String,
    pub text: String,
    #[ts(type = "number")]
    pub since_ms: i64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[ts(export, export_to = "RollupFinish.ts")]
#[serde(rename_all = "camelCase")]
pub struct RollupFinish {
    pub key: String,
    #[ts(as = "i32")]
    pub mesh_id: i64,
    pub mesh_name: String,
    #[ts(as = "i32")]
    pub node_id: i64,
    pub name: String,
    pub status: String,
    pub text: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub message_id: Option<String>,
    #[ts(type = "number")]
    pub since_ms: i64,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize, TS)]
#[ts(export, export_to = "FleetRollup.ts")]
#[serde(rename_all = "camelCase")]
pub struct FleetRollup {
    #[ts(type = "number")]
    pub generated_at: i64,
    pub needs_you: Vec<RollupCard>,
    pub stalled: Vec<RollupCard>,
    #[serde(default)]
    pub working: Vec<RollupWork>,
    #[serde(default)]
    pub finished: Vec<RollupFinish>,
    pub active: Vec<RollupMesh>,
    pub idle: Vec<RollupMesh>,
    pub relay_unread: u32,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[ts(export, export_to = "RelayDigestLine.ts")]
#[serde(rename_all = "camelCase")]
pub struct RelayDigestLine {
    pub node: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional, as = "Option<i32>")]
    pub node_id: Option<i64>,
    pub text: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub url: Option<String>,
    #[ts(type = "number")]
    pub at: i64,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize, TS)]
#[ts(export, export_to = "RelayDigest.ts")]
#[serde(rename_all = "camelCase")]
pub struct RelayDigest {
    #[ts(as = "i32")]
    pub mesh_id: i64,
    #[ts(type = "number")]
    pub since_ms: i64,
    #[ts(type = "number")]
    pub until_ms: i64,
    pub turns: u32,
    pub updates: u32,
    pub merged: Vec<RelayDigestLine>,
    pub opened: Vec<RelayDigestLine>,
    pub questions: Vec<RelayDigestLine>,
    pub finished: Vec<RelayDigestLine>,
    pub failed: Vec<RelayDigestLine>,
    pub circuits_completed: u32,
    pub circuits_failed: u32,
    pub circuits_cancelled: u32,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub latest: Option<RelayDigestLine>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[ts(export, export_to = "RelayUnread.ts")]
#[serde(rename_all = "camelCase")]
pub struct RelayUnread {
    pub relay: u32,
    pub meshes: Vec<MeshUnread>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[ts(export, export_to = "MeshUnread.ts")]
#[serde(rename_all = "camelCase")]
pub struct MeshUnread {
    #[ts(as = "i32")]
    pub mesh_id: i64,
    pub unread: u32,
    #[ts(type = "number")]
    pub read_at: i64,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[ts(export, export_to = "RelayTargetKind.ts")]
#[serde(rename_all = "snake_case")]
pub enum RelayTargetKind {
    Node,
    Mesh,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[ts(export, export_to = "RelayTarget.ts")]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct RelayTarget {
    pub kind: RelayTargetKind,
    #[ts(as = "i32")]
    pub mesh_id: i64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional, as = "Option<i32>")]
    pub node_id: Option<i64>,
}

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
#[ts(export, export_to = "RelaySendOutcome.ts")]
#[serde(rename_all = "camelCase")]
pub struct RelaySendOutcome {
    pub failures: Vec<RoomSendFailure>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub companion_task: Option<CompanionTask>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[ts(export, export_to = "RelayMessageEvent.ts")]
#[serde(rename_all = "camelCase")]
pub struct RelayMessageEvent {
    pub message: RelayMessage,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[ts(export, export_to = "RelayReadEvent.ts")]
#[serde(rename_all = "camelCase")]
pub struct RelayReadEvent {
    pub scope: String,
    #[ts(type = "number")]
    pub read_at: i64,
}
