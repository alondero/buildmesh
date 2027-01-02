//! Application service layer — business logic between commands and DB/IO

pub(crate) mod agent_desktop;
pub mod agent_node;
pub mod agent_node_discovery;
pub mod agy_session;
/// The transport-independent owner of Circuit control workflows (issue
/// #2673): the desktop commands and the mobile routes are two adapters over
/// these operations.
pub mod circuit_control;
pub(crate) mod circuit_prompt;
pub mod circuit_trigger;
pub mod circuit_triggers;
pub mod circuit_worker;
pub mod claude_cloud;
pub mod cline_session;
pub mod codex_session;
pub mod commandcode_session;
pub mod commandcode_turns;
pub mod coordinator_ledger_maintenance;
pub mod create_operation;
/// The device-session expiry sweep (issue #589): deletes paired-device rows
/// that have not authenticated for `DEVICE_SESSION_IDLE_DAYS`, so an orphan
/// cannot stay a live Admin credential for the life of the install.
pub mod device_session_expiry;
pub mod devin_cloud;
pub mod devin_session;
pub mod diff_review;
pub(crate) mod fs_watch;
pub mod gh_auth_cache;
pub mod github;
pub mod harness_logins;
pub(crate) mod http_client;
pub(crate) mod identity_capture;
pub(crate) mod interruption_recovery;
pub mod legacy_retirement;
pub(crate) mod machine_load;
mod mcode_login;
pub mod mcode_session;
pub mod mesh;
/// The "this mesh's folder is gone" marker shared by the Git commands and
/// the frontend (issue #2602).
pub(crate) mod mesh_folder;
pub mod mesh_overlap;
pub mod mesh_room;
pub mod mesh_room_activity;
pub mod mesh_room_report;
pub mod mesh_setup;
pub mod muse_sessions;
pub mod muse_watcher;
pub mod node_glance;
pub mod node_run_record;
pub mod node_uplink;
pub mod node_usage;
pub mod opencode_oauth;
pub mod pool_worker;
pub mod provider_verification;
pub mod relay;
pub mod relay_rollup;
pub mod repo_activity;
pub mod session_recovery;
pub mod state_recovery;
pub(crate) mod temporary_mesh;
#[cfg(any(debug_assertions, feature = "dev-tools"))]
pub(crate) mod test_fixtures;
pub mod transcript_paths;
pub mod transcript_reader;
pub mod usage;
pub mod warm_pool;
/// The warm pool's per-mesh fill-failure backoff (issue #2602).
pub(crate) mod warm_pool_backoff;
/// `advapi32!CredReadW` / `CredWriteW` / `CredDeleteW` FFI surface — only
/// compiled on Windows; non-Windows callers see "not available" via the
/// `NoCredential` return path inside `services::usage` and
/// `services::opencode_oauth` instead.
///
/// Extracted from `services::usage` for issue #956 so the OAuth dance's
/// `write` / `delete` calls don't have to live inside the usage module. See
/// `docs/development/providers.md` for the credentials section.
#[cfg(windows)]
pub mod windows_cred;
pub mod worktree_env;
