use std::collections::{HashMap, VecDeque};
use std::hash::{DefaultHasher, Hash, Hasher};
use std::time::{Duration, Instant};

use tracing::callsite::Identifier;

const WINDOW: Duration = Duration::from_secs(60);
const PASS_THROUGH: u64 = 10;
const MAX_TRACKED: usize = 2_048;
const SUMMARY_BYTES: usize = 4_096;

#[derive(Default)]
pub(crate) struct FloodGuard {
    messages: HashMap<u64, Repeats>,
    insertion_order: VecDeque<u64>,
}

struct Repeats {
    started: Instant,
    seen: u64,
    summary: Option<RepeatSummary>,
}

pub(crate) struct RepeatSummary {
    body: String,
    count: u64,
    elapsed: Duration,
}

impl RepeatSummary {
    pub(crate) fn line(self) -> String {
        format!(
            "{} {} (repeated {} times in {:.3} s)\n",
            chrono::Utc::now().to_rfc3339(),
            self.body,
            self.count,
            self.elapsed.as_secs_f64(),
        )
    }
}

impl FloodGuard {
    pub(crate) fn observe(
        &mut self,
        site: Identifier,
        body: &str,
        now: Instant,
        scrub: impl FnOnce(&str) -> String,
    ) -> (bool, Option<RepeatSummary>) {
        let mut hasher = DefaultHasher::new();
        site.hash(&mut hasher);
        body.hash(&mut hasher);
        let key = hasher.finish();
        let mut previous = None;
        if !self.messages.contains_key(&key) {
            if self.messages.len() >= MAX_TRACKED {
                if let Some(oldest) = self.insertion_order.pop_front() {
                    previous = self.messages.remove(&oldest).and_then(|row| row.summary);
                }
            }
            self.insertion_order.push_back(key);
        }
        let row = self.messages.entry(key).or_insert(Repeats {
            started: now,
            seen: 0,
            summary: None,
        });
        if now.saturating_duration_since(row.started) >= WINDOW {
            previous = row.summary.take();
            row.started = now;
            row.seen = 0;
        }
        row.seen += 1;
        if row.seen <= PASS_THROUGH {
            return (true, previous);
        }
        let summary = row.summary.get_or_insert_with(|| {
            let mut body = scrub(body.trim_end_matches('\n'))
                .replace('\r', "\\r")
                .replace('\n', "\\n");
            if body.len() > SUMMARY_BYTES {
                body.truncate(body.floor_char_boundary(SUMMARY_BYTES));
                body.push('…');
            }
            RepeatSummary {
                body,
                count: 0,
                elapsed: Duration::ZERO,
            }
        });
        summary.count += 1;
        summary.elapsed = now.saturating_duration_since(row.started);
        (false, previous)
    }

    pub(crate) fn drain(&mut self, now: Option<Instant>) -> Vec<RepeatSummary> {
        let mut summaries = Vec::new();
        self.messages.retain(|_, row| {
            if now.is_some_and(|now| now.saturating_duration_since(row.started) < WINDOW) {
                true
            } else {
                summaries.extend(row.summary.take());
                false
            }
        });
        self.insertion_order
            .retain(|key| self.messages.contains_key(key));
        summaries
    }
}
