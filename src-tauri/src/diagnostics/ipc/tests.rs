use super::*;

fn row(command: &str, latency: Vec<(u32, u32)>, total_ms: f64, max_ms: f64) -> IpcCommandMetrics {
    IpcCommandMetrics {
        command: command.into(),
        latency,
        errors: 1,
        total_ms,
        max_ms,
        request_bytes: 17,
        response_bytes: 70,
    }
}

#[test]
fn percentiles_use_nearest_rank_across_renderer_batches() {
    let mut stats = CommandStats::default();
    assert_eq!(stats.percentile_ms(99), 0.0);
    stats.merge(row("get_nodes", vec![(512, 1), (8, 48)], 900.0, 512.0));
    stats.merge(row(
        "get_nodes",
        vec![(23, 49), (9, 1), (1024, 1)],
        2_000.0,
        800.0,
    ));
    assert_eq!(stats.count, 100);
    assert_eq!(stats.errors, 2);
    assert_eq!(stats.percentile_ms(50), 23.0);
    assert_eq!(stats.percentile_ms(99), 512.0);
    assert_eq!(stats.percentile_ms(100), 800.0);
    assert_eq!(stats.max_ms, 800.0);
    assert_eq!(stats.total_ms, 2_900.0);
    assert_eq!(stats.request_bytes, 34);
    assert_eq!(stats.response_bytes, 140);
}

#[test]
fn summary_ranks_by_count_and_time_and_limits_each_list() {
    let mut window = Window::default();
    window.add_commands(vec![
        row("poll", vec![(1, 30)], 30.0, 1.0),
        row("expensive", vec![(1024, 1)], 900.0, 900.0),
    ]);
    for i in 0..15 {
        window.add_commands(vec![row(
            &format!("command_{i:02}"),
            vec![(2, 2)],
            4.0,
            2.0,
        )]);
        window.add_event(&format!("event_{i:02}"), i);
    }
    window.add_event("nodes-changed", 22);
    window.add_event("nodes-changed", 15);
    let line = window.format();
    assert!(line.starts_with("DIAG ipc by_count=[poll:n=30/err=1/p50_ms=1.0"));
    assert!(line.contains("by_total_time=[expensive:n=1"));
    assert!(line.contains("events_by_count=[nodes-changed:n=2/bytes=37"));
    for list in line.split('[').skip(1) {
        assert_eq!(list.split(']').next().unwrap().split(',').count(), TOP);
    }
}

#[test]
fn summary_scrubs_secret_shaped_command_names() {
    let mut window = Window::default();
    let token = "ghp_abcdefghijklmnopqrstuvwxyz1234567890";
    window.add_commands(vec![row(token, vec![(1, 1)], 1.0, 1.0)]);
    let line = window.format();
    assert!(line.contains("[REDACTED]"));
    assert!(!line.contains(token));
}
