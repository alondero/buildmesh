use super::model::{ProcessRow, SystemReading};

extern "C" {
    fn sysconf(name: i32) -> i64;
}
const SC_CLK_TCK: i32 = 2;
const SC_PAGESIZE: i32 = 30;

pub(super) struct Probe {
    nanos_per_tick: u64,
    page_bytes: u64,
}

impl Probe {
    pub(super) fn new() -> Self {
        let (ticks, page) = unsafe { (sysconf(SC_CLK_TCK), sysconf(SC_PAGESIZE)) };
        Self {
            nanos_per_tick: 1_000_000_000
                / u64::try_from(ticks).ok().filter(|t| *t > 0).unwrap_or(100),
            page_bytes: u64::try_from(page).ok().filter(|p| *p > 0).unwrap_or(4096),
        }
    }

    pub(super) fn system(&self) -> Option<SystemReading> {
        let stat = std::fs::read_to_string("/proc/stat").ok()?;
        let meminfo = std::fs::read_to_string("/proc/meminfo").ok()?;
        let mut reading = parse_proc_stat(&stat)?;
        let (total, available) = parse_meminfo(&meminfo)?;
        reading.memory_total = total;
        reading.memory_available = available;
        Some(reading)
    }

    pub(super) fn processes(&self, self_pid: u32) -> Vec<ProcessRow> {
        let Ok(entries) = std::fs::read_dir("/proc") else {
            return Vec::new();
        };
        let mut rows = Vec::new();
        for entry in entries.flatten() {
            let Some(pid) = entry
                .file_name()
                .to_str()
                .and_then(|n| n.parse::<u32>().ok())
            else {
                continue;
            };
            let Ok(stat) = std::fs::read_to_string(entry.path().join("stat")) else {
                continue;
            };
            if let Some(row) = parse_pid_stat(
                pid,
                &stat,
                self.nanos_per_tick,
                self.page_bytes,
                pid == self_pid,
            ) {
                rows.push(row);
            }
        }
        rows
    }
}

pub(super) fn parse_proc_stat(text: &str) -> Option<SystemReading> {
    let mut reading = SystemReading::default();
    let mut found = false;
    for line in text.lines() {
        let mut fields = line.split_ascii_whitespace();
        match fields.next() {
            Some("cpu") => {
                let values: Vec<u64> = fields.take(8).filter_map(|v| v.parse().ok()).collect();
                if values.len() < 4 {
                    return None;
                }
                let idle = values[3] + values.get(4).copied().unwrap_or(0);
                let total: u64 = values.iter().sum();
                reading.cpu_total = total;
                reading.cpu_busy = total.saturating_sub(idle);
                found = true;
            }
            Some(name) if name.starts_with("cpu") => reading.logical_cores += 1,
            _ => {}
        }
    }
    found.then_some(reading)
}

pub(super) fn parse_meminfo(text: &str) -> Option<(u64, u64)> {
    let field = |key: &str| {
        text.lines()
            .find_map(|line| line.strip_prefix(key))
            .and_then(|rest| {
                rest.trim()
                    .trim_end_matches("kB")
                    .trim()
                    .parse::<u64>()
                    .ok()
            })
            .map(|kib| kib * 1024)
    };
    Some((field("MemTotal:")?, field("MemAvailable:")?))
}

pub(super) fn parse_pid_stat(
    pid: u32,
    text: &str,
    nanos_per_tick: u64,
    page_bytes: u64,
    own_time_only: bool,
) -> Option<ProcessRow> {
    let open = text.find('(')?;
    let close = text.rfind(')')?;
    let name = text.get(open + 1..close)?.to_string();
    let fields: Vec<&str> = text.get(close + 1..)?.split_ascii_whitespace().collect();
    let number = |field: usize| fields.get(field - 3)?.parse::<u64>().ok();
    let ppid = u32::try_from(number(4)?).ok()?;
    let session = number(6).and_then(|sid| u32::try_from(sid).ok());
    let own = number(14)? + number(15)?;
    let children = if own_time_only {
        0
    } else {
        number(16)? + number(17)?
    };
    let rss_pages = number(24).unwrap_or(0);
    let start = number(22);
    Some(ProcessRow {
        pid,
        ppid,
        session,
        name,
        cpu_ns: Some((own + children) * nanos_per_tick),
        memory_bytes: Some(rss_pages * page_bytes),
        start,
    })
}

#[cfg(test)]
#[path = "probe_linux_tests.rs"]
mod tests;
