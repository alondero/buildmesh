use super::*;
use std::io::Write;

fn claude_line(id: &str, output: i64, stamp: &str) -> String {
    format!(
        r#"{{"type":"assistant","timestamp":"{stamp}","message":{{"id":"{id}","model":"claude-opus-5-5","usage":{{"input_tokens":4,"cache_read_input_tokens":1000,"cache_creation_input_tokens":20,"output_tokens":{output}}}}}}}"#
    )
}

fn codex_line(input: i64, cached: i64, output: i64) -> String {
    format!(
        r#"{{"timestamp":"2026-12-01T10:00:00Z","type":"event_msg","payload":{{"type":"token_count","info":{{"total_token_usage":{{"input_tokens":{input},"cached_input_tokens":{cached},"output_tokens":{output},"reasoning_output_tokens":0,"total_tokens":{}}},"last_token_usage":{{"input_tokens":10,"output_tokens":5,"total_tokens":15}},"model_context_window":272000}}}}}}"#,
        input + output
    )
}

fn append(path: &Path, text: &str) {
    let mut file = fs::OpenOptions::new()
        .create(true)
        .append(true)
        .open(path)
        .unwrap();
    file.write_all(text.as_bytes()).unwrap();
}

#[test]
fn claude_scan_reads_only_new_complete_lines_and_waits_for_a_partial_one() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("s1.jsonl");
    let first = claude_line("msg_1", 30, "2026-12-01T10:00:00Z");
    append(&path, &format!("{first}\n"));

    let scanned = scan_source(CounterFormat::Claude, &path, &SourceState::default(), false)
        .unwrap()
        .expect("new lines");
    assert_eq!(scanned.rows.len(), 1);
    assert_eq!(scanned.rows[0].key, "claude:msg_1");
    assert_eq!(scanned.rows[0].occurred_at, 1_796_119_200);
    assert_eq!(scanned.state.scanned_len, first.len() as i64 + 1);
    assert_eq!(scanned.context.as_ref().unwrap().used_tokens, 1024);
    assert_eq!(scanned.model.as_deref(), Some("claude-opus-5-5"));

    assert_eq!(
        scan_source(CounterFormat::Claude, &path, &scanned.state, false).unwrap(),
        None
    );

    let second = claude_line("msg_2", 50, "2026-12-01T10:02:00Z");
    let (head, tail) = second.split_at(20);
    append(&path, head);
    assert_eq!(
        scan_source(CounterFormat::Claude, &path, &scanned.state, false).unwrap(),
        None
    );
    append(&path, &format!("{tail}\r\n"));
    let next = scan_source(CounterFormat::Claude, &path, &scanned.state, false)
        .unwrap()
        .expect("finished line");
    assert_eq!(next.rows.len(), 1);
    assert_eq!(next.rows[0].key, "claude:msg_2");
    assert_eq!(next.rows[0].output, 50);
    assert_eq!(
        next.state.scanned_len,
        fs::metadata(&path).unwrap().len() as i64
    );
}

#[test]
fn a_replaced_shorter_transcript_is_read_from_the_start() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("s1.jsonl");
    append(
        &path,
        &format!("{}\n", claude_line("msg_new", 7, "2026-12-01T10:00:00Z")),
    );
    let stale = SourceState {
        scanned_len: 1_000_000,
        scanned_mtime_ms: 0,
        resume_state: None,
    };
    let scanned = scan_source(CounterFormat::Claude, &path, &stale, false)
        .unwrap()
        .unwrap();
    assert_eq!(scanned.rows.len(), 1);
}

#[test]
fn a_transcript_rewritten_at_the_same_length_is_read_again_and_an_untouched_one_is_not() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("s1.jsonl");
    append(
        &path,
        &format!("{}\n", claude_line("msg_a", 7, "2026-12-01T10:00:00Z")),
    );
    let first = scan_source(CounterFormat::Claude, &path, &SourceState::default(), false)
        .unwrap()
        .unwrap();
    assert!(
        scan_source(CounterFormat::Claude, &path, &first.state, false)
            .unwrap()
            .is_none()
    );

    fs::write(
        &path,
        format!("{}\n", claude_line("msg_b", 7, "2026-12-01T10:00:00Z")),
    )
    .unwrap();
    let modified = (first.state.scanned_mtime_ms / 1000) + 5;
    fs::OpenOptions::new()
        .append(true)
        .open(&path)
        .unwrap()
        .set_modified(std::time::UNIX_EPOCH + std::time::Duration::from_secs(modified as u64))
        .unwrap();
    let again = scan_source(CounterFormat::Claude, &path, &first.state, false)
        .unwrap()
        .expect("same length, new content");
    assert_eq!(again.rows[0].key, "claude:msg_b");
}

#[test]
fn codex_scan_carries_the_cumulative_totals_between_reads() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("rollout.jsonl");
    append(&path, &format!("{}\n", codex_line(1000, 600, 100)));
    let first = scan_source(CounterFormat::Codex, &path, &SourceState::default(), false)
        .unwrap()
        .unwrap();
    assert_eq!(first.state.resume_state.as_deref(), Some("1000:600:100:0"));
    assert_eq!(first.context.as_ref().unwrap().window_tokens, Some(272_000));

    append(&path, &format!("{}\n", codex_line(1500, 900, 160)));
    let second = scan_source(CounterFormat::Codex, &path, &first.state, false)
        .unwrap()
        .unwrap();
    assert_eq!(second.rows.len(), 1);
    assert_eq!(second.rows[0].input, 200);
    assert_eq!(second.rows[0].cache_read, 300);
    assert_eq!(second.rows[0].output, 60);
}

#[test]
fn claude_sources_include_subagent_transcripts_marked_as_subagent() {
    let dir = tempfile::tempdir().unwrap();
    let main = dir.path().join("abc.jsonl");
    append(&main, "\n");
    let subagents = dir.path().join("abc").join("subagents");
    fs::create_dir_all(&subagents).unwrap();
    append(&subagents.join("agent-b.jsonl"), "\n");
    append(&subagents.join("agent-a.jsonl"), "\n");
    append(&subagents.join("notes.txt"), "\n");

    let sources = session_sources(CounterFormat::Claude, &main);
    assert_eq!(
        sources,
        vec![
            (main.clone(), false),
            (subagents.join("agent-a.jsonl"), true),
            (subagents.join("agent-b.jsonl"), true),
        ]
    );
    assert_eq!(
        session_sources(CounterFormat::Codex, &main),
        vec![(main, false)]
    );
}

#[test]
fn availability_never_reports_an_unreadable_node_as_observed_zero() {
    use TokenUseAvailability::*;
    let none = TranscriptRead::default();
    let read = TranscriptRead {
        read: true,
        unreadable: false,
    };
    let unreadable = TranscriptRead {
        read: false,
        unreadable: true,
    };
    assert_eq!(availability(false, 3, none, false), Unsupported);
    assert_eq!(availability(true, 0, none, false), NoSession);
    assert_eq!(availability(true, 2, none, false), TranscriptMissing);
    assert_eq!(
        availability(true, 2, unreadable, false),
        TranscriptUnreadable
    );
    assert_eq!(availability(true, 2, read, false), Observed);
    assert_eq!(availability(true, 2, unreadable, true), Observed);
    assert_eq!(availability(false, 2, none, true), Observed);
}

#[test]
fn only_claude_and_codex_harnesses_have_counters() {
    use crate::models::Provider;
    assert_eq!(
        counter_format_for(Provider::from_db_str("anthropic")),
        Some(CounterFormat::Claude)
    );
    assert_eq!(
        counter_format_for(Provider::from_db_str("codex")),
        Some(CounterFormat::Codex)
    );
    for other in ["cursor", "cline", "grok", "opencode2"] {
        assert_eq!(
            counter_format_for(Provider::from_db_str(other)),
            None,
            "{other}"
        );
    }
}

fn entry(node_id: i64, total: i64, availability: TokenUseAvailability) -> NodeTokenUse {
    NodeTokenUse {
        kind: ObservedTokenUseKind::ObservedTokenUse,
        node_id,
        mesh_id: 1,
        node_name: Some(format!("n{node_id}")),
        removed: false,
        harness: Some("anthropic".into()),
        availability,
        totals: ObservedTokenCounts {
            requests: 1,
            total_tokens: total,
            input_tokens: total,
            ..ObservedTokenCounts::default()
        },
        subagent: ObservedTokenCounts {
            requests: 1,
            total_tokens: total / 2,
            ..ObservedTokenCounts::default()
        },
        context: None,
        model: None,
        sessions: 1,
        last_observed_at: None,
    }
}

#[test]
fn mesh_report_sums_nodes_and_lists_largest_first_then_unavailable() {
    use TokenUseAvailability::*;
    let mut unsupported = entry(4, 0, Unsupported);
    unsupported.totals = ObservedTokenCounts::default();
    unsupported.subagent = ObservedTokenCounts::default();
    let report = mesh_report(
        1,
        7,
        100,
        vec![unsupported, entry(2, 50, Observed), entry(3, 900, Observed)],
        Vec::new(),
    );
    let order: Vec<i64> = report.nodes.iter().map(|n| n.node_id).collect();
    assert_eq!(order, vec![3, 2, 4]);
    assert_eq!(report.totals.total_tokens, 950);
    assert_eq!(report.totals.requests, 2);
    assert_eq!(report.subagent.total_tokens, 450 + 25);
    assert_eq!(report.kind, ObservedTokenUseKind::ObservedTokenUse);
}

fn insert_node(name: &str, provider: &str, path: &str, session: &str, mesh_id: i64) -> i64 {
    let conn = crate::db::write_conn();
    conn.execute(
        "INSERT INTO agent_nodes (mesh_id, name, path, env, provider, cli_session_id, use_worktree) \
         VALUES (?1, ?2, ?3, 'wsl', ?4, ?5, 0)",
        rusqlite::params![mesh_id, name, path, provider, session],
    )
    .unwrap();
    conn.last_insert_rowid()
}

fn write_claude_transcript(node_id: i64, session: &str, lines: &[String]) -> PathBuf {
    let node = crate::db::agent_node::get_agent_node_by_id(node_id).unwrap();
    let dir = crate::coordinator::enrichment::transcript_dir(&node);
    let path =
        crate::services::transcript_reader::readers::claude_code::transcript_path(session, &dir)
            .unwrap();
    fs::create_dir_all(path.parent().unwrap()).unwrap();
    let body: String = lines.iter().map(|line| format!("{line}\n")).collect();
    fs::write(&path, body).unwrap();
    path
}

fn by_id(report: &MeshTokenUseReport, node_id: i64) -> &NodeTokenUse {
    report
        .nodes
        .iter()
        .find(|node| node.node_id == node_id)
        .unwrap_or_else(|| panic!("node {node_id} missing from {report:#?}"))
}

#[test]
fn mesh_rollup_reads_live_and_removed_nodes_and_never_shows_an_unread_node_as_zero() {
    let _db = crate::db::test_support::isolated();
    let home = tempfile::tempdir().unwrap();
    let home_os = home.path().as_os_str().to_owned();
    let _env = crate::env::ENV_LOCK
        .lock()
        .unwrap_or_else(|error| error.into_inner());
    crate::env::with_env_vars(
        &[("HOME", Some(&home_os)), ("USERPROFILE", Some(&home_os))],
        || {
            let root = home.path().to_str().unwrap().to_owned();
            let mesh_id = {
                let conn = crate::db::write_conn();
                conn.execute(
                    "INSERT INTO meshes (name, path) VALUES ('API', ?1)",
                    [&root],
                )
                .unwrap();
                conn.last_insert_rowid()
            };
            let stamp = chrono::Utc::now().to_rfc3339();
            let live = insert_node(
                "live",
                "anthropic",
                &format!("{root}/live"),
                "s-live",
                mesh_id,
            );
            let gone = insert_node(
                "gone",
                "anthropic",
                &format!("{root}/gone"),
                "s-gone",
                mesh_id,
            );
            let broken = insert_node(
                "broken",
                "anthropic",
                &format!("{root}/broken"),
                "s-broken",
                mesh_id,
            );
            let other = insert_node(
                "other",
                "cursor",
                &format!("{root}/other"),
                "s-other",
                mesh_id,
            );

            let live_path = write_claude_transcript(
                live,
                "s-live",
                &[claude_line("m1", 30, &stamp), claude_line("m1", 30, &stamp)],
            );
            write_claude_transcript(gone, "s-gone", &[claude_line("m2", 70, &stamp)]);
            let broken_path = write_claude_transcript(broken, "s-broken", &[]);
            fs::remove_file(&broken_path).unwrap();
            fs::create_dir_all(&broken_path).unwrap();
            crate::db::write_conn()
                .execute("DELETE FROM agent_nodes WHERE id = ?1", [gone])
                .unwrap();

            {
                let conn = crate::db::write_conn();
                conn.execute(
                    "INSERT INTO autopilot_circuits (mesh_id, name) VALUES (?1, 'Triage')",
                    [mesh_id],
                )
                .unwrap();
                let circuit = conn.last_insert_rowid();
                conn.execute(
                    "INSERT INTO autopilot_circuit_runs (circuit_id, mesh_id, state, created_at) \
                     VALUES (?1, ?2, 'running', datetime('now', '-1 hour'))",
                    rusqlite::params![circuit, mesh_id],
                )
                .unwrap();
                let run = conn.last_insert_rowid();
                conn.execute(
                    "INSERT INTO autopilot_circuit_run_steps (run_id, node_id, agent_node_id) \
                     VALUES (?1, 'fix', ?2)",
                    rusqlite::params![run, live],
                )
                .unwrap();
            }

            let report = mesh_usage(mesh_id, 7).unwrap();
            assert_eq!(report.circuit_runs.len(), 1);
            assert_eq!(report.circuit_runs[0].circuit_name, "Triage");
            assert_eq!(report.circuit_runs[0].nodes, 1);
            assert_eq!(report.circuit_runs[0].totals.output_tokens, 30);
            let live_entry = by_id(&report, live);
            assert_eq!(live_entry.availability, TokenUseAvailability::Observed);
            assert_eq!(
                live_entry.totals.requests, 1,
                "a repeated line is one request"
            );
            assert_eq!(live_entry.totals.output_tokens, 30);
            let gone_entry = by_id(&report, gone);
            assert!(gone_entry.removed);
            assert_eq!(gone_entry.node_name.as_deref(), Some("gone"));
            assert_eq!(gone_entry.totals.output_tokens, 70);
            assert_eq!(
                by_id(&report, broken).availability,
                TokenUseAvailability::TranscriptUnreadable
            );
            assert_eq!(
                by_id(&report, other).availability,
                TokenUseAvailability::Unsupported
            );
            assert_eq!(report.totals.requests, 2);
            assert_eq!(report.totals.output_tokens, 100);

            append(&live_path, &format!("{}\n", claude_line("m3", 5, &stamp)));
            let again = node_usage(live, 7).unwrap();
            assert_eq!(
                again.node.totals.requests, 2,
                "only the new request is added"
            );
            assert_eq!(again.node.totals.output_tokens, 35);
            let repeat = mesh_usage(mesh_id, 7).unwrap();
            assert_eq!(repeat.totals.requests, 3);
        },
    );
}

fn set_mtime(path: &Path, secs: i64) {
    let time = std::time::UNIX_EPOCH + std::time::Duration::from_secs(secs as u64);
    fs::OpenOptions::new()
        .append(true)
        .open(path)
        .unwrap()
        .set_modified(time)
        .unwrap();
}

#[test]
fn only_a_session_whose_files_are_all_older_than_retention_is_stale() {
    let _db = crate::db::test_support::isolated();
    let dir = tempfile::tempdir().unwrap();
    let now = now_secs();
    let cutoff = retention_cutoff(now);
    let recent = dir.path().join("recent.jsonl");
    let old = dir.path().join("old.jsonl");
    fs::write(&recent, "{}\n").unwrap();
    fs::write(&old, "{}\n").unwrap();
    set_mtime(&old, cutoff - DAY_SECS);
    let path = |p: &Path| p.to_string_lossy().into_owned();
    let candidate = |provider: &str, sources: Vec<String>| StaleSession {
        node_id: 1,
        session_id: "s".into(),
        provider: provider.into(),
        node_provider: provider.into(),
        sources,
    };

    assert!(!session_is_stale(
        &candidate("anthropic", vec![path(&recent)]),
        cutoff
    ));
    assert!(!session_is_stale(
        &candidate("anthropic", vec![path(&old), path(&recent)]),
        cutoff
    ));
    assert!(session_is_stale(
        &candidate("anthropic", vec![path(&old)]),
        cutoff
    ));
    assert!(session_is_stale(
        &candidate("anthropic", vec![path(&dir.path().join("gone.jsonl"))]),
        cutoff
    ));
    assert!(
        !session_is_stale(&candidate("anthropic", Vec::new()), cutoff),
        "never read"
    );
    assert!(
        !session_is_stale(
            &candidate(
                "anthropic",
                vec![path(&dir.path().join("offline").join("s.jsonl"))]
            ),
            cutoff
        ),
        "a folder that cannot be reached is not proof the file is gone"
    );
    assert!(
        session_is_stale(&candidate("cursor", Vec::new()), cutoff),
        "no counters to lose"
    );
    let mut relaunched = candidate("cursor", vec![path(&recent)]);
    relaunched.node_provider = "anthropic".into();
    assert!(
        !session_is_stale(&relaunched, cutoff),
        "readable through the node's harness"
    );
}

#[test]
fn a_prune_started_elsewhere_keeps_an_old_session_with_unread_usage_in_the_period() {
    let _db = crate::db::test_support::isolated();
    let home = tempfile::tempdir().unwrap();
    let home_os = home.path().as_os_str().to_owned();
    let _env = crate::env::ENV_LOCK
        .lock()
        .unwrap_or_else(|error| error.into_inner());
    crate::env::with_env_vars(
        &[("HOME", Some(&home_os)), ("USERPROFILE", Some(&home_os))],
        || {
            let root = home.path().to_str().unwrap().to_owned();
            let mesh_id = {
                let conn = crate::db::write_conn();
                conn.execute(
                    "INSERT INTO meshes (name, path) VALUES ('API', ?1)",
                    [&root],
                )
                .unwrap();
                conn.last_insert_rowid()
            };
            let now = now_secs();
            let cutoff = retention_cutoff(now);
            let node = insert_node("b", "anthropic", &format!("{root}/b"), "s-old", mesh_id);
            let early = chrono::DateTime::from_timestamp(cutoff - 5 * DAY_SECS, 0)
                .unwrap()
                .to_rfc3339();
            let path = write_claude_transcript(node, "s-old", &[claude_line("early", 3, &early)]);
            set_mtime(&path, cutoff - 5 * DAY_SECS);
            node_usage(node, 30).unwrap();
            let sources = store::source_states(node).unwrap();
            assert_eq!(sources.len(), 1, "the first read leaves a source row");
            assert!(sources
                .values()
                .all(|state| state.scanned_mtime_ms < cutoff * 1000));
            {
                let conn = crate::db::write_conn();
                conn.execute(
                    "UPDATE agent_nodes SET cli_session_id = 's-new' WHERE id = ?1",
                    [node],
                )
                .unwrap();
                conn.execute(
                    "UPDATE agent_node_sessions SET first_seen_at = ?1 WHERE session_id = 's-old'",
                    [cutoff - 5 * DAY_SECS],
                )
                .unwrap();
            }
            let stamp = chrono::Utc::now().to_rfc3339();
            append(&path, &format!("{}\n", claude_line("late", 9, &stamp)));

            prune_now(cutoff).unwrap();
            let sessions = store::sessions_for_nodes(&[node]).unwrap();
            assert!(
                sessions.iter().any(|s| s.session_id == "s-old"),
                "the transcript changed after its last read, so it is not stale"
            );
            let report = node_usage(node, 30).unwrap();
            assert_eq!(report.node.totals.output_tokens, 9);

            set_mtime(&path, cutoff - DAY_SECS);
            crate::db::write_conn()
                .execute("DELETE FROM agent_node_usage_records", [])
                .unwrap();
            prune_now(cutoff).unwrap();
            let left: Vec<String> = store::sessions_for_nodes(&[node])
                .unwrap()
                .into_iter()
                .map(|s| s.session_id)
                .collect();
            assert_eq!(left, vec!["s-new"]);
        },
    );
}

#[test]
fn a_mesh_rollup_reads_every_source_state_in_one_query_and_skips_archived_nodes() {
    use std::sync::atomic::{AtomicUsize, Ordering};
    use std::sync::Arc;

    let _db = crate::db::test_support::isolated();
    let home = tempfile::tempdir().unwrap();
    let home_os = home.path().as_os_str().to_owned();
    let _env = crate::env::ENV_LOCK
        .lock()
        .unwrap_or_else(|error| error.into_inner());
    crate::env::with_env_vars(
        &[("HOME", Some(&home_os)), ("USERPROFILE", Some(&home_os))],
        || {
            let root = home.path().to_str().unwrap().to_owned();
            let mesh_id = {
                let conn = crate::db::write_conn();
                conn.execute(
                    "INSERT INTO meshes (name, path) VALUES ('API', ?1)",
                    [&root],
                )
                .unwrap();
                conn.last_insert_rowid()
            };
            let stamp = chrono::Utc::now().to_rfc3339();
            let first = insert_node(
                "first",
                "anthropic",
                &format!("{root}/first"),
                "s-first",
                mesh_id,
            );
            let second = insert_node(
                "second",
                "anthropic",
                &format!("{root}/second"),
                "s-second",
                mesh_id,
            );
            let archived = insert_node(
                "archived",
                "anthropic",
                &format!("{root}/archived"),
                "s-archived",
                mesh_id,
            );
            write_claude_transcript(first, "s-first", &[claude_line("m1", 10, &stamp)]);
            write_claude_transcript(second, "s-second", &[claude_line("m2", 20, &stamp)]);
            write_claude_transcript(archived, "s-archived", &[claude_line("m3", 40, &stamp)]);
            crate::db::write_conn()
                .execute(
                    "UPDATE agent_nodes SET status = 'archived' WHERE id = ?1",
                    [archived],
                )
                .unwrap();

            let source_reads = Arc::new(AtomicUsize::new(0));
            let traced = crate::db::test_support::trace_readers({
                let source_reads = Arc::clone(&source_reads);
                move |conn| {
                    let source_reads = Arc::clone(&source_reads);
                    conn.trace_v2(
                        rusqlite::trace::TraceEventCodes::SQLITE_TRACE_STMT,
                        Some(move |event: rusqlite::trace::TraceEvent<'_>| {
                            let rusqlite::trace::TraceEvent::Stmt(statement, _) = event else {
                                return;
                            };
                            if statement
                                .sql()
                                .contains("FROM agent_node_usage_sources WHERE node_id IN")
                            {
                                source_reads.fetch_add(1, Ordering::SeqCst);
                            }
                        }),
                    )
                    .unwrap();
                }
            });
            assert!(
                traced >= 1,
                "the counter has to sit on the readers mesh_usage checks out"
            );

            let report = mesh_usage(mesh_id, 7).unwrap();
            assert_eq!(
                source_reads.load(Ordering::SeqCst),
                1,
                "one source-state read serves the whole mesh, not one per node"
            );
            assert_eq!(
                report
                    .nodes
                    .iter()
                    .map(|node| node.node_id)
                    .collect::<Vec<_>>(),
                vec![second, first],
                "the archived node is out of the working set; the largest total leads"
            );
            assert_eq!(report.totals.requests, 2);
        },
    );
}
