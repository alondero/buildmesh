use rusqlite::{params, Connection, OptionalExtension};

use super::{read_conn, write_conn, DbError};
use crate::models::MeshSetupProposal;

pub fn setup_proposal(mesh_id: i64) -> Result<Option<MeshSetupProposal>, DbError> {
    let db = read_conn()?;
    setup_proposal_inner(&db, mesh_id)
}

pub(crate) fn setup_proposal_inner(
    conn: &Connection,
    mesh_id: i64,
) -> Result<Option<MeshSetupProposal>, DbError> {
    let json: Option<String> = conn
        .query_row(
            "SELECT COALESCE(setup_proposal, '') FROM meshes WHERE id = ?1",
            params![mesh_id],
            |row| row.get(0),
        )
        .optional()?;
    match json.as_deref().map(str::trim) {
        None | Some("") => Ok(None),
        Some(json) => Ok(Some(serde_json::from_str(json)?)),
    }
}

pub fn set_setup_proposal(
    mesh_id: i64,
    proposal: Option<&MeshSetupProposal>,
) -> Result<usize, DbError> {
    let db = write_conn();
    set_setup_proposal_inner(&db, mesh_id, proposal)
}

pub(crate) fn set_setup_proposal_inner(
    conn: &Connection,
    mesh_id: i64,
    proposal: Option<&MeshSetupProposal>,
) -> Result<usize, DbError> {
    let json = match proposal {
        Some(proposal) => serde_json::to_string(proposal)?,
        None => String::new(),
    };
    Ok(conn.execute(
        "UPDATE meshes SET setup_proposal = ?1 WHERE id = ?2",
        params![json, mesh_id],
    )?)
}
