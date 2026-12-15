//! Freebuff CLI provider adapter — interactive AI coding agent harness,
//! installed on PATH as a single `freebuff` binary (or via npm as
//! `freebuff.cmd` on Windows).
//!
//! **Interactive mode**: Opens a terminal TUI that requires a PTY for ANSI
//! rendering and raw stdin input. Buildmesh launches in interactive mode.
//!
//! **Shell wrapping**: Distributed as an npm `.cmd` batch shim on Windows
//! (`freebuff.cmd`), which `CreateProcess` will not execute directly without
//! a shell wrapper. The recipe specifies `WindowsShell::Cmd` on Windows native
//! (`cmd.exe /c freebuff …`). On macOS and Linux it executes directly via
//! `WindowsShell::Direct`.

use crate::agent::provider::{shell_for, AgentProvider, Platform, SpawnRecipe, UiMeta};
use crate::models::EnvType;
use std::path::{Path, PathBuf};

pub struct FreebuffAdapter;
pub static FREEBUFF: FreebuffAdapter = FreebuffAdapter;

const CHAT_MESSAGES_FILE: &str = "chat-messages.json";
const CHAT_STATE_FILES: &[&str] = &["run-state.json", CHAT_MESSAGES_FILE];
const CAPTURE_POLL_MS: u64 = 10_000;
const CHAT_START_WINDOW_MS: i64 = 30_000;

impl AgentProvider for FreebuffAdapter {
    fn descriptor(&self) -> &'static crate::agent::capabilities::HarnessDescriptor {
        static DESCRIPTOR: std::sync::LazyLock<crate::agent::capabilities::HarnessDescriptor> =
            std::sync::LazyLock::new(|| crate::agent::capabilities::HarnessDescriptor {
                supports_resume: true,
                produces_readable_transcript: true,
                supports_extra_args: true,
                supports_prefill: false,
                person_submits_prompts: true,
                available_on: { &[Platform::Windows, Platform::Linux, Platform::Macos] },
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

    fn self_assigns_session_id(&self) -> bool {
        true
    }

    fn captures_session_id_from_pty(&self) -> bool {
        false
    }

    fn session_assign_args(&self, _id: &str) -> Vec<String> {
        vec![]
    }

    fn resume_args(&self, id: &str) -> Vec<String> {
        vec!["--continue".into(), id.into()]
    }

    fn after_fresh_spawn(
        &self,
        node_id: i64,
        _spawn_path: &str,
        _env_type: EnvType,
        _app: &tauri::AppHandle,
    ) {
        tauri::async_runtime::spawn(async move {
            loop {
                tokio::time::sleep(std::time::Duration::from_millis(CAPTURE_POLL_MS)).await;
                let exited = !crate::agent::process::PROCESS_REGISTRY.contains(&node_id);
                let captured =
                    crate::blocking::run_blocking("freebuff_session_capture", move || {
                        crate::services::session_recovery::recover_live_node(node_id)
                    })
                    .await;
                match captured {
                    Ok(Some(_)) => return,
                    Ok(None) if exited => return,
                    Ok(None) => {}
                    Err(error) => {
                        tracing::warn!("freebuff session capture: node {node_id}: {error}");
                        return;
                    }
                }
            }
        });
    }

    fn recover_suspended_session_id(
        &self,
        spawn_path: &str,
        _env_type: EnvType,
        anchor_ms: i64,
        recorded_start: bool,
    ) -> Option<String> {
        find_chat(
            &canonical_config_dir(spawn_path)?,
            &project_name(spawn_path)?,
            anchor_ms,
            recorded_start,
        )
    }
}

fn chats_dir(store: &Path, project: &str) -> PathBuf {
    store.join("projects").join(project).join("chats")
}

fn chat_folder_name(id: &str) -> Option<&str> {
    let id = id.trim();
    (!id.is_empty() && id != "." && id != ".." && !id.contains(['/', '\\'])).then_some(id)
}

fn chat_started_at_ms(name: &str) -> Option<i64> {
    let (date, time) = name.split_once('T')?;
    chrono::DateTime::parse_from_rfc3339(&format!("{date}T{}", time.replace('-', ":")))
        .ok()
        .map(|started| started.timestamp_millis())
}

fn chat_folders(store: &Path, project: &str) -> Vec<(i64, String, bool)> {
    let Ok(entries) = std::fs::read_dir(chats_dir(store, project)) else {
        return Vec::new();
    };
    let mut folders: Vec<(i64, String, bool)> = entries
        .filter_map(Result::ok)
        .filter(|entry| entry.file_type().is_ok_and(|kind| kind.is_dir()))
        .filter_map(|entry| {
            let name = entry.file_name().into_string().ok()?;
            let started = chat_started_at_ms(&name)?;
            let saved = CHAT_STATE_FILES
                .iter()
                .any(|file| entry.path().join(file).is_file());
            Some((started, name, saved))
        })
        .collect();
    folders.sort();
    folders
}

fn find_chat(store: &Path, project: &str, anchor_ms: i64, recorded_start: bool) -> Option<String> {
    if !recorded_start {
        return None;
    }
    let cutoff = anchor_ms.saturating_sub(crate::services::session_recovery::CLOCK_SKEW_MS);
    let limit = anchor_ms.saturating_add(CHAT_START_WINDOW_MS);
    let mut started = chat_folders(store, project)
        .into_iter()
        .filter(|(started, _, _)| (cutoff..=limit).contains(started));
    let (_, name, saved) = started.next()?;
    (saved && started.next().is_none()).then_some(name)
}

fn chat_messages_in(store: &Path, project: &str, id: &str) -> Option<PathBuf> {
    let messages = chats_dir(store, project)
        .join(chat_folder_name(id)?)
        .join(CHAT_MESSAGES_FILE);
    messages.is_file().then_some(messages)
}

pub(crate) fn locate_chat_messages(session_id: &str, node_path: &str) -> Option<PathBuf> {
    chat_messages_in(
        &canonical_config_dir(node_path)?,
        &project_name(node_path)?,
        session_id,
    )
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

fn project_name(spawn_path: &str) -> Option<String> {
    spawn_path
        .trim_end_matches(['/', '\\'])
        .rsplit(['/', '\\'])
        .next()
        .filter(|name| !name.is_empty())
        .map(str::to_string)
}

#[cfg(test)]
#[path = "freebuff_tests.rs"]
mod tests;
