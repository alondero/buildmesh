//! Freebuff CLI provider adapter — interactive AI coding agent harness,
//! installed on PATH as a single `freebuff` binary (or via npm as
//! `freebuff.cmd` on Windows).
//!
//! **Provenance (issue #1437)**: Freebuff is an AI coding agent CLI built
//! on Codebuff (`https://github.com/manicode/codebuff`). Upstream configuration
//! and runtime credentials reside under `~/.config/manicode/`.
//!
//! **Interactive mode**: Opens a terminal TUI that requires a PTY for ANSI
//! rendering and raw stdin input. Buildmesh launches in interactive mode.
//!
//! **Session resumption**: Resumption is handled via `--continue <id>`.
//! Rather than attempting to scrape unpredictable PTY output, Buildmesh
//! assigns a UUID on fresh spawn (`session_assign_args` -> `["--continue", id]`)
//! and persists `cli_session_id` in SQLite. On resume, `resume_args` forwards
//! `["--continue", id]`, guaranteeing end-to-end resumption across restarts.
//!
//! **Shell wrapping**: Distributed as an npm `.cmd` batch shim on Windows
//! (`freebuff.cmd`), which `CreateProcess` will not execute directly without
//! a shell wrapper. The recipe specifies `WindowsShell::Cmd` on Windows native
//! (`cmd.exe /c freebuff …`). On macOS and Linux it executes directly via
//! `WindowsShell::Direct`.
//!
//! **Initial prompt**: Freebuff has no startup prefill, so it launches
//! plain. An issue, pull-request or prompt spawn has its prompt typed into
//! the TUI once it has booted (`agent::spawn::startup_prompt`); circuits use
//! their own post-spawn PTY injection.

use crate::agent::capabilities::{EffortControlKind, FREEBUFF_EFFORT_ALLOWED};
use crate::agent::launch::SessionIdModeRef;
use crate::agent::provider::{
    shell_for, AgentProvider, Platform, SessionPreparation, SpawnRecipe, UiMeta,
};
use std::path::{Path, PathBuf};
// The recipe tests assert the shell each platform produces; nothing outside
// `cfg(test)` names the type now that `shell_for` is shared.
#[cfg(test)]
use crate::agent::provider::WindowsShell;
use crate::models::EnvType;

pub struct FreebuffAdapter;
pub static FREEBUFF: FreebuffAdapter = FreebuffAdapter;

impl AgentProvider for FreebuffAdapter {
    fn descriptor(&self) -> &'static crate::agent::capabilities::HarnessDescriptor {
        static DESCRIPTOR: std::sync::LazyLock<crate::agent::capabilities::HarnessDescriptor> =
            std::sync::LazyLock::new(|| crate::agent::capabilities::HarnessDescriptor {
                supports_resume: true,
                auto_resume_on_startup: true,
                produces_readable_transcript: false,
                supports_model_override: true,
                supports_extra_args: true,
                supports_prefill: false,
                available_on: { &[Platform::Windows, Platform::Linux, Platform::Macos] },
                effort_control: {
                    EffortControlKind::Closed {
                        allowed: FREEBUFF_EFFORT_ALLOWED
                            .iter()
                            .map(|level| level.to_string())
                            .collect(),
                    }
                },
                ..Default::default()
            });
        &DESCRIPTOR
    }

    fn id(&self) -> &'static str {
        "freebuff"
    }

    fn ui(&self) -> UiMeta {
        UiMeta {
            label: "Freebuff".into(),
            color: "#f97316".into(),
            icon: "F".into(),
        }
    }

    fn spawn_recipe(&self, platform: Platform, _env_type: EnvType) -> SpawnRecipe {
        SpawnRecipe {
            binary: "freebuff",
            base_args: vec![],
            trailing_args: Vec::new(),
            windows_shell: shell_for(platform),
        }
    }

    /// Buildmesh assigns the session UUID at spawn so `cli_session_id` is
    /// reliably stored in the database for later resumption.
    fn self_assigns_session_id(&self) -> bool {
        false
    }

    /// Fresh spawn assigns the session ID via `--continue <id>`.
    fn session_assign_args(&self, id: &str) -> Vec<String> {
        vec!["--continue".into(), id.into()]
    }

    /// Resume invocation continues the existing session via `--continue <id>`.
    fn resume_args(&self, id: &str) -> Vec<String> {
        vec!["--continue".into(), id.into()]
    }

    fn model_override_via_session_api(&self) -> bool {
        true
    }

    fn effort_override_via_session_api(&self) -> bool {
        true
    }

    fn validate_model_override(&self, model: &str) -> Result<(), String> {
        let trimmed = model.trim();
        if trimmed.is_empty()
            || trimmed.starts_with('-')
            || trimmed.contains('\n')
            || trimmed.contains('\r')
        {
            return Err("Freebuff model overrides must be a model id, not a flag.".into());
        }
        Ok(())
    }

    fn prepare_session(&self, input: SessionPreparation<'_>) -> Result<Option<String>, String> {
        let model = input
            .config
            .model
            .as_deref()
            .map(str::trim)
            .filter(|model| !model.is_empty());
        let effort = input
            .config
            .effort
            .as_deref()
            .map(str::trim)
            .filter(|effort| !effort.is_empty());
        let dir = settings_dir(input.node_id)
            .ok_or("Buildmesh application data directory is unavailable")?;
        let seeded = dir.join(SETTINGS_FILE).is_file();
        if model.is_none() && effort.is_none() && !seeded {
            return Ok(None);
        }
        let canonical = canonical_config_dir(&input.resolved.spawn_path);
        let carry_over = (!seeded && matches!(input.session, SessionIdModeRef::Resume { .. }))
            .then(|| project_name(&input.resolved.spawn_path))
            .flatten();
        prepare_settings_dir(
            &dir,
            canonical.as_deref(),
            model,
            effort,
            carry_over.as_deref(),
        )
        .map_err(|error| format!("Could not prepare Freebuff launch settings: {error}"))?;
        Ok(None)
    }

    fn launch_environment(
        &self,
        resolved: &crate::env::ResolvedPath,
        node_id: i64,
    ) -> Vec<(String, String)> {
        settings_dir(node_id)
            .filter(|dir| dir.join(SETTINGS_FILE).is_file())
            .map(|dir| {
                vec![(
                    "FREEBUFF_CONFIG_DIR".into(),
                    settings_env_value(resolved, &dir),
                )]
            })
            .unwrap_or_default()
    }
}

const SETTINGS_FILE: &str = "settings.json";
const AUTH_FILES: &[&str] = &["credentials.json", "device-key.json"];

fn settings_dir(node_id: i64) -> Option<PathBuf> {
    crate::preferences::app_data_dir()
        .map(|root| root.join("freebuff-settings").join(node_id.to_string()))
}

fn canonical_config_dir(spawn_path: &str) -> Option<PathBuf> {
    if let Some(dir) = std::env::var_os("FREEBUFF_CONFIG_DIR")
        .map(PathBuf::from)
        .filter(|dir| dir.is_absolute())
    {
        return Some(dir);
    }
    crate::env::cli_dir_for_spawn(crate::env::freebuff_dir(), ".config/manicode", spawn_path)
}

fn settings_env_value(resolved: &crate::env::ResolvedPath, dir: &Path) -> String {
    let text = dir.to_string_lossy();
    if resolved.env_type == EnvType::Wsl {
        crate::env::windows_to_wsl(&text)
    } else {
        text.into_owned()
    }
}

fn project_name(spawn_path: &str) -> Option<String> {
    spawn_path
        .trim_end_matches(['/', '\\'])
        .rsplit(['/', '\\'])
        .next()
        .filter(|name| !name.is_empty())
        .map(str::to_string)
}

fn prepare_settings_dir(
    dir: &Path,
    canonical: Option<&Path>,
    model: Option<&str>,
    effort: Option<&str>,
    carry_over_project: Option<&str>,
) -> std::io::Result<()> {
    std::fs::create_dir_all(dir)?;
    let created = !dir.join(SETTINGS_FILE).is_file();
    let mut settings = match canonical {
        Some(canonical) => {
            if created {
                if let Some(project) = carry_over_project {
                    copy_latest_chat(canonical, project, dir);
                }
            }
            for name in AUTH_FILES {
                copy_if_missing_or_newer(&canonical.join(name), &dir.join(name));
            }
            read_base_settings(&canonical.join(SETTINGS_FILE))?
        }
        None => serde_json::json!({}),
    };
    if let Some(model) = model {
        settings["freebuffModel"] = serde_json::Value::String(model.into());
        if let Some(object) = settings.as_object_mut() {
            object.remove("freebuffModelKey");
        }
    }
    if let Some(effort) = effort {
        let effort_model = match model {
            Some(model) => Some(model.to_string()),
            None => settings
                .get("freebuffModel")
                .and_then(|value| value.as_str())
                .map(str::to_string),
        };
        if let Some(effort_model) = effort_model {
            if !settings["freebuffReasoningEfforts"].is_object() {
                settings["freebuffReasoningEfforts"] = serde_json::json!({});
            }
            settings["freebuffReasoningEfforts"][effort_model.as_str()] =
                serde_json::Value::String(effort.into());
        }
    }
    write_settings(&dir.join(SETTINGS_FILE), &settings)
}

fn read_base_settings(source: &Path) -> std::io::Result<serde_json::Value> {
    match std::fs::read_to_string(source) {
        Ok(text) => Ok(serde_json::from_str::<serde_json::Value>(&text)
            .ok()
            .filter(serde_json::Value::is_object)
            .unwrap_or_else(|| serde_json::json!({}))),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(serde_json::json!({})),
        Err(error) => Err(error),
    }
}

fn write_settings(path: &Path, settings: &serde_json::Value) -> std::io::Result<()> {
    let temporary = path.with_extension(format!("json.{}.tmp", std::process::id()));
    std::fs::write(&temporary, serde_json::to_vec_pretty(settings)?)?;
    std::fs::rename(&temporary, path)
        .or_else(|_| std::fs::copy(&temporary, path).and_then(|_| std::fs::remove_file(&temporary)))
}

fn copy_if_missing_or_newer(source: &Path, target: &Path) {
    let Ok(source_meta) = std::fs::metadata(source) else {
        return;
    };
    if !source_meta.is_file() {
        return;
    }
    if let Ok(target_meta) = std::fs::metadata(target) {
        let source_is_newer = match (source_meta.modified(), target_meta.modified()) {
            (Ok(source), Ok(target)) => source > target,
            _ => false,
        };
        if !source_is_newer {
            return;
        }
    }
    let _ = std::fs::copy(source, target);
}

fn copy_latest_chat(canonical: &Path, project: &str, dir: &Path) {
    let chats = canonical.join("projects").join(project).join("chats");
    let Ok(entries) = std::fs::read_dir(&chats) else {
        return;
    };
    let latest = entries
        .filter_map(Result::ok)
        .filter(|entry| entry.file_type().is_ok_and(|kind| kind.is_dir()))
        .max_by_key(|entry| entry.file_name());
    let Some(latest) = latest else {
        return;
    };
    let target = dir
        .join("projects")
        .join(project)
        .join("chats")
        .join(latest.file_name());
    let _ = copy_dir_all(&latest.path(), &target);
}

fn copy_dir_all(source: &Path, target: &Path) -> std::io::Result<()> {
    std::fs::create_dir_all(target)?;
    for entry in std::fs::read_dir(source)? {
        let entry = entry?;
        let destination = target.join(entry.file_name());
        if entry.file_type()?.is_dir() {
            copy_dir_all(&entry.path(), &destination)?;
        } else {
            std::fs::copy(entry.path(), &destination)?;
        }
    }
    Ok(())
}

#[cfg(test)]
#[path = "freebuff_tests.rs"]
mod tests;
