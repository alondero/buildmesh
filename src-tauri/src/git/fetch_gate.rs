use once_cell::sync::Lazy;
use std::sync::{Arc, Condvar, Mutex};
use std::time::{Duration, Instant};

pub const DEFAULT_FETCH_CONCURRENCY: usize = 3;

pub const FETCH_CONCURRENCY_ENV: &str = "BUILDMESH_FETCH_CONCURRENCY";

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum FetchPriority {
    Foreground,
    Background,
}

pub(crate) fn parse_fetch_concurrency(value: Option<&str>) -> usize {
    value
        .and_then(|v| v.trim().parse::<usize>().ok())
        .filter(|n| (1..=16).contains(n))
        .unwrap_or(DEFAULT_FETCH_CONCURRENCY)
}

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

pub struct FetchGate {
    total_capacity: usize,
    background_capacity: usize,
    state: Mutex<GateState>,
    slot_freed: Condvar,
}

impl FetchGate {
    pub fn with_capacities(total_capacity: usize, background_capacity: usize) -> Arc<Self> {
        Arc::new(Self {
            total_capacity: total_capacity.max(1),
            background_capacity: background_capacity.max(1).min(total_capacity.max(1)),
            state: Mutex::new(GateState::default()),
            slot_freed: Condvar::new(),
        })
    }

    fn production() -> Arc<Self> {
        let total = parse_fetch_concurrency(std::env::var(FETCH_CONCURRENCY_ENV).ok().as_deref());
        Self::with_capacities(total, background_capacity_for(total))
    }

    pub fn try_acquire(self: &Arc<Self>, priority: FetchPriority) -> Option<FetchPermit> {
        let mut state = self.lock_state();
        if !state.admits(priority, self.total_capacity, self.background_capacity) {
            return None;
        }
        Self::take_slot(&mut state, priority);
        Some(FetchPermit::new(Arc::clone(self), priority))
    }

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

    #[cfg(test)]
    // allow-test-in-production: read-only test assertion over gate counters.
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
            Err(poisoned) => poisoned.into_inner(),
        }
    }
}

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

pub static FETCH_GATE: Lazy<Arc<FetchGate>> = Lazy::new(FetchGate::production);

pub fn global_gate() -> Arc<FetchGate> {
    Arc::clone(&FETCH_GATE)
}

#[cfg(test)]
#[path = "fetch_gate_tests.rs"]
mod tests;
