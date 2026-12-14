use std::collections::BTreeSet;

use rusqlite::{params, Connection, OptionalExtension};

use super::{read_conn, write_conn, DbError, SqlResult};
use crate::models::WorktreeEnvironment;

const ARCHIVED: &str = "archived";

pub struct SlotState {
    pub current: Option<u16>,
    pub held_by_others: BTreeSet<u16>,
}

pub fn mesh_worktree_environment(mesh_id: i64) -> Result<WorktreeEnvironment, DbError> {
    let db = read_conn()?;
    mesh_worktree_environment_inner(&db, mesh_id)
}

pub(crate) fn mesh_worktree_environment_inner(
    conn: &Connection,
    mesh_id: i64,
) -> Result<WorktreeEnvironment, DbError> {
    let json: Option<String> = conn
        .query_row(
            "SELECT COALESCE(worktree_environment, '{}') FROM meshes WHERE id = ?1",
            params![mesh_id],
            |row| row.get(0),
        )
        .optional()?;
    Ok(match json {
        Some(json) => serde_json::from_str(&json)?,
        None => WorktreeEnvironment::default(),
    })
}

pub fn set_mesh_worktree_environment(
    mesh_id: i64,
    environment: &WorktreeEnvironment,
) -> Result<usize, DbError> {
    let db = write_conn();
    set_mesh_worktree_environment_inner(&db, mesh_id, environment)
}

pub(crate) fn set_mesh_worktree_environment_inner(
    conn: &Connection,
    mesh_id: i64,
    environment: &WorktreeEnvironment,
) -> Result<usize, DbError> {
    let json = serde_json::to_string(environment)?;
    Ok(conn.execute(
        "UPDATE meshes SET worktree_environment = ?1 WHERE id = ?2",
        params![json, mesh_id],
    )?)
}

pub fn slot_state(node_id: i64) -> SqlResult<SlotState> {
    let db = read_conn()?;
    slot_state_inner(&db, node_id)
}

pub(crate) fn slot_state_inner(conn: &Connection, node_id: i64) -> SqlResult<SlotState> {
    let current: Option<Option<u16>> = conn
        .query_row(
            "SELECT worktree_slot FROM agent_nodes WHERE id = ?1",
            params![node_id],
            |row| row.get(0),
        )
        .optional()?;
    let mut statement = conn.prepare(
        "SELECT worktree_slot FROM agent_nodes
         WHERE worktree_slot IS NOT NULL AND id != ?1 AND status != ?2",
    )?;
    let held_by_others = statement
        .query_map(params![node_id, ARCHIVED], |row| row.get::<_, u16>(0))?
        .collect::<SqlResult<BTreeSet<u16>>>()?;
    Ok(SlotState {
        current: current.flatten(),
        held_by_others,
    })
}

pub fn claim_slot(node_id: i64, slot: u16) -> SqlResult<bool> {
    let db = write_conn();
    claim_slot_inner(&db, node_id, slot)
}

pub(crate) fn claim_slot_inner(conn: &Connection, node_id: i64, slot: u16) -> SqlResult<bool> {
    let changed = conn.execute(
        "UPDATE agent_nodes SET worktree_slot = ?1
         WHERE id = ?2
           AND NOT EXISTS (
               SELECT 1 FROM agent_nodes
               WHERE worktree_slot = ?1 AND id != ?2 AND status != ?3
           )",
        params![slot, node_id, ARCHIVED],
    )?;
    Ok(changed > 0)
}

pub fn setup_pending(node_id: i64) -> SqlResult<bool> {
    let db = read_conn()?;
    setup_pending_inner(&db, node_id)
}

pub(crate) fn setup_pending_inner(conn: &Connection, node_id: i64) -> SqlResult<bool> {
    let pending: Option<i64> = conn
        .query_row(
            "SELECT COALESCE(worktree_setup_pending, 0) FROM agent_nodes WHERE id = ?1",
            params![node_id],
            |row| row.get(0),
        )
        .optional()?;
    Ok(pending.unwrap_or(0) != 0)
}

pub fn set_setup_pending(node_id: i64, pending: bool) -> SqlResult<()> {
    let db = write_conn();
    set_setup_pending_inner(&db, node_id, pending)
}

pub(crate) fn set_setup_pending_inner(
    conn: &Connection,
    node_id: i64,
    pending: bool,
) -> SqlResult<()> {
    conn.execute(
        "UPDATE agent_nodes SET worktree_setup_pending = ?1 WHERE id = ?2",
        params![pending as i32, node_id],
    )?;
    Ok(())
}

pub fn warm_setup_fingerprint(entry_id: i64) -> SqlResult<Option<String>> {
    let db = read_conn()?;
    warm_setup_fingerprint_inner(&db, entry_id)
}

pub(crate) fn warm_setup_fingerprint_inner(
    conn: &Connection,
    entry_id: i64,
) -> SqlResult<Option<String>> {
    let fingerprint: Option<Option<String>> = conn
        .query_row(
            "SELECT setup_fingerprint FROM warm_worktrees WHERE id = ?1",
            params![entry_id],
            |row| row.get(0),
        )
        .optional()?;
    Ok(fingerprint.flatten())
}

pub fn set_warm_setup_fingerprint(path: &str, fingerprint: Option<&str>) -> SqlResult<usize> {
    let db = write_conn();
    set_warm_setup_fingerprint_inner(&db, path, fingerprint)
}

pub(crate) fn set_warm_setup_fingerprint_inner(
    conn: &Connection,
    path: &str,
    fingerprint: Option<&str>,
) -> SqlResult<usize> {
    conn.execute(
        "UPDATE warm_worktrees SET setup_fingerprint = ?1 WHERE path = ?2",
        params![fingerprint, path],
    )
}

#[cfg(test)]
#[path = "worktree_env_tests.rs"]
mod tests;
