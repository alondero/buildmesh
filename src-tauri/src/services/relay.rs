use std::collections::HashMap;
use std::sync::{Mutex, OnceLock};

use tauri::AppHandle;

use crate::companion::{CompanionState, CompanionTask};
use crate::db;
use crate::db::relay::{mesh_scope, RELAY_PAGE_DEFAULT, RELAY_SCOPE};
use crate::diagnostics::ipc::IpcEmitter;
use crate::http::events::{emit, EventMsg};
use crate::models::{
    AgentNode, MeshUnread, RelayCategory, RelayMessage, RelayMessageEvent, RelayReadEvent,
    RelaySendOutcome, RelayStreamPage, RelayTarget, RelayTargetKind, RelayUnread, RoomAction,
    RoomCircuitRun, RoomEvent, RoomMessage, RoomMessageKind, RoomPage, RoomPullRequestState,
    RoomSendFailure, SessionStatus,
};
use crate::services::mesh_room::{self, db_error, now_ms, RoomError};
use crate::services::mesh_room_activity::{is_substantive, run_outcome};
use crate::services::mesh_room_report::event_of;

#[cfg(test)]
#[path = "relay_tests.rs"]
mod tests;

pub const CHECK_IN_PREFIX: &str = "checkin/";
pub const RELAY_SEND_MAX_TARGETS: usize = 32;
const CHECK_IN_MAX_BYTES: usize = 16_000;
const REPLY_WAIT_MS: i64 = 6 * 60 * 60 * 1000;

#[derive(Default)]
pub(crate) struct ReplyWaiters(Mutex<HashMap<i64, i64>>);

impl ReplyWaiters {
    pub(crate) fn expect(&self, node_id: i64, sent_at: i64) {
        let mut waiting = self.0.lock().unwrap();
        waiting.retain(|_, at| sent_at - *at < REPLY_WAIT_MS);
        waiting.insert(node_id, sent_at);
    }

    fn take(&self, node_id: i64, replied_at: i64) -> bool {
        let mut waiting = self.0.lock().unwrap();
        match waiting.get(&node_id) {
            Some(sent_at) if replied_at >= *sent_at => {
                waiting.remove(&node_id);
                true
            }
            _ => false,
        }
    }
}

pub(crate) fn reply_waiters() -> &'static ReplyWaiters {
    static WAITERS: OnceLock<ReplyWaiters> = OnceLock::new();
    WAITERS.get_or_init(ReplyWaiters::default)
}

pub(crate) fn promoted_id(mesh_id: i64, message_id: &str) -> String {
    format!("m/{mesh_id}/{message_id}")
}

fn blocked_run_id(run_id: i64) -> String {
    format!("blocked/run/{run_id}")
}

pub(crate) fn category_of(message: &RoomMessage, awaited_reply: bool) -> Option<RelayCategory> {
    if message.id.starts_with(CHECK_IN_PREFIX) {
        return Some(RelayCategory::CheckIn);
    }
    match event_of(message)? {
        RoomEvent::Question => Some(RelayCategory::NeedsYou),
        RoomEvent::Status => matches!(message.status.as_deref(), Some("error" | "lost"))
            .then_some(RelayCategory::Failed),
        RoomEvent::Pr => message
            .pr
            .as_ref()
            .is_some_and(|pr| pr.state == RoomPullRequestState::Merged)
            .then_some(RelayCategory::PrMerged),
        RoomEvent::Circuit => Some(RelayCategory::CircuitOutcome),
        RoomEvent::Transcript if awaited_reply => Some(RelayCategory::Reply),
        RoomEvent::Transcript => is_substantive(&message.text).then_some(RelayCategory::Progress),
    }
}

fn promoted(mesh_id: i64, message: &RoomMessage, category: RelayCategory) -> RelayMessage {
    RelayMessage {
        seq: 0,
        category,
        mesh_id: Some(mesh_id),
        source_message_id: Some(message.id.clone()),
        resolved_at: None,
        issue: None,
        message: RoomMessage {
            id: promoted_id(mesh_id, &message.id),
            ..message.clone()
        },
    }
}

fn resolve_open(
    matches: impl Fn(&RelayMessage) -> bool,
    resolved_at: i64,
) -> Result<Vec<RelayMessage>, RoomError> {
    let mut changed = Vec::new();
    for open in db::open_relay_messages().map_err(db_error)? {
        if !matches(&open) {
            continue;
        }
        let resolved = RelayMessage {
            resolved_at: Some(resolved_at),
            ..open
        };
        if let Some(stored) = db::record_relay_message(&resolved, true).map_err(db_error)? {
            changed.push(stored);
        }
    }
    Ok(changed)
}

pub(crate) fn observe(
    waiters: &ReplyWaiters,
    mesh_id: i64,
    message: &RoomMessage,
) -> Result<Vec<RelayMessage>, RoomError> {
    let event = event_of(message);
    let mut changed = Vec::new();
    if let (Some(node_id), Some(RoomEvent::Status | RoomEvent::Question)) = (message.node_id, event)
    {
        let own = promoted_id(mesh_id, &message.id);
        changed.extend(resolve_open(
            |open| {
                open.category == RelayCategory::NeedsYou
                    && open.message.node_id == Some(node_id)
                    && open.message.id != own
                    && open.message.at <= message.at
            },
            message.at,
        )?);
    }
    let awaited = event == Some(RoomEvent::Transcript)
        && message
            .node_id
            .is_some_and(|node_id| waiters.take(node_id, message.at));
    if let Some(category) = category_of(message, awaited) {
        let entry = promoted(mesh_id, message, category);
        let replace = match category {
            RelayCategory::CircuitOutcome => true,
            RelayCategory::PrMerged => message.node_id.is_some(),
            _ => false,
        };
        if let Some(stored) = db::record_relay_message(&entry, replace).map_err(db_error)? {
            changed.push(stored);
        }
    }
    Ok(changed)
}

pub(crate) fn observe_circuit_run(run_id: i64, at: i64) -> Result<Vec<RelayMessage>, RoomError> {
    let id = blocked_run_id(run_id);
    let run = db::circuit_run_state(run_id).map_err(db_error)?;
    let Some(run) = run.filter(|run| run.state == "paused") else {
        return resolve_open(|open| open.message.id == id, at);
    };
    let entry = RelayMessage {
        seq: 0,
        category: RelayCategory::Blocked,
        mesh_id: Some(run.mesh_id),
        source_message_id: None,
        resolved_at: None,
        issue: None,
        message: RoomMessage {
            id,
            author: "Circuits".to_string(),
            kind: RoomMessageKind::System,
            text: run_outcome(
                &run.name,
                "is paused and waiting for you",
                run.work.subject(),
            ),
            at: mesh_room_activity_at(&run.updated_at, at),
            node_id: None,
            recipient: None,
            recipient_node_id: None,
            receipt: None,
            event: Some(RoomEvent::Circuit),
            status: Some("paused".to_string()),
            choices: None,
            request_key: None,
            pr: None,
            circuit: Some(RoomCircuitRun {
                run_id: run.run_id,
                name: run.name.clone(),
                state: run.state.clone(),
                subject: run.work.subject().map(str::to_string),
                last_step: None,
                node_id: run.work.node_id,
                node_name: run.work.node_name.clone(),
                duration_ms: None,
            }),
            action: None,
        },
    };
    let settled = db::relay_message(&entry.message.id)
        .map_err(db_error)?
        .is_some_and(|known| known.resolved_at.is_some());
    Ok(db::record_relay_message(&entry, settled)
        .map_err(db_error)?
        .into_iter()
        .collect())
}

fn mesh_room_activity_at(ledger: &str, fallback: i64) -> i64 {
    crate::services::mesh_room_activity::ledger_timestamp_ms(ledger).unwrap_or(fallback)
}

pub(crate) fn reconcile(nodes: &[AgentNode], at: i64) -> Result<Vec<RelayMessage>, RoomError> {
    let paused: Vec<String> = db::paused_circuit_runs()
        .map_err(db_error)?
        .iter()
        .map(|run| blocked_run_id(run.run_id))
        .collect();
    resolve_open(
        |open| match open.category {
            RelayCategory::NeedsYou => !open.message.node_id.is_some_and(|node_id| {
                nodes
                    .iter()
                    .any(|node| node.id == node_id && node.status == SessionStatus::AwaitingInput)
            }),
            RelayCategory::Blocked => !paused.contains(&open.message.id),
            _ => false,
        },
        at,
    )
}

pub fn stream(after_seq: i64, limit: Option<usize>) -> Result<RelayStreamPage, RoomError> {
    let limit = limit
        .unwrap_or(RELAY_PAGE_DEFAULT)
        .clamp(1, db::RELAY_RETENTION);
    let (messages, latest_seq) =
        db::list_relay_messages(after_seq.max(0), limit).map_err(db_error)?;
    Ok(RelayStreamPage {
        messages,
        latest_seq,
    })
}

pub fn channel_page(mesh_id: i64, after: i64) -> Result<RoomPage, RoomError> {
    mesh_room::require_mesh(mesh_id)?;
    let (messages, cursor) =
        db::list_room_messages_after(mesh_id, after.max(0)).map_err(db_error)?;
    Ok(RoomPage { messages, cursor })
}

pub fn unread() -> Result<RelayUnread, RoomError> {
    let meshes = db::channel_unread_counts()
        .map_err(db_error)?
        .into_iter()
        .map(|(mesh_id, unread, read_at)| MeshUnread {
            mesh_id,
            unread,
            read_at,
        })
        .collect();
    Ok(RelayUnread {
        relay: db::relay_unread_count().map_err(db_error)?,
        meshes,
    })
}

fn scope_of(mesh_id: Option<i64>) -> Result<String, RoomError> {
    match mesh_id {
        Some(mesh_id) => {
            mesh_room::require_mesh(mesh_id)?;
            Ok(mesh_scope(mesh_id))
        }
        None => Ok(RELAY_SCOPE.to_string()),
    }
}

pub(crate) fn advance_cursor(
    mesh_id: Option<i64>,
    read_at: i64,
) -> Result<Option<RelayReadEvent>, RoomError> {
    if read_at <= 0 {
        return Err(RoomError::Invalid(
            "A read position is a positive millisecond timestamp.".to_string(),
        ));
    }
    let scope = scope_of(mesh_id)?;
    let read_at = read_at.min(now_ms() + 60_000);
    Ok(db::advance_read_cursor(&scope, read_at)
        .map_err(db_error)?
        .map(|read_at| RelayReadEvent { scope, read_at }))
}

pub fn mark_read(app: &AppHandle, mesh_id: Option<i64>, read_at: i64) -> Result<(), RoomError> {
    if let Some(event) = advance_cursor(mesh_id, read_at)? {
        let _ = app.emit_ipc("relay-read", event.clone());
        emit(EventMsg::RelayReadUpdated {
            scope: event.scope,
            read_at: event.read_at,
        });
    }
    Ok(())
}

pub(crate) fn announce(app: &AppHandle, changed: &[RelayMessage]) {
    for message in changed {
        let _ = app.emit_ipc(
            "relay-message",
            RelayMessageEvent {
                message: message.clone(),
            },
        );
        emit(EventMsg::RelayUpdated { seq: message.seq });
    }
}

pub fn rollup_changed(app: &AppHandle) {
    let _ = app.emit_ipc("relay-rollup-changed", ());
    emit(EventMsg::RelayRollupUpdated);
}

pub fn reset() {
    if let Some(app) = crate::http::app_handle() {
        let _ = app.emit_ipc("relay-reset", ());
    }
    emit(EventMsg::Resync);
}

pub fn observe_channel(app: &AppHandle, mesh_id: i64, message: &RoomMessage) {
    match observe(reply_waiters(), mesh_id, message) {
        Ok(changed) => announce(app, &changed),
        Err(error) => tracing::warn!(mesh_id, %error, "Relay could not record a Channel milestone"),
    }
}

pub fn record(
    app: &AppHandle,
    entry: RelayMessage,
    replace: bool,
) -> Result<Option<RelayMessage>, RoomError> {
    let stored = db::record_relay_message(&entry, replace).map_err(db_error)?;
    announce(app, stored.as_slice());
    Ok(stored)
}

pub(crate) fn line(
    id: String,
    author: &str,
    kind: RoomMessageKind,
    text: String,
    at: i64,
) -> RoomMessage {
    RoomMessage {
        id,
        author: author.to_string(),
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

pub(crate) fn entry(
    category: RelayCategory,
    mesh_id: Option<i64>,
    message: RoomMessage,
) -> RelayMessage {
    RelayMessage {
        seq: 0,
        category,
        mesh_id,
        source_message_id: None,
        resolved_at: None,
        issue: None,
        message,
    }
}

pub(crate) fn companion_entries(task: &CompanionTask, at: i64) -> Vec<RelayMessage> {
    if !task.relay {
        return Vec::new();
    }
    let mut prompt = line(
        format!("prompt/{}", task.id),
        "You",
        RoomMessageKind::User,
        task.prompt.clone(),
        at,
    );
    prompt.recipient = Some("Companion".to_string());
    let mut entries = vec![entry(RelayCategory::Directive, task.mesh_id, prompt)];
    let spoken = task
        .response
        .clone()
        .or_else(|| task.error.clone())
        .or_else(|| (task.status == "cancelled").then(|| "Task cancelled.".to_string()));
    if let Some(text) = spoken {
        let mut reply = line(
            format!("companion/{}/{}", task.id, task.revision),
            "Companion",
            RoomMessageKind::Assistant,
            text,
            at,
        );
        if task.error.is_some() && task.response.is_none() {
            reply.status = Some("error".to_string());
        }
        entries.push(entry(RelayCategory::Companion, task.mesh_id, reply));
    }
    entries
}

pub fn record_companion_task(app: &AppHandle, task: &CompanionTask) -> Result<(), RoomError> {
    for entry in companion_entries(task, now_ms()) {
        record(app, entry, false)?;
    }
    Ok(())
}

pub(crate) fn action_entry(
    task_id: &str,
    index: usize,
    at: i64,
    mesh_id: Option<i64>,
    action: &RoomAction,
) -> RelayMessage {
    entry(
        RelayCategory::Action,
        mesh_id,
        mesh_room::action_message(task_id, index, at, action),
    )
}

pub fn record_action(
    app: &AppHandle,
    task_id: &str,
    index: usize,
    at: i64,
    mesh_id: Option<i64>,
    action: &RoomAction,
) -> Result<(), RoomError> {
    record(app, action_entry(task_id, index, at, mesh_id, action), true).map(|_| ())
}

pub fn check_in(
    app: &AppHandle,
    mesh_id: i64,
    node_id: Option<i64>,
    text: &str,
) -> Result<(), RoomError> {
    let message = check_in_message(mesh_id, node_id, text, now_ms())?;
    mesh_room::record(app, mesh_id, message, false, Vec::new()).map(|_| ())
}

pub(crate) fn check_in_message(
    mesh_id: i64,
    node_id: Option<i64>,
    text: &str,
    at: i64,
) -> Result<RoomMessage, RoomError> {
    let text = text.trim();
    if text.is_empty() || text.len() > CHECK_IN_MAX_BYTES {
        return Err(RoomError::Invalid(format!(
            "A check-in is 1 to {CHECK_IN_MAX_BYTES} bytes."
        )));
    }
    let id = format!("{CHECK_IN_PREFIX}{}", uuid::Uuid::new_v4());
    let Some(node_id) = node_id else {
        return Ok(line(id, "You", RoomMessageKind::User, text.to_string(), at));
    };
    let node = db::get_agent_node_by_id(node_id)
        .ok()
        .filter(|node| node.mesh_id == mesh_id)
        .ok_or_else(|| RoomError::NotFound("That node is not in this Mesh.".to_string()))?;
    let mut message = line(id, &node.name, RoomMessageKind::Node, text.to_string(), at);
    message.node_id = Some(node.id);
    Ok(message)
}

#[derive(Debug, PartialEq, Eq)]
pub(crate) enum Route {
    Companion(Option<i64>),
    Nodes(Vec<(i64, i64)>),
}

pub(crate) fn route(targets: &[RelayTarget]) -> Result<Route, RoomError> {
    if targets.len() > RELAY_SEND_MAX_TARGETS {
        return Err(RoomError::Invalid(format!(
            "A message goes to at most {RELAY_SEND_MAX_TARGETS} recipients."
        )));
    }
    let mut nodes = Vec::new();
    let mut meshes = Vec::new();
    for target in targets {
        match (target.kind, target.node_id) {
            (RelayTargetKind::Node, Some(node_id)) => {
                if !nodes.contains(&(target.mesh_id, node_id)) {
                    nodes.push((target.mesh_id, node_id));
                }
            }
            (RelayTargetKind::Node, None) => {
                return Err(RoomError::Invalid(
                    "Choose an Agent Node to receive the message.".to_string(),
                ))
            }
            (RelayTargetKind::Mesh, _) => {
                if !meshes.contains(&target.mesh_id) {
                    meshes.push(target.mesh_id);
                }
            }
        }
    }
    match (nodes.is_empty(), meshes.as_slice()) {
        (true, []) => Ok(Route::Companion(None)),
        (true, [mesh_id]) => Ok(Route::Companion(Some(*mesh_id))),
        (true, _) => Err(RoomError::Invalid(
            "Ask Companion about one Mesh at a time, or leave out the @mesh for a cross-Mesh answer."
                .to_string(),
        )),
        (false, []) => Ok(Route::Nodes(nodes)),
        (false, _) => Err(RoomError::Invalid(
            "Address Agent Nodes with @mesh/node or Companion with @mesh, not both in one message."
                .to_string(),
        )),
    }
}

fn channel_copy_failure(delivered: &mesh_room::Delivered, node_id: i64) -> Option<RoomSendFailure> {
    let (target, message) = delivered.recorded().err()?;
    Some(RoomSendFailure {
        target,
        node_id: Some(node_id),
        message,
    })
}

pub async fn send(
    app: &AppHandle,
    companion: &CompanionState,
    body: String,
    targets: Vec<RelayTarget>,
) -> Result<RelaySendOutcome, RoomError> {
    let body = mesh_room::validate_body(&body)?;
    let mut failures = Vec::new();
    let mut companion_task = None;
    match route(&targets)? {
        Route::Companion(mesh_id) => {
            let started = match mesh_id {
                Some(mesh_id) => {
                    crate::blocking::run_blocking_typed("relay_send_mesh", move || {
                        mesh_room::require_mesh(mesh_id)
                    })
                    .await?;
                    mesh_room::start_companion(app, companion, mesh_id, &body, true).await
                }
                None => {
                    let baseline = crate::blocking::run_blocking_typed("relay_baseline", || {
                        crate::services::relay_rollup::baseline(now_ms())
                    })
                    .await?;
                    crate::commands::companion::start_companion_task(
                        app,
                        companion,
                        body.clone(),
                        None,
                        Some(baseline),
                        true,
                        None,
                    )
                }
            };
            match started {
                Ok(task) => companion_task = Some(task),
                Err(message) => failures.push(RoomSendFailure {
                    target: "Companion".to_string(),
                    node_id: None,
                    message,
                }),
            }
        }
        Route::Nodes(nodes) => {
            let sent_at = now_ms();
            for (mesh_id, node_id) in nodes {
                match mesh_room::deliver_from_relay(app, mesh_id, node_id, &body, sent_at).await {
                    Ok(delivered) => {
                        reply_waiters().expect(node_id, sent_at);
                        failures.extend(channel_copy_failure(&delivered, node_id));
                        let mut message = line(
                            uuid::Uuid::new_v4().to_string(),
                            "You",
                            RoomMessageKind::User,
                            body.clone(),
                            sent_at,
                        );
                        message.recipient = Some(delivered.name.clone());
                        message.recipient_node_id = Some(node_id);
                        message.receipt = delivered.receipt.clone();
                        let app_for_record = app.clone();
                        let recorded =
                            crate::blocking::run_blocking_typed("relay_record", move || {
                                record(
                                    &app_for_record,
                                    entry(RelayCategory::Directive, Some(mesh_id), message),
                                    false,
                                )
                            })
                            .await;
                        if let Err(error) = recorded {
                            failures.push(RoomSendFailure {
                                target: delivered.name,
                                node_id: Some(node_id),
                                message: format!(
                                    "Delivered, but Relay could not record it: {error}"
                                ),
                            });
                        }
                    }
                    Err((target, message)) => failures.push(RoomSendFailure {
                        target,
                        node_id: Some(node_id),
                        message,
                    }),
                }
            }
        }
    }
    Ok(RelaySendOutcome {
        failures,
        companion_task,
    })
}
