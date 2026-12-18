//! Launch-PTY/process phase of Agent Node spawn.
//!
//! Resolves the capability-masked spawn config, builds the command (via
//! `command`), then opens a PTY and starts the child (via `process`).
//! Registry insert and the reader thread belong to `streams`.

use super::command::{build_spawn_command_prepared, resolve_spawn_config, SpawnCommandInput};
use super::intent::ResumeCause;
use super::preflight::{ensure_spawn_binary, Preflight};
use super::process::{sandbox_spawn, spawn_child};
use super::provision::ProvisionedWorkspace;
use super::reader::{open_pty_pair, SessionIdMode, SpawnTimer};
use super::wire::emit_provider_error;
use crate::agent::provider::SpawnOptionId;
use crate::models::Provider;

/// PTY size, cascade overrides, and command-construction knobs.
///
/// Prepared in the prepare phase and passed straight to
/// [`launch_process`] — provision never sees these. Putting `rows` /
/// `prefill` / `explicit_*` on the workspace DTO was tramp data: git
/// worktree provisioning does not care about terminal columns.
pub(super) struct LaunchParams {
    pub rows: u16,
    pub cols: u16,
    pub prefill: Option<String>,
    pub explicit_model: Option<String>,
    pub explicit_effort: Option<String>,
    pub explicit_extra_args: Option<String>,
    pub explicit_agent: Option<String>,
    /// Optional per-step wall-clock budget in seconds (#1219). The
    /// circuit-level watchdog reads the graph node directly in
    /// `services::circuit_worker::observe_waits`; this carrier lets the
    /// launch phase log the budget at info-level when set so a circuit
    /// author with a non-default budget has a recognisable trace entry
    /// (and a future process-level watchdog can consume it without
    /// re-deriving from the AST).
    pub explicit_timeout_seconds: Option<u32>,
    /// Composite spawn-option id (`node.provider`) typed once at the
    /// entry seam (issue #1659 item 1). The application-defaults map is
    /// keyed by the harness half (`spawn_option_id.harness_id()`) so a
    /// Proxied row like `"claude:minimax"` looks up the same default as
    /// its native `"claude"` row.
    pub spawn_option_id: SpawnOptionId,
    /// Mesh id resolved from the node path, stored on the process
    /// registry for per-mesh activity tracking.
    pub registry_mesh_id: i64,
    pub session_id_mode: SessionIdMode,
    /// Why this spawn resumes (issue #1550). Only read when
    /// `session_id_mode` is [`SessionIdMode::Resume`]; `Regenerate` makes
    /// argv composition branch off the transcript via
    /// [`AgentProvider::resume_args_fork`] instead of extending it.
    pub resume_cause: ResumeCause,
    pub sandbox: bool,
}

/// Live child + PTY handles, ready to register and start the reader.
pub(super) struct LaunchedProcess {
    pub session_id: i64,
    pub provider: Provider,
    pub rows: u16,
    pub cols: u16,
    pub session_id_mode: SessionIdMode,
    pub resolved: crate::env::ResolvedPath,
    pub mesh_id: i64,
    pub child: Box<dyn portable_pty::Child + Send + Sync>,
    pub master: Box<dyn portable_pty::MasterPty + Send>,
    pub reader: Box<dyn std::io::Read + Send>,
    pub writer: Box<dyn std::io::Write + Send>,
    pub job: Option<crate::process_util::JobHandle>,
    /// Whether the command line carried a first prompt; see
    /// [`launch_carries_prompt`].
    pub launch_prompt: bool,
}

/// Whether a launch hands the harness a first prompt on its command line.
/// Mirrors `default_prepare`, which appends prefill args only for a harness
/// that supports prefill and a non-empty prompt.
pub(super) fn launch_carries_prompt(supports_prefill: bool, prefill: Option<&str>) -> bool {
    supports_prefill && prefill.is_some_and(|text| !text.is_empty())
}

/// Build the spawn command and start the child inside a PTY (sandboxed
/// when the mesh opts in).
pub(super) async fn launch_process(
    app: &tauri::AppHandle,
    provisioned: ProvisionedWorkspace,
    launch: LaunchParams,
    timer: &SpawnTimer,
) -> Result<LaunchedProcess, String> {
    let ProvisionedWorkspace {
        session_id,
        provider,
        resolved,
        routing,
        checkout_host_path,
        worktree_variables,
    } = provisioned;
    let LaunchParams {
        rows,
        cols,
        prefill,
        explicit_model,
        explicit_effort,
        explicit_extra_args,
        explicit_agent,
        explicit_timeout_seconds,
        spawn_option_id,
        registry_mesh_id,
        mut session_id_mode,
        resume_cause,
        sandbox,
    } = launch;

    // #1219: a non-None `explicit_timeout_seconds` signals the circuit
    // author pinned a per-step wall-clock budget. Circuit-level
    // enforcement reads the graph node in
    // `services::circuit_worker::observe_waits` (which emits the
    // `WaitObserved.timeout_ms` the stepper enforces); here we log the
    // value at info-level so the carrier is visible in the trace.
    // `Some(0)` is filtered at the carrier seams (collapse rule on
    // `ExplicitSpawnOverrides` / `resolve_circuit_spawn_inputs`) so we
    // never see it here.
    if let Some(timeout) = explicit_timeout_seconds {
        tracing::info!(
            "launch_process: session {} explicit timeout = {}s (enforced at circuit level via WaitObserved)",
            session_id,
            timeout,
        );
    }
    let adapter = provider.adapter();
    if sandbox && resolved.env_type == crate::models::EnvType::WindowsInterop {
        return Err("The Linux process sandbox cannot contain a Windows harness. Turn off the mesh sandbox to launch through WSL interoperability.".into());
    }
    if sandbox && cfg!(windows) && resolved.env_type == crate::models::EnvType::Wsl {
        return Err("The Windows process sandbox cannot contain a WSL harness. Turn off the mesh sandbox to launch this harness in WSL.".into());
    }

    // Issue #823: a missing agent CLI used to fail as a red toast or as
    // `'claude' is not recognized` inside the opened terminal. Resolve the
    // executable first so the miss is a structured provider-error the user
    // can act on, and the PTY never opens for a spawn that cannot start.
    if let Preflight::Missing(error) = ensure_spawn_binary(provider, resolved.env_type, &routing) {
        adapter.on_process_terminated(session_id);
        emit_provider_error(app, session_id, provider, &error);
        return Err(error);
    }

    // Resolve configuration values through the per-field cascade (issue
    // #1149 prefactor; #1150 fills the application slot). The resolver
    // applies the capability mask, so `build_spawn_command_prepared` receives values
    // the harness actually accepts — unsupported values never reach the
    // harness process regardless of which layer supplied them. The
    // application slot reads the latest in-process preferences cache (no
    // disk read on the spawn hot path); the validator already removed any
    // value the harness couldn't accept at save time, so the resolver's
    // mask here is the second-and-final gate.
    //
    // `spawn_option_id` for a Proxied Provider row is the composite id
    // `"<harness>:<provider>"` (e.g. `"claude:minimax"`, `"codex:minimax"`).
    // The application-defaults map is keyed by the harness *profile* id (the
    // half before the first `:`), so `harness_default_for` reads the harness
    // half off the typed option — native and Proxied rows hit the same map
    // key — and drops the model/effort for a Proxied row itself, because a
    // harness default describes the harness's native provider and would
    // otherwise hand an OpenAI model name to the proxied endpoint (#2038).
    // Both halves of the cascade go through that one reader, so the frozen
    // Launch Configuration path and this live path cannot disagree.
    let frozen = crate::db::node_spawn_configuration(session_id, &spawn_option_id.to_string())?
        .is_some_and(|c| c.resolved.is_some());
    let app_default = match crate::preferences::load() {
        Ok(prefs) => crate::preferences::harness_default_for(&prefs, &spawn_option_id),
        Err(e) => {
            tracing::warn!("launch_process: harness-default load failed, treating as absent: {e}");
            None
        }
    };
    let resolved_config = resolve_spawn_config(
        provider,
        explicit_model.as_deref(),
        explicit_effort.as_deref(),
        // Cascade layer-1 verbatim CLI flags from the v2 SpawnAgentNode
        // explicit slot (issue #1358). The resolver capability-masks
        // this against `HarnessCapabilities.supports_extra_args` —
        // Terminal drops it; every interactive harness keeps it. The
        // `non_empty_trim` collapse happens inside `resolve_agent_config`
        // / `resolve_extra_args` so whitespace-only inputs cascade-fall.
        explicit_extra_args.as_deref(),
        frozen_application_default(app_default.as_ref(), frozen).as_ref(),
        explicit_agent.as_deref(),
    );
    let preparation_path = resolved.clone();
    let preparation_executable = routing
        .executable_override()
        .map(std::path::Path::to_path_buf);
    let preparation_session = session_id_mode.clone();
    let preparation_config = resolved_config.clone();
    let prepared_id = crate::blocking::run_blocking("prepare_harness_session", move || {
        use crate::agent::launch::SessionIdModeRef;
        let session = match &preparation_session {
            SessionIdMode::Assign(id) => SessionIdModeRef::Assign(id),
            SessionIdMode::Resume(id) => SessionIdModeRef::Resume {
                id,
                cause: resume_cause,
            },
            SessionIdMode::None => SessionIdModeRef::None,
        };
        let prepared_id = adapter.prepare_session(crate::agent::provider::SessionPreparation {
            resolved: &preparation_path,
            executable: preparation_executable.as_deref(),
            node_id: session_id,
            session,
            config: &preparation_config,
            sandbox,
        })?;
        if let Some(id) = prepared_id.as_deref() {
            crate::db::update_cli_session_id(session_id, id).map_err(|e| e.to_string())?;
        }
        Ok(prepared_id)
    })
    .await
    .inspect_err(|error| {
        adapter.on_process_terminated(session_id);
        emit_provider_error(app, session_id, provider, error);
    })?;
    if let Some(id) = prepared_id {
        session_id_mode = SessionIdMode::Resume(id);
    }
    timer.checkpoint("before_command_build");
    // A sandbox-setup failure must not reach the PTY at all, so the error is
    // raised here rather than carried as a poisoned command (#2034).
    let launch_prompt =
        launch_carries_prompt(adapter.descriptor().supports_prefill, prefill.as_deref());
    let mut cmd = build_spawn_command_prepared(SpawnCommandInput {
        resolved: &resolved,
        provider,
        routing: &routing,
        session_id_mode: &session_id_mode,
        session_id,
        config: &resolved_config,
        prefill: prefill.as_deref(),
        sandbox,
        resume_cause,
    })
    .inspect_err(|error| {
        adapter.on_process_terminated(session_id);
        emit_provider_error(app, session_id, provider, error);
    })?;
    crate::services::worktree_env::apply_to_command(
        &mut cmd,
        resolved.env_type,
        &worktree_variables,
    );
    crate::services::mesh_setup::grants::apply_to_command(&mut cmd, resolved.env_type, session_id);
    timer.checkpoint("after_command_build");

    // A resumed Command Code process can append its first turn immediately.
    // Give the adapter a pre-spawn seam to snapshot the old transcript and
    // install its watcher before the child receives CPU time.
    let start_resume_services = || async {
        if let SessionIdMode::Resume(cli_session_id) = &session_id_mode {
            adapter
                .before_resume_spawn(
                    session_id,
                    cli_session_id,
                    &resolved.spawn_path,
                    resolved.env_type,
                    app,
                )
                .await;
        }
    };

    timer.checkpoint("before_pty_spawn");
    let (child, master): (
        Box<dyn portable_pty::Child + Send + Sync>,
        Box<dyn portable_pty::MasterPty + Send>,
    ) = if crate::sandbox::sandbox_enabled(sandbox) {
        tracing::info!(
            "launch_process: spawning session {} inside process sandbox",
            session_id
        );
        start_resume_services().await;
        match sandbox_spawn(&cmd, session_id, &checkout_host_path, rows, cols) {
            Ok(process) => process,
            Err(error) => {
                adapter.on_process_terminated(session_id);
                emit_provider_error(app, session_id, provider, &error);
                return Err(error);
            }
        }
    } else {
        let pair = open_pty_pair(rows, cols)?;
        start_resume_services().await;
        let child = match spawn_child(&pair, cmd) {
            Ok(child) => child,
            Err(error) => {
                adapter.on_process_terminated(session_id);
                emit_provider_error(app, session_id, provider, &error);
                return Err(error);
            }
        };
        (child, pair.master)
    };

    tracing::info!("launch_process: process spawned successfully");
    timer.checkpoint("after_pty_spawn");

    // Contain the whole process tree in a Job Object straight away, before the
    // shell launches the agent CLI — so any process the agent later detaches
    // (e.g. a dev server it backgrounds) is still killed on close, even when its
    // parent has exited and `taskkill /T` could no longer reach it.
    let job = child
        .process_id()
        .and_then(crate::process_util::JobHandle::contain);
    if job.is_none() {
        tracing::warn!(
            "launch_process: could not contain session {} in a Job Object; \
             close will fall back to taskkill (detached children may survive)",
            session_id
        );
    }

    // Clone the PTY reader/writer. Registry insert belongs to streams.
    let reader = match master.try_clone_reader() {
        Ok(reader) => reader,
        Err(error) => {
            adapter.on_process_terminated(session_id);
            return Err(error.to_string());
        }
    };
    let writer = match master.take_writer() {
        Ok(writer) => writer,
        Err(error) => {
            adapter.on_process_terminated(session_id);
            return Err(error.to_string());
        }
    };

    Ok(LaunchedProcess {
        session_id,
        provider,
        rows,
        cols,
        session_id_mode,
        resolved,
        mesh_id: registry_mesh_id,
        child,
        master,
        reader,
        writer,
        job,
        launch_prompt,
    })
}

/// Application default as seen by the resolver when the node carries a
/// frozen (persisted) resolved configuration (issue #2151, review round
/// 1). A frozen node drops the live model/effort defaults so the saved
/// values win — but permission mode has no saved slot (it is kept out of
/// every frozen artifact on purpose), so the live per-harness Settings
/// default still applies to the next spawn. Without this carve-out a
/// frozen node would silently keep launching unattended after the person
/// switched the harness to prompt mode. The option scoping (a Proxied row
/// never inherits a native model, #2038) already happened in
/// `preferences::harness_default_for`; this only widens the carve-out to
/// `permission_mode`.
fn frozen_application_default(
    app_default: Option<&crate::preferences::HarnessConfigValue>,
    frozen: bool,
) -> Option<crate::preferences::HarnessConfigValue> {
    match (app_default, frozen) {
        (Some(default), true) => Some(crate::preferences::HarnessConfigValue {
            model: None,
            effort: None,
            permission_mode: default.permission_mode.clone(),
            display_mode: default.display_mode.clone(),
            // A frozen plan carries its own agent (issue #2716); the live
            // app default must not override the saved value on resume.
            agent: None,
        }),
        (Some(default), false) => Some(default.clone()),
        (None, _) => None,
    }
}

#[cfg(test)]
// allow-test-in-production: this frozen-application-default suite predates the sibling-test-file rule for spawn/launch.rs. Moving it into spawn/launch_tests.rs (which already holds launch_carries_prompt) is out of scope for the agent-selection slice; the agent field additions are mechanical.
mod tests {
    use super::*;

    /// Issue #2151 review round 1: the frozen carve-out. A frozen node
    /// keeps the live permission default (no saved slot exists) while
    /// the saved model/effort win.
    #[test]
    fn frozen_node_keeps_live_permission_default() {
        let live = crate::preferences::HarnessConfigValue {
            model: Some("opus-4".into()),
            effort: Some("high".into()),
            permission_mode: Some("prompt".into()),
            agent: None,
            display_mode: None,
        };
        let carved = frozen_application_default(Some(&live), true).expect("kept");
        assert_eq!(carved.model, None);
        assert_eq!(carved.effort, None);
        assert_eq!(carved.permission_mode.as_deref(), Some("prompt"));
    }

    #[test]
    fn frozen_node_keeps_live_display_default() {
        let live = crate::preferences::HarnessConfigValue {
            model: Some("opus-4".into()),
            display_mode: Some("inline".into()),
            ..Default::default()
        };
        let carved = frozen_application_default(Some(&live), true).expect("kept");
        assert_eq!(carved.model, None);
        assert_eq!(carved.display_mode.as_deref(), Some("inline"));
    }

    #[test]
    fn unfrozen_node_passes_application_default_through() {
        let live = crate::preferences::HarnessConfigValue {
            model: Some("opus-4".into()),
            effort: Some("high".into()),
            permission_mode: Some("prompt".into()),
            agent: None,
            display_mode: None,
        };
        let passed = frozen_application_default(Some(&live), false).expect("kept");
        assert_eq!(passed.model.as_deref(), Some("opus-4"));
        assert_eq!(passed.effort.as_deref(), Some("high"));
        assert_eq!(passed.permission_mode.as_deref(), Some("prompt"));
    }

    #[test]
    fn absent_default_stays_absent_when_frozen() {
        assert!(frozen_application_default(None, true).is_none());
        assert!(frozen_application_default(None, false).is_none());
    }

    /// Issue #2038 end-to-end pin for this seam: a Proxied Spawn Option
    /// whose node carries **no** frozen configuration must reach the
    /// resolver with an empty application layer. `resolve_spawn_config`
    /// alone cannot prove that (its input is already scoped), so this
    /// drives the same two steps `launch_process` does — read the
    /// default for the option, then apply the frozen carve-out — and
    /// asserts the native Codex model never reaches a MiniMax route.
    /// An empty model is what lets `build_spawn_command_prepared`'s
    /// `CodexProxy` fold supply the route's own model instead.
    #[test]
    fn proxied_spawn_without_a_frozen_config_carries_no_native_model() {
        let mut prefs = crate::preferences::AppPreferences::default();
        prefs.harness_defaults.insert(
            "codex".into(),
            crate::preferences::HarnessConfigValue {
                model: Some("gpt-5.1-codex".into()),
                effort: Some("high".into()),
                permission_mode: None,
                agent: None,
                display_mode: None,
            },
        );
        let app_default =
            crate::preferences::harness_default_for(&prefs, &SpawnOptionId::from("codex:minimax"));
        let resolved = resolve_spawn_config(
            Provider::Codex,
            None,
            None,
            None,
            frozen_application_default(app_default.as_ref(), false).as_ref(),
            None,
        );
        assert_eq!(resolved.model, None);
        assert_eq!(resolved.effort, None);
    }

    /// The other half of the same seam: a native Spawn Option still reads
    /// the harness application default, so the shared reader cannot fix
    /// the leak by dropping the layer entirely.
    #[test]
    fn native_spawn_still_reads_the_harness_application_default() {
        let mut prefs = crate::preferences::AppPreferences::default();
        prefs.harness_defaults.insert(
            "codex".into(),
            crate::preferences::HarnessConfigValue {
                model: Some("gpt-5.1-codex".into()),
                effort: Some("high".into()),
                permission_mode: None,
                agent: None,
                display_mode: None,
            },
        );
        let app_default =
            crate::preferences::harness_default_for(&prefs, &SpawnOptionId::from("codex"));
        let resolved = resolve_spawn_config(
            Provider::Codex,
            None,
            None,
            None,
            frozen_application_default(app_default.as_ref(), false).as_ref(),
            None,
        );
        assert_eq!(resolved.model.as_deref(), Some("gpt-5.1-codex"));
        assert_eq!(resolved.effort.as_deref(), Some("high"));
    }
}
