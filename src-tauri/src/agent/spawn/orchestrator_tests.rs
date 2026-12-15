use super::intent;
use super::orchestrator::{
    decide_startup_resume, intent_replaces_conversation, prepare_initial_prompt,
    spawn_with_intent_inner, split_initial_prompt, ResumeSkipDecision, SpawnEffects, SpawnOptions,
};
use super::prepare::SpawnInFlightClaim;
use super::{
    ExplicitSpawnOverrides, IssueContext, ResumeCause, SpawnIntent, SpawnOutcome, SpawnRequest,
    TerminalSize,
};
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::Arc;

// SpawnRequest constructor + intent dispatch pins.
// Resolver cascade coverage lives in command_tests.rs.

/// Constructor contract pin (issue #1157): `SpawnRequest::new` must
/// set `explicit` to `Default::default()` so every existing call site
/// that doesn't wire layer-1 overrides gets the layer-1-empty
/// behaviour without re-declaring the field. Without this pin a
/// future refactor that returns `Self { ... explicit: <something> }`
/// silently changes the cascade behaviour at every call site.
#[test]
fn spawn_request_new_sets_explicit_default() {
    let req = SpawnRequest::new(42, SpawnIntent::Fresh, TerminalSize::default());
    assert_eq!(req.node_id, 42);
    assert_eq!(req.terminal_size, TerminalSize { rows: 24, cols: 80 });
    assert_eq!(req.explicit, ExplicitSpawnOverrides::default());
    assert_eq!(req.explicit.model, None);
    assert_eq!(req.explicit.effort, None);
    assert!(!req.cleanup_new_node_on_handover_failure);
    assert!(
        req.with_new_node_handover_cleanup()
            .cleanup_new_node_on_handover_failure
    );
}

#[test]
fn every_non_resume_intent_replaces_a_stored_conversation() {
    assert!(intent_replaces_conversation(&SpawnIntent::Fresh));
    assert!(intent_replaces_conversation(&SpawnIntent::Loop {
        initial_prompt: "continue".into(),
    }));
    assert!(intent_replaces_conversation(&SpawnIntent::Handover {
        selected_text: "context".into(),
    }));
    assert!(!intent_replaces_conversation(&SpawnIntent::Resume {
        cause: ResumeCause::Explicit,
    }));
}

/// Issue #1180 — `SpawnIntent::initial_prompt` is the single source
/// of truth for the GitHub-issue prefill. The spawn seam (`spawn_with_intent`)
/// routes through it; so does the desktop draft response and the
/// Circuit worker. Pin the wording here so any future drift would
/// surface as a unit-test failure before the agent gets the wrong
/// prompt.
#[test]
fn issue_intent_builds_its_prefill_at_the_spawn_seam() {
    let intent = SpawnIntent::Issue(IssueContext {
        owner: "alondero".into(),
        repo: "buildmesh".into(),
        number: 247,
        title: "Deepen spawn pipeline".into(),
        template: None,
    });

    assert_eq!(
        intent
            .initial_prompt()
            .as_ref()
            .map(intent::InitialPrompt::as_str),
        Some(
            "Please work on GitHub issue #247 — Deepen spawn pipeline\n\
https://github.com/alondero/buildmesh/issues/247"
        )
    );
}

/// A harness with CLI prefill carries the prompt on argv; any other harness
/// launches plain and has the same prompt typed after startup.
#[test]
fn initial_prompt_rides_argv_with_prefill_and_is_typed_without_it() {
    let prompt = || Some("Please work on GitHub issue #7".to_string());
    assert_eq!(split_initial_prompt(true, prompt()), (prompt(), None));
    assert_eq!(split_initial_prompt(false, prompt()), (None, prompt()));
    assert_eq!(split_initial_prompt(false, None), (None, None));
    assert_eq!(
        split_initial_prompt(false, Some("  ".into())),
        (None, None),
        "a blank prompt is neither typed nor put on argv"
    );
}

#[test]
fn issue_prompt_is_kept_for_interactive_harnesses_without_prefill() {
    let intent = SpawnIntent::Issue(IssueContext {
        owner: "alondero".into(),
        repo: "buildmesh".into(),
        number: 7,
        title: "Typed prompt".into(),
        template: None,
    });
    let node = crate::models::AgentNode::default();
    let kimi = prepare_initial_prompt(&node, &intent, crate::models::Provider::Kimi, None)
        .expect("issue prompt needs no staging");
    assert_eq!(
        kimi.as_deref(),
        intent
            .initial_prompt()
            .as_ref()
            .map(intent::InitialPrompt::as_str)
    );
    let terminal = prepare_initial_prompt(&node, &intent, crate::models::Provider::Terminal, None)
        .expect("issue prompt needs no staging");
    assert_eq!(terminal, None);
    let freebuff = prepare_initial_prompt(&node, &intent, crate::models::Provider::Freebuff, None)
        .expect("issue prompt needs no staging");
    assert_eq!(freebuff, None);
}

#[test]
fn mesh_command_is_typed_into_a_plain_terminal_only() {
    let intent = SpawnIntent::Command {
        command: "git pull && npm run build".into(),
    };
    let node = crate::models::AgentNode::default();

    let terminal = prepare_initial_prompt(&node, &intent, crate::models::Provider::Terminal, None)
        .expect("a terminal can receive a mesh command");
    assert_eq!(terminal.as_deref(), Some("git pull && npm run build"));
    assert_eq!(
        split_initial_prompt(
            crate::models::Provider::Terminal
                .adapter()
                .descriptor()
                .supports_prefill,
            terminal,
        ),
        (None, Some("git pull && npm run build".into())),
        "Terminal has no argv prefill, so the command is typed after startup"
    );

    let error = prepare_initial_prompt(&node, &intent, crate::models::Provider::Codex, None)
        .expect_err("a mesh command on an agent harness is a caller error");
    assert!(error.contains("Terminal harness"));
}

#[test]
fn new_node_handover_uses_its_saved_codex_launch_configuration() {
    let _db = crate::db::test_support::isolated();
    let root = tempfile::tempdir().unwrap();
    let mesh = crate::db::create_mesh("new handover", "C:/handover-fixture").unwrap();
    let node = crate::db::create_agent_node(crate::db::NewAgentNode {
        mesh_id: mesh.id,
        name: "handover",
        path: &mesh.path,
        branch: "main",
        env: crate::models::EnvType::Windows,
        provider: "anthropic",
        worktree_name: None,
        source_issue: None,
        source_pr: None,
        source_pr_pinned_sha: None,
        use_worktree: false,
        head_repo_owner: None,
        head_repo_clone_url: None,
        worktree_path: None,
        spawn_configuration: None,
    })
    .unwrap();
    let mut node = node;
    node.launch_configuration = Some(
        serde_json::from_value(serde_json::json!({
            "id": "launch/saved-reviewer", "name": "Reviewer", "spawn_option_id": "custom-codex",
            "model": null, "effort": null, "extra_args": null,
            "resolved": {
                "configuration_id": "launch/saved-reviewer", "configuration_name": "Reviewer",
                "spawn_option_id": "custom-codex",
                "harness": { "id": "custom-codex", "name": "Codex", "harness": "codex" },
                "route": null, "model": null, "effort": null, "extra_args": null
            }
        }))
        .unwrap(),
    );
    let provider = crate::agent::provider::resolve_node_provider(&node);
    assert_eq!(provider, crate::models::Provider::Codex);
    let text = "REQUEST CHANGES.\r\nAddress every finding before starting work.\r\n".repeat(40);
    let request = SpawnRequest::new(
        node.id,
        SpawnIntent::Handover {
            selected_text: text.clone(),
        },
        TerminalSize::default(),
    )
    .with_new_node_handover_cleanup();
    let prompt = super::orchestrator::prepare_handover_prompt(
        &node,
        &request.intent,
        provider,
        request.cleanup_new_node_on_handover_failure,
        Some(root.path().to_path_buf()),
    )
    .unwrap()
    .unwrap();
    let files: Vec<_> = std::fs::read_dir(
        root.path()
            .join("handovers")
            .join(format!("node-{}", node.id)),
    )
    .unwrap()
    .map(|entry| entry.unwrap().path())
    .collect();
    assert_eq!(files.len(), 1);
    assert_eq!(std::fs::read(&files[0]).unwrap(), text.as_bytes());
    assert_eq!(
        prompt,
        format!(
            "Read and follow the complete task brief in this file: \"{}\"",
            crate::circuit::handoff::agent_visible_path(&files[0], node.env)
        )
    );
    assert!(!crate::models::Provider::Codex
        .adapter()
        .prefill_requires_pty(&prompt));

    let ordinary_prompt = SpawnIntent::Prompt { text: text.clone() };
    assert_eq!(
        super::orchestrator::prepare_initial_prompt(
            &node,
            &ordinary_prompt,
            crate::models::Provider::Codex,
            None,
        )
        .unwrap(),
        Some(text)
    );
}

#[tokio::test(flavor = "current_thread")]
async fn new_node_handover_staging_failure_deletes_the_idle_node() {
    let db = crate::db::test_support::isolated();
    let root = tempfile::tempdir().unwrap();
    let mesh = crate::db::create_mesh("failed handover", "C:/failed-handover-fixture").unwrap();
    let created = crate::db::create_agent_node(crate::db::NewAgentNode {
        mesh_id: mesh.id,
        name: "failed-handover",
        path: &mesh.path,
        branch: "main",
        env: crate::models::EnvType::Windows,
        provider: "codex",
        worktree_name: None,
        source_issue: None,
        source_pr: None,
        source_pr_pinned_sha: None,
        use_worktree: false,
        head_repo_owner: None,
        head_repo_clone_url: None,
        worktree_path: None,
        spawn_configuration: None,
    })
    .unwrap();
    let node_id = created.id;
    let node = crate::db::get_agent_node_by_id(node_id).unwrap();
    std::fs::write(root.path().join("handovers"), "blocked").unwrap();
    let database = db.handle();
    let app_data_dir = Some(root.path().to_path_buf());
    let intent = SpawnIntent::Handover {
        selected_text: "review\n".repeat(100),
    };

    let result = crate::commands::run_blocking("prepare_handover_prompt_test", move || {
        let _adopted = crate::db::test_support::adopt(&database);
        super::orchestrator::prepare_handover_prompt(
            &node,
            &intent,
            crate::models::Provider::Codex,
            true,
            app_data_dir,
        )
    })
    .await;

    let error = result.unwrap_err();
    assert!(error.contains("Could not save the handover"), "{error}");
    assert!(matches!(
        crate::db::get_agent_node_by_id(node_id),
        Err(rusqlite::Error::QueryReturnedNoRows)
    ));
}

#[tokio::test(flavor = "current_thread")]
async fn existing_node_handover_staging_failure_does_not_delete_the_node() {
    let db = crate::db::test_support::isolated();
    let root = tempfile::tempdir().unwrap();
    let mesh = crate::db::create_mesh("existing handover", "C:/existing-handover-fixture").unwrap();
    let node = crate::db::create_agent_node(crate::db::NewAgentNode {
        mesh_id: mesh.id,
        name: "existing-handover",
        path: &mesh.path,
        branch: "main",
        env: crate::models::EnvType::Windows,
        provider: "codex",
        worktree_name: None,
        source_issue: None,
        source_pr: None,
        source_pr_pinned_sha: None,
        use_worktree: false,
        head_repo_owner: None,
        head_repo_clone_url: None,
        worktree_path: None,
        spawn_configuration: None,
    })
    .unwrap();
    let node_id = node.id;
    std::fs::write(root.path().join("handovers"), "blocked").unwrap();
    let database = db.handle();
    let request = SpawnRequest::new(
        node_id,
        SpawnIntent::Handover {
            selected_text: "review\n".repeat(100),
        },
        TerminalSize::default(),
    );
    assert!(!request.cleanup_new_node_on_handover_failure);

    let result = crate::commands::run_blocking("prepare_existing_node_handover_test", move || {
        let _adopted = crate::db::test_support::adopt(&database);
        super::orchestrator::prepare_handover_prompt(
            &node,
            &request.intent,
            crate::models::Provider::Codex,
            request.cleanup_new_node_on_handover_failure,
            Some(root.path().to_path_buf()),
        )
    })
    .await;

    let error = result.unwrap_err();
    assert!(error.contains("Could not save the handover"), "{error}");
    assert_eq!(
        crate::db::get_agent_node_by_id(node_id).unwrap().id,
        node_id
    );
}

#[tokio::test(flavor = "current_thread")]
async fn new_node_handover_reports_cleanup_failure_and_keeps_the_row() {
    let db = crate::db::test_support::isolated();
    let root = tempfile::tempdir().unwrap();
    let mesh = crate::db::create_mesh("cleanup failure", "C:/cleanup-failure-fixture").unwrap();
    let node = crate::db::create_agent_node(crate::db::NewAgentNode {
        mesh_id: mesh.id,
        name: "cleanup-failure",
        path: &mesh.path,
        branch: "main",
        env: crate::models::EnvType::Windows,
        provider: "codex",
        worktree_name: None,
        source_issue: None,
        source_pr: None,
        source_pr_pinned_sha: None,
        use_worktree: false,
        head_repo_owner: None,
        head_repo_clone_url: None,
        worktree_path: None,
        spawn_configuration: None,
    })
    .unwrap();
    let node_id = node.id;
    // The trigger forces agent_node::delete to fail after staging has already
    // failed, so this test exercises the combined-error cleanup branch.
    crate::db::write_conn()
        .execute_batch(
            "CREATE TRIGGER prevent_handover_test_node_delete \
             BEFORE DELETE ON agent_nodes \
             BEGIN SELECT RAISE(ABORT, 'forced test cleanup failure'); END;",
        )
        .unwrap();
    std::fs::write(root.path().join("handovers"), "blocked").unwrap();
    let database = db.handle();
    let app_data_dir = Some(root.path().to_path_buf());
    let intent = SpawnIntent::Handover {
        selected_text: "review\n".repeat(100),
    };

    let result =
        crate::commands::run_blocking("prepare_handover_cleanup_failure_test", move || {
            let _adopted = crate::db::test_support::adopt(&database);
            super::orchestrator::prepare_handover_prompt(
                &node,
                &intent,
                crate::models::Provider::Codex,
                true,
                app_data_dir,
            )
        })
        .await;

    let error = result.unwrap_err();
    assert!(error.contains("Could not save the handover"), "{error}");
    assert!(
        error.contains("could not remove the unstarted node"),
        "{error}"
    );
    assert!(error.contains("forced test cleanup failure"), "{error}");
    assert_eq!(
        crate::db::get_agent_node_by_id(node_id).unwrap().id,
        node_id
    );
}

// Resume-skip decision surface (issue #949 regression).
//
// Pins the PR #1121 fix: when a Startup resume is not viable, the
// caller must NOT write `Idle` to `agent_nodes.status` — the node
// stays `Suspended` so the user's Resume / Regenerate affordances
// remain reachable. `decide_startup_resume` is the single source of
// truth for that contract; `spawn_with_intent`'s Skip arms call no
// sink. A future refactor that re-introduces an `on_idle` write here
// fails review by virtue of the decision being a single enum variant.

#[test]
fn decide_startup_resume_no_session_id_is_skipped() {
    let d = decide_startup_resume(None, ResumeCause::Startup, true);
    assert_eq!(d, ResumeSkipDecision::SkipSuspended);
}

#[test]
fn decide_startup_resume_empty_session_id_is_skipped() {
    // Empty-string defense — `db::list_suspended_nodes`'s SQL filter
    // only catches NULL; legacy writes could leave an empty string
    // behind, so the empty case must be filtered here.
    let d = decide_startup_resume(Some(""), ResumeCause::Startup, true);
    assert_eq!(d, ResumeSkipDecision::SkipSuspended);
}

#[test]
fn decide_startup_resume_when_adapter_declines_is_skipped() {
    let d = decide_startup_resume(
        Some("uuid"),
        ResumeCause::Startup,
        false, // OpenCode, Terminal — no --resume flag, no auto-resume
    );
    assert_eq!(
        d,
        ResumeSkipDecision::SkipAdapterDeclines,
        "OpenCode/Terminal Startup resume must skip without writing Idle"
    );
}

#[test]
fn decide_startup_resume_explicit_no_session_id_is_an_error() {
    // User clicked Resume on a node that never captured a session id.
    // This is a hard error — surfacing it is the user-driven recovery
    // path; the orchestrator-side Startup path silently skips.
    let d = decide_startup_resume(None, ResumeCause::Explicit, true);
    assert_eq!(d, ResumeSkipDecision::NoSessionId);
}

#[test]
fn decide_startup_resume_explicit_with_session_id_proceeds() {
    let d = decide_startup_resume(
        Some("uuid-7"),
        ResumeCause::Explicit,
        false, // explicit cause is unaffected by auto_resume_on_startup
    );
    assert_eq!(d, ResumeSkipDecision::Proceed("uuid-7".to_string()));
}

#[test]
fn decide_startup_resume_startup_with_session_id_and_adapter_accepts_proceeds() {
    let d = decide_startup_resume(Some("uuid-7"), ResumeCause::Startup, true);
    assert_eq!(d, ResumeSkipDecision::Proceed("uuid-7".to_string()));
}

/// Issue #1550 — `Regenerate` is user-driven exactly like `Explicit`: it
/// must proceed whenever a session id was captured, and must NOT be gated
/// on `auto_resume_on_startup()`. The cause only changes the flag shape at
/// argv composition (`resume_args_fork`), never whether the spawn happens.
#[test]
fn decide_startup_resume_regenerate_behaves_like_an_explicit_resume() {
    for auto_resume in [true, false] {
        assert_eq!(
            decide_startup_resume(Some("ses_abc"), ResumeCause::Regenerate, auto_resume),
            decide_startup_resume(Some("ses_abc"), ResumeCause::Explicit, auto_resume),
            "a Regenerate resume must reach the same decision as an Explicit \
             one (auto_resume_on_startup={auto_resume})"
        );
    }
    assert_eq!(
        decide_startup_resume(None, ResumeCause::Regenerate, true),
        ResumeSkipDecision::NoSessionId,
        "no captured id means nothing to branch off — fall through to a \
         fresh launch rather than erroring"
    );
}

#[derive(Clone, Default)]
struct HeldLaunchPhases {
    invocations: Arc<AtomicUsize>,
    reached_launch: Arc<tokio::sync::Notify>,
    release_launch: Arc<tokio::sync::Notify>,
}

impl HeldLaunchPhases {
    fn invocations(&self) -> usize {
        self.invocations.load(Ordering::SeqCst)
    }
}

impl SpawnEffects for HeldLaunchPhases {
    fn run_phases<'a>(
        &'a self,
        _claim: &'a SpawnInFlightClaim,
        opts: SpawnOptions,
    ) -> std::pin::Pin<Box<dyn std::future::Future<Output = Result<(), String>> + Send + 'a>> {
        let invocations = Arc::clone(&self.invocations);
        let reached_launch = Arc::clone(&self.reached_launch);
        let release_launch = Arc::clone(&self.release_launch);
        Box::pin(async move {
            let invocation = invocations.fetch_add(1, Ordering::SeqCst) + 1;
            crate::db::update_cli_session_id(
                opts.session_id,
                &format!("held-identity-{invocation}"),
            )
            .map_err(|e| e.to_string())?;
            if invocation == 1 {
                reached_launch.notify_one();
                release_launch.notified().await;
            }
            Ok(())
        })
    }

    fn report_failure(&self, _node_id: i64, _is_resume_intent: bool, _error: &str) {}

    fn deliver_typed_prompt(
        &self,
        _node_id: i64,
        _provider: crate::models::Provider,
        _prompt: String,
    ) {
    }

    fn emit_spawn_completed(&self, _node_id: i64) {}
}

#[tokio::test(flavor = "current_thread")]
async fn overlapping_request_is_skipped_while_first_is_held_in_launch() {
    let _db = crate::db::test_support::isolated();
    let mesh = crate::db::create_mesh("overlap claim", "C:/overlap-claim-fixture").unwrap();
    let node = crate::db::create_agent_node(crate::db::NewAgentNode {
        mesh_id: mesh.id,
        name: "overlap",
        path: &mesh.path,
        branch: "main",
        env: crate::models::EnvType::Windows,
        provider: "terminal",
        worktree_name: None,
        source_issue: None,
        source_pr: None,
        source_pr_pinned_sha: None,
        use_worktree: false,
        head_repo_owner: None,
        head_repo_clone_url: None,
        worktree_path: None,
        spawn_configuration: None,
    })
    .unwrap();
    let node_id = node.id;
    crate::db::update_cli_session_id(node_id, "stale-identity").unwrap();

    let phases = HeldLaunchPhases::default();
    let fresh_request = || SpawnRequest::new(node_id, SpawnIntent::Fresh, TerminalSize::default());
    let budget = std::time::Duration::from_secs(10);
    let cli_session_id = || {
        crate::db::get_agent_node_by_id(node_id)
            .unwrap()
            .cli_session_id
    };

    let first_phases = phases.clone();
    let first_request = fresh_request();
    let first =
        tokio::spawn(
            async move { spawn_with_intent_inner(None, first_request, &first_phases).await },
        );
    tokio::time::timeout(budget, phases.reached_launch.notified())
        .await
        .expect("first request must reach its launch phase while holding the claim");
    let held_claimed = super::is_spawn_in_flight(node_id);
    let held_identity = cli_session_id();

    let second = tokio::time::timeout(
        budget,
        spawn_with_intent_inner(None, fresh_request(), &phases),
    )
    .await;
    let identity_after_second = cli_session_id();
    let invocations_while_held = phases.invocations();
    let running_while_held = super::is_agent_already_running(&node_id);

    phases.release_launch.notify_one();
    let first_outcome = tokio::time::timeout(budget, first)
        .await
        .expect("first request must finish once its launch phase is released")
        .expect("first request task must not panic");

    assert!(
        held_claimed,
        "the first request must hold the in-flight claim while it is held in the launch phase"
    );
    assert_eq!(
        held_identity.as_deref(),
        Some("held-identity-1"),
        "the first request must own its assigned identity while held in launch"
    );
    let second_outcome = second
        .expect("second request must finish while the first is held in launch, not park behind it")
        .expect("second request must not error");
    match second_outcome {
        SpawnOutcome::Skipped(node) => assert_eq!(
            node.cli_session_id.as_deref(),
            Some("held-identity-1"),
            "the skipped second request must observe the winner's identity, not a cleared one"
        ),
        other => panic!(
            "second request must be Skipped while the first holds the claim in launch, got {other:?}"
        ),
    }
    assert_eq!(
        identity_after_second.as_deref(),
        Some("held-identity-1"),
        "the second request must be rejected before it changes the session identity \
         the first request owns"
    );
    assert_eq!(
        invocations_while_held, 1,
        "the second request must be rejected before it reaches the phases that start a process"
    );
    assert!(
        !running_while_held,
        "no process may be started for the node while the second request is rejected"
    );
    assert!(
        matches!(&first_outcome, Ok(SpawnOutcome::Started(_))),
        "the held first request must complete once released, got {first_outcome:?}"
    );

    let third = tokio::time::timeout(
        budget,
        spawn_with_intent_inner(None, fresh_request(), &phases),
    )
    .await
    .expect("third request must finish after the first releases its claim")
    .expect("third request must not error");
    assert!(
        matches!(&third, SpawnOutcome::Started(_)),
        "a subsequent request must proceed once the first releases its claim, got {third:?}"
    );
    assert_eq!(
        phases.invocations(),
        2,
        "the third request must reach the launch phases exactly once"
    );
    assert_eq!(
        cli_session_id().as_deref(),
        Some("held-identity-2"),
        "the third request must own the identity its launch phase assigned"
    );
    assert!(
        !super::is_spawn_in_flight(node_id),
        "the claim must be released once no spawn is in flight for the node"
    );
}

/// spawn_with_intent is the sole owner of terminal spawn-failure reporting.
#[test]
fn spawn_with_intent_is_sole_node_spawn_failed_emitter() {
    let orch = include_str!("orchestrator.rs");
    let provision = include_str!("provision.rs");
    let launch = include_str!("launch.rs");
    let prepare = include_str!("prepare.rs");
    let streams = include_str!("streams.rs");
    assert!(
        orch.contains("\"node-spawn-failed\""),
        "spawn_with_intent must emit node-spawn-failed on Err"
    );
    for (name, src) in [
        ("provision.rs", provision),
        ("launch.rs", launch),
        ("prepare.rs", prepare),
        ("streams.rs", streams),
    ] {
        assert!(
            !src.contains("\"node-spawn-failed\""),
            "{name} must return Err; spawn_with_intent owns the failure toast"
        );
    }
    assert!(
        !provision.contains("session_lifecycle::on_error"),
        "provision must not stomp resume failures to Error via on_error"
    );
}

/// The spawn failure paths record **why** they failed.
///
/// The reasonless `on_error` fallback says only that something broke, and the
/// persisted lifecycle snapshot is what a restarted app and the phone client
/// read — a red node with no cause is a dead end. Each path that can fail a
/// spawn must therefore pass its reason through `on_spawn_failed`, and the
/// guard below checks each of those files for the reasonless fallback.
#[test]
fn every_spawn_failure_path_records_its_reason() {
    let orch = include_str!("orchestrator.rs");
    let commands_agent = include_str!("../../commands/agent.rs");
    let circuit_spawn = include_str!("../../services/circuit_worker/spawn.rs");
    // Compare against whitespace-normalised source, so a rustfmt re-wrap
    // does not change what the guard matches.
    let flatten = |src: &str| src.split_whitespace().collect::<Vec<_>>().join(" ");
    for (name, src) in [
        ("orchestrator.rs", orch),
        ("commands/agent.rs", commands_agent),
        ("services/circuit_worker/spawn.rs", circuit_spawn),
    ] {
        let flat = flatten(src);
        assert!(
            !flat.contains("session_lifecycle::on_error("),
            "{name} must record why the spawn failed (on_spawn_failed), not the reasonless fallback"
        );
        assert!(
            flat.contains("on_spawn_failed("),
            "{name} must report a failed spawn through on_spawn_failed so the reason is kept"
        );
    }
    // The orchestrator hands the spawn error itself to `on_spawn_failed` —
    // not a summary of it.
    assert!(
        flatten(orch).contains("on_spawn_failed(&sink, node_id, error)"),
        "the orchestrator must pass the spawn error through as it is"
    );
}
