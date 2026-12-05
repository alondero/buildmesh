//! Admission control for network-facing Git operations (issue #2969).
//!
//! Why this exists
//! ---------------
//! The per-repository sync lock (`git::sync_lock`) serializes fetches *within*
//! one repository, but nothing bounded how many fetches ran *across*
//! repositories at once. In the 2026-12-04 hub session, diagnostics reported
//! seven concurrent Git child processes while background syncs for several
//! meshes timed out one after another — each wedged `git fetch` holding its
//! subprocess-tree deadline while more queued behind it. The result was the
//! incident shape issue #2969 describes: waiting operations accumulate and
//! coincide with interactive UI stalls.
//!
//! What this module owns
//! ----------------------
//! A process-wide gate with two capacities: at most
//! [`DEFAULT_FETCH_CONCURRENCY`] network fetches in flight in total, and at
//! most one of them *background* work (the pool worker's periodic sync). The
//! rest of the file is the admission rule that makes foreground work win:
//!
//! * A **foreground** caller (spawn-time auto-sync, the PR-head fetch, the
//!   manual Sync command, the prune) waits for a slot. It is never turned
//!   away for a background fetch's sake: a waiting foreground caller blocks
//!   new background admissions, and when a slot frees the foreground waiter
//!   takes it before any waiting background caller.
//! * A **background** caller (the pool worker) never waits: [`FetchGate::try_acquire`]
//!   either takes a slot immediately or defers, and the worker retries on a
//!   later tick. Background deference is not a failure — it records nothing
//!   in the backoff registries (`git::fetch_failure`).
//!
//! The gate is held for the whole locked sync (`fetch` + `pull`), not just
//! the subprocess, so "concurrent network fetches" counts the operation the
//! scheduler admitted. Local operations (`git worktree add`, status reads)
//! never take a permit: they are not network work, and the sync lock plus
//! the bounded blocking lanes already govern them.
//!
//! The capacity is fixture-injectable (`FetchGate::with_capacities`) so the
//! cap is testable without touching the process-global gate, and the
//! process-wide default can be raised with `BUILDMESH_FETCH_CONCURRENCY`
//! (clamped to 1..=16) on hosts whose remotes genuinely sustain more.

use once_cell::sync::Lazy;
use std::sync::{Arc, Condvar, Mutex};
use std::time::{Duration, Instant};

/// How many network Git operations may run at once across all repositories.
pub const DEFAULT_FETCH_CONCURRENCY: usize = 3;

/// The environment override for [`DEFAULT_FETCH_CONCURRENCY`].
pub const FETCH_CONCURRENCY_ENV: &str = "BUILDMESH_FETCH_CONCURRENCY";

/// Who is asking for a fetch slot. Foreground work is user-initiated
/// (spawn, manual Sync, prune); background work is the pool worker's
/// periodic mesh sync.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum FetchPriority {
    /// User-initiated. Waits for a slot (bounded by the caller's budget)
    /// and is admitted ahead of waiting background work.
    Foreground,
    /// The pool worker's periodic sync. Never waits: it takes a slot if
    /// one is free *and* no foreground fetch is waiting, else it defers.
    Background,
}

/// Parse a `BUILDMESH_FETCH_CONCURRENCY` value into a capacity.
///
/// Anything unparsable or outside 1..=16 falls back to
/// [`DEFAULT_FETCH_CONCURRENCY`] — a typo in the environment must not
/// silently uncap the gate (or cap it at zero and stall every sync).
pub(crate) fn parse_fetch_concurrency(value: Option<&str>) -> usize {
    value
        .and_then(|v| v.trim().parse::<usize>().ok())
        .filter(|n| (1..=16).contains(n))
        .unwrap_or(DEFAULT_FETCH_CONCURRENCY)
}

/// The background share of a total capacity: roughly a third, at least one.
///
/// One background fetch is plenty for a three-minute cadence — the pool
/// worker is a single thread, so the background cap only ever binds when a
/// foreground caller (which coalesces onto the same in-flight sync, see
/// `git::sync`) is sharing the operation.
pub(crate) fn background_capacity_for(total: usize) -> usize {
    (total / 3).max(1).min(total.max(1))
}

#[derive(Debug, Default)]
struct GateState {
    running_foreground: usize,
    running_background: usize,
    waiting_foreground: usize,
    waiting_background: usize,
}

impl GateState {
    fn running_total(&self) -> usize {
        self.running_foreground + self.running_background
    }

    /// Whether a caller of `priority` may start now. Foreground only needs
    /// a free slot; background additionally needs the background share to
    /// have room and no foreground caller queued ahead of it.
    fn admits(
        &self,
        priority: FetchPriority,
        total_capacity: usize,
        background_capacity: usize,
    ) -> bool {
        if self.running_total() >= total_capacity {
            return false;
        }
        match priority {
            FetchPriority::Foreground => true,
            FetchPriority::Background => {
                self.running_background < background_capacity && self.waiting_foreground == 0
            }
        }
    }
}

/// A bounded, priority-aware admission gate for network Git operations.
///
/// Injectable (tests construct their own with small capacities); production
/// uses the process-global [`global_gate`].
pub struct FetchGate {
    total_capacity: usize,
    background_capacity: usize,
    state: Mutex<GateState>,
    slot_freed: Condvar,
}

impl FetchGate {
    /// A gate with explicit capacities — the test fixture shape.
    pub fn with_capacities(total_capacity: usize, background_capacity: usize) -> Arc<Self> {
        Arc::new(Self {
            total_capacity: total_capacity.max(1),
            background_capacity: background_capacity.max(1).min(total_capacity.max(1)),
            state: Mutex::new(GateState::default()),
            slot_freed: Condvar::new(),
        })
    }

    /// The process-wide gate: capacity from `BUILDMESH_FETCH_CONCURRENCY`
    /// (see [`parse_fetch_concurrency`]), background share from
    /// [`background_capacity_for`].
    fn production() -> Arc<Self> {
        let total = parse_fetch_concurrency(std::env::var(FETCH_CONCURRENCY_ENV).ok().as_deref());
        Self::with_capacities(total, background_capacity_for(total))
    }

    /// Take a slot without waiting. `None` means the caller must defer
    /// (background) or give up (a foreground caller with no wait budget).
    pub fn try_acquire(self: &Arc<Self>, priority: FetchPriority) -> Option<FetchPermit> {
        let mut state = self.lock_state();
        if !state.admits(priority, self.total_capacity, self.background_capacity) {
            return None;
        }
        Self::take_slot(&mut state, priority);
        Some(FetchPermit::new(Arc::clone(self), priority))
    }

    /// Wait up to `wait` for a slot. Foreground callers queue ahead of
    /// background ones: the waiting counters are part of the admission
    /// rule, so a freed slot goes to a waiting foreground caller before a
    /// waiting background caller even though both are woken.
    ///
    /// Returns `None` when the budget expires with the gate still full;
    /// the caller degrades through its existing best-effort path (spawn
    /// proceeds from local HEAD, manual Sync reports busy).
    pub fn acquire(
        self: &Arc<Self>,
        priority: FetchPriority,
        wait: Duration,
    ) -> Option<FetchPermit> {
        let mut state = self.lock_state();
        match priority {
            FetchPriority::Foreground => state.waiting_foreground += 1,
            FetchPriority::Background => state.waiting_background += 1,
        }
        let deadline = Instant::now() + wait;
        loop {
            if state.admits(priority, self.total_capacity, self.background_capacity) {
                Self::leave_queue(&mut state, priority);
                Self::take_slot(&mut state, priority);
                return Some(FetchPermit::new(Arc::clone(self), priority));
            }
            let now = Instant::now();
            if now >= deadline {
                Self::leave_queue(&mut state, priority);
                return None;
            }
            let slice = (deadline - now).min(Duration::from_millis(50));
            match self.slot_freed.wait_timeout(state, slice) {
                Ok((guard, _)) => state = guard,
                Err(poisoned) => state = poisoned.into_inner().0,
            }
        }
    }

    /// `(running, waiting_foreground, waiting_background)` — the diagnostics
    /// and test view of the gate.
    pub fn stats(&self) -> (usize, usize, usize) {
        let state = self.lock_state();
        (
            state.running_total(),
            state.waiting_foreground,
            state.waiting_background,
        )
    }

    fn take_slot(state: &mut GateState, priority: FetchPriority) {
        match priority {
            FetchPriority::Foreground => state.running_foreground += 1,
            FetchPriority::Background => state.running_background += 1,
        }
    }

    fn leave_queue(state: &mut GateState, priority: FetchPriority) {
        match priority {
            FetchPriority::Foreground => state.waiting_foreground -= 1,
            FetchPriority::Background => state.waiting_background -= 1,
        }
    }

    fn release_slot(&self, priority: FetchPriority) {
        let mut state = self.lock_state();
        match priority {
            FetchPriority::Foreground => state.running_foreground -= 1,
            FetchPriority::Background => state.running_background -= 1,
        }
        drop(state);
        self.slot_freed.notify_all();
    }

    fn lock_state(&self) -> std::sync::MutexGuard<'_, GateState> {
        match self.state.lock() {
            Ok(guard) => guard,
            // A poisoned lock means a prior holder panicked mid-transition;
            // the counters have no cross-field invariant a panic could
            // leave broken beyond the one transition it interrupted, and
            // wedging the gate forever is worse than recovering.
            Err(poisoned) => poisoned.into_inner(),
        }
    }
}

/// One held fetch slot. Released on drop — including when the holder
/// panics — so a wedged fetch cannot leak admission permanently.
pub struct FetchPermit {
    gate: Arc<FetchGate>,
    priority: FetchPriority,
}

impl FetchPermit {
    fn new(gate: Arc<FetchGate>, priority: FetchPriority) -> Self {
        Self { gate, priority }
    }
}

impl Drop for FetchPermit {
    fn drop(&mut self) {
        self.gate.release_slot(self.priority);
    }
}

/// The process-wide gate every network fetch path admits through.
pub static FETCH_GATE: Lazy<Arc<FetchGate>> = Lazy::new(FetchGate::production);

/// The process-wide gate, as the locked sync wrappers reach it.
pub fn global_gate() -> Arc<FetchGate> {
    Arc::clone(&FETCH_GATE)
}

#[cfg(test)]
#[path = "fetch_gate_tests.rs"]
mod tests;
