use serde::{Deserialize, Serialize};
use ts_rs::TS;

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize, TS)]
#[ts(export, export_to = "WorktreeVariable.ts")]
pub struct WorktreeVariable {
    pub name: String,
    pub value: String,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize, TS)]
#[ts(export, export_to = "WorktreeEnvironment.ts")]
pub struct WorktreeEnvironment {
    #[serde(default)]
    pub setup_command: Option<String>,
    #[serde(default)]
    pub variables: Vec<WorktreeVariable>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, TS)]
#[ts(export, export_to = "ResolvedWorktreeVariable.ts")]
pub struct ResolvedWorktreeVariable {
    pub name: String,
    pub value: String,
    pub built_in: bool,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, TS)]
#[serde(rename_all = "snake_case")]
#[ts(export, export_to = "WorktreeFindingKind.ts")]
pub enum WorktreeFindingKind {
    FixedPort,
    SharedResource,
    Dependencies,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, TS)]
#[ts(export, export_to = "WorktreeFinding.ts")]
pub struct WorktreeFinding {
    pub kind: WorktreeFindingKind,
    pub file: String,
    pub detail: String,
    pub covered: bool,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, TS)]
#[ts(export, export_to = "WorktreeEnvironmentSuggestion.ts")]
pub struct WorktreeEnvironmentSuggestion {
    pub environment: WorktreeEnvironment,
    pub findings: Vec<WorktreeFinding>,
    pub agent_prompt: Option<String>,
}
