use std::path::{Path, PathBuf};
use std::time::{Duration, Instant};

use crate::agent::spawn::SpawnInFlightClaim;
use crate::db;
use crate::git::branches::comparable_folder;
use crate::git::worktree::WorktreeCloseSafety;
use crate::models::{AgentNode, Mesh};
use crate::services::github::CloneTarget;

const ROOT_NAME: &str = "buildmesh-temporary";
const CREATE_ATTEMPTS: u32 = 20;
const SPAWN_WAIT: Duration = Duration::from_secs(20);

pub(crate) fn root() -> Result<PathBuf, String> {
    let home = crate::services::usage::types::home_dir();
    if !home.is_absolute() {
        return Err("Could not find your home folder to create a temporary mesh in.".to_string());
    }
    Ok(home.join(ROOT_NAME))
}

pub(crate) fn create(root: &Path) -> Result<Mesh, String> {
    let (name, folder) = create_folder(root, None)?;
    let mesh = crate::git::project::init_repository(&folder).and_then(|()| {
        db::create_temporary_mesh(&name, &folder.to_string_lossy()).map_err(|e| e.to_string())
    });
    if mesh.is_err() {
        let _ = std::fs::remove_dir_all(&folder);
    }
    mesh.map_err(|e| format!("Could not create a temporary mesh: {e}"))
}

pub(crate) fn create_clone(root: &Path, target: &CloneTarget) -> Result<Mesh, String> {
    let (_, folder) = create_folder(root, Some(&target.repo))?;
    let mesh = crate::commands::mesh::clone_repository(target, &folder).and_then(|base_ref| {
        db::create_temporary_clone(&target.repo, &folder.to_string_lossy(), &base_ref)
            .map_err(|e| e.to_string())
    });
    if mesh.is_err() {
        let _ = std::fs::remove_dir_all(&folder);
    }
    mesh
}

pub(crate) fn clone_close_safety(node_id: i64) -> Result<Option<WorktreeCloseSafety>, String> {
    let node = match db::get_agent_node_by_id(node_id) {
        Ok(node) => node,
        Err(rusqlite::Error::QueryReturnedNoRows) => return Ok(None),
        Err(e) => return Err(e.to_string()),
    };
    let mesh = db::get_mesh_by_id(node.mesh_id).map_err(|e| e.to_string())?;
    if !mesh.temporary || !mesh.discard_on_close {
        return Ok(None);
    }
    let nodes = db::list_active_agent_nodes_by_mesh(mesh.id).map_err(|e| e.to_string())?;
    if nodes.iter().any(|other| other.id != node_id) {
        return Ok(None);
    }
    Ok(Some(crate::git::worktree::clone_safety(&mesh.path)))
}

fn create_folder(root: &Path, prefix: Option<&str>) -> Result<(String, PathBuf), String> {
    let failed =
        |e: std::io::Error| format!("Could not create a folder in {}: {e}", root.display());
    std::fs::create_dir_all(root).map_err(failed)?;
    for _ in 0..CREATE_ATTEMPTS {
        let slug = crate::session_naming::on_spawn();
        let name = prefix.map_or_else(|| slug.clone(), |prefix| format!("{prefix}-{slug}"));
        let folder = root.join(&name);
        match std::fs::create_dir(&folder) {
            Ok(()) => return Ok((name, folder)),
            Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => {}
            Err(e) => return Err(failed(e)),
        }
    }
    Err(format!(
        "Could not find an unused folder name in {}.",
        root.display()
    ))
}

pub(crate) fn discard_files(mesh_id: i64) -> Result<(), String> {
    let mesh = match db::get_mesh_by_id(mesh_id) {
        Ok(mesh) if mesh.temporary => mesh,
        Ok(_) | Err(rusqlite::Error::QueryReturnedNoRows) => return Ok(()),
        Err(e) => return Err(e.to_string()),
    };
    discard_files_in(&root()?, &mesh, SPAWN_WAIT)
}

pub(crate) fn discard_files_in(
    root: &Path,
    mesh: &Mesh,
    spawn_wait: Duration,
) -> Result<(), String> {
    let folder = Path::new(&mesh.path);
    if !is_managed_folder(root, folder) {
        return Err(format!(
            "{} is not in Buildmesh's temporary folder, so it was not deleted. Keep the mesh, then delete it from Project Settings.",
            mesh.path
        ));
    }
    let discarded = comparable_folder(&mesh.path);
    if let Some(other) = db::list_meshes()
        .map_err(|e| e.to_string())?
        .into_iter()
        .find(|other| other.id != mesh.id && comparable_folder(&other.path).starts_with(&discarded))
    {
        return Err(format!(
            "The mesh \"{}\" uses a folder inside this one. Delete it first, or keep this mesh.",
            other.name
        ));
    }
    let mut spawns_blocked = Vec::new();
    loop {
        let nodes = db::list_agent_nodes_by_mesh(mesh.id).map_err(|e| e.to_string())?;
        if nodes.is_empty() {
            break;
        }
        spawns_blocked.extend(block_spawns(&nodes, spawn_wait)?);
        for node in nodes {
            crate::commands::build_run::close_build_run_blocking(node.id);
            crate::agent::process::kill_agent_blocking(node.id)?;
            crate::services::agent_node::close(node.id, false).map_err(|e| e.to_string())?;
        }
    }
    crate::git::worktree::remove_owned_directory(&mesh.path).map_err(|e| {
        format!(
            "Could not delete {}: {e}. Close anything that is using the folder, then discard the mesh again.",
            mesh.path
        )
    })
}

fn block_spawns(nodes: &[AgentNode], wait: Duration) -> Result<Vec<SpawnInFlightClaim>, String> {
    let deadline = Instant::now() + wait;
    nodes
        .iter()
        .map(|node| {
            SpawnInFlightClaim::claim_before(node.id, deadline).ok_or_else(|| {
                format!(
                    "The agent \"{}\" is still starting. Wait a moment, then discard the mesh again.",
                    node.name
                )
            })
        })
        .collect()
}

fn is_managed_folder(root: &Path, folder: &Path) -> bool {
    let Some(parent) = folder.file_name().and(folder.parent()) else {
        return false;
    };
    match (parent.canonicalize(), root.canonicalize()) {
        (Ok(parent), Ok(root)) => parent == root,
        _ => parent == root,
    }
}

#[cfg(test)]
#[path = "temporary_mesh_tests.rs"]
mod tests;
