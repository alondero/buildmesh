use super::*;

#[test]
fn the_aggregate_cpu_line_separates_busy_from_idle_and_iowait() {
    let stat = "cpu  100 5 50 800 20 3 2 0 0 0\ncpu0 50 2 25 400 10 1 1 0 0 0\ncpu1 50 3 25 400 10 2 1 0 0 0\nintr 1\n";
    let reading = parse_proc_stat(stat).unwrap();
    assert_eq!(reading.logical_cores, 2);
    assert_eq!(reading.cpu_total, 100 + 5 + 50 + 800 + 20 + 3 + 2);
    assert_eq!(reading.cpu_busy, 100 + 5 + 50 + 3 + 2);
}

#[test]
fn meminfo_reports_total_and_available_in_bytes() {
    let text = "MemTotal:       16000 kB\nMemFree:  100 kB\nMemAvailable:    4000 kB\n";
    assert_eq!(parse_meminfo(text), Some((16000 * 1024, 4000 * 1024)));
    assert_eq!(parse_meminfo("MemTotal: 1 kB\n"), None);
}

#[test]
fn a_command_name_with_spaces_and_parentheses_does_not_shift_the_fields() {
    // pid (comm) state ppid pgrp session tty tpgid flags minflt cminflt
    // majflt cmajflt utime stime cutime cstime priority nice threads
    // itrealvalue starttime vsize rss
    let text = "42 (node (dev) x) S 7 42 40 0 -1 0 0 0 0 0 10 5 30 15 20 0 1 0 999 1000 25";
    let row = parse_pid_stat(42, text, 10, 4096, false).unwrap();
    assert_eq!(row.name, "node (dev) x");
    assert_eq!(row.ppid, 7);
    assert_eq!(row.session, Some(40));
    assert_eq!(row.cpu_ns, Some((10 + 5 + 30 + 15) * 10));
    assert_eq!(row.memory_bytes, Some(25 * 4096));
}

#[test]
fn buildmesh_itself_counts_only_its_own_cpu_not_its_closed_agents() {
    let text = "42 (buildmesh) S 1 42 42 0 -1 0 0 0 0 0 10 5 3000 1500 20 0 1 0 999 1000 25";
    let row = parse_pid_stat(42, text, 10, 4096, true).unwrap();
    assert_eq!(row.cpu_ns, Some((10 + 5) * 10));
}

#[test]
fn the_live_probe_reads_the_machine_and_finds_this_process() {
    let probe = Probe::new();
    let system = probe.system().expect("/proc/stat and /proc/meminfo");
    assert!(system.logical_cores >= 1);
    assert!(system.memory_total >= system.memory_available);
    let own = std::process::id();
    let rows = probe.processes(own);
    let row = rows.iter().find(|row| row.pid == own).expect("own row");
    assert!(row.memory_bytes.unwrap_or(0) > 0);
}
