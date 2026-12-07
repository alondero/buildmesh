use std::fmt::Write;

use super::ProcessVitals;

const MIB: u64 = 1024 * 1024;

#[derive(Debug, Default)]
pub(super) struct ResourceSample {
    pub vitals: ProcessVitals,
    pub children: Option<ChildCounts>,
    pub threads: Vec<ThreadCpu>,
    pub webview: Vec<WebViewProcess>,
}

#[derive(Debug, Default)]
pub(super) struct ChildCounts {
    pub git: u32,
    pub pty: u32,
    pub shell: u32,
    pub agent: u32,
    pub webview: u32,
    pub other: u32,
}

impl ChildCounts {
    #[cfg(windows)]
    pub fn count(&mut self, executable: &str) {
        let stem = executable.strip_suffix(".exe").unwrap_or(executable);
        let bucket = match stem {
            "git" | "git-lfs" | "git-upload-pack" | "git-receive-pack" => &mut self.git,
            name if name.starts_with("git-remote-") => &mut self.git,
            "openconsole" | "conhost" => &mut self.pty,
            "cmd" | "powershell" | "pwsh" | "bash" | "sh" | "zsh" | "fish" | "wsl" => {
                &mut self.shell
            }
            "agent" | "agy" | "amp" | "claude" | "cline" | "cmdc" | "codex" | "copilot"
            | "cursor-agent" | "devin" | "droid" | "dsh" | "freebuff" | "gemini" | "grok"
            | "kimi" | "mcode" | "muse" | "opencode" | "perch" | "pi" => &mut self.agent,
            "msedgewebview2" => &mut self.webview,
            _ => &mut self.other,
        };
        *bucket += 1;
    }
}

#[derive(Debug)]
pub(super) struct ThreadCpu {
    pub name: String,
    pub tid: Option<u32>,
    pub percent: Option<f64>,
    pub lifetime_secs: f64,
}

#[derive(Debug)]
pub(super) struct WebViewProcess {
    pub pid: u32,
    pub kind: &'static str,
    pub percent: Option<f64>,
    pub working_set_bytes: Option<u64>,
    pub compositor_percent: Option<f64>,
    pub renderer_main_percent: Option<f64>,
}

pub(super) fn log_value(value: &str) -> String {
    let mut result = String::new();
    for byte in value.bytes() {
        if byte.is_ascii_alphanumeric() || b"._+-".contains(&byte) {
            result.push(char::from(byte));
        } else {
            let _ = write!(result, "%{byte:02X}");
        }
    }
    result
}

fn percent(value: Option<f64>) -> String {
    value.map_or_else(|| "na".into(), |value| format!("{value:.1}"))
}

impl ResourceSample {
    pub fn append_fields(&self, line: &mut String) {
        if let Some(counts) = &self.children {
            let _ = write!(
                line,
                " child_kinds=git:{}/pty:{}/shell:{}/agent:{}/webview:{}/other:{}",
                counts.git, counts.pty, counts.shell, counts.agent, counts.webview, counts.other,
            );
        } else {
            line.push_str(" child_kinds=na");
        }

        line.push_str(" thread_cpu=");
        if self.threads.is_empty() {
            line.push_str("na");
        }
        for (index, thread) in self.threads.iter().enumerate() {
            if index > 0 {
                line.push(',');
            }
            line.push_str(&log_value(&thread.name));
            if let Some(tid) = thread.tid {
                let _ = write!(line, "@{tid}");
            }
            let _ = write!(
                line,
                ":pct:{}/cpu_s:{:.1}",
                percent(thread.percent),
                thread.lifetime_secs,
            );
        }

        line.push_str(" webview_cpu=");
        if self.webview.is_empty() {
            line.push_str("na");
        }
        for (index, process) in self.webview.iter().enumerate() {
            if index > 0 {
                line.push(',');
            }
            let rss = process
                .working_set_bytes
                .map_or_else(|| "na".into(), |bytes| (bytes / MIB).to_string());
            let _ = write!(
                line,
                "{}@{}:pct:{}/rss_mb:{rss}",
                process.kind,
                process.pid,
                percent(process.percent),
            );
            if process.kind == "renderer" {
                let _ = write!(
                    line,
                    "/Compositor:{}/CrRendererMain:{}",
                    percent(process.compositor_percent),
                    percent(process.renderer_main_percent),
                );
            }
        }
    }
}
