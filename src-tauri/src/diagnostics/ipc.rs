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
    pub delivery_latency: Vec<(u32, u32)>,
    pub callback_latency: Vec<(u32, u32)>,
    pub post_callback_latency: Vec<(u32, u32)>,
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

    fn add_sample(&mut self, ms: f64) {
        if !ms.is_finite() || ms < 0.0 {
            return;
        }
        let bucket = if ms <= 512.0 {
            ms.ceil() as u32
        } else {
            2_u32.pow((ms.log2().ceil() as u32).min(31))
        };
        *self.latency.entry(bucket).or_default() += 1;
        self.count += 1;
        self.total_ms += ms;
        self.max_ms = self.max_ms.max(ms);
    }

    fn add_bucket(&mut self, upper_ms: u32, samples: u64) {
        if samples == 0 {
            return;
        }
        *self.latency.entry(upper_ms).or_default() += samples;
        self.count = self.count.saturating_add(samples);
        self.total_ms += f64::from(upper_ms) * samples as f64;
        self.max_ms = self.max_ms.max(f64::from(upper_ms));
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
    backend_inbound: HashMap<String, CommandStats>,
    command_dispatch: HashMap<String, CommandStats>,
    renderer_delivery: HashMap<String, CommandStats>,
    renderer_callback: HashMap<String, CommandStats>,
    renderer_post_callback: HashMap<String, CommandStats>,
    blocking_queue: HashMap<String, CommandStats>,
    blocking_execute: HashMap<String, CommandStats>,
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
                || row.delivery_latency.len() > 544
                || row.callback_latency.len() > 544
                || row.post_callback_latency.len() > 544
                || !row.total_ms.is_finite()
                || !row.max_ms.is_finite()
                || row.max_ms < 0.0
                || row.max_ms > row.total_ms
            {
                continue;
            }
            merge_histogram(
                &mut self.renderer_delivery,
                &row.command,
                &row.delivery_latency,
            );
            merge_histogram(
                &mut self.renderer_callback,
                &row.command,
                &row.callback_latency,
            );
            merge_histogram(
                &mut self.renderer_post_callback,
                &row.command,
                &row.post_callback_latency,
            );
            if let Some(stats) = self.commands.get_mut(&row.command) {
                stats.merge(row);
            } else if self.commands.len() < MAX_COMMANDS {
                let name = row.command.clone();
                self.commands.entry(name).or_default().merge(row);
            }
        }
    }

    fn add_phase_sample(map: &mut HashMap<String, CommandStats>, name: &str, ms: f64) {
        if name.is_empty()
            || name.len() > 160
            || !name.bytes().all(|byte| {
                byte.is_ascii_alphanumeric() || matches!(byte, b'_' | b'-' | b':' | b'|')
            })
        {
            return;
        }
        if let Some(stats) = map.get_mut(name) {
            stats.add_sample(ms);
        } else if map.len() < MAX_COMMANDS {
            map.entry(name.into()).or_default().add_sample(ms);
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
        let backend_inbound = phase_list(&self.backend_inbound);
        let command_dispatch = phase_list(&self.command_dispatch);
        let renderer_delivery = phase_list(&self.renderer_delivery);
        let renderer_callback = phase_list(&self.renderer_callback);
        let renderer_post_callback = phase_list(&self.renderer_post_callback);
        let blocking_queue = phase_list(&self.blocking_queue);
        let blocking_execute = phase_list(&self.blocking_execute);
        let line = format!(
            "DIAG ipc by_count=[{by_count}] by_total_time=[{by_time}] backend_inbound=[{backend_inbound}] command_dispatch=[{command_dispatch}] blocking_queue=[{blocking_queue}] blocking_execute=[{blocking_execute}] renderer_delivery=[{renderer_delivery}] renderer_callback=[{renderer_callback}] renderer_post_callback=[{renderer_post_callback}] events_by_count=[{events}]"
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

fn merge_histogram(
    map: &mut HashMap<String, CommandStats>,
    command: &str,
    histogram: &[(u32, u32)],
) {
    for &(upper_ms, samples) in histogram {
        if !(upper_ms <= 512 || upper_ms.is_power_of_two()) || samples == 0 {
            continue;
        }
        if !map.contains_key(command) && map.len() >= MAX_COMMANDS {
            continue;
        }
        map.entry(command.to_string())
            .or_default()
            .add_bucket(upper_ms, u64::from(samples));
    }
}

fn phase_list(phases: &HashMap<String, CommandStats>) -> String {
    let mut phases: Vec<_> = phases.iter().collect();
    phases.sort_unstable_by(|(a, left), (b, right)| {
        right.total_ms.total_cmp(&left.total_ms).then(a.cmp(b))
    });
    phases
        .iter()
        .take(TOP)
        .map(|(name, stats)| stats.format(name))
        .collect::<Vec<_>>()
        .join(",")
}

static METRICS: LazyLock<Mutex<Window>> = LazyLock::new(|| Mutex::new(Window::default()));
static ENABLED: LazyLock<bool> = LazyLock::new(super::diagnostics_enabled);

pub(crate) fn instrumented_handler(
    handler: Box<dyn Fn(tauri::ipc::Invoke<tauri::Wry>) -> bool + Send + Sync + 'static>,
) -> impl Fn(tauri::ipc::Invoke<tauri::Wry>) -> bool + Send + Sync + 'static {
    move |invoke| {
        let sent_epoch_ms = invoke
            .message
            .headers()
            .get("x-buildmesh-ipc-sent-ms")
            .and_then(|value| value.to_str().ok())
            .and_then(|value| value.parse::<u64>().ok());
        record_backend_inbound(invoke.message.command(), sent_epoch_ms);
        let command = invoke.message.command().to_string();
        let started = std::time::Instant::now();
        let handled = handler(invoke);
        record_command_dispatch(&command, started.elapsed().as_secs_f64() * 1000.0);
        handled
    }
}

pub(crate) fn record_commands(rows: Vec<IpcCommandMetrics>) {
    if *ENABLED {
        METRICS
            .lock()
            .unwrap_or_else(|err| err.into_inner())
            .add_commands(rows);
    }
}

pub(crate) fn record_command_dispatch(command: &str, latency_ms: f64) {
    if *ENABLED {
        Window::add_phase_sample(
            &mut METRICS
                .lock()
                .unwrap_or_else(|err| err.into_inner())
                .command_dispatch,
            command,
            latency_ms,
        );
    }
}

pub(crate) fn record_backend_inbound(command: &str, sent_epoch_ms: Option<u64>) {
    if !*ENABLED {
        return;
    }
    let Some(sent_epoch_ms) = sent_epoch_ms else {
        return;
    };
    let now_epoch_ms = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|duration| duration.as_millis() as u64)
        .unwrap_or(0);
    let latency_ms = now_epoch_ms.saturating_sub(sent_epoch_ms) as f64;
    if latency_ms > 60_000.0 {
        return;
    }
    Window::add_phase_sample(
        &mut METRICS
            .lock()
            .unwrap_or_else(|err| err.into_inner())
            .backend_inbound,
        command,
        latency_ms,
    );
}

pub(crate) fn record_blocking_sample(label: &str, lane: &str, queue_ms: f64, execute_ms: f64) {
    if *ENABLED {
        let name = format!("{lane}:{label}");
        let mut window = METRICS.lock().unwrap_or_else(|err| err.into_inner());
        Window::add_phase_sample(&mut window.blocking_queue, &name, queue_ms);
        Window::add_phase_sample(&mut window.blocking_execute, &name, execute_ms);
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
