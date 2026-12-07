use std::sync::Mutex;
use std::time::{Duration, Instant};

const HANG_TIMEOUT: Duration = Duration::from_secs(15);
const CHECK_INTERVAL: Duration = Duration::from_secs(1);
const MAX_IPC_NAMES: usize = 16;

static HEARTBEAT: Mutex<Heartbeat> = Mutex::new(Heartbeat {
    last_ping: None,
    document_visible: false,
    visible_since: None,
    reported: false,
    ipc_in_flight: Vec::new(),
    renderer_health: None,
});

struct Heartbeat {
    last_ping: Option<Instant>,
    document_visible: bool,
    visible_since: Option<Instant>,
    reported: bool,
    ipc_in_flight: Vec<String>,
    renderer_health: Option<String>,
}

struct Hang {
    heartbeat_age: Duration,
    renderer_health: Option<String>,
    ipc_in_flight: Vec<String>,
}

impl Heartbeat {
    fn ping(&mut self, now: Instant, visible: bool, ipc_in_flight: Vec<String>) {
        self.last_ping = Some(now);
        self.document_visible = visible;
        self.reported = false;
        self.ipc_in_flight = ipc_in_flight
            .into_iter()
            .take(MAX_IPC_NAMES)
            .filter(|name| {
                !name.is_empty()
                    && name.len() <= 80
                    && name.bytes().all(|byte| {
                        byte.is_ascii_lowercase() || byte.is_ascii_digit() || byte == b'_'
                    })
            })
            .collect();
    }

    fn check(
        &mut self,
        now: Instant,
        window_visible: Option<bool>,
        continuous: bool,
    ) -> Option<Hang> {
        if !window_visible.unwrap_or(self.document_visible) {
            self.visible_since = None;
            return None;
        }
        if !continuous {
            self.visible_since = Some(now);
        }
        let last_ping = self.last_ping?;
        let visible_since = *self.visible_since.get_or_insert(now);
        if self.reported || now.duration_since(last_ping.max(visible_since)) <= HANG_TIMEOUT {
            return None;
        }

        self.reported = true;
        Some(Hang {
            heartbeat_age: now.duration_since(last_ping),
            renderer_health: self.renderer_health.clone(),
            ipc_in_flight: self.ipc_in_flight.clone(),
        })
    }
}

pub(crate) fn receive(visible: bool, ipc_in_flight: Vec<String>) {
    if super::diagnostics_enabled() {
        if let Ok(mut heartbeat) = HEARTBEAT.lock() {
            heartbeat.ping(Instant::now(), visible, ipc_in_flight);
        }
    }
}

pub(crate) fn remember_renderer_health(line: &str) {
    if super::diagnostics_enabled() {
        if let Ok(mut heartbeat) = HEARTBEAT.lock() {
            heartbeat.renderer_health = Some(line.to_owned());
        }
    }
}

pub(crate) fn start(_window: &tauri::WebviewWindow) {
    if !super::diagnostics_enabled() {
        return;
    }

    #[cfg(windows)]
    let hwnd = _window.hwnd().map(|handle| handle.0 as usize).ok();
    let started = std::thread::Builder::new()
        .name("renderer-heartbeat".into())
        .spawn(move || {
            let mut last_check = Instant::now();
            loop {
                std::thread::sleep(CHECK_INTERVAL);
                let now = Instant::now();
                let continuous = now.duration_since(last_check) <= CHECK_INTERVAL * 3;
                last_check = now;
                #[cfg(windows)]
                let window_visible = hwnd.map(window_is_visible);
                #[cfg(not(windows))]
                let window_visible = None;
                let hang = HEARTBEAT
                    .lock()
                    .ok()
                    .and_then(|mut heartbeat| heartbeat.check(now, window_visible, continuous));
                if let Some(hang) = hang {
                    tracing::error!(
                        git_sha = env!("GIT_SHA"),
                        heartbeat_age_ms = hang.heartbeat_age.as_millis() as u64,
                        renderer_health = ?hang.renderer_health.as_deref().unwrap_or("unavailable"),
                        ipc_in_flight = ?hang.ipc_in_flight,
                        "UI hang: renderer heartbeat timed out"
                    );
                }
            }
        });
    if let Err(error) = started {
        tracing::warn!(%error, "Could not start the renderer heartbeat monitor");
    }
}

#[cfg(windows)]
fn window_is_visible(hwnd: usize) -> bool {
    use windows_sys::Win32::Foundation::HWND;
    use windows_sys::Win32::UI::WindowsAndMessaging::{IsIconic, IsWindowVisible};

    let hwnd = hwnd as HWND;
    unsafe { IsWindowVisible(hwnd) != 0 && IsIconic(hwnd) == 0 }
}

#[cfg(test)]
#[path = "heartbeat_tests.rs"]
mod heartbeat_tests;
