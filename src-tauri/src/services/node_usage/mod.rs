pub(crate) mod parse;

use std::collections::HashMap;
use std::fs;
use std::io::{BufRead, BufReader, Seek, SeekFrom};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicI64, Ordering};

use crate::db::node_usage::{
    self as store, ContextRow, NodeCounts, NodeSession, RemovedNode, SourceScan, SourceState,
    StaleSession, UsageRow,
};
use crate::models::{
    AgentNode, CircuitRunTokenUse, MeshTokenUseReport, NodeTokenUse, NodeTokenUseReport,
    ObservedTokenCounts, ObservedTokenUseKind, TokenUseAvailability,
};
use crate::services::transcript_reader::{self, TranscriptFormat};
use parse::{CodexCumulative, ParsedUsage};

pub const RETENTION_DAYS: u32 = 30;
const DAY_SECS: i64 = 24 * 60 * 60;
const MAX_SCAN_BYTES: u64 = 64 * 1024 * 1024;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum CounterFormat {
    Claude,
    Codex,
}

impl CounterFormat {
    fn transcript(self) -> TranscriptFormat {
        match self {
            Self::Claude => TranscriptFormat::ClaudeCode,
            Self::Codex => TranscriptFormat::Codex,
        }
    }
}

pub(crate) fn counter_format_for(provider: crate::models::Provider) -> Option<CounterFormat> {
    let adapter = provider.adapter();
    if !adapter.descriptor().produces_readable_transcript {
        return None;
    }
    match TranscriptFormat::for_harness(adapter.id())? {
        TranscriptFormat::ClaudeCode => Some(CounterFormat::Claude),
        TranscriptFormat::Codex => Some(CounterFormat::Codex),
        _ => None,
    }
}

fn session_provider(stored: &str) -> crate::models::Provider {
    crate::circuit::strategy::provider_for_stored(stored)
        .or_else(|| crate::circuit::strategy::provider_for_id(stored))
        .unwrap_or_else(|| crate::preferences::resolve_harness_provider(stored))
}

fn node_provider(node: &AgentNode) -> crate::models::Provider {
    crate::circuit::strategy::provider_for_agent(node)
        .unwrap_or_else(|| crate::preferences::resolve_harness_provider(&node.provider))
}

fn clamp_period(period_days: u32) -> u32 {
    period_days.clamp(1, RETENTION_DAYS)
}

fn now_secs() -> i64 {
    chrono::Utc::now().timestamp()
}

static LAST_PRUNE: AtomicI64 = AtomicI64::new(0);
const PRUNE_EVERY_SECS: i64 = 60 * 60;

fn prune_expired(now: i64) {
    let last = LAST_PRUNE.load(Ordering::Relaxed);
    if now - last < PRUNE_EVERY_SECS
        || LAST_PRUNE
            .compare_exchange(last, now, Ordering::Relaxed, Ordering::Relaxed)
            .is_err()
    {
        return;
    }
    if let Err(error) = prune_now(retention_cutoff(now)) {
        tracing::warn!("node usage: retention prune failed: {error}");
    }
}

pub(crate) fn prune_now(cutoff: i64) -> Result<(), String> {
    store::prune_expired(cutoff).map_err(|e| e.to_string())?;
    let candidates = store::stale_session_candidates(cutoff).map_err(|e| e.to_string())?;
    let stale: Vec<(i64, String)> = candidates
        .into_iter()
        .filter(|candidate| session_is_stale(candidate, cutoff))
        .map(|candidate| (candidate.node_id, candidate.session_id))
        .collect();
    store::delete_sessions(&stale).map_err(|e| e.to_string())
}

pub(crate) fn session_is_stale(candidate: &StaleSession, cutoff: i64) -> bool {
    if counter_format_for(session_provider(&candidate.provider)).is_none()
        && counter_format_for(session_provider(&candidate.node_provider)).is_none()
    {
        return true;
    }
    if candidate.sources.is_empty() {
        return false;
    }
    candidate
        .sources
        .iter()
        .all(|source| match fs::metadata(source) {
            Ok(meta) => meta
                .modified()
                .ok()
                .and_then(|time| time.duration_since(std::time::UNIX_EPOCH).ok())
                .is_some_and(|since| (since.as_secs() as i64) < cutoff),
            Err(error) => {
                error.kind() == std::io::ErrorKind::NotFound
                    && Path::new(source).parent().is_some_and(Path::is_dir)
            }
        })
}

fn retention_cutoff(now: i64) -> i64 {
    now - i64::from(RETENTION_DAYS) * DAY_SECS
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub(crate) struct TranscriptRead {
    pub read: bool,
    pub unreadable: bool,
}

pub fn node_usage(node_id: i64, period_days: u32) -> Result<NodeTokenUseReport, String> {
    let period_days = clamp_period(period_days);
    let now = now_secs();
    let since = now - i64::from(period_days) * DAY_SECS;
    let node = crate::db::agent_node::get_agent_node_by_id(node_id)
        .map_err(|error| format!("read node {node_id}: {error}"))?;
    let sessions = store::sessions_for_nodes(&[node_id]).map_err(|e| e.to_string())?;
    let states = store::source_states(node_id).map_err(|e| e.to_string())?;
    let read = ingest_node(&node, &sessions, now, states)?;
    prune_expired(now);
    let counts = store::counts_by_node(&[node_id], since).map_err(|e| e.to_string())?;
    let entry = node_entry(&node, false, &sessions, read, counts.get(&node_id))?;
    Ok(NodeTokenUseReport {
        period_days,
        since,
        node: entry,
    })
}

pub fn mesh_usage(mesh_id: i64, period_days: u32) -> Result<MeshTokenUseReport, String> {
    let period_days = clamp_period(period_days);
    let now = now_secs();
    let since = now - i64::from(period_days) * DAY_SECS;
    let nodes = crate::db::agent_node::list_active_agent_nodes_by_mesh(mesh_id)
        .map_err(|error| format!("read nodes of mesh {mesh_id}: {error}"))?;
    let removed = store::removed_nodes_for_mesh(mesh_id).map_err(|e| e.to_string())?;
    let mut ids: Vec<i64> = nodes.iter().map(|node| node.id).collect();
    ids.extend(removed.iter().map(|entry| entry.node_id));
    let sessions = store::sessions_for_nodes(&ids).map_err(|e| e.to_string())?;
    let mut states = store::source_states_for_nodes(&ids).map_err(|e| e.to_string())?;
    let mut by_node: HashMap<i64, Vec<NodeSession>> = HashMap::new();
    for session in sessions {
        by_node.entry(session.node_id).or_default().push(session);
    }
    let sessions_of = |node_id: i64| by_node.get(&node_id).map(Vec::as_slice).unwrap_or(&[]);

    let mut reads = HashMap::new();
    for node in nodes
        .iter()
        .chain(removed.iter().filter_map(|r| r.node.as_ref()))
    {
        let states = states.remove(&node.id).unwrap_or_default();
        reads.insert(
            node.id,
            ingest_node(node, sessions_of(node.id), now, states)?,
        );
    }
    prune_expired(now);
    let counts = store::counts_by_node(&ids, since).map_err(|e| e.to_string())?;
    let runs = store::circuit_run_counts(mesh_id, since, now)
        .map_err(|e| e.to_string())?
        .into_iter()
        .map(|run| CircuitRunTokenUse {
            run_id: run.run_id,
            circuit_id: run.circuit_id,
            circuit_name: run.circuit_name,
            state: run.state,
            started_at: run.started_at,
            ended_at: run.ended_at,
            nodes: run.nodes,
            totals: run.totals,
        })
        .collect();

    let mut entries = Vec::with_capacity(ids.len());
    for node in &nodes {
        entries.push(node_entry(
            node,
            false,
            sessions_of(node.id),
            reads[&node.id],
            counts.get(&node.id),
        )?);
    }
    for entry in &removed {
        if let Some(listed) = removed_entry(
            entry,
            mesh_id,
            sessions_of(entry.node_id),
            reads.get(&entry.node_id).copied(),
            counts.get(&entry.node_id),
            since,
        )? {
            entries.push(listed);
        }
    }
    Ok(mesh_report(mesh_id, period_days, since, entries, runs))
}

pub(crate) fn mesh_report(
    mesh_id: i64,
    period_days: u32,
    since: i64,
    mut nodes: Vec<NodeTokenUse>,
    circuit_runs: Vec<CircuitRunTokenUse>,
) -> MeshTokenUseReport {
    let mut totals = ObservedTokenCounts::default();
    let mut subagent = ObservedTokenCounts::default();
    for node in &nodes {
        totals.add(&node.totals);
        subagent.add(&node.subagent);
    }
    nodes.sort_by(|a, b| {
        let observed = |n: &NodeTokenUse| n.availability == TokenUseAvailability::Observed;
        observed(b)
            .cmp(&observed(a))
            .then(b.totals.total_tokens.cmp(&a.totals.total_tokens))
            .then(a.node_id.cmp(&b.node_id))
    });
    MeshTokenUseReport {
        kind: ObservedTokenUseKind::ObservedTokenUse,
        mesh_id,
        period_days,
        since,
        totals,
        subagent,
        nodes,
        circuit_runs,
    }
}

pub(crate) fn availability(
    readable: bool,
    sessions: usize,
    transcript: TranscriptRead,
    has_counts: bool,
) -> TokenUseAvailability {
    if has_counts || (readable && transcript.read) {
        TokenUseAvailability::Observed
    } else if !readable {
        TokenUseAvailability::Unsupported
    } else if sessions == 0 {
        TokenUseAvailability::NoSession
    } else if transcript.unreadable {
        TokenUseAvailability::TranscriptUnreadable
    } else {
        TokenUseAvailability::TranscriptMissing
    }
}

fn node_entry(
    node: &AgentNode,
    removed: bool,
    sessions: &[NodeSession],
    transcript: TranscriptRead,
    counts: Option<&NodeCounts>,
) -> Result<NodeTokenUse, String> {
    let provider = node_provider(node);
    let readable = counter_format_for(provider).is_some();
    let (context, model) = match node.cli_session_id.as_deref().filter(|id| !id.is_empty()) {
        Some(session) => store::session_context(node.id, session).map_err(|e| e.to_string())?,
        None => (None, None),
    };
    let counts = counts.cloned().unwrap_or_default();
    Ok(NodeTokenUse {
        kind: ObservedTokenUseKind::ObservedTokenUse,
        node_id: node.id,
        mesh_id: node.mesh_id,
        node_name: Some(node.name.clone()),
        removed,
        harness: Some(provider.adapter().id().to_string()),
        availability: availability(
            readable,
            sessions.len(),
            transcript,
            counts.totals.requests > 0,
        ),
        totals: counts.totals,
        subagent: counts.subagent,
        context,
        model,
        sessions: sessions.len() as u32,
        last_observed_at: counts.last_observed_at,
    })
}

fn removed_entry(
    removed: &RemovedNode,
    mesh_id: i64,
    sessions: &[NodeSession],
    transcript: Option<TranscriptRead>,
    counts: Option<&NodeCounts>,
    since: i64,
) -> Result<Option<NodeTokenUse>, String> {
    let has_counts = counts.is_some_and(|c| c.totals.requests > 0);
    let Some(node) = removed.node.as_ref() else {
        return Ok(counts.filter(|_| has_counts).map(|counts| NodeTokenUse {
            kind: ObservedTokenUseKind::ObservedTokenUse,
            node_id: removed.node_id,
            mesh_id,
            node_name: None,
            removed: true,
            harness: None,
            availability: TokenUseAvailability::Observed,
            totals: counts.totals.clone(),
            subagent: counts.subagent.clone(),
            context: None,
            model: None,
            sessions: sessions.len() as u32,
            last_observed_at: counts.last_observed_at,
        }));
    };
    let entry = node_entry(node, true, sessions, transcript.unwrap_or_default(), counts)?;
    let removed_in_period = removed.removed_at.is_some_and(|at| at >= since);
    let unknown = entry.availability != TokenUseAvailability::Observed;
    Ok((has_counts || (unknown && removed_in_period)).then_some(entry))
}

fn ingest_node(
    node: &AgentNode,
    sessions: &[NodeSession],
    now: i64,
    mut states: HashMap<String, SourceState>,
) -> Result<TranscriptRead, String> {
    let mut transcript = TranscriptRead::default();
    if sessions.is_empty() {
        return Ok(transcript);
    }
    let cutoff = retention_cutoff(now);
    let dir = crate::coordinator::enrichment::transcript_dir(node);
    let node_format = counter_format_for(node_provider(node));
    let mut scans: Vec<SourceScan> = Vec::new();
    for session in sessions {
        let mut formats: Vec<CounterFormat> =
            counter_format_for(session_provider(&session.provider))
                .into_iter()
                .collect();
        if let Some(format) = node_format.filter(|format| !formats.contains(format)) {
            formats.push(format);
        }
        let Some((format, main)) = formats.into_iter().find_map(|format| {
            transcript_reader::locate_session_transcript(
                format.transcript(),
                &session.session_id,
                &dir,
            )
            .map(|main| (format, main))
        }) else {
            continue;
        };
        for (path, subagent) in session_sources(format, &main) {
            let key = path.to_string_lossy().into_owned();
            let state = states.remove(&key).unwrap_or_default();
            match scan_source(format, &path, &state, subagent) {
                Ok(scanned) => {
                    if !subagent {
                        transcript.read = true;
                    }
                    let Some(scanned) = scanned else {
                        continue;
                    };
                    let scan = SourceScan {
                        node_id: node.id,
                        mesh_id: session.mesh_id,
                        session_id: session.session_id.clone(),
                        source_path: key,
                        state: scanned.state,
                        rows: scanned.rows,
                        context: scanned.context,
                        model: scanned.model,
                    };
                    scans.push(scan);
                }
                Err(error) => {
                    if !subagent {
                        transcript.unreadable = true;
                    }
                    tracing::debug!("node usage: skipping {}: {error}", path.display());
                }
            }
        }
    }
    store::record_source_scans(&scans, cutoff).map_err(|e| e.to_string())?;
    Ok(transcript)
}

pub(crate) fn session_sources(format: CounterFormat, main: &Path) -> Vec<(PathBuf, bool)> {
    let mut sources = vec![(main.to_path_buf(), false)];
    if format == CounterFormat::Claude {
        let subagents = main.with_extension("").join("subagents");
        if let Ok(entries) = fs::read_dir(&subagents) {
            let mut children: Vec<PathBuf> = entries
                .filter_map(Result::ok)
                .map(|entry| entry.path())
                .filter(|path| path.extension().is_some_and(|ext| ext == "jsonl"))
                .collect();
            children.sort();
            sources.extend(children.into_iter().map(|path| (path, true)));
        }
    }
    sources
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct ScannedSource {
    pub state: SourceState,
    pub rows: Vec<UsageRow>,
    pub context: Option<ContextRow>,
    pub model: Option<String>,
}

pub(crate) fn scan_source(
    format: CounterFormat,
    path: &Path,
    state: &SourceState,
    subagent: bool,
) -> std::io::Result<Option<ScannedSource>> {
    let meta = fs::metadata(path)?;
    if !meta.is_file() {
        return Err(std::io::Error::new(
            std::io::ErrorKind::InvalidInput,
            "transcript path is not a file",
        ));
    }
    let len = meta.len() as i64;
    let mtime_ms = meta
        .modified()
        .ok()
        .and_then(|time| time.duration_since(std::time::UNIX_EPOCH).ok())
        .map_or(0, |since| since.as_millis() as i64);
    let rewritten = len == state.scanned_len
        && state.scanned_mtime_ms != 0
        && mtime_ms != state.scanned_mtime_ms;
    if len == state.scanned_len && !rewritten {
        return Ok(None);
    }
    let restart = len < state.scanned_len || rewritten;
    let start = if restart { 0 } else { state.scanned_len };
    let (lines, consumed) = read_complete_lines(path, start as u64)?;
    let mtime_ms = fs::metadata(path)
        .ok()
        .and_then(|meta| meta.modified().ok())
        .and_then(|time| time.duration_since(std::time::UNIX_EPOCH).ok())
        .map_or(mtime_ms, |since| since.as_millis() as i64);
    if consumed == 0 && !restart {
        return Ok(None);
    }
    let fallback_at = mtime_ms / 1000;
    let (parsed, resume_state) = match format {
        CounterFormat::Claude => (parse::parse_claude(lines.into_iter(), subagent), None),
        CounterFormat::Codex => {
            let previous = if restart {
                None
            } else {
                state
                    .resume_state
                    .as_deref()
                    .and_then(CodexCumulative::decode)
            };
            let codex = parse::parse_codex(lines.into_iter(), previous);
            (codex.usage, codex.last.map(|last| last.encode()))
        }
    };
    Ok(Some(scanned(
        parsed,
        fallback_at,
        SourceState {
            scanned_len: start + consumed as i64,
            scanned_mtime_ms: mtime_ms,
            resume_state,
        },
    )))
}

fn scanned(parsed: ParsedUsage, fallback_at: i64, state: SourceState) -> ScannedSource {
    ScannedSource {
        state,
        rows: parsed
            .records
            .into_iter()
            .map(|record| UsageRow {
                key: record.key,
                occurred_at: record.occurred_at.unwrap_or(fallback_at),
                subagent: record.subagent,
                input: record.counts.input,
                output: record.counts.output,
                cache_read: record.counts.cache_read,
                cache_write: record.counts.cache_write,
                reasoning: record.counts.reasoning,
            })
            .collect(),
        context: parsed.context.map(|context| ContextRow {
            used_tokens: context.used_tokens,
            window_tokens: context.window_tokens,
            observed_at: context.observed_at,
        }),
        model: parsed.model,
    }
}

fn read_complete_lines(path: &Path, start: u64) -> std::io::Result<(Vec<String>, u64)> {
    let mut file = fs::File::open(path)?;
    file.seek(SeekFrom::Start(start))?;
    let mut reader = BufReader::new(file);
    let mut lines = Vec::new();
    let mut consumed = 0u64;
    let mut buf = Vec::new();
    loop {
        buf.clear();
        let read = reader.read_until(b'\n', &mut buf)? as u64;
        if read == 0 || buf.last() != Some(&b'\n') {
            break;
        }
        consumed += read;
        lines.push(
            String::from_utf8_lossy(&buf[..buf.len() - 1])
                .trim_end_matches('\r')
                .to_string(),
        );
        if consumed >= MAX_SCAN_BYTES {
            break;
        }
    }
    Ok((lines, consumed))
}

#[cfg(test)]
#[path = "mod_tests.rs"]
mod tests;
