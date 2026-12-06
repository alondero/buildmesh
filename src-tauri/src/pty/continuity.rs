use parking_lot::Mutex;
use std::collections::VecDeque;

pub(super) const CONTINUITY_CAP: usize = 128 * 1024;

pub(super) struct ContinuityBuffer {
    bytes: Mutex<VecDeque<u8>>,
}

impl ContinuityBuffer {
    pub(super) fn new() -> Self {
        Self {
            bytes: Mutex::new(VecDeque::new()),
        }
    }

    pub(super) fn append(&self, data: &[u8]) {
        if data.is_empty() {
            return;
        }
        let mut bytes = self.bytes.lock();
        if data.len() >= CONTINUITY_CAP {
            bytes.clear();
            bytes.extend(data[data.len() - CONTINUITY_CAP..].iter().copied());
            return;
        }
        bytes.extend(data.iter().copied());
        let excess = bytes.len().saturating_sub(CONTINUITY_CAP);
        if excess > 0 {
            bytes.drain(..excess);
        }
    }

    pub(super) fn snapshot(&self) -> Vec<u8> {
        let bytes = self.bytes.lock();
        let (first, second) = bytes.as_slices();
        let mut snapshot = Vec::with_capacity(first.len() + second.len());
        snapshot.extend_from_slice(first);
        snapshot.extend_from_slice(second);
        snapshot
    }
}

#[cfg(test)]
#[path = "continuity_tests.rs"]
mod tests;
