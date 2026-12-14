//! Provision-workspace phase of Agent Node spawn.
//!
//! Fetches the mesh / PR head, cuts or adopts the worktree, sanitizes the
//! gitlink, then runs provider preflight and workspace-trust / attention-hook
//! provisioning. Command construction stays in `command`; process sandboxing
//! stays in `process`.

use super::reader::SpawnTimer;
use super::wire::{emit_provider_error, emit_provider_warning};
use super::{MeshSyncOutcome, MeshSyncWarningPayload};
use crate::agent::session_lifecycle::SessionLifecycleSink as _;
use crate::diagnostics::ipc::IpcEmitter;
use crate::env;
use crate::git::worktree::provision::{
    fork_remote_alias, locked_fetch_pr_head, provision_for_spawn, read_origin_ref_sha,
    ProvisionHooks, SpawnContext, SpawnSource, WarmPoolSink,
};
use crate::models::{AgentNode, EnvType, Provider};

/// Git/workspace inputs for this phase. Launch knobs (PTY size, prefill,
/// cascade overrides) stay on [`super::launch::LaunchParams`].
pub(super) struct WorkspaceToProvision {
    pub session_id: i64,
    pub provider: Provider,
    pub node: AgentNode,
    pub use_worktree: bool,
    pub worktree_mode: String,
    pub base_ref: String,
    /// The pool's claim handle for this spawn (issue #2533). The provisioner
    /// reaches the pre-spawn pool through it — the consumer-owned
    /// `WarmClaim` seam — so `git/worktree` names no service module (a
    /// `grep -rn 'services::' src-tauri/src/git/` returns no matches).
    /// The claimed entry travels inside it.
    pub warm_claim: Box<dyn crate::git::worktree::warm::WarmClaim>,
    pub pool_was_drained_by_this_spawn: bool,
    pub spawn_worktree_name: Option<String>,
    pub resolved: crate::env::ResolvedPath,
}

/// Disk/runtime state after fetch, worktree provision, and provider
/// preflight. Command-construction knobs are not here — the orchestrator
/// passes [`super::launch::LaunchParams`] alongside this to launch.
pub(super) struct ProvisionedWorkspace {
    pub session_id: i64,
    pub provider: Provider,
    pub resolved: crate::env::ResolvedPath,
    pub routing: crate::agent::launch_routing::PreparedLaunchRouting,
    pub checkout_host_path: String,
    pub worktree_variables: Vec<crate::models::ResolvedWorktreeVariable>,
}

pub(super) fn should_prepare_muse_context(
    provider: Provider,
    filesystem_env: EnvType,
    runtime_env: EnvType,
) -> bool {
    // Both the WSL guest and the native Windows binary (Muse 1.3.0+)
    // traverse `.agents/skills` as a directory at startup. A Windows
    // checkout with `core.symlinks=false` leaves pointer files there,
    // which fail as ENOTDIR under WSL and os error 267 natively.
    cfg!(target_os = "windows")
        && provider == Provider::Muse
        && filesystem_env != EnvType::Wsl
        && matches!(runtime_env, EnvType::Wsl | EnvType::Windows)
}

/// Run the two provider-owned launch prerequisites in order while preserving
/// independent failures. Hook provisioning must still run when trust setup
/// reports an error, and a provider without attention hooks should not invoke
/// its hook seam. The caller supplies this synchronous body to the blocking
/// pool because adapters may inspect or mutate files and invoke WSL.
pub(super) fn run_provider_provisioning<Trust, Hooks>(
    ensure_trusted: Trust,
    provision_hooks: Hooks,
    needs_attention_hook: bool,
) -> (Result<(), String>, Result<(), String>)
where
    Trust: FnOnce() -> Result<(), String>,
    Hooks: FnOnce() -> Result<(), String>,
{
    let trust = ensure_trusted();
    let hooks = if needs_attention_hook {
        provision_hooks()
    } else {
        Ok(())
    };
    (trust, hooks)
}

/// Map an `crate::git::sync::fetch_origin` outcome to either a silent `tracing` log
/// or a `mesh-sync-warning` Tauri event. The frontend's `App.tsx`
/// listens for the event and shows a non-fatal warning toast.
///
/// Per issue #213:
/// - `FetchedButDirty`, `SkippedNoRemote`, `UpToDate`, `Synced` are silent.
/// - `FetchedButDiverged`, `FetchFailed`, `RepoUnusable` emit a
///   warning so the user knows the spawn fell back to local HEAD.
///
/// Spawn proceeds either way; the event is purely informational.
pub(super) fn emit_sync_outcome_event(
    app: &tauri::AppHandle,
    session_id: i64,
    mesh_path: &str,
    outcome: Result<crate::git::sync::FetchOutcome, crate::git::sync::FetchError>,
) {
    let payload = match outcome {
        Ok(crate::git::sync::FetchOutcome::FetchedButDirty {
            new_commits,
            blocking_paths,
        }) => {
            // Silent, like Synced/UpToDate: the fetch reached the remote and
            // advanced the tracking refs the worktree is cut from — the new
            // node IS fresh. Only the parent checkout's fast-forward was
            // skipped, because a local change sits at a path the incoming
            // commits rewrite (ADR 0033; unrelated edits and untracked files
            // no longer block).
            let blockers = if blocking_paths.is_empty() {
                "<unknown>".to_string()
            } else {
                blocking_paths.join(", ")
            };
            tracing::info!(
                "provision_workspace: auto-sync fetched {} commit(s) but skipped the pull \
                 (local changes would be overwritten at: {}) for session {}",
                new_commits,
                blockers,
                session_id
            );
            return;
        }
        Ok(crate::git::sync::FetchOutcome::SkippedNoRemote) => {
            tracing::info!(
                "provision_workspace: auto-sync skipped (no origin) for session {}",
                session_id
            );
            return;
        }
        Ok(crate::git::sync::FetchOutcome::UpToDate)
        | Ok(crate::git::sync::FetchOutcome::NoUpstream)
        | Ok(crate::git::sync::FetchOutcome::ComparisonFailed { .. }) => {
            tracing::info!(
                "provision_workspace: auto-sync up-to-date or unverified for session {}",
                session_id
            );
            return;
        }
        Ok(crate::git::sync::FetchOutcome::Synced { new_commits }) => {
            tracing::info!(
                "provision_workspace: auto-sync pulled {} commit(s) for session {}",
                new_commits,
                session_id
            );
            return;
        }
        Ok(crate::git::sync::FetchOutcome::FetchedButDiverged {
            new_commits,
            reason,
        }) => {
            // Diverged is informational, not an error — the fetch
            // succeeded, the new commits are visible locally, we just
            // can't auto-apply them without a real merge. The user
            // should know so they can decide whether to `git pull`
            // themselves or rebase.
            let message = format!(
                "Fetched {} new commit(s) from origin, but local history has diverged ({}). Spawning from local HEAD — pull manually to sync.",
                new_commits, reason
            );
            tracing::warn!("provision_workspace: {}", message);
            Some(MeshSyncWarningPayload {
                node_id: session_id,
                mesh_path: mesh_path.to_string(),
                outcome: MeshSyncOutcome::Diverged,
                new_commits: Some(new_commits),
                pr_number: None,
                head_ref: None,
                expected_sha: None,
                actual_sha: None,
                fallback_base_ref: None,
                head_repo_owner: None,
                head_repo_clone_url: None,
                message,
            })
        }
        Err(crate::git::sync::FetchError::RepoUnusable { reason, .. }) => {
            let message = format!(
                "Couldn't auto-sync the mesh — repository is unusable: {}. Spawning from local HEAD instead.",
                reason
            );
            tracing::warn!("provision_workspace: {}", message);
            Some(MeshSyncWarningPayload {
                node_id: session_id,
                mesh_path: mesh_path.to_string(),
                outcome: MeshSyncOutcome::RepoUnusable,
                new_commits: None,
                pr_number: None,
                head_ref: None,
                expected_sha: None,
                actual_sha: None,
                fallback_base_ref: None,
                head_repo_owner: None,
                head_repo_clone_url: None,
                message,
            })
        }
        Err(crate::git::sync::FetchError::FetchFailed(reason))
        | Err(crate::git::sync::FetchError::Busy(reason)) => {
            // The most common case: network down. We don't try to
            // distinguish "no network" from "auth failure" — both look
            // the same to `git fetch`. The user knows whether they
            // have connectivity; we just tell them we couldn't sync.
            let message = if reason.is_empty() {
                "Couldn't auto-sync the mesh (fetch failed). Spawning from local HEAD instead."
                    .to_string()
            } else {
                format!(
                    "Couldn't auto-sync the mesh ({}). Spawning from local HEAD instead.",
                    reason
                )
            };
            tracing::warn!("provision_workspace: {}", message);
            Some(MeshSyncWarningPayload {
                node_id: session_id,
                mesh_path: mesh_path.to_string(),
                outcome: MeshSyncOutcome::FetchFailed,
                new_commits: None,
                pr_number: None,
                head_ref: None,
                expected_sha: None,
                actual_sha: None,
                fallback_base_ref: None,
                head_repo_owner: None,
                head_repo_clone_url: None,
                message,
            })
        }
    };
    if let Some(payload) = payload {
        let _ = app.emit_ipc("mesh-sync-warning", payload);
    }
}

// The worktree-provision helpers — `fetch_single_ref`, `locked_fetch_pr_head`,
// `fork_remote_alias`, `fetch_fork_head`, `read_origin_ref_sha`,
// `upgrade_warm_to_mode`, `adopt_warm_worktree_by_move`,
// `checkout_worktree_to_base`, `run_git_checkout` — live in
// `crate::git::worktree::provision` (ADR 0007 consolidation, issue #677, plus
// #698's `locked_fetch_pr_head` wrapper).

/// Fetch, cut or adopt the worktree, then run provider preflight and
/// workspace-trust / attention-hook provisioning.
///
/// Failures return `Err` to the orchestrator. This phase must not emit
/// `node-spawn-failed` or write session-lifecycle Error — `spawn_with_intent`
/// is the sole owner of those so Resume can call `on_resume_failed`.
pub(super) async fn provision_workspace(
    app: &tauri::AppHandle,
    workspace: WorkspaceToProvision,
    timer: &SpawnTimer,
) -> Result<ProvisionedWorkspace, String> {
    let WorkspaceToProvision {
        session_id,
        provider,
        node,
        use_worktree,
        worktree_mode,
        base_ref,
        warm_claim,
        pool_was_drained_by_this_spawn,
        spawn_worktree_name,
        resolved,
    } = workspace;
    let adapter = provider.adapter();
    let spawn_recency_path = node.path.clone();
    if let Err(error) = crate::blocking::run_blocking("fetch_freshness", move || {
        crate::git::fetch_freshness::note_spawn(&spawn_recency_path);
        Ok::<(), String>(())
    })
    .await
    {
        tracing::warn!(
            "provision_workspace: failed to record spawn recency: {}",
            error
        );
    }

    // Set true when the spawn-time fetch advances the mesh's base ref, so the
    // single post-spawn pool-maintenance task at the end runs the ref-freshness
    // pass (issue #613 AC3). Carried to the end rather than firing its own
    // thread here so refresh + refill share ONE fill-lock acquisition and can
    // never lose a lock race to each other (issue #613 review).
    let mut ref_advanced_for_pool = false;

    // Issue #1752: resolve provider routing CONCURRENTLY with the git work
    // below (auto-sync fetch → worktree create/adopt → sanitize → Muse
    // context). Routing reads only the resolved paths plus the
    // preferences/DB snapshot — it never touches the worktree — so it is a
    // genuinely independent provision step. Overlapping it hides its cost (a
    // cold preferences walk, or a Codex pairing verification) behind the git
    // checkout instead of appending it after, and the join further down
    // keeps the launch ordering intact (routing is resolved before the
    // attention hooks and command build that consume it).
    //
    // The task is detached if `provision_for_spawn` fails below: a failed
    // spawn returns early and drops the handle, but the blocking closure runs
    // to completion. That is safe — the routing closure's only side effects
    // are idempotent (a Codex proxy profile materialisation) and it holds no
    // lock across them.
    let routing_harness_id = node.provider.clone();
    let routing_resolved = env::node_working_path(&node);
    let routing_task = tauri::async_runtime::spawn_blocking(move || {
        if let Some(plan) = crate::db::node_spawn_configuration(session_id, &routing_harness_id)?
            .and_then(|c| c.resolved)
        {
            return crate::agent::launch_routing::prepare_snapshot(&plan, &routing_resolved);
        }
        crate::agent::launch_routing::prepare(&routing_harness_id, provider, &routing_resolved)
    });
    timer.checkpoint("routing_started");

    // Auto-sync (issue #213) + PR-head-fetch (#420/#443) + worktree_base_ref
    // resolution only run when the host path doesn't exist yet — for resume /
    // handover / re-spawn the existing worktree's tree IS the agent's starting
    // point and re-syncing would churn refs unnecessarily. Root Nodes
    // (`use_worktree = false`) skip both auto-sync and the PR-head-fetch by
    // virtue of `spawn_worktree_name` being None.
    let host_path_exists = std::path::Path::new(&resolved.host_path).exists();
    let worktree_base_ref = if spawn_worktree_name.is_some() {
        if !host_path_exists {
            let freshness_path = node.path.clone();
            let since_fetch = crate::blocking::run_blocking("fetch_freshness", move || {
                Ok(crate::git::fetch_freshness::time_since_success(
                    &freshness_path,
                ))
            })
            .await?;
            if crate::git::fetch_freshness::is_fresh_enough(
                since_fetch,
                crate::git::fetch_freshness::SPAWN_FETCH_TTL,
            ) {
                tracing::info!(
                    "provision_workspace: skipping auto-sync for session {} — mesh {} was synced {}s ago (< TTL)",
                    session_id,
                    node.path,
                    since_fetch.as_secs()
                );
                timer.checkpoint("fetch_origin_skipped_fresh");
            } else {
                let root = node.path.clone();
                let base_ref_owned = base_ref.to_string();
                timer.checkpoint("before_fetch_origin");
                let sync_result = crate::git::sync::locked_fetch_origin(root, base_ref_owned).await;
                timer.checkpoint("after_fetch_origin");
                ref_advanced_for_pool = sync_result
                    .as_ref()
                    .map(|o| o.advanced_ref())
                    .unwrap_or(false);
                emit_sync_outcome_event(app, session_id, &node.path, sync_result);
            }

            if node.source_pr.is_some() {
                let head_ref_owned = node.branch.clone();
                let root = node.path.clone();
                let fork_owner_owned = node.head_repo_owner.clone();
                let fork_url_owned = node.head_repo_clone_url.clone();
                timer.checkpoint("before_fetch_pr_head");
                let fetch_ok = tokio::task::spawn_blocking(move || {
                    locked_fetch_pr_head(
                        &root,
                        &head_ref_owned,
                        fork_owner_owned.as_deref(),
                        fork_url_owned.as_deref(),
                    )
                })
                .await
                .unwrap_or_else(|e| {
                    tracing::warn!("provision_workspace: fetch task panicked: {}", e);
                    false
                });
                timer.checkpoint("after_fetch_pr_head");
                if fetch_ok {
                    let remote_name = match node.head_repo_owner.as_deref() {
                        Some(owner) => fork_remote_alias(owner),
                        None => "origin".to_string(),
                    };
                    let remote_ref = format!("{}/{}", remote_name, node.branch);

                    let root_for_sha = node.path.clone();
                    let head_ref_for_sha = remote_ref.clone();
                    let expected_sha = node.source_pr_pinned_sha.clone();
                    let actual_sha = tokio::task::spawn_blocking(move || {
                        read_origin_ref_sha(&root_for_sha, &head_ref_for_sha)
                    })
                    .await
                    .unwrap_or_else(|e| {
                        tracing::warn!(
                            "provision_workspace: read_origin_ref_sha task panicked: {}",
                            e
                        );
                        None
                    });
                    if let (Some(expected), Some(actual)) =
                        (expected_sha.as_deref(), actual_sha.as_deref())
                    {
                        if expected != actual {
                            let pr_number = node.source_pr.unwrap_or(-1);
                            let head_ref = node.branch.clone();
                            let message = format!(
                                "PR #{} was force-pushed or rebased after you clicked Spawn                                  (expected {}, now {} on {}). Spawning on the new tip —                                  re-spawn to pin to a fresh SHA.",
                                pr_number, expected, actual, remote_ref,
                            );
                            tracing::warn!(
                                "provision_workspace: {} (node {})",
                                message,
                                session_id,
                            );
                            let _ = app.emit_ipc(
                                "mesh-sync-warning",
                                MeshSyncWarningPayload {
                                    node_id: session_id,
                                    mesh_path: node.path.clone(),
                                    outcome: MeshSyncOutcome::PrShaDrift,
                                    new_commits: None,
                                    pr_number: Some(pr_number),
                                    head_ref: Some(head_ref.clone()),
                                    expected_sha: Some(expected.to_string()),
                                    actual_sha: Some(actual.to_string()),
                                    fallback_base_ref: None,
                                    head_repo_owner: None,
                                    head_repo_clone_url: None,
                                    message,
                                },
                            );
                        }
                    }
                    remote_ref
                } else {
                    let pr_number = node.source_pr.unwrap_or(-1);
                    let head_ref = node.branch.clone();
                    let is_fork = node.head_repo_owner.is_some();
                    let source_label = if is_fork {
                        let alias = node
                            .head_repo_owner
                            .as_deref()
                            .map(fork_remote_alias)
                            .unwrap_or_else(|| "fork".to_string());
                        format!("the fork remote '{}'", alias)
                    } else {
                        "origin".to_string()
                    };
                    let message = format!(
                        "Could not fetch PR #{} head ref '{}' from {};                          spawning from the mesh's base ref '{}' instead.                          The agent may land on stale commits — re-spawn                          when the network is back to retry.",
                        pr_number, head_ref, source_label, base_ref,
                    );
                    tracing::warn!("provision_workspace: {} (node {})", message, session_id,);
                    let mut head_repo_owner_str: Option<String> = None;
                    let mut head_repo_clone_url_str: Option<String> = None;
                    if let (Some(owner), Some(url)) = (
                        node.head_repo_owner.as_deref(),
                        node.head_repo_clone_url.as_deref(),
                    ) {
                        head_repo_owner_str = Some(owner.to_string());
                        head_repo_clone_url_str = Some(url.to_string());
                    }
                    let outcome_enum = if is_fork {
                        MeshSyncOutcome::PrForkUnfetchable
                    } else {
                        MeshSyncOutcome::PrHeadUnfetchable
                    };
                    let _ = app.emit_ipc(
                        "mesh-sync-warning",
                        MeshSyncWarningPayload {
                            node_id: session_id,
                            mesh_path: node.path.clone(),
                            outcome: outcome_enum,
                            new_commits: None,
                            pr_number: Some(pr_number),
                            head_ref: Some(head_ref.clone()),
                            expected_sha: None,
                            actual_sha: None,
                            fallback_base_ref: Some(base_ref.to_string()),
                            head_repo_owner: head_repo_owner_str,
                            head_repo_clone_url: head_repo_clone_url_str,
                            message,
                        },
                    );
                    base_ref.to_string()
                }
            } else {
                base_ref.to_string()
            }
        } else {
            base_ref.to_string()
        }
    } else {
        base_ref.to_string()
    };

    // Provision the Worktree Node via `provision_for_spawn` (issue #677).
    //    CRITICAL CORRECTNESS:
    //    * `ctx.base_ref` is `worktree_base_ref` (post-fetch for PR/Issue,
    //      the mesh base otherwise). Setting this AFTER the PR-head-fetch
    //      block — not the original `base_ref` — is what makes every PR
    //      spawn land on the freshly fetched PR head rather than going
    //      cold. For Resume / Root Node it's `base_ref` (no fetch ran).
    //    * the pool's claim carries the claimed entry into the context
    //      (`warm_claim.entry()`); on a warm failure the provisioner cleans
    //      both possible paths up, forgets the row, and re-cuts cold — all
    //      internally.
    let provision_ctx = SpawnContext {
        node: node.clone(),
        source: SpawnSource::from_node(&node),
        base_ref: worktree_base_ref.clone(),
        worktree_mode: worktree_mode.to_string(),
        use_worktree,
        // The claimed entry travels inside the pool's claim handle (issue
        // #2533) — one carrier for the claim and the row it holds.
        warm_entry: warm_claim.entry().cloned(),
        host_path: resolved.host_path.clone(),
    };

    let provision_hooks = ProvisionHooks {
        ref_advanced_for_pool,
        pool_was_drained_by_this_spawn,
    };
    let provision_sink = WarmPoolSink { warm_claim };
    timer.checkpoint("before_provision");
    let provision_result = tokio::task::spawn_blocking(move || {
        let claimed_setup = provision_ctx
            .warm_entry
            .as_ref()
            .filter(|_| crate::db::is_initialized())
            .and_then(|entry| {
                crate::db::worktree_env::warm_setup_fingerprint(entry.id)
                    .ok()
                    .flatten()
            });
        provision_for_spawn(provision_ctx, &provision_hooks, &provision_sink)
            .map(|outcome| worktree_origin(&outcome, claimed_setup))
    })
    .await
    .unwrap_or_else(|e| Err(format!("provision_for_spawn task panicked: {}", e)));
    timer.checkpoint("after_provision");
    let worktree_origin = match provision_result {
        Ok(origin) => origin,
        Err(e) => {
            tracing::error!("provision_workspace: provision_for_spawn failed: {}", e);
            return Err(e);
        }
    };

    let filesystem_env = crate::env::resolve_raw_path(&resolved.raw_path).env_type;
    let git_paths = resolved.clone();
    timer.checkpoint("before_worktree_sanitize");
    crate::blocking::run_blocking("cross_runtime_git", move || -> Result<(), String> {
        if filesystem_env != git_paths.env_type
            || (cfg!(windows) && git_paths.env_type == crate::models::EnvType::Wsl)
        {
            crate::git::worktree::prepare_cross_runtime_worktree(&git_paths.host_path)?;
        } else if let Err(e) =
            crate::git::worktree::sanitize_git_worktree(&git_paths.host_path, git_paths.env_type)
        {
            tracing::warn!(
                "provision_workspace: failed to sanitize worktree .git file: {}",
                e
            );
        }
        Ok(())
    })
    .await?;
    timer.checkpoint("after_worktree_sanitize");
    let checkout_host_path = resolved.host_path.clone();

    // Git preparation and ownership use the complete checkout; all provider
    // provisioning, hooks and the eventual process launch use the saved cwd.
    let resolved = env::node_working_path(&node);

    timer.checkpoint("before_worktree_environment");
    let environment_node = node.clone();
    let environment_directory = resolved.clone();
    let worktree_variables = crate::blocking::run_blocking("worktree_environment", move || {
        crate::services::worktree_env::prepare_node(
            &environment_node,
            &environment_directory,
            &worktree_origin,
        )
    })
    .await?;
    timer.checkpoint("after_worktree_environment");

    // Muse's WSL and native Windows runtimes scan project rules and skills
    // before the PTY is usable. Windows Git may have checked the tracked
    // symlinks out as plain pointer files, so repair only the exact
    // committed aliases at this launch boundary. This is shared by fresh,
    // resume, root and warm paths.
    if should_prepare_muse_context(provider, filesystem_env, resolved.env_type) {
        let context_path = resolved.host_path.clone();
        crate::blocking::run_blocking("muse_context_links", move || {
            crate::git::ai_context_runtime::prepare_muse_context(&context_path)
        })
        .await?;
    }

    timer.checkpoint("before_provider_preflight");
    // Join the routing resolution started above. It has been running
    // concurrently with the auto-sync fetch, the worktree create/adopt, and
    // the sanitize/Muse steps, so by now it is typically already complete —
    // the join is where its cost would otherwise have been paid serially.
    let routing = match routing_task.await {
        Ok(Ok(routing)) => routing,
        Ok(Err(error)) => {
            if provider == Provider::Codex {
                if let Ok(Some((pairing, _))) =
                    crate::preferences::resolve_stored_pairing_and_account(&node.provider)
                {
                    crate::commands::preferences::schedule_pairing_verification_for_runtime(
                        app.clone(),
                        pairing.harness_id,
                        pairing.provider_id,
                        resolved.env_type,
                    );
                }
            }
            timer.checkpoint("provider_preflight_failed");
            return Err(format!("spawn preflight failed: {error}"));
        }
        Err(join_error) => {
            timer.checkpoint("provider_preflight_failed");
            return Err(format!(
                "prepare_provider_routing task failed: {join_error}"
            ));
        }
    };
    timer.checkpoint("after_provider_preflight");

    // A Codex route whose pairing check is not current still launches. The
    // pairing verification is advisory — it proves a combination worked once,
    // but a routine `codex-cli` npm auto-update invalidates that proof every
    // few days, and refusing to start on an unproven route means the user
    // cannot even try. Warn them about what is uncertain, and re-check the
    // pairing in the background so the next launch finds a current record
    // instead of asking them to re-verify by hand.
    if let Some(follow_up) = routing.verification_follow_up() {
        use crate::agent::launch_routing::VerificationFollowUp;
        match follow_up {
            VerificationFollowUp::WarnAndRecheck {
                provider_id,
                message,
            } => {
                tracing::warn!(
                    session_id,
                    provider = %provider,
                    provider_id,
                    "pairing is not verified for the current inputs; launching anyway and re-checking in the background"
                );
                emit_provider_warning(app, session_id, provider, &provider_id, &message);
                if let Some(identity) = routing.codex_route_identity() {
                    crate::commands::preferences::schedule_pairing_verification_for_runtime(
                        app.clone(),
                        identity.harness_id.to_string(),
                        identity.provider_id.to_string(),
                        identity.runtime,
                    );
                }
            }
            VerificationFollowUp::WarnOnly {
                provider_id,
                message,
            } => {
                tracing::warn!(
                    session_id,
                    provider = %provider,
                    provider_id,
                    "the pairing check failed; launching anyway"
                );
                emit_provider_warning(app, session_id, provider, &provider_id, &message);
            }
        }
    }

    let emit_signal_unavailable = |message: &str| {
        if let Some(app) = crate::http::app_handle() {
            let sink = crate::agent::session_lifecycle::AppSessionLifecycleSink { app };
            let detail = crate::agent::session_lifecycle::HookSignalDetail {
                provider: Some(provider.to_string()),
                message: Some(message.to_string()),
                signal_health: crate::agent::session_lifecycle::SignalHealth::Unavailable,
                ..Default::default()
            };
            let payload = crate::agent::session_lifecycle::LifecycleChangedPayload::new(
                session_id,
                crate::agent::session_lifecycle::LifecycleKind::SignalUnavailable,
                crate::models::SessionStatus::Running,
                &detail,
                message,
            );
            sink.emit_lifecycle_changed(payload);
        }
    };

    timer.checkpoint("before_provider_provisioning");
    let launch_runtime = routing.launch_runtime();
    let provisioning_resolved = resolved.clone();
    let provisioning_runtime = launch_runtime.clone();
    let needs_attention_hook = adapter.descriptor().requires_attention_hook();
    let passive_observer = adapter.descriptor().supports_passive_turn_watcher();
    let provisioning = crate::commands::run_blocking("provider_provisioning", move || {
        Ok(run_provider_provisioning(
            || adapter.ensure_workspace_trusted(&provisioning_resolved, &provisioning_runtime),
            || {
                adapter.provision_attention_hooks(
                    &provisioning_resolved,
                    &provisioning_runtime,
                    session_id,
                )
            },
            needs_attention_hook,
        ))
    })
    .await;
    match provisioning {
        Ok((trust, hooks)) => {
            let trust_ok = trust.is_ok();
            if let Err(e) = trust {
                tracing::warn!(
                    "provision_workspace: workspace trust provisioning failed for session {}: {}",
                    session_id,
                    e
                );
                emit_provider_error(
                    app,
                    session_id,
                    provider,
                    &format!("workspace trust unavailable: {e}"),
                );
            }
            if let Err(e) = hooks {
                tracing::warn!(
                    "provision_workspace: attention hook provisioning failed for session {}: {}",
                    session_id,
                    e
                );
                emit_provider_error(
                    app,
                    session_id,
                    provider,
                    &format!("attention hooks unavailable: {e}"),
                );
                let _ = crate::db::update_agent_node_signal_health(
                    session_id,
                    Some(crate::agent::session_lifecycle::SignalHealth::Unavailable),
                );
                emit_signal_unavailable(&format!("attention hooks unavailable: {e}"));
            } else if trust_ok && (needs_attention_hook || passive_observer) {
                // Installed but not yet proven. This is an expectation, not
                // evidence, so it may only fill an empty column — resuming a
                // session must not erase a delivery it already demonstrated.
                let _ = crate::db::mark_agent_node_signal_unverified(session_id);
            } else {
                let _ = crate::db::update_agent_node_signal_health(
                    session_id,
                    Some(crate::agent::session_lifecycle::SignalHealth::Unavailable),
                );
            }
        }
        Err(error) => {
            tracing::warn!(
                "provision_workspace: provider provisioning task failed for session {}: {}",
                session_id,
                error
            );
            emit_provider_error(
                app,
                session_id,
                provider,
                &format!("provider provisioning unavailable: {error}"),
            );
            if needs_attention_hook {
                let _ = crate::db::update_agent_node_signal_health(
                    session_id,
                    Some(crate::agent::session_lifecycle::SignalHealth::Unavailable),
                );
                emit_signal_unavailable(&format!("provider provisioning unavailable: {error}"));
            }
        }
    }
    timer.checkpoint("after_workspace_trust");

    Ok(ProvisionedWorkspace {
        session_id,
        provider,
        resolved,
        routing,
        checkout_host_path,
        worktree_variables,
    })
}

pub(super) fn worktree_origin(
    outcome: &crate::git::worktree::provision::ProvisionOutcome,
    claimed_setup: Option<String>,
) -> crate::services::worktree_env::WorktreeOrigin {
    use crate::git::worktree::provision::ProvisionOutcome;
    use crate::services::worktree_env::WorktreeOrigin;
    match outcome {
        ProvisionOutcome::Reused { .. } => WorktreeOrigin::Existing,
        ProvisionOutcome::Created { .. } => WorktreeOrigin::Created,
        ProvisionOutcome::Adopted { .. } | ProvisionOutcome::Upgraded { .. } => {
            WorktreeOrigin::Adopted {
                setup_fingerprint: claimed_setup,
            }
        }
    }
}
