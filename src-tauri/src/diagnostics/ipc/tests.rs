use super::*;

fn row(command: &str, latency: Vec<(u32, u32)>, total_ms: f64, max_ms: f64) -> IpcCommandMetrics {
    IpcCommandMetrics {
        command: command.into(),
        latency,
        delivery_latency: Vec::new(),
        callback_latency: Vec::new(),
        post_callback_latency: Vec::new(),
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
    for list in ["by_count", "by_total_time", "events_by_count"] {
        let start = line.find(&format!("{list}=[")).unwrap() + list.len() + 2;
        let entries = line[start..].split(']').next().unwrap();
        assert_eq!(entries.split(',').count(), TOP);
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

#[test]
fn renderer_and_backend_phase_histograms_are_reported_separately() {
    let mut window = Window::default();
    let mut row = row("get_mesh_health", vec![(900, 1)], 900.0, 900.0);
    row.delivery_latency = vec![(1024, 1)];
    row.callback_latency = vec![(2, 1)];
    row.post_callback_latency = vec![(4, 1)];
    window.add_commands(vec![row]);
    Window::add_phase_sample(&mut window.backend_inbound, "get_mesh_health", 120.0);
    Window::add_phase_sample(&mut window.command_dispatch, "renderer_heartbeat", 0.5);
    Window::add_phase_sample(&mut window.blocking_queue, "git:get_mesh_health", 300.0);
    Window::add_phase_sample(&mut window.blocking_execute, "git:get_mesh_health", 700.0);

    let line = window.format();
    assert!(line.contains("backend_inbound=[get_mesh_health:n=1/err=0/p50_ms=120.0"));
    assert!(line.contains("command_dispatch=[renderer_heartbeat:n=1/err=0/p50_ms=0.5"));
    assert!(line.contains("blocking_queue=[git:get_mesh_health:n=1/err=0/p50_ms=300.0"));
    assert!(line.contains("blocking_execute=[git:get_mesh_health:n=1/err=0/p50_ms=700.0"));
    assert!(line.contains("renderer_delivery=[get_mesh_health:n=1/err=0/p50_ms=1024.0"));
    assert!(line.contains("renderer_callback=[get_mesh_health:n=1/err=0/p50_ms=2.0"));
    assert!(line.contains("renderer_post_callback=[get_mesh_health:n=1/err=0/p50_ms=4.0"));
}
