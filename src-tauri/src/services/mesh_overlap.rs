use crate::db;
use crate::diff::baseline::node_baseline;
use crate::env::to_host_path;
use crate::git::overlap::{compute_report, pair_conflict, OverlapNodeInput};
use crate::models::{MeshOverlapReport, OverlapPairConflict};

pub fn report_for_mesh(mesh_id: i64) -> Result<MeshOverlapReport, String> {
    let mesh = db::get_mesh_by_id(mesh_id).map_err(|error| error.to_string())?;
    let nodes = db::list_active_agent_nodes_by_mesh(mesh_id).map_err(|error| error.to_string())?;
    let inputs: Vec<OverlapNodeInput> = nodes
        .iter()
        .map(|node| OverlapNodeInput {
            node_id: node.id,
            node_name: node.name.clone(),
            repo_path: node_baseline(node).repo_path,
        })
        .collect();
    let mesh_path = to_host_path(&mesh.path);
    compute_report(mesh_id, &mesh_path, &mesh.base_ref, &inputs).map_err(|error| error.to_string())
}

pub fn pair_conflict_for_mesh(
    mesh_id: i64,
    node_a_id: i64,
    node_b_id: i64,
) -> Result<OverlapPairConflict, String> {
    if node_a_id == node_b_id {
        return Err("a node cannot be compared with itself".to_string());
    }
    let nodes = db::list_active_agent_nodes_by_mesh(mesh_id).map_err(|error| error.to_string())?;
    let node_a = nodes
        .iter()
        .find(|node| node.id == node_a_id)
        .ok_or_else(|| {
            format!(
                "live agent node {} not found in mesh {}",
                node_a_id, mesh_id
            )
        })?;
    let node_b = nodes
        .iter()
        .find(|node| node.id == node_b_id)
        .ok_or_else(|| {
            format!(
                "live agent node {} not found in mesh {}",
                node_b_id, mesh_id
            )
        })?;
    let baseline_a = node_baseline(node_a);
    let baseline_b = node_baseline(node_b);
    pair_conflict(
        node_a_id,
        node_b_id,
        &baseline_a.repo_path,
        &baseline_b.repo_path,
    )
    .map_err(|error| error.to_string())
}

#[cfg(test)]
#[path = "mesh_overlap_tests.rs"]
mod tests;
