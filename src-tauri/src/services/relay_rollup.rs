use std::collections::HashMap;
use std::sync::{Mutex, OnceLock};

use serde_json::json;

use crate::agent::session_lifecycle::{LifecycleKind, NO_TURN_STARTED};
use crate::db;
use crate::db::relay::{CircuitRunState, LastWord, LiveCircuitRun};
use crate::models::{
    AgentNode, FleetRollup, RelayDigest, RelayDigestLine, RelayMessage, RollupCard, RollupFinish,
    RollupMesh, RollupNode, RollupSignal, RollupWork, RollupWorkKind, RoomEvent, RoomMessage,
    SessionStatus,
};
use crate::services::mesh_room::{db_error, RoomError};
use crate::services::mesh_room_activity::{ledger_timestamp_ms, run_outcome};
use crate::services::mesh_room_report::{self, event_of};
use crate::services::relay::promoted_id;

#[cfg(test)]
#[path = "relay_rollup_tests.rs"]
mod tests;

pub const STALL_AFTER_MS: i64 = 20 * 60 * 1000;
pub const ERROR_LOOP_THRESHOLD: u32 = 3;
pub const DIGEST_WINDOW_MS: i64 = 24 * 60 * 60 * 1000;

const DIGEST_TEXT_CHARS: usize = 280;
const BASELINE_MILESTONES: usize = 30;
const BASELINE_MAX_BYTES: usize = 60_000;

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub(crate) struct NodeActivity {
    pub last_activity_ms: i64,
    pub errors: u32,
}

#[derive(Default)]
pub(crate) struct ActivityTracker(Mutex<HashMap<i64, NodeActivity>>);

impl ActivityTracker {
    pub(crate) fn saw_lifecycle(&self, node_id: i64, kind: LifecycleKind, at_ms: i64) {
        let mut seen = self.0.lock().unwrap();
        let activity = seen.entry(node_id).or_default();
        activity.last_activity_ms = activity.last_activity_ms.max(at_ms);
        match kind {
            LifecycleKind::Error => activity.errors += 1,
            LifecycleKind::TurnCompleted | LifecycleKind::WorkResumed => activity.errors = 0,
            _ => {}
        }
    }

    pub(crate) fn saw_activity(&self, node_id: i64, at_ms: i64) {
        let mut seen = self.0.lock().unwrap();
        let activity = seen.entry(node_id).or_default();
        activity.last_activity_ms = activity.last_activity_ms.max(at_ms);
    }

    pub(crate) fn keep_only(&self, node_ids: &[i64]) {
        self.0
            .lock()
            .unwrap()
            .retain(|node_id, _| node_ids.contains(node_id));
    }

    fn of(&self, node_id: i64) -> NodeActivity {
        self.0
            .lock()
            .unwrap()
            .get(&node_id)
            .copied()
            .unwrap_or_default()
    }
}

pub(crate) fn tracker() -> &'static ActivityTracker {
    static TRACKER: OnceLock<ActivityTracker> = OnceLock::new();
    TRACKER.get_or_init(ActivityTracker::default)
}

pub fn is_live(status: SessionStatus) -> bool {
    matches!(
        status,
        SessionStatus::Pending
            | SessionStatus::Spawning
            | SessionStatus::Running
            | SessionStatus::AwaitingInput
    )
}

pub fn active_mesh_ids(nodes: &[AgentNode], live_run_meshes: &[i64]) -> Vec<i64> {
    let mut active: Vec<i64> = nodes
        .iter()
        .filter(|node| is_live(node.status))
        .map(|node| node.mesh_id)
        .chain(live_run_meshes.iter().copied())
        .collect();
    active.sort_unstable();
    active.dedup();
    active
}

#[derive(Debug, Default)]
pub(crate) struct RollupInputs {
    pub meshes: Vec<(i64, String)>,
    pub nodes: Vec<AgentNode>,
    pub paused_runs: Vec<CircuitRunState>,
    pub live_runs: Vec<LiveCircuitRun>,
    pub live_run_meshes: Vec<i64>,
    pub live_run_nodes: Vec<i64>,
    pub last_words: HashMap<i64, LastWord>,
    pub unread: HashMap<i64, u32>,
    pub relay_unread: u32,
}

fn event_text(node: &AgentNode) -> Option<String> {
    let event = node.lifecycle.as_ref()?;
    event
        .semantic_turn
        .as_ref()
        .map(|turn| turn.description.clone())
        .filter(|text| !text.is_empty())
        .or_else(|| event.message.clone().filter(|text| !text.is_empty()))
}

fn needs_you_card(node: &AgentNode, mesh_name: &str, now_ms: i64) -> RollupCard {
    let event = node.lifecycle.as_ref();
    let signal = match node.waiting_on() {
        Some(LifecycleKind::QuestionRequested) => RollupSignal::Question,
        Some(LifecycleKind::PermissionRequested) => RollupSignal::Permission,
        _ => RollupSignal::Input,
    };
    let text = event_text(node).unwrap_or_else(|| {
        match signal {
            RollupSignal::Question => "Needs an answer",
            RollupSignal::Permission => "Needs permission",
            _ => "Needs attention",
        }
        .to_string()
    });
    let choices = event
        .filter(|event| event.kind == LifecycleKind::QuestionRequested)
        .and_then(|event| event.request.as_ref())
        .map(|request| request.choices.clone())
        .unwrap_or_default();
    RollupCard {
        key: format!("needs-you/{}", node.id),
        mesh_id: node.mesh_id,
        mesh_name: mesh_name.to_string(),
        node_id: Some(node.id),
        node_name: node.name.clone(),
        run_id: None,
        signal,
        text,
        choices,
        since_ms: status_since(node).unwrap_or(now_ms),
    }
}

fn node_work(node: &AgentNode, mesh_name: &str, now_ms: i64) -> RollupWork {
    let text = node
        .lifecycle
        .as_ref()
        .and_then(|event| event.semantic_turn.as_ref())
        .map(|turn| turn.description.clone())
        .unwrap_or_default();
    RollupWork {
        key: format!("node/{}", node.id),
        kind: RollupWorkKind::Node,
        mesh_id: node.mesh_id,
        mesh_name: mesh_name.to_string(),
        node_id: Some(node.id),
        run_id: None,
        name: node.name.clone(),
        status: node.status.to_db_str().to_string(),
        text,
        since_ms: status_since(node).unwrap_or(now_ms),
    }
}

fn finish(node: &AgentNode, mesh_name: &str, said: Option<&LastWord>) -> Option<RollupFinish> {
    let failed = matches!(node.status, SessionStatus::Error | SessionStatus::Lost);
    let stopped = matches!(
        node.status,
        SessionStatus::Ready
            | SessionStatus::Completed
            | SessionStatus::Idle
            | SessionStatus::Suspended
    );
    if node.provider == "terminal" || !(failed || stopped) {
        return None;
    }
    let turn_ended = node
        .lifecycle
        .as_ref()
        .filter(|event| {
            event.kind == LifecycleKind::TurnCompleted
                && event.message.as_deref() != Some(NO_TURN_STARTED)
        })
        .and_then(|event| ledger_timestamp_ms(&event.timestamp));
    let since_ms = if failed {
        status_since(node)?
    } else {
        turn_ended.max(said.map(|word| word.at))?
    };
    let text = if failed {
        event_text(node).unwrap_or_else(|| "The session ended with an error".to_string())
    } else {
        said.map(|word| word.text.clone())
            .or_else(|| event_text(node))
            .unwrap_or_else(|| "Finished its turn".to_string())
    };
    Some(RollupFinish {
        key: format!("finished/{}", node.id),
        mesh_id: node.mesh_id,
        mesh_name: mesh_name.to_string(),
        node_id: node.id,
        name: node.name.clone(),
        status: node.status.to_db_str().to_string(),
        text,
        message_id: said
            .filter(|_| !failed)
            .map(|word| promoted_id(node.mesh_id, &word.message_id)),
        since_ms,
    })
}

fn run_work(run: &LiveCircuitRun, mesh_name: String, now_ms: i64) -> RollupWork {
    let step = run
        .last_step
        .as_deref()
        .map(|step| format!("at step {}", step.replace('_', " ")));
    let text = [run.work.subject().map(str::to_string), step]
        .into_iter()
        .flatten()
        .collect::<Vec<_>>()
        .join(", ");
    RollupWork {
        key: format!("run/{}", run.run_id),
        kind: RollupWorkKind::CircuitRun,
        mesh_id: run.mesh_id,
        mesh_name,
        node_id: None,
        run_id: Some(run.run_id),
        name: run.name.clone(),
        status: run.state.clone(),
        text,
        since_ms: ledger_timestamp_ms(&run.created_at).unwrap_or(now_ms),
    }
}

fn status_since(node: &AgentNode) -> Option<i64> {
    node.status_changed_at
        .map(|at| at.timestamp_millis())
        .or_else(|| {
            node.lifecycle
                .as_ref()
                .and_then(|event| ledger_timestamp_ms(&event.timestamp))
        })
}

fn minutes(ms: i64) -> i64 {
    (ms / 60_000).max(1)
}

fn stalled_card(
    node: &AgentNode,
    mesh_name: &str,
    activity: NodeActivity,
    now_ms: i64,
) -> Option<RollupCard> {
    let card = |signal, text: String, since_ms| RollupCard {
        key: format!("stalled/{}", node.id),
        mesh_id: node.mesh_id,
        mesh_name: mesh_name.to_string(),
        node_id: Some(node.id),
        node_name: node.name.clone(),
        run_id: None,
        signal,
        text,
        choices: Vec::new(),
        since_ms,
    };
    let last = activity
        .last_activity_ms
        .max(status_since(node).unwrap_or_default());
    if activity.errors >= ERROR_LOOP_THRESHOLD
        && matches!(node.status, SessionStatus::Running | SessionStatus::Error)
    {
        return Some(card(
            RollupSignal::ErrorLoop,
            format!(
                "{} errors in a row without a finished turn",
                activity.errors
            ),
            last,
        ));
    }
    if node.status != SessionStatus::Running || last == 0 || now_ms - last < STALL_AFTER_MS {
        return None;
    }
    Some(card(
        RollupSignal::Quiet,
        format!(
            "Running with no turn, transcript or status change for {} min",
            minutes(now_ms - last)
        ),
        last,
    ))
}

pub(crate) fn project(
    inputs: &RollupInputs,
    tracker: &ActivityTracker,
    now_ms: i64,
) -> FleetRollup {
    let name_of = |mesh_id: i64| {
        inputs
            .meshes
            .iter()
            .find(|(id, _)| *id == mesh_id)
            .map_or_else(|| format!("Mesh {mesh_id}"), |(_, name)| name.clone())
    };
    let active_ids = active_mesh_ids(&inputs.nodes, &inputs.live_run_meshes);
    let mut rollup = FleetRollup {
        generated_at: now_ms,
        relay_unread: inputs.relay_unread,
        ..FleetRollup::default()
    };
    for node in &inputs.nodes {
        let mesh_name = name_of(node.mesh_id);
        if node.status == SessionStatus::AwaitingInput {
            rollup
                .needs_you
                .push(needs_you_card(node, &mesh_name, now_ms));
        } else if let Some(card) = stalled_card(node, &mesh_name, tracker.of(node.id), now_ms) {
            rollup.stalled.push(card);
        }
        if matches!(
            node.status,
            SessionStatus::Spawning | SessionStatus::Running
        ) {
            rollup.working.push(node_work(node, &mesh_name, now_ms));
        }
        if !inputs.live_run_nodes.contains(&node.id) {
            rollup
                .finished
                .extend(finish(node, &mesh_name, inputs.last_words.get(&node.id)));
        }
    }
    for run in &inputs.live_runs {
        if run.state != "paused" {
            rollup
                .working
                .push(run_work(run, name_of(run.mesh_id), now_ms));
        }
    }
    rollup.working.sort_by_key(|work| work.since_ms);
    rollup
        .finished
        .sort_by_key(|finish| std::cmp::Reverse(finish.since_ms));
    for run in &inputs.paused_runs {
        rollup.needs_you.push(RollupCard {
            key: format!("blocked/run/{}", run.run_id),
            mesh_id: run.mesh_id,
            mesh_name: name_of(run.mesh_id),
            node_id: None,
            node_name: run.name.clone(),
            run_id: Some(run.run_id),
            signal: RollupSignal::Blocked,
            text: run_outcome("Paused", "and waiting for you", run.work.subject()),
            choices: Vec::new(),
            since_ms: ledger_timestamp_ms(&run.updated_at).unwrap_or(now_ms),
        });
    }
    rollup.needs_you.sort_by_key(|card| card.since_ms);
    rollup.stalled.sort_by_key(|card| card.since_ms);
    for (mesh_id, name) in &inputs.meshes {
        let mesh = RollupMesh {
            mesh_id: *mesh_id,
            name: name.clone(),
            nodes: inputs
                .nodes
                .iter()
                .filter(|node| node.mesh_id == *mesh_id)
                .map(|node| RollupNode {
                    node_id: node.id,
                    name: node.name.clone(),
                    status: node.status.to_db_str().to_string(),
                })
                .collect(),
            unread: inputs.unread.get(mesh_id).copied().unwrap_or_default(),
        };
        if active_ids.contains(mesh_id) {
            rollup.active.push(mesh);
        } else {
            rollup.idle.push(mesh);
        }
    }
    rollup
}

pub(crate) fn inputs() -> Result<RollupInputs, RoomError> {
    let nodes = db::list_agent_nodes().map_err(db_error)?;
    let stopped: Vec<(i64, i64)> = nodes
        .iter()
        .filter(|node| {
            !is_live(node.status)
                && !matches!(
                    node.status,
                    SessionStatus::Archived | SessionStatus::Error | SessionStatus::Lost
                )
                && node.provider != "terminal"
        })
        .map(|node| (node.mesh_id, node.id))
        .collect();
    Ok(RollupInputs {
        meshes: db::list_meshes()
            .map_err(db_error)?
            .into_iter()
            .map(|mesh| (mesh.id, mesh.name))
            .collect(),
        nodes,
        last_words: db::last_words(&stopped).map_err(db_error)?,
        live_run_nodes: db::live_circuit_run_nodes().map_err(db_error)?,
        paused_runs: db::paused_circuit_runs().map_err(db_error)?,
        live_runs: db::live_circuit_runs().map_err(db_error)?,
        live_run_meshes: db::meshes_with_live_circuit_runs().map_err(db_error)?,
        unread: db::channel_unread_counts()
            .map_err(db_error)?
            .into_iter()
            .map(|(mesh_id, unread, _)| (mesh_id, unread))
            .collect(),
        relay_unread: db::relay_unread_count().map_err(db_error)?,
    })
}

pub fn rollup(now_ms: i64) -> Result<FleetRollup, RoomError> {
    Ok(project(&inputs()?, tracker(), now_ms))
}

fn clipped(text: &str) -> String {
    if text.chars().count() <= DIGEST_TEXT_CHARS {
        return text.to_string();
    }
    format!(
        "{}…",
        text.chars().take(DIGEST_TEXT_CHARS - 1).collect::<String>()
    )
}

fn digest_line(message: &RoomMessage) -> RelayDigestLine {
    let pr = message.pr.as_ref();
    RelayDigestLine {
        node: message.author.clone(),
        node_id: message.node_id,
        text: pr.map_or_else(
            || clipped(&message.text),
            |pr| format!("#{} {}", pr.number, pr.title),
        ),
        url: pr.map(|pr| pr.url.clone()),
        at: message.at,
    }
}

fn digest_lines(messages: &[RoomMessage]) -> Vec<RelayDigestLine> {
    messages.iter().map(digest_line).collect()
}

pub(crate) fn digest_of(mesh_id: i64, messages: &[RoomMessage], now_ms: i64) -> RelayDigest {
    let since_ms = now_ms - DIGEST_WINDOW_MS;
    let digest = mesh_room_report::digest(messages, since_ms, now_ms);
    let said: Vec<&RoomMessage> = messages
        .iter()
        .filter(|message| {
            message.at > since_ms
                && message.at <= now_ms
                && event_of(message) == Some(RoomEvent::Transcript)
        })
        .collect();
    RelayDigest {
        mesh_id,
        since_ms,
        until_ms: now_ms,
        turns: said.len() as u32,
        updates: digest.updates as u32,
        merged: digest_lines(&digest.merged),
        opened: digest_lines(&digest.opened),
        questions: digest_lines(&digest.questions),
        finished: digest_lines(&digest.finished),
        failed: digest_lines(&digest.failed),
        circuits_completed: digest.circuits.completed as u32,
        circuits_failed: digest.circuits.failed as u32,
        circuits_cancelled: digest.circuits.cancelled as u32,
        latest: said
            .iter()
            .max_by_key(|message| message.at)
            .map(|message| digest_line(message)),
    }
}

pub fn digest(mesh_id: i64, now_ms: i64) -> Result<RelayDigest, RoomError> {
    let messages = crate::services::mesh_room::list(mesh_id)?;
    Ok(digest_of(mesh_id, &messages, now_ms))
}

fn milestone(entry: &RelayMessage) -> serde_json::Value {
    json!({
        "category": entry.category,
        "mesh_id": entry.mesh_id,
        "node_id": entry.message.node_id,
        "author": entry.message.author,
        "text": clipped(&entry.message.text),
        "at_ms": entry.message.at,
        "resolved": entry.resolved_at.is_some(),
    })
}

pub(crate) fn baseline_of(
    rollup: &FleetRollup,
    milestones: &[RelayMessage],
    digests: &[RelayDigest],
) -> String {
    let idle: Vec<_> = rollup
        .idle
        .iter()
        .map(|mesh| json!({"mesh_id": mesh.mesh_id, "name": mesh.name}))
        .collect();
    let mut value = json!({
        "fleet_rollup": {
            "needs_you": rollup.needs_you,
            "stalled": rollup.stalled,
            "working": rollup.working,
            "active": rollup.active,
            "idle": idle,
        },
        "recent_milestones": milestones.iter().map(milestone).collect::<Vec<_>>(),
        "active_mesh_digests": digests,
        "source": "Computed by Buildmesh from node status and each Mesh's Channel record, with no model call.",
    });
    for dropped in ["active_mesh_digests", "recent_milestones"] {
        if value.to_string().len() <= BASELINE_MAX_BYTES {
            break;
        }
        value[dropped] =
            json!("Left out to fit the input limit; use get_room_report for one Mesh.");
    }
    value.to_string()
}

pub fn baseline(now_ms: i64) -> Result<String, RoomError> {
    let rollup = rollup(now_ms)?;
    let milestones = db::recent_relay_milestones(BASELINE_MILESTONES).map_err(db_error)?;
    let mut digests = Vec::new();
    for mesh in &rollup.active {
        digests.push(digest(mesh.mesh_id, now_ms)?);
    }
    Ok(baseline_of(&rollup, &milestones, &digests))
}
