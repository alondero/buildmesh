use crate::companion::{CompanionFocus, CompanionSettingsUpdate, CompanionState, CompanionTask};
use crate::diagnostics::ipc::IpcEmitter;
use tauri::{AppHandle, State};

pub(crate) fn start_companion_task(
    app: &AppHandle,
    state: &CompanionState,
    prompt: String,
    mesh_id: Option<i64>,
    room_context: Option<String>,
    relay: bool,
    focus: Option<CompanionFocus>,
) -> Result<CompanionTask, String> {
    let (snapshot, cancel) = state.start_on(prompt, mesh_id, relay)?;
    crate::services::mesh_room::record_companion_task(app, &snapshot);
    let app = app.clone();
    let owned = state.clone();
    let task = snapshot.clone();
    tauri::async_runtime::spawn(async move {
        let result =
            crate::companion::runner::run(&app, &owned, &task, room_context, focus, cancel.clone())
                .await;
        let cancelled = *cancel.borrow();
        let event = if result.is_ok() || cancelled {
            "companion://completed"
        } else {
            "companion://error"
        };
        owned.update(&app, &task.id, event, |t| {
            t.confirmation = None;
            if cancelled {
                t.status = "cancelled".into();
            } else {
                match result {
                    Ok(response) => {
                        t.status = "completed".into();
                        t.response = Some(response);
                    }
                    Err(error) => {
                        t.status = "error".into();
                        t.error = Some(error);
                    }
                }
            }
        });
    });
    Ok(snapshot)
}

#[tauri::command]
pub async fn companion_execute_prompt(
    app: AppHandle,
    state: State<'_, CompanionState>,
    prompt: String,
    mesh_id: Option<i64>,
    room_context: Option<String>,
    focused_mesh_id: Option<i64>,
    focused_node_id: Option<i64>,
) -> Result<CompanionTask, String> {
    if room_context
        .as_ref()
        .is_some_and(|text| text.len() > 32_000)
    {
        return Err("Room context too long".into());
    }
    let focus = CompanionFocus {
        mesh_id: focused_mesh_id,
        node_id: focused_node_id,
    };
    start_companion_task(
        &app,
        state.inner(),
        prompt,
        mesh_id,
        room_context,
        false,
        mesh_id.is_none().then_some(focus),
    )
}

#[tauri::command]
pub fn companion_open_in_relay(
    app: AppHandle,
    state: State<'_, CompanionState>,
    task_id: String,
) -> Result<(), String> {
    let snapshot = state
        .surface_in_relay(&task_id)
        .or_else(|| state.snapshot().filter(|task| task.id == task_id))
        .ok_or("Task no longer exists")?;
    let _ = app.emit_ipc("companion://step", snapshot.clone());
    crate::services::mesh_room::record_companion_task(&app, &snapshot);
    Ok(())
}

#[tauri::command]
pub fn companion_get_active_task(state: State<'_, CompanionState>) -> Option<CompanionTask> {
    state.snapshot()
}

#[tauri::command]
pub fn companion_cancel_task(
    app: AppHandle,
    state: State<'_, CompanionState>,
    task_id: String,
) -> Result<(), String> {
    let snapshot = state.cancel(&task_id)?;
    let _ = app.emit_ipc("companion://step", snapshot.clone());
    crate::services::mesh_room::record_companion_task(&app, &snapshot);
    Ok(())
}

#[tauri::command]
pub fn companion_respond_confirmation(
    state: State<'_, CompanionState>,
    task_id: String,
    revision: u32,
    approved: bool,
) -> Result<(), String> {
    state.respond(&task_id, revision, approved)
}

#[tauri::command]
pub async fn companion_save_settings(settings: CompanionSettingsUpdate) -> Result<(), String> {
    super::run_blocking("companion_save_settings", move || {
        settings.validate()?;
        crate::preferences::update(|p| settings.apply(&mut p.companion))?;
        Ok(())
    })
    .await
}
