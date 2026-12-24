//! Tauri command modules

/// Offload a blocking command body onto the blocking thread pool so a stalled
/// network / git / SQLite / disk call can't park a Tauri async worker.
///
/// The GitHub probes (`reqwest::blocking`), git shell-outs (`git fetch`),
/// rusqlite transactions, and `preferences.json` reads/writes have no
/// business occupying the bounded tokio worker pool: enough of them stuck
/// at once starves it and every other async command (agent keystrokes,
/// WebSocket streaming, further probes) stops being polled — the
/// overnight-freeze failure mode. Each such command is split into a
/// plain-sync core (`*_blocking`) plus an async caller (Tauri command or
/// mobile HTTP route) that threads the core through here. Mirrors the
/// `spawn_blocking` usage in `usage.rs` / `agent_node.rs`.
///
/// Issue #1380: an async `#[command]` must not call `db::*`, `std::fs::*`,
/// or `preferences::load`/`save` on the tokio worker — wrap those through
/// here (gated by `tests/unit/async-command-blocking.test.ts`).
pub(crate) use crate::blocking::{run_blocking, run_blocking_typed};

pub mod agent;
pub mod agent_node;
pub mod agent_node_discovery;
#[cfg(test)]
pub mod agent_tests;
pub mod ai_context;
pub mod ai_context_gitignore;
pub mod app;
pub mod attention;
pub mod browser;
pub mod build_run;
pub mod chat_files;
pub mod circuit;
pub mod clipboard;
pub mod companion;
pub mod coordinator;
pub mod devices;
pub mod devtools;
pub mod diagnostics;
pub mod diff;
pub mod file_tree;
pub mod file_watcher;
pub mod frontend_log;
pub mod git;
#[cfg(test)]
pub mod git_tests;
pub mod github;
pub mod harness_logins;
pub mod machine_load;
pub mod mesh;
pub mod mesh_properties;
#[cfg(test)]
pub mod mesh_properties_tests;
pub mod mesh_room;
pub mod mesh_setup;
#[cfg(test)]
pub mod mesh_tests;
pub mod muse;
pub mod network;
pub mod node_activated;
pub mod node_usage;
pub mod opencode_oauth;
pub mod pr;
pub mod preferences;
pub mod project_detect;
pub mod prompt_library;
pub mod prune;
pub mod pty_output;
pub mod relay;
pub mod remote;
pub mod scratchpad;
pub mod state_recovery;
#[cfg(any(debug_assertions, feature = "dev-tools"))]
pub mod test;
pub mod usage;
pub mod wire_payload;
pub mod worktree_env;
