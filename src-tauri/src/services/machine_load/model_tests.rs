use super::*;

const GIB: u64 = 1024 * 1024 * 1024;
const SELF: u32 = 10;

fn row(pid: u32, ppid: u32, name: &str, cpu_secs: f64, memory_mib: u64) -> ProcessRow {
    ProcessRow {
        pid,
        ppid,
        session: None,
        name: name.to_string(),
        cpu_ns: Some((cpu_secs * 1e9) as u64),
        memory_bytes: Some(memory_mib * 1024 * 1024),
        start: None,
    }
}

fn root(node_id: i64, mesh_id: i64, pid: u32) -> LoadRoot {
    LoadRoot {
        node_id,
        mesh_id: Some(mesh_id),
        pid,
        cpu_ns_override: None,
    }
}

fn system(busy: u64, total: u64, available_gib: u64) -> SystemReading {
    SystemReading {
        logical_cores: 8,
        cpu_busy: busy,
        cpu_total: total,
        memory_total: 16 * GIB,
        memory_available: available_gib * GIB,
    }
}

fn reading(
    at_ms: u64,
    system: SystemReading,
    rows: Vec<ProcessRow>,
    roots: Vec<LoadRoot>,
) -> Reading {
    Reading {
        at_ms,
        system,
        rows,
        self_pid: SELF,
        roots,
        reaped_children_counted: true,
    }
}

#[test]
fn agent_trees_are_claimed_before_buildmesh_and_the_rest_is_unowned() {
    let rows = vec![
        row(1, 0, "init", 0.0, 1),
        row(SELF, 1, "buildmesh", 0.0, 1),
        row(11, SELF, "git", 0.0, 1),
        row(20, SELF, "bash", 0.0, 1),
        row(21, 20, "claude", 0.0, 1),
        row(22, 21, "cargo", 0.0, 1),
        row(30, 1, "chrome", 0.0, 1),
    ];
    let owners = attribute(&rows, SELF, &[root(5, 1, 20)]);
    assert_eq!(owners.get(&20), Some(&Owner::Root(0)));
    assert_eq!(owners.get(&22), Some(&Owner::Root(0)));
    assert_eq!(owners.get(&SELF), Some(&Owner::App));
    assert_eq!(owners.get(&11), Some(&Owner::App));
    assert_eq!(owners.get(&30), None);
    assert_eq!(owners.get(&1), None);
}

#[test]
fn an_orphan_in_an_agent_session_still_counts_against_that_agent() {
    let mut orphan = row(40, 1, "node", 0.0, 1);
    orphan.session = Some(20);
    let rows = vec![
        row(SELF, 1, "buildmesh", 0.0, 1),
        row(20, SELF, "bash", 0.0, 1),
        orphan,
    ];
    let owners = attribute(&rows, SELF, &[root(5, 1, 20)]);
    assert_eq!(owners.get(&40), Some(&Owner::Root(0)));
}

#[test]
fn the_wsl_vm_is_its_own_owner_whatever_its_parent() {
    assert!(is_wsl_vm("VmmemWSL"));
    assert!(is_wsl_vm("vmmem.exe"));
    assert!(!is_wsl_vm("wsl.exe"));
    let rows = vec![
        row(SELF, 1, "buildmesh", 0.0, 1),
        row(50, 4, "VmmemWSL", 0.0, 1),
    ];
    let owners = attribute(&rows, SELF, &[]);
    assert_eq!(owners.get(&50), Some(&Owner::WslVm));
}

#[test]
fn the_first_reading_has_no_interval_and_the_second_yields_rates_in_cores() {
    let mut collector = Collector::default();
    let tree = |agent_cpu: f64| {
        vec![
            row(SELF, 1, "buildmesh", 1.0, 300),
            row(20, SELF, "bash", 0.0, 10),
            row(21, 20, "claude", agent_cpu, 500),
        ]
    };
    assert!(collector
        .derive(&reading(
            0,
            system(0, 0, 8),
            tree(10.0),
            vec![root(5, 1, 20)]
        ))
        .is_none());
    let frame = collector
        .derive(&reading(
            10_000,
            system(500, 1000, 6),
            tree(30.0),
            vec![root(5, 1, 20)],
        ))
        .unwrap();
    assert_eq!(frame.dt_secs, 10.0);
    assert!((frame.machine.cores - 4.0).abs() < 1e-9);
    assert_eq!(frame.machine.memory, (10 * GIB) as f64);
    assert_eq!(frame.nodes.len(), 1);
    assert!((frame.nodes[0].usage.cores - 2.0).abs() < 1e-9);
    assert_eq!(frame.nodes[0].usage.memory, (510 * 1024 * 1024) as f64);
    assert_eq!(frame.nodes[0].processes, 2);
    assert_eq!(frame.app.cores, 0.0);
    assert!((frame.other().cores - 2.0).abs() < 1e-9);
}

#[test]
fn an_agent_registered_after_its_shell_started_carries_only_this_intervals_work() {
    let mut collector = Collector::default();
    let tree = |shell_cpu: f64| {
        vec![
            row(SELF, 1, "buildmesh", 0.0, 1),
            row(20, SELF, "bash", shell_cpu, 1),
        ]
    };
    collector.derive(&reading(0, system(0, 0, 8), tree(500.0), vec![]));
    let frame = collector
        .derive(&reading(
            10_000,
            system(10, 100, 8),
            tree(503.0),
            vec![root(5, 1, 20)],
        ))
        .unwrap();
    assert!((frame.nodes[0].usage.cores - 0.3).abs() < 1e-9);
    assert_eq!(frame.app.cores, 0.0);
}

#[test]
fn a_closing_agents_tree_moves_to_buildmesh_without_its_lifetime_total() {
    let mut collector = Collector::default();
    let tree = |agent_cpu: f64| {
        vec![
            row(SELF, 1, "buildmesh", 0.0, 1),
            row(20, SELF, "bash", 0.0, 1),
            row(21, 20, "claude", agent_cpu, 1),
        ]
    };
    collector.derive(&reading(
        0,
        system(0, 0, 8),
        tree(400.0),
        vec![root(5, 1, 20)],
    ));
    let frame = collector
        .derive(&reading(10_000, system(10, 100, 8), tree(402.0), vec![]))
        .unwrap();
    assert!(frame.nodes.is_empty());
    assert!((frame.app.cores - 0.2).abs() < 1e-9);
}

#[test]
fn a_process_that_started_during_the_interval_counts_in_full() {
    let mut collector = Collector::default();
    let base = vec![row(SELF, 1, "buildmesh", 0.0, 1)];
    collector.derive(&reading(0, system(0, 0, 8), base.clone(), vec![]));
    let mut with_build = base;
    with_build.push(row(30, SELF, "cargo", 4.0, 1));
    let frame = collector
        .derive(&reading(
            10_000,
            system(10, 100, 8),
            with_build,
            vec![root(7, 1, 30)],
        ))
        .unwrap();
    assert!((frame.nodes[0].usage.cores - 0.4).abs() < 1e-9);
}

#[test]
fn a_reused_pid_with_a_lower_total_counts_as_a_new_process() {
    let mut collector = Collector::default();
    let tree = |cpu: f64| {
        vec![
            row(SELF, 1, "buildmesh", 0.0, 1),
            row(21, SELF, "node", cpu, 1),
        ]
    };
    collector.derive(&reading(0, system(0, 0, 8), tree(100.0), vec![]));
    let frame = collector
        .derive(&reading(10_000, system(10, 100, 8), tree(2.0), vec![]))
        .unwrap();
    assert!((frame.app.cores - 0.2).abs() < 1e-9);
}

fn without_reaped_children(reading: Reading) -> Reading {
    Reading {
        reaped_children_counted: false,
        ..reading
    }
}

#[test]
fn an_exit_with_no_reaper_in_its_group_does_not_cancel_the_groups_work() {
    let mut collector = Collector::default();
    let before = vec![
        row(SELF, 1, "buildmesh", 0.0, 1),
        row(20, SELF, "zsh", 0.0, 1),
        row(21, 20, "claude", 100.0, 1),
        row(22, 20, "rustc", 30.0, 1),
    ];
    let after = vec![
        row(SELF, 1, "buildmesh", 0.0, 1),
        row(20, SELF, "zsh", 0.0, 1),
        row(21, 20, "claude", 110.0, 1),
    ];
    collector.derive(&without_reaped_children(reading(
        0,
        system(0, 0, 8),
        before,
        vec![root(5, 1, 20)],
    )));
    let frame = collector
        .derive(&without_reaped_children(reading(
            10_000,
            system(10, 100, 8),
            after,
            vec![root(5, 1, 20)],
        )))
        .unwrap();
    assert!((frame.nodes[0].usage.cores - 1.0).abs() < 1e-9);
}

#[test]
fn a_child_reaped_by_a_parent_in_its_group_is_counted_once() {
    let mut collector = Collector::default();
    let before = vec![
        row(SELF, 1, "buildmesh", 0.0, 1),
        row(20, SELF, "bash", 1.0, 1),
        row(22, 20, "rustc", 30.0, 1),
    ];
    let after = vec![
        row(SELF, 1, "buildmesh", 0.0, 1),
        row(20, SELF, "bash", 35.0, 1),
    ];
    collector.derive(&reading(0, system(0, 0, 8), before, vec![root(5, 1, 20)]));
    let frame = collector
        .derive(&reading(
            10_000,
            system(10, 100, 8),
            after,
            vec![root(5, 1, 20)],
        ))
        .unwrap();
    assert!((frame.nodes[0].usage.cores - 0.4).abs() < 1e-9);
}

#[test]
fn an_orphan_reaped_outside_its_group_is_not_subtracted() {
    let mut collector = Collector::default();
    let mut orphan = row(30, 1, "vite", 50.0, 1);
    orphan.session = Some(20);
    let before = vec![
        row(SELF, 1, "buildmesh", 0.0, 1),
        row(20, SELF, "bash", 0.0, 1),
        row(21, 20, "claude", 10.0, 1),
        orphan,
    ];
    let after = vec![
        row(SELF, 1, "buildmesh", 0.0, 1),
        row(20, SELF, "bash", 0.0, 1),
        row(21, 20, "claude", 12.0, 1),
    ];
    collector.derive(&reading(0, system(0, 0, 8), before, vec![root(5, 1, 20)]));
    let frame = collector
        .derive(&reading(
            10_000,
            system(10, 100, 8),
            after,
            vec![root(5, 1, 20)],
        ))
        .unwrap();
    assert!((frame.nodes[0].usage.cores - 0.2).abs() < 1e-9);
}

#[test]
fn a_parent_link_to_a_reused_pid_is_not_followed() {
    let started = |row: ProcessRow, start: u64| ProcessRow {
        start: Some(start),
        ..row
    };
    let rows = vec![
        started(row(SELF, 1, "buildmesh", 0.0, 1), 100),
        started(row(40, SELF, "explorer.exe", 0.0, 1), 50),
        started(row(41, 40, "browser.exe", 0.0, 1), 60),
        started(row(42, SELF, "git.exe", 0.0, 1), 150),
    ];
    let owners = attribute(&rows, SELF, &[]);
    assert_eq!(owners.get(&42), Some(&Owner::App));
    assert_eq!(owners.get(&40), None);
    assert_eq!(owners.get(&41), None);
}

#[test]
fn a_job_total_replaces_the_tree_sum_and_a_rate_never_exceeds_the_machine() {
    let mut collector = Collector::default();
    let rows = vec![
        row(SELF, 1, "buildmesh", 0.0, 1),
        row(20, SELF, "pwsh.exe", 1.0, 50),
    ];
    let with_job = |total_secs: f64| LoadRoot {
        cpu_ns_override: Some((total_secs * 1e9) as u64),
        ..root(5, 1, 20)
    };
    collector.derive(&reading(
        0,
        system(0, 0, 8),
        rows.clone(),
        vec![with_job(100.0)],
    ));
    let frame = collector
        .derive(&reading(
            1_000,
            system(10, 100, 8),
            rows.clone(),
            vec![with_job(103.0)],
        ))
        .unwrap();
    assert!((frame.nodes[0].usage.cores - 3.0).abs() < 1e-9);
    let frame = collector
        .derive(&reading(
            2_000,
            system(20, 200, 8),
            rows,
            vec![with_job(500.0)],
        ))
        .unwrap();
    assert_eq!(frame.nodes[0].usage.cores, 8.0);
}

#[test]
fn an_agent_and_its_build_run_combine_into_one_node_and_wsl_is_flagged() {
    let mut collector = Collector::default();
    let rows = |cpu: f64| {
        vec![
            row(SELF, 1, "buildmesh", 0.0, 1),
            row(20, SELF, "pwsh.exe", 0.0, 10),
            row(21, 20, "wsl.exe", cpu, 10),
            row(30, SELF, "cmd.exe", cpu, 100),
            row(60, 4, "vmmemWSL", cpu * 4.0, 4000),
        ]
    };
    let mut build = root(5, 1, 30);
    build.mesh_id = None;
    let roots = vec![root(5, 1, 20), build];
    collector.derive(&reading(0, system(0, 0, 8), rows(0.0), roots.clone()));
    let frame = collector
        .derive(&reading(1_000, system(10, 100, 8), rows(1.0), roots))
        .unwrap();
    assert_eq!(frame.nodes.len(), 1);
    let node = &frame.nodes[0];
    assert_eq!(node.mesh_id, Some(1));
    assert_eq!(node.processes, 3);
    assert!(node.inside_wsl_vm);
    assert!((node.usage.cores - 2.0).abs() < 1e-9);
    let vm = frame.wsl_vm.unwrap();
    assert!((vm.cores - 4.0).abs() < 1e-9);
}

fn frame(at_ms: u64, machine_cores: f64, nodes: Vec<NodeFrame>) -> Frame {
    Frame {
        at_ms,
        dt_secs: 10.0,
        machine: Usage {
            cores: machine_cores,
            memory: (8 * GIB) as f64,
        },
        app: Usage {
            cores: 0.5,
            memory: GIB as f64,
        },
        wsl_vm: None,
        nodes,
    }
}

fn node(node_id: i64, mesh_id: i64, cores: f64, memory_gib: f64) -> NodeFrame {
    NodeFrame {
        node_id,
        mesh_id: Some(mesh_id),
        usage: Usage {
            cores,
            memory: memory_gib * GIB as f64,
        },
        processes: 3,
        inside_wsl_vm: false,
    }
}

fn history(frames: Vec<Frame>) -> History {
    let mut history = History::new(3_600_000, 100);
    for frame in frames {
        history.push(frame, &system(0, 0, 8));
    }
    history
}

fn cost() -> SamplerCost {
    SamplerCost {
        sample_ms: 2.0,
        interval_secs: 2.0,
        idle_interval_secs: 10.0,
    }
}

#[test]
fn history_drops_frames_older_than_retention_and_beyond_capacity() {
    let mut history = History::new(30_000, 3);
    for at in [0, 10_000, 20_000, 30_000, 40_000] {
        history.push(frame(at, 1.0, vec![]), &system(0, 0, 8));
    }
    assert_eq!(history.frames.len(), 3);
    assert_eq!(history.frames.front().unwrap().at_ms, 20_000);
}

#[test]
fn a_mesh_keeps_an_exited_agents_load_but_lists_only_live_agents() {
    let history = history(vec![
        frame(
            10_000,
            3.0,
            vec![node(1, 7, 2.0, 1.0), node(2, 7, 1.0, 2.0)],
        ),
        frame(
            20_000,
            3.0,
            vec![node(1, 7, 2.0, 1.0), node(2, 7, 1.0, 2.0)],
        ),
        frame(
            30_000,
            2.0,
            vec![node(1, 7, 1.0, 1.0), node(3, 8, 0.5, 0.5)],
        ),
    ]);
    let load = summarize(&history, 60_000, 30_000, cost());
    assert_eq!(load.meshes.len(), 2);
    let busiest = &load.meshes[0];
    assert_eq!(busiest.mesh_id, 7);
    assert_eq!(
        busiest.agents.iter().map(|a| a.node_id).collect::<Vec<_>>(),
        vec![1]
    );
    assert!((busiest.usage.cpu_cores.now - 1.0).abs() < 1e-9);
    assert!((busiest.usage.cpu_cores.peak - 3.0).abs() < 1e-9);
    assert!((busiest.usage.cpu_cores.avg - 7.0 / 3.0).abs() < 1e-9);
    assert!((load.other.cpu_cores.now - 0.0).abs() < 1e-9);
    assert!((load.buildmesh.cpu_cores.now - 2.0).abs() < 1e-9);
    assert_eq!(load.covered_secs, 30.0);
}

#[test]
fn history_bins_leave_unsampled_time_empty() {
    let history = history(vec![frame(55_000, 4.0, vec![]), frame(60_000, 2.0, vec![])]);
    let load = summarize(&history, 60_000, 60_000, cost());
    let bins = &load.machine.cpu_cores.history;
    assert_eq!(bins.len(), HISTORY_BINS);
    assert!(bins[0].is_none());
    assert_eq!(bins[HISTORY_BINS - 1], Some(2.0));
    assert_eq!(bins.iter().flatten().count(), 2);
}

#[test]
fn history_ends_at_now_even_when_uptime_is_shorter_than_the_window() {
    let history = history(vec![frame(5_000, 4.0, vec![]), frame(60_000, 2.0, vec![])]);
    let load = summarize(&history, 900_000, 60_000, cost());
    let bins = &load.machine.cpu_cores.history;
    assert_eq!(bins[HISTORY_BINS - 1], Some(2.0));
    assert_eq!(bins[HISTORY_BINS - 4], Some(4.0));
    assert_eq!(bins.iter().flatten().count(), 2);
    assert!(bins[0].is_none());
}

#[test]
fn a_window_excludes_older_frames() {
    let history = history(vec![
        frame(0, 8.0, vec![]),
        frame(100_000, 1.0, vec![]),
        frame(110_000, 1.0, vec![]),
    ]);
    let load = summarize(&history, 60_000, 110_000, cost());
    assert_eq!(load.machine.cpu_cores.peak, 1.0);
}

fn agent(p95_cores: f64, peak_gib: f64) -> LoadUsage {
    LoadUsage {
        cpu_cores: LoadStat {
            p95: p95_cores,
            ..LoadStat::default()
        },
        memory_bytes: LoadStat {
            peak: peak_gib * GIB as f64,
            ..LoadStat::default()
        },
    }
}

#[test]
fn headroom_counts_agents_against_the_scarcer_resource() {
    let total = 32.0 * GIB as f64;
    let available = 9.2 * GIB as f64;
    let headroom = headroom(
        16,
        total,
        600.0,
        4.4,
        available,
        &[agent(1.0, 1.5), agent(1.0, 2.5)],
    );
    assert!((headroom.spare_cpu_cores - 10.0).abs() < 1e-9);
    assert!((headroom.spare_memory_bytes - 6.0 * GIB as f64).abs() < 1.0);
    assert_eq!(headroom.typical_agent_cpu_cores, Some(1.0));
    assert_eq!(headroom.additional_agents, Some(3));
    assert_eq!(headroom.limited_by.as_deref(), Some("memory"));
    assert_eq!(headroom.verdict, "busy");
}

#[test]
fn headroom_without_agents_gives_spare_capacity_but_no_count() {
    let headroom = headroom(8, 16.0 * GIB as f64, 600.0, 1.0, 12.0 * GIB as f64, &[]);
    assert_eq!(headroom.additional_agents, None);
    assert_eq!(headroom.limited_by, None);
    assert_eq!(headroom.verdict, "comfortable");
}

#[test]
fn an_idle_agent_cannot_imply_unbounded_room() {
    let headroom = headroom(
        64,
        512.0 * GIB as f64,
        600.0,
        0.0,
        512.0 * GIB as f64,
        &[agent(0.0, 0.0)],
    );
    assert_eq!(headroom.additional_agents, Some(MAX_ADDITIONAL_AGENTS));
}

#[test]
fn the_verdict_waits_for_a_minute_of_history_and_flags_saturation() {
    let warming = headroom(8, 16.0 * GIB as f64, 30.0, 7.9, GIB as f64, &[]);
    assert_eq!(warming.verdict, "warming_up");
    let saturated = headroom(8, 16.0 * GIB as f64, 120.0, 7.5, 8.0 * GIB as f64, &[]);
    assert_eq!(saturated.verdict, "saturated");
    assert_eq!(saturated.spare_cpu_cores, 0.0);
}

#[test]
fn a_wsl_agents_estimate_includes_its_share_of_the_vm() {
    let mut inside = node(1, 7, 0.1, 0.1);
    inside.inside_wsl_vm = true;
    let mut with_vm = frame(10_000, 5.0, vec![inside.clone(), node(2, 7, 1.0, 1.0)]);
    with_vm.wsl_vm = Some(Usage {
        cores: 3.0,
        memory: 4.0 * GIB as f64,
    });
    let load = summarize(&history(vec![with_vm]), 60_000, 10_000, cost());
    let listed = load.meshes[0]
        .agents
        .iter()
        .find(|a| a.node_id == 1)
        .unwrap();
    assert!(listed.inside_wsl_vm);
    assert!((listed.usage.cpu_cores.now - 0.1).abs() < 1e-9);
    assert!((load.headroom.typical_agent_cpu_cores.unwrap() - 2.05).abs() < 1e-9);
    assert!(load.wsl_vm.is_some());
}
