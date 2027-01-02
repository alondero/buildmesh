//! Command Code CLI provider adapter — neuro-symbolic coding agent CLI
//! installed on PATH as `cmdc` on Windows (a `.cmd` batch shim) and `cmd`
//! on macOS / Linux / WSL (wayfinder #1394, ticket #1397).
//!
//! **Platform binary & shell wrapping**:
//! - **Windows**: distributed as `cmdc.cmd` (or `cmdc.exe`); `CreateProcess`
//!   won't run a `.cmd` directly, so the recipe wraps with `WindowsShell::Cmd`
//!   → `cmd.exe /c cmdc …` (see `spawn_environment::wrap`'s
//!   `WindowsShell::Cmd` branch).
//! - **macOS / Linux / WSL**: real executable `cmd` on PATH; no wrapper needed,
//!   so `WindowsShell::Direct` is used.
//!
//! **Session lifecycle & CLI resumption**:
//! Command Code auto-assigns session IDs (`self_assigns_session_id() -> true`).
//! While the CLI supports `--continue` for resuming the latest conversation in
//! a directory, Buildmesh deliberately targets exact-ID resumption via
//! `--resume <id>` to guarantee strict node isolation and avoid cross-node
//! session collisions (issue #1500). `--session` accepts a transcript path or
//! id prefix, but `--resume` (`-r, --resume [id|name]`) is the documented
//! exact-ID resumption flag, so Buildmesh uses it for node isolation.
//!
//! **Session capture**:
//! Command Code mints UUID IDs and writes structured JSONL transcripts to
//! `~/.commandcode/projects/<encoded-cwd>/<session_id>.jsonl`. Because it
//! renders rich TUI output without printing standard UUID banners on stdout,
//! PTY capture is disabled (`captures_session_id_from_pty: false`) and session
//! IDs are captured via post-spawn directory polling (`after_fresh_spawn`).
//!
//! **Permissions (`--yolo`, issue #1419, setting in issue #2151)**:
//! The unattended permission mode contributes `--yolo` so spawned agents run
//! with permission prompts pre-approved. Without it the CLI stops on every
//! tool call waiting for interactive confirmation, which blocks unattended
//! agent loops — the same role `--dangerously-skip-permissions` plays for
//! the AGY/Claude-backed adapters. The bare `spawn_recipe` carries no
//! approval flags; `permission_args` owns the choice.
//!
//! **Model, effort & prefill**:
//! Accepts `--model <name>` for model overrides, `--effort <low|medium|high>`
//! for reasoning effort, and positional prompt text for prefill queries.

use crate::agent::attention_hooks::{
    provision_attention_hooks, EventMerge, EventRule, HandlerShape, HookFormat,
    HookProvisioningSpec, JsonHookShape, Ownership,
};
use crate::agent::capabilities::{
    AttentionCapability, AttentionLaunchMode, EffortControlKind, PermissionModeOption,
    COMMANDCODE_EFFORT_ALLOWED, PERMISSION_MODE_UNATTENDED,
};
use crate::agent::provider::{
    shell_for, AgentProvider, LaunchRuntime, Platform, SpawnRecipe, UiMeta,
};
use crate::agent::session_lifecycle::LifecycleKind;
use crate::circuit::strategy::{
    FinalReportSource, HookPush, ObservationStrategy, OwnedWorkCoverage, PullSource, PushSource,
    ReconciliationPolicy, StrategyNotes, TurnIdentity,
};
use crate::env::ResolvedPath;
// The recipe tests assert the shell each platform produces; nothing outside
// `cfg(test)` names the type now that `shell_for` is shared.
#[cfg(test)]
use crate::agent::provider::WindowsShell;
use crate::models::EnvType;
use std::path::Path;

const BUILDMESH_HOOK_ANCHORS: &[&str] =
    &["/api/attention/", "BUILDMESH_PORT", "BUILDMESH_SESSION_ID"];

fn hook_command(env_type: EnvType) -> String {
    if env_type == EnvType::WindowsInterop {
        if let Some(command) = crate::env::windows_attention_command(None) {
            return command;
        }
    }
    if cfg!(target_os = "windows") && env_type == EnvType::Windows {
        "curl.exe -sf --connect-timeout 1 --max-time 2 -X POST -H \"Content-Type: application/json\" --data-binary @- http://localhost:%BUILDMESH_PORT%/api/attention/%BUILDMESH_SESSION_ID% >nul 2>nul || exit 0"
            .to_string()
    } else {
        "curl -sf --connect-timeout 1 --max-time 2 -X POST -H 'Content-Type: application/json' --data-binary @- http://localhost:$BUILDMESH_PORT/api/attention/$BUILDMESH_SESSION_ID >/dev/null 2>/dev/null || true"
            .to_string()
    }
}

const COMMANDCODE_HOOKS: HookProvisioningSpec<'static> = HookProvisioningSpec {
    harness: "commandcode",
    file: "settings.json",
    label: "Command Code settings.json",
    command: "",
    event_commands: &[],
    format: HookFormat::Json(JsonHookShape {
        root_key: Some("hooks"),
        replace_root: false,
        required_root: &[],
        handler: HandlerShape::TypedCommand,
        ownership: Ownership {
            fields: &["command"],
            anchors: BUILDMESH_HOOK_ANCHORS,
        },
        events: &[EventRule {
            name: "Stop",
            optional: false,
            merge: EventMerge::MatcherGroup { matcher: None },
        }],
    }),
};

fn ensure_hooks(path: &Path, command: &str) -> Result<(), String> {
    let target_dir = path
        .parent()
        .ok_or_else(|| "Command Code settings.json has no parent directory".to_string())?;
    let spec = HookProvisioningSpec {
        command,
        ..COMMANDCODE_HOOKS
    };
    provision_attention_hooks(&spec, target_dir, None)
        .map(|_| ())
        .map_err(|error| error.to_string())
}

pub struct CommandCodeAdapter;
pub static COMMANDCODE: CommandCodeAdapter = CommandCodeAdapter;

/// Binary name selection per platform and runtime environment.
/// On Windows native, Command Code installs as `cmdc` to avoid colliding with
/// `System32\cmd.exe`. In WSL or Unix, it installs as `cmd`.
fn binary_for(platform: Platform, env_type: EnvType) -> &'static str {
    match (platform, env_type) {
        (_, EnvType::Wsl) => "cmd",
        (Platform::Windows, _) => "cmdc",
        (Platform::Macos | Platform::Linux, _) => "cmd",
    }
}

impl AgentProvider for CommandCodeAdapter {
    fn prepare_launch(
        &self,
        input: crate::agent::launch::HarnessLaunchInput<'_>,
    ) -> crate::agent::launch::PreparedHarnessLaunch {
        let mut prepared = crate::agent::launch::default_prepare(self, input);
        // Ink's kitty-keyboard probe races ConPTY. VS Code terminals skip it.
        prepared
            .environment
            .env_set
            .insert(0, ("TERM_PROGRAM".into(), "vscode".into()));
        prepared
    }

    fn descriptor(&self) -> &'static crate::agent::capabilities::HarnessDescriptor {
        static DESCRIPTOR: std::sync::LazyLock<crate::agent::capabilities::HarnessDescriptor> =
            std::sync::LazyLock::new(|| {
                crate::agent::capabilities::HarnessDescriptor {
                supports_resume: true,
                auto_resume_on_startup: true,
                attention_capability: AttentionCapability::Hook {
                    events: vec![LifecycleKind::TurnCompleted],
                    launch_mode: AttentionLaunchMode::SkipPermissions,
                    trust: None,
                    min_version: Some("0.26.22".into()),
                },
                circuit_observation: ObservationStrategy {
                    push: PushSource::Hooks(HookPush {
                        parse: |value| super::hook_contract::parse("commandcode", false, value),
                        source: "commandcode_native_hook",
                        request_source: "commandcode_request_hook",
                        ownership_gap: Some(
                            "Command Code exposes no child/background registry in its Stop hook",
                        ),
                        foreground: true,
                    }),
                    pull: PullSource::None,
                    turn_identity: TurnIdentity::None,
                    owned_work: OwnedWorkCoverage::Unavailable {
                        reason: "Command Code exposes no child/background registry in its Stop hook",
                    },
                    final_report: FinalReportSource::TranscriptOrTerminal,
                    reconciliation: ReconciliationPolicy {
                        yielded_budget_ms: 30_000,
                    },
                    passive_watcher: None,
                    notes: StrategyNotes {
                        foreground: "Stop hook fires only after Command Code's internal continuation/follow-up loop settles; session-fenced with no per-turn token; live delivery unverified",
                        owned_work: "Command Code exposes no child/background registry in its Stop hook",
                        final_report: "Transcript or PTY text may inform interpretation; Stop carries no final report",
                        reconciliation: "Durable Stop receipt replay with session and incarnation fences; input fencing is unavailable",
                    },
                },
                structured_chat: crate::agent::capabilities::StructuredChat::Projected,
                produces_readable_transcript: true,
                supports_model_override: true,
                supports_extra_args: true,
                supports_prefill: true,
                available_on: { &[Platform::Windows, Platform::Macos, Platform::Linux] },
                effort_control: {
                    EffortControlKind::Closed {
                        allowed: COMMANDCODE_EFFORT_ALLOWED
                            .iter()
                            .map(|s| s.to_string())
                            .collect(),
                    }
                },
                permission_modes: {
                    vec![
            PermissionModeOption::unattended(
                "--yolo",
                "Prompts off — permission prompts pre-approved (today's behavior; required for unattended runs).",
            ),
            PermissionModeOption::prompt(
                "Prompts on (no flag)",
                "Command Code asks for confirmation like a human-launched session.",
            ),
        ]
                },
                ..Default::default()
            }
            });
        &DESCRIPTOR
    }

    fn id(&self) -> &'static str {
        "commandcode"
    }

    fn ui(&self) -> UiMeta {
        UiMeta {
            label: "Command Code".into(),
            color: "#8C4EDD".into(),
            icon: "C".into(),
        }
    }

    fn command_folders(&self) -> &'static [crate::agent::command_catalog::CommandFolder] {
        use crate::agent::command_catalog::CommandFolder;
        &[
            CommandFolder::ProjectCommands(".commandcode/commands"),
            CommandFolder::ProjectSkills(".commandcode/skills"),
            CommandFolder::ProjectSkills(".agents/skills"),
            CommandFolder::HomeCommands(".commandcode/commands"),
            CommandFolder::HomeSkills(".commandcode/skills"),
            CommandFolder::HomeSkills(".agents/skills"),
        ]
    }

    fn spawn_recipe(&self, platform: Platform, env_type: EnvType) -> SpawnRecipe {
        // Issue #2151: bare — no approval flags. The effective permission
        // mode contributes `--yolo` via `permission_args` in
        // `default_prepare`.
        SpawnRecipe {
            binary: binary_for(platform, env_type),
            base_args: Vec::new(),
            trailing_args: Vec::new(),
            windows_shell: shell_for(platform),
        }
    }

    fn model_catalog_probe(&self) -> Option<crate::agent::model_catalog::ModelCatalogProbe> {
        use crate::agent::model_catalog::{ModelCatalogProbe, ModelEffortStorage};
        Some(ModelCatalogProbe {
            binary: None,
            args: vec!["--no-auto-update".into(), "--list-models".into()],
            stdin: None,
            effort_storage: ModelEffortStorage::Undiscovered,
            allow_unlisted_models: true,
            login_home_env: None,
            env_remove: &[],
        })
    }

    fn parse_model_catalog(
        &self,
        stdout: &str,
    ) -> Result<Vec<crate::agent::model_catalog::HarnessCatalogModel>, String> {
        let rows = stdout
            .lines()
            .map(str::trim)
            .skip_while(|line| !line.starts_with("Available models"))
            .skip(1)
            .take_while(|line| {
                !line.starts_with("Pass the full id")
                    && !line.starts_with("Decision models (headless only)")
            })
            .filter_map(|line| line.split_once("  "))
            .map(|(id, description)| (id, Some(description.trim())));
        Ok(crate::agent::model_catalog::models_without_effort(rows))
    }

    fn permission_args(&self, mode_id: &str) -> Vec<String> {
        if mode_id == PERMISSION_MODE_UNATTENDED {
            vec!["--yolo".into()]
        } else {
            Vec::new()
        }
    }

    fn background_recipe(
        &self,
        platform: Platform,
    ) -> Option<crate::agent::background::BackgroundRecipe> {
        use crate::agent::{
            background::BackgroundRecipe,
            capabilities::{BackgroundPromptInput, BackgroundResultOutput},
        };
        let mut spawn = self.spawn_recipe(platform, EnvType::Windows);
        spawn.base_args = [
            "--print",
            "--output-format",
            "json",
            "--max-turns",
            "1",
            "--trust",
        ]
        .map(str::to_owned)
        .to_vec();
        Some(BackgroundRecipe::new(
            spawn,
            BackgroundPromptInput::Stdin,
            BackgroundResultOutput::ResultJsonLines,
        ))
    }

    fn provision_attention_hooks(
        &self,
        resolved: &ResolvedPath,
        runtime: &LaunchRuntime,
        _node_id: i64,
    ) -> Result<(), String> {
        let env_type = crate::env::runtime_for_spawn_path(&resolved.spawn_path);
        let home = match runtime.harness_home.as_deref() {
            Some(home) => std::path::PathBuf::from(crate::env::to_host_path(home)),
            None => crate::env::commandcode_dir_for_env(env_type, &resolved.spawn_path)
                .map(|path| {
                    std::path::PathBuf::from(crate::env::to_host_path(&path.to_string_lossy()))
                })
                .ok_or("could not resolve Command Code configuration home")?,
        };
        ensure_hooks(&home.join("settings.json"), &hook_command(env_type))
    }

    fn self_assigns_session_id(&self) -> bool {
        true
    }

    fn captures_session_id_from_pty(&self) -> bool {
        false
    }

    fn after_fresh_spawn(
        &self,
        node_id: i64,
        _spawn_path: &str,
        _env_type: EnvType,
        _app: &tauri::AppHandle,
    ) {
        crate::services::commandcode_session::start_capture_poller(node_id);
    }

    fn recover_suspended_session_id(
        &self,
        spawn_path: &str,
        env_type: EnvType,
        anchor_ms: i64,
        recorded_start: bool,
    ) -> Option<String> {
        crate::services::commandcode_session::find_historic_id_for_directory(
            env_type,
            spawn_path,
            anchor_ms,
            recorded_start,
        )
    }

    fn resume_args(&self, id: &str) -> Vec<String> {
        vec!["--resume".into(), id.into()]
    }

    fn session_assign_args(&self, _id: &str) -> Vec<String> {
        vec![]
    }

    fn model_args(&self, model: &str) -> Vec<String> {
        vec!["--model".into(), model.into()]
    }

    fn prefill_args(&self, text: &str) -> Vec<String> {
        vec![text.into()]
    }
}

#[cfg(test)]
#[path = "commandcode_tests.rs"]
mod tests;
