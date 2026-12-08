//! Machine Load command: the snapshot behind the Machine Probe destination.
//!
//! A fast in-memory read of `services::machine_load`'s history, so it stays a
//! sync command. Reading it is also what keeps the sampler at its live
//! interval while the view is open.

use tauri::command;

use crate::models::MachineLoad;

/// Summarise the last `window_secs` of machine load (clamped to the
/// retained range).
#[command]
pub fn get_machine_load(window_secs: u32) -> MachineLoad {
    crate::services::machine_load::snapshot(window_secs)
}
