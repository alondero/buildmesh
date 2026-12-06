//! Synchronous coordination for fetch, sync and worktree creation.
//!
//! Git discovery resolves a canonical common-directory key before the map lock,
//! so root, subfolder and linked-worktree Meshes share repository coordination.
//! Non-Git paths retain their supplied key. Pool inventory remains per Mesh.
//! Call on blocking threads outside DB connections. Spawn paths use the bounded
//! variant to avoid waiting indefinitely behind manual synchronization.

use once_cell::sync::Lazy;
use std::collections::HashMap;
use std::panic::{catch_unwind, resume_unwind, AssertUnwindSafe};
use std::sync::{Arc, Condvar, Mutex};

/// Process-global map from repository identity to its sync mutex.
/// Outer `Mutex` only guards map mutation; the inner `Arc<Mutex<()>>` is
/// the actual contention point.
static MESH_LOCKS: Lazy<Mutex<HashMap<String, Arc<Mutex<()>>>>> =
    Lazy::new(|| Mutex::new(HashMap::new()));

#[derive(Clone)]
enum RoundResult {
    Value(Arc<dyn std::any::Any + Send + Sync>),
    Panicked,
}

struct RoundState {
    done: Mutex<Option<RoundResult>>,
    cv: Condvar,
    joiners: Mutex<usize>,
}

struct InFlight {
    running: bool,
    round: Option<Arc<RoundState>>,
}

type InFlightBox = Arc<Mutex<InFlight>>;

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

fn in_flight_entry(mesh_path: &str, op_key: &str) -> InFlightBox {
    let repository_key = crate::git::project::coordination_key(mesh_path);
    let key = format!("{repository_key}\0{op_key}");
    let mut map = lock_or_recover(&IN_FLIGHT_SYNCS);
    map.entry(key)
        .or_insert_with(|| {
            Arc::new(Mutex::new(InFlight {
                running: false,
                round: None,
            }))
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
#[allow(dead_code)]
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

fn join_round<R: Clone + Send + 'static>(round: &Arc<RoundState>) -> Result<R, ()> {
    let mut done = lock_or_recover(&round.done);
    loop {
        if let Some(result) = done.clone() {
            drop(done);
            return match result {
                RoundResult::Value(value) => Ok(value
                    .downcast_ref::<R>()
                    .expect("coalesced sync result type mismatch")
                    .clone()),
                RoundResult::Panicked => Err(()),
            };
        }
        match round.cv.wait(done) {
            Ok(guard) => done = guard,
            Err(poisoned) => done = poisoned.into_inner(),
        }
    }
}

fn join_round_timeout<R: Clone + Send + 'static>(
    round: &Arc<RoundState>,
    timeout: std::time::Duration,
) -> Result<Option<R>, ()> {
    let deadline = std::time::Instant::now() + timeout;
    let mut done = lock_or_recover(&round.done);
    loop {
        if let Some(result) = done.clone() {
            drop(done);
            return match result {
                RoundResult::Value(value) => Ok(Some(
                    value
                        .downcast_ref::<R>()
                        .expect("coalesced sync result type mismatch")
                        .clone(),
                )),
                RoundResult::Panicked => Err(()),
            };
        }
        let now = std::time::Instant::now();
        if now >= deadline {
            return Ok(None);
        }
        let slice = (deadline - now).min(std::time::Duration::from_millis(50));
        match round.cv.wait_timeout(done, slice) {
            Ok((guard, _)) => done = guard,
            Err(poisoned) => done = poisoned.into_inner().0,
        }
    }
}

fn publish_round(round: &Arc<RoundState>, result: RoundResult) {
    let mut done = lock_or_recover(&round.done);
    *done = Some(result);
    round.cv.notify_all();
}

pub fn with_mesh_sync_lock_coalesced<F, R>(mesh_path: &str, op_key: &str, f: F) -> R
where
    F: FnOnce() -> R,
    R: Clone + Send + Sync + 'static,
{
    let entry = in_flight_entry(mesh_path, op_key);
    loop {
        let mut state = lock_or_recover(&entry);
        if let Some(round) = state.round.clone() {
            if state.running {
                {
                    let mut joiners = lock_or_recover(&round.joiners);
                    *joiners += 1;
                }
                drop(state);
                match join_round::<R>(&round) {
                    Ok(value) => {
                        let mut joiners = lock_or_recover(&round.joiners);
                        *joiners = joiners.saturating_sub(1);
                        return value;
                    }
                    Err(()) => {
                        let mut joiners = lock_or_recover(&round.joiners);
                        *joiners = joiners.saturating_sub(1);
                        drop(joiners);
                        continue;
                    }
                }
            }
            state.round = None;
        }
        drop(state);

        let arc_mutex = lock_arc(mesh_path);
        let _guard = match arc_mutex.lock() {
            Ok(g) => g,
            Err(poisoned) => poisoned.into_inner(),
        };
        let mut state = lock_or_recover(&entry);
        if state.running && state.round.is_some() {
            drop(state);
            drop(_guard);
            continue;
        }
        let round = Arc::new(RoundState {
            done: Mutex::new(None),
            cv: Condvar::new(),
            joiners: Mutex::new(0),
        });
        state.running = true;
        state.round = Some(Arc::clone(&round));
        drop(state);

        let result = catch_unwind(AssertUnwindSafe(f));

        match result {
            Ok(value) => {
                publish_round(
                    &round,
                    RoundResult::Value(
                        Arc::new(value.clone()) as Arc<dyn std::any::Any + Send + Sync>
                    ),
                );
                let mut state = lock_or_recover(&entry);
                state.running = false;
                state.round = None;
                return value;
            }
            Err(payload) => {
                let mut state = lock_or_recover(&entry);
                state.running = false;
                state.round = None;
                drop(state);
                publish_round(&round, RoundResult::Panicked);
                resume_unwind(payload);
            }
        }
    }
}

pub fn try_with_mesh_sync_lock_timeout_coalesced<F, R>(
    mesh_path: &str,
    op_key: &str,
    timeout: std::time::Duration,
    f: F,
) -> Option<R>
where
    F: FnOnce() -> R,
    R: Clone + Send + Sync + 'static,
{
    let entry = in_flight_entry(mesh_path, op_key);
    let deadline = std::time::Instant::now() + timeout;
    loop {
        let mut state = lock_or_recover(&entry);
        if let Some(round) = state.round.clone() {
            if state.running {
                let Some(remaining) = deadline.checked_duration_since(std::time::Instant::now())
                else {
                    return None;
                };
                {
                    let mut joiners = lock_or_recover(&round.joiners);
                    *joiners += 1;
                }
                drop(state);
                match join_round_timeout::<R>(&round, remaining) {
                    Ok(Some(value)) => {
                        let mut joiners = lock_or_recover(&round.joiners);
                        *joiners = joiners.saturating_sub(1);
                        return Some(value);
                    }
                    Ok(None) => {
                        let mut joiners = lock_or_recover(&round.joiners);
                        *joiners = joiners.saturating_sub(1);
                        return None;
                    }
                    Err(()) => {
                        let mut joiners = lock_or_recover(&round.joiners);
                        *joiners = joiners.saturating_sub(1);
                        drop(joiners);
                        continue;
                    }
                }
            }
            state.round = None;
        }
        drop(state);

        let arc_mutex = lock_arc(mesh_path);
        loop {
            match arc_mutex.try_lock() {
                Ok(_guard) => {
                    let mut state = lock_or_recover(&entry);
                    if state.running && state.round.is_some() {
                        drop(state);
                        drop(_guard);
                        break;
                    }
                    let round = Arc::new(RoundState {
                        done: Mutex::new(None),
                        cv: Condvar::new(),
                        joiners: Mutex::new(0),
                    });
                    state.running = true;
                    state.round = Some(Arc::clone(&round));
                    drop(state);

                    let result = catch_unwind(AssertUnwindSafe(f));

                    match result {
                        Ok(value) => {
                            publish_round(
                                &round,
                                RoundResult::Value(
                                    Arc::new(value.clone()) as Arc<dyn std::any::Any + Send + Sync>
                                ),
                            );
                            let mut state = lock_or_recover(&entry);
                            state.running = false;
                            state.round = None;
                            return Some(value);
                        }
                        Err(payload) => {
                            let mut state = lock_or_recover(&entry);
                            state.running = false;
                            state.round = None;
                            drop(state);
                            publish_round(&round, RoundResult::Panicked);
                            resume_unwind(payload);
                        }
                    }
                }
                Err(std::sync::TryLockError::Poisoned(poisoned)) => {
                    let _guard = poisoned.into_inner();
                    let mut state = lock_or_recover(&entry);
                    if state.running && state.round.is_some() {
                        drop(state);
                        drop(_guard);
                        break;
                    }
                    let round = Arc::new(RoundState {
                        done: Mutex::new(None),
                        cv: Condvar::new(),
                        joiners: Mutex::new(0),
                    });
                    state.running = true;
                    state.round = Some(Arc::clone(&round));
                    drop(state);

                    let result = catch_unwind(AssertUnwindSafe(f));

                    match result {
                        Ok(value) => {
                            publish_round(
                                &round,
                                RoundResult::Value(
                                    Arc::new(value.clone()) as Arc<dyn std::any::Any + Send + Sync>
                                ),
                            );
                            let mut state = lock_or_recover(&entry);
                            state.running = false;
                            state.round = None;
                            return Some(value);
                        }
                        Err(payload) => {
                            let mut state = lock_or_recover(&entry);
                            state.running = false;
                            state.round = None;
                            drop(state);
                            publish_round(&round, RoundResult::Panicked);
                            resume_unwind(payload);
                        }
                    }
                }
                Err(std::sync::TryLockError::WouldBlock) => {
                    if std::time::Instant::now() >= deadline {
                        return None;
                    }
                    std::thread::sleep(std::time::Duration::from_millis(50));
                    let state = lock_or_recover(&entry);
                    if state.running && state.round.is_some() {
                        drop(state);
                        break;
                    }
                }
            }
        }
    }
}

#[cfg(test)]
#[path = "sync_lock_tests.rs"]
mod tests;
