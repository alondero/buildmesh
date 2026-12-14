use crate::db;
use crate::models::{ResolvedWorktreeVariable, WorktreeEnvironment, WorktreeEnvironmentSuggestion};
use crate::services::{warm_pool, worktree_env};
use tauri::AppHandle;

const PREVIEW_SLOT: u16 = 1;

#[tauri::command]
pub async fn get_mesh_worktree_environment(mesh_id: i64) -> Result<WorktreeEnvironment, String> {
    crate::commands::run_blocking("get_mesh_worktree_environment", move || {
        db::worktree_env::mesh_worktree_environment(mesh_id)
            .map_err(|e| format!("failed to read worktree environment: {e}"))
    })
    .await
}

pub(crate) struct SavedEnvironment {
    pub environment: WorktreeEnvironment,
    pub setup_changed: bool,
}

pub(crate) fn update_mesh_worktree_environment_blocking(
    mesh_id: i64,
    environment: &WorktreeEnvironment,
) -> Result<SavedEnvironment, String> {
    let environment = worktree_env::validate(environment)?;
    let previous = db::worktree_env::mesh_worktree_environment(mesh_id)
        .map_err(|e| format!("failed to read worktree environment: {e}"))?;
    let rows = db::worktree_env::set_mesh_worktree_environment(mesh_id, &environment)
        .map_err(|e| format!("failed to update worktree environment: {e}"))?;
    if rows == 0 {
        return Err(format!("mesh {mesh_id} not found (no rows updated)"));
    }
    Ok(SavedEnvironment {
        setup_changed: previous.setup_command != environment.setup_command,
        environment,
    })
}

#[tauri::command]
pub async fn update_mesh_worktree_environment(
    app: AppHandle,
    mesh_id: i64,
    environment: WorktreeEnvironment,
) -> Result<WorktreeEnvironment, String> {
    let saved = crate::commands::run_blocking("update_mesh_worktree_environment", move || {
        update_mesh_worktree_environment_blocking(mesh_id, &environment)
    })
    .await?;
    if saved.setup_changed {
        std::thread::spawn(move || {
            warm_pool::drain_and_fill_for_mesh(&app, mesh_id);
        });
    }
    Ok(saved.environment)
}

#[tauri::command]
pub fn preview_worktree_variables(
    environment: WorktreeEnvironment,
) -> Result<Vec<ResolvedWorktreeVariable>, String> {
    let environment = worktree_env::validate(&environment)?;
    let slot = worktree_env::WorktreeSlot::new(PREVIEW_SLOT)
        .ok_or_else(|| "the preview slot is outside the range".to_string())?;
    Ok(worktree_env::node_variables(&environment, slot))
}

pub(crate) fn detect_mesh_worktree_environment_blocking(
    mesh_id: i64,
) -> Result<WorktreeEnvironmentSuggestion, String> {
    let mesh =
        db::get_mesh_by_id(mesh_id).map_err(|e| format!("failed to get mesh {mesh_id}: {e}"))?;
    let folder = crate::env::to_host_path(&mesh.path);
    let folder = std::path::Path::new(&folder);
    if !folder.is_dir() {
        return Err(format!(
            "Project folder unavailable: {} cannot be read",
            folder.display()
        ));
    }
    Ok(worktree_env::detect::detect(folder))
}

#[tauri::command]
pub async fn detect_mesh_worktree_environment(
    mesh_id: i64,
) -> Result<WorktreeEnvironmentSuggestion, String> {
    crate::commands::run_blocking("detect_mesh_worktree_environment", move || {
        detect_mesh_worktree_environment_blocking(mesh_id)
    })
    .await
}

#[cfg(test)]
#[path = "worktree_env_tests.rs"]
mod tests;
