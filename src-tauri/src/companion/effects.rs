use super::actions::{card, Approved, Gate, Mutation, Planned, Recipient};
use super::tools::{IssueChange, RunControl, SpawnInput, SpawnLedger, Tool};
use super::CompanionState;
use crate::blocking::run_blocking;
use crate::db;
use crate::models::{RoomAction, RoomActionKind, RoomActionResult};
use crate::services::github::repository::resolve_github_owner_repo;
use crate::services::github::{GitHubClient, GitHubError};
use tauri::AppHandle;
use tokio::sync::watch;

pub const ISSUE_TITLE_MAX_BYTES: usize = 256;
pub const ISSUE_BODY_MAX_BYTES: usize = 32_000;
pub const ISSUE_LABELS_MAX: usize = 10;
pub const MESSAGE_MAX_BYTES: usize = 16_000;
pub const TARGETS_MAX: usize = 10;
const REVIEW_ROUNDS: i32 = 3;
pub const STALE_TARGET: &str = "Skipped: this node no longer exists";

pub enum Plan {
    Read(Tool),
    Act(Box<Planned>),
}

fn bounded(text: &str, what: &str, limit: usize) -> Result<String, String> {
    let text = text.trim();
    if text.is_empty() || text.len() > limit {
        return Err(format!("{what} must be between 1 and {limit} bytes"));
    }
    Ok(text.to_string())
}

fn plural(count: usize, one: &str) -> String {
    if count == 1 {
        format!("1 {one}")
    } else {
        format!("{count} {one}s")
    }
}

fn distinct(node_ids: &[i64]) -> Result<(), String> {
    let unique: std::collections::HashSet<_> = node_ids.iter().collect();
    if node_ids.is_empty() || node_ids.len() > TARGETS_MAX || unique.len() != node_ids.len() {
        return Err(format!(
            "Choose between 1 and {TARGETS_MAX} different nodes"
        ));
    }
    Ok(())
}

fn label_names(labels: &[String]) -> Result<Vec<String>, String> {
    let labels: Vec<String> = labels
        .iter()
        .map(|label| label.trim().to_string())
        .filter(|label| !label.is_empty())
        .collect();
    if labels.len() > ISSUE_LABELS_MAX {
        return Err(format!(
            "An issue change takes at most {ISSUE_LABELS_MAX} labels"
        ));
    }
    Ok(labels)
}

impl RunControl {
    fn verb(self) -> &'static str {
        match self {
            RunControl::Pause => "Pause",
            RunControl::Resume => "Resume",
            RunControl::Cancel => "Cancel",
            RunControl::StartNow => "Start now",
        }
    }

    fn effect(self) -> &'static str {
        match self {
            RunControl::Pause => "Its current steps finish and no new step starts.",
            RunControl::Resume => "It returns to the Mesh's queue.",
            RunControl::Cancel => "It stops for good and the agents it started are closed.",
            RunControl::StartNow => "It starts even when the Mesh is at its run limit.",
        }
    }

    fn applies_to(self, state: &str) -> bool {
        match self {
            RunControl::Pause => state == "running",
            RunControl::Resume => state == "paused",
            RunControl::StartNow => state == "pending",
            RunControl::Cancel => matches!(state, "pending" | "running" | "paused"),
        }
    }
}

pub(super) fn controllable_run(
    run_id: i64,
    action: RunControl,
) -> Result<db::CircuitRunState, String> {
    let run = db::circuit_run_state(run_id)
        .map_err(|e| e.to_string())?
        .ok_or_else(|| format!("Circuit Run {run_id} no longer exists"))?;
    if action.applies_to(&run.state) {
        return Ok(run);
    }
    Err(format!(
        "{} does not apply: Circuit Run {run_id} is {}",
        action.verb(),
        run.state
    ))
}

pub(super) fn reviewable(node_id: i64) -> Result<(), String> {
    match db::live_run_for_source(node_id).map_err(|e| e.to_string())? {
        Some(run_id) => Err(format!(
            "Agent Node {node_id} already has live Circuit Run {run_id}, so no new review can start"
        )),
        None => Ok(()),
    }
}

async fn mesh_field(mesh_id: i64, cross_mesh: bool) -> Result<Vec<(&'static str, String)>, String> {
    if !cross_mesh {
        return Ok(Vec::new());
    }
    run_blocking("companion_card_mesh", move || {
        db::get_mesh_by_id(mesh_id)
            .map(|mesh| vec![("Mesh", mesh.name)])
            .map_err(|e| e.to_string())
    })
    .await
}

fn repository_label(mesh_id: i64) -> Result<String, String> {
    let mesh = db::get_mesh_by_id(mesh_id).map_err(|error| error.to_string())?;
    Ok(resolve_github_owner_repo(&mesh)
        .map(|(owner, repo)| format!("{owner}/{repo}"))
        .unwrap_or_else(|_| "this Mesh's repository".to_string()))
}

fn act(card: RoomAction, mutation: Mutation) -> Result<Plan, String> {
    Ok(Plan::Act(Box::new(Planned { card, mutation })))
}

pub(crate) fn target_label(node: &crate::models::AgentNode, cross_mesh: bool) -> String {
    if !cross_mesh {
        return node.name.clone();
    }
    let mesh = db::get_mesh_by_id(node.mesh_id)
        .map(|mesh| mesh.name)
        .unwrap_or_else(|_| format!("Mesh {}", node.mesh_id));
    format!("{mesh} / {}", node.name)
}

pub async fn plan_for(
    call: Tool,
    task_id: &str,
    spawns: &SpawnLedger,
    limit: u32,
    cross_mesh: bool,
) -> Result<Plan, String> {
    match call {
        Tool::CreateGithubIssue {
            mesh_id,
            title,
            body,
            labels,
        } => {
            let title = bounded(&title, "An issue title", ISSUE_TITLE_MAX_BYTES)?;
            let body = bounded(&body, "An issue body", ISSUE_BODY_MAX_BYTES)?;
            let labels = label_names(&labels.unwrap_or_default())?;
            let repository =
                run_blocking("companion_repository", move || repository_label(mesh_id)).await?;
            let mut fields = vec![("Title", title.clone()), ("Body", body.clone())];
            if !labels.is_empty() {
                fields.push(("Labels", labels.join(", ")));
            }
            act(
                card(
                    RoomActionKind::CreateIssue,
                    task_id,
                    format!("Create a GitHub issue in {repository}"),
                    fields,
                ),
                Mutation::CreateIssue {
                    mesh_id,
                    title,
                    body,
                    labels,
                },
            )
        }
        Tool::CommentOnGithubIssue {
            mesh_id,
            issue_number,
            body,
        } => {
            if issue_number < 1 {
                return Err("Name the issue to comment on by its number".into());
            }
            let body = bounded(&body, "A comment", ISSUE_BODY_MAX_BYTES)?;
            let repository =
                run_blocking("companion_repository", move || repository_label(mesh_id)).await?;
            act(
                card(
                    RoomActionKind::CommentIssue,
                    task_id,
                    format!("Comment on issue #{issue_number} in {repository}"),
                    vec![("Comment", body.clone())],
                ),
                Mutation::CommentIssue {
                    mesh_id,
                    issue_number,
                    body,
                },
            )
        }
        Tool::UpdateGithubIssue {
            mesh_id,
            issue_number,
            state,
            add_labels,
            remove_labels,
        } => {
            if issue_number < 1 {
                return Err("Name the issue to change by its number".into());
            }
            let add_labels = label_names(&add_labels)?;
            let remove_labels = label_names(&remove_labels)?;
            if state.is_none() && add_labels.is_empty() && remove_labels.is_empty() {
                return Err("Say what should change: state, add_labels or remove_labels".into());
            }
            if let Some(both) = add_labels.iter().find(|label| {
                remove_labels
                    .iter()
                    .any(|gone| gone.eq_ignore_ascii_case(label))
            }) {
                return Err(format!("{both} is in both add_labels and remove_labels"));
            }
            let repository =
                run_blocking("companion_repository", move || repository_label(mesh_id)).await?;
            let mut fields = Vec::new();
            if let Some(state) = state {
                let change = match state {
                    IssueChange::Open => "Reopen the issue",
                    IssueChange::Closed => "Close the issue",
                };
                fields.push(("State", change.to_string()));
            }
            if !add_labels.is_empty() {
                fields.push(("Add labels", add_labels.join(", ")));
            }
            if !remove_labels.is_empty() {
                fields.push(("Remove labels", remove_labels.join(", ")));
            }
            act(
                card(
                    RoomActionKind::UpdateIssue,
                    task_id,
                    format!("Change issue #{issue_number} in {repository}"),
                    fields,
                ),
                Mutation::UpdateIssue {
                    mesh_id,
                    issue_number,
                    state,
                    add_labels,
                    remove_labels,
                },
            )
        }
        Tool::ControlCircuitRun {
            mesh_id,
            run_id,
            action,
        } => {
            let run = run_blocking("companion_circuit_target", move || {
                db::circuit_run_state(run_id).map_err(|e| e.to_string())
            })
            .await?
            .filter(|run| run.mesh_id == mesh_id)
            .ok_or("That Circuit Run does not belong to this Mesh")?;
            run_blocking("companion_circuit_control", move || {
                controllable_run(run_id, action)
            })
            .await?;
            let mut fields = mesh_field(mesh_id, cross_mesh).await?;
            fields.extend([
                ("Circuit", run.name.clone()),
                ("Current state", run.state),
                ("Effect", action.effect().to_string()),
            ]);
            act(
                card(
                    RoomActionKind::ControlCircuitRun,
                    task_id,
                    format!("{} Circuit Run {run_id}", action.verb()),
                    fields,
                ),
                Mutation::ControlCircuitRun {
                    run_id,
                    name: run.name,
                    action,
                },
            )
        }
        Tool::StartReview {
            node_id,
            max_rounds,
            reviewer,
        } => {
            let max_rounds = max_rounds.unwrap_or(REVIEW_ROUNDS);
            if !(1..=10).contains(&max_rounds) {
                return Err("Review rounds must be between 1 and 10".into());
            }
            let name = run_blocking("companion_review_target", move || {
                reviewable(node_id)?;
                db::get_agent_node_by_id(node_id)
                    .map(|node| target_label(&node, cross_mesh))
                    .map_err(|e| e.to_string())
            })
            .await?;
            let reviewer = reviewer
                .map(|route| route.trim().to_string())
                .filter(|route| !route.is_empty());
            act(
                card(
                    RoomActionKind::StartReview,
                    task_id,
                    format!("Start a review of {name}"),
                    vec![
                        (
                            "Reviewer",
                            reviewer
                                .clone()
                                .unwrap_or_else(|| "the default reviewer".to_string()),
                        ),
                        ("Rounds", format!("at most {max_rounds}")),
                    ],
                ),
                Mutation::StartReview {
                    node_id,
                    name,
                    max_rounds,
                    reviewer,
                },
            )
        }
        Tool::MessageNodes { node_ids, text } => {
            distinct(&node_ids)?;
            let text = bounded(&text, "A message", MESSAGE_MAX_BYTES)?;
            let recipients = run_blocking("companion_recipients", move || {
                node_ids
                    .iter()
                    .map(|id| {
                        let node = db::get_agent_node_by_id(*id).map_err(|e| e.to_string())?;
                        if crate::agent::provider::resolve_node_provider(&node)
                            == crate::models::Provider::Terminal
                        {
                            return Err(format!(
                                "{} is a plain terminal. Choose an Agent Node to receive the message.",
                                node.name
                            ));
                        }
                        Ok(Recipient {
                            node_id: node.id,
                            mesh_id: node.mesh_id,
                            name: target_label(&node, cross_mesh),
                        })
                    })
                    .collect::<Result<Vec<_>, String>>()
            })
            .await?;
            let names: Vec<_> = recipients.iter().map(|r| r.name.clone()).collect();
            act(
                card(
                    RoomActionKind::MessageNodes,
                    task_id,
                    format!("Send a message to {}", plural(recipients.len(), "node")),
                    vec![("Recipients", names.join(", ")), ("Message", text.clone())],
                ),
                Mutation::MessageNodes { recipients, text },
            )
        }
        Tool::SpawnWorktreeNodes { mesh_id, requests } => {
            for request in &requests {
                if request.issue_number.is_some() == request.initial_prompt.is_some()
                    || request
                        .initial_prompt
                        .as_ref()
                        .is_some_and(|p| p.trim().is_empty() || p.len() > MESSAGE_MAX_BYTES)
                {
                    return Err("Each spawn needs either one issue number or an initial prompt (1-16000 bytes)".into());
                }
            }
            spawns.check(&requests, limit)?;
            let open_issues = if requests.iter().any(|r| r.issue_number.is_some()) {
                run_blocking("companion_open_issues", move || {
                    crate::services::github::feeds::get_repo_issues_blocking(mesh_id)
                })
                .await?
                .items
            } else {
                Vec::new()
            };
            let configurations = if requests.iter().any(|r| r.launch_config_id.is_some()) {
                run_blocking("companion_launch_names", crate::preferences::load)
                    .await?
                    .spawn_configurations
            } else {
                Vec::new()
            };
            let mut fields: Vec<(&str, String)> = mesh_field(mesh_id, cross_mesh).await?;
            let labels: Vec<String> = (1..=requests.len()).map(|n| format!("Node {n}")).collect();
            for (request, label) in requests.iter().zip(&labels) {
                let work = match (request.issue_number, &request.initial_prompt) {
                    (Some(number), _) => {
                        let title = open_issues
                            .iter()
                            .find(|issue| issue.number == number)
                            .map(|issue| issue.title.clone())
                            .ok_or_else(|| {
                                format!("Issue #{number} is not in the current open issue list")
                            })?;
                        format!("Issue #{number}: {title}")
                    }
                    (None, prompt) => prompt.clone().unwrap_or_default(),
                };
                let launch = match &request.launch_config_id {
                    Some(id) => configurations
                        .iter()
                        .find(|configuration| &configuration.id == id)
                        .map_or_else(|| id.clone(), |configuration| configuration.name.clone()),
                    None => "the Mesh's default Launch Configuration".to_string(),
                };
                fields.push((label.as_str(), format!("{work}\nStarts with {launch}")));
            }
            act(
                card(
                    RoomActionKind::SpawnNodes,
                    task_id,
                    format!("Start {}", plural(requests.len(), "Worktree Node")),
                    fields,
                ),
                Mutation::SpawnNodes {
                    mesh_id,
                    requests,
                    open_issues,
                },
            )
        }
        Tool::StartCircuitRun {
            mesh_id,
            circuit_id,
            prompt,
        } => {
            let prompt = bounded(&prompt, "A Circuit Run prompt", MESSAGE_MAX_BYTES)?;
            let circuit = run_blocking("companion_circuit", move || {
                let Some(id) = circuit_id else {
                    return Ok("This Mesh's issue review Circuit".to_string());
                };
                crate::services::circuit_control::list_circuits(mesh_id)
                    .map_err(|error| error.to_string())?
                    .into_iter()
                    .find(|circuit| circuit.id == id)
                    .map(|circuit| circuit.name)
                    .ok_or_else(|| "That Circuit does not belong to this Mesh".to_string())
            })
            .await?;
            let mut fields = mesh_field(mesh_id, cross_mesh).await?;
            fields.extend([("Circuit", circuit), ("Prompt", prompt.clone())]);
            act(
                card(
                    RoomActionKind::StartCircuitRun,
                    task_id,
                    "Start a Circuit Run",
                    fields,
                ),
                Mutation::StartCircuitRun {
                    mesh_id,
                    circuit_id,
                    prompt,
                },
            )
        }
        Tool::TerminateNodes {
            node_ids,
            discard_worktree,
        } => {
            distinct(&node_ids)?;
            let targets = node_ids.clone();
            let found = run_blocking("companion_termination_targets", move || {
                targets
                    .iter()
                    .map(|id| db::get_agent_node_by_id(*id).map_err(|e| e.to_string()))
                    .collect::<Result<Vec<_>, _>>()
            })
            .await?;
            let (names, nodes): (Vec<_>, Vec<_>) =
                run_blocking("companion_termination_labels", move || {
                    Ok(found
                        .iter()
                        .map(|node| {
                            let label = target_label(node, cross_mesh);
                            (
                                format!("{}: {label} ({})", node.id, node.path),
                                (node.id, label),
                            )
                        })
                        .unzip())
                })
                .await?;
            let worktrees = if discard_worktree {
                "DELETE their worktrees and uncommitted files."
            } else {
                "Retain worktrees and files."
            };
            act(
                card(
                    RoomActionKind::StopNodes,
                    task_id,
                    format!("Stop {}", plural(node_ids.len(), "node")),
                    vec![
                        ("Nodes", names.join("\n")),
                        ("Worktrees", worktrees.to_string()),
                    ],
                ),
                Mutation::StopNodes {
                    nodes,
                    discard_worktree,
                },
            )
        }
        Tool::BulkReconfigureReviewers {
            node_ids,
            provider_route,
        } => {
            distinct(&node_ids)?;
            let targets = node_ids.clone();
            let names = run_blocking("companion_reviewer_targets", move || {
                targets
                    .iter()
                    .map(|id| {
                        db::get_agent_node_by_id(*id)
                            .map(|node| format!("{}: {}", node.id, target_label(&node, cross_mesh)))
                            .map_err(|e| e.to_string())
                    })
                    .collect::<Result<Vec<_>, _>>()
            })
            .await?;
            act(
                card(
                    RoomActionKind::ReconfigureReviewers,
                    task_id,
                    format!(
                        "Change unstarted reviewers for {}",
                        plural(node_ids.len(), "node")
                    ),
                    vec![
                        ("Nodes", names.join("\n")),
                        ("Reviewer", provider_route.clone()),
                        (
                            "Note",
                            "A node whose reviewers already started is skipped and reported; the others still change."
                                .to_string(),
                        ),
                    ],
                ),
                Mutation::ReconfigureReviewers {
                    node_ids,
                    provider_route,
                    cross_mesh,
                },
            )
        }
        read @ (Tool::GetFleetOverview
        | Tool::ListNodes { .. }
        | Tool::InspectNode { .. }
        | Tool::GetNodeChanges { .. }
        | Tool::GetNodeOverlap { .. }
        | Tool::ListGithubIssues { .. }
        | Tool::ListGithubPrs { .. }
        | Tool::GetGithubIssue { .. }
        | Tool::GetGithubPr { .. }
        | Tool::GetCircuitSummary { .. }
        | Tool::GetMachineLoad
        | Tool::GetUsageLimits
        | Tool::ReadResult { .. }
        | Tool::GetRoomReport { .. }
        | Tool::NavigateUi { .. }) => Ok(Plan::Read(read)),
    }
}

pub struct TaskGate<'a> {
    pub app: &'a AppHandle,
    pub state: &'a CompanionState,
    pub id: &'a str,
    pub mesh_id: Option<i64>,
    pub index: usize,
    pub cancel: &'a watch::Receiver<bool>,
    pub at: i64,
}

impl Gate for TaskGate<'_> {
    async fn publish(&self, card: &RoomAction) -> Result<(), String> {
        let surfaced = match self.mesh_id {
            None => self.state.surface_in_relay(self.id),
            Some(_) => None,
        };
        let in_relay = self.mesh_id.is_none()
            || self
                .state
                .snapshot()
                .is_some_and(|task| task.id == self.id && task.relay);
        let app = self.app.clone();
        let (id, index, at, mesh_id) = (self.id.to_string(), self.index, self.at, self.mesh_id);
        let card = card.clone();
        let recorded = run_blocking("companion_action_card", move || {
            if let Some(task) = surfaced {
                crate::services::relay::record_companion_task(&app, &task).map_err(String::from)?;
            }
            if let Some(mesh_id) = mesh_id {
                let message = crate::services::mesh_room::action_message(&id, index, at, &card);
                crate::services::mesh_room::record(&app, mesh_id, message, true, Vec::new())
                    .map_err(String::from)?;
            }
            if in_relay {
                crate::services::relay::record_action(&app, &id, index, at, mesh_id, &card)
                    .map_err(String::from)?;
            }
            Ok(())
        })
        .await;
        if let Err(error) = &recorded {
            tracing::warn!(%error, "Companion's action card could not be recorded");
        }
        recorded
    }

    async fn confirm(&self, description: String) -> Result<(), String> {
        self.state.confirm(self.app, self.id, description).await
    }

    fn cancelled(&self) -> bool {
        *self.cancel.borrow()
    }
}

pub struct Performer<'a> {
    pub app: &'a AppHandle,
    pub state: &'a CompanionState,
    pub id: &'a str,
    pub cancel: &'a watch::Receiver<bool>,
    pub limit: u32,
}

fn done(label: impl Into<String>) -> RoomActionResult {
    RoomActionResult {
        label: label.into(),
        ..Default::default()
    }
}

pub(crate) async fn stale_target(node_id: i64, label: &str) -> Option<RoomActionResult> {
    let exists = run_blocking("companion_target_exists", move || {
        Ok(db::get_agent_node_by_id(node_id).is_ok())
    })
    .await
    .unwrap_or(true);
    (!exists).then(|| RoomActionResult {
        label: label.to_string(),
        error: Some(STALE_TARGET.to_string()),
        ..Default::default()
    })
}

fn not_attempted(label: impl Into<String>, node_id: Option<i64>) -> RoomActionResult {
    RoomActionResult {
        label: label.into(),
        node_id,
        error: Some(super::actions::NOT_ATTEMPTED.to_string()),
        ..Default::default()
    }
}

fn excerpt(text: &str) -> String {
    let line = text.lines().next().unwrap_or_default();
    if line.chars().count() <= 60 {
        return line.to_string();
    }
    format!("{}…", line.chars().take(59).collect::<String>())
}

impl Performer<'_> {
    fn cancelled(&self) -> bool {
        *self.cancel.borrow()
    }

    pub async fn perform(
        &self,
        approved: Approved,
        spawns: &mut SpawnLedger,
    ) -> Result<Vec<RoomActionResult>, String> {
        match approved.into_mutation() {
            Mutation::CreateIssue {
                mesh_id,
                title,
                body,
                labels,
            } => {
                run_blocking("companion_create_issue", move || {
                    let mesh = db::get_mesh_by_id(mesh_id).map_err(|e| e.to_string())?;
                    let (owner, repo) = resolve_github_owner_repo(&mesh)?;
                    let issue = GitHubClient::new()
                        .and_then(|client| {
                            client.create_issue(&owner, &repo, &title, &body, &labels)
                        })
                        .map_err(|e| e.to_string())?;
                    Ok(vec![match issue {
                        Some(issue) => RoomActionResult {
                            url: Some(issue.html_url),
                            ..done(format!("Issue #{}: {title}", issue.number))
                        },
                        None => RoomActionResult {
                            url: Some(format!("https://github.com/{owner}/{repo}/issues")),
                            note: Some(
                                "Created, but GitHub's reply did not include its number"
                                    .to_string(),
                            ),
                            ..done(format!("Issue: {title}"))
                        },
                    }])
                })
                .await
            }
            Mutation::CommentIssue {
                mesh_id,
                issue_number,
                body,
            } => {
                run_blocking("companion_comment_issue", move || {
                    let mesh = db::get_mesh_by_id(mesh_id).map_err(|e| e.to_string())?;
                    let (owner, repo) = resolve_github_owner_repo(&mesh)?;
                    let url = GitHubClient::new()
                        .and_then(|client| {
                            client.post_issue_comment(&owner, &repo, issue_number, &body)
                        })
                        .map_err(|e| e.to_string())?
                        .unwrap_or_else(|| {
                            format!("https://github.com/{owner}/{repo}/issues/{issue_number}")
                        });
                    Ok(vec![RoomActionResult {
                        url: Some(url),
                        ..done(format!("Comment on issue #{issue_number}"))
                    }])
                })
                .await
            }
            Mutation::UpdateIssue {
                mesh_id,
                issue_number,
                state,
                add_labels,
                remove_labels,
            } => {
                run_blocking("companion_update_issue", move || {
                    let mesh = db::get_mesh_by_id(mesh_id).map_err(|e| e.to_string())?;
                    let (owner, repo) = resolve_github_owner_repo(&mesh)?;
                    let client = GitHubClient::new().map_err(|e| e.to_string())?;
                    let url = format!("https://github.com/{owner}/{repo}/issues/{issue_number}");
                    if client
                        .is_pull_request(&owner, &repo, issue_number)
                        .map_err(|e| e.to_string())?
                    {
                        return Err(format!(
                            "#{issue_number} is a pull request; Companion changes issues only"
                        ));
                    }
                    let line = |label: String, outcome: Result<(), GitHubError>| RoomActionResult {
                        url: Some(url.clone()),
                        error: outcome.err().map(|error| error.to_string()),
                        ..done(label)
                    };
                    let mut results = Vec::new();
                    for label in add_labels {
                        let outcome = client.add_issue_label(&owner, &repo, issue_number, &label);
                        results.push(line(format!("Add label {label}"), outcome));
                    }
                    for label in remove_labels {
                        let outcome =
                            client.remove_issue_label_checked(&owner, &repo, issue_number, &label);
                        results.push(line(format!("Remove label {label}"), outcome));
                    }
                    if let Some(state) = state {
                        let open = state == IssueChange::Open;
                        let outcome = client.set_issue_state(&owner, &repo, issue_number, open);
                        let label = if open { "Reopen" } else { "Close" };
                        results.push(line(format!("{label} issue #{issue_number}"), outcome));
                    }
                    Ok(results)
                })
                .await
            }
            Mutation::ControlCircuitRun {
                run_id,
                name,
                action,
            } => {
                let app = self.app.clone();
                run_blocking("companion_circuit_control", move || {
                    use crate::services::circuit_control as control;
                    controllable_run(run_id, action)?;
                    let app = Some(&app);
                    match action {
                        RunControl::Pause => control::pause_run(app, run_id),
                        RunControl::Resume => control::resume_run(app, run_id),
                        RunControl::Cancel => control::cancel_run(app, run_id),
                        RunControl::StartNow => control::start_run_now(app, run_id),
                    }
                    .map_err(|e| e.to_string())?;
                    let state = db::circuit_run_state(run_id).ok().flatten();
                    Ok(vec![RoomActionResult {
                        note: state.map(|run| format!("now {}", run.state)),
                        ..done(format!("{name}, run {run_id}"))
                    }])
                })
                .await
            }
            Mutation::StartReview {
                node_id,
                name,
                max_rounds,
                reviewer,
            } => {
                let app = self.app.clone();
                run_blocking("companion_start_review", move || {
                    reviewable(node_id)?;
                    let store = crate::preferences::default_store();
                    let run_id = crate::services::circuit_control::start_review(
                        store.as_ref(),
                        Some(&app),
                        node_id,
                        None,
                        max_rounds,
                        reviewer,
                        None,
                    )?;
                    Ok(vec![RoomActionResult {
                        node_id: Some(node_id),
                        note: Some(format!("Circuit Run {run_id}")),
                        ..done(format!("Review of {name}"))
                    }])
                })
                .await
            }
            Mutation::MessageNodes { recipients, text } => {
                let mut results = Vec::new();
                for recipient in recipients {
                    if self.cancelled() {
                        results.push(not_attempted(recipient.name, Some(recipient.node_id)));
                        continue;
                    }
                    if let Some(skipped) = stale_target(recipient.node_id, &recipient.name).await {
                        results.push(skipped);
                        continue;
                    }
                    let delivered = crate::services::mesh_room::deliver_from_companion(
                        self.app,
                        recipient.mesh_id,
                        recipient.node_id,
                        &text,
                    )
                    .await;
                    let (note, error) = match delivered {
                        Ok(receipt) => (receipt, None),
                        Err(error) => (None, Some(error)),
                    };
                    results.push(RoomActionResult {
                        label: recipient.name,
                        node_id: Some(recipient.node_id),
                        note,
                        error,
                        ..Default::default()
                    });
                }
                Ok(results)
            }
            Mutation::SpawnNodes {
                mesh_id,
                requests,
                open_issues,
            } => {
                let prepared = spawns.admit(requests, self.limit, &open_issues)?;
                let count = prepared.len();
                let mut results = Vec::new();
                for (request, title) in prepared {
                    let label = spawn_label(&request);
                    if self.cancelled() {
                        results.push(not_attempted(label, None));
                        continue;
                    }
                    self.state
                        .update(self.app, self.id, "companion://step", |t| {
                            t.steps
                                .push(format!("Spawning node {} of {count}", results.len() + 1))
                        });
                    let result =
                        match super::tools::spawn_issue(self.app, mesh_id, request, title).await {
                            Ok(node) => RoomActionResult {
                                node_id: Some(node.id),
                                note: Some(label),
                                ..done(node.name)
                            },
                            Err(error) => RoomActionResult {
                                error: Some(error),
                                ..done(label)
                            },
                        };
                    results.push(result);
                }
                Ok(results)
            }
            Mutation::StartCircuitRun {
                mesh_id,
                circuit_id,
                prompt,
            } => {
                let app = self.app.clone();
                run_blocking("companion_circuit_run", move || {
                    let preferences = crate::preferences::load()?;
                    let run = crate::services::circuit_control::queue_prompt(
                        Some(&app),
                        mesh_id,
                        &prompt,
                        circuit_id,
                        &preferences,
                    )?;
                    Ok(vec![RoomActionResult {
                        note: Some(run.state),
                        ..done(
                            crate::db::circuit_run_state(run.id)
                                .ok()
                                .flatten()
                                .map_or_else(|| "Circuit Run".to_string(), |run| run.name),
                        )
                    }])
                })
                .await
            }
            Mutation::StopNodes {
                nodes,
                discard_worktree,
            } => {
                let mut results = Vec::new();
                for (node_id, label) in nodes {
                    if self.cancelled() {
                        results.push(not_attempted(label, Some(node_id)));
                        continue;
                    }
                    if let Some(skipped) = stale_target(node_id, &label).await {
                        results.push(skipped);
                        continue;
                    }
                    let outcome = if discard_worktree {
                        crate::commands::agent_node::delete_agent_node(
                            node_id,
                            Some(true),
                            self.app.clone(),
                        )
                        .await
                    } else {
                        crate::agent::process::kill_agent(node_id).await
                    };
                    results.push(RoomActionResult {
                        node_id: (!discard_worktree).then_some(node_id),
                        note: outcome.is_ok().then(|| {
                            if discard_worktree {
                                "stopped and worktree deleted"
                            } else {
                                "stopped"
                            }
                            .to_string()
                        }),
                        error: outcome.err(),
                        ..done(label)
                    });
                }
                Ok(results)
            }
            Mutation::ReconfigureReviewers {
                node_ids,
                provider_route,
                cross_mesh,
            } => {
                let mut results = Vec::new();
                for node_id in node_ids {
                    if self.cancelled() {
                        results.push(not_attempted(format!("Node {node_id}"), Some(node_id)));
                        continue;
                    }
                    let route = provider_route.clone();
                    let outcome = run_blocking("companion_reconfigure_reviewers", move || {
                        let Ok(node) = db::get_agent_node_by_id(node_id) else {
                            return Ok((format!("Node {node_id}"), Some(STALE_TARGET.to_string())));
                        };
                        let label = target_label(&node, cross_mesh);
                        let error =
                            crate::db::circuit::review_configuration::reconfigure_reviewers(
                                &[node_id],
                                &route,
                            )
                            .err()
                            .map(|error| error.to_string());
                        Ok((label, error))
                    })
                    .await;
                    let (label, error) = match outcome {
                        Ok(outcome) => outcome,
                        Err(error) => (format!("Node {node_id}"), Some(error)),
                    };
                    results.push(RoomActionResult {
                        node_id: Some(node_id),
                        note: error
                            .is_none()
                            .then(|| format!("reviewers now use {provider_route}")),
                        error,
                        ..done(label)
                    });
                }
                Ok(results)
            }
        }
    }
}

fn spawn_label(request: &SpawnInput) -> String {
    match (request.issue_number, &request.initial_prompt) {
        (Some(number), _) => format!("Issue #{number}"),
        (None, prompt) => excerpt(prompt.as_deref().unwrap_or_default()),
    }
}
