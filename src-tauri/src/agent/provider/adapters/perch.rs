//! Perch CLI provider adapter — interactive coding agent installed on PATH
//! as `perch` (npm package `perchai-cli`; a `.cmd` shim on Windows).
//!
//! **Interactive mode**: `perch` opens a terminal UI. It does not take a
//! positional prompt. `perch run` is a one-shot that exits, so it is not the
//! durable node. Prefill stays off until an interactive submit is proven.
//!
//! **Session resumption**: `--thread <id>` on both a fresh spawn and a
//! resume. Buildmesh mints the id. Perch's own fallback (`cli-cwd-…`) is
//! only used when no thread is passed, which would collide across nodes in
//! one directory.
//!
//!
//! **Shell wrapping**: the Windows npm shim needs `WindowsShell::Cmd`.
//! macOS and Linux spawn `perch` directly.

use crate::agent::capabilities::{
    AttentionCapability, AttentionLaunchMode, EffortControlKind, PermissionModeOption,
    PERCH_EFFORT_ALLOWED, PERMISSION_MODE_UNATTENDED,
};
use crate::agent::provider::{shell_for, AgentProvider, Platform, SpawnRecipe, UiMeta};
use crate::agent::session_lifecycle::LifecycleKind;
use crate::models::EnvType;
use std::path::{Path, PathBuf};

pub(crate) mod state_report;

const MIN_STATE_REPORT_VERSION: &str = "2.4.147";

pub struct PerchAdapter;
pub static PERCH: PerchAdapter = PerchAdapter;

impl AgentProvider for PerchAdapter {
    fn descriptor(&self) -> &'static crate::agent::capabilities::HarnessDescriptor {
        static DESCRIPTOR: std::sync::LazyLock<crate::agent::capabilities::HarnessDescriptor> =
            std::sync::LazyLock::new(|| crate::agent::capabilities::HarnessDescriptor {
                supports_resume: true,
                auto_resume_on_startup: true,
                attention_capability: {
                    AttentionCapability::Hook {
                        events: vec![
                            LifecycleKind::TurnCompleted,
                            LifecycleKind::WorkResumed,
                            LifecycleKind::QuestionRequested,
                            LifecycleKind::PermissionRequested,
                        ],
                        launch_mode: AttentionLaunchMode::SkipPermissions,
                        trust: None,
                        min_version: Some(MIN_STATE_REPORT_VERSION.into()),
                    }
                },
                circuit_observation: {
                    use crate::circuit::strategy::{
                        FinalReportSource, NativePull, ObservationStrategy, OwnedWorkCoverage,
                        PullSource, ReconciliationPolicy, StrategyNotes,
                    };
                    const PERCH_OWNERSHIP_LIMIT: &str = "Perch recorded a completed foreground turn, but its thread document exposes no complete child/background registry. Inspect the agent and Recheck evidence; this turn does not establish assigned-work completion.";
                    ObservationStrategy {
                        pull: PullSource::NativeTurnCompletion(NativePull {
                            source: "perch_thread_idle",
                            recheck_source: "perch_thread_foreground_recheck",
                            label: "Perch",
                            ownership_limit: PERCH_OWNERSHIP_LIMIT,
                        }),
                        turn_identity: crate::circuit::strategy::TurnIdentity::None,
                        owned_work: OwnedWorkCoverage::Unavailable {
                            reason: "thread documents do not expose a complete child/background registry",
                        },
                        final_report: FinalReportSource::PullMessage,
                        reconciliation: ReconciliationPolicy {
                            yielded_budget_ms: 60_000,
                        },
                        passive_watcher: None,
                        notes: StrategyNotes {
                            foreground: "Whole-document thread idle pull, fenced by input, session incarnation and publication time",
                            owned_work: "thread documents do not expose a complete child/background registry",
                            final_report: "Scrubbed latest assistant message from the idle thread document",
                            reconciliation: "Bounded native thread pull with session, input, timestamp and file-stability fences",
                        },
                        ..ObservationStrategy::UNWIRED
                    }
                },
                structured_chat: crate::agent::capabilities::StructuredChat::Projected,
                produces_readable_transcript: true,
                supports_model_override: true,
                supports_extra_args: true,
                supports_prefill: false,
                available_on: { &[Platform::Windows, Platform::Linux, Platform::Macos] },
                effort_control: {
                    EffortControlKind::Closed {
                        allowed: PERCH_EFFORT_ALLOWED.iter().map(|s| s.to_string()).collect(),
                    }
                },
                permission_modes: {
                    vec![
                    PermissionModeOption::unattended(
                        "--permission take_the_wheel",
                        "Prompts off — Perch acts without asking (required for unattended runs).",
                    ),
                    PermissionModeOption::prompt(
                        "Prompts on (no flag)",
                        "Perch asks for confirmation the way a human-launched session does.",
                    ),
                ]
                },
                ..Default::default()
            });
        &DESCRIPTOR
    }

    fn id(&self) -> &'static str {
        "perch"
    }

    fn ui(&self) -> UiMeta {
        UiMeta {
            label: "Perch".into(),
            color: "#c2410c".into(),
            icon: "P".into(),
        }
    }

    fn spawn_recipe(&self, platform: Platform, _env_type: EnvType) -> SpawnRecipe {
        SpawnRecipe {
            binary: "perch",
            base_args: Vec::new(),
            trailing_args: Vec::new(),
            windows_shell: shell_for(platform),
        }
    }

    fn permission_args(&self, mode_id: &str) -> Vec<String> {
        if mode_id == PERMISSION_MODE_UNATTENDED {
            vec!["--permission".into(), "take_the_wheel".into()]
        } else {
            Vec::new()
        }
    }

    fn model_override_via_session_api(&self) -> bool {
        true
    }

    fn effort_override_via_session_api(&self) -> bool {
        true
    }

    fn prepare_launch(
        &self,
        input: crate::agent::launch::HarnessLaunchInput<'_>,
    ) -> crate::agent::launch::PreparedHarnessLaunch {
        let mut config = input.config.clone();
        config.model = None;
        config.effort = None;
        crate::agent::launch::default_prepare(
            self,
            crate::agent::launch::HarnessLaunchInput {
                routing: input.routing,
                node_id: input.node_id,
                platform: input.platform,
                runtime: input.runtime,
                session: input.session,
                config: &config,
                prefill: input.prefill,
                sandbox: input.sandbox,
            },
        )
    }

    fn prepare_session(
        &self,
        input: crate::agent::provider::SessionPreparation<'_>,
    ) -> Result<Option<String>, String> {
        let dir = settings_dir(input.node_id)
            .ok_or("Buildmesh application data directory is unavailable")?;
        let user_home = crate::env::cli_dir_for_spawn(
            crate::env::perch_dir(),
            ".perch",
            &input.resolved.spawn_path,
        );
        prepare_settings_dir(
            &dir,
            user_home.as_deref(),
            input.config.model.as_deref(),
            input.config.effort.as_deref(),
        )
        .map_err(|error| format!("Could not prepare Perch launch settings: {error}"))?;
        let root = settings_root().ok_or("Buildmesh application data directory is unavailable")?;
        prepare_state_report(&root, &dir, input.resolved.env_type)
            .map_err(|error| format!("Could not prepare Perch state reporting: {error}"))?;
        Ok(None)
    }

    fn launch_environment(
        &self,
        resolved: &crate::env::ResolvedPath,
        node_id: i64,
    ) -> Vec<(String, String)> {
        let (Some(root), Some(dir)) = (settings_root(), settings_dir(node_id)) else {
            return Vec::new();
        };
        let mut environment = Vec::new();
        if dir.join("cli-settings.json").is_file() {
            environment.push((
                "PERCH_CLI_SETTINGS_DIR".into(),
                settings_env_value(resolved, &dir),
            ));
        }
        if let Some(reporter) = reporter_path(resolved, &root) {
            environment.extend(state_report_environment(resolved, node_id, &dir, reporter));
        }
        environment
    }

    fn confirms_prompt_submission(&self) -> bool {
        true
    }

    fn ready_for_initial_prompt(&self, tail: &str) -> bool {
        tail.contains("\x1b[?2004h")
    }

    fn startup_readiness_uses_raw_output(&self) -> bool {
        true
    }

    fn paste_requires_cr_newlines(&self) -> bool {
        true
    }

    fn validate_model_override(&self, model: &str) -> Result<(), String> {
        let trimmed = model.trim();
        if trimmed.is_empty()
            || trimmed.starts_with('-')
            || trimmed.contains('\n')
            || trimmed.contains('\r')
        {
            return Err("Perch model overrides must be a model name, not a flag.".into());
        }
        Ok(())
    }

    fn self_assigns_session_id(&self) -> bool {
        false
    }

    fn session_assign_args(&self, id: &str) -> Vec<String> {
        vec!["--thread".into(), id.into()]
    }

    fn resume_args(&self, id: &str) -> Vec<String> {
        vec!["--thread".into(), id.into()]
    }
}

fn settings_root() -> Option<PathBuf> {
    crate::preferences::app_data_dir().map(|root| root.join("perch-settings"))
}

fn settings_dir(node_id: i64) -> Option<PathBuf> {
    settings_root().map(|root| root.join(node_id.to_string()))
}

fn prepare_state_report(root: &Path, dir: &Path, runtime: EnvType) -> std::io::Result<()> {
    std::fs::create_dir_all(dir)?;
    match std::fs::remove_file(dir.join(state_report::MARKER_FILE)) {
        Err(error) if error.kind() != std::io::ErrorKind::NotFound => return Err(error),
        _ => {}
    }
    if runtime == EnvType::Wsl {
        let script = root.join(state_report::WSL_SCRIPT_FILE);
        if std::fs::read_to_string(&script).ok().as_deref() != Some(state_report::WSL_SCRIPT) {
            std::fs::write(&script, state_report::WSL_SCRIPT)?;
        }
    }
    Ok(())
}

fn reporter_path(resolved: &crate::env::ResolvedPath, root: &Path) -> Option<String> {
    if resolved.env_type == EnvType::Wsl {
        Some(settings_env_value(
            resolved,
            &root.join(state_report::WSL_SCRIPT_FILE),
        ))
    } else {
        std::env::current_exe()
            .ok()
            .map(|executable| executable.to_string_lossy().into_owned())
    }
}

fn state_report_environment(
    resolved: &crate::env::ResolvedPath,
    node_id: i64,
    dir: &Path,
    reporter: String,
) -> Vec<(String, String)> {
    vec![
        ("HERDR_ENV".into(), "1".into()),
        ("HERDR_PANE_ID".into(), node_id.to_string()),
        ("HERDR_BIN_PATH".into(), reporter),
        (
            state_report::MARKER_ENV.into(),
            settings_env_value(resolved, &dir.join(state_report::MARKER_FILE)),
        ),
    ]
}

fn settings_env_value(resolved: &crate::env::ResolvedPath, dir: &Path) -> String {
    let text = dir.to_string_lossy();
    if resolved.env_type == EnvType::Wsl {
        crate::env::windows_to_wsl(&text)
    } else {
        text.into_owned()
    }
}

fn roost_choice(model: &str) -> Option<String> {
    match model
        .trim()
        .to_ascii_lowercase()
        .replace(['-', '_'], " ")
        .as_str()
    {
        "auto" | "standard" => Some("standard".into()),
        "standard 1m" | "standard max" => Some("standard_max".into()),
        "pro" => Some("pro".into()),
        "pro 1m" | "pro max" | "max" | "1m" => Some("pro_max".into()),
        _ => None,
    }
}

fn prepare_settings_dir(
    dir: &Path,
    user_home: Option<&Path>,
    model: Option<&str>,
    effort: Option<&str>,
) -> std::io::Result<()> {
    let model = model.map(str::trim).filter(|model| !model.is_empty());
    let effort = effort.map(str::trim).filter(|effort| !effort.is_empty());
    let generated = dir.join("cli-settings.json");
    if generated.is_file() {
        std::fs::remove_file(&generated)?;
    }
    if model.is_none() && effort.is_none() {
        return Ok(());
    }
    if let Some(user_settings) = user_home.map(|home| home.join("cli-settings.json")) {
        if user_settings.is_file() {
            std::fs::create_dir_all(dir)?;
            std::fs::copy(user_settings, &generated)?;
        }
    }
    write_settings(dir, model, effort)
}

fn write_settings(dir: &Path, model: Option<&str>, effort: Option<&str>) -> std::io::Result<()> {
    std::fs::create_dir_all(dir)?;
    let path = dir.join("cli-settings.json");
    let mut settings = std::fs::read_to_string(&path)
        .ok()
        .and_then(|text| serde_json::from_str::<serde_json::Value>(&text).ok())
        .filter(|value| value.is_object())
        .unwrap_or_else(|| {
            serde_json::json!({
                "version": 1,
                "chatMode": "agents",
                "personaId": "saffron",
                "permissionMode": "auto_review",
                "roostChoice": "standard",
                "effort": { "level": "high", "orchestration": false },
                "cliLocalTools": true
            })
        });
    if let Some(model) = model.filter(|model| !model.trim().is_empty()) {
        if let Some(roost) = roost_choice(model) {
            settings["roostChoice"] = serde_json::Value::String(roost);
            if let Some(object) = settings.as_object_mut() {
                object.remove("manualModelOptionId");
            }
        } else {
            settings["manualModelOptionId"] = serde_json::Value::String(model.trim().into());
        }
    }
    if let Some(effort) = effort.filter(|effort| !effort.trim().is_empty()) {
        if !settings["effort"].is_object() {
            settings["effort"] = serde_json::json!({});
        }
        settings["effort"]["level"] = serde_json::Value::String(effort.trim().into());
    }
    let temporary = dir.join(format!("cli-settings.json.{}.tmp", std::process::id()));
    std::fs::write(&temporary, serde_json::to_vec_pretty(&settings)?)?;
    std::fs::rename(&temporary, &path).or_else(|_| {
        std::fs::copy(&temporary, &path).and_then(|_| std::fs::remove_file(&temporary))
    })
}

#[cfg(test)]
#[path = "perch_tests.rs"]
mod tests;
