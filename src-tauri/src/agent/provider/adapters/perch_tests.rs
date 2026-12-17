use super::*;
use crate::agent::capabilities::ResolvedAgentConfig;
use crate::agent::launch::{HarnessLaunchInput, SessionIdModeRef};
use crate::agent::provider::WindowsShell;

fn config(
    permission_mode: Option<&str>,
    model: Option<&str>,
    effort: Option<&str>,
) -> ResolvedAgentConfig {
    ResolvedAgentConfig {
        model: model.map(str::to_string),
        effort: effort.map(str::to_string),
        extra_args: None,
        permission_mode: permission_mode.map(str::to_string),
        agent: None,
        display_mode: None,
    }
}

#[test]
fn id_and_ui_metadata() {
    assert_eq!(PERCH.id(), "perch");
    let ui = PERCH.ui();
    assert_eq!(ui.label, "Perch");
    assert_eq!(ui.color, "#c2410c");
    assert_eq!(ui.icon, "P");
}

#[test]
fn spawn_recipe_direct_on_macos_and_linux() {
    for platform in [Platform::Linux, Platform::Macos] {
        let recipe = PERCH.spawn_recipe(platform, EnvType::Windows);
        assert_eq!(recipe.binary, "perch");
        assert!(recipe.base_args.is_empty());
        assert!(
            matches!(recipe.windows_shell, WindowsShell::Direct),
            "{platform:?} must spawn perch directly"
        );
    }
}

#[test]
fn spawn_recipe_cmd_on_windows_native() {
    let recipe = PERCH.spawn_recipe(Platform::Windows, EnvType::Windows);
    assert_eq!(recipe.binary, "perch");
    assert!(recipe.base_args.is_empty());
    assert!(
        matches!(recipe.windows_shell, WindowsShell::Cmd),
        "Windows must use cmd.exe for the npm .cmd shim — got {:?}",
        recipe.windows_shell
    );
}

#[test]
fn session_args_use_thread_for_assign_and_resume() {
    assert_eq!(
        PERCH.session_assign_args("fresh-1"),
        vec!["--thread", "fresh-1"]
    );
    assert_eq!(PERCH.resume_args("fresh-1"), vec!["--thread", "fresh-1"]);
    assert!(!PERCH.self_assigns_session_id());
}

#[test]
fn fresh_spawn_is_unattended_and_assigns_a_thread() {
    // perchai-cli 2.4.116 accepts `--thread` on the interactive parser and
    // rejects a positional prompt. Unattended is `--permission take_the_wheel`.
    let config = config(None, None, None);
    let prepared = PERCH.prepare_launch(HarnessLaunchInput {
        routing: None,
        node_id: None,
        platform: Platform::Windows,
        runtime: EnvType::Windows,
        session: SessionIdModeRef::Assign("fresh-uuid-99"),
        config: &config,
        prefill: Some("start work"),
        sandbox: false,
    });
    assert_eq!(
        prepared.recipe.base_args,
        vec![
            "--permission",
            "take_the_wheel",
            "--thread",
            "fresh-uuid-99"
        ]
    );
    assert!(
        !prepared
            .recipe
            .base_args
            .iter()
            .any(|arg| arg == "start work"),
        "interactive perch does not take a positional prompt"
    );
}

#[test]
fn resume_keeps_the_same_thread_flag() {
    let config = config(None, None, None);
    let prepared = PERCH.prepare_launch(HarnessLaunchInput {
        routing: None,
        node_id: None,
        platform: Platform::Linux,
        runtime: EnvType::Windows,
        session: SessionIdModeRef::Resume {
            id: "existing-uuid-100",
            cause: crate::agent::spawn::ResumeCause::Explicit,
        },
        config: &config,
        prefill: None,
        sandbox: false,
    });
    assert_eq!(
        prepared.recipe.base_args,
        vec![
            "--permission",
            "take_the_wheel",
            "--thread",
            "existing-uuid-100"
        ]
    );
}

#[test]
fn prompt_mode_omits_the_permission_flag() {
    let config = config(Some("prompt"), Some("standard 1m"), Some("high"));
    let prepared = PERCH.prepare_launch(HarnessLaunchInput {
        routing: None,
        node_id: None,
        platform: Platform::Windows,
        runtime: EnvType::Windows,
        session: SessionIdModeRef::Assign("thread-7"),
        config: &config,
        prefill: None,
        sandbox: false,
    });
    assert_eq!(prepared.recipe.base_args, vec!["--thread", "thread-7"]);
    assert!(!prepared
        .recipe
        .base_args
        .iter()
        .any(|arg| arg == "--model" || arg == "--effort"));
}

#[test]
fn model_override_rejects_flags_and_newlines() {
    assert!(PERCH.validate_model_override("standard 1m").is_ok());
    assert!(PERCH.validate_model_override("pro").is_ok());
    assert!(PERCH.validate_model_override("").is_err());
    assert!(PERCH.validate_model_override("--model").is_err());
    assert!(PERCH.validate_model_override("pro\n1m").is_err());
}

#[test]
fn capabilities_descriptor_shape() {
    let caps = crate::agent::capabilities::capabilities_for(&PERCH);
    assert_eq!(caps.harness_id, "perch");
    assert!(caps.supports_resume);
    assert!(caps.auto_resume_on_startup);
    assert!(!caps.supports_prefill);
    assert!(caps.supports_extra_args);
    assert!(caps.supports_model_override);
    assert!(caps.supports_effort_override);
    assert!(caps.requires_attention_hook);
    assert!(caps.produces_readable_transcript);
    assert!(!caps.supports_passive_turn_watcher);
    assert!(caps.background_inference.is_none());
    assert!(!caps.is_plain_terminal);
    assert_eq!(
        caps.effort_control,
        EffortControlKind::Closed {
            allowed: PERCH_EFFORT_ALLOWED
                .iter()
                .map(|level| level.to_string())
                .collect(),
        }
    );
    assert_eq!(caps.permission_modes.len(), 2);
    assert_eq!(caps.permission_modes[0].id, PERMISSION_MODE_UNATTENDED);
}

#[test]
fn perch_settings_map_tiers_and_manual_models() {
    let dir = tempfile::tempdir().unwrap();
    super::write_settings(dir.path(), Some("standard 1m"), Some("low")).unwrap();
    let settings: serde_json::Value = serde_json::from_str(
        &std::fs::read_to_string(dir.path().join("cli-settings.json")).unwrap(),
    )
    .unwrap();
    assert_eq!(settings["roostChoice"], "standard_max");
    assert_eq!(settings["effort"]["level"], "low");

    super::write_settings(dir.path(), Some("openrouter-test-model"), None).unwrap();
    let settings: serde_json::Value = serde_json::from_str(
        &std::fs::read_to_string(dir.path().join("cli-settings.json")).unwrap(),
    )
    .unwrap();
    assert_eq!(settings["manualModelOptionId"], "openrouter-test-model");
}

#[test]
fn perch_prepared_settings_copy_user_defaults_and_reset_stale_state() {
    let temp = tempfile::tempdir().unwrap();
    let user = temp.path().join("user");
    let generated = temp.path().join("generated");
    std::fs::create_dir_all(&user).unwrap();
    std::fs::create_dir_all(&generated).unwrap();
    std::fs::write(
        user.join("cli-settings.json"),
        r#"{"version":1,"personaId":"custom","manualModelOptionId":"stale-user-pin","effort":{"level":"high","orchestration":false}}"#,
    )
    .unwrap();
    std::fs::write(
        generated.join("cli-settings.json"),
        r#"{"version":1,"effort":{"level":"max","orchestration":false}}"#,
    )
    .unwrap();

    super::prepare_settings_dir(&generated, Some(&user), Some("standard 1m"), Some("low")).unwrap();
    let settings: serde_json::Value = serde_json::from_str(
        &std::fs::read_to_string(generated.join("cli-settings.json")).unwrap(),
    )
    .unwrap();
    assert_eq!(settings["personaId"], "custom");
    assert_eq!(settings["roostChoice"], "standard_max");
    assert_eq!(settings["effort"]["level"], "low");
    assert!(settings.get("manualModelOptionId").is_none());

    super::prepare_settings_dir(&generated, Some(&user), None, None).unwrap();
    assert!(!generated.join("cli-settings.json").exists());
}

#[test]
fn perch_settings_env_path_is_translated_for_wsl() {
    let resolved = crate::env::ResolvedPath {
        host_path: "wsl".into(),
        spawn_path: "/home/u/repo".into(),
        raw_path: "/home/u/repo".into(),
        env_type: crate::models::EnvType::Wsl,
    };
    assert_eq!(
        super::settings_env_value(
            &resolved,
            std::path::Path::new(r"C:\Users\u\AppData\Roaming\perch-settings\1")
        ),
        "/mnt/c/Users/u/AppData/Roaming/perch-settings/1"
    );
}

#[test]
fn perch_initial_prompt_waits_for_bracketed_paste_mode() {
    use crate::agent::provider::AgentProvider;
    assert!(!PERCH.ready_for_initial_prompt("perch splash"));
    assert!(PERCH.ready_for_initial_prompt("ui\x1b[?2004h"));
}

#[test]
fn perch_multiline_paste_uses_cr_newlines() {
    let prepared = crate::agent::prompt_delivery::paste_text_for(&PERCH, "one\ntwo\r\nthree");
    assert_eq!(prepared, "one\rtwo\rthree");
}

#[test]
fn perch_prepared_settings_normalize_missing_effort_and_blank_overrides() {
    for effort_json in [None, Some("null")] {
        let temp = tempfile::tempdir().unwrap();
        let user = temp.path().join("user");
        let generated = temp.path().join("generated");
        std::fs::create_dir_all(&user).unwrap();
        let mut user_settings = serde_json::json!({"version": 1, "personaId": "custom"});
        if effort_json.is_some() {
            user_settings["effort"] = serde_json::Value::Null;
        }
        std::fs::write(
            user.join("cli-settings.json"),
            serde_json::to_string(&user_settings).unwrap(),
        )
        .unwrap();
        super::prepare_settings_dir(&generated, Some(&user), None, Some("high")).unwrap();
        let settings: serde_json::Value = serde_json::from_str(
            &std::fs::read_to_string(generated.join("cli-settings.json")).unwrap(),
        )
        .unwrap();
        assert_eq!(settings["personaId"], "custom");
        assert_eq!(settings["effort"]["level"], "high");
    }

    let temp = tempfile::tempdir().unwrap();
    let generated = temp.path().join("generated");
    super::prepare_settings_dir(&generated, None, Some("  "), Some("	")).unwrap();
    assert!(!generated.join("cli-settings.json").exists());
}

#[test]
fn attention_reports_cover_work_input_requests_and_completion() {
    use crate::agent::capabilities::{AttentionCapability, AttentionLaunchMode};
    use crate::agent::provider::AgentProvider;
    use crate::agent::session_lifecycle::LifecycleKind;

    assert!(crate::agent::capabilities::capabilities_for(&PERCH).requires_attention_hook);
    assert_eq!(
        PERCH.descriptor().attention_capability,
        AttentionCapability::Hook {
            events: vec![
                LifecycleKind::TurnCompleted,
                LifecycleKind::WorkResumed,
                LifecycleKind::QuestionRequested,
                LifecycleKind::PermissionRequested,
            ],
            launch_mode: AttentionLaunchMode::SkipPermissions,
            trust: None,
            min_version: Some("2.4.147".into()),
        }
    );
    assert!(
        PERCH.confirms_prompt_submission(),
        "Perch reports working when a submitted prompt starts a turn"
    );
}

fn resolved(env_type: crate::models::EnvType, path: &str) -> crate::env::ResolvedPath {
    crate::env::ResolvedPath {
        host_path: path.into(),
        spawn_path: path.into(),
        raw_path: path.into(),
        env_type,
    }
}

#[test]
fn a_launch_carries_the_state_report_variables() {
    let node = std::path::Path::new(r"C:\Users\u\AppData\Roaming\perch-settings\41");
    let environment = super::state_report_environment(
        &resolved(crate::models::EnvType::Windows, r"F:\src\repo"),
        41,
        node,
        r"C:\Program Files\Buildmesh\buildmesh.exe".into(),
    );
    assert_eq!(
        environment,
        vec![
            ("HERDR_ENV".to_string(), "1".to_string()),
            ("HERDR_PANE_ID".to_string(), "41".to_string()),
            (
                "HERDR_BIN_PATH".to_string(),
                r"C:\Program Files\Buildmesh\buildmesh.exe".to_string()
            ),
            (
                "BUILDMESH_PERCH_TURN_MARKER".to_string(),
                node.join(super::state_report::MARKER_FILE)
                    .to_string_lossy()
                    .into_owned()
            ),
        ]
    );
}

#[test]
fn a_wsl_launch_points_perch_at_the_translated_script_and_marker() {
    let wsl = resolved(crate::models::EnvType::Wsl, "/home/u/repo");
    let root = std::path::Path::new(r"C:\Users\u\AppData\Roaming\perch-settings");
    let reporter = super::reporter_path(&wsl, root).unwrap();
    assert_eq!(
        reporter,
        "/mnt/c/Users/u/AppData/Roaming/perch-settings/perch-state-report.sh"
    );
    let environment = super::state_report_environment(&wsl, 7, &root.join("7"), reporter);
    assert_eq!(
        environment.last().unwrap(),
        &(
            "BUILDMESH_PERCH_TURN_MARKER".to_string(),
            "/mnt/c/Users/u/AppData/Roaming/perch-settings/7/turn-started".to_string()
        )
    );

    let native =
        super::reporter_path(&resolved(crate::models::EnvType::Windows, r"F:\repo"), root).unwrap();
    assert_eq!(
        std::path::Path::new(&native),
        std::env::current_exe().unwrap(),
        "a native launch reports through Buildmesh's own executable"
    );
}

#[test]
fn preparing_a_launch_forgets_the_previous_turn_and_writes_the_wsl_script() {
    let temp = tempfile::tempdir().unwrap();
    let root = temp.path().join("perch-settings");
    let node = root.join("41");
    std::fs::create_dir_all(&node).unwrap();
    let marker = node.join("turn-started");
    std::fs::write(&marker, "").unwrap();

    super::prepare_state_report(&root, &node, crate::models::EnvType::Windows).unwrap();
    assert!(
        !marker.exists(),
        "a relaunch boots idle again, which must not read as a finished turn"
    );
    assert!(!root.join("perch-state-report.sh").exists());

    let fresh = root.join("42");
    super::prepare_state_report(&root, &fresh, crate::models::EnvType::Wsl).unwrap();
    assert!(fresh.is_dir());
    assert_eq!(
        std::fs::read_to_string(root.join("perch-state-report.sh")).unwrap(),
        super::state_report::WSL_SCRIPT
    );
}
