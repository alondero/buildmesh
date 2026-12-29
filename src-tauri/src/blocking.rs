//! Runtime boundary for synchronous work used by async commands and services.
//!
//! Both helpers below also carry an isolated *test* database across the hop:
//! such a database is a `thread_local!` install, so it does not follow work off
//! onto a pool thread — a route handler driven by a test would otherwise
//! resolve the process-global `OnceCell` instead, and either panic as
//! uninitialized or read another test's rows. The shipped binary has no
//! isolated install to capture, so the capture is a no-op in production.

use crossbeam_channel::{Receiver, Sender};
use std::panic::{catch_unwind, AssertUnwindSafe};
use std::sync::LazyLock;
use std::time::Instant;

/// What [`capture_test_db`] carries across the offload hop. In production it is
/// the unit type; under `cfg(test)` it is the movable database handle.
#[cfg(test)]
type CapturedTestDb = Option<crate::db::test_support::IsolatedDbHandle>;
#[cfg(not(test))]
type CapturedTestDb = Option<()>;

/// What keeps the pool thread's install alive for the closure's duration.
/// Dropping it uninstalls the database, so it must be bound, never discarded.
#[cfg(test)]
type AdoptedTestDb = Option<crate::db::test_support::IsolatedDbGuard>;
#[cfg(not(test))]
type AdoptedTestDb = Option<()>;

/// Name this thread's isolated database, if it has one.
///
/// Evaluated on the **submitting** thread: the pool thread the closure lands on
/// is exactly the place that has no install to find.
#[cfg(test)]
fn capture_test_db() -> CapturedTestDb {
    crate::db::test_support::installed_handle()
}

#[cfg(not(test))]
fn capture_test_db() -> CapturedTestDb {
    None
}

/// Install the captured handle on the pool thread.
#[cfg(test)]
fn adopt_test_db(handle: CapturedTestDb) -> AdoptedTestDb {
    // The returned guard is what holds the install; callers bind it so it
    // lives exactly as long as the offloaded work.
    Some(crate::db::test_support::adopt(&handle?))
}

#[cfg(not(test))]
fn adopt_test_db(_handle: CapturedTestDb) -> AdoptedTestDb {
    None
}

const GIT_WORKERS: usize = 4;
const NETWORK_WORKERS: usize = 4;
const CONTROL_WORKERS: usize = 2;

type LaneJob = Box<dyn FnOnce() + Send>;

struct Lane {
    sender: Sender<LaneJob>,
}

impl Lane {
    fn new(name: &'static str, workers: usize) -> Self {
        let (sender, receiver) = crossbeam_channel::unbounded::<LaneJob>();
        for worker in 0..workers {
            let receiver: Receiver<LaneJob> = receiver.clone();
            std::thread::Builder::new()
                .name(format!("buildmesh-{name}-{worker}"))
                .spawn(move || {
                    while let Ok(job) = receiver.recv() {
                        job();
                    }
                })
                .unwrap_or_else(|error| panic!("failed to spawn {name} blocking worker: {error}"));
        }
        Self { sender }
    }
}

static GIT_LANE: LazyLock<Lane> = LazyLock::new(|| Lane::new("git-ipc", GIT_WORKERS));
static CONTROL_LANE: LazyLock<Lane> = LazyLock::new(|| Lane::new("control-ipc", CONTROL_WORKERS));
static NETWORK_LANE: LazyLock<Lane> = LazyLock::new(|| Lane::new("network-ipc", NETWORK_WORKERS));

#[derive(Clone, Copy)]
enum BlockingLane {
    Git,
    Network,
    Control,
    General,
}

impl BlockingLane {
    fn metrics_name(self) -> &'static str {
        match self {
            Self::Git => "git",
            Self::Network => "network",
            Self::Control => "control",
            Self::General => "general",
        }
    }
}

fn lane_for(label: &str) -> BlockingLane {
    if label == "write_to_agent_signal" {
        return BlockingLane::Control;
    }
    if matches!(
        label,
        "check_gh_auth"
            | "companion_issue_thread"
            | "companion_issues"
            | "companion_open_issues"
            | "companion_pull_thread"
            | "companion_pulls"
            | "companion_update_issue"
            | "coordinator_github"
            | "create_pr_for_node_source"
            | "get_mesh_git_static"
            | "get_open_pr_for_node"
            | "get_pr_files"
            | "get_pr_mergeability"
            | "get_prs_mergeability"
            | "get_repo_issues"
            | "get_repo_labels"
            | "get_repo_open_counts"
            | "get_repo_pulls"
            | "http_list_pulls"
            | "merge_pr"
            | "set_issue_label"
    ) {
        return BlockingLane::Network;
    }
    if matches!(
        label,
        "clone_mesh_repo"
            | "clone_temporary_mesh"
            | "companion_create_node"
            | "companion_node_changes"
            | "companion_node_overlap"
            | "coordinator_git"
            | "cross_runtime_git"
            | "delete_branches"
            | "delete_worktrees"
            | "create_agent_node"
            | "create_mesh"
            | "create_temporary_mesh"
            | "create_test_mesh"
            | "delete_agent_node"
            | "delete_mesh"
            | "diff_file_against_head"
            | "diff_files"
            | "diff_node_against_base"
            | "diff_node_counts_against_base"
            | "diff_node_file_against_base"
            | "free_base_branch"
            | "get_current_branch"
            | "get_default_branch"
            | "get_git_branch_status"
            | "get_git_prune_info"
            | "get_git_status"
            | "get_git_summary"
            | "get_temporary_clone_close_safety"
            | "get_worktree_close_safety"
            | "get_worktree_delete_checks"
            | "get_changed_worktrees"
            | "get_github_url_for_mesh"
            | "get_mesh_git_state_batch"
            | "get_mesh_health"
            | "get_mesh_overlap_pair_conflict"
            | "get_mesh_overlap_report"
            | "get_node_run_record"
            | "get_open_pr_remote_state_for_node"
            | "git_sync"
            | "drain_pending_removals"
            | "http_create_node"
            | "http_spawn_issue"
            | "http_spawn_pull_request"
            | "import_discovered_agent_node"
            | "node_changed_files"
            | "node_changed_summary"
            | "prune_remote_tracking"
            | "restore_mesh_to_base"
            | "retry_worktree_cleanup"
            | "spawn_issue_agent_mesh"
            | "spawn_new_agent_impl_create"
            | "revert_file"
            | "stage_file"
    ) {
        BlockingLane::Git
    } else {
        BlockingLane::General
    }
}

fn spawn_lane<T, E, F>(
    lane: &'static Lane,
    lane_name: &'static str,
    label: &'static str,
    f: F,
) -> tokio::sync::oneshot::Receiver<Result<T, E>>
where
    F: FnOnce() -> Result<T, E> + Send + 'static,
    T: Send + 'static,
    E: Send + 'static,
{
    let handle = capture_test_db();
    let (done, receiver) = tokio::sync::oneshot::channel();
    let queued_at = Instant::now();
    let job = Box::new(move || {
        let started_at = Instant::now();
        let queue_ms = queued_at.elapsed().as_secs_f64() * 1000.0;
        let result = catch_unwind(AssertUnwindSafe(move || {
            let _adopted = adopt_test_db(handle);
            f()
        }));
        let execute_ms = started_at.elapsed().as_secs_f64() * 1000.0;
        crate::diagnostics::ipc::record_blocking_sample(label, lane_name, queue_ms, execute_ms);
        match result {
            Ok(result) => {
                let _ = done.send(result);
            }
            Err(panic) => {
                let panic = panic
                    .downcast_ref::<&str>()
                    .map(|message| (*message).to_string())
                    .or_else(|| panic.downcast_ref::<String>().cloned())
                    .unwrap_or_else(|| "unknown panic".to_string());
                tracing::error!(
                    "blocking task panicked: label={} lane={} panic={}",
                    label,
                    lane_name,
                    panic
                );
                drop(done);
            }
        }
    });
    if lane.sender.send(job).is_err() {
        drop(receiver);
        unreachable!("blocking lane workers are never dropped");
    }
    receiver
}

/// Run a synchronous operation on Tauri's blocking pool while preserving the
/// string error contract used by command and background-service boundaries.
pub(crate) async fn run_blocking<T, F>(label: &'static str, f: F) -> Result<T, String>
where
    F: FnOnce() -> Result<T, String> + Send + 'static,
    T: Send + 'static,
{
    match lane_for(label) {
        BlockingLane::Git => spawn_lane(&GIT_LANE, BlockingLane::Git.metrics_name(), label, f)
            .await
            .map_err(|error| format!("{label} task failed: {error}"))?,
        BlockingLane::Network => spawn_lane(
            &NETWORK_LANE,
            BlockingLane::Network.metrics_name(),
            label,
            f,
        )
        .await
        .map_err(|error| format!("{label} task failed: {error}"))?,
        BlockingLane::Control => spawn_lane(
            &CONTROL_LANE,
            BlockingLane::Control.metrics_name(),
            label,
            f,
        )
        .await
        .map_err(|error| format!("{label} task failed: {error}"))?,
        BlockingLane::General => {
            let handle = capture_test_db();
            tauri::async_runtime::spawn_blocking(move || {
                let _adopted = adopt_test_db(handle);
                f()
            })
            .await
            .map_err(|error| format!("{label} task failed: {error}"))?
        }
    }
}

/// Same pool, but the caller keeps its own error type.
///
/// [`run_blocking`] flattens everything to `String`, which is right for Tauri
/// command boundaries but destroys information the HTTP routes need: the
/// create-PR path carries `PrSourceError`, whose variants map to distinct
/// statuses, and collapsing it to text is how a validation failure once
/// answered 403 and logged the mobile user out (#2190 review).
///
/// Kept separate rather than generalising [`run_blocking`] over `E`: an
/// inferred error type breaks call sites whose closures return a bare
/// `Result<T, _>`, and changing those is unrelated churn.
///
/// `E: From<String>` is what lets an offload failure rejoin the caller's error
/// vocabulary instead of being string-matched — the mechanism issue #2330
/// depends on to keep "the blocking task failed" distinguishable from "the
/// query returned no rows".
pub(crate) async fn run_blocking_typed<T, E, F>(label: &'static str, f: F) -> Result<T, E>
where
    F: FnOnce() -> Result<T, E> + Send + 'static,
    T: Send + 'static,
    E: Send + 'static + From<String>,
{
    let outcome = match lane_for(label) {
        BlockingLane::Git => {
            spawn_lane(&GIT_LANE, BlockingLane::Git.metrics_name(), label, f).await
        }
        BlockingLane::Network => {
            spawn_lane(
                &NETWORK_LANE,
                BlockingLane::Network.metrics_name(),
                label,
                f,
            )
            .await
        }
        BlockingLane::Control => {
            spawn_lane(
                &CONTROL_LANE,
                BlockingLane::Control.metrics_name(),
                label,
                f,
            )
            .await
        }
        BlockingLane::General => {
            let handle = capture_test_db();
            match tauri::async_runtime::spawn_blocking(move || {
                let _adopted = adopt_test_db(handle);
                f()
            })
            .await
            {
                Ok(result) => return result,
                Err(error) => return Err(E::from(format!("{label} task failed: {error}"))),
            }
        }
    };
    match outcome {
        Ok(result) => result,
        Err(error) => Err(E::from(format!("{label} task failed: {error}"))),
    }
}

#[cfg(test)]
mod tests {
    //! The offload seam itself. Without this, a route test's private database
    //! stays on the test thread while the handler's query runs on a pool
    //! thread and resolves something else entirely — which is how a "broken
    //! query" test can silently pass by reading the wrong database.
    use super::*;

    #[tokio::test]
    async fn an_isolated_database_follows_the_work_onto_the_blocking_pool() {
        let _db = crate::db::test_support::isolated();
        crate::db::create_mesh("offloaded", "/tmp/bm-offload").unwrap();
        let observed = run_blocking("test_offload", || {
            Ok(crate::db::list_meshes()
                .map(|meshes| meshes.len())
                .unwrap_or(0))
        })
        .await;
        assert_eq!(
            observed.unwrap(),
            1,
            "the pool thread must resolve the test's own database"
        );
    }

    #[tokio::test]
    async fn an_offload_failure_carries_its_label_into_the_callers_error_type() {
        // `run_blocking_typed` gives the caller `E: From<String>`, so the task
        // failure is folded into the caller's vocabulary with its label intact
        // rather than scraped out of an opaque string at the call site.
        let outcome: Result<(), crate::read_outcome::Unavailable> =
            run_blocking_typed("test_label", || -> Result<(), _> { Ok(()) }).await;
        assert_eq!(outcome, Ok(()));

        let converted =
            crate::read_outcome::Unavailable::from("test_label task failed: cancelled".to_string());
        assert!(matches!(
            converted,
            crate::read_outcome::Unavailable::Read(_)
        ));
        assert_ne!(converted, crate::read_outcome::Unavailable::Absent);
    }
}

#[cfg(test)]
mod lane_tests;
