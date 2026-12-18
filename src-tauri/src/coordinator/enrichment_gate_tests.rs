use super::*;
use crate::models::Provider;

fn devin_node_without_session() -> AgentNode {
    AgentNode {
        path: r"F:\src\project".into(),
        provider: Provider::Devin.to_string(),
        cli_session_id: None,
        worktree_name: Some("gentle-fox".into()),
        use_worktree: true,
        ..Default::default()
    }
}

#[test]
fn devin_provider_passes_the_transcript_capability_gate() {
    let node = devin_node_without_session();
    assert_eq!(
        transcript_tail(&node, 10),
        TranscriptTail::Unavailable {
            reason: UnavailableReason::NoSession
        }
    );
    assert_eq!(
        digest_enrichment(&node),
        Some(TranscriptTail::Unavailable {
            reason: UnavailableReason::NoSession
        })
    );
    assert_eq!(transcript_glance(&node), Err(UnavailableReason::NoSession));
}

fn devin_store() -> (tempfile::TempDir, std::path::PathBuf) {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("sessions.db");
    let conn = rusqlite::Connection::open(&path).unwrap();
    conn.execute_batch(
        "CREATE TABLE sessions (id TEXT PRIMARY KEY, main_chain_id INTEGER);
         CREATE TABLE message_nodes (
             session_id TEXT NOT NULL,
             node_id INTEGER NOT NULL,
             parent_node_id INTEGER,
             chat_message TEXT NOT NULL,
             UNIQUE(session_id, node_id)
         );
         INSERT INTO sessions VALUES ('melodic-license', 3);
         INSERT INTO message_nodes VALUES
             ('melodic-license', 0, NULL, '{\"role\":\"system\",\"content\":\"prefix\"}'),
             ('melodic-license', 1, 0, '{\"role\":\"user\",\"content\":\"Ship the transcript reader\",\"metadata\":{\"is_user_input\":true,\"telemetry\":{\"source\":\"user\"}}}'),
             ('melodic-license', 2, 1, '{\"role\":\"assistant\",\"content\":\"\",\"tool_calls\":[{\"name\":\"exec\",\"arguments\":{\"command\":\"npm run verify\"}}]}'),
             ('melodic-license', 3, 2, '{\"role\":\"assistant\",\"content\":\"Verification is green\",\"message_id\":\"assistant-final\",\"tool_calls\":[],\"metadata\":{\"created_at\":\"2026-12-02T10:00:01Z\",\"finish_reason\":\"stop\"}}');",
    )
    .unwrap();
    (dir, path)
}

#[test]
fn devin_node_glance_reads_the_sqlite_store_through_the_gate() {
    let (_dir, store) = devin_store();
    let sessions_dir = store.parent().unwrap();
    let mut node = devin_node_without_session();
    node.cli_session_id = Some("melodic-license".into());
    let _env = crate::env::ENV_LOCK
        .lock()
        .unwrap_or_else(|error| error.into_inner());
    let glance = crate::env::with_env_vars(
        &[
            ("DEVIN_SESSIONS_DIR", Some(sessions_dir.as_os_str())),
            ("CHISEL_SESSION_DB", None),
        ],
        || transcript_glance(&node),
    )
    .unwrap();
    assert_eq!(
        glance.last_prompt.as_deref(),
        Some("Ship the transcript reader")
    );
    assert_eq!(
        glance.last_message.as_deref(),
        Some("Verification is green")
    );
    assert_eq!(glance.tool_calls_since_prompt, 1);
    assert_eq!(glance.activity[0].tool, "exec");
    assert_eq!(glance.activity[0].target.as_deref(), Some("npm run verify"));
}

#[test]
fn devin_circuit_report_uses_the_shared_transcript_format() {
    let (_dir, store) = devin_store();
    let sessions_dir = store.parent().unwrap();
    let mut node = devin_node_without_session();
    node.cli_session_id = Some("melodic-license".into());
    let _env = crate::env::ENV_LOCK
        .lock()
        .unwrap_or_else(|error| error.into_inner());
    let report = crate::env::with_env_vars(
        &[
            ("DEVIN_SESSIONS_DIR", Some(sessions_dir.as_os_str())),
            ("CHISEL_SESSION_DB", None),
        ],
        || circuit_report_snapshot(&node),
    )
    .unwrap();
    assert_eq!(report.text, "Verification is green");
    assert!(report.is_devin_final_reply());
    assert!(report.is_current());
}

fn node_without_session(provider: Provider) -> AgentNode {
    AgentNode {
        provider: provider.to_string(),
        ..devin_node_without_session()
    }
}

#[test]
fn a_transcriptless_provider_is_unsupported_without_reading_disk() {
    let node = node_without_session(Provider::Dsh);
    assert_eq!(
        transcript_tail(&node, 10),
        TranscriptTail::Unavailable {
            reason: UnavailableReason::Unsupported
        }
    );
    assert!(digest_enrichment(&node).is_none());
}

#[test]
fn freebuff_provider_passes_the_transcript_capability_gate() {
    let node = node_without_session(Provider::Freebuff);
    assert_eq!(
        transcript_tail(&node, 10),
        TranscriptTail::Unavailable {
            reason: UnavailableReason::NoSession
        }
    );
    assert_eq!(
        digest_enrichment(&node),
        Some(TranscriptTail::Unavailable {
            reason: UnavailableReason::NoSession
        })
    );
}

fn node_with_session(provider: Provider, session: &str) -> AgentNode {
    AgentNode {
        cli_session_id: Some(session.into()),
        ..node_without_session(provider)
    }
}

#[test]
fn unwired_harness_report_is_explicitly_unsupported_not_another_parser() {
    use crate::services::transcript_reader::report_snapshot::ReportReadError;
    for provider in [Provider::Kimi, Provider::Dsh, Provider::Terminal] {
        let label = format!("{provider:?}");
        assert_eq!(
            circuit_report_snapshot(&node_with_session(provider, "sid")).err(),
            Some(ReportReadError::Unsupported),
            "{label} has no wired report adapter"
        );
    }
}

#[test]
fn unwired_harness_dispatch_preserves_the_spine_and_flags_unavailable() {
    use crate::coordinator::node_digest::{layered, Enrichment, EnrichmentUnavailable};
    use crate::models::SessionStatus;

    for provider in [Provider::Kimi, Provider::Dsh, Provider::Terminal] {
        let mut node = node_with_session(provider, "a-claude-session-id");
        node.id = 1877;
        node.name = "Waiting node".into();
        node.status = SessionStatus::AwaitingInput;
        assert_eq!(TranscriptFormat::for_harness(&node.provider), None);
        let rich = digest_enrichment(&node);
        let changed_at = chrono::DateTime::parse_from_rfc3339("2026-09-23T10:00:00Z")
            .unwrap()
            .with_timezone(&chrono::Utc);
        let digest = layered(&node, "Transcript mesh", changed_at, rich.as_ref());
        assert_eq!(digest.id, 1877);
        assert_eq!(digest.name, "Waiting node");
        assert_eq!(digest.mesh, "Transcript mesh");
        assert_eq!(digest.status, "awaiting_input");
        assert!(digest.needs_feedback);
        assert_eq!(digest.waiting_since, Some(changed_at));
        assert_eq!(digest.last_activity, changed_at);
        assert_eq!(
            digest.enrichment,
            Enrichment::Unavailable {
                reason: EnrichmentUnavailable::Unsupported,
            }
        );
        assert_eq!(
            transcript_tail(&node, 1),
            TranscriptTail::unavailable(UnavailableReason::Unsupported)
        );
    }
}

#[test]
fn scrub_run_record_masks_secrets_in_prompts_commands_and_final_message() {
    use crate::services::transcript_reader::run_record::{
        RunCommandKind, RunCommandStatus, RunRecordCommand,
    };
    use crate::services::transcript_reader::TranscriptRunRecord;
    let record = TranscriptRunRecord {
        prompts: vec!["use password=swordfish".to_string()],
        commands: vec![RunRecordCommand {
            command: "curl -H 'Authorization: Bearer abc123def456ghi789'".to_string(),
            kind: RunCommandKind::Other,
            status: RunCommandStatus::Unknown,
            exit_code: None,
        }],
        final_message: Some(
            "exported GITHUB_TOKEN=ghp_ABCDEFGHIJKLMNOPQRSTUVWXYZ012345".to_string(),
        ),
        truncated_prompts: false,
        truncated_commands: false,
    };
    let scrubbed = scrub_run_record(record);
    assert_eq!(scrubbed.prompts[0], "use password=[REDACTED]");
    assert_eq!(
        scrubbed.commands[0].command,
        "curl -H 'Authorization: Bearer [REDACTED]'"
    );
    assert_eq!(
        scrubbed.final_message.unwrap(),
        "exported GITHUB_TOKEN=[REDACTED]"
    );
}
