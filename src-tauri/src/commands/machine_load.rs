use tauri::command;

use crate::models::MachineLoad;

#[command]
pub fn get_machine_load(window_secs: u32) -> MachineLoad {
    crate::services::machine_load::snapshot(window_secs)
}
