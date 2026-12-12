//! Injectable GitHub auth cache for `get_mesh_git_static`.
//!
//! Replaces the process-global `GH_AUTH_CACHE` / `GH_AUTH_CACHE_MISSES` statics
//! (issue #1483). Each `GhAuthCache` owns its TTL'd slot and its miss counter,
//! so tests can construct a per-fixture cache and drive it without contending
//! on global state.
//!
//! Production wires a single `GhAuthCache::new()` via Tauri `manage` and the
//! async command extracts it as `tauri::State<GhAuthCache>`. Tests construct
//! an isolated fixture with `for_test_with_auth` and a controllable clock via
//! `for_test_with_clock_and_auth`.

use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Condvar, Mutex, MutexGuard};
use std::time::{Duration, Instant};

/// How long a cached `check_gh_auth` result is reused across mesh mounts.
const GH_AUTH_CACHE_TTL: Duration = Duration::from_secs(30);

struct Slot {
    stamp: Instant,
    value: bool,
    /// The probe currently in flight, if any. Later callers wait on it instead
    /// of starting another network round-trip (single-flight).
    flight: Option<Arc<Flight>>,
}

/// One in-flight auth probe. Waiters block on `done` until the leader stores
/// the outcome; the mutex guarding the slot is never held across the probe.
#[derive(Default)]
struct Flight {
    outcome: Mutex<Option<bool>>,
    done: Condvar,
}

impl Flight {
    fn wait(&self) -> bool {
        let mut outcome = lock_ignoring_poison(&self.outcome);
        loop {
            if let Some(result) = *outcome {
                return result;
            }
            outcome = self
                .done
                .wait(outcome)
                .unwrap_or_else(|poisoned| poisoned.into_inner());
        }
    }
}

struct Inner {
    slot: Mutex<Slot>,
    misses: AtomicU64,
    now_fn: Box<dyn Fn() -> Instant + Send + Sync>,
    auth_fn: Box<dyn Fn() -> bool + Send + Sync>,
}

fn lock_ignoring_poison<T>(mutex: &Mutex<T>) -> MutexGuard<'_, T> {
    mutex
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
}

/// Clears the in-flight marker and wakes waiters when the leader finishes,
/// including when `auth_fn` panics (waiters then see `false`, the same answer
/// as an unavailable `gh`, and the next caller probes again).
struct ProbeGuard<'a> {
    inner: &'a Inner,
    flight: &'a Flight,
    result: Option<bool>,
}

impl Drop for ProbeGuard<'_> {
    fn drop(&mut self) {
        let result = self.result.unwrap_or(false);
        {
            let mut slot = lock_ignoring_poison(&self.inner.slot);
            if self.result.is_some() {
                slot.stamp = (self.inner.now_fn)();
                slot.value = result;
            }
            slot.flight = None;
        }
        *lock_ignoring_poison(&self.flight.outcome) = Some(result);
        self.flight.done.notify_all();
    }
}

/// Injectable cache for `check_gh_auth`.
///
/// `Clone` is cheap — one `Arc` bump — because all fields share the same
/// lifecycle. Required for moving the cache into `run_blocking` (`'static`).
#[derive(Clone)]
pub struct GhAuthCache(Arc<Inner>);

impl GhAuthCache {
    fn new_inner(
        expired: Instant,
        now_fn: Box<dyn Fn() -> Instant + Send + Sync>,
        auth_fn: Box<dyn Fn() -> bool + Send + Sync>,
    ) -> Self {
        Self(Arc::new(Inner {
            slot: Mutex::new(Slot {
                stamp: expired,
                value: false,
                flight: None,
            }),
            misses: AtomicU64::new(0),
            now_fn,
            auth_fn,
        }))
    }

    /// Production constructor: expired entry (first call is a miss), zero
    /// misses, real clock and real GitHub auth checker.
    pub fn new() -> Self {
        let expired = Instant::now() - GH_AUTH_CACHE_TTL - Duration::from_secs(1);
        Self::new_inner(
            expired,
            Box::new(Instant::now),
            Box::new(|| {
                crate::services::github::GitHubClient::new()
                    .map(|c| c.check_auth())
                    .unwrap_or(false)
            }),
        )
    }

    /// Test fixture with a stubbed auth result (no network).
    #[cfg(test)]
    pub fn for_test_with_auth<F>(auth_fn: F) -> Self
    where
        F: Fn() -> bool + Send + Sync + 'static,
    {
        let expired = Instant::now() - GH_AUTH_CACHE_TTL - Duration::from_secs(1);
        Self::new_inner(expired, Box::new(Instant::now), Box::new(auth_fn))
    }

    /// Test fixture with controllable `now` and a stubbed auth result.
    #[cfg(test)]
    pub fn for_test_with_clock_and_auth<N, A>(now_fn: N, auth_fn: A) -> Self
    where
        N: Fn() -> Instant + Send + Sync + 'static,
        A: Fn() -> bool + Send + Sync + 'static,
    {
        let now = now_fn();
        let expired = now - GH_AUTH_CACHE_TTL - Duration::from_secs(1);
        Self::new_inner(expired, Box::new(now_fn), Box::new(auth_fn))
    }

    /// Number of times the underlying auth checker was invoked for this cache.
    pub fn misses(&self) -> u64 {
        self.0.misses.load(Ordering::Relaxed)
    }

    /// Cached wrapper around `auth_fn`. Concurrent callers coalesce: the first
    /// caller runs the probe, and callers that arrive meanwhile wait for its
    /// outcome. The slot mutex is released before the probe runs, so a slow
    /// `gh` call does not hold the slot lock while it runs.
    pub fn check(&self) -> bool {
        let flight = {
            let mut slot = lock_ignoring_poison(&self.0.slot);
            let now = (self.0.now_fn)();
            if now.duration_since(slot.stamp) < GH_AUTH_CACHE_TTL {
                return slot.value;
            }
            if let Some(flight) = slot.flight.clone() {
                flight
            } else {
                let flight = Arc::new(Flight::default());
                slot.flight = Some(Arc::clone(&flight));
                drop(slot);
                return self.lead_probe(&flight);
            }
        };
        flight.wait()
    }

    fn lead_probe(&self, flight: &Flight) -> bool {
        self.0.misses.fetch_add(1, Ordering::Relaxed);
        let mut guard = ProbeGuard {
            inner: &self.0,
            flight,
            result: None,
        };
        let result = (self.0.auth_fn)();
        guard.result = Some(result);
        result
    }
}

impl Default for GhAuthCache {
    fn default() -> Self {
        Self::new()
    }
}

impl std::fmt::Debug for GhAuthCache {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        let (cached_at, value) = {
            let slot = lock_ignoring_poison(&self.0.slot);
            (slot.stamp, slot.value)
        };
        f.debug_struct("GhAuthCache")
            .field("cached_at", &cached_at)
            .field("value", &value)
            .field("misses", &self.misses())
            .finish()
    }
}

#[cfg(test)]
mod gh_auth_cache_tests;
