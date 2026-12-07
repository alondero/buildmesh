use std::time::Duration;

use super::resources::log_value;

pub(super) struct BuildStamp<'a> {
    pub commit: &'a str,
    pub describe: &'a str,
    pub version: &'a str,
    pub build_time_unix_s: &'a str,
    pub webview2: Option<&'a str>,
    pub display_scale: Option<f64>,
    pub interval: Duration,
    pub pid: u32,
}

impl BuildStamp<'_> {
    pub fn fields(&self) -> String {
        let webview2 = self.webview2.map_or_else(|| "na".into(), log_value);
        let display_scale = self
            .display_scale
            .map_or_else(|| "na".into(), |scale| format!("{scale:.3}"));
        format!(
            "git_sha={} git_describe={} version={} build_time_unix_s={} webview2={} display_scale={} interval_ms={} pid={}",
            self.commit,
            log_value(self.describe),
            self.version,
            self.build_time_unix_s,
            webview2,
            display_scale,
            self.interval.as_millis(),
            self.pid,
        )
    }
}

#[cfg(windows)]
pub(super) fn webview2_version(webview: tauri::webview::PlatformWebview) -> Option<String> {
    use windows_sys::Win32::System::Com::CoTaskMemFree;

    let mut version = Default::default();
    unsafe {
        webview
            .environment()
            .BrowserVersionString(&mut version)
            .ok()?;
        if version.is_null() {
            return None;
        }
        let value = version.to_string().ok();
        CoTaskMemFree(version.0.cast());
        value
    }
}
