use std::collections::{BTreeSet, HashMap};
use std::sync::mpsc::{self, Receiver, RecvTimeoutError, Sender};
use std::sync::LazyLock;
use std::time::{Duration, Instant};

use tauri::AppHandle;
use tokio::sync::broadcast::{self, error::RecvError};

use crate::agent::session_lifecycle::{LifecycleChangedPayload, LifecycleKind};
use crate::db;
use crate::db::FinishedCircuitRun;
use crate::http::events::EventMsg;
use crate::models::{
    AgentNode, RoomCircuitRun, RoomEvent, RoomMessage, RoomMessageKind, RoomPullRequest,
    RoomPullRequestState, SessionStatus,
};
use crate::services::github::wire::GitHubPullRequest;
use crate::services::github::PullRequestMergeState;
use crate::services::mesh_room::{self, RoomError};
use crate::services::node_glance::{self, NodeGlance};
use crate::services::{relay, relay_rollup};

#[cfg(test)]
#[path = "mesh_room_activity_tests.rs"]
mod tests;

pub const ACTIVITY_BACKFILL_MS: i64 = 72 * 60 * 60 * 1000;

pub(crate) const PULL_REQUEST_FEEDS: [&str; 2] = ["open", "closed"];

const LOCAL_SWEEP_INTERVAL: Duration = Duration::from_secs(120);
const GITHUB_CHECK_SPACING: Duration = Duration::from_secs(60);
const GITHUB_SWEEP_INTERVAL: Duration = Duration::from_secs(600);
const TRANSCRIPT_SETTLE_DELAY: Duration = Duration::from_secs(5);
const CIRCUIT_RUN_SCAN_LIMIT: i64 = 100;
const MAX_CATCH_UP: usize = 8;
const MAX_CARD_LOOKUPS: usize = 5;
const SUBSTANTIVE_CHARS: usize = 120;
const FINDING_CHARS: usize = 40;

static FINDING: LazyLock<regex::Regex> = LazyLock::new(|| {
    regex::Regex::new(
        r"(?i)\b(found|spotted|root cause|turns out|fixed|fixing|the (issue|problem|bug|cause) (is|was))\b",
    )
    .expect("the finding pattern is valid")
});

pub(crate) fn is_substantive(text: &str) -> bool {
    let text = text.trim();
    if text.ends_with(':') {
        return false;
    }
    let chars = text.chars().count();
    chars >= SUBSTANTIVE_CHARS || (chars >= FINDING_CHARS && FINDING.is_match(text))
}

fn same_message(recorded: &str, said: &str) -> bool {
    recorded == said
        || recorded
            .strip_suffix('…')
            .is_some_and(|start| !start.is_empty() && said.starts_with(start))
}

pub(crate) trait RoomWriter {
    fn post(
        &self,
        mesh_id: i64,
        message: RoomMessage,
        replace: bool,
        drop_ids: Vec<String>,
    ) -> Result<(), RoomError>;
}

impl RoomWriter for AppHandle {
    fn post(
        &self,
        mesh_id: i64,
        message: RoomMessage,
        replace: bool,
        drop_ids: Vec<String>,
    ) -> Result<(), RoomError> {
        mesh_room::record(self, mesh_id, message, replace, drop_ids).map(|_| ())
    }
}

pub(crate) struct OpenPullRequest {
    pub number: i64,
    pub url: String,
    pub title: String,
    pub draft: bool,
}

pub(crate) struct ClosedPullRequest {
    pub number: i64,
    pub url: String,
    pub title: String,
    pub author: String,
    pub merged_at: Option<String>,
}

pub(crate) struct NodeBranch {
    pub node: AgentNode,
    pub branch: String,
    pub owner: Option<String>,
}

fn room_line(
    id: String,
    author: String,
    kind: RoomMessageKind,
    text: String,
    at: i64,
) -> RoomMessage {
    RoomMessage {
        id,
        author,
        kind,
        text,
        at,
        node_id: None,
        recipient: None,
        recipient_node_id: None,
        receipt: None,
        event: None,
        status: None,
        choices: None,
        request_key: None,
        pr: None,
        circuit: None,
        action: None,
    }
}

pub(crate) fn ledger_timestamp_ms(value: &str) -> Option<i64> {
    if let Ok(at) = chrono::DateTime::parse_from_rfc3339(value) {
        return Some(at.timestamp_millis());
    }
    chrono::NaiveDateTime::parse_from_str(value, "%Y-%m-%d %H:%M:%S")
        .ok()
        .map(|at| at.and_utc().timestamp_millis())
}

pub(crate) fn ends_turn(kind: LifecycleKind) -> bool {
    matches!(
        kind,
        LifecycleKind::TurnCompleted
            | LifecycleKind::InputRequired
            | LifecycleKind::PermissionRequested
            | LifecycleKind::QuestionRequested
            | LifecycleKind::BackgroundRunning
            | LifecycleKind::SessionExited
            | LifecycleKind::ProcessIdle
            | LifecycleKind::Error
    )
}

fn kind_name(kind: LifecycleKind) -> String {
    serde_json::to_value(kind)
        .ok()
        .and_then(|value| value.as_str().map(str::to_string))
        .unwrap_or_default()
}

fn status_label(event: &LifecycleChangedPayload) -> &'static str {
    match event.kind {
        LifecycleKind::BackgroundRunning => "Waiting for background work",
        LifecycleKind::QuestionRequested => "Needs an answer",
        LifecycleKind::PermissionRequested => "Needs permission",
        _ => match event.status {
            SessionStatus::Pending | SessionStatus::Spawning => "Starting…",
            SessionStatus::Running => "Running",
            SessionStatus::Idle => "Idle",
            SessionStatus::AwaitingInput => "Needs attention",
            SessionStatus::Error => "Error",
            SessionStatus::Lost => "Lost",
            SessionStatus::Suspended => "Suspended",
            SessionStatus::Completed => "PR opened",
            SessionStatus::Ready => "Ready",
            SessionStatus::Archived => "Archived",
        },
    }
}

pub(crate) fn status_message(
    node: &AgentNode,
    event: &LifecycleChangedPayload,
    now_ms: i64,
) -> RoomMessage {
    let status = event.status.to_db_str();
    let body = event
        .semantic_turn
        .as_ref()
        .map(|turn| turn.description.as_str())
        .filter(|text| !text.is_empty())
        .or_else(|| event.message.as_deref().filter(|text| !text.is_empty()))
        .map(str::to_string)
        .unwrap_or_else(|| status_label(event).to_string());
    let choices = event
        .request
        .as_ref()
        .map(|request| request.choices.clone())
        .unwrap_or_default();
    let text = std::iter::once(body)
        .chain(choices.iter().map(|choice| format!("- {choice}")))
        .collect::<Vec<_>>()
        .join("\n");
    let question = event.status == SessionStatus::AwaitingInput;
    let mut message = room_line(
        format!("status/{}/{}/{status}", node.id, event.timestamp),
        node.name.clone(),
        RoomMessageKind::Node,
        text,
        ledger_timestamp_ms(&event.timestamp).unwrap_or(now_ms),
    );
    message.node_id = Some(node.id);
    message.status = Some(status.to_string());
    message.event = Some(if question {
        RoomEvent::Question
    } else {
        RoomEvent::Status
    });
    if question {
        message.request_key = Some(format!("{}@{}", kind_name(event.kind), event.timestamp));
        if event.kind == LifecycleKind::QuestionRequested && !choices.is_empty() {
            message.choices = Some(choices);
        }
    }
    message
}

pub(crate) fn transcript_message(
    node: &AgentNode,
    glance: &NodeGlance,
    latest_text: Option<&str>,
    horizon_ms: Option<i64>,
) -> Option<RoomMessage> {
    if node.status == SessionStatus::Archived {
        return None;
    }
    let transcript = glance.transcript.as_ref()?;
    let preview = transcript
        .last_message
        .as_deref()
        .filter(|text| !text.is_empty())?;
    let said = transcript
        .said
        .last()
        .map(String::as_str)
        .filter(|full| same_message(preview, full))
        .unwrap_or(preview);
    if !transcript.message_after_prompt
        || latest_text.is_some_and(|recorded| same_message(recorded, said))
    {
        return None;
    }
    let at = transcript.updated_at_ms.unwrap_or(glance.observed_at_ms);
    if horizon_ms.is_some_and(|horizon| at < horizon) {
        return None;
    }
    let mut message = room_line(
        format!("transcript/{}/{at}", node.id),
        node.name.clone(),
        RoomMessageKind::Node,
        said.to_string(),
        at,
    );
    message.node_id = Some(node.id);
    message.event = Some(RoomEvent::Transcript);
    Some(message)
}

fn catch_up_messages(
    latest: &RoomMessage,
    said: &[String],
    recorded: Option<&str>,
) -> Vec<RoomMessage> {
    let Some((_, earlier)) = said.split_last().filter(|(last, _)| **last == latest.text) else {
        return Vec::new();
    };
    let unread = recorded
        .and_then(|text| earlier.iter().rposition(|said| same_message(text, said)))
        .map_or(0, |index| index + 1);
    let fresh: Vec<&String> = earlier[unread..]
        .iter()
        .filter(|text| is_substantive(text))
        .collect();
    let fresh = &fresh[fresh.len().saturating_sub(MAX_CATCH_UP)..];
    fresh
        .iter()
        .enumerate()
        .map(|(index, text)| {
            let at = latest.at - (fresh.len() - index) as i64;
            RoomMessage {
                id: format!("transcript/{}/{at}", latest.node_id.unwrap_or_default()),
                text: text.to_string(),
                at,
                ..latest.clone()
            }
        })
        .collect()
}

fn is_open_card(id: &str, number: i64) -> bool {
    let Some((node, pr)) = id.strip_prefix("pr/").and_then(|rest| rest.split_once('/')) else {
        return false;
    };
    !node.is_empty() && node.bytes().all(|byte| byte.is_ascii_digit()) && pr == number.to_string()
}

fn is_closed_card(id: &str, number: i64) -> bool {
    id == format!("pr-closed/{number}")
}

fn is_replaced_by_merge(id: &str, number: i64) -> bool {
    is_open_card(id, number) || is_closed_card(id, number)
}

pub(crate) fn open_pull_request_message(
    node: &AgentNode,
    pr: &OpenPullRequest,
    room: &[RoomMessage],
    now_ms: i64,
) -> Option<(RoomMessage, Vec<String>)> {
    let merged = format!("pr-merged/{}", pr.number);
    if room.iter().any(|message| message.id == merged) {
        return None;
    }
    let dropped: Vec<String> = room
        .iter()
        .filter(|message| is_closed_card(&message.id, pr.number))
        .map(|message| message.id.clone())
        .collect();
    let id = format!("pr/{}/{}", node.id, pr.number);
    let existing = room.iter().find(|message| message.id == id);
    if dropped.is_empty()
        && existing
            .and_then(|message| message.pr.as_ref())
            .is_some_and(|known| known.draft == Some(pr.draft) && known.title == pr.title)
    {
        return None;
    }
    let draft = if pr.draft { " (draft)" } else { "" };
    let mut message = room_line(
        id,
        node.name.clone(),
        RoomMessageKind::Node,
        format!(
            "Pull request #{} is open{draft}: {} — {}",
            pr.number, pr.title, pr.url
        ),
        existing.map_or(now_ms, |message| message.at),
    );
    message.node_id = Some(node.id);
    message.event = Some(RoomEvent::Pr);
    message.pr = Some(RoomPullRequest {
        number: pr.number,
        url: pr.url.clone(),
        title: pr.title.clone(),
        state: RoomPullRequestState::Open,
        draft: Some(pr.draft),
    });
    Some((message, dropped))
}

pub(crate) fn closed_pull_request_message(
    pr: &ClosedPullRequest,
    room: &[RoomMessage],
    observed_at_ms: i64,
) -> Option<(RoomMessage, Vec<String>)> {
    let merged = pr.merged_at.is_some();
    let is_replaced = if merged {
        is_replaced_by_merge
    } else {
        is_open_card
    };
    let opened = room
        .iter()
        .find(|message| message.node_id.is_some() && is_replaced(&message.id, pr.number));
    if !merged && opened.is_none() {
        return None;
    }
    let state = if merged {
        RoomPullRequestState::Merged
    } else {
        RoomPullRequestState::Closed
    };
    let id = format!("pr-{}/{}", state.as_str(), pr.number);
    let dropped: Vec<String> = room
        .iter()
        .filter(|message| is_replaced(&message.id, pr.number))
        .map(|message| message.id.clone())
        .collect();
    if dropped.is_empty() && room.iter().any(|message| message.id == id) {
        return None;
    }
    let author = opened.map_or_else(
        || {
            if pr.author.is_empty() {
                "GitHub".to_string()
            } else {
                pr.author.clone()
            }
        },
        |message| message.author.clone(),
    );
    let outcome = if merged {
        "merged"
    } else {
        "closed without merging"
    };
    let mut message = room_line(
        id,
        author,
        if opened.is_some() {
            RoomMessageKind::Node
        } else {
            RoomMessageKind::System
        },
        format!(
            "Pull request #{} {outcome}: {} — {}",
            pr.number, pr.title, pr.url
        ),
        pr.merged_at
            .as_deref()
            .and_then(ledger_timestamp_ms)
            .unwrap_or(observed_at_ms),
    );
    message.node_id = opened.and_then(|message| message.node_id);
    message.event = Some(RoomEvent::Pr);
    message.pr = Some(RoomPullRequest {
        number: pr.number,
        url: pr.url.clone(),
        title: pr.title.clone(),
        state,
        draft: None,
    });
    Some((message, dropped))
}

pub(crate) fn node_pull_request<'a>(
    branch: &str,
    owner: Option<&str>,
    open: &'a [GitHubPullRequest],
) -> Option<&'a GitHubPullRequest> {
    let owner = owner?;
    if branch.is_empty() {
        return None;
    }
    open.iter().find(|pr| {
        pr.head_ref == branch
            && (pr.head_repo_owner.is_empty() || pr.head_repo_owner.eq_ignore_ascii_case(owner))
    })
}

pub(crate) fn run_outcome(name: &str, outcome: &str, subject: Option<&str>) -> String {
    match subject {
        Some(subject) => format!("{name} {outcome}: {subject}"),
        None => format!("{name} {outcome}"),
    }
}

pub(crate) fn circuit_message(run: &FinishedCircuitRun, at: i64) -> RoomMessage {
    let outcome = match run.state.as_str() {
        "completed" => "finished",
        "cancelled" => "was cancelled",
        other => other,
    };
    let mut message = room_line(
        format!("circuit/{}/{}", run.run_id, run.state),
        "Circuits".to_string(),
        RoomMessageKind::System,
        run_outcome(&run.name, outcome, run.work.subject()),
        at,
    );
    message.event = Some(RoomEvent::Circuit);
    message.circuit = Some(RoomCircuitRun {
        run_id: run.run_id,
        name: run.name.clone(),
        state: run.state.clone(),
        subject: run.work.subject().map(str::to_string),
        last_step: run.last_step.clone().filter(|_| run.state != "completed"),
        node_id: run.work.node_id,
        node_name: run.work.node_name.clone(),
        duration_ms: ledger_timestamp_ms(&run.created_at)
            .map(|started| at - started)
            .filter(|duration| *duration >= 0),
    });
    message
}

fn post_new(
    writer: &dyn RoomWriter,
    mesh_id: i64,
    message: RoomMessage,
) -> Result<bool, RoomError> {
    if db::room_message(mesh_id, &message.id)
        .map_err(mesh_room::db_error)?
        .is_some()
    {
        return Ok(false);
    }
    writer.post(mesh_id, message, false, Vec::new())?;
    Ok(true)
}

pub(crate) fn record_lifecycle(
    writer: &dyn RoomWriter,
    event: &LifecycleChangedPayload,
    now_ms: i64,
) -> Result<Option<i64>, RoomError> {
    let node = match db::get_agent_node_by_id(event.session_id) {
        Ok(node) => node,
        Err(rusqlite::Error::QueryReturnedNoRows) => return Ok(None),
        Err(error) => return Err(mesh_room::db_error(error)),
    };
    post_new(writer, node.mesh_id, status_message(&node, event, now_ms))?;
    Ok(Some(node.mesh_id))
}

pub(crate) fn record_transcript(
    writer: &dyn RoomWriter,
    node: &AgentNode,
    glance: &NodeGlance,
    horizon_ms: Option<i64>,
) -> Result<bool, RoomError> {
    let latest =
        db::latest_room_message_with_prefix(node.mesh_id, &format!("transcript/{}/", node.id))
            .map_err(mesh_room::db_error)?;
    let recorded = latest.as_ref().map(|message| message.text.as_str());
    let Some(message) = transcript_message(node, glance, recorded, horizon_ms) else {
        return Ok(false);
    };
    let said = glance
        .transcript
        .as_ref()
        .map_or(&[][..], |transcript| transcript.said.as_slice());
    for earlier in catch_up_messages(&message, said, recorded) {
        post_new(writer, node.mesh_id, earlier)?;
    }
    post_new(writer, node.mesh_id, message)
}

pub(crate) fn post_open_pull_request(
    writer: &dyn RoomWriter,
    node: &AgentNode,
    pr: &OpenPullRequest,
    room: &mut Vec<RoomMessage>,
    now_ms: i64,
) -> Result<bool, RoomError> {
    let Some((message, dropped)) = open_pull_request_message(node, pr, room, now_ms) else {
        return Ok(false);
    };
    writer.post(node.mesh_id, message.clone(), true, dropped.clone())?;
    room.retain(|known| known.id != message.id && !dropped.contains(&known.id));
    room.push(message);
    Ok(true)
}

pub(crate) fn post_closed_pull_request(
    writer: &dyn RoomWriter,
    mesh_id: i64,
    pr: &ClosedPullRequest,
    room: &mut Vec<RoomMessage>,
    observed_at_ms: i64,
) -> Result<bool, RoomError> {
    let Some((message, dropped)) = closed_pull_request_message(pr, room, observed_at_ms) else {
        return Ok(false);
    };
    writer.post(mesh_id, message.clone(), false, dropped.clone())?;
    room.retain(|known| known.id != message.id && !dropped.contains(&known.id));
    room.push(message);
    Ok(true)
}

pub(crate) fn record_pull_requests(
    writer: &dyn RoomWriter,
    mesh_id: i64,
    branches: &[NodeBranch],
    open: &[GitHubPullRequest],
    closed: &[GitHubPullRequest],
    lookup_cursor: &mut Option<i64>,
    lookup: impl FnMut(i64) -> Result<PullRequestMergeState, String>,
    now_ms: i64,
) -> Result<(), RoomError> {
    let horizon = now_ms - ACTIVITY_BACKFILL_MS;
    let mut room = db::list_room_messages(mesh_id).map_err(mesh_room::db_error)?;
    for candidate in branches {
        if candidate.node.mesh_id != mesh_id || candidate.node.status == SessionStatus::Archived {
            continue;
        }
        let Some(pr) = node_pull_request(&candidate.branch, candidate.owner.as_deref(), open)
        else {
            continue;
        };
        if closed.iter().any(|listed| listed.number == pr.number)
            && room
                .iter()
                .any(|message| is_closed_card(&message.id, pr.number))
        {
            continue;
        }
        let opened = OpenPullRequest {
            number: pr.number,
            url: pr.url.clone(),
            title: pr.title.clone(),
            draft: pr.draft,
        };
        post_open_pull_request(writer, &candidate.node, &opened, &mut room, now_ms)?;
    }
    for pr in closed {
        if let Some(merged_at) = pr.merged_at.as_deref() {
            if ledger_timestamp_ms(merged_at).is_none_or(|at| at < horizon)
                && !room
                    .iter()
                    .any(|message| is_replaced_by_merge(&message.id, pr.number))
            {
                continue;
            }
        }
        let summary = ClosedPullRequest {
            number: pr.number,
            url: pr.url.clone(),
            title: pr.title.clone(),
            author: pr.author.clone(),
            merged_at: pr.merged_at.clone(),
        };
        post_closed_pull_request(writer, mesh_id, &summary, &mut room, now_ms)?;
    }
    settle_unlisted_cards(
        writer,
        mesh_id,
        open,
        closed,
        &mut room,
        lookup_cursor,
        lookup,
        now_ms,
    )
}

#[allow(clippy::too_many_arguments)]
fn settle_unlisted_cards(
    writer: &dyn RoomWriter,
    mesh_id: i64,
    open: &[GitHubPullRequest],
    closed: &[GitHubPullRequest],
    room: &mut Vec<RoomMessage>,
    lookup_cursor: &mut Option<i64>,
    mut lookup: impl FnMut(i64) -> Result<PullRequestMergeState, String>,
    now_ms: i64,
) -> Result<(), RoomError> {
    let mut unlisted: Vec<RoomPullRequest> = Vec::new();
    for message in room.iter().filter(|message| message.node_id.is_some()) {
        let Some(pr) = &message.pr else {
            continue;
        };
        if is_open_card(&message.id, pr.number)
            && !open.iter().any(|listed| listed.number == pr.number)
            && !closed.iter().any(|listed| listed.number == pr.number)
            && !unlisted.iter().any(|known| known.number == pr.number)
        {
            unlisted.push(pr.clone());
        }
    }
    unlisted.sort_by_key(|pr| pr.number);
    let total = unlisted.len();
    if total == 0 {
        return Ok(());
    }
    let start = lookup_cursor
        .and_then(|last| unlisted.iter().position(|pr| pr.number > last))
        .unwrap_or(0);
    for offset in 0..total.min(MAX_CARD_LOOKUPS) {
        let pr = unlisted[(start + offset) % total].clone();
        *lookup_cursor = Some(pr.number);
        let found = match lookup(pr.number) {
            Ok(found) => found,
            Err(error) => {
                tracing::debug!(mesh_id, pr_number = pr.number, %error, "Mesh Channel could not look up a pull request");
                continue;
            }
        };
        if found.state != "closed" {
            continue;
        }
        let summary = ClosedPullRequest {
            number: pr.number,
            url: pr.url,
            title: pr.title,
            author: String::new(),
            merged_at: found.merged_at,
        };
        post_closed_pull_request(writer, mesh_id, &summary, room, now_ms)?;
    }
    Ok(())
}

fn record_finished_run(
    writer: &dyn RoomWriter,
    run: &FinishedCircuitRun,
    horizon_ms: Option<i64>,
) -> Result<bool, RoomError> {
    let Some(at) = ledger_timestamp_ms(&run.updated_at) else {
        return Ok(false);
    };
    if horizon_ms.is_some_and(|horizon| at < horizon) {
        return Ok(false);
    }
    let known =
        db::room_message(run.mesh_id, &circuit_message(run, at).id).map_err(mesh_room::db_error)?;
    let unnamed = known
        .as_ref()
        .and_then(|message| message.circuit.as_ref())
        .is_some_and(|circuit| circuit.subject.is_none());
    if known.is_some() && !unnamed {
        return Ok(false);
    }
    let mut run = run.clone();
    if let (None, Some(node_id)) = (&run.work.title, run.work.node_id) {
        run.work.title =
            db::latest_pull_request_title(run.mesh_id, node_id).map_err(mesh_room::db_error)?;
    }
    if unnamed && run.work.subject().is_none() {
        return Ok(false);
    }
    writer.post(run.mesh_id, circuit_message(&run, at), unnamed, Vec::new())?;
    Ok(true)
}

pub(crate) fn record_circuit_run(
    writer: &dyn RoomWriter,
    run_id: i64,
    horizon_ms: Option<i64>,
) -> Result<bool, RoomError> {
    match db::finished_circuit_run(run_id).map_err(mesh_room::db_error)? {
        Some(run) => record_finished_run(writer, &run, horizon_ms),
        None => Ok(false),
    }
}

pub(crate) fn record_mesh_circuit_runs(
    writer: &dyn RoomWriter,
    mesh_id: i64,
    horizon_ms: i64,
) -> Result<(), RoomError> {
    for run in db::recent_finished_circuit_runs(mesh_id, CIRCUIT_RUN_SCAN_LIMIT)
        .map_err(mesh_room::db_error)?
    {
        record_finished_run(writer, &run, Some(horizon_ms))?;
    }
    Ok(())
}

pub(crate) struct GithubSchedule {
    spacing: Duration,
    sweep: Duration,
    last_sweep: Option<Instant>,
    checked: HashMap<i64, Instant>,
    wanted: BTreeSet<i64>,
}

impl GithubSchedule {
    pub(crate) fn new(spacing: Duration, sweep: Duration) -> Self {
        Self {
            spacing,
            sweep,
            last_sweep: None,
            checked: HashMap::new(),
            wanted: BTreeSet::new(),
        }
    }

    pub(crate) fn want(&mut self, mesh_id: i64) {
        self.wanted.insert(mesh_id);
    }

    pub(crate) fn take_due(
        &mut self,
        now: Instant,
        sweep_meshes: &dyn Fn() -> Vec<i64>,
    ) -> Vec<i64> {
        if self
            .last_sweep
            .is_none_or(|at| now.saturating_duration_since(at) >= self.sweep)
        {
            self.last_sweep = Some(now);
            self.wanted.extend(sweep_meshes());
        }
        let due: Vec<i64> = self
            .wanted
            .iter()
            .copied()
            .filter(|mesh_id| {
                self.checked
                    .get(mesh_id)
                    .is_none_or(|at| now.saturating_duration_since(*at) >= self.spacing)
            })
            .collect();
        for mesh_id in &due {
            self.wanted.remove(mesh_id);
            self.checked.insert(*mesh_id, now);
        }
        due
    }

    pub(crate) fn next_wake(&self, now: Instant) -> Duration {
        let sweep = self.last_sweep.map_or(Duration::ZERO, |at| {
            (at + self.sweep).saturating_duration_since(now)
        });
        self.wanted
            .iter()
            .map(|mesh_id| {
                self.checked.get(mesh_id).map_or(Duration::ZERO, |at| {
                    (*at + self.spacing).saturating_duration_since(now)
                })
            })
            .fold(sweep, Duration::min)
    }
}

enum Work {
    Lifecycle(Box<LifecycleChangedPayload>),
    CircuitRun(i64),
    Sweep,
}

fn now_ms() -> i64 {
    chrono::Utc::now().timestamp_millis()
}

pub fn start(app: AppHandle) {
    let (work, work_queue) = mpsc::channel::<Work>();
    let (github, github_queue) = mpsc::channel::<i64>();
    let events = crate::http::events::subscribe();
    let local = app.clone();
    if let Err(error) = std::thread::Builder::new()
        .name("mesh-room-activity".to_string())
        .spawn(move || run_local(&local, work_queue, github))
    {
        tracing::error!(%error, "Mesh Channel activity recorder could not start");
        return;
    }
    if let Err(error) = std::thread::Builder::new()
        .name("mesh-room-github".to_string())
        .spawn(move || run_github(&app, github_queue))
    {
        tracing::error!(%error, "Mesh Channel pull request recorder could not start");
    }
    tauri::async_runtime::spawn(forward_events(events, work));
}

async fn forward_events(mut events: broadcast::Receiver<EventMsg>, work: Sender<Work>) {
    loop {
        let next = match events.recv().await {
            Ok(EventMsg::LifecycleChanged(payload)) => Work::Lifecycle(payload),
            Ok(EventMsg::CircuitRunUpdated {
                run_id: Some(run_id),
            }) => Work::CircuitRun(run_id),
            Ok(_) => continue,
            Err(RecvError::Lagged(_)) => Work::Sweep,
            Err(RecvError::Closed) => break,
        };
        if work.send(next).is_err() {
            break;
        }
    }
}

fn run_local(app: &AppHandle, queue: Receiver<Work>, github: Sender<i64>) {
    let mut next_sweep = Instant::now();
    let mut full_sweep = true;
    let mut settling: Vec<(Instant, i64)> = Vec::new();
    loop {
        let now = Instant::now();
        if now >= next_sweep {
            sweep_local(app, full_sweep);
            full_sweep = false;
            next_sweep = Instant::now() + LOCAL_SWEEP_INTERVAL;
        }
        let (ready, waiting): (Vec<_>, Vec<_>) =
            settling.into_iter().partition(|(due, _)| *due <= now);
        settling = waiting;
        for (_, node_id) in ready {
            read_transcript(app, node_id, None);
        }
        let wake = settling
            .iter()
            .map(|(due, _)| *due)
            .fold(next_sweep, Instant::min);
        match queue.recv_timeout(wake.saturating_duration_since(Instant::now())) {
            Ok(Work::Lifecycle(event)) => {
                relay_rollup::tracker().saw_lifecycle(
                    event.session_id,
                    event.kind,
                    ledger_timestamp_ms(&event.timestamp).unwrap_or_else(now_ms),
                );
                match record_lifecycle(app, &event, now_ms()) {
                    Ok(Some(mesh_id)) if ends_turn(event.kind) => {
                        read_transcript(app, event.session_id, None);
                        settling.push((Instant::now() + TRANSCRIPT_SETTLE_DELAY, event.session_id));
                        let _ = github.send(mesh_id);
                    }
                    Ok(_) => {}
                    Err(error) => {
                        tracing::warn!(node_id = event.session_id, %error, "Mesh Channel could not record a status change")
                    }
                }
                relay::rollup_changed(app);
            }
            Ok(Work::CircuitRun(run_id)) => {
                if let Err(error) = record_circuit_run(app, run_id, None) {
                    tracing::warn!(run_id, %error, "Mesh Channel could not record a Circuit Run");
                }
                match relay::observe_circuit_run(run_id, now_ms()) {
                    Ok(changed) => relay::announce(app, &changed),
                    Err(error) => {
                        tracing::warn!(run_id, %error, "Relay could not record a paused Circuit Run")
                    }
                }
                relay::rollup_changed(app);
            }
            Ok(Work::Sweep) => {
                full_sweep = true;
                next_sweep = Instant::now();
            }
            Err(RecvTimeoutError::Timeout) => {}
            Err(RecvTimeoutError::Disconnected) => break,
        }
    }
}

fn read_transcript(writer: &dyn RoomWriter, node_id: i64, horizon_ms: Option<i64>) {
    let Ok(node) = db::get_agent_node_by_id(node_id) else {
        return;
    };
    let Ok(glance) = node_glance::read_blocking(node_id) else {
        return;
    };
    if let Some(at) = glance
        .transcript
        .as_ref()
        .and_then(|transcript| transcript.updated_at_ms)
    {
        relay_rollup::tracker().saw_activity(node_id, at);
    }
    if let Err(error) = record_transcript(writer, &node, &glance, horizon_ms) {
        tracing::warn!(node_id, %error, "Mesh Channel could not record what a node said");
    }
}

pub(crate) fn sweep_scope(
    nodes: &[AgentNode],
    live_run_meshes: &[i64],
    all_meshes: &[i64],
    full: bool,
) -> Vec<i64> {
    if full {
        return all_meshes.to_vec();
    }
    relay_rollup::active_mesh_ids(nodes, live_run_meshes)
}

fn read_or_warn<T: Default, E: std::fmt::Display>(what: &str, read: Result<T, E>) -> T {
    read.unwrap_or_else(|error| {
        tracing::warn!(%error, "Relay sweep could not read {what}");
        T::default()
    })
}

fn settle_relay(app: &AppHandle, nodes: &[AgentNode]) {
    let node_ids: Vec<i64> = nodes.iter().map(|node| node.id).collect();
    relay_rollup::tracker().keep_only(&node_ids);
    let paused = read_or_warn("paused Circuit Runs", db::paused_circuit_runs());
    let mut changed = Vec::new();
    for run in paused {
        match relay::observe_circuit_run(run.run_id, now_ms()) {
            Ok(promoted) => changed.extend(promoted),
            Err(error) => {
                tracing::warn!(run_id = run.run_id, %error, "Relay could not record a paused Circuit Run")
            }
        }
    }
    match relay::reconcile(nodes, now_ms()) {
        Ok(resolved) => changed.extend(resolved),
        Err(error) => tracing::warn!(%error, "Relay could not settle resolved cards"),
    }
    relay::announce(app, &changed);
    relay::rollup_changed(app);
}

fn sweep_local(app: &AppHandle, full: bool) {
    let horizon = now_ms() - ACTIVITY_BACKFILL_MS;
    let live_runs = read_or_warn(
        "Meshes with live Circuit Runs",
        db::meshes_with_live_circuit_runs(),
    );
    let all_meshes: Vec<i64> = match db::list_meshes() {
        Ok(meshes) => meshes.into_iter().map(|mesh| mesh.id).collect(),
        Err(error) => {
            tracing::warn!(%error, "Mesh Channel could not list meshes to backfill");
            return;
        }
    };
    match db::list_agent_nodes() {
        Ok(nodes) => {
            let scope = sweep_scope(&nodes, &live_runs, &all_meshes, full);
            for node in nodes.iter().filter(|node| scope.contains(&node.mesh_id)) {
                if let Some(event) = node
                    .lifecycle
                    .as_ref()
                    .filter(|event| event.status == node.status)
                {
                    if let Err(error) =
                        post_new(app, node.mesh_id, status_message(node, event, now_ms()))
                    {
                        tracing::warn!(node_id = node.id, %error, "Mesh Channel could not record a status change");
                    }
                }
                read_transcript(app, node.id, Some(horizon));
            }
            for mesh_id in &scope {
                if let Err(error) = record_mesh_circuit_runs(app, *mesh_id, horizon) {
                    tracing::warn!(mesh_id, %error, "Mesh Channel could not record Circuit Runs");
                }
            }
            settle_relay(app, &nodes);
        }
        Err(error) => tracing::warn!(%error, "Mesh Channel could not list nodes to backfill"),
    }
}

pub(crate) fn github_sweep_scope(nodes: &[AgentNode], with_open_cards: &[i64]) -> Vec<i64> {
    let mut meshes: BTreeSet<i64> = nodes
        .iter()
        .filter(|node| relay_rollup::is_live(node.status))
        .map(|node| node.mesh_id)
        .collect();
    meshes.extend(with_open_cards.iter().copied());
    meshes.into_iter().collect()
}

fn github_sweep_meshes() -> Vec<i64> {
    github_sweep_scope(
        &read_or_warn("Agent Nodes", db::list_agent_nodes()),
        &read_or_warn(
            "Meshes with open pull request cards",
            db::meshes_with_open_pull_request_cards(),
        ),
    )
}

fn run_github(app: &AppHandle, queue: Receiver<i64>) {
    let mut schedule = GithubSchedule::new(GITHUB_CHECK_SPACING, GITHUB_SWEEP_INTERVAL);
    let mut lookup_cursors: HashMap<i64, Option<i64>> = HashMap::new();
    loop {
        for mesh_id in schedule.take_due(Instant::now(), &github_sweep_meshes) {
            let cursor = lookup_cursors.entry(mesh_id).or_default();
            if let Err(error) = check_mesh_pull_requests(app, mesh_id, cursor) {
                tracing::debug!(mesh_id, %error, "Mesh Channel skipped a pull request check");
            }
        }
        match queue.recv_timeout(schedule.next_wake(Instant::now())) {
            Ok(mesh_id) => schedule.want(mesh_id),
            Err(RecvTimeoutError::Timeout) => {}
            Err(RecvTimeoutError::Disconnected) => break,
        }
    }
}

fn cloud_node_branch(node: AgentNode, (owner, repo): (String, String)) -> Option<NodeBranch> {
    use crate::services::claude_cloud::pull_requests;
    let session = pull_requests::cloud_session_of(&node)?;
    let client = crate::services::github::GitHubClient::new().ok()?;
    let pr = pull_requests::find_open_pr_of_session(&client, &owner, &repo, session)
        .map_err(|error| tracing::debug!(%error, "Mesh Channel skipped a cloud node"))
        .ok()??;
    Some(NodeBranch {
        node,
        branch: pr.head_ref,
        owner: Some(owner),
    })
}

fn check_mesh_pull_requests(
    writer: &dyn RoomWriter,
    mesh_id: i64,
    lookup_cursor: &mut Option<i64>,
) -> Result<(), String> {
    use crate::services::github::{feeds, repository};
    let [open, closed] = PULL_REQUEST_FEEDS.map(|state| {
        feeds::get_repo_pulls_blocking(mesh_id, state.to_string(), None).map(|feed| feed.items)
    });
    let (open, closed) = (open?, closed?);
    let branches: Vec<NodeBranch> = db::list_agent_nodes_by_mesh(mesh_id)
        .map_err(|error| error.to_string())?
        .into_iter()
        .filter(|node| node.status != SessionStatus::Archived)
        .filter_map(|node| {
            let info = repository::repo_info(&crate::env::node_git_path(&node).host_path).ok()?;
            if crate::agent::provider::resolve_node_provider(&node)
                .adapter()
                .descriptor()
                .remote_session
            {
                return cloud_node_branch(node, info.owner_repo?);
            }
            Some(NodeBranch {
                owner: info.owner_repo.map(|(owner, _)| owner),
                branch: info.branch,
                node,
            })
        })
        .collect();
    let mut pr_lookup = feeds::PullRequestStateLookup::new(mesh_id);
    record_pull_requests(
        writer,
        mesh_id,
        &branches,
        &open,
        &closed,
        lookup_cursor,
        |number| pr_lookup.get(number),
        now_ms(),
    )
    .map_err(String::from)
}
