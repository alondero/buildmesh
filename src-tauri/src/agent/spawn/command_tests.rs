use super::command::{cascade_inputs_for, resolve_spawn_config};
use super::{ExplicitSpawnOverrides, SpawnIntent, SpawnRequest, TerminalSize};
use base64::Engine;

/// A native Codex launch whose frozen plan selected an additional Harness
/// Login runs with that login's home as `CODEX_HOME`.
#[test]
fn a_native_codex_launch_with_a_login_sets_codex_home() {
    use super::command::{build_spawn_command_prepared, SpawnCommandInput};
    use super::reader::SessionIdMode;
    let directory = tempfile::tempdir().unwrap();
    let path = directory.path().to_string_lossy().into_owned();
    let home = directory.path().join("login-home");
    let home = home.to_string_lossy().into_owned();
    let resolved = crate::env::ResolvedPath {
        host_path: path.clone(),
        spawn_path: path.clone(),
        raw_path: path,
        env_type: EnvType::Windows,
    };
    let routing = crate::agent::launch_routing::PreparedLaunchRouting::Native {
        executable: None,
        harness_home: Some(home.clone()),
    };
    let command = build_spawn_command_prepared(SpawnCommandInput {
        resolved: &resolved,
        provider: Provider::Codex,
        routing: &routing,
        session_id_mode: &SessionIdMode::None,
        session_id: 7,
        config: &ResolvedAgentConfig::default(),
        prefill: None,
        sandbox: false,
        resume_cause: super::ResumeCause::Explicit,
    })
    .unwrap();
    assert_eq!(
        command
            .get_env("CODEX_HOME")
            .map(|value| value.to_string_lossy().into_owned()),
        Some(home)
    );
}

/// Only a native Codex launch takes a login home; other harnesses, WSL and
/// Provider Routes keep the environment they inherit.
#[test]
fn only_native_codex_launches_take_a_login_home() {
    let _env = crate::env::ENV_LOCK
        .lock()
        .unwrap_or_else(|e| e.into_inner());
    use super::command::{build_spawn_command_prepared, SpawnCommandInput};
    use super::reader::SessionIdMode;
    let native = crate::agent::launch_routing::PreparedLaunchRouting::Native {
        executable: None,
        harness_home: Some("home".into()),
    };
    let environment = crate::agent::launch_routing::PreparedLaunchRouting::environment(&[]);
    for (runtime, provider, routing, expected) in [
        (EnvType::Windows, Provider::Codex, &native, Some("home")),
        (EnvType::Wsl, Provider::Codex, &native, None),
        (EnvType::Windows, Provider::Anthropic, &native, None),
        (EnvType::Windows, Provider::Codex, &environment, None),
    ] {
        let resolved = crate::env::ResolvedPath {
            host_path: ".".into(),
            spawn_path: ".".into(),
            raw_path: ".".into(),
            env_type: runtime,
        };
        let command = build_spawn_command_prepared(SpawnCommandInput {
            resolved: &resolved,
            provider,
            routing,
            session_id_mode: &SessionIdMode::None,
            session_id: 7,
            config: &ResolvedAgentConfig::default(),
            prefill: None,
            sandbox: false,
            resume_cause: super::ResumeCause::Explicit,
        })
        .unwrap();
        // No override means inherited CODEX_HOME, which may exist in the test host.
        if let Some(expected) = expected {
            assert_eq!(command.get_env("CODEX_HOME").unwrap(), expected);
        } else {
            let inherited = std::env::var_os("CODEX_HOME");
            assert_eq!(command.get_env("CODEX_HOME"), inherited.as_deref());
        }
    }
}
use crate::agent::capabilities::{
    resolve_agent_config, FieldInputs, HarnessCapabilities, ResolvedAgentConfig,
    PERMISSION_MODE_UNATTENDED,
};
use crate::agent::launch::{HarnessLaunchInput, SessionIdModeRef};
use crate::agent::provider::Platform;
use crate::models::{EnvType, Provider};
use crate::preferences::HarnessConfigValue;

/// Exact argv and environment policy before OS wrapping, across every adapter
/// and launch mode. The fixture was captured before the descriptor migration.
/// The old backend-reset flag is expanded into its effective removal keys.
#[test]
fn harness_launch_contract_preserves_all_adapter_recipes() {
    let _env = crate::env::ENV_LOCK
        .lock()
        .unwrap_or_else(|e| e.into_inner());
    let mut rows = Vec::new();
    for provider in Provider::all() {
        let adapter = provider.adapter();
        for platform in [Platform::Linux, Platform::Windows, Platform::Macos] {
            for mode in ["fresh", "assign", "resume", "regenerate"] {
                let contract_id = match adapter.id() {
                    "devin" => "phantom-jellyfish",
                    _ => "ses_contract",
                };
                let session = match mode {
                    "assign" => SessionIdModeRef::Assign(contract_id),
                    "resume" | "regenerate" => SessionIdModeRef::Resume {
                        id: contract_id,
                        cause: if mode == "regenerate" {
                            super::ResumeCause::Regenerate
                        } else {
                            super::ResumeCause::Explicit
                        },
                    },
                    _ => SessionIdModeRef::None,
                };
                let config = ResolvedAgentConfig {
                    model: Some("provider/model".into()),
                    effort: Some("high".into()),
                    extra_args: Some("--contract 'two words'".into()),
                    ..Default::default()
                };
                let prepared = adapter.prepare_launch(HarnessLaunchInput {
                    routing: None,
                    node_id: None,
                    platform,
                    runtime: EnvType::Windows,
                    session,
                    config: &config,
                    prefill: Some("contract\r\nprompt"),
                    sandbox: false,
                });
                rows.push(serde_json::json!({
                    "harness": adapter.id(),
                    "platform": crate::agent::capabilities::platform_name(platform),
                    "mode": mode,
                    "binary": prepared.recipe.binary,
                    "args": prepared.recipe.base_args,
                    "trailing": prepared.recipe.trailing_args,
                    "remove": prepared.environment.env_remove,
                    "set": prepared.environment.env_set,
                }));
            }
        }
    }
    let actual = rows
        .iter()
        .map(|row| serde_json::to_string(row).unwrap())
        .collect::<Vec<_>>()
        .join("\n")
        + "\n";
    let fixture = std::path::Path::new(env!("CARGO_MANIFEST_DIR"))
        .join("src/agent/spawn/fixtures/harness-launch-contract.jsonl");
    assert_eq!(actual, std::fs::read_to_string(fixture).unwrap());
}

/// The command builder must invoke a selected adapter's override rather than
/// reconstructing its launch from the shared recipe helpers.
#[test]
fn production_command_dispatches_the_selected_adapter_override() {
    let _env = crate::env::ENV_LOCK
        .lock()
        .unwrap_or_else(|e| e.into_inner());
    use super::command::{build_spawn_command_with_adapter, SpawnCommandInput};
    use super::reader::SessionIdMode;
    use crate::agent::capabilities::{AttentionCapability, AttentionLaunchMode, HarnessDescriptor};
    use crate::agent::launch::{HarnessEnvironmentPolicy, PreparedHarnessLaunch};
    use crate::agent::provider::{AgentProvider, SpawnRecipe, UiMeta, WindowsShell};

    struct DistinctLaunch;
    impl AgentProvider for DistinctLaunch {
        fn id(&self) -> &'static str {
            "distinct-launch"
        }
        fn ui(&self) -> UiMeta {
            panic!("command construction needs no UI metadata")
        }
        fn descriptor(&self) -> &'static HarnessDescriptor {
            static DESCRIPTOR: std::sync::LazyLock<HarnessDescriptor> =
                std::sync::LazyLock::new(|| HarnessDescriptor {
                    supports_resume: true,
                    attention_capability: AttentionCapability::Hook {
                        events: vec![crate::agent::session_lifecycle::LifecycleKind::TurnCompleted],
                        launch_mode: AttentionLaunchMode::SkipPermissions,
                        trust: None,
                        min_version: None,
                    },
                    ..Default::default()
                });
            &DESCRIPTOR
        }
        fn spawn_recipe(&self, _: Platform, _: EnvType) -> SpawnRecipe {
            panic!("production bypassed the launch override")
        }
        fn prepare_launch(&self, input: HarnessLaunchInput<'_>) -> PreparedHarnessLaunch {
            assert!(input.routing.is_some());
            assert_eq!(input.node_id, Some(2524));
            PreparedHarnessLaunch {
                recipe: SpawnRecipe {
                    binary: "distinct-harness",
                    base_args: vec!["--distinct-launch".into()],
                    trailing_args: vec![],
                    windows_shell: WindowsShell::Direct,
                },
                capabilities: crate::agent::capabilities::capabilities_for(self),
                environment: HarnessEnvironmentPolicy {
                    env_set: vec![("BUILDMESH_DISPATCH_TEST".into(), "selected".into())],
                    ..Default::default()
                },
            }
        }
    }
    let adapter: &dyn AgentProvider = &DistinctLaunch;
    let advertised = crate::agent::capabilities::capabilities_for(adapter);
    assert_eq!(advertised.harness_id, "distinct-launch");
    assert!(advertised.supports_resume);
    assert!(advertised.requires_attention_hook);
    for runtime in [EnvType::Windows, EnvType::Wsl, EnvType::WindowsInterop] {
        let resolved = crate::env::ResolvedPath {
            host_path: ".".into(),
            spawn_path: ".".into(),
            raw_path: ".".into(),
            env_type: runtime,
        };
        let command = build_spawn_command_with_adapter(
            adapter,
            SpawnCommandInput {
                resolved: &resolved,
                provider: Provider::Anthropic,
                routing: &crate::agent::launch_routing::PreparedLaunchRouting::environment(&[]),
                session_id_mode: &SessionIdMode::None,
                session_id: 2524,
                config: &ResolvedAgentConfig::default(),
                prefill: None,
                sandbox: false,
                resume_cause: super::ResumeCause::Explicit,
            },
        )
        .unwrap();
        assert_eq!(
            command.get_env("BUILDMESH_DISPATCH_TEST").unwrap(),
            "selected"
        );
        assert!(rendered_spawn_command(&command).contains("distinct-harness"));
    }
}

#[test]
fn production_commands_preserve_identity_and_environment_across_runtimes() {
    let _env = crate::env::ENV_LOCK
        .lock()
        .unwrap_or_else(|e| e.into_inner());
    use super::command::{build_spawn_command_prepared, SpawnCommandInput};
    use super::reader::SessionIdMode;
    let directory = tempfile::tempdir().unwrap();
    let path = directory.path().to_string_lossy().into_owned();
    for provider in Provider::all() {
        let adapter = provider.adapter();
        let mut modes = vec![(SessionIdMode::None, super::ResumeCause::Explicit)];
        if adapter.descriptor().supports_resume {
            if !adapter.self_assigns_session_id() {
                modes.push((
                    SessionIdMode::Assign("ses_contract".into()),
                    super::ResumeCause::Explicit,
                ));
            }
            modes.push((
                SessionIdMode::Resume("ses_contract".into()),
                super::ResumeCause::Explicit,
            ));
            modes.push((
                SessionIdMode::Resume("ses_contract".into()),
                super::ResumeCause::Regenerate,
            ));
        }
        for runtime in [EnvType::Windows, EnvType::Wsl, EnvType::WindowsInterop] {
            let resolved = crate::env::ResolvedPath {
                host_path: path.clone(),
                spawn_path: path.clone(),
                raw_path: path.clone(),
                env_type: runtime,
            };
            for (mode, cause) in &modes {
                let routing =
                    crate::agent::launch_routing::PreparedLaunchRouting::environment(&[(
                        "BUILDMESH_ROUTE_CONTRACT".into(),
                        "selected-route".into(),
                    )]);
                let command = build_spawn_command_prepared(SpawnCommandInput {
                    resolved: &resolved,
                    provider: *provider,
                    routing: &routing,
                    session_id_mode: mode,
                    session_id: 2524,
                    config: &ResolvedAgentConfig::default(),
                    prefill: None,
                    sandbox: false,
                    resume_cause: *cause,
                })
                .unwrap();
                let rendered = rendered_spawn_command(&command);
                assert_eq!(
                    rendered.contains("ses_contract"),
                    !matches!(mode, SessionIdMode::None),
                    "{} {runtime:?} {cause:?}: {rendered}",
                    adapter.id()
                );
                assert_eq!(
                    command.get_env("BUILDMESH_ROUTE_CONTRACT").unwrap(),
                    "selected-route"
                );
                if runtime == EnvType::Wsl && cfg!(windows) {
                    assert!(command
                        .get_env("WSLENV")
                        .unwrap()
                        .to_string_lossy()
                        .contains("BUILDMESH_ROUTE_CONTRACT"));
                }
                if provider == &Provider::Codex {
                    for key in [
                        "OPENAI_API_KEY",
                        "OPENAI_BASE_URL",
                        "BUILDMESH_CODEX_PROVIDER_KEY",
                    ] {
                        assert!(command.get_env(key).is_none(), "native Codex leaked {key}");
                    }
                }
                if provider == &Provider::CommandCode {
                    assert_eq!(command.get_env("TERM_PROGRAM").unwrap(), "vscode");
                }
            }
        }
    }
}

#[test]
fn every_spawn_exports_the_session_harness_for_hook_gating() {
    let _env = crate::env::ENV_LOCK
        .lock()
        .unwrap_or_else(|e| e.into_inner());
    use super::command::{build_spawn_command_prepared, SpawnCommandInput};
    use super::reader::SessionIdMode;
    let directory = tempfile::tempdir().unwrap();
    let path = directory.path().to_string_lossy().into_owned();
    for provider in Provider::all() {
        for runtime in [EnvType::Windows, EnvType::Wsl] {
            let resolved = crate::env::ResolvedPath {
                host_path: path.clone(),
                spawn_path: path.clone(),
                raw_path: path.clone(),
                env_type: runtime,
            };
            let command = build_spawn_command_prepared(SpawnCommandInput {
                resolved: &resolved,
                provider: *provider,
                routing: &crate::agent::launch_routing::PreparedLaunchRouting::environment(&[]),
                session_id_mode: &SessionIdMode::None,
                session_id: 7,
                config: &ResolvedAgentConfig::default(),
                prefill: None,
                sandbox: false,
                resume_cause: super::ResumeCause::Explicit,
            })
            .unwrap();
            assert_eq!(
                command.get_env("BUILDMESH_HARNESS").unwrap(),
                std::ffi::OsStr::new(provider.adapter().id()),
                "{} on {runtime:?}",
                provider.adapter().id()
            );
            if runtime == EnvType::Wsl && cfg!(windows) {
                let wslenv = command
                    .get_env("WSLENV")
                    .unwrap()
                    .to_string_lossy()
                    .into_owned();
                assert!(
                    wslenv
                        .split(':')
                        .any(|entry| entry.split('/').next() == Some("BUILDMESH_HARNESS")),
                    "WSLENV must forward BUILDMESH_HARNESS for {}: {wslenv}",
                    provider.adapter().id()
                );
            }
        }
    }
}

#[test]
fn opencode2_commands_select_independent_node_config_files() {
    use super::command::{build_spawn_command_prepared, SpawnCommandInput};
    use super::reader::SessionIdMode;
    let directory = tempfile::tempdir().unwrap();
    let path = directory.path().to_string_lossy().into_owned();
    let resolved = crate::env::ResolvedPath {
        host_path: path.clone(),
        spawn_path: path.clone(),
        raw_path: path,
        env_type: EnvType::Windows,
    };
    let config = ResolvedAgentConfig {
        model: Some("openrouter/particle-ai/particle-1".into()),
        ..Default::default()
    };
    let mut configs = Vec::new();
    for node_id in [1, 2] {
        let command = build_spawn_command_prepared(SpawnCommandInput {
            resolved: &resolved,
            provider: Provider::OpenCode2,
            routing: &crate::agent::launch_routing::PreparedLaunchRouting::environment(&[]),
            session_id_mode: &SessionIdMode::Assign(format!("ses_node{node_id}")),
            session_id: node_id,
            config: &config,
            prefill: Some("hello"),
            sandbox: false,
            resume_cause: super::ResumeCause::Explicit,
        })
        .unwrap();
        let selected = command
            .get_env("OPENCODE_CONFIG")
            .unwrap()
            .to_string_lossy()
            .into_owned();
        assert!(selected.ends_with(&format!(
            "{node_id}{}opencode.json",
            std::path::MAIN_SEPARATOR
        )));
        configs.push(selected);
        let args: Vec<_> = command
            .get_argv()
            .iter()
            .map(|a| a.to_string_lossy())
            .collect();
        assert!(args.iter().any(|a| a.contains("--standalone")));
        assert!(!args
            .iter()
            .any(|a| a.as_ref() == "--model" || a.as_ref() == "--fork"));
    }
    assert_ne!(configs[0], configs[1]);
}

#[test]
fn claude_prompted_spawn_submits_instead_of_staging_for_enter() {
    use super::command::{build_spawn_command_prepared, SpawnCommandInput};
    use super::reader::SessionIdMode;

    let resolved = crate::env::ResolvedPath {
        host_path: ".".into(),
        spawn_path: ".".into(),
        raw_path: ".".into(),
        env_type: EnvType::Windows,
    };
    let config = ResolvedAgentConfig::default();
    for session in [
        SessionIdMode::Assign("123e4567-e89b-12d3-a456-426614174000".into()),
        SessionIdMode::Resume("123e4567-e89b-12d3-a456-426614174000".into()),
    ] {
        for prompt in [
            "Review PR #123 https://github.com/example/project/pull/123",
            "Please work on GitHub issue #123",
            "Handover: finish the implementation\nthen run tests",
            "- review this diff\n+ added line",
        ] {
            let cmd = build_spawn_command_prepared(SpawnCommandInput {
                resolved: &resolved,
                provider: Provider::Anthropic,
                routing: &crate::agent::launch_routing::PreparedLaunchRouting::environment(&[]),
                session_id_mode: &session,
                session_id: 1,
                config: &config,
                prefill: Some(prompt),
                sandbox: false,
                resume_cause: super::ResumeCause::Explicit,
            })
            .unwrap();
            let argv: Vec<_> = cmd
                .get_argv()
                .iter()
                .map(|arg| arg.to_string_lossy().into_owned())
                .collect();
            assert!(
                !argv.iter().any(|arg| arg == "--prefill"),
                "--prefill leaves the task waiting for Enter: {argv:?}"
            );
            let expected = if cfg!(windows) {
                prompt.replace('\n', " ")
            } else {
                prompt.to_string()
            };
            assert_eq!(&argv[argv.len() - 2..], &["--".to_string(), expected]);
        }
    }
}

#[test]
fn mcode_spawn_validates_final_model_for_fresh_and_resumed_sessions() {
    use super::command::{build_spawn_command_prepared, SpawnCommandInput};
    use super::reader::SessionIdMode;

    for runtime in [EnvType::Windows, EnvType::WindowsInterop, EnvType::Wsl] {
        let resolved = crate::env::ResolvedPath {
            host_path: ".".into(),
            spawn_path: ".".into(),
            raw_path: ".".into(),
            env_type: runtime,
        };
        for session in [
            SessionIdMode::None,
            SessionIdMode::Resume("mvs_test".into()),
        ] {
            let mut config = ResolvedAgentConfig {
                model: Some("custom_provider:local/MiniMax-M3#variant".into()),
                ..Default::default()
            };
            let command = build_spawn_command_prepared(SpawnCommandInput {
                resolved: &resolved,
                provider: Provider::Mcode,
                routing: &crate::agent::launch_routing::PreparedLaunchRouting::environment(&[]),
                session_id_mode: &session,
                session_id: 1,
                config: &config,
                prefill: Some("prompt"),
                sandbox: false,
                resume_cause: crate::agent::spawn::ResumeCause::Explicit,
            })
            .unwrap();
            let argv: Vec<_> = command
                .get_argv()
                .iter()
                .map(|arg| arg.to_string_lossy())
                .collect();
            if runtime == EnvType::WindowsInterop {
                let bytes = base64::engine::general_purpose::STANDARD
                    .decode(argv.last().unwrap().as_bytes())
                    .unwrap();
                let utf16: Vec<_> = bytes
                    .as_chunks::<2>()
                    .0
                    .iter()
                    .map(|pair| u16::from_le_bytes([pair[0], pair[1]]))
                    .collect();
                let script = String::from_utf16(&utf16).unwrap();
                assert!(
                    script.contains("'--model' 'custom_provider:local/MiniMax-M3#variant'"),
                    "{script}"
                );
            } else {
                assert!(
                    argv.windows(2)
                        .any(|pair| pair == ["--model", "custom_provider:local/MiniMax-M3#variant"]),
                    "{runtime:?}: {argv:?}"
                );
            }

            // Final values can come directly from Circuit overrides or old
            // snapshots without passing through configuration-save validation.
            for invalid in [
                "minimax/M3&echo x",
                "minimax/M3&echo",
                "minimax/M3|echo",
                "minimax/M3<input",
                "minimax/M3>output",
                "minimax/M3^x",
                "minimax/%PATH%",
                "minimax/!MODEL!",
                "minimax/M3\"",
                "minimax/M3 x",
                "minimax/M3\necho",
                "MiniMax-M3",
                "/M3",
                "minimax/",
                "minimax/M3#",
                "minimax/M3#variant#extra",
                "minimax/M3/extra",
                "minimax/M3#variant&echo",
                "custom_provider:/M3",
                "custom_provider:local:extra/M3",
                "custom_provider:local&echo/M3",
                "custom_provider:%PATH%/M3",
                "custom_provider:local/M3&echo",
            ] {
                config.model = Some(invalid.into());
                let error = build_spawn_command_prepared(SpawnCommandInput {
                    resolved: &resolved,
                    provider: Provider::Mcode,
                    routing: &crate::agent::launch_routing::PreparedLaunchRouting::environment(&[]),
                    session_id_mode: &session,
                    session_id: 1,
                    config: &config,
                    prefill: None,
                    sandbox: false,
                    resume_cause: crate::agent::spawn::ResumeCause::Explicit,
                })
                .expect_err("invalid model must fail before building a command");
                assert!(
                    error.contains("model reference"),
                    "{runtime:?} {invalid:?}: {error}"
                );
            }
        }
    }
}

/// The Codex launch carries this node's attention hooks as `-c` overrides, on
/// every runtime, for a fresh and a resumed session. Where the command line is
/// a re-encoded PowerShell script (Windows) it must stay inside the 32,767
/// character process limit even with a long initial prompt.
#[test]
fn codex_spawn_carries_attention_hooks_for_the_launched_node() {
    use super::command::{build_spawn_command_prepared, SpawnCommandInput};
    use super::reader::SessionIdMode;

    for runtime in [EnvType::Windows, EnvType::WindowsInterop, EnvType::Wsl] {
        let resolved = crate::env::ResolvedPath {
            host_path: ".".into(),
            spawn_path: ".".into(),
            raw_path: ".".into(),
            env_type: runtime,
        };
        for (label, session) in [
            ("fresh", SessionIdMode::None),
            (
                "resumed",
                SessionIdMode::Resume("019dcb2e-1111-7222-8333-444455556666".into()),
            ),
        ] {
            let command = build_spawn_command_prepared(SpawnCommandInput {
                resolved: &resolved,
                provider: Provider::Codex,
                routing: &crate::agent::launch_routing::PreparedLaunchRouting::environment(&[]),
                session_id_mode: &session,
                session_id: 4242,
                config: &ResolvedAgentConfig::default(),
                prefill: None,
                sandbox: false,
                resume_cause: crate::agent::spawn::ResumeCause::Explicit,
            })
            .unwrap();
            let argv: Vec<String> = command
                .get_argv()
                .iter()
                .map(|arg| arg.to_string_lossy().into_owned())
                .collect();
            // On a PowerShell-wrapped launch the arguments live inside the
            // encoded script; otherwise they are plain argv entries.
            let launch = match argv.last().filter(|_| {
                (cfg!(windows) && runtime == EnvType::Windows) || runtime == EnvType::WindowsInterop
            }) {
                Some(encoded) => {
                    let bytes = base64::engine::general_purpose::STANDARD
                        .decode(encoded.as_bytes())
                        .unwrap();
                    let utf16: Vec<_> = bytes
                        .as_chunks::<2>()
                        .0
                        .iter()
                        .map(|pair| u16::from_le_bytes([pair[0], pair[1]]))
                        .collect();
                    String::from_utf16(&utf16).unwrap()
                }
                None => argv.join(" "),
            };
            for event in [
                "SessionStart",
                "Stop",
                "PermissionRequest",
                "UserPromptSubmit",
                "PreToolUse",
                "PostToolUse",
                "Interrupt",
            ] {
                assert!(
                    launch.contains(&format!("hooks.{event}=[")),
                    "{runtime:?} {label} launch lacks the {event} hook"
                );
            }
            assert!(launch.contains("features.hooks=true"), "{runtime:?}");
            let command_line: usize = argv.iter().map(|arg| arg.len() + 1).sum();
            assert!(
                command_line < 32_767 - 4_000,
                "{runtime:?}: {command_line} characters leave no room for a prompt"
            );
        }
    }
}

/// The PR probe's initial prompt is a launch argument, and the Windows launch
/// that carries it is one re-encoded PowerShell script. Node 5351 died because
/// the encoded payload — hooks plus prompt — was large enough that the
/// `cmd.exe` PowerShell delegates to for the npm `codex.CMD` shim refused to
/// parse it. The budget that failure crossed is asserted against the assembled
/// launch in `spawn_environment`'s tests; what is pinned here is that the
/// prompt still reaches the launch at all, alongside every attention hook.
#[test]
fn codex_launch_carries_the_review_prompt_next_to_its_attention_hooks() {
    use super::command::{build_spawn_command_prepared, SpawnCommandInput};
    use super::reader::SessionIdMode;

    for runtime in [EnvType::Windows, EnvType::WindowsInterop, EnvType::Wsl] {
        let resolved = crate::env::ResolvedPath {
            host_path: ".".into(),
            spawn_path: ".".into(),
            raw_path: ".".into(),
            env_type: runtime,
        };
        let prompt = format!(
            "Review PR #2261\n{}\nhttps://github.com/alondero/buildmesh/pull/2261",
            crate::review_contract::REVIEW_POLICY
        );
        let command = build_spawn_command_prepared(SpawnCommandInput {
            resolved: &resolved,
            provider: Provider::Codex,
            routing: &crate::agent::launch_routing::PreparedLaunchRouting::environment(&[]),
            session_id_mode: &SessionIdMode::None,
            session_id: 5351,
            config: &ResolvedAgentConfig::default(),
            prefill: Some(&prompt),
            sandbox: false,
            resume_cause: crate::agent::spawn::ResumeCause::Explicit,
        })
        .unwrap();
        let argv: Vec<String> = command
            .get_argv()
            .iter()
            .map(|arg| arg.to_string_lossy().into_owned())
            .collect();
        let launch = match argv.last().filter(|_| {
            (cfg!(windows) && runtime == EnvType::Windows) || runtime == EnvType::WindowsInterop
        }) {
            Some(encoded) => {
                let bytes = base64::engine::general_purpose::STANDARD
                    .decode(encoded.as_bytes())
                    .unwrap();
                let utf16: Vec<_> = bytes
                    .as_chunks::<2>()
                    .0
                    .iter()
                    .map(|pair| u16::from_le_bytes([pair[0], pair[1]]))
                    .collect();
                String::from_utf16(&utf16).unwrap()
            }
            None => argv.join(" "),
        };
        // Windows flattens the prompt's newlines into the one argv element it
        // can quote for cmd.exe; the words themselves still ride the launch.
        for fragment in ["Review PR #2261", "grumpy senior engineer", "/pull/2261"] {
            assert!(
                launch.contains(fragment),
                "{runtime:?}: the review prompt must ride the launch: {fragment}"
            );
        }
        assert!(
            launch.contains("hooks.Stop=["),
            "{runtime:?}: the launch must still carry its attention hooks"
        );
    }
}

// Issue #1179: capability / recipe coherence table.
//
// For every adapter × every session mode × every value the resolver
// might forward, the prepared recipe must contain exactly the flags
// the capability descriptor advertises. The single test below drives
// the full matrix; per-adapter adapter-level tests continue to pin
// the arg shapes directly via `*_args` helpers.

fn make_input<'a>(
    platform: Platform,
    session: SessionIdModeRef<'a>,
    config: &'a ResolvedAgentConfig,
    prefill: Option<&'a str>,
) -> HarnessLaunchInput<'a> {
    HarnessLaunchInput {
        routing: None,
        node_id: None,
        platform,
        runtime: EnvType::Windows,
        session,
        config,
        prefill,
        sandbox: false,
    }
}

/// Coherence pin (issue #1179): for every adapter, the
/// `HarnessCapabilities` descriptor and the recipe produced by
/// `default_prepare` agree.
///
/// 1. The recipe's model-flag presence (the flag name from
///    `adapter.model_args(m).first()`) matches
///    `caps.supports_model_override`. Kimi uses `-m`, anthropic /
///    codex / grok / agy / cursor / mcode use `--model`.
/// 2. The recipe's effort-flag presence (matched by
///    `caps.effort_control` shape: `Closed => "--effort"`,
///    `InlineConfig => key prefix`, `None => neither`) matches
///    `caps.effort_control != None`.
/// 3. The recipe's prefill marker (trailing positional, `--prefill`,
///    or `--prompt-interactive`) matches `caps.supports_prefill`.
#[test]
fn capability_recipe_coherence() {
    let mut any_adapters = 0;
    for provider in crate::models::Provider::all() {
        let adapter = provider.adapter();
        let caps = crate::agent::capabilities::capabilities_for(adapter);
        any_adapters += 1;

        // Build a config where every layer is populated, then verify
        // the recipe only carries what caps allow. Ask the adapter
        // itself for its model-flag shape — some harnesses use
        // short forms (Kimi `-m`) or vendor-specific names; the
        // adapter owns its flag vocabulary.
        let model_value = match adapter.id() {
            // mcode model references include their provider prefix.
            "mcode" => "minimax/MiniMax-Text-01",
            "codex" => "gpt-4o",
            "kimi" => "kimi-k2",
            "grok" => "grok-3",
            "agy" => "claude-sonnet",
            "cursor" => "claude-3-7-sonnet",
            "opencode" | "opencode2" => "anthropic/claude-sonnet-4-5",
            "anthropic" => "claude-sonnet-4-5",
            "terminal" => "irrelevant",
            _ => "model",
        };
        let effort_value = match adapter.id() {
            "anthropic" => "high",
            "codex" => "xhigh",
            // Issue #1773 — Cline's closed vocabulary is the only one that
            // exposes `xhigh` and a `--thinking` flag. Picking `xhigh`
            // exercises the long end of the vocabulary rather than the
            // every-harness `high` fallback.
            "cline" => "xhigh",
            _ => "high", // other harnesses don't accept effort
        };
        let config = ResolvedAgentConfig {
            model: Some(model_value.to_string()),
            effort: Some(effort_value.to_string()),
            extra_args: None,
            permission_mode: None,
            agent: Some("build".to_string()),
            display_mode: None,
        };
        let prefill_text = "fix the auth bug in handler.rs";
        let input = make_input(
            Platform::Linux,
            SessionIdModeRef::None,
            &config,
            Some(prefill_text),
        );
        let prepared = adapter.prepare_launch(input);
        let args = &prepared.recipe.base_args;

        // 1. Model-flag coherence. Ask the adapter what its model-flag
        //    shape is; the recipe must contain it iff caps advertises
        //    the control.
        let model_flag = adapter
            .model_args(model_value)
            .first()
            .cloned()
            .unwrap_or_default();
        let has_model_flag = !model_flag.is_empty() && args.iter().any(|a| a == &model_flag);
        assert_eq!(
            has_model_flag || adapter.model_override_via_session_api(),
            caps.supports_model_override,
            "model-flag / supports_model_override mismatch for {}: \
                 recipe has {} = {}, caps.supports_model_override = {}; args = {:?}",
            adapter.id(),
            model_flag,
            has_model_flag,
            caps.supports_model_override,
            args
        );

        // 2. Effort-flag coherence. Codex uses -c model_reasoning_effort=...;
        //    anthropic uses --effort; Cline (issue #1773) uses --thinking.
        //    Ask the adapter for its flag shape rather than special-casing
        //    ids here — same pattern as the model-flag check above, and the
        //    only way to keep the test honest as future harnesses pick
        //    vendor-specific flag names.
        let has_effort_flag = match &caps.effort_control {
            crate::agent::capabilities::EffortControlKind::Closed { .. } => adapter
                .effort_args(effort_value)
                .first()
                .map(|flag| args.iter().any(|a| a == flag))
                .unwrap_or(false),
            crate::agent::capabilities::EffortControlKind::InlineConfig { key, .. } => {
                args.iter().any(|a| a.starts_with(key))
            }
            crate::agent::capabilities::EffortControlKind::None => false,
        };
        let has_effort_vocab = !matches!(
            caps.effort_control,
            crate::agent::capabilities::EffortControlKind::None
        );
        assert_eq!(
            has_effort_flag || adapter.effort_override_via_session_api(),
            has_effort_vocab,
            "effort-flag / effort_control mismatch for {}: \
                 recipe has effort flag = {}, caps.effort_control != None = {}; args = {:?}",
            adapter.id(),
            has_effort_flag || adapter.effort_override_via_session_api(),
            has_effort_vocab,
            args
        );

        // 2b. Agent-flag coherence (issue #1552 / #2716). The adapter's
        //     own `agent_args` shape decides what the recipe carries; a
        //     session-API harness keeps the argv flag-free.
        let agent_flag = adapter
            .agent_args("build")
            .first()
            .cloned()
            .unwrap_or_default();
        let has_agent_flag = !agent_flag.is_empty() && args.iter().any(|a| a == &agent_flag);
        assert_eq!(
            has_agent_flag || adapter.agent_override_via_session_api(),
            caps.supports_agent,
            "agent-flag / supports_agent mismatch for {}: \
                 recipe has {} = {}, caps.supports_agent = {}; args = {:?}",
            adapter.id(),
            agent_flag,
            has_agent_flag,
            caps.supports_agent,
            args
        );
        if caps.supports_agent && !adapter.agent_override_via_session_api() {
            assert!(
                args.iter().any(|a| a == "build"),
                "agent-capable harness must forward the agent value; args = {args:?}"
            );
        }

        // 3. Prefill coherence.
        let has_prefill_text = args.last().map(|a| a.as_str()) == Some(prefill_text);
        let has_prefill_flag = args.iter().any(|a| a == "--prefill");
        let has_prefill_marker = has_prefill_text
            || has_prefill_flag
            || args.iter().any(|a| a == "--prompt-interactive")
            || args.iter().any(|a| a == "--prompt");
        assert_eq!(
            has_prefill_marker,
            caps.supports_prefill,
            "prefill-marker / supports_prefill mismatch for {}: \
                 recipe has prefill marker = {}, caps.supports_prefill = {}; args = {:?}",
            adapter.id(),
            has_prefill_marker,
            caps.supports_prefill,
            args
        );

        // 4. Sandbox-flag coherence (issue #1287). The orchestrator's
        //    outer containment (macOS Seatbelt / Windows restricted-
        //    token) applies uniformly regardless of adapter; the
        //    adapter-level flag only applies when the adapter itself
        //    declared a `sandbox_args()` contribution. A second pass
        //    with `sandbox: true` must therefore add the flag iff
        //    `adapter.sandbox_args()` is non-empty. Any adapter that
        //    silently starts emitting `--sandbox` (or fails to emit
        //    it after overriding `sandbox_args`) trips this pin.
        let sandbox_input = make_input(
            Platform::Linux,
            SessionIdModeRef::None,
            &config,
            Some(prefill_text),
        );
        let sandbox_input = HarnessLaunchInput {
            sandbox: true,
            ..sandbox_input
        };
        let sandbox_prepared = adapter.prepare_launch(sandbox_input);
        let sandbox_args = sandbox_prepared
            .recipe
            .base_args
            .iter()
            .filter(|a| adapter.sandbox_args().contains(a))
            .count();
        let sandbox_vocab = adapter.sandbox_args().len();
        assert_eq!(
            sandbox_args,
            sandbox_vocab,
            "sandbox-flag / sandbox_args mismatch for {}: \
                 recipe should carry all {} declared sandbox args when sandbox=true, \
                 got {} matches; args = {:?}",
            adapter.id(),
            sandbox_vocab,
            sandbox_args,
            sandbox_prepared.recipe.base_args
        );

        // 5. Permission-flag coherence (issue #2151). The bare base
        //    recipe carries no approval flags; `default_prepare`
        //    contributes the effective mode's args. The descriptor must
        //    match the adapter's own mode list (the `capabilities()`
        //    composition), and with no resolved mode the harness default
        //    applies — so the prepared recipe carries exactly the
        //    default mode's contribution. A second pass with prompt mode
        //    must drop the unattended contribution.
        assert_eq!(
            caps.permission_modes,
            adapter.descriptor().permission_modes,
            "permission_modes / descriptor mismatch for {}",
            adapter.id(),
        );
        assert_eq!(
            caps.default_permission_mode,
            adapter.descriptor().default_permission_mode(),
            "default_permission_mode / descriptor mismatch for {}",
            adapter.id(),
        );
        // Literal product rule (issue #2151, review round 1): any harness
        // with permission modes defaults to unattended — today's
        // behavior — so a flipped default trips this pin even though the
        // descriptor-identity assertion above would follow it.
        if !caps.permission_modes.is_empty() {
            assert_eq!(
                caps.default_permission_mode.as_deref(),
                Some(PERMISSION_MODE_UNATTENDED),
                "default must be unattended for {}",
                adapter.id(),
            );
        }
        let default_args = caps
            .default_permission_mode
            .as_deref()
            .map(|m| adapter.permission_args(m))
            .unwrap_or_default();
        for expected in &default_args {
            assert!(
                args.contains(expected),
                "permission-flag / default mismatch for {}: \
                 prepared recipe must carry the default mode's {:?}; args = {:?}",
                adapter.id(),
                expected,
                args
            );
        }
        if caps
            .permission_modes
            .iter()
            .any(|m| m.id == crate::agent::capabilities::PERMISSION_MODE_PROMPT)
        {
            let prompt_config = ResolvedAgentConfig {
                permission_mode: Some(
                    crate::agent::capabilities::PERMISSION_MODE_PROMPT.to_string(),
                ),
                ..config.clone()
            };
            let prompt_input = make_input(
                Platform::Linux,
                SessionIdModeRef::None,
                &prompt_config,
                Some(prefill_text),
            );
            let prompt_prepared = adapter.prepare_launch(prompt_input);
            let unattended_args =
                adapter.permission_args(crate::agent::capabilities::PERMISSION_MODE_UNATTENDED);
            for dropped in &unattended_args {
                assert!(
                    !prompt_prepared.recipe.base_args.contains(dropped),
                    "permission-flag / prompt mismatch for {}: \
                     prompt recipe must not carry the unattended {:?}; args = {:?}",
                    adapter.id(),
                    dropped,
                    prompt_prepared.recipe.base_args
                );
            }
        }
    }
    assert!(
        any_adapters >= 9,
        "expected at least 9 adapters in the matrix"
    );
}

/// Codex's subcommand-style resume is the one recipe shape that
/// diverges from the default. Pin the recipe contains the
/// `resume <id>` shape AND not the model's regular flags when the
/// resume is in play.
#[test]
fn codex_resume_recipe_uses_subcommand_shape() {
    let adapter =
        &crate::agent::provider::adapters::CODEX as &dyn crate::agent::provider::AgentProvider;
    let config = ResolvedAgentConfig::default();
    let input = make_input(
        Platform::Macos,
        SessionIdModeRef::Resume {
            id: "sess-xyz",
            cause: crate::agent::spawn::ResumeCause::Explicit,
        },
        &config,
        None,
    );
    let prepared = adapter.prepare_launch(input);
    let args: Vec<&str> = prepared.recipe.argv().collect();
    assert!(args.contains(&"resume"));
    assert!(args.contains(&"sess-xyz"));
    assert_eq!(prepared.recipe.trailing_args, vec!["sess-xyz".to_string()]);
    // Codex resume recipe is the subcommand form; no `--resume <id>`
    // flag is appended.
    assert!(!args.contains(&"--resume"));
}

/// mcode 0.6.5 accepts model overrides in its interactive session recipe.
#[test]
fn mcode_recipe_carries_model_arg_under_coherence_matrix() {
    let adapter =
        &crate::agent::provider::adapters::MCODE as &dyn crate::agent::provider::AgentProvider;
    let config = ResolvedAgentConfig {
        model: Some("minimax/MiniMax-Text-01".to_string()),
        effort: None,
        extra_args: None,
        permission_mode: None,
        agent: None,
        display_mode: None,
    };
    let input = make_input(
        Platform::Macos,
        SessionIdModeRef::None,
        &config,
        Some("check the auth handler"),
    );
    let prepared = adapter.prepare_launch(input);
    let args = &prepared.recipe.base_args;
    assert_eq!(
        args,
        &[
            "--model",
            "minimax/MiniMax-Text-01",
            "check the auth handler"
        ]
    );
}

/// Helper that returns the Anthropic capabilities descriptor for the
/// integration tests below. Pulled out so each test reads as the
/// cascade it pins without dragging harness-table setup inline.
fn anthropic_caps() -> HarnessCapabilities {
    crate::agent::capabilities::capabilities_for(&crate::agent::provider::adapters::ANTHROPIC)
}

/// Regression pin for issue #1155 acceptance criterion 4 — the spawn
/// pipeline must populate the `explicit` slot from the values the
/// caller passed in. Without this wiring the helper would feed `None`
/// for the explicit slot and the top layer of the cascade would never
/// fire. The test fails compilation if any future refactor drops the
/// `explicit_*` parameters from `cascade_inputs_for`.
#[test]
fn stored_inline_display_default_reaches_the_claude_launch() {
    let adapter =
        &crate::agent::provider::adapters::ANTHROPIC as &dyn crate::agent::provider::AgentProvider;
    for (stored, expected) in [
        (Some("inline"), r#"{"tui":"default"}"#),
        (None, r#"{"tui":"fullscreen"}"#),
    ] {
        let app_default = HarnessConfigValue {
            model: None,
            effort: None,
            permission_mode: None,
            agent: None,
            display_mode: stored.map(str::to_string),
        };
        let config = resolve_spawn_config(
            crate::models::Provider::Anthropic,
            None,
            None,
            None,
            Some(&app_default),
            None,
        );
        let prepared = adapter.prepare_launch(make_input(
            Platform::Windows,
            SessionIdModeRef::None,
            &config,
            None,
        ));
        let args = &prepared.recipe.base_args;
        let at = args
            .iter()
            .position(|arg| arg == "--settings")
            .unwrap_or_else(|| panic!("{stored:?}: no --settings in {args:?}"));
        assert_eq!(args[at + 1], expected, "{stored:?}: {args:?}");
        assert_eq!(
            args.iter().filter(|arg| *arg == "--settings").count(),
            1,
            "{stored:?}: {args:?}"
        );
    }
}

#[test]
fn cascade_inputs_for_populates_explicit_slot_for_both_fields() {
    let app_default = HarnessConfigValue {
        model: Some("opus-4-1".into()),
        effort: Some("high".into()),
        permission_mode: None,
        agent: None,
        display_mode: None,
    };
    let inputs = cascade_inputs_for(
        Some("sonnet-4"),
        Some("medium"),
        Some("haiku-4"),
        Some("low"),
        Some(&app_default),
        None,
    );
    assert_eq!(
        inputs.model,
        FieldInputs {
            explicit: Some("sonnet-4"),
            mesh: Some("haiku-4"),
            application: Some("opus-4-1"),
        },
        "explicit must win over mesh which wins over application",
    );
    assert_eq!(
        inputs.effort,
        FieldInputs {
            explicit: Some("medium"),
            mesh: Some("low"),
            application: Some("high"),
        },
        "explicit effort must win over mesh effort which wins over application effort",
    );
}

/// Whitespace-only / empty strings on the explicit slot must collapse
/// to `None` so the cascade falls through (issue #1148 AC #32,
/// #1155 AC #3). Mirrors the resolver's `normalize_non_empty` so the
/// cascade behaves identically regardless of which layer trimmed the
/// blank.
#[test]
fn cascade_inputs_for_collapses_whitespace_explicit_to_none() {
    let app_default = HarnessConfigValue {
        model: Some("opus-4-1".into()),
        effort: Some("high".into()),
        permission_mode: None,
        agent: None,
        display_mode: None,
    };
    let inputs = cascade_inputs_for(
        Some("   "),
        Some("\t\n  "),
        Some("haiku-4"),
        Some("low"),
        Some(&app_default),
        None,
    );
    assert_eq!(
        inputs.model.explicit, None,
        "whitespace-only explicit model must collapse so mesh/application win"
    );
    assert_eq!(
        inputs.effort.explicit, None,
        "whitespace-only explicit effort must collapse so mesh/application win"
    );
    // Mesh + application survive the collapse — they're the layers
    // that win when explicit is blank.
    assert_eq!(inputs.model.mesh, Some("haiku-4"));
    assert_eq!(inputs.effort.application, Some("high"));
}

/// Trimming: a layer value with surrounding whitespace keeps its
/// trimmed content (the harness shouldn't receive ` opus `, but
/// `opus`). Mirrors `resolver_trims_layer_values` at the spawn seam
/// so an explicit value like `" opus "` lands at the resolver as
/// `"opus"` regardless of which side trimmed it.
#[test]
fn cascade_inputs_for_trims_explicit_values() {
    let inputs = cascade_inputs_for(Some("  opus  "), Some(" high\t"), None, None, None, None);
    assert_eq!(inputs.model.explicit, Some("opus"));
    assert_eq!(inputs.effort.explicit, Some("high"));
}

/// Independence: model and effort can be set independently. A spawn
/// site that only wants to override model must NOT accidentally
/// clobber effort. Pin for issue #1155 AC #1 — "explicit model
/// and/or effort argument".
#[test]
fn cascade_inputs_for_independent_fields() {
    let app_default = HarnessConfigValue {
        model: Some("opus-4-1".into()),
        effort: Some("high".into()),
        permission_mode: None,
        agent: None,
        display_mode: None,
    };

    // Explicit model only — effort falls through to the app default.
    let model_only =
        cascade_inputs_for(Some("sonnet-4"), None, None, None, Some(&app_default), None);
    assert_eq!(model_only.model.explicit, Some("sonnet-4"));
    assert_eq!(model_only.effort.explicit, None);
    assert_eq!(model_only.effort.application, Some("high"));

    // Explicit effort only — model falls through to the app default.
    let effort_only = cascade_inputs_for(None, Some("low"), None, None, Some(&app_default), None);
    assert_eq!(effort_only.model.explicit, None);
    assert_eq!(effort_only.model.application, Some("opus-4-1"));
    assert_eq!(effort_only.effort.explicit, Some("low"));
}

/// Integration pin: feed the helper's output through the resolver
/// and verify the explicit value wins over the mesh + application
/// layers. This is the "real spawn site" regression test for issue
/// #1155 AC #4 — every layer is populated, so any layer's value
/// reaching the resolver instead of the explicit one flips the
/// assertion. The harness is Anthropic (model + effort both
/// supported) so the capability mask passes everything through.
#[test]
fn cascade_inputs_for_layer1_wins_over_mesh_and_application_at_resolver() {
    let app_default = HarnessConfigValue {
        model: Some("opus-4-1".into()),
        effort: Some("high".into()),
        permission_mode: None,
        agent: None,
        display_mode: None,
    };
    let inputs = cascade_inputs_for(
        Some("sonnet-4"),
        Some("low"),
        Some("haiku-4"),
        Some("medium"),
        Some(&app_default),
        None,
    );
    let resolved = resolve_agent_config(&anthropic_caps(), inputs, None);
    assert_eq!(
        resolved.model.as_deref(),
        Some("sonnet-4"),
        "layer-1 explicit must win over mesh and application"
    );
    assert_eq!(
        resolved.effort.as_deref(),
        Some("low"),
        "layer-1 explicit must win over mesh and application"
    );
}

/// Integration pin for the fall-through path: when explicit is empty
/// (whitespace) at the spawn seam, the resolver sees `None` for that
/// slot and the mesh layer drives the resolved value (cascade order:
/// explicit > mesh > application). Combined with
/// `cascade_inputs_for_collapses_whitespace_explicit_to_none`, this is
/// the end-to-end "no silent blank arg to the harness" regression
/// pin — the explicit slot's whitespace doesn't reach the resolver,
/// and the mesh slot wins over the application slot per the
/// documented cascade.
#[test]
fn cascade_inputs_for_empty_explicit_falls_through_at_resolver() {
    let app_default = HarnessConfigValue {
        model: Some("opus-4-1".into()),
        effort: Some("high".into()),
        permission_mode: None,
        agent: None,
        display_mode: None,
    };
    let inputs = cascade_inputs_for(
        Some("   "),
        Some(""),
        Some("haiku-4"),
        Some("medium"),
        Some(&app_default),
        None,
    );
    let resolved = resolve_agent_config(&anthropic_caps(), inputs, None);
    // Explicit collapsed → mesh wins over application.
    assert_eq!(resolved.model.as_deref(), Some("haiku-4"));
    assert_eq!(resolved.effort.as_deref(), Some("medium"));
}

/// Regression pin for issue #1155 AC #2: the explicit layer must
/// drive the resolved value even when the mesh slot ALSO has a
/// value — proving the helper routes the explicit value to the
/// resolver's `explicit` slot (not, say, the `mesh` slot). A
/// future refactor that re-orders the helper's parameters or
/// mistakenly maps the explicit arg to the mesh slot would flip
/// this assertion (model would resolve to "haiku-4" — the mesh
/// value — instead of "sonnet-4").
#[test]
fn cascade_inputs_for_explicit_wins_over_mesh_when_application_empty() {
    let inputs = cascade_inputs_for(
        Some("sonnet-4"),
        Some("medium"),
        Some("haiku-4"),
        Some("low"),
        None,
        None,
    );
    let resolved = resolve_agent_config(&anthropic_caps(), inputs, None);
    assert_eq!(resolved.model.as_deref(), Some("sonnet-4"));
    assert_eq!(resolved.effort.as_deref(), Some("medium"));
}

// SpawnRequest → resolve_spawn_config integration (issue #1157 / #1358).
//
// The cascade tests above pin the helper + resolver precedence. These
// drive a real SpawnRequest through the same call shape launch_process
// uses, so a refactor that drops explicit or maps it to the wrong slot
// fails here.
/// AC #4 pin: a `SpawnRequest` with a populated layer-1 override
/// (model + effort) drives the helper extracted from
/// `spawn_agent_inner` and the resolved config carries the explicit
/// value — winning over the mesh + application layers. This is the
/// "real spawn site" regression test issue #1155 AC #4 called for:
/// the helper-level cascade tests above exercise the
/// same inputs against the same resolver, but this test drives them
/// *through* the `SpawnRequest` shape every transport hands the
/// orchestrator. A future refactor that drops the `explicit` field
/// or maps it to the wrong `SpawnOptions` slot would flip this
/// assertion.
#[test]
fn spawn_request_explicit_wins_at_resolver() {
    let req = SpawnRequest::new(42, SpawnIntent::Fresh, TerminalSize::default()).with_explicit(
        ExplicitSpawnOverrides {
            model: Some("opus-4-1".into()),
            effort: Some("high".into()),
            // Issue #1358: extra_args ride the same cascade layer-1
            // slot. A non-None value here proves the wiring from
            // `SpawnRequest.explicit.extra_args` → `SpawnOptions
            // .explicit_extra_args` → `resolve_spawn_config` — the
            // gap the spec review flagged (#1358) where this string
            // was collected by the Inspector but dropped at the
            // `spawn_with_intent` seam.
            extra_args: Some("--dangerously-skip-permissions --verbose".into()),
            timeout_seconds: None,
            agent: None,
        },
    );
    let app_default = HarnessConfigValue {
        model: Some("sonnet-4".into()),
        effort: Some("medium".into()),
        permission_mode: None,
        agent: None,
        display_mode: None,
    };
    let resolved = resolve_spawn_config(
        Provider::Anthropic,
        req.explicit.model.as_deref(),
        req.explicit.effort.as_deref(),
        req.explicit.extra_args.as_deref(),
        Some(&app_default),
        req.explicit.agent.as_deref(),
    );
    assert_eq!(
            resolved.model.as_deref(),
            Some("opus-4-1"),
            "SpawnRequest.explicit.model must reach the resolver as FieldInputs::explicit and win over mesh + application"
        );
    assert_eq!(
        resolved.extra_args.as_deref(),
        Some("--dangerously-skip-permissions --verbose"),
        "SpawnRequest.explicit.extra_args must reach ResolvedAgentConfig \
             (issue #1358 AC: extra-args override honoured per harness capability contract)"
    );
    assert_eq!(
            resolved.effort.as_deref(),
            Some("high"),
            "SpawnRequest.explicit.effort must reach the resolver as FieldInputs::explicit and win over mesh + application"
        );
}

/// AC #3 pin: whitespace-only explicit values collapse to `None`
/// inside the helper so the cascade falls through to the next
/// layer (issue #1148 AC #32 + #1155 AC #3). Mirrors
/// `cascade_inputs_for_empty_explicit_falls_through_at_resolver`
/// but driven from `SpawnRequest`, proving the
/// collapse from #1155 AC #3 holds end-to-end — i.e. the
/// `SpawnRequest → SpawnOptions → resolver` path doesn't smuggle
/// a blank past the `non_empty_trim` guard in `cascade_inputs_for`.
#[test]
fn spawn_request_whitespace_explicit_falls_through_at_resolver() {
    let req = SpawnRequest::new(42, SpawnIntent::Fresh, TerminalSize::default()).with_explicit(
        ExplicitSpawnOverrides {
            model: Some("   ".into()),
            effort: Some("\t\n".into()),
            extra_args: None,
            timeout_seconds: None,
            agent: None,
        },
    );
    let app_default = HarnessConfigValue {
        model: Some("opus-4-1".into()),
        effort: Some("high".into()),
        permission_mode: None,
        agent: None,
        display_mode: None,
    };
    let resolved = resolve_spawn_config(
        Provider::Anthropic,
        req.explicit.model.as_deref(),
        req.explicit.effort.as_deref(),
        req.explicit.extra_args.as_deref(),
        Some(&app_default),
        req.explicit.agent.as_deref(),
    );
    // Explicit collapsed → application wins.
    assert_eq!(resolved.model.as_deref(), Some("opus-4-1"));
    assert_eq!(resolved.effort.as_deref(), Some("high"));
}

#[test]
fn encoded_agy_model_suppresses_the_independent_application_effort() {
    let app_default = HarnessConfigValue {
        model: None,
        effort: Some("high".into()),
        permission_mode: None,
        agent: None,
        display_mode: None,
    };
    let resolved = resolve_spawn_config(
        Provider::Agy,
        Some("gemini-4-neon-low"),
        None,
        None,
        Some(&app_default),
        None,
    );
    assert_eq!(resolved.model.as_deref(), Some("gemini-4-neon-low"));
    assert_eq!(
        resolved.effort, None,
        "an effort-qualified Antigravity model already carries the exact effort; the independent application default must not override it"
    );
}

#[test]
fn unqualified_agy_model_still_uses_the_independent_application_effort() {
    let app_default = HarnessConfigValue {
        model: None,
        effort: Some("high".into()),
        permission_mode: None,
        agent: None,
        display_mode: None,
    };
    let resolved = resolve_spawn_config(
        Provider::Agy,
        Some("gemini-4-neon"),
        None,
        None,
        Some(&app_default),
        None,
    );
    assert_eq!(resolved.effort.as_deref(), Some("high"));
}

/// Issue #1358 end-to-end pin: the `SpawnRequest → SpawnOptions →
/// resolve_spawn_config` path **must** deliver `explicit_extra_args`
/// end-to-end AND capability-mask it against the harness's
/// `supports_extra_args`. Terminal is the standing opt-out (a
/// plain-shell harness must not get synthetic flags spliced into
/// its argv) — the spec review (#1358) flagged this as the AC
/// violation that needed a regression pin. This test is the pin.
#[test]
fn spawn_request_extra_args_capability_mask_at_resolver() {
    // Anthropic — interactive harness, `supports_extra_args = true`.
    let req_interactive = SpawnRequest::new(42, SpawnIntent::Fresh, TerminalSize::default())
        .with_explicit(ExplicitSpawnOverrides {
            model: None,
            effort: None,
            extra_args: Some("--dangerously-skip-permissions".into()),
            timeout_seconds: None,
            agent: None,
        });
    let resolved_anthropic = resolve_spawn_config(
        Provider::Anthropic,
        req_interactive.explicit.model.as_deref(),
        req_interactive.explicit.effort.as_deref(),
        req_interactive.explicit.extra_args.as_deref(),
        None,
        req_interactive.explicit.agent.as_deref(),
    );
    assert_eq!(
        resolved_anthropic.extra_args.as_deref(),
        Some("--dangerously-skip-permissions"),
        "Anthropic supports extra_args — the explicit slot must reach ResolvedAgentConfig"
    );

    // Terminal — plain-shell harness, `supports_extra_args = false`.
    let req_terminal = SpawnRequest::new(42, SpawnIntent::Fresh, TerminalSize::default())
        .with_explicit(ExplicitSpawnOverrides {
            model: None,
            effort: None,
            extra_args: Some("--dangerously-skip-permissions --verbose".into()),
            timeout_seconds: None,
            agent: None,
        });
    let resolved_terminal = resolve_spawn_config(
        Provider::Terminal,
        req_terminal.explicit.model.as_deref(),
        req_terminal.explicit.effort.as_deref(),
        req_terminal.explicit.extra_args.as_deref(),
        None,
        req_terminal.explicit.agent.as_deref(),
    );
    assert!(
        resolved_terminal.extra_args.is_none(),
        "Terminal masks extra_args at the resolver (issue #1358). Got: {:?}",
        resolved_terminal.extra_args
    );
}

fn rendered_spawn_command(command: &portable_pty::CommandBuilder) -> String {
    let args: Vec<_> = command
        .get_argv()
        .iter()
        .map(|a| a.to_string_lossy().into_owned())
        .collect();
    if let Some(index) = args.iter().position(|a| a == "-EncodedCommand") {
        let bytes = base64::engine::general_purpose::STANDARD
            .decode(&args[index + 1])
            .unwrap();
        let utf16: Vec<_> = bytes
            .as_chunks::<2>()
            .0
            .iter()
            .map(|b| u16::from_le_bytes([b[0], b[1]]))
            .collect();
        String::from_utf16(&utf16).unwrap()
    } else {
        args.join(" ")
    }
}
