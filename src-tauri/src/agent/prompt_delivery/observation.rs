//! Bounded, per-process observations; no classifier registration is required.

use std::sync::Mutex;
use std::time::{Duration, Instant};

const TAIL_BYTES: usize = 16_000;

#[derive(Debug, Default)]
pub(crate) struct OutputObservation(Mutex<Output>);

#[derive(Debug, Default)]
struct Output {
    tail: String,
    bytes: u64,
    last_output: Option<Instant>,
}

pub(super) struct Activity {
    pub cursor: u64,
    pub quiet: Option<Duration>,
}

pub(super) struct Snapshot {
    pub activity: Activity,
    pub text: String,
}

impl Output {
    fn activity(&self, now: Instant) -> Activity {
        Activity {
            cursor: self.bytes,
            quiet: self.last_output.map(|at| now.saturating_duration_since(at)),
        }
    }

    fn logical_tail_window(&self) -> (usize, u64) {
        let physical_start = self.bytes.saturating_sub(self.tail.len() as u64);
        let logical_start_byte = self.bytes.saturating_sub(TAIL_BYTES as u64);
        let mut start = logical_start_byte
            .saturating_sub(physical_start)
            .min(self.tail.len() as u64) as usize;
        while !self.tail.is_char_boundary(start) {
            start += 1;
        }
        (start, physical_start.saturating_add(start as u64))
    }
}

impl OutputObservation {
    pub(crate) fn on_output(&self, text: &str) {
        self.record(text, Instant::now());
    }

    pub(super) fn record(&self, text: &str, now: Instant) {
        let mut output = self.0.lock().unwrap();
        output.bytes = output.bytes.saturating_add(text.len() as u64);
        output.last_output = Some(now);
        output.tail.push_str(text);
        if output.tail.len() > TAIL_BYTES * 2 {
            let mut start = output.tail.len() - TAIL_BYTES;
            while !output.tail.is_char_boundary(start) {
                start += 1;
            }
            output.tail.drain(..start);
        }
    }

    pub(crate) fn quiet_for(&self) -> Option<Duration> {
        self.activity(Instant::now()).quiet
    }

    pub(super) fn raw_snapshot(&self, since: u64) -> String {
        let output = self.0.lock().unwrap();
        let (tail_start, retained_start) = output.logical_tail_window();
        let available = output.tail.len().saturating_sub(tail_start) as u64;
        let mut start = tail_start + since.saturating_sub(retained_start).min(available) as usize;
        while !output.tail.is_char_boundary(start) {
            start += 1;
        }
        output.tail[start..].to_string()
    }

    /// Cursor and quiet time require no text allocation or ANSI cleaning.
    pub(super) fn activity(&self, now: Instant) -> Activity {
        self.0.lock().unwrap().activity(now)
    }

    pub(super) fn snapshot(&self, since: u64, now: Instant) -> Snapshot {
        let output = self.0.lock().unwrap();
        let (tail_start, retained_start) = output.logical_tail_window();
        let available = output.tail.len().saturating_sub(tail_start) as u64;
        let mut start = tail_start + since.saturating_sub(retained_start).min(available) as usize;
        while !output.tail.is_char_boundary(start) {
            start += 1;
        }
        Snapshot {
            activity: output.activity(now),
            text: crate::session_naming::ANSI_ESCAPE
                .replace_all(&output.tail[start..], "")
                .into_owned(),
        }
    }
}
