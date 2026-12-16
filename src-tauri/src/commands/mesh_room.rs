use tauri::{AppHandle, State};

use crate::companion::CompanionState;
use crate::models::{RoomMessage, RoomPostOutcome, RoomRecipient, RoomSendOutcome};
use crate::services::mesh_room;

#[tauri::command]
pub async fn mesh_room_list(mesh_id: i64) -> Result<Vec<RoomMessage>, String> {
    super::run_blocking("mesh_room_list", move || {
        mesh_room::list(mesh_id).map_err(String::from)
    })
    .await
}

#[tauri::command]
pub async fn mesh_room_post(
    app: AppHandle,
    mesh_id: i64,
    message: RoomMessage,
    replace: bool,
    drop_ids: Vec<String>,
) -> Result<RoomPostOutcome, String> {
    super::run_blocking("mesh_room_post", move || {
        let outcome =
            mesh_room::record(&app, mesh_id, message, replace, drop_ids).map_err(String::from)?;
        Ok(RoomPostOutcome {
            changed: outcome.changed,
            dropped: outcome.dropped,
        })
    })
    .await
}

#[tauri::command]
pub async fn mesh_room_send(
    app: AppHandle,
    state: State<'_, CompanionState>,
    mesh_id: i64,
    text: String,
    recipients: Vec<RoomRecipient>,
) -> Result<RoomSendOutcome, String> {
    mesh_room::send(&app, state.inner(), mesh_id, text, recipients)
        .await
        .map_err(String::from)
}
