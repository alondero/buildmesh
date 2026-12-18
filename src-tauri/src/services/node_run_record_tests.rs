use super::*;
use crate::models::{AgentNode, Provider};
use crate::services::transcript_reader::run_record::{
    RunCommandKind, RunCommandStatus, RunRecordCommand,
};
use chrono::TimeZone;

fn entry(provider: Provider) -> AgentHistoryEntry {
    AgentHistoryEntry {
        node: AgentNode {
            id: 9,
            provider: provider.to_string(),
            status: SessionStatus::Running,
            created_at: chrono::Utc.timestamp_millis_opt(1_000).unwrap(),
            status_changed_at: Some(chrono::Utc.timestamp_millis_opt(5_000).unwrap()),
            ..Default::default()
        },
        session_started_at: Some(4_000),
    }
}

fn repository() -> RepositoryRecord {
    RepositoryRecord {
        change_set: Some(RunChangeSet {
            total: 3,
            added: 1,
            modified: 2,
            deleted: 0,
        }),
        commits: vec![RunCommit {
            short_sha: "abc1234".into(),
            summary: "Fix redirect".into(),
        }],
        commits_truncated: false,
        error: None,
    }
}

fn transcript() -> TranscriptRunRecord {
    TranscriptRunRecord {
        prompts: vec!["Fix the redirect".into()],
        commands: vec![RunRecordCommand {
            command: "npm test".into(),
            kind: RunCommandKind::Test,
            status: RunCommandStatus::Failed,
            exit_code: Some(1),
        }],
        final_message: Some("All tests pass".into()),
        truncated_prompts: false,
        truncated_commands: false,
    }
}

#[test]
fn a_readable_transcript_layers_over_own_records() {
    let record = compose(
        &entry(Provider::Anthropic),
        repository(),
        Ok(transcript()),
        7_000,
    );
    assert_eq!(record.node_id, 9);
    assert_eq!(record.status, SessionStatus::Running);
    assert_eq!(record.observed_at_ms, 7_000);
    assert_eq!(record.status_since_ms, Some(5_000));
    assert_eq!(record.session_started_at_ms, Some(4_000));
    assert_eq!(record.created_at_ms, 1_000);
    assert_eq!(record.change_set.unwrap().total, 3);
    assert_eq!(record.commits[0].short_sha, "abc1234");
    assert_eq!(record.transcript, Some(transcript()));
    assert_eq!(record.transcript_unavailable, None);
    assert_eq!(record.repository_error, None);
}

#[test]
fn an_unreadable_transcript_keeps_own_records_and_names_the_reason() {
    let record = compose(
        &entry(Provider::Anthropic),
        repository(),
        Err(UnavailableReason::NoTranscript),
        7_000,
    );
    assert_eq!(record.transcript, None);
    assert_eq!(
        record.transcript_unavailable,
        Some(UnavailableReason::NoTranscript)
    );
    assert_eq!(record.change_set.unwrap().total, 3);
    assert_eq!(record.commits.len(), 1);
    assert_eq!(record.status_since_ms, Some(5_000));
}

#[test]
fn a_repository_error_still_preserves_the_transcript_layer() {
    let record = compose(
        &entry(Provider::Anthropic),
        RepositoryRecord {
            error: Some("repository not found".into()),
            ..Default::default()
        },
        Ok(transcript()),
        7_000,
    );
    assert_eq!(record.change_set, None);
    assert!(record.commits.is_empty());
    assert_eq!(
        record.repository_error.as_deref(),
        Some("repository not found")
    );
    assert_eq!(record.transcript, Some(transcript()));
}

#[test]
fn a_harness_without_a_transcript_is_unsupported_without_reading_disk() {
    let node = AgentNode {
        provider: Provider::Terminal.to_string(),
        cli_session_id: Some("anything".to_string()),
        ..Default::default()
    };
    assert_eq!(
        crate::coordinator::enrichment::transcript_run_record(&node),
        Err(UnavailableReason::Unsupported)
    );
}

#[test]
fn a_node_without_a_session_reports_no_session() {
    let node = AgentNode {
        provider: Provider::Anthropic.to_string(),
        path: "X:\\src\\proj".to_string(),
        cli_session_id: None,
        ..Default::default()
    };
    assert_eq!(
        crate::coordinator::enrichment::transcript_run_record(&node),
        Err(UnavailableReason::NoSession)
    );
}

#[test]
fn the_wire_shape_is_flat_and_snake_case() {
    let record = compose(
        &entry(Provider::Anthropic),
        repository(),
        Err(UnavailableReason::ShapeChanged),
        7_000,
    );
    let json = serde_json::to_value(&record).unwrap();
    assert_eq!(json["node_id"], 9);
    assert_eq!(json["status"], "running");
    assert_eq!(json["transcript"], serde_json::Value::Null);
    assert_eq!(json["transcript_unavailable"], "shape_changed");
    assert_eq!(json["change_set"]["total"], 3);
    assert_eq!(json["commits"][0]["short_sha"], "abc1234");
    assert_eq!(json["status_since_ms"], 5_000);
}
