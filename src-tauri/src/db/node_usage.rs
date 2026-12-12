use std::collections::HashMap;

use rusqlite::{params, params_from_iter, Connection, OptionalExtension};

use super::{read_conn, write_conn, SqlResult};
use crate::models::{AgentNode, EnvType, ObservedContextUse, ObservedTokenCounts};

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct NodeSession {
    pub node_id: i64,
    pub session_id: String,
    pub mesh_id: i64,
    pub provider: String,
    pub first_seen_at: i64,
}

#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct SourceState {
    pub scanned_len: i64,
    pub scanned_mtime_ms: i64,
    pub resume_state: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct UsageRow {
    pub key: String,
    pub occurred_at: i64,
    pub subagent: bool,
    pub input: i64,
    pub output: i64,
    pub cache_read: i64,
    pub cache_write: i64,
    pub reasoning: i64,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ContextRow {
    pub used_tokens: i64,
    pub window_tokens: Option<i64>,
    pub observed_at: Option<i64>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SourceScan {
    pub node_id: i64,
    pub mesh_id: i64,
    pub session_id: String,
    pub source_path: String,
    pub state: SourceState,
    pub rows: Vec<UsageRow>,
    pub context: Option<ContextRow>,
    pub model: Option<String>,
}

#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct NodeCounts {
    pub totals: ObservedTokenCounts,
    pub subagent: ObservedTokenCounts,
    pub last_observed_at: Option<i64>,
}

fn placeholders(n: usize) -> String {
    vec!["?"; n].join(",")
}

pub fn sessions_for_nodes(node_ids: &[i64]) -> SqlResult<Vec<NodeSession>> {
    let conn = read_conn()?;
    sessions_for_nodes_inner(&conn, node_ids)
}

pub(crate) fn sessions_for_nodes_inner(
    conn: &Connection,
    node_ids: &[i64],
) -> SqlResult<Vec<NodeSession>> {
    if node_ids.is_empty() {
        return Ok(Vec::new());
    }
    let sql = format!(
        "SELECT node_id, session_id, mesh_id, provider, first_seen_at \
         FROM agent_node_sessions WHERE node_id IN ({}) \
         ORDER BY node_id, first_seen_at, session_id",
        placeholders(node_ids.len())
    );
    let mut stmt = conn.prepare_cached(&sql)?;
    let rows = stmt.query_map(params_from_iter(node_ids), |row| {
        Ok(NodeSession {
            node_id: row.get(0)?,
            session_id: row.get(1)?,
            mesh_id: row.get(2)?,
            provider: row.get(3)?,
            first_seen_at: row.get(4)?,
        })
    })?;
    rows.collect()
}

#[derive(Debug, Clone)]
pub struct RemovedNode {
    pub node_id: i64,
    pub removed_at: Option<i64>,
    pub node: Option<AgentNode>,
}

pub fn removed_nodes_for_mesh(mesh_id: i64) -> SqlResult<Vec<RemovedNode>> {
    let conn = read_conn()?;
    removed_nodes_for_mesh_inner(&conn, mesh_id)
}

pub(crate) const REMOVED_NODES_FOR_MESH_SQL: &str = "SELECT DISTINCT s.node_id, r.removed_at, \
     r.mesh_id, r.name, r.provider, r.path, r.env, \
     r.use_worktree, r.worktree_name, r.worktree_path, r.project_scope \
     FROM agent_node_sessions s \
     LEFT JOIN agent_node_usage_removed_nodes r ON r.node_id = s.node_id \
     WHERE s.mesh_id = ?1 \
     AND NOT EXISTS (SELECT 1 FROM agent_nodes n WHERE n.id = s.node_id) \
     ORDER BY s.node_id";

pub(crate) fn removed_nodes_for_mesh_inner(
    conn: &Connection,
    mesh_id: i64,
) -> SqlResult<Vec<RemovedNode>> {
    let mut stmt = conn.prepare_cached(REMOVED_NODES_FOR_MESH_SQL)?;
    let rows = stmt.query_map([mesh_id], |row| {
        let node_id: i64 = row.get(0)?;
        let name: Option<String> = row.get(3)?;
        let node = match name {
            Some(name) => Some(AgentNode {
                id: node_id,
                mesh_id: row.get(2)?,
                name,
                provider: row.get(4)?,
                path: row.get(5)?,
                env: EnvType::from_db_str(&row.get::<_, String>(6)?),
                use_worktree: row.get::<_, i64>(7)? != 0,
                worktree_name: row.get(8)?,
                worktree_path: row
                    .get::<_, Option<String>>(9)?
                    .map(|path| path.trim().to_string())
                    .filter(|path| !path.is_empty()),
                project_scope: row.get(10)?,
                ..AgentNode::default()
            }),
            None => None,
        };
        Ok(RemovedNode {
            node_id,
            removed_at: row.get(1)?,
            node,
        })
    })?;
    rows.collect()
}

pub fn source_states(node_id: i64) -> SqlResult<HashMap<String, SourceState>> {
    Ok(source_states_for_nodes(&[node_id])?
        .remove(&node_id)
        .unwrap_or_default())
}

pub fn source_states_for_nodes(
    node_ids: &[i64],
) -> SqlResult<HashMap<i64, HashMap<String, SourceState>>> {
    let conn = read_conn()?;
    source_states_for_nodes_inner(&conn, node_ids)
}

pub(crate) fn source_states_for_nodes_inner(
    conn: &Connection,
    node_ids: &[i64],
) -> SqlResult<HashMap<i64, HashMap<String, SourceState>>> {
    let mut out: HashMap<i64, HashMap<String, SourceState>> = HashMap::new();
    if node_ids.is_empty() {
        return Ok(out);
    }
    let sql = format!(
        "SELECT node_id, source_path, scanned_len, scanned_mtime_ms, resume_state \
         FROM agent_node_usage_sources WHERE node_id IN ({})",
        placeholders(node_ids.len())
    );
    let mut stmt = conn.prepare_cached(&sql)?;
    let rows = stmt.query_map(params_from_iter(node_ids), |row| {
        Ok((
            row.get::<_, i64>(0)?,
            row.get::<_, String>(1)?,
            SourceState {
                scanned_len: row.get(2)?,
                scanned_mtime_ms: row.get(3)?,
                resume_state: row.get(4)?,
            },
        ))
    })?;
    for row in rows {
        let (node_id, source_path, state) = row?;
        out.entry(node_id).or_default().insert(source_path, state);
    }
    Ok(out)
}

const INSERT_RECORDS_SQL: &str = "INSERT INTO agent_node_usage_records (node_id, record_key, \
     mesh_id, session_id, occurred_at, subagent, input_tokens, output_tokens, \
     cache_read_tokens, cache_write_tokens, reasoning_tokens) \
     VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11) \
     ON CONFLICT (node_id, record_key) DO UPDATE SET \
         subagent = MAX(subagent, excluded.subagent), \
         input_tokens = MAX(input_tokens, excluded.input_tokens), \
         output_tokens = MAX(output_tokens, excluded.output_tokens), \
         cache_read_tokens = MAX(cache_read_tokens, excluded.cache_read_tokens), \
         cache_write_tokens = MAX(cache_write_tokens, excluded.cache_write_tokens), \
         reasoning_tokens = MAX(reasoning_tokens, excluded.reasoning_tokens)";

const UPSERT_SOURCE_SQL: &str = "INSERT INTO agent_node_usage_sources (node_id, source_path, \
     session_id, scanned_len, scanned_mtime_ms, resume_state, model, context_used_tokens, \
     context_window_tokens, context_at) \
     VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10) \
     ON CONFLICT (node_id, source_path) DO UPDATE SET \
         session_id = excluded.session_id, \
         scanned_len = excluded.scanned_len, \
         scanned_mtime_ms = excluded.scanned_mtime_ms, \
         resume_state = excluded.resume_state, \
         model = COALESCE(excluded.model, model), \
         context_used_tokens = CASE WHEN excluded.context_used_tokens IS NULL \
             THEN context_used_tokens ELSE excluded.context_used_tokens END, \
         context_window_tokens = CASE WHEN excluded.context_used_tokens IS NULL \
             THEN context_window_tokens ELSE excluded.context_window_tokens END, \
         context_at = CASE WHEN excluded.context_used_tokens IS NULL \
             THEN context_at ELSE excluded.context_at END";

pub fn record_source_scans(scans: &[SourceScan], cutoff: i64) -> SqlResult<()> {
    if scans.is_empty() {
        return Ok(());
    }
    let db = write_conn();
    record_source_scans_inner(&db, scans, cutoff)
}

pub(crate) fn record_source_scans_inner(
    conn: &Connection,
    scans: &[SourceScan],
    cutoff: i64,
) -> SqlResult<()> {
    if scans.is_empty() {
        return Ok(());
    }
    let tx = conn.unchecked_transaction()?;
    {
        let mut insert = tx.prepare_cached(INSERT_RECORDS_SQL)?;
        for scan in scans {
            for row in scan.rows.iter().filter(|row| row.occurred_at >= cutoff) {
                insert.execute(params![
                    scan.node_id,
                    row.key,
                    scan.mesh_id,
                    scan.session_id,
                    row.occurred_at,
                    row.subagent as i64,
                    row.input,
                    row.output,
                    row.cache_read,
                    row.cache_write,
                    row.reasoning,
                ])?;
            }
        }
    }
    {
        let mut upsert = tx.prepare_cached(UPSERT_SOURCE_SQL)?;
        for scan in scans {
            upsert.execute(params![
                scan.node_id,
                scan.source_path,
                scan.session_id,
                scan.state.scanned_len,
                scan.state.scanned_mtime_ms,
                scan.state.resume_state,
                scan.model,
                scan.context.as_ref().map(|c| c.used_tokens),
                scan.context.as_ref().and_then(|c| c.window_tokens),
                scan.context.as_ref().and_then(|c| c.observed_at),
            ])?;
        }
    }
    tx.commit()
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct StaleSession {
    pub node_id: i64,
    pub session_id: String,
    pub provider: String,
    pub node_provider: String,
    pub sources: Vec<String>,
}

pub fn prune_expired(cutoff: i64) -> SqlResult<()> {
    let db = write_conn();
    prune_expired_inner(&db, cutoff)
}

pub(crate) fn prune_expired_inner(conn: &Connection, cutoff: i64) -> SqlResult<()> {
    let tx = conn.unchecked_transaction()?;
    tx.execute(
        "DELETE FROM agent_node_usage_records WHERE occurred_at < ?1",
        [cutoff],
    )?;
    tx.execute(
        "DELETE FROM agent_node_sessions \
         WHERE first_seen_at < ?1 \
         AND NOT EXISTS (SELECT 1 FROM agent_node_usage_records r \
             WHERE r.node_id = agent_node_sessions.node_id \
             AND r.session_id = agent_node_sessions.session_id) \
         AND NOT EXISTS (SELECT 1 FROM agent_nodes n \
             WHERE n.id = agent_node_sessions.node_id) \
         AND NOT EXISTS (SELECT 1 FROM agent_node_usage_removed_nodes m \
             WHERE m.node_id = agent_node_sessions.node_id \
             AND m.removed_at >= ?1)",
        [cutoff],
    )?;
    delete_orphans(&tx)?;
    tx.commit()
}

fn delete_orphans(conn: &Connection) -> SqlResult<()> {
    conn.prepare_cached(
        "DELETE FROM agent_node_usage_sources WHERE NOT EXISTS ( \
             SELECT 1 FROM agent_node_sessions s \
             WHERE s.node_id = agent_node_usage_sources.node_id \
             AND s.session_id = agent_node_usage_sources.session_id)",
    )?
    .execute([])?;
    conn.prepare_cached(
        "DELETE FROM agent_node_usage_removed_nodes WHERE NOT EXISTS ( \
             SELECT 1 FROM agent_node_sessions s \
             WHERE s.node_id = agent_node_usage_removed_nodes.node_id)",
    )?
    .execute([])?;
    Ok(())
}

pub fn stale_session_candidates(cutoff: i64) -> SqlResult<Vec<StaleSession>> {
    let conn = read_conn()?;
    stale_session_candidates_inner(&conn, cutoff)
}

pub(crate) fn stale_session_candidates_inner(
    conn: &Connection,
    cutoff: i64,
) -> SqlResult<Vec<StaleSession>> {
    let mut stmt = conn.prepare_cached(
        "SELECT s.node_id, s.session_id, s.provider, u.source_path, \
             COALESCE(CASE WHEN json_valid(n.spawn_configuration) THEN \
                 NULLIF(json_extract(n.spawn_configuration, '$.resolved.harness.harness'), '') \
                 END, n.provider) \
         FROM agent_node_sessions s \
         JOIN agent_nodes n ON n.id = s.node_id \
         LEFT JOIN agent_node_usage_sources u \
             ON u.node_id = s.node_id AND u.session_id = s.session_id \
         WHERE s.first_seen_at < ?1 \
         AND (n.cli_session_id IS NULL OR n.cli_session_id != s.session_id) \
         AND NOT EXISTS (SELECT 1 FROM agent_node_usage_records r \
             WHERE r.node_id = s.node_id AND r.session_id = s.session_id) \
         ORDER BY s.node_id, s.session_id, u.source_path",
    )?;
    let rows = stmt.query_map([cutoff], |row| {
        Ok((
            row.get::<_, i64>(0)?,
            row.get::<_, String>(1)?,
            row.get::<_, String>(2)?,
            row.get::<_, Option<String>>(3)?,
            row.get::<_, String>(4)?,
        ))
    })?;
    let mut out: Vec<StaleSession> = Vec::new();
    for row in rows {
        let (node_id, session_id, provider, source, node_provider) = row?;
        let same = out
            .last()
            .is_some_and(|last| last.node_id == node_id && last.session_id == session_id);
        if !same {
            out.push(StaleSession {
                node_id,
                session_id,
                provider,
                node_provider,
                sources: Vec::new(),
            });
        }
        if let (Some(source), Some(last)) = (source, out.last_mut()) {
            last.sources.push(source);
        }
    }
    Ok(out)
}

pub fn delete_sessions(sessions: &[(i64, String)]) -> SqlResult<()> {
    let db = write_conn();
    delete_sessions_inner(&db, sessions)
}

pub(crate) fn delete_sessions_inner(
    conn: &Connection,
    sessions: &[(i64, String)],
) -> SqlResult<()> {
    if sessions.is_empty() {
        return Ok(());
    }
    let tx = conn.unchecked_transaction()?;
    {
        let mut delete = tx.prepare_cached(
            "DELETE FROM agent_node_sessions WHERE node_id = ?1 AND session_id = ?2 \
             AND NOT EXISTS (SELECT 1 FROM agent_nodes n \
                 WHERE n.id = ?1 AND n.cli_session_id = ?2) \
             AND NOT EXISTS (SELECT 1 FROM agent_node_usage_records r \
                 WHERE r.node_id = ?1 AND r.session_id = ?2)",
        )?;
        for (node_id, session_id) in sessions {
            delete.execute(params![node_id, session_id])?;
        }
    }
    delete_orphans(&tx)?;
    tx.commit()
}

pub fn counts_by_node(node_ids: &[i64], since: i64) -> SqlResult<HashMap<i64, NodeCounts>> {
    let conn = read_conn()?;
    counts_by_node_inner(&conn, node_ids, since)
}

pub(crate) fn counts_by_node_inner(
    conn: &Connection,
    node_ids: &[i64],
    since: i64,
) -> SqlResult<HashMap<i64, NodeCounts>> {
    let mut out: HashMap<i64, NodeCounts> = HashMap::new();
    if node_ids.is_empty() {
        return Ok(out);
    }
    let sql = format!(
        "SELECT node_id, subagent, COUNT(*), SUM(input_tokens), SUM(output_tokens), \
             SUM(cache_read_tokens), SUM(cache_write_tokens), SUM(reasoning_tokens), \
             MAX(occurred_at) \
         FROM agent_node_usage_records WHERE node_id IN ({}) AND occurred_at >= ? \
         GROUP BY node_id, subagent",
        placeholders(node_ids.len())
    );
    let mut values: Vec<i64> = node_ids.to_vec();
    values.push(since);
    let mut stmt = conn.prepare_cached(&sql)?;
    let rows = stmt.query_map(params_from_iter(values), |row| {
        let input: i64 = row.get(3)?;
        let output: i64 = row.get(4)?;
        let cache_read: i64 = row.get(5)?;
        let cache_write: i64 = row.get(6)?;
        Ok((
            row.get::<_, i64>(0)?,
            row.get::<_, bool>(1)?,
            ObservedTokenCounts {
                requests: row.get(2)?,
                input_tokens: input,
                output_tokens: output,
                cache_read_tokens: cache_read,
                cache_write_tokens: cache_write,
                reasoning_tokens: row.get(7)?,
                total_tokens: input + output + cache_read + cache_write,
            },
            row.get::<_, Option<i64>>(8)?,
        ))
    })?;
    for row in rows {
        let (node_id, subagent, counts, last) = row?;
        let entry = out.entry(node_id).or_default();
        entry.totals.add(&counts);
        if subagent {
            entry.subagent.add(&counts);
        }
        entry.last_observed_at = entry.last_observed_at.max(last);
    }
    Ok(out)
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RunCounts {
    pub run_id: i64,
    pub circuit_id: i64,
    pub circuit_name: String,
    pub state: String,
    pub started_at: i64,
    pub ended_at: Option<i64>,
    pub nodes: u32,
    pub totals: ObservedTokenCounts,
}

pub const RUN_LIMIT: usize = 20;

pub fn circuit_run_counts(mesh_id: i64, since: i64, now: i64) -> SqlResult<Vec<RunCounts>> {
    let conn = read_conn()?;
    circuit_run_counts_inner(&conn, mesh_id, since, now)
}

pub(crate) const CIRCUIT_RUN_COUNTS_SQL: &str = "WITH runs AS ( \
     SELECT r.id, r.circuit_id, c.name AS circuit_name, r.state, \
         unixepoch(r.created_at) AS started, \
         CASE WHEN r.state IN ('completed', 'failed', 'cancelled') \
             THEN unixepoch(r.updated_at) END AS ended \
     FROM autopilot_circuit_runs r \
     JOIN autopilot_circuits c ON c.id = r.circuit_id \
     WHERE r.mesh_id = ?1 \
 ), \
 members AS ( \
     SELECT DISTINCT s.run_id, s.agent_node_id AS node_id \
     FROM runs CROSS JOIN autopilot_circuit_run_steps s \
         ON s.run_id = runs.id \
     WHERE s.agent_node_id IS NOT NULL \
 ) \
 SELECT runs.id, runs.circuit_id, runs.circuit_name, runs.state, runs.started, \
     runs.ended, COUNT(DISTINCT m.node_id), COUNT(u.record_key), \
     COALESCE(SUM(u.input_tokens), 0), COALESCE(SUM(u.output_tokens), 0), \
     COALESCE(SUM(u.cache_read_tokens), 0), COALESCE(SUM(u.cache_write_tokens), 0), \
     COALESCE(SUM(u.reasoning_tokens), 0) \
 FROM runs \
 JOIN members m ON m.run_id = runs.id \
 LEFT JOIN agent_node_usage_records u ON u.node_id = m.node_id \
     AND u.occurred_at >= MAX(runs.started, ?2) \
     AND u.occurred_at <= COALESCE(runs.ended, ?3) \
 WHERE runs.started IS NOT NULL AND COALESCE(runs.ended, ?3) >= ?2 \
 GROUP BY runs.id \
 HAVING COUNT(u.record_key) > 0 \
 ORDER BY runs.started DESC, runs.id DESC \
 LIMIT ?4";

pub(crate) fn circuit_run_counts_inner(
    conn: &Connection,
    mesh_id: i64,
    since: i64,
    now: i64,
) -> SqlResult<Vec<RunCounts>> {
    let mut stmt = conn.prepare_cached(CIRCUIT_RUN_COUNTS_SQL)?;
    let rows = stmt.query_map(params![mesh_id, since, now, RUN_LIMIT as i64], |row| {
        let input: i64 = row.get(8)?;
        let output: i64 = row.get(9)?;
        let cache_read: i64 = row.get(10)?;
        let cache_write: i64 = row.get(11)?;
        Ok(RunCounts {
            run_id: row.get(0)?,
            circuit_id: row.get(1)?,
            circuit_name: row.get(2)?,
            state: row.get(3)?,
            started_at: row.get(4)?,
            ended_at: row.get(5)?,
            nodes: row.get(6)?,
            totals: ObservedTokenCounts {
                requests: row.get(7)?,
                input_tokens: input,
                output_tokens: output,
                cache_read_tokens: cache_read,
                cache_write_tokens: cache_write,
                reasoning_tokens: row.get(12)?,
                total_tokens: input + output + cache_read + cache_write,
            },
        })
    })?;
    rows.collect()
}

pub fn session_context(
    node_id: i64,
    session_id: &str,
) -> SqlResult<(Option<ObservedContextUse>, Option<String>)> {
    let conn = read_conn()?;
    session_context_inner(&conn, node_id, session_id)
}

pub(crate) fn session_context_inner(
    conn: &Connection,
    node_id: i64,
    session_id: &str,
) -> SqlResult<(Option<ObservedContextUse>, Option<String>)> {
    let context = conn
        .prepare_cached(
            "SELECT context_used_tokens, context_window_tokens, context_at \
             FROM agent_node_usage_sources \
             WHERE node_id = ?1 AND session_id = ?2 AND context_used_tokens IS NOT NULL \
             ORDER BY COALESCE(context_at, 0) DESC LIMIT 1",
        )?
        .query_row(params![node_id, session_id], |row| {
            Ok(ObservedContextUse {
                used_tokens: row.get(0)?,
                window_tokens: row.get(1)?,
                observed_at: row.get(2)?,
            })
        })
        .optional()?;
    let model = conn
        .prepare_cached(
            "SELECT model FROM agent_node_usage_sources \
             WHERE node_id = ?1 AND session_id = ?2 AND model IS NOT NULL \
             ORDER BY COALESCE(context_at, 0) DESC LIMIT 1",
        )?
        .query_row(params![node_id, session_id], |row| row.get(0))
        .optional()?;
    Ok((context, model))
}

#[cfg(test)]
#[path = "node_usage_tests.rs"]
mod tests;
