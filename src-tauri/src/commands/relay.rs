use tauri::{AppHandle, State};

use crate::companion::CompanionState;
use crate::models::{
    FleetRollup, RelayDigest, RelaySendOutcome, RelayStreamPage, RelayTarget, RelayUnread, RoomPage,
};
use crate::services::mesh_room::now_ms;
use crate::services::{relay, relay_rollup};

#[tauri::command]
pub async fn relay_stream(
    after: Option<i64>,
    limit: Option<u32>,
) -> Result<RelayStreamPage, String> {
    super::run_blocking("relay_stream", move || {
        relay::stream(after.unwrap_or_default(), limit.map(|limit| limit as usize))
            .map_err(String::from)
    })
    .await
}

#[tauri::command]
pub async fn relay_rollup() -> Result<FleetRollup, String> {
    super::run_blocking("relay_rollup", || {
        relay_rollup::rollup(now_ms()).map_err(String::from)
    })
    .await
}

#[tauri::command]
pub async fn relay_digest(mesh_id: i64) -> Result<RelayDigest, String> {
    super::run_blocking("relay_digest", move || {
        relay_rollup::digest(mesh_id, now_ms()).map_err(String::from)
    })
    .await
}

#[tauri::command]
pub async fn relay_unread() -> Result<RelayUnread, String> {
    super::run_blocking("relay_unread", || relay::unread().map_err(String::from)).await
}

#[tauri::command]
pub async fn relay_mark_read(
    app: AppHandle,
    mesh_id: Option<i64>,
    read_at: i64,
) -> Result<(), String> {
    super::run_blocking("relay_mark_read", move || {
        relay::mark_read(&app, mesh_id, read_at).map_err(String::from)
    })
    .await
}

#[tauri::command]
pub async fn relay_send(
    app: AppHandle,
    state: State<'_, CompanionState>,
    text: String,
    targets: Vec<RelayTarget>,
) -> Result<RelaySendOutcome, String> {
    relay::send(&app, state.inner(), text, targets)
        .await
        .map_err(String::from)
}

#[tauri::command]
pub async fn relay_check_in(
    app: AppHandle,
    mesh_id: i64,
    node_id: Option<i64>,
    text: String,
) -> Result<(), String> {
    super::run_blocking("relay_check_in", move || {
        relay::check_in(&app, mesh_id, node_id, &text).map_err(String::from)
    })
    .await
}

#[tauri::command]
pub async fn mesh_room_page(mesh_id: i64, after: Option<i64>) -> Result<RoomPage, String> {
    super::run_blocking("mesh_room_page", move || {
        relay::channel_page(mesh_id, after.unwrap_or_default()).map_err(String::from)
    })
    .await
}
