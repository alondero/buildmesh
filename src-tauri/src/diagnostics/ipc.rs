use std::collections::{BTreeMap, HashMap};
use std::sync::{LazyLock, Mutex};

use serde::{Deserialize, Serialize};
use ts_rs::TS;

const MAX_COMMANDS: usize = 512;
const TOP: usize = 10;

#[derive(Deserialize, TS)]
#[ts(export, export_to = "IpcCommandMetrics.ts")]
pub struct IpcCommandMetrics {
    pub command: String,
    pub latency: Vec<(u32, u32)>,
    pub errors: u32,
    pub total_ms: f64,
    pub max_ms: f64,
    #[ts(as = "u32")]
    pub request_bytes: u64,
    #[ts(as = "u32")]
    pub response_bytes: u64,
}

#[derive(Default)]
struct CommandStats {
    latency: BTreeMap<u32, u64>,
    count: u64,
    errors: u64,
    total_ms: f64,
    max_ms: f64,
    request_bytes: u64,
    response_bytes: u64,
}

impl CommandStats {
    fn merge(&mut self, row: IpcCommandMetrics) {
        let mut count = 0;
        for (ms, samples) in row.latency {
            if ms <= 512 || ms.is_power_of_two() {
                let samples = u64::from(samples);
                *self.latency.entry(ms).or_default() += samples;
                count += samples;
            }
        }
        self.count += count;
        self.errors += u64::from(row.errors).min(count);
        self.total_ms += row.total_ms;
        self.max_ms = self.max_ms.max(row.max_ms);
        self.request_bytes = self.request_bytes.saturating_add(row.request_bytes);
        self.response_bytes = self.response_bytes.saturating_add(row.response_bytes);
    }

    fn percentile_ms(&self, percent: u64) -> f64 {
        let mut rank = (self.count * percent).div_ceil(100);
        for (&upper_ms, &count) in &self.latency {
            if rank <= count {
                return f64::from(upper_ms).min(self.max_ms);
            }
            rank -= count;
        }
        0.0
    }

    fn format(&self, name: &str) -> String {
        format!(
            "{name}:n={}/err={}/p50_ms={:.1}/p99_ms={:.1}/max_ms={:.1}/total_ms={:.1}/req_bytes={}/resp_bytes={}",
            self.count, self.errors, self.percentile_ms(50), self.percentile_ms(99),
            self.max_ms, self.total_ms, self.request_bytes, self.response_bytes,
        )
    }
}

#[derive(Default)]
struct EventStats {
    count: u64,
    bytes: u64,
}

#[derive(Default)]
struct Window {
    commands: HashMap<String, CommandStats>,
    events: HashMap<String, EventStats>,
}

impl Window {
    fn add_commands(&mut self, rows: Vec<IpcCommandMetrics>) {
        for row in rows.into_iter().take(MAX_COMMANDS) {
            if row.command.is_empty()
                || row.command.len() > 128
                || !row.command.bytes().all(|byte| {
                    byte.is_ascii_alphanumeric() || matches!(byte, b'_' | b'-' | b':' | b'|')
                })
                || row.latency.len() > 544
                || !row.total_ms.is_finite()
                || !row.max_ms.is_finite()
                || row.max_ms < 0.0
                || row.max_ms > row.total_ms
            {
                continue;
            }
            if let Some(stats) = self.commands.get_mut(&row.command) {
                stats.merge(row);
            } else if self.commands.len() < MAX_COMMANDS {
                let name = row.command.clone();
                self.commands.entry(name).or_default().merge(row);
            }
        }
    }

    fn add_event(&mut self, name: &str, bytes: usize) {
        if let Some(event) = self.events.get_mut(name) {
            event.count += 1;
            event.bytes += bytes as u64;
        } else {
            self.events.insert(
                name.into(),
                EventStats {
                    count: 1,
                    bytes: bytes as u64,
                },
            );
        }
    }

    fn format(&self) -> String {
        let mut commands: Vec<_> = self.commands.iter().collect();
        commands
            .sort_unstable_by(|(a, left), (b, right)| right.count.cmp(&left.count).then(a.cmp(b)));
        let by_count = command_list(&commands);
        commands.sort_unstable_by(|(a, left), (b, right)| {
            right.total_ms.total_cmp(&left.total_ms).then(a.cmp(b))
        });
        let by_time = command_list(&commands);
        let mut events: Vec<_> = self.events.iter().collect();
        events
            .sort_unstable_by(|(a, left), (b, right)| right.count.cmp(&left.count).then(a.cmp(b)));
        let events = events
            .iter()
            .take(TOP)
            .map(|(name, event)| format!("{name}:n={}/bytes={}", event.count, event.bytes))
            .collect::<Vec<_>>()
            .join(",");
        let line = format!(
            "DIAG ipc by_count=[{by_count}] by_total_time=[{by_time}] events_by_count=[{events}]"
        );
        match crate::secret_scrubber::SecretScrubber::scrub_for_persistence_borrowed(&line) {
            std::borrow::Cow::Borrowed(_) => line,
            std::borrow::Cow::Owned(scrubbed) => scrubbed,
        }
    }
}

fn command_list(commands: &[(&String, &CommandStats)]) -> String {
    commands
        .iter()
        .take(TOP)
        .map(|(name, stats)| stats.format(name))
        .collect::<Vec<_>>()
        .join(",")
}

static METRICS: LazyLock<Mutex<Window>> = LazyLock::new(|| Mutex::new(Window::default()));
static ENABLED: LazyLock<bool> = LazyLock::new(super::diagnostics_enabled);

pub(crate) fn record_commands(rows: Vec<IpcCommandMetrics>) {
    if *ENABLED {
        METRICS
            .lock()
            .unwrap_or_else(|err| err.into_inner())
            .add_commands(rows);
    }
}

pub(super) fn take_summary() -> String {
    let window = std::mem::take(&mut *METRICS.lock().unwrap_or_else(|err| err.into_inner()));
    window.format()
}

pub(crate) trait IpcEmitter<R: tauri::Runtime>: tauri::Emitter<R> {
    fn emit_ipc<S: Serialize + Clone>(&self, event: &str, payload: S) -> tauri::Result<()> {
        if !*ENABLED {
            return self.emit(event, payload);
        }
        let json = serde_json::to_string(&payload)?;
        let bytes = json.len();
        self.emit_str(event, json)?;
        METRICS
            .lock()
            .unwrap_or_else(|err| err.into_inner())
            .add_event(event, bytes);
        Ok(())
    }
}

impl<R: tauri::Runtime, T: tauri::Emitter<R>> IpcEmitter<R> for T {}

#[cfg(test)]
mod tests;
