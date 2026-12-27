use super::*;

impl CompanionState {
    pub(crate) fn start(
        &self,
        prompt: String,
        mesh_id: Option<i64>,
    ) -> Result<(CompanionTask, watch::Receiver<bool>), String> {
        self.start_on(prompt, mesh_id, false)
    }
}

#[test]
fn one_task_owns_the_runner_until_it_finishes_even_after_cancel() {
    let state = CompanionState::default();
    let (task, cancellation) = state.start("status".into(), None).unwrap();
    assert!(state.start("another".into(), None).is_err());
    let cancelled = state.cancel(&task.id).unwrap();
    assert_eq!(cancelled.status, "cancelling");
    assert_eq!(cancelled.revision, task.revision + 1);
    assert_eq!(state.snapshot().unwrap().revision, cancelled.revision);
    assert!(*cancellation.borrow());
    assert!(state.start("another".into(), None).is_err());
    state.0.lock().unwrap().as_mut().unwrap().snapshot.status = "cancelled".into();
    assert!(state.cancel(&task.id).is_err());
    assert_eq!(state.snapshot().unwrap().status, "cancelled");
    let (next, _) = state.start("next".into(), None).unwrap();
    assert!(next.generation > task.generation);
    assert!(state.cancel(&task.id).is_err());
}

#[tokio::test]
async fn confirmation_is_bound_to_task_revision_and_consumed_once() {
    let state = CompanionState::default();
    let (task, _) = state.start("stop failed nodes".into(), None).unwrap();
    let (sender, receiver) = tokio::sync::oneshot::channel();
    state.0.lock().unwrap().as_mut().unwrap().confirmation = Some(sender);
    assert!(state.respond("retired", 0, true).is_err());
    assert!(state.respond(&task.id, 1, true).is_err());
    state.respond(&task.id, 0, true).unwrap();
    assert!(receiver.await.unwrap());
    assert!(state.respond(&task.id, 0, true).is_err());
}

#[tokio::test]
async fn cancellation_drops_pending_confirmation_without_approval() {
    let state = CompanionState::default();
    let (task, _) = state.start("stop nodes".into(), None).unwrap();
    let (sender, receiver) = tokio::sync::oneshot::channel();
    state.0.lock().unwrap().as_mut().unwrap().confirmation = Some(sender);
    state.cancel(&task.id).unwrap();
    assert!(receiver.await.is_err());
    assert!(state.respond(&task.id, 0, true).is_err());
}

#[test]
fn spawn_budget_cannot_be_evaded_with_multiple_calls_or_oversized_settings() {
    let mut used = 0;
    tools::reserve_spawns(&mut used, 3, 5).unwrap();
    assert!(tools::reserve_spawns(&mut used, 3, 5).is_err());
    assert_eq!(used, 3);
    tools::reserve_spawns(&mut used, 2, 5).unwrap();
    assert!(tools::reserve_spawns(&mut used, 1, 5).is_err());
    assert!(tools::reserve_spawns(&mut 0, 11, 100).is_err());
    assert!(tools::reserve_spawns(&mut 0, 0, 5).is_err());
}

#[test]
fn model_cannot_supply_approval_or_unknown_actions() {
    assert!(serde_json::from_str::<tools::Tool>(
        r#"{"tool":"terminate_nodes","node_ids":[1],"approved":true}"#
    )
    .is_err());
    assert!(
        serde_json::from_str::<tools::Tool>(r#"{"tool":"shell","command":"echo bad"}"#).is_err()
    );
    assert!(serde_json::from_str::<tools::Tool>(r#"{"tool":"terminate_nodes"}"#).is_err());
}

#[test]
fn room_tools_scope_inventory_and_reject_foreign_actions_before_dispatch() {
    use tools::{scope_call, Tool};
    let _db = crate::db::test_support::isolated();
    let mesh = crate::db::create_mesh("room", "C:/room").unwrap();
    let other = crate::db::create_mesh("other", "C:/other").unwrap();
    let spawn: Tool = serde_json::from_value(serde_json::json!({
        "tool": "spawn_worktree_nodes", "mesh_id": other.id, "requests": [{"initial_prompt":"Review"}]
    })).unwrap();
    assert!(scope_call(spawn, mesh.id).is_err());
    let id = crate::db::write_conn().query_row(
        "INSERT INTO agent_nodes(mesh_id, name, path, branch, env, provider) VALUES (?1,'other','C:/other','main','windows','codex') RETURNING id",
        [other.id], |row| row.get(0)).unwrap();
    let local = node(mesh.id, "local");
    assert_eq!(
        scope_call(
            Tool::MessageNodes {
                node_ids: vec![local, id],
                text: "Hello".into()
            },
            mesh.id
        )
        .unwrap_err(),
        "Target belongs to another Mesh"
    );
    assert!(scope_call(
        Tool::MessageNodes {
            node_ids: vec![local],
            text: "Hello".into()
        },
        mesh.id
    )
    .is_ok());
    for foreign in [
        serde_json::json!({"tool":"create_github_issue","mesh_id":other.id,"title":"t","body":"b"}),
        serde_json::json!({"tool":"comment_on_github_issue","mesh_id":other.id,"issue_number":1,"body":"b"}),
        serde_json::json!({"tool":"start_circuit_run","mesh_id":other.id,"prompt":"p"}),
        serde_json::json!({"tool":"get_room_report","mesh_id":other.id}),
        serde_json::json!({"tool":"get_node_overlap","mesh_id":other.id}),
        serde_json::json!({"tool":"get_github_issue","mesh_id":other.id,"issue_number":1}),
        serde_json::json!({"tool":"get_github_pr","mesh_id":other.id,"pr_number":1}),
        serde_json::json!({"tool":"update_github_issue","mesh_id":other.id,"issue_number":1,"state":"closed"}),
        serde_json::json!({"tool":"control_circuit_run","mesh_id":other.id,"run_id":1,"action":"cancel"}),
        serde_json::json!({"tool":"inspect_node","node_id":id}),
        serde_json::json!({"tool":"get_node_changes","node_id":id}),
        serde_json::json!({"tool":"start_review","node_id":id}),
    ] {
        let call: Tool = serde_json::from_value(foreign.clone()).unwrap();
        assert!(scope_call(call, mesh.id).is_err(), "{foreign}");
    }
    assert!(
        matches!(scope_call(Tool::GetFleetOverview, mesh.id), Ok(Tool::ListNodes { mesh_id: Some(id), .. }) if id == mesh.id)
    );
}

#[test]
fn invalid_prompts_do_not_claim_the_runner() {
    let state = CompanionState::default();
    assert!(state.start(" ".into(), None).is_err());
    assert!(state.start("x".repeat(16_001), None).is_err());
    assert!(state.snapshot().is_none());
}

#[test]
fn legacy_preferences_default_to_five_spawns() {
    let prefs: crate::preferences::AppPreferences = serde_json::from_str("{}").unwrap();
    assert_eq!(prefs.companion.spawn_limit, 5);
}

#[test]
fn assistant_uses_the_background_capability_instead_of_a_claude_allowlist() {
    let mut prefs = crate::preferences::AppPreferences::default();
    for harness in [
        "claude",
        "codex",
        "opencode2",
        "agy",
        "grok",
        "kimi",
        "commandcode",
        "mcode",
    ] {
        prefs.companion.launch_configuration = Some(harness.into());
        assert!(runner::resolve_launch(&prefs).is_ok(), "{harness}");
    }
    prefs.companion.launch_configuration = Some("terminal".into());
    assert!(runner::resolve_launch(&prefs)
        .err()
        .unwrap()
        .contains("one-shot background inference"));
    prefs.companion.launch_configuration = None;
    prefs.default_provider = Some("codex".into());
    assert!(runner::resolve_launch(&prefs).is_ok());
    prefs.default_provider = None;
    assert!(runner::resolve_launch(&prefs).is_ok());
}

#[test]
fn assistant_preserves_saved_models_and_rejects_unsupported_background_settings() {
    use crate::preferences::launch_configurations::{capture, snapshot, LaunchOverrides};
    let mut prefs = crate::preferences::AppPreferences::default();
    let mut plan = capture(&prefs, "codex", &LaunchOverrides::default()).unwrap();
    plan.configuration_id = "launch/assistant".into();
    plan.configuration_name = "Assistant".into();
    plan.model = Some("gpt-5.6-sol".into());
    plan.effort = Some("high".into());
    prefs.companion.launch_configuration = Some(plan.configuration_id.clone());
    prefs.spawn_configurations = vec![snapshot(plan.clone())];
    let launch = runner::resolve_launch(&prefs).unwrap();
    assert!(launch
        .args
        .windows(2)
        .any(|args| args == ["--model", "gpt-5.6-sol"]));
    assert!(launch.args.iter().any(|arg| arg.contains("high")));
    plan.extra_args = Some("--json".into());
    prefs.spawn_configurations = vec![snapshot(plan.clone())];
    assert!(runner::resolve_launch(&prefs)
        .err()
        .unwrap()
        .contains("extra CLI arguments"));
    plan.extra_args = None;
    plan.harness.runtime = Some(crate::models::EnvType::Wsl);
    prefs.harness_profiles = vec![plan.harness.clone()];
    prefs.spawn_configurations = vec![snapshot(plan)];
    assert!(runner::resolve_launch(&prefs).is_err());
}

#[test]
fn assistant_keeps_supported_provider_route_credentials() {
    use crate::preferences::{
        launch_configurations::{capture, snapshot, LaunchOverrides},
        ProviderAccount, ProviderPairing,
    };
    let mut prefs = crate::preferences::AppPreferences::default();
    prefs.provider_accounts.push(ProviderAccount {
        id: "assistant-test".into(),
        name: "Assistant Test".into(),
        api_key: Some("test-secret".into()),
        enabled: true,
        billing_mode: Default::default(),
        claude_compatible: true,
    });
    prefs.provider_pairings.push(ProviderPairing {
        harness_id: "claude".into(),
        provider_id: "assistant-test".into(),
        surface: crate::preferences::ApiSurface::Anthropic,
        base_url: Some("https://example.test".into()),
        model_tiers: crate::preferences::ModelTiers {
            default: Some("test-model".into()),
            ..Default::default()
        },
    });
    let mut plan = capture(&prefs, "claude:assistant-test", &LaunchOverrides::default()).unwrap();
    plan.configuration_id = "launch/assistant-route".into();
    prefs.companion.launch_configuration = Some(plan.configuration_id.clone());
    prefs.spawn_configurations = vec![snapshot(plan)];
    let launch = runner::resolve_launch(&prefs).unwrap();
    assert!(launch
        .env
        .iter()
        .any(|(key, value)| key == "ANTHROPIC_AUTH_TOKEN" && value == "test-secret"));
}

#[test]
fn assistant_settings_updates_preserve_other_fields_in_either_order() {
    for launch_first in [true, false] {
        let mut settings = CompanionSettings::default();
        let launch: CompanionSettingsUpdate =
            serde_json::from_str(r#"{"launch_configuration":"codex"}"#).unwrap();
        let limit: CompanionSettingsUpdate = serde_json::from_str(r#"{"spawn_limit":8}"#).unwrap();
        launch.validate().unwrap();
        limit.validate().unwrap();
        if launch_first {
            launch.apply(&mut settings);
            limit.apply(&mut settings);
        } else {
            limit.apply(&mut settings);
            launch.apply(&mut settings);
        }
        assert_eq!(settings.launch_configuration.as_deref(), Some("codex"));
        assert_eq!(settings.spawn_limit, 8);
        let clear: CompanionSettingsUpdate =
            serde_json::from_str(r#"{"launch_configuration":null}"#).unwrap();
        clear.apply(&mut settings);
        assert_eq!(settings.launch_configuration, None);
        assert_eq!(settings.spawn_limit, 8);
    }
    for limit in [0, 11] {
        let update: CompanionSettingsUpdate =
            serde_json::from_value(serde_json::json!({"spawn_limit":limit})).unwrap();
        assert!(update.validate().is_err());
    }
}

#[tokio::test]
async fn assistant_inference_uses_adapter_transports_and_decodes_large_replies() {
    use crate::preferences::{
        launch_configurations::{capture, LaunchOverrides},
        AppPreferences,
    };
    let directory = Arc::new(tempfile::tempdir().unwrap());
    let script = directory.path().join("fixture.cjs");
    std::fs::write(&script, r#"
const fs = require('fs');
const args = process.argv.slice(2);
const value = flag => args[args.indexOf(flag) + 1];
if (args.includes('--version')) { console.log('2.0.0'); process.exit(0); }
if (args.includes('--safe-mode') || args.includes('auth')) process.exit(21);
let prompt;
if (args.includes('--prompt-file')) prompt = fs.readFileSync(value('--prompt-file'), 'utf8');
else if (args.includes('--prompt')) prompt = value('--prompt');
else if (args.includes('--print') && value('--print') !== '--output-format') prompt = value('--print');
else prompt = fs.readFileSync(0, 'utf8');
const streamJsonInput = value('--input-format') === 'stream-json';
if (streamJsonInput) prompt = JSON.parse(prompt).message.content;
const reply = JSON.stringify({response: prompt});
if (args.includes('--output-last-message')) {
  if (prompt !== 'omit-final-message') fs.writeFileSync(value('--output-last-message'), reply);
  console.log('diagnostic output, not the final answer');
} else if (args.includes('--format')) console.log(JSON.stringify({type:'text',part:{text:reply}}));
else if (streamJsonInput) console.log(JSON.stringify({event:'result',result:{status:'SUCCESS',response:reply}}));
else if (args.includes('stream-json')) console.log(JSON.stringify({role:'assistant',content:reply}));
else if (args.includes('json')) console.log(JSON.stringify({type:'result',result:reply}));
else console.log(reply);
"#).unwrap();
    let executable = directory.path().join(if cfg!(windows) {
        "fixture.cmd"
    } else {
        "fixture"
    });
    if cfg!(windows) {
        std::fs::write(
            &executable,
            format!("@echo off\r\nnode \"{}\" %*\r\n", script.display()),
        )
        .unwrap();
    } else {
        crate::env::test_helpers::write_executable(
            &executable,
            format!("#!/bin/sh\nexec node '{}' \"$@\"\n", script.display()),
        );
    }
    let (_sender, mut cancel) = watch::channel(false);
    for (index, harness) in [
        "claude",
        "codex",
        "opencode2",
        "agy",
        "grok",
        "kimi",
        "commandcode",
        "mcode",
    ]
    .into_iter()
    .enumerate()
    {
        let prefs = AppPreferences::default();
        let mut plan = capture(&prefs, harness, &LaunchOverrides::default()).unwrap();
        plan.harness.executable = Some(executable.clone());
        let launch = Arc::new(crate::agent::background::resolve_plan(plan, &prefs).unwrap());
        let prompt = format!("{harness} {}", "x".repeat(5000));
        let raw = runner::infer(
            launch.clone(),
            directory.clone(),
            index,
            prompt.clone(),
            &mut cancel,
        )
        .await
        .unwrap_or_else(|error| panic!("{harness}: {error}"));
        let reply: serde_json::Value = serde_json::from_str(&raw).unwrap();
        assert_eq!(reply["response"], prompt, "{harness}");
        if harness == "codex" {
            let missing = runner::infer(
                launch,
                directory.clone(),
                100,
                "omit-final-message".into(),
                &mut cancel,
            )
            .await
            .unwrap_err();
            assert!(
                missing.contains("final message is unavailable"),
                "{missing}"
            );
        }
    }
}

#[test]
fn companion_creation_preserves_frozen_launch_overrides() {
    use crate::preferences::{
        launch_configurations::{snapshot, ResolvedLaunchPlan},
        HarnessProfile,
    };
    let _isolation = crate::db::test_support::isolated();
    crate::db::write_conn().execute_batch("INSERT INTO meshes(id,name,path,use_worktree) VALUES(1,'test','/companion-fixture',0);").unwrap();
    let configuration = snapshot(ResolvedLaunchPlan {
        configuration_id: "launch/companion-test".into(),
        configuration_name: "Configured".into(),
        spawn_option_id: "codex".into(),
        harness: HarnessProfile {
            id: "codex".into(),
            name: "Codex".into(),
            harness: "codex".into(),
            runtime: Some(crate::models::EnvType::Windows),
            wsl_distro: None,
            executable: None,
        },
        route: None,
        verification: None,
        model: Some("gpt-5.6-sol".into()),
        effort: Some("high".into()),
        extra_args: None,
        agent: None,
        harness_login: None,
    });
    let request = tools::SpawnInput {
        issue_number: None,
        initial_prompt: Some("test".into()),
        launch_config_id: Some(configuration.id.clone()),
    };
    let intent = crate::agent::spawn::SpawnIntent::Prompt {
        text: "test".into(),
    };
    let node = tools::create_node(1, &request, None, &intent, Some(&configuration)).unwrap();
    let saved = crate::db::node_spawn_configuration(node.id, "codex")
        .unwrap()
        .unwrap();
    assert_eq!(saved.id, configuration.id);
    assert_eq!(saved.model, configuration.model);
    assert_eq!(saved.effort, configuration.effort);
    assert_eq!(node.env, crate::models::EnvType::Windows);
    assert!(
        node.use_worktree,
        "Companion forces a Worktree Node even on a root-node Mesh"
    );
}

#[tokio::test]
async fn agy_inference_uses_stream_json_stdin_beyond_the_argument_limit() {
    use crate::preferences::{
        launch_configurations::{capture, LaunchOverrides},
        AppPreferences,
    };
    let directory = Arc::new(tempfile::tempdir().unwrap());
    let script = directory.path().join("agy-fixture.cjs");
    std::fs::write(&script, r#"
const fs = require('fs');
const args = process.argv.slice(2);
if (!args.includes('--input-format') || !args.includes('stream-json') || args.includes('--print') || args.includes('--prompt')) process.exit(22);
const line = fs.readFileSync(0, 'utf8').trim().split(/\r?\n/)[0];
const event = JSON.parse(line);
if (event.event !== 'user' || typeof event.message?.content !== 'string') process.exit(21);
const reply = JSON.stringify({response: event.message.content});
console.log(JSON.stringify({event:'init',init:{tools:[]}}));
console.log(JSON.stringify({event:'result',result:{status:'SUCCESS',response:reply}}));
"#).unwrap();
    let executable = directory.path().join(if cfg!(windows) {
        "agy-fixture.cmd"
    } else {
        "agy-fixture"
    });
    if cfg!(windows) {
        std::fs::write(
            &executable,
            format!("@echo off\r\nnode \"{}\" %*\r\n", script.display()),
        )
        .unwrap();
    } else {
        crate::env::test_helpers::write_executable(
            &executable,
            format!("#!/bin/sh\nexec node '{}' \"$@\"\n", script.display()),
        );
    }
    let prefs = AppPreferences::default();
    let mut plan = capture(&prefs, "agy", &LaunchOverrides::default()).unwrap();
    plan.harness.executable = Some(executable);
    let launch = Arc::new(crate::agent::background::resolve_plan(plan, &prefs).unwrap());
    let (_sender, mut cancel) = watch::channel(false);
    let prompt = format!("agy companion prompt\n{}", "x".repeat(20_000));
    let raw = runner::infer(launch, directory, 0, prompt.clone(), &mut cancel)
        .await
        .unwrap_or_else(|error| panic!("{error}"));
    let reply: serde_json::Value = serde_json::from_str(&raw).unwrap();
    assert_eq!(reply["response"], prompt);
}

#[test]
fn room_brief_scopes_the_task_and_explains_merged_pull_requests() {
    let brief = opening::room_brief(42);
    assert!(brief
        .starts_with("This conversation belongs to Mesh 42. All tools are scoped to that Mesh."));
    assert!(brief.contains("merged_at"));
    assert!(brief.contains("buildmesh://node/ID"));
    assert!(!brief.contains('\n'), "one system line in the history JSON");
}

fn conversation(prompt: &str) -> Vec<serde_json::Value> {
    serde_json::from_str(prompt.split_once("Conversation JSON:\n").unwrap().1).unwrap()
}

#[test]
fn prompt_keeps_the_latest_spawn_visible_when_history_exceeds_the_harness_limit() {
    use serde_json::json;
    let budget = 180_000;
    let request = "spawn a node to move companion results to notifications";
    let mut history = vec![json!({"role":"user","content":request})];
    let nodes: Vec<_> = (0..2000)
        .map(|id| json!({"id": id, "digest": "x".repeat(90)}))
        .collect();
    runner::record_step(
        &mut history,
        r#"{"tool":"get_fleet_overview"}"#.into(),
        json!({"nodes": nodes}),
        budget,
    );
    let prompt = runner::render_prompt(5, &mut history, budget).unwrap();
    assert!(prompt.len() <= budget, "{} bytes", prompt.len());
    let seen = conversation(&prompt);
    let overview = &seen.last().unwrap()["content"];
    assert_eq!(overview["truncated"], true, "{overview}");
    assert!(overview["note"].as_str().unwrap().contains("narrow"));

    let spawn = r#"{"tool":"spawn_worktree_nodes","mesh_id":65,"requests":[{"initial_prompt":"move companion results to notifications"}]}"#;
    runner::record_step(
        &mut history,
        spawn.into(),
        json!([{"node_id": 8391, "link": "buildmesh://node/8391"}]),
        budget,
    );
    let prompt = runner::render_prompt(5, &mut history, budget).unwrap();
    assert!(prompt.len() <= budget, "{} bytes", prompt.len());
    let seen = conversation(&prompt);
    assert_eq!(seen[0]["content"], request);
    assert_eq!(seen[seen.len() - 2]["content"], spawn);
    assert_eq!(seen[seen.len() - 1]["content"][0]["node_id"], 8391);
}

#[test]
fn prompt_drops_the_oldest_results_first_across_a_long_task() {
    use serde_json::json;
    let budget = 180_000;
    let mut history = vec![json!({"role":"user","content":"survey the fleet"})];
    for step in 0..24 {
        runner::record_step(
            &mut history,
            format!(r#"{{"tool":"inspect_node","node_id":{step}}}"#),
            json!({"step": step, "transcript": "y".repeat(40_000)}),
            budget,
        );
        let prompt = runner::render_prompt(5, &mut history, budget).unwrap();
        assert!(
            prompt.len() <= budget,
            "step {step}: {} bytes",
            prompt.len()
        );
        let seen = conversation(&prompt);
        assert_eq!(seen.len(), 1 + 2 * (step + 1), "every action stays listed");
        assert_eq!(seen.last().unwrap()["content"]["step"], step);
        let kept: Vec<_> = seen[2..]
            .iter()
            .step_by(2)
            .map(|result| result["content"].is_object())
            .collect();
        assert!(
            kept.windows(2).all(|pair| pair[0] <= pair[1]),
            "step {step}: a result is dropped only after every older one: {kept:?}"
        );
        assert!(
            step < 4 || !kept[0],
            "step {step}: an over-budget task drops the oldest result"
        );
    }
}

#[test]
fn agy_companion_prompts_stay_below_antigravity_input_truncation() {
    use crate::preferences::{
        launch_configurations::{capture, LaunchOverrides},
        AppPreferences,
    };
    let prefs = AppPreferences::default();
    let plan = capture(&prefs, "agy", &LaunchOverrides::default()).unwrap();
    let launch = crate::agent::background::resolve_plan(plan, &prefs).unwrap();
    let antigravity_truncates_after = 192_000 - "<USER_REQUEST>\n".len();
    assert!(
        runner::prompt_budget(&launch) < antigravity_truncates_after,
        "{}",
        runner::prompt_budget(&launch)
    );
}

#[test]
fn a_task_never_spawns_the_same_request_twice() {
    let prompt = |text: &str| tools::SpawnInput {
        issue_number: None,
        initial_prompt: Some(text.into()),
        launch_config_id: None,
    };
    let issue = |number| tools::SpawnInput {
        issue_number: Some(number),
        initial_prompt: None,
        launch_config_id: None,
    };
    let open = |number: i64| crate::services::github::wire::GitHubIssue {
        number,
        title: format!("Issue {number}"),
        body: String::new(),
        url: String::new(),
        state: "open".into(),
        labels: vec![],
        blocked_by: vec![],
        author: String::new(),
    };
    let mut ledger = tools::SpawnLedger::default();
    ledger
        .admit(vec![prompt("move companion results")], 5, &[])
        .unwrap();
    let error = ledger
        .admit(vec![prompt("  move companion results\n")], 5, &[])
        .unwrap_err();
    assert!(error.contains("already requested"), "{error}");
    assert!(!error.contains("spawned a node"), "{error}");
    assert!(ledger
        .check(&[prompt("move companion results")], 5)
        .is_err());

    let missing = ledger.admit(vec![issue(7)], 5, &[open(9)]).unwrap_err();
    assert!(
        missing.contains("not in the current open issue list"),
        "{missing}"
    );
    let prepared = ledger.admit(vec![issue(7)], 5, &[open(7)]).unwrap();
    assert_eq!(
        prepared[0].1.as_deref(),
        Some("Issue 7"),
        "a failed lookup does not block a retry"
    );

    assert!(ledger
        .admit(vec![issue(7), prompt("other")], 5, &[open(7)])
        .is_err());
    assert!(ledger
        .admit(vec![issue(8), issue(8)], 5, &[open(8)])
        .is_err());
    assert_eq!(ledger.used, 2, "rejected requests reserve no budget");
    ledger
        .admit(vec![prompt("best of two"), prompt("best of two")], 5, &[])
        .unwrap();
    assert_eq!(ledger.used, 4);
}

#[test]
fn prompt_keeps_the_latest_result_visible_at_an_argument_transport_limit() {
    use serde_json::json;
    let budget = 16_000;
    let mut history = vec![
        json!({"role":"system","content":opening::room_brief(65)}),
        json!({"role":"user","content":"z".repeat(2_000)}),
    ];
    for step in 0..40 {
        let rows: Vec<_> = (0..300).map(|row| json!({"\"q\"": row})).collect();
        runner::record_step(
            &mut history,
            format!(r#"{{"tool":"list_nodes","status":"working","mesh_id":{step}}}"#),
            json!([format!("step-{step}"), rows]),
            budget,
        );
        let prompt = runner::render_prompt(5, &mut history, budget)
            .unwrap_or_else(|error| panic!("step {step}: {error}"));
        assert!(
            prompt.len() <= budget,
            "step {step}: {} bytes",
            prompt.len()
        );
        let seen = conversation(&prompt);
        assert_eq!(seen.len(), 2 + 2 * (step + 1), "every action stays listed");
        assert!(
            seen.last().unwrap()["content"].to_string().len() > 1_500,
            "step {step}: the latest result stays useful"
        );
        assert!(
            seen.last().unwrap()["content"]
                .to_string()
                .contains(&format!("step-{step}")),
            "step {step}: the latest result stays visible"
        );
    }
}

#[test]
fn a_crowded_prompt_forgets_old_lookups_but_never_an_action() {
    use serde_json::json;
    let budget = 16_000;
    let action = r#"{"tool":"message_nodes","node_ids":[1],"text":"Rebase and re-run the suite."}"#;
    let mut history = vec![json!({"role":"user","content":"z".repeat(2_000)})];
    for step in 0..40 {
        let raw = match step {
            3 => action.to_owned(),
            _ => format!(r#"{{"tool":"list_nodes","status":"{}"}}"#, "w".repeat(200)),
        };
        runner::record_step(&mut history, raw, json!("y".repeat(6_000)), budget);
        let prompt = runner::render_prompt(5, &mut history, budget).unwrap();
        assert!(
            prompt.len() <= budget,
            "step {step}: {} bytes",
            prompt.len()
        );
        assert!(step < 3 || prompt.contains("Rebase and re-run the suite."));
    }
    assert_eq!(history[1]["content"], "(earlier lookup)");
}

fn node(mesh_id: i64, name: &str) -> i64 {
    crate::db::write_conn()
        .query_row(
            "INSERT INTO agent_nodes(mesh_id, name, path, branch, env, provider) VALUES (?1,?2,'C:/node','main','windows','codex') RETURNING id",
            rusqlite::params![mesh_id, name],
            |row| row.get(0),
        )
        .unwrap()
}

struct ScriptedGate {
    decision: Result<(), String>,
    cancelled: bool,
    unwritable: Vec<crate::models::RoomActionState>,
    asked: std::sync::Mutex<Vec<String>>,
    cards: std::sync::Mutex<Vec<crate::models::RoomAction>>,
}

impl ScriptedGate {
    fn answering(decision: Result<(), String>, cancelled: bool) -> Self {
        Self {
            decision,
            cancelled,
            unwritable: Vec::new(),
            asked: Default::default(),
            cards: Default::default(),
        }
    }

    fn unable_to_record(mut self, states: &[crate::models::RoomActionState]) -> Self {
        self.unwritable = states.to_vec();
        self
    }

    fn states(&self) -> Vec<crate::models::RoomActionState> {
        self.cards.lock().unwrap().iter().map(|c| c.state).collect()
    }
}

impl actions::Gate for ScriptedGate {
    async fn publish(&self, card: &crate::models::RoomAction) -> Result<(), String> {
        if self.unwritable.contains(&card.state) {
            return Err("the room is unavailable".into());
        }
        self.cards.lock().unwrap().push(card.clone());
        Ok(())
    }

    async fn confirm(&self, description: String) -> Result<(), String> {
        self.asked.lock().unwrap().push(description);
        self.decision.clone()
    }

    fn cancelled(&self) -> bool {
        self.cancelled
    }
}

fn running_circuit(mesh: i64) -> i64 {
    let db = crate::db::write_conn();
    let circuit: i64 = db
        .query_row(
            "INSERT INTO autopilot_circuits(mesh_id, name, description, graph_json) VALUES (?1,'Nightly','','{}') RETURNING id",
            [mesh],
            |row| row.get(0),
        )
        .unwrap();
    db.query_row(
        "INSERT INTO autopilot_circuit_runs(circuit_id, mesh_id, trigger_identity, state, context_json) VALUES (?1,?2,'manual:1','running','{}') RETURNING id",
        [circuit, mesh],
        |row| row.get(0),
    )
    .unwrap()
}

#[tokio::test]
async fn a_change_that_cannot_apply_is_refused_before_the_user_is_asked() {
    use serde_json::json;
    let _db = crate::db::test_support::isolated();
    let mesh = crate::db::create_mesh("room", "C:/room").unwrap().id;
    let other = crate::db::create_mesh("other", "C:/other").unwrap().id;
    let run = running_circuit(mesh);
    let target = node(mesh, "fix-login");
    for (call, expected) in [
        (
            json!({"tool":"update_github_issue","mesh_id":mesh,"issue_number":1}),
            "Say what should change",
        ),
        (
            json!({"tool":"update_github_issue","mesh_id":mesh,"issue_number":0,"state":"open"}),
            "by its number",
        ),
        (
            json!({"tool":"update_github_issue","mesh_id":mesh,"issue_number":1,"add_labels":["Bug"],"remove_labels":["bug"]}),
            "both",
        ),
        (
            json!({"tool":"control_circuit_run","mesh_id":mesh,"run_id":run,"action":"resume"}),
            "is running",
        ),
        (
            json!({"tool":"control_circuit_run","mesh_id":other,"run_id":run,"action":"pause"}),
            "does not belong",
        ),
        (
            json!({"tool":"control_circuit_run","mesh_id":mesh,"run_id":run + 9,"action":"pause"}),
            "does not belong",
        ),
        (
            json!({"tool":"start_review","node_id":target,"max_rounds":0}),
            "between 1 and 10",
        ),
    ] {
        let tool: tools::Tool = serde_json::from_value(call.clone()).unwrap();
        let error = effects::plan_for(tool, "task-1", &tools::SpawnLedger::default(), 5, false)
            .await
            .err()
            .unwrap_or_else(|| panic!("{call} was offered"));
        assert!(error.contains(expected), "{call}: {error}");
    }
}

#[test]
fn a_circuit_change_is_checked_again_when_the_user_confirms_late() {
    let _db = crate::db::test_support::isolated();
    let mesh = crate::db::create_mesh("room", "C:/room").unwrap().id;
    let target = node(mesh, "fix-login");
    let run = running_circuit(mesh);
    assert!(effects::controllable_run(run, tools::RunControl::Cancel).is_ok());
    assert!(effects::reviewable(target).is_ok());
    crate::db::write_conn()
        .execute(
            "UPDATE autopilot_circuit_runs SET source_agent_node_id = ?1 WHERE id = ?2",
            [target, run],
        )
        .unwrap();
    assert!(effects::reviewable(target)
        .unwrap_err()
        .contains("already has live Circuit Run"));

    crate::db::set_circuit_run_state(run, "failed").unwrap();
    assert!(effects::controllable_run(run, tools::RunControl::Cancel)
        .unwrap_err()
        .contains("is failed"));
    assert!(effects::reviewable(target).is_ok());
}

#[tokio::test]
async fn a_card_names_its_mesh_when_the_task_reaches_every_mesh() {
    use serde_json::json;
    let _db = crate::db::test_support::isolated();
    let mesh = crate::db::create_mesh("payments", "C:/pay").unwrap().id;
    let run = running_circuit(mesh);
    for call in [
        json!({"tool":"spawn_worktree_nodes","mesh_id":mesh,"requests":[{"initial_prompt":"Fix the test"}]}),
        json!({"tool":"start_circuit_run","mesh_id":mesh,"prompt":"Check it"}),
        json!({"tool":"control_circuit_run","mesh_id":mesh,"run_id":run,"action":"pause"}),
    ] {
        for cross_mesh in [true, false] {
            let tool: tools::Tool = serde_json::from_value(call.clone()).unwrap();
            let effects::Plan::Act(planned) = effects::plan_for(
                tool,
                "task-1",
                &tools::SpawnLedger::default(),
                5,
                cross_mesh,
            )
            .await
            .unwrap() else {
                panic!("{call} ran without a card");
            };
            let shown = serde_json::to_string(&planned.card).unwrap();
            assert_eq!(shown.contains("payments"), cross_mesh, "{shown}");
        }
    }
}

fn changes_the_mesh(tool: &tools::Tool) -> bool {
    use tools::Tool;
    match tool {
        Tool::GetFleetOverview
        | Tool::ListNodes { .. }
        | Tool::InspectNode { .. }
        | Tool::GetNodeChanges { .. }
        | Tool::GetNodeOverlap { .. }
        | Tool::ListGithubIssues { .. }
        | Tool::ListGithubPrs { .. }
        | Tool::GetGithubIssue { .. }
        | Tool::GetGithubPr { .. }
        | Tool::GetCircuitSummary { .. }
        | Tool::GetMachineLoad
        | Tool::GetUsageLimits
        | Tool::ReadResult { .. }
        | Tool::GetRoomReport { .. }
        | Tool::NavigateUi { .. } => false,
        Tool::SpawnWorktreeNodes { .. }
        | Tool::MessageNodes { .. }
        | Tool::CreateGithubIssue { .. }
        | Tool::CommentOnGithubIssue { .. }
        | Tool::UpdateGithubIssue { .. }
        | Tool::StartCircuitRun { .. }
        | Tool::ControlCircuitRun { .. }
        | Tool::StartReview { .. }
        | Tool::TerminateNodes { .. }
        | Tool::BulkReconfigureReviewers { .. } => true,
    }
}

async fn planned(call: &serde_json::Value) -> effects::Plan {
    let tool: tools::Tool = serde_json::from_value(call.clone()).unwrap();
    effects::plan_for(tool, "task-1", &tools::SpawnLedger::default(), 5, false)
        .await
        .unwrap_or_else(|error| panic!("{call}: {error}"))
}

#[tokio::test]
async fn every_tool_that_changes_the_mesh_does_nothing_until_the_user_confirms() {
    use crate::models::RoomActionState::{Cancelled, Proposed, Running, Succeeded};
    use serde_json::json;
    let _db = crate::db::test_support::isolated();
    let mesh = crate::db::create_mesh("room", "C:/room").unwrap().id;
    let first = node(mesh, "fix-login");
    let second = node(mesh, "release");
    let run = running_circuit(mesh);
    let calls = [
        (json!({"tool":"get_fleet_overview"}), vec![]),
        (json!({"tool":"list_nodes"}), vec![]),
        (json!({"tool":"inspect_node","node_id":first}), vec![]),
        (json!({"tool":"list_github_issues","mesh_id":mesh}), vec![]),
        (json!({"tool":"list_github_prs","mesh_id":mesh}), vec![]),
        (json!({"tool":"get_circuit_summary","mesh_id":mesh}), vec![]),
        (json!({"tool":"get_room_report","mesh_id":mesh}), vec![]),
        (json!({"tool":"navigate_ui","node_id":first}), vec![]),
        (json!({"tool":"get_node_changes","node_id":first}), vec![]),
        (json!({"tool":"get_node_overlap","mesh_id":mesh}), vec![]),
        (
            json!({"tool":"get_github_issue","mesh_id":mesh,"issue_number":1}),
            vec![],
        ),
        (
            json!({"tool":"get_github_pr","mesh_id":mesh,"pr_number":1}),
            vec![],
        ),
        (json!({"tool":"get_machine_load"}), vec![]),
        (json!({"tool":"get_usage_limits"}), vec![]),
        (json!({"tool":"read_result","result":1}), vec![]),
        (
            json!({"tool":"update_github_issue","mesh_id":mesh,"issue_number":12,"state":"closed","add_labels":["fixed"],"remove_labels":["triage"]}),
            vec![
                "Change issue #12",
                "Close the issue",
                "Add labels: fixed",
                "Remove labels: triage",
            ],
        ),
        (
            json!({"tool":"control_circuit_run","mesh_id":mesh,"run_id":run,"action":"cancel"}),
            vec![
                "Cancel Circuit Run",
                "Circuit: Nightly",
                "Current state: running",
                "closed",
            ],
        ),
        (
            json!({"tool":"start_review","node_id":first,"max_rounds":2}),
            vec![
                "Start a review of fix-login",
                "the default reviewer",
                "at most 2",
            ],
        ),
        (
            json!({"tool":"create_github_issue","mesh_id":mesh,"title":"Retention test is flaky","body":"It fails under load.","labels":["bug"]}),
            vec![
                "Title: Retention test is flaky",
                "Body: It fails under load.",
                "Labels: bug",
            ],
        ),
        (
            json!({"tool":"comment_on_github_issue","mesh_id":mesh,"issue_number":12,"body":"Seen again today."}),
            vec!["issue #12", "Comment: Seen again today."],
        ),
        (
            json!({"tool":"message_nodes","node_ids":[first, second],"text":"Rebase and re-run."}),
            vec![
                "Recipients: fix-login, release",
                "Message: Rebase and re-run.",
            ],
        ),
        (
            json!({"tool":"spawn_worktree_nodes","mesh_id":mesh,"requests":[{"initial_prompt":"Fix the flaky test"}]}),
            vec![
                "Start 1 Worktree Node",
                "Fix the flaky test",
                "default Launch Configuration",
            ],
        ),
        (
            json!({"tool":"start_circuit_run","mesh_id":mesh,"prompt":"Review the parser"}),
            vec!["Start a Circuit Run", "Prompt: Review the parser"],
        ),
        (
            json!({"tool":"terminate_nodes","node_ids":[first],"discard_worktree":true}),
            vec!["Stop 1 node", "fix-login", "DELETE their worktrees"],
        ),
        (
            json!({"tool":"bulk_reconfigure_reviewers","node_ids":[first],"provider_route":"claude"}),
            vec!["Change unstarted reviewers", "Reviewer: claude"],
        ),
    ];
    let mut gated = 0;
    for (call, shown) in &calls {
        let tool: tools::Tool = serde_json::from_value(call.clone()).unwrap();
        let expected = changes_the_mesh(&tool);
        let effects::Plan::Act(action) = planned(call).await else {
            assert!(!expected, "{call} must wait for confirmation");
            continue;
        };
        assert!(expected, "{call} is read-only and needs no confirmation");
        gated += 1;

        for (gate, reason) in [
            (
                ScriptedGate::answering(Err("Action cancelled by user".into()), false),
                "Action cancelled by user",
            ),
            (ScriptedGate::answering(Ok(()), true), "Task cancelled"),
        ] {
            let effects::Plan::Act(action) = planned(call).await else {
                unreachable!()
            };
            let ran = std::sync::atomic::AtomicUsize::new(0);
            let count = &ran;
            let outcome = actions::confirm_then(&gate, *action, move |_| async move {
                count.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
                Ok(vec![])
            })
            .await;
            assert_eq!(ran.into_inner(), 0, "{call}: ran without confirmation");
            assert_eq!(
                outcome,
                actions::ToolOutcome::Declined(reason.into()),
                "{call}"
            );
            assert_eq!(gate.states(), [Proposed, Cancelled], "{call}");
            let asked = gate.asked.lock().unwrap();
            assert_eq!(asked.len(), 1, "{call}");
            for text in shown {
                assert!(
                    asked[0].contains(text),
                    "{call}: {:?} lacks {text:?}",
                    asked[0]
                );
            }
        }

        let gate = ScriptedGate::answering(Ok(()), false);
        let ran = std::sync::atomic::AtomicUsize::new(0);
        let count = &ran;
        let outcome = actions::confirm_then(&gate, *action, move |_| async move {
            count.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
            Ok(vec![crate::models::RoomActionResult {
                label: "done".into(),
                ..Default::default()
            }])
        })
        .await;
        assert_eq!(ran.into_inner(), 1, "{call}: confirmed once, runs once");
        assert!(matches!(outcome, actions::ToolOutcome::Done(_)), "{call}");
        assert_eq!(gate.states(), [Proposed, Running, Succeeded], "{call}");
    }
    assert_eq!(gated, 10, "one sample for every tool that changes the Mesh");
    assert_eq!(calls.len(), 25, "one sample for every tool");
}

#[tokio::test]
async fn a_message_to_several_nodes_carries_exactly_the_confirmed_recipients() {
    let _db = crate::db::test_support::isolated();
    let mesh = crate::db::create_mesh("room", "C:/room").unwrap().id;
    let first = node(mesh, "fix-login");
    let second = node(mesh, "release");
    node(mesh, "bystander");
    let call = serde_json::json!({"tool":"message_nodes","node_ids":[first, second],"text":" Rebase and re-run. "});
    let effects::Plan::Act(action) = planned(&call).await else {
        panic!("a message changes the Mesh")
    };
    let gate = ScriptedGate::answering(Ok(()), false);
    let delivered = std::sync::Mutex::new(None);
    let slot = &delivered;
    actions::confirm_then(&gate, *action, move |approved| async move {
        *slot.lock().unwrap() = Some(approved.into_mutation());
        Ok(vec![])
    })
    .await;
    let Some(actions::Mutation::MessageNodes { recipients, text }) =
        delivered.into_inner().unwrap()
    else {
        panic!("the confirmed action is the message")
    };
    assert_eq!(text, "Rebase and re-run.");
    assert_eq!(
        recipients
            .iter()
            .map(|r| (r.node_id, r.mesh_id, r.name.as_str()))
            .collect::<Vec<_>>(),
        [(first, mesh, "fix-login"), (second, mesh, "release")]
    );

    for refused in [
        serde_json::json!({"tool":"message_nodes","node_ids":[first, first],"text":"Twice"}),
        serde_json::json!({"tool":"message_nodes","node_ids":[],"text":"Nobody"}),
        serde_json::json!({"tool":"message_nodes","node_ids":[first],"text":"  "}),
        serde_json::json!({"tool":"message_nodes","node_ids":[first + 1000],"text":"Missing"}),
    ] {
        let tool: tools::Tool = serde_json::from_value(refused.clone()).unwrap();
        assert!(
            effects::plan_for(tool, "task-1", &tools::SpawnLedger::default(), 5, false)
                .await
                .is_err(),
            "{refused}"
        );
    }
}

fn proposal() -> actions::Planned {
    actions::Planned {
        card: actions::card(
            crate::models::RoomActionKind::MessageNodes,
            "task-1",
            "Send a message to 2 nodes",
            vec![("Message", "Rebase".to_string())],
        ),
        mutation: actions::Mutation::MessageNodes {
            recipients: vec![],
            text: "Rebase".into(),
        },
    }
}

fn result(label: &str, error: Option<&str>) -> crate::models::RoomActionResult {
    crate::models::RoomActionResult {
        label: label.into(),
        error: error.map(str::to_owned),
        ..Default::default()
    }
}

#[tokio::test]
async fn a_failed_action_is_reported_apart_from_a_cancelled_and_a_successful_one() {
    use crate::models::RoomActionState::{Failed, Partial, Proposed, Running, Succeeded};
    use actions::ToolOutcome;

    let gate = ScriptedGate::answering(Ok(()), false);
    let refused = actions::confirm_then(&gate, proposal(), |_| async {
        Err("GitHub API error 403: Resource not accessible".to_string())
    })
    .await;
    assert_eq!(
        refused,
        ToolOutcome::Failed("GitHub API error 403: Resource not accessible".into())
    );
    assert_eq!(gate.states(), [Proposed, Running, Failed]);
    let card = gate.cards.lock().unwrap().last().cloned().unwrap();
    assert_eq!(
        card.error.as_deref(),
        Some("GitHub API error 403: Resource not accessible")
    );
    assert!(actions::card_text(&card).starts_with("Failed: "));

    let gate = ScriptedGate::answering(Ok(()), false);
    let nobody = actions::confirm_then(&gate, proposal(), |_| async {
        Ok(vec![
            result("fix-login", Some("not running")),
            result("release", Some("not running")),
        ])
    })
    .await;
    assert_eq!(
        nobody,
        ToolOutcome::Failed("fix-login: not running; release: not running".into())
    );
    assert_eq!(gate.states(), [Proposed, Running, Failed]);

    let gate = ScriptedGate::answering(Ok(()), false);
    let some = actions::confirm_then(&gate, proposal(), |_| async {
        Ok(vec![
            result("fix-login", None),
            result("release", Some("not running")),
        ])
    })
    .await;
    let ToolOutcome::Done(value) = some else {
        panic!("a partly delivered message reports what was delivered")
    };
    assert_eq!(value["status"], "partial");
    assert_eq!(value["results"][1]["error"], "not running");
    assert_eq!(gate.states(), [Proposed, Running, Partial]);
    let card = gate.cards.lock().unwrap().last().cloned().unwrap();
    assert!(actions::card_text(&card).starts_with("Partly done: "));

    let gate = ScriptedGate::answering(Ok(()), false);
    let all = actions::confirm_then(&gate, proposal(), |_| async {
        Ok(vec![result("fix-login", None)])
    })
    .await;
    assert!(matches!(&all, ToolOutcome::Done(value) if value["status"] == "succeeded"));
    assert_eq!(gate.states(), [Proposed, Running, Succeeded]);

    let seen: Vec<_> = [
        all,
        ToolOutcome::Declined("Action cancelled by user".into()),
        refused,
    ]
    .into_iter()
    .map(runner::tool_result)
    .map(|(step, value)| (step, value["status"].as_str().unwrap().to_owned()))
    .collect();
    assert_eq!(
        seen,
        [
            ("Completed", "succeeded".to_string()),
            ("Cancelled", "cancelled".to_string()),
            ("Failed", "failed".to_string()),
        ]
    );
}

#[test]
fn the_catalog_only_offers_calls_the_dispatcher_accepts() {
    let mut offered = std::collections::BTreeSet::new();
    let mut rest = tools::CATALOG;
    while let Some(start) = rest.find(r#"{"tool":"#) {
        rest = &rest[start..];
        let mut stream = serde_json::Deserializer::from_str(rest).into_iter::<serde_json::Value>();
        let call = stream.next().unwrap().unwrap();
        rest = &rest[stream.byte_offset()..];
        offered.insert(call["tool"].as_str().unwrap().to_owned());
        serde_json::from_value::<tools::Tool>(call.clone())
            .unwrap_or_else(|error| panic!("{call}: {error}"));
    }
    assert_eq!(
        offered.into_iter().collect::<Vec<_>>(),
        [
            "bulk_reconfigure_reviewers",
            "comment_on_github_issue",
            "control_circuit_run",
            "create_github_issue",
            "get_circuit_summary",
            "get_fleet_overview",
            "get_github_issue",
            "get_github_pr",
            "get_machine_load",
            "get_node_changes",
            "get_node_overlap",
            "get_room_report",
            "get_usage_limits",
            "inspect_node",
            "list_github_issues",
            "list_github_prs",
            "list_nodes",
            "message_nodes",
            "navigate_ui",
            "read_result",
            "spawn_worktree_nodes",
            "start_circuit_run",
            "start_review",
            "terminate_nodes",
            "update_github_issue",
        ]
    );
}

#[test]
fn the_room_brief_directs_actions_through_tools_and_honest_reporting() {
    let brief = opening::room_brief(7);
    assert!(brief.contains("get_room_report"));
    assert!(brief.contains("call the tool with the full draft"));
    assert!(brief.contains("only when its result says succeeded"));
    assert!(!brief.contains("do not claim to have filed it"));
}

#[tokio::test]
async fn an_action_whose_draft_cannot_be_shown_is_refused_without_asking() {
    use crate::models::RoomActionState::{Proposed, Running};
    for (unwritable, asked) in [(Proposed, 0), (Running, 1)] {
        let gate = ScriptedGate::answering(Ok(()), false).unable_to_record(&[unwritable]);
        let ran = std::sync::atomic::AtomicUsize::new(0);
        let count = &ran;
        let outcome = actions::confirm_then(&gate, proposal(), move |_| async move {
            count.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
            Ok(vec![])
        })
        .await;
        assert_eq!(ran.into_inner(), 0, "{unwritable:?}: ran unseen");
        assert_eq!(gate.asked.lock().unwrap().len(), asked, "{unwritable:?}");
        let actions::ToolOutcome::Failed(error) = outcome else {
            panic!("{unwritable:?}: {outcome:?}")
        };
        assert!(error.contains("Nothing was done"), "{error}");
        assert!(error.contains("the room is unavailable"), "{error}");
    }
}

#[tokio::test]
async fn an_outcome_the_room_could_not_record_still_reaches_the_model() {
    use crate::models::RoomActionState::Succeeded;
    let gate = ScriptedGate::answering(Ok(()), false).unable_to_record(&[Succeeded]);
    let outcome = actions::confirm_then(&gate, proposal(), |_| async {
        Ok(vec![crate::models::RoomActionResult {
            label: "fix-login".into(),
            ..Default::default()
        }])
    })
    .await;
    let actions::ToolOutcome::Done(value) = outcome else {
        panic!("{outcome:?}")
    };
    assert_eq!(value["status"], "succeeded");
    assert!(
        value["note"]
            .as_str()
            .is_some_and(|note| note.contains("could not be recorded")),
        "{value}"
    );
}

#[tokio::test]
async fn an_action_stopped_before_anything_was_attempted_is_cancelled() {
    use crate::models::RoomActionState::{Cancelled, Proposed, Running};
    let skipped = |label: &str| crate::models::RoomActionResult {
        label: label.into(),
        error: Some(actions::NOT_ATTEMPTED.into()),
        ..Default::default()
    };
    let gate = ScriptedGate::answering(Ok(()), false);
    let outcome = actions::confirm_then(&gate, proposal(), |_| async {
        Ok(vec![skipped("fix-login"), skipped("release")])
    })
    .await;
    assert!(
        matches!(outcome, actions::ToolOutcome::Declined(_)),
        "{outcome:?}"
    );
    assert_eq!(gate.states(), [Proposed, Running, Cancelled]);

    let gate = ScriptedGate::answering(Ok(()), false);
    let outcome = actions::confirm_then(&gate, proposal(), |_| async {
        Ok(vec![
            crate::models::RoomActionResult {
                label: "fix-login".into(),
                ..Default::default()
            },
            skipped("release"),
        ])
    })
    .await;
    let actions::ToolOutcome::Done(value) = outcome else {
        panic!("{outcome:?}")
    };
    assert_eq!(value["status"], "partial");
}

#[test]
fn a_long_draft_still_fits_in_the_room() {
    let card = actions::card(
        crate::models::RoomActionKind::SpawnNodes,
        "task-1",
        "Start 5 Worktree Nodes",
        (0..5).map(|_| ("Node", "é".repeat(8_000))).collect(),
    );
    let message = crate::services::mesh_room::action_message("task-1", 0, 1, &card);
    assert!(message.text.len() <= 4_096, "{}", message.text.len());
    assert!(message
        .text
        .starts_with("Needs your confirmation: Start 5 Worktree Nodes"));
    assert!(message.text.ends_with('…'));
    assert_eq!(message.action.unwrap().fields[4].value.len(), 16_000);
}

#[test]
fn the_catalog_does_not_promise_that_a_failure_changed_nothing() {
    assert!(!tools::CATALOG.contains("Failed means it did not happen"));
    assert!(tools::CATALOG.contains("ask before trying again"));
}

async fn cross_mesh_plan(call: &serde_json::Value) -> actions::Planned {
    let tool: tools::Tool = serde_json::from_value(call.clone()).unwrap();
    match effects::plan_for(tool, "task-1", &tools::SpawnLedger::default(), 5, true)
        .await
        .unwrap()
    {
        effects::Plan::Act(action) => *action,
        effects::Plan::Read(_) => panic!("{call} changes a Mesh"),
    }
}

fn detail<'a>(card: &'a crate::models::RoomAction, label: &str) -> &'a str {
    card.fields
        .iter()
        .find(|field| field.label == label)
        .map(|field| field.value.as_str())
        .unwrap_or_else(|| panic!("the card has no {label} row: {:?}", card.fields))
}

#[tokio::test]
async fn a_cross_mesh_card_names_every_target_as_mesh_and_node() {
    let _db = crate::db::test_support::isolated();
    let api = crate::db::create_mesh("api", "C:/cross-api").unwrap().id;
    let web = crate::db::create_mesh("web", "C:/cross-web").unwrap().id;
    let first = node(api, "fix-login");
    let second = node(web, "fix-login");

    let message = cross_mesh_plan(
        &serde_json::json!({"tool":"message_nodes","node_ids":[first, second],"text":"Rebase"}),
    )
    .await;
    assert_eq!(
        detail(&message.card, "Recipients"),
        "api / fix-login, web / fix-login"
    );
    let actions::Mutation::MessageNodes { recipients, .. } = &message.mutation else {
        panic!("the plan is a message")
    };
    assert_eq!(
        recipients
            .iter()
            .map(|r| (r.mesh_id, r.name.as_str()))
            .collect::<Vec<_>>(),
        [(api, "api / fix-login"), (web, "web / fix-login")]
    );

    let stop =
        cross_mesh_plan(&serde_json::json!({"tool":"terminate_nodes","node_ids":[first, second]}))
            .await;
    assert_eq!(
        detail(&stop.card, "Nodes"),
        format!("{first}: api / fix-login (C:/node)\n{second}: web / fix-login (C:/node)")
    );

    let inside_one_mesh =
        planned(&serde_json::json!({"tool":"message_nodes","node_ids":[first],"text":"Rebase"}))
            .await;
    let effects::Plan::Act(inside) = inside_one_mesh else {
        panic!("a message changes the Mesh")
    };
    assert_eq!(detail(&inside.card, "Recipients"), "fix-login");
}

#[tokio::test]
async fn a_target_that_vanished_after_confirmation_is_skipped_and_the_rest_are_partly_done() {
    use crate::models::RoomActionState::{Partial, Proposed, Running};
    let _db = crate::db::test_support::isolated();
    let api = crate::db::create_mesh("api", "C:/stale-api").unwrap().id;
    let kept = node(api, "kept");
    let gone = node(api, "gone");
    crate::db::write_conn()
        .execute("DELETE FROM agent_nodes WHERE id = ?1", [gone])
        .unwrap();

    assert_eq!(effects::stale_target(kept, "api / kept").await, None);
    let skipped = effects::stale_target(gone, "api / gone")
        .await
        .expect("a deleted node is skipped");
    assert_eq!(skipped.label, "api / gone");
    assert_eq!(skipped.error.as_deref(), Some(effects::STALE_TARGET));

    let gate = ScriptedGate::answering(Ok(()), false);
    let outcome = actions::confirm_then(&gate, proposal(), |_| async move {
        Ok(vec![result("api / kept", None), skipped])
    })
    .await;
    let actions::ToolOutcome::Done(value) = outcome else {
        panic!("the valid target still went ahead")
    };
    assert_eq!(value["status"], "partial");
    assert_eq!(value["results"][1]["error"], effects::STALE_TARGET);
    assert_eq!(gate.states(), [Proposed, Running, Partial]);
    let card = gate.cards.lock().unwrap().last().cloned().unwrap();
    assert!(actions::card_text(&card).starts_with("Partly done: "));
}

#[test]
fn relay_brief_tells_companion_it_spans_every_mesh_and_what_it_was_given() {
    let brief = opening::relay_brief();
    for expected in [
        "every Mesh",
        "Fleet Rollup",
        "mesh / [name]",
        "never walk every Mesh",
    ] {
        assert!(
            brief.contains(expected),
            "the brief mentions {expected}: {brief}"
        );
    }
}

#[test]
fn a_fleet_keeps_every_node_and_the_end_of_each_long_message() {
    use serde_json::json;
    let mut nodes: Vec<_> = (0..200)
        .map(|id| {
            let message = if id % 2 == 0 {
                "Done.".to_owned()
            } else {
                format!("start {id} {} May I merge {id}?", "x".repeat(4_000))
            };
            json!({"digest": {"id": id, "enrichment": {"last_assistant_message": message}}})
        })
        .collect();
    nodes.push(json!({"digest": {"id": 200, "enrichment": {"status": "unavailable"}}}));

    tools::fit_messages(&mut nodes, 64_000);

    assert_eq!(nodes.len(), 201);
    assert!(json!(nodes).to_string().len() < 90_000);
    for (id, node) in nodes.iter().enumerate().take(200) {
        let message = node["digest"]["enrichment"]["last_assistant_message"]
            .as_str()
            .unwrap();
        if id % 2 == 0 {
            assert_eq!(message, "Done.");
            assert!(node.get("last_message_shortened").is_none());
        } else {
            assert!(
                message.ends_with(&format!("May I merge {id}?")),
                "{message}"
            );
            assert_eq!(node["last_message_shortened"], true);
        }
    }
    assert!(nodes[200].get("last_message_shortened").is_none());
}
