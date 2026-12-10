use crate::models::{MeshTokenUseReport, NodeTokenUseReport};
use tauri::command;

#[command]
pub async fn get_node_token_use(
    node_id: i64,
    period_days: u32,
) -> Result<NodeTokenUseReport, String> {
    crate::commands::run_blocking("get_node_token_use", move || {
        crate::services::node_usage::node_usage(node_id, period_days)
    })
    .await
}

#[command]
pub async fn get_mesh_token_use(
    mesh_id: i64,
    period_days: u32,
) -> Result<MeshTokenUseReport, String> {
    crate::commands::run_blocking("get_mesh_token_use", move || {
        crate::services::node_usage::mesh_usage(mesh_id, period_days)
    })
    .await
}
