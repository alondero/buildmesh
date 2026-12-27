use super::tools::{IssueChange, RunControl, SpawnInput};
use crate::models::{
    RoomAction, RoomActionField, RoomActionKind, RoomActionResult, RoomActionState,
};
use crate::services::github::wire::GitHubIssue;
use serde_json::{json, Value};
use std::future::Future;

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Recipient {
    pub node_id: i64,
    pub mesh_id: i64,
    pub name: String,
}

#[derive(Debug)]
pub enum Mutation {
    CreateIssue {
        mesh_id: i64,
        title: String,
        body: String,
        labels: Vec<String>,
    },
    CommentIssue {
        mesh_id: i64,
        issue_number: i64,
        body: String,
    },
    UpdateIssue {
        mesh_id: i64,
        issue_number: i64,
        state: Option<IssueChange>,
        add_labels: Vec<String>,
        remove_labels: Vec<String>,
    },
    MessageNodes {
        recipients: Vec<Recipient>,
        text: String,
    },
    SpawnNodes {
        mesh_id: i64,
        requests: Vec<SpawnInput>,
        open_issues: Vec<GitHubIssue>,
    },
    StartCircuitRun {
        mesh_id: i64,
        circuit_id: Option<i64>,
        prompt: String,
    },
    ControlCircuitRun {
        run_id: i64,
        name: String,
        action: RunControl,
    },
    StartReview {
        node_id: i64,
        name: String,
        max_rounds: i32,
        reviewer: Option<String>,
    },
    StopNodes {
        nodes: Vec<(i64, String)>,
        discard_worktree: bool,
    },
    ReconfigureReviewers {
        node_ids: Vec<i64>,
        provider_route: String,
        cross_mesh: bool,
    },
}

pub const NOT_ATTEMPTED: &str = "Not attempted: the task was cancelled";

#[derive(Debug)]
pub struct Approved(Mutation);

impl Approved {
    pub fn into_mutation(self) -> Mutation {
        self.0
    }
}

#[derive(Debug)]
pub struct Planned {
    pub card: RoomAction,
    pub mutation: Mutation,
}

#[derive(Debug, PartialEq)]
pub enum ToolOutcome {
    Done(Value),
    Declined(String),
    Failed(String),
}

pub trait Gate {
    fn publish(&self, card: &RoomAction) -> impl Future<Output = Result<(), String>> + Send;
    fn confirm(&self, description: String) -> impl Future<Output = Result<(), String>> + Send;
    fn cancelled(&self) -> bool;
}

pub fn card(
    kind: RoomActionKind,
    task_id: &str,
    summary: impl Into<String>,
    fields: Vec<(&str, String)>,
) -> RoomAction {
    RoomAction {
        kind,
        state: RoomActionState::Proposed,
        task_id: task_id.to_string(),
        summary: summary.into(),
        fields: fields
            .into_iter()
            .map(|(label, value)| RoomActionField {
                label: label.to_string(),
                value,
            })
            .collect(),
        results: Vec::new(),
        error: None,
    }
}

pub fn describe(card: &RoomAction) -> String {
    let mut lines = vec![card.summary.clone()];
    lines.extend(
        card.fields
            .iter()
            .map(|field| format!("{}: {}", field.label, field.value)),
    );
    lines.join("\n")
}

fn result_line(result: &RoomActionResult) -> String {
    let mut line = format!("- {}", result.label);
    if let Some(url) = &result.url {
        line.push_str(&format!(" — {url}"));
    }
    if let Some(note) = &result.note {
        line.push_str(&format!(" ({note})"));
    }
    if let Some(error) = &result.error {
        line.push_str(&format!(" — failed: {error}"));
    }
    line
}

pub fn card_text(card: &RoomAction) -> String {
    let heading = match card.state {
        RoomActionState::Proposed => return format!("Needs your confirmation: {}", describe(card)),
        RoomActionState::Running => return format!("Running: {}", card.summary),
        RoomActionState::Cancelled => {
            return format!("Cancelled, nothing was done: {}", card.summary)
        }
        RoomActionState::Succeeded => "Done",
        RoomActionState::Partial => "Partly done",
        RoomActionState::Failed => "Failed",
    };
    let mut lines = vec![format!("{heading}: {}", card.summary)];
    if let Some(error) = &card.error {
        lines.push(error.clone());
    }
    lines.extend(card.results.iter().map(result_line));
    lines.join("\n")
}

pub fn settle(results: &[RoomActionResult]) -> RoomActionState {
    let failed = results
        .iter()
        .filter(|result| result.error.is_some())
        .count();
    if failed == 0 {
        RoomActionState::Succeeded
    } else if failed == results.len() {
        RoomActionState::Failed
    } else {
        RoomActionState::Partial
    }
}

fn unseen(error: &str) -> String {
    format!("Nothing was done: the action could not be shown in the conversation ({error})")
}

pub async fn confirm_then<G, E, Fut>(gate: &G, planned: Planned, effect: E) -> ToolOutcome
where
    G: Gate,
    E: FnOnce(Approved) -> Fut,
    Fut: Future<Output = Result<Vec<RoomActionResult>, String>>,
{
    let Planned { mut card, mutation } = planned;
    if let Err(error) = gate.publish(&card).await {
        return ToolOutcome::Failed(unseen(&error));
    }
    let decision = gate.confirm(describe(&card)).await;
    let declined = match decision {
        Err(reason) => Some(reason),
        Ok(()) if gate.cancelled() => Some("Task cancelled".to_string()),
        Ok(()) => None,
    };
    if let Some(reason) = declined {
        card.state = RoomActionState::Cancelled;
        let _ = gate.publish(&card).await;
        return ToolOutcome::Declined(reason);
    }
    card.state = RoomActionState::Running;
    if let Err(error) = gate.publish(&card).await {
        card.state = RoomActionState::Failed;
        card.error = Some(unseen(&error));
        let _ = gate.publish(&card).await;
        return ToolOutcome::Failed(unseen(&error));
    }
    match effect(Approved(mutation)).await {
        Ok(results) => {
            let skipped = !results.is_empty()
                && results
                    .iter()
                    .all(|result| result.error.as_deref() == Some(NOT_ATTEMPTED));
            if skipped {
                card.state = RoomActionState::Cancelled;
                let _ = gate.publish(&card).await;
                return ToolOutcome::Declined("Task cancelled".to_string());
            }
            card.state = settle(&results);
            card.results = results;
            let recorded = gate.publish(&card).await;
            if card.state == RoomActionState::Failed {
                let errors: Vec<_> = card
                    .results
                    .iter()
                    .filter_map(|result| {
                        result
                            .error
                            .as_ref()
                            .map(|error| format!("{}: {error}", result.label))
                    })
                    .collect();
                return ToolOutcome::Failed(errors.join("; "));
            }
            let mut value = json!({
                "status": if card.state == RoomActionState::Partial { "partial" } else { "succeeded" },
                "results": card.results,
            });
            if let Err(error) = recorded {
                value["note"] = json!(format!(
                    "This result could not be recorded in the conversation ({error}); tell the user what happened."
                ));
            }
            ToolOutcome::Done(value)
        }
        Err(error) => {
            card.state = RoomActionState::Failed;
            card.error = Some(error.clone());
            let _ = gate.publish(&card).await;
            ToolOutcome::Failed(error)
        }
    }
}
