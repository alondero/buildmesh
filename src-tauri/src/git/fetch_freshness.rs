//! Per-Mesh fetch-recency registry — the memory behind the spawn-time
//! fetch skip and the background mesh sync (spawn-latency work, ADR 0020).
//!
//! Why this exists
//! ---------------
//! ADR 0001 put a synchronous `git fetch` + `git pull --ff-only` on each
//! fresh-worktree spawn so a new Agent Node starts from the latest
//! upstream. That correctness goal doesn't actually require the fetch to
//! happen *at spawn time* — it requires the mesh to be *recently fetched*.
//! This module records, per Mesh, when a fetch last succeeded (and when one
//! was last attempted), so:
//!
//!   * the spawn path can skip its blocking network round-trip when the
//!     mesh was successfully synced within [`SPAWN_FETCH_TTL`] (the
//!     background worker or a previous spawn already did the work), and
//!   * the background pool worker can rate-limit its
//!     own periodic sync to one attempt per
//!     [`pool_worker::BACKGROUND_SYNC_INTERVAL`] without hammering the
//!     remote when offline (failures stamp `last_attempt` but not
//!     `last_success`, so the spawn path stays conservative while the
//!     worker backs off).
//!
//! Git discovery keys recency by the canonical common Git directory, sharing
//! successful fetches between root, folder and linked-worktree Meshes. Discovery
//! runs before taking the registry lock; call from a blocking thread.
//!
//! In-memory only, on purpose: fetch recency is meaningless across an app
//! restart (the remote may have moved arbitrarily while the app was off),
//! so a fresh process starts with every mesh "never fetched" and the first
//! spawn/worker pass re-syncs.

use once_cell::sync::Lazy;
use std::collections::HashMap;
use std::sync::Mutex;
use std::time::{Duration, Instant};

/// How recently a successful sync must have completed for the spawn path to
/// skip its own `fetch_origin`. Five minutes is the pragmatic balance: the
/// background worker re-syncs idle meshes every ~3 minutes
/// (`pool_worker::BACKGROUND_SYNC_INTERVAL`), so in steady state a spawn
/// virtually never fetches, and the worst-case staleness of a new worktree
/// is bounded at a few minutes of upstream commits — negligible for "start
/// an agent on this repo" and always recoverable with the manual Sync
/// button (which fetches unconditionally and refreshes this stamp).
pub const SPAWN_FETCH_TTL: Duration = Duration::from_secs(300);

#[derive(Debug, Clone, Copy)]
struct FetchStamp {
    last_attempt: Instant,
    last_success: Option<Instant>,
}

/// Per-mesh fetch stamps. Small (one entry per mesh the app has synced this
/// session) and touched at most once per fetch, so a plain `Mutex<HashMap>`
/// is plenty — same shape as `pool_worker::LAST_ACTIVITY_BY_MESH`.
static FETCH_STAMPS: Lazy<Mutex<HashMap<String, FetchStamp>>> =
    Lazy::new(|| Mutex::new(HashMap::new()));

fn with_map<R>(f: impl FnOnce(&mut HashMap<String, FetchStamp>) -> R) -> R {
    match FETCH_STAMPS.lock() {
        Ok(mut map) => f(&mut map),
        // A poisoned lock just means a prior writer panicked mid-insert;
        // the map has no cross-entry invariant to corrupt, so recover.
        Err(poisoned) => f(&mut poisoned.into_inner()),
    }
}

static QUIET_FETCH_STREAKS: Lazy<Mutex<HashMap<String, u32>>> =
    Lazy::new(|| Mutex::new(HashMap::new()));

fn with_quiet_streaks<R>(f: impl FnOnce(&mut HashMap<String, u32>) -> R) -> R {
    match QUIET_FETCH_STREAKS.lock() {
        Ok(mut map) => f(&mut map),
        Err(poisoned) => f(&mut poisoned.into_inner()),
    }
}

static LAST_SPAWN_BY_REPOSITORY: Lazy<Mutex<HashMap<String, Instant>>> =
    Lazy::new(|| Mutex::new(HashMap::new()));

fn with_spawn_instants<R>(f: impl FnOnce(&mut HashMap<String, Instant>) -> R) -> R {
    match LAST_SPAWN_BY_REPOSITORY.lock() {
        Ok(mut map) => f(&mut map),
        Err(poisoned) => f(&mut poisoned.into_inner()),
    }
}

pub(crate) fn note_spawn(mesh_path: &str) {
    let repository_key = crate::git::project::coordination_key(mesh_path);
    let now = Instant::now();
    with_spawn_instants(|map| {
        map.insert(repository_key, now);
    });
}

pub(crate) fn time_since_spawn_with_key(repository_key: &str) -> Duration {
    let now = Instant::now();
    with_spawn_instants(|map| map.get(repository_key).copied())
        .map(|t| now.saturating_duration_since(t))
        .unwrap_or(Duration::MAX)
}

pub(crate) fn quiet_fetch_streak_for_key(repository_key: &str) -> u32 {
    with_quiet_streaks(|map| map.get(repository_key).copied().unwrap_or(0))
}

pub(crate) fn record_background_fetch_success(mesh_path: &str, advanced_ref: bool) -> bool {
    let repository_key = crate::git::project::coordination_key(mesh_path);
    with_quiet_streaks(|map| {
        if advanced_ref {
            map.remove(&repository_key).unwrap_or(0) > 0
        } else {
            let streak = map.entry(repository_key).or_insert(0);
            *streak = streak.saturating_add(1);
            false
        }
    })
}

pub(crate) fn reset_quiet_fetch_streak(mesh_path: &str) -> bool {
    let repository_key = crate::git::project::coordination_key(mesh_path);
    with_quiet_streaks(|map| map.remove(&repository_key).unwrap_or(0) > 0)
}

/// Record that a fetch was *attempted* for `mesh_path` (regardless of
/// outcome). The background worker gates on this so a mesh that is offline
/// or has a broken remote is retried once per interval, not once per tick.
pub fn note_attempt(mesh_path: &str) {
    let repository_key = crate::git::project::coordination_key(mesh_path);
    let now = Instant::now();
    with_map(|map| {
        map.entry(repository_key)
            .and_modify(|s| s.last_attempt = now)
            .or_insert(FetchStamp {
                last_attempt: now,
                last_success: None,
            });
    });
}

/// Record that a fetch for `mesh_path` *succeeded* — the remote was reached
/// and the remote-tracking ref is now current (whether or not new commits
/// arrived, and whether or not the parent's checkout could fast-forward).
/// This is the stamp the spawn-time skip trusts.
pub fn note_success(mesh_path: &str) {
    let repository_key = crate::git::project::coordination_key(mesh_path);
    let now = Instant::now();
    with_map(|map| {
        map.insert(
            repository_key,
            FetchStamp {
                last_attempt: now,
                last_success: Some(now),
            },
        );
    });
}

pub(crate) fn time_since_attempt_with_key(mesh_path: &str) -> (Duration, String) {
    let repository_key = crate::git::project::coordination_key(mesh_path);
    let now = Instant::now();
    let elapsed = with_map(|map| map.get(&repository_key).map(|s| s.last_attempt))
        .map(|t| now.saturating_duration_since(t))
        .unwrap_or(Duration::MAX);
    (elapsed, repository_key)
}

/// Time since the last *successful* fetch for `mesh_path`.
/// `Duration::MAX` when no fetch has succeeded this session.
pub fn time_since_success(mesh_path: &str) -> Duration {
    let repository_key = crate::git::project::coordination_key(mesh_path);
    let now = Instant::now();
    with_map(|map| map.get(&repository_key).and_then(|s| s.last_success))
        .map(|t| now.saturating_duration_since(t))
        .unwrap_or(Duration::MAX)
}

/// The spawn-path gate: `true` when a successful sync is recent enough that
/// the spawn can skip its own blocking `fetch_origin`. Pure on its inputs so
/// the TTL rule is unit-testable without sleeping.
pub fn is_fresh_enough(time_since_success: Duration, ttl: Duration) -> bool {
    time_since_success < ttl
}

/// Convenience wrapper for the spawn path: was `mesh_path` successfully
/// synced within [`SPAWN_FETCH_TTL`]? Lives with the suite that uses it.
#[cfg(test)]
#[path = "fetch_freshness_tests.rs"]
mod tests;
