use super::*;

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
    assert!(scope_call(
        Tool::DriveNodePrompt {
            node_id: id,
            prompt: "Hello".into()
        },
        mesh.id
    )
    .is_err());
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
    let brief = runner::room_brief(42);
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
        json!({"role":"system","content":runner::room_brief(65)}),
        json!({"role":"user","content":"z".repeat(2_000)}),
    ];
    for step in 0..24 {
        let rows: Vec<_> = (0..300).map(|row| json!({"\"q\"": row})).collect();
        runner::record_step(
            &mut history,
            format!(r#"{{"tool":"list_nodes","status":"working","page":{step}}}"#),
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
            seen.last().unwrap()["content"]
                .to_string()
                .contains(&format!("step-{step}")),
            "step {step}: the latest result stays visible"
        );
    }
}
