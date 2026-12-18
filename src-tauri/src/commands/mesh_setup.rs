use tauri::AppHandle;

use crate::diagnostics::ipc::IpcEmitter;
use crate::models::{MeshSetupApplyResult, MeshSetupReview};
use crate::services::mesh_setup::{self, catalog::SetupChange, SettingsWriter};

use super::mesh_properties as properties;

pub(crate) trait SetupEffects {
    fn worktree_directory_changed(&self, mesh_id: i64);
    fn pool_size_changed(&self, mesh_id: i64);
    fn setup_command_changed(&self, mesh_id: i64);
}

struct AppEffects {
    app: AppHandle,
}

impl SetupEffects for AppEffects {
    fn worktree_directory_changed(&self, mesh_id: i64) {
        let _ = self
            .app
            .emit_ipc(properties::WORKTREE_DIR_CHANGED_EVENT, Some(mesh_id));
        crate::services::warm_pool::rebuild_pools_for_worktree_dir_change(&self.app, Some(mesh_id));
    }

    fn pool_size_changed(&self, mesh_id: i64) {
        let app = self.app.clone();
        std::thread::spawn(move || {
            crate::services::warm_pool::drain_and_fill_for_mesh(&app, mesh_id);
        });
    }

    fn setup_command_changed(&self, mesh_id: i64) {
        self.pool_size_changed(mesh_id);
    }
}

pub(crate) struct SetterWriter<E: SetupEffects> {
    pub(crate) effects: E,
}

impl<E: SetupEffects> SettingsWriter for SetterWriter<E> {
    fn write(&self, mesh_id: i64, change: &SetupChange) -> Result<(), String> {
        let column = |name: &str, value: &Option<String>| {
            properties::update_mesh_column(
                mesh_id,
                name.to_string(),
                value.clone().unwrap_or_default(),
            )
        };
        match change {
            SetupChange::BuildCommand(value) => column("build_command", value),
            SetupChange::RunCommand(value) => column("run_command", value),
            SetupChange::RootBuildCommand(value) => column("root_build_command", value),
            SetupChange::RootRunCommand(value) => column("root_run_command", value),
            SetupChange::WorktreeMode(mode) => column("worktree_mode", &Some(mode.clone())),
            SetupChange::CustomCommands(commands) => {
                properties::update_mesh_custom_commands(mesh_id, commands.clone())
            }
            SetupChange::UseWorktree(enabled) => {
                properties::update_mesh_use_worktree(mesh_id, *enabled)
            }
            SetupChange::BaseRef(base_ref) => {
                properties::update_worktree_base_ref(mesh_id, base_ref.clone())
            }
            SetupChange::WorktreeDirectory(directory) => {
                properties::store_mesh_worktree_directory(mesh_id, directory.clone())?;
                self.effects.worktree_directory_changed(mesh_id);
                Ok(())
            }
            SetupChange::PreSpawnPoolSize(size) => {
                properties::store_mesh_pool_size(mesh_id, *size)?;
                self.effects.pool_size_changed(mesh_id);
                Ok(())
            }
            SetupChange::CircuitRunCapacity(capacity) => {
                properties::update_mesh_circuit_run_capacity(mesh_id, *capacity)
            }
            SetupChange::WorktreeEnvironment(environment) => {
                let saved = super::worktree_env::update_mesh_worktree_environment_blocking(
                    mesh_id,
                    environment,
                )?;
                if saved.setup_changed {
                    self.effects.setup_command_changed(mesh_id);
                }
                Ok(())
            }
        }
    }
}

fn notify(app: &AppHandle, mesh_id: i64) {
    let _ = app.emit_ipc(mesh_setup::PROPOSAL_CHANGED_EVENT, mesh_id);
}

#[tauri::command]
pub async fn arm_mesh_setup_node(node_id: i64) -> Result<(), String> {
    super::run_blocking("arm_mesh_setup_node", move || mesh_setup::arm_node(node_id)).await
}

#[tauri::command]
pub async fn get_mesh_setup_review(mesh_id: i64) -> Result<Option<MeshSetupReview>, String> {
    super::run_blocking("get_mesh_setup_review", move || mesh_setup::review(mesh_id)).await
}

#[tauri::command]
pub async fn apply_mesh_setup_proposal(
    app: AppHandle,
    mesh_id: i64,
    reviewed_at: String,
    settings: Vec<String>,
) -> Result<MeshSetupApplyResult, String> {
    let writer = SetterWriter {
        effects: AppEffects { app: app.clone() },
    };
    let result = super::run_blocking("apply_mesh_setup_proposal", move || {
        mesh_setup::apply(mesh_id, &reviewed_at, &settings, &writer)
    })
    .await?;
    notify(&app, mesh_id);
    Ok(result)
}

#[tauri::command]
pub async fn discard_mesh_setup_proposal(
    app: AppHandle,
    mesh_id: i64,
    reviewed_at: String,
    settings: Option<Vec<String>>,
) -> Result<Option<MeshSetupReview>, String> {
    let review = super::run_blocking("discard_mesh_setup_proposal", move || {
        mesh_setup::discard(mesh_id, &reviewed_at, settings.as_deref())
    })
    .await?;
    notify(&app, mesh_id);
    Ok(review)
}

#[cfg(test)]
#[path = "mesh_setup_tests.rs"]
mod tests;
