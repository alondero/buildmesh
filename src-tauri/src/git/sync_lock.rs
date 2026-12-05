//! Synchronous coordination for fetch, sync and worktree creation.
//!
//! Git discovery resolves a canonical common-directory key before the map lock,
//! so root, subfolder and linked-worktree Meshes share repository coordination.
//! Non-Git paths retain their supplied key. Pool inventory remains per Mesh.
//! Call on blocking threads outside DB connections. Spawn paths use the bounded
//! variant to avoid waiting indefinitely behind manual synchronization.
//!
//! Issue #2969 adds coalescing: for network fetch paths, a caller that finds a
//! sync already in flight for the same repository shares that execution's
//! result instead of queueing a second fetch behind it. The plain
//! `with_mesh_sync_lock` is unchanged for non-fetch callers (worktree
//! creation still serializes by queueing, because two `worktree add`s must
//! not run at once).

use once_cell::sync::Lazy;
use std::collections::HashMap;
use std::panic::{catch_unwind, resume_unwind, AssertUnwindSafe};
use std::sync::{Arc, Condvar, Mutex};

/// Process-global map from repository identity to its sync mutex.
/// Outer `Mutex` only guards map mutation; the inner `Arc<Mutex<()>>` is
/// the actual contention point.
static MESH_LOCKS: Lazy<Mutex<HashMap<String, Arc<Mutex<()>>>>> =
    Lazy::new(|| Mutex::new(HashMap::new()));

/// Per-repository in-flight sync state (issue #2969). The leader runs the
/// fetch; joiners wait on the condvar and read the shared result. The
/// leader publishes the result before it clears `running`, so a waiter that
/// observes `running == false` always sees a `result`.
struct InFlight<R> {
    running: bool,
    /// Set for every joiner that arrived while `running` was true.
    joiner_count: usize,
    result: Option<R>,
}

type InFlightBox = Arc<(Mutex<InFlight<Box<dyn std::any::Any + Send>>>, Condvar)>;

static IN_FLIGHT_SYNCS: Lazy<Mutex<HashMap<String, InFlightBox>>> =
    Lazy::new(|| Mutex::new(HashMap::new()));

fn lock_or_recover<T>(mutex: &Mutex<T>) -> std::sync::MutexGuard<'_, T> {
    match mutex.lock() {
        Ok(guard) => guard,
        Err(poisoned) => poisoned.into_inner(),
    }
}

fn lock_arc(mesh_path: &str) -> Arc<Mutex<()>> {
    let repository_key = crate::git::project::coordination_key(mesh_path);
    let mut map = lock_or_recover(&MESH_LOCKS);
    map.entry(repository_key)
        .or_insert_with(|| Arc::new(Mutex::new(())))
        .clone()
}

fn in_flight_entry(mesh_path: &str) -> InFlightBox {
    let repository_key = crate::git::project::coordination_key(mesh_path);
    let mut map = lock_or_recover(&IN_FLIGHT_SYNCS);
    map.entry(repository_key)
        .or_insert_with(|| {
            Arc::new((
                Mutex::new(InFlight {
                    running: false,
                    joiner_count: 0,
                    result: None,
                }),
                Condvar::new(),
            ))
        })
        .clone()
}

/// Run `f` under the per-Mesh sync lock for `mesh_path`. Blocking: callers
/// wait their turn rather than being skipped, because a skipped fetch
/// would leave the spawn on a stale ref (issue #652).
///
/// Lock-poison-safe: a `Poisoned` inner lock (a prior holder panicked
/// mid-`fetch`/`pull`) is recovered, so a transient panic in one spawn's
/// sync doesn't permanently jam each future spawn for the same Mesh.
///
/// Caller responsibilities:
/// - Pass the Mesh's DB-stored path string (typically `agent_nodes.path`).
/// - Call from a `spawn_blocking` thread (the inner work is a shell-out
///   to `git fetch` / `git pull --ff-only`); holding this lock across an
///   `.await` would block a tokio worker.
#[allow(dead_code)] // retained for non-fetch callers/tests; production fetch paths use coalesced variants (issue #2969)
pub fn with_mesh_sync_lock<F, R>(mesh_path: &str, f: F) -> R
where
    F: FnOnce() -> R,
{
    let arc_mutex = lock_arc(mesh_path);
    let _guard = match arc_mutex.lock() {
        Ok(g) => g,
        Err(poisoned) => poisoned.into_inner(),
    };
    f()
}

/// Like [`with_mesh_sync_lock`], but gives up after `timeout` instead of
/// waiting indefinitely. Returns `Some(f())` if the lock was acquired
/// within the deadline, `None` if the current holder didn't release in time.
pub fn try_with_mesh_sync_lock_timeout<F, R>(
    mesh_path: &str,
    timeout: std::time::Duration,
    f: F,
) -> Option<R>
where
    F: FnOnce() -> R,
{
    let arc_mutex = lock_arc(mesh_path);
    let deadline = std::time::Instant::now() + timeout;
    loop {
        match arc_mutex.try_lock() {
            Ok(_guard) => return Some(f()),
            Err(std::sync::TryLockError::Poisoned(poisoned)) => {
                let _guard = poisoned.into_inner();
                return Some(f());
            }
            Err(std::sync::TryLockError::WouldBlock) => {
                if std::time::Instant::now() >= deadline {
                    return None;
                }
                std::thread::sleep(std::time::Duration::from_millis(100));
            }
        }
    }
}

/// Run `f` as the one in-flight sync for this repository, or share the
/// result of the sync already in flight (issue #2969).
///
/// The leader holds the per-repo mutex while running `f`, so coalesced
/// fetches stay mutually exclusive with non-coalesced lock users (e.g.
/// worktree creation). Joiners wait on a condvar and clone the leader's
/// result, so N callers produce one fetch. Coalescing is in-flight only —
/// a caller that arrives after completion leads a fresh execution.
///
/// `R: Clone` because a shared outcome must be handed to every joiner.
pub fn with_mesh_sync_lock_coalesced<F, R>(mesh_path: &str, f: F) -> R
where
    F: FnOnce() -> R,
    R: Clone + Send + 'static,
{
    let entry = in_flight_entry(mesh_path);
    let mut state = lock_or_recover(&entry.0);
    if state.running {
        state.joiner_count += 1;
        loop {
            match entry.1.wait(state) {
                Ok(guard) => state = guard,
                Err(poisoned) => state = poisoned.into_inner(),
            }
            if !state.running {
                let out = state
                    .result
                    .as_ref()
                    .expect("coalesced sync result missing")
                    .downcast_ref::<R>()
                    .expect("coalesced sync result type mismatch")
                    .clone();
                state.joiner_count = state.joiner_count.saturating_sub(1);
                if state.joiner_count == 0 {
                    state.result = None;
                }
                return out;
            }
        }
    }

    // Become the leader. Hold the per-repo mutex so this coalesced sync
    // excludes non-coalesced lock users too.
    let arc_mutex = lock_arc(mesh_path);
    let _guard = match arc_mutex.lock() {
        Ok(g) => g,
        Err(poisoned) => poisoned.into_inner(),
    };
    state.running = true;
    state.joiner_count = 0;
    state.result = None;
    drop(state);

    let result = catch_unwind(AssertUnwindSafe(f));

    let mut state = lock_or_recover(&entry.0);
    match result {
        Ok(value) => {
            state.result = Some(Box::new(value.clone()) as Box<dyn std::any::Any + Send>);
            state.running = false;
            if state.joiner_count == 0 {
                state.result = None;
            }
            entry.1.notify_all();
            value
        }
        Err(payload) => {
            state.running = false;
            state.result = None;
            entry.1.notify_all();
            drop(state);
            resume_unwind(payload);
        }
    }
}

/// Coalescing with a wait budget (issue #2969). Returns `None` when the
/// caller gives up before it can lead or before the leader publishes.
///
/// - If a sync is already in flight: wait up to `timeout` for its result.
/// - If no sync is in flight: wait up to `timeout` for the per-repo mutex,
///   then become the leader and run `f` (the execution itself is not
///   bounded here — the caller's own fetch timeout bounds it).
pub fn try_with_mesh_sync_lock_timeout_coalesced<F, R>(
    mesh_path: &str,
    timeout: std::time::Duration,
    f: F,
) -> Option<R>
where
    F: FnOnce() -> R,
    R: Clone + Send + 'static,
{
    let entry = in_flight_entry(mesh_path);
    let deadline = std::time::Instant::now() + timeout;
    let mut state = lock_or_recover(&entry.0);
    if state.running {
        state.joiner_count += 1;
        loop {
            if !state.running {
                let out = state
                    .result
                    .as_ref()
                    .expect("coalesced sync result missing")
                    .downcast_ref::<R>()
                    .expect("coalesced sync result type mismatch")
                    .clone();
                state.joiner_count = state.joiner_count.saturating_sub(1);
                if state.joiner_count == 0 {
                    state.result = None;
                }
                return Some(out);
            }
            let now = std::time::Instant::now();
            if now >= deadline {
                state.joiner_count = state.joiner_count.saturating_sub(1);
                return None;
            }
            let slice = (deadline - now).min(std::time::Duration::from_millis(50));
            match entry.1.wait_timeout(state, slice) {
                Ok((guard, _)) => state = guard,
                Err(poisoned) => state = poisoned.into_inner().0,
            }
        }
    }
    // No in-flight sync: respect the budget while acquiring the mutex,
    // then lead a coalesced execution.
    drop(state);
    let arc_mutex = lock_arc(mesh_path);
    loop {
        match arc_mutex.try_lock() {
            Ok(_guard) => {
                // Re-check: another thread may have just become leader.
                let mut state = lock_or_recover(&entry.0);
                if state.running {
                    // Join the leader instead of running a duplicate.
                    drop(_guard);
                    state.joiner_count += 1;
                    loop {
                        if !state.running {
                            let out = state
                                .result
                                .as_ref()
                                .expect("coalesced sync result missing")
                                .downcast_ref::<R>()
                                .expect("coalesced sync result type mismatch")
                                .clone();
                            state.joiner_count = state.joiner_count.saturating_sub(1);
                            if state.joiner_count == 0 {
                                state.result = None;
                            }
                            return Some(out);
                        }
                        let now = std::time::Instant::now();
                        if now >= deadline {
                            state.joiner_count = state.joiner_count.saturating_sub(1);
                            return None;
                        }
                        let slice = (deadline - now).min(std::time::Duration::from_millis(50));
                        match entry.1.wait_timeout(state, slice) {
                            Ok((guard, _)) => state = guard,
                            Err(poisoned) => state = poisoned.into_inner().0,
                        }
                    }
                }
                state.running = true;
                state.joiner_count = 0;
                state.result = None;
                drop(state);
                // Run outside the in-flight mutex but while holding the
                // per-repo mutex so a non-coalesced caller also waits.
                let result = catch_unwind(AssertUnwindSafe(f));
                let mut state = lock_or_recover(&entry.0);
                match result {
                    Ok(value) => {
                        state.result =
                            Some(Box::new(value.clone()) as Box<dyn std::any::Any + Send>);
                        state.running = false;
                        if state.joiner_count == 0 {
                            state.result = None;
                        }
                        entry.1.notify_all();
                        return Some(value);
                    }
                    Err(payload) => {
                        state.running = false;
                        state.result = None;
                        entry.1.notify_all();
                        drop(state);
                        resume_unwind(payload);
                    }
                }
            }
            Err(std::sync::TryLockError::Poisoned(poisoned)) => {
                let _guard = poisoned.into_inner();
                let mut state = lock_or_recover(&entry.0);
                state.running = true;
                state.joiner_count = 0;
                state.result = None;
                drop(state);
                let result = catch_unwind(AssertUnwindSafe(f));
                let mut state = lock_or_recover(&entry.0);
                match result {
                    Ok(value) => {
                        state.result =
                            Some(Box::new(value.clone()) as Box<dyn std::any::Any + Send>);
                        state.running = false;
                        if state.joiner_count == 0 {
                            state.result = None;
                        }
                        entry.1.notify_all();
                        return Some(value);
                    }
                    Err(payload) => {
                        state.running = false;
                        state.result = None;
                        entry.1.notify_all();
                        drop(state);
                        resume_unwind(payload);
                    }
                }
            }
            Err(std::sync::TryLockError::WouldBlock) => {
                if std::time::Instant::now() >= deadline {
                    return None;
                }
                std::thread::sleep(std::time::Duration::from_millis(50));
            }
        }
    }
}

/// Test-only view of the coalescing map: how many callers are waiting on
/// the in-flight result for `mesh_path`.
// allow-test-in-production: read-only test assertion over the in-flight coalescing map.
#[cfg(test)]
pub(crate) fn waiter_count(mesh_path: &str) -> usize {
    let repository_key = crate::git::project::coordination_key(mesh_path);
    let map = lock_or_recover(&IN_FLIGHT_SYNCS);
    map.get(&repository_key)
        .map(|entry| lock_or_recover(&entry.0).joiner_count)
        .unwrap_or(0)
}

#[cfg(test)]
#[path = "sync_lock_tests.rs"]
mod tests;
