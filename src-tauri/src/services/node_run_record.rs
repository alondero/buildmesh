use chrono::Utc;
use serde::Serialize;
use ts_rs::TS;

use crate::models::{AgentHistoryEntry, AgentNode, SessionStatus};
use crate::read_outcome::{ReadOutcome, Unavailable};
use crate::services::transcript_reader::run_record::TranscriptRunRecord;
use crate::services::transcript_reader::UnavailableReason;

#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct RepositoryRecord {
    pub change_set: Option<RunChangeSet>,
    pub commits: Vec<RunCommit>,
    pub commits_truncated: bool,
    pub error: Option<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, TS)]
#[ts(export, export_to = "NodeRunRecord.ts")]
pub struct RunChangeSet {
    #[ts(as = "i32")]
    pub total: usize,
    #[ts(as = "i32")]
    pub added: usize,
    #[ts(as = "i32")]
    pub modified: usize,
    #[ts(as = "i32")]
    pub deleted: usize,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, TS)]
#[ts(export, export_to = "NodeRunRecord.ts")]
pub struct RunCommit {
    pub short_sha: String,
    pub summary: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, TS)]
#[ts(export, export_to = "NodeRunRecord.ts")]
pub struct NodeRunRecord {
    #[ts(as = "i32")]
    pub node_id: i64,
    pub status: SessionStatus,
    #[ts(type = "number")]
    pub observed_at_ms: i64,
    #[ts(type = "number | null")]
    pub status_since_ms: Option<i64>,
    #[ts(type = "number | null")]
    pub session_started_at_ms: Option<i64>,
    #[ts(type = "number")]
    pub created_at_ms: i64,
    pub change_set: Option<RunChangeSet>,
    pub commits: Vec<RunCommit>,
    pub commits_truncated: bool,
    pub repository_error: Option<String>,
    pub transcript: Option<TranscriptRunRecord>,
    pub transcript_unavailable: Option<UnavailableReason>,
}

impl From<crate::git::state::BranchCommit> for RunCommit {
    fn from(commit: crate::git::state::BranchCommit) -> Self {
        Self {
            short_sha: commit.short_sha,
            summary: commit.summary,
        }
    }
}

pub fn compose(
    entry: &AgentHistoryEntry,
    repository: RepositoryRecord,
    transcript: Result<TranscriptRunRecord, UnavailableReason>,
    observed_at_ms: i64,
) -> NodeRunRecord {
    let (transcript, transcript_unavailable) = match transcript {
        Ok(record) => (Some(record), None),
        Err(reason) => (None, Some(reason)),
    };
    NodeRunRecord {
        node_id: entry.node.id,
        status: entry.node.status,
        observed_at_ms,
        status_since_ms: entry.node.status_changed_at.map(|at| at.timestamp_millis()),
        session_started_at_ms: entry.session_started_at,
        created_at_ms: entry.node.created_at.timestamp_millis(),
        change_set: repository.change_set,
        commits: repository.commits,
        commits_truncated: repository.commits_truncated,
        repository_error: repository.error,
        transcript,
        transcript_unavailable,
    }
}

fn read_repository(node: &AgentNode) -> RepositoryRecord {
    let baseline = crate::diff::baseline::node_baseline(node);
    let mut error = None;
    let change_set = match crate::git::state::changed_summary_at(
        &baseline.repo_path,
        crate::git::state::Baseline::BaseRef(baseline.base_ref.clone()),
    ) {
        Ok(summary) => Some(RunChangeSet {
            total: summary.total,
            added: summary.added,
            modified: summary.modified,
            deleted: summary.deleted,
        }),
        Err(failure) => {
            error = Some(failure.to_string());
            None
        }
    };
    let (commits, commits_truncated) =
        match crate::git::state::commits_since_base_at(&baseline.repo_path, &baseline.base_ref) {
            Ok(list) => (
                list.commits.into_iter().map(RunCommit::from).collect(),
                list.truncated,
            ),
            Err(failure) => {
                if error.is_none() {
                    error = Some(failure.to_string());
                }
                (Vec::new(), false)
            }
        };
    RepositoryRecord {
        change_set,
        commits,
        commits_truncated,
        error,
    }
}

pub fn read_blocking(node_id: i64) -> Result<NodeRunRecord, Unavailable> {
    let entry = ReadOutcome::absent_or_unavailable(crate::db::get_agent_history_entry(node_id))
        .into_result()?;
    let repository = read_repository(&entry.node);
    let transcript = crate::coordinator::enrichment::transcript_run_record(&entry.node);
    Ok(compose(
        &entry,
        repository,
        transcript,
        Utc::now().timestamp_millis(),
    ))
}

#[cfg(test)]
#[path = "node_run_record_tests.rs"]
mod tests;
