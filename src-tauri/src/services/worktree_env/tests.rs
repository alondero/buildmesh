use super::*;
use crate::models::{WorktreeFindingKind, WorktreeVariable};
use std::collections::BTreeSet;
use std::time::Duration;

fn slot(number: u16) -> WorktreeSlot {
    WorktreeSlot::new(number).expect("a slot inside the range")
}

fn variable(name: &str, value: &str) -> WorktreeVariable {
    WorktreeVariable {
        name: name.to_string(),
        value: value.to_string(),
    }
}

fn environment(variables: Vec<WorktreeVariable>) -> WorktreeEnvironment {
    WorktreeEnvironment {
        setup_command: None,
        variables,
    }
}

#[test]
fn slots_map_to_adjacent_port_blocks_inside_the_range() {
    assert_eq!(slot(1).first_port(), PORT_RANGE_START);
    assert_eq!(slot(2).first_port(), PORT_RANGE_START + PORT_BLOCK_SIZE);
    assert_eq!(slot(1).ports().end, slot(2).ports().start);
    assert_eq!(
        slot(SLOT_COUNT).ports().end,
        PORT_RANGE_START + SLOT_COUNT * PORT_BLOCK_SIZE
    );
    assert!(WorktreeSlot::new(0).is_none());
    assert!(WorktreeSlot::new(SLOT_COUNT + 1).is_none());
}

#[test]
fn placeholders_resolve_against_the_nodes_block() {
    let third = slot(3);
    let first = third.first_port();
    assert_eq!(resolve_value("{port}", third), first.to_string());
    assert_eq!(
        resolve_value("http://localhost:{port+2}/api", third),
        format!("http://localhost:{}/api", first + 2)
    );
    assert_eq!(resolve_value("app_{slot}", third), "app_3");
    assert_eq!(
        resolve_value("{ port + 1 }", third),
        (first + 1).to_string()
    );
}

#[test]
fn other_braces_pass_through_unchanged() {
    let one = slot(1);
    assert_eq!(resolve_value("{name}", one), "{name}");
    assert_eq!(resolve_value("{portal}", one), "{portal}");
    assert_eq!(resolve_value("open { only", one), "open { only");
    assert_eq!(
        resolve_value("{\"port\":{port}}", one),
        format!("{{\"port\":{}}}", one.first_port())
    );
}

#[test]
fn validation_normalises_and_keeps_valid_settings() {
    let saved = validate(&WorktreeEnvironment {
        setup_command: Some("  npm ci  ".to_string()),
        variables: vec![variable(" PORT ", " {port} ")],
    })
    .expect("valid settings");
    assert_eq!(saved.setup_command.as_deref(), Some("npm ci"));
    assert_eq!(saved.variables, vec![variable("PORT", "{port}")]);

    let blank = validate(&WorktreeEnvironment {
        setup_command: Some("   ".to_string()),
        variables: Vec::new(),
    })
    .expect("a blank command is no command");
    assert_eq!(blank.setup_command, None);
}

#[test]
fn validation_refuses_settings_that_would_misbehave() {
    let refused = |variables: Vec<WorktreeVariable>| {
        validate(&environment(variables)).expect_err("these settings must be refused")
    };
    assert!(refused(vec![variable("1PORT", "x")]).contains("not a variable name"));
    assert!(refused(vec![variable("MY VAR", "x")]).contains("not a variable name"));
    assert!(refused(vec![variable("buildmesh_port", "1")]).contains("reserved"));
    assert!(refused(vec![variable("PORT", "1"), variable("port", "2")]).contains("unique"));
    assert!(refused(vec![variable(
        "PORT",
        &format!("{{port+{PORT_BLOCK_SIZE}}}")
    )])
    .contains("outside the port block"));
    assert!(refused(vec![variable("PORT", "{port-1}")]).contains("not a port placeholder"));
    assert!(refused(vec![variable("PORT", "a\nb")]).contains("single line"));

    let multiline = validate(&WorktreeEnvironment {
        setup_command: Some("npm ci\nrm -rf x".to_string()),
        variables: Vec::new(),
    });
    assert!(multiline.expect_err("refused").contains("single line"));
}

#[test]
fn node_variables_lead_with_the_built_ins() {
    let resolved = node_variables(&environment(vec![variable("PORT", "{port+1}")]), slot(2));
    let pairs: Vec<(&str, &str, bool)> = resolved
        .iter()
        .map(|v| (v.name.as_str(), v.value.as_str(), v.built_in))
        .collect();
    let first = slot(2).first_port();
    assert_eq!(
        pairs,
        vec![
            (SLOT_VARIABLE, "2", true),
            (PORT_VARIABLE, first.to_string().as_str(), true),
            ("PORT", (first + 1).to_string().as_str(), false),
        ]
    );
}

#[test]
fn applying_variables_keeps_values_the_launch_already_set() {
    let mut cmd = portable_pty::CommandBuilder::new("agent");
    cmd.env("PORT", "9999");
    let resolved = node_variables(&environment(vec![variable("PORT", "{port}")]), slot(1));
    apply_to_command(&mut cmd, crate::models::EnvType::Windows, &resolved);
    assert_eq!(cmd.get_env("PORT").unwrap().to_string_lossy(), "9999");
    assert_eq!(
        cmd.get_env(PORT_VARIABLE).unwrap().to_string_lossy(),
        slot(1).first_port().to_string()
    );
    assert_eq!(cmd.get_env(SLOT_VARIABLE).unwrap().to_string_lossy(), "1");
}

#[test]
fn a_wsl_launch_forwards_the_slot_and_port_that_replaced_a_parent_nodes() {
    let mut cmd = portable_pty::CommandBuilder::new("wsl.exe");
    cmd.env("WSLENV", "EXISTING/u");
    cmd.env(SLOT_VARIABLE, "10");
    cmd.env(PORT_VARIABLE, "21180");
    let resolved = node_variables(&environment(vec![]), slot(1));
    apply_to_command(&mut cmd, crate::models::EnvType::Wsl, &resolved);
    let wslenv = cmd
        .get_env("WSLENV")
        .unwrap()
        .to_string_lossy()
        .into_owned();
    let entries: Vec<&str> = wslenv.split(':').collect();
    assert!(entries.contains(&format!("{PORT_VARIABLE}/u").as_str()));
    assert!(entries.contains(&format!("{SLOT_VARIABLE}/u").as_str()));
}

#[test]
fn applying_variables_to_a_wsl_launch_forwards_them_through_wslenv() {
    let mut cmd = portable_pty::CommandBuilder::new("wsl.exe");
    cmd.env("WSLENV", "EXISTING/u");
    let resolved = node_variables(&environment(vec![variable("API_PORT", "{port}")]), slot(1));
    apply_to_command(&mut cmd, crate::models::EnvType::Wsl, &resolved);
    let wslenv = cmd
        .get_env("WSLENV")
        .unwrap()
        .to_string_lossy()
        .into_owned();
    let entries: Vec<&str> = wslenv.split(':').collect();
    assert!(entries.contains(&"EXISTING/u"));
    assert!(entries.contains(&"API_PORT/u"));
    assert!(entries.contains(&format!("{PORT_VARIABLE}/u").as_str()));
    assert!(entries.contains(&format!("{SLOT_VARIABLE}/u").as_str()));
}

#[test]
fn the_lowest_free_slot_is_chosen() {
    let held: BTreeSet<u16> = [1, 2, 4].into_iter().collect();
    assert_eq!(ports::choose_slot(&held, |_| true), Some(slot(3)));
    assert_eq!(
        ports::choose_slot(&held, |candidate| candidate.number() != 3),
        Some(slot(5))
    );
    let all: BTreeSet<u16> = (1..=SLOT_COUNT).collect();
    assert_eq!(ports::choose_slot(&all, |_| true), None);
}

#[test]
fn a_block_with_a_bound_port_is_not_free() {
    let listener = (1..=SLOT_COUNT)
        .rev()
        .filter_map(WorktreeSlot::new)
        .find_map(|candidate| {
            std::net::TcpListener::bind((std::net::Ipv4Addr::LOCALHOST, candidate.first_port() + 7))
                .ok()
                .map(|listener| (candidate, listener))
        });
    let (occupied, listener) = listener.expect("one port in the range can be bound");
    assert!(!ports::block_is_free(occupied));
    drop(listener);
    assert!(ports::block_is_free(occupied));
}

fn shell_exit(code: i32) -> String {
    format!("exit {code}")
}

#[test]
fn a_successful_setup_command_runs_in_the_worktree() {
    let worktree = tempfile::tempdir().unwrap();
    let logs = tempfile::tempdir().unwrap();
    setup::run_in(
        "echo ready > setup-marker.txt",
        worktree.path(),
        crate::models::EnvType::Windows,
        logs.path(),
        Duration::from_secs(60),
    )
    .expect("the command succeeds");
    assert!(worktree.path().join("setup-marker.txt").is_file());
}

#[test]
fn a_failed_setup_command_reports_its_output_and_log() {
    let worktree = tempfile::tempdir().unwrap();
    let logs = tempfile::tempdir().unwrap();
    let command = format!("echo lockfile is out of date && {}", shell_exit(3));
    let error = setup::run_in(
        &command,
        worktree.path(),
        crate::models::EnvType::Windows,
        logs.path(),
        Duration::from_secs(60),
    )
    .expect_err("a non-zero exit fails the setup");
    assert!(error.contains("failed with exit code 3"), "{error}");
    assert!(error.contains("lockfile is out of date"), "{error}");
    assert!(error.contains("Full log: "), "{error}");
    assert_eq!(std::fs::read_dir(logs.path()).unwrap().count(), 1);
}

#[test]
fn a_setup_command_that_outlives_its_deadline_is_stopped() {
    let worktree = tempfile::tempdir().unwrap();
    let logs = tempfile::tempdir().unwrap();
    let command = if cfg!(windows) {
        "ping -n 30 127.0.0.1"
    } else {
        "sleep 30"
    };
    let error = setup::run_in(
        command,
        worktree.path(),
        crate::models::EnvType::Windows,
        logs.path(),
        Duration::from_secs(1),
    )
    .expect_err("the deadline fails the setup");
    assert!(error.contains("did not finish"), "{error}");
    assert!(error.contains("timed out after 1s"), "{error}");
}

#[test]
fn setup_fingerprints_follow_the_command_text() {
    assert_eq!(
        setup::fingerprint("npm ci"),
        setup::fingerprint("  npm ci ")
    );
    assert_ne!(
        setup::fingerprint("npm ci"),
        setup::fingerprint("pnpm install")
    );
}

fn project(files: &[(&str, &str)]) -> tempfile::TempDir {
    let root = tempfile::Builder::new().prefix("shop").tempdir().unwrap();
    for (path, content) in files {
        let path = root.path().join(path);
        std::fs::create_dir_all(path.parent().unwrap()).unwrap();
        std::fs::write(path, content).unwrap();
    }
    root
}

#[test]
fn detection_suggests_installs_for_the_lockfiles_it_finds() {
    let root = project(&[
        (".gitmodules", "[submodule \"lib\"]\n"),
        ("pnpm-lock.yaml", ""),
        ("backend/uv.lock", ""),
        ("node_modules/left-pad/package-lock.json", ""),
    ]);
    let suggestion = detect::detect(root.path());
    assert_eq!(
        suggestion.environment.setup_command.as_deref(),
        Some(
            "git submodule update --init --recursive && pnpm install --frozen-lockfile && uv sync --project backend"
        )
    );
    assert!(suggestion.findings.iter().all(|f| f.covered));
    assert_eq!(suggestion.agent_prompt, None);
}

#[test]
fn detection_reports_fixed_ports_and_writes_an_agent_prompt() {
    let root = project(&[
        ("vite.config.ts", "export default { server: { port: 1420, strictPort: true } }\n"),
        (
            "src-tauri/tauri.conf.json",
            "{ \"identifier\": \"com.example.shop\", \"build\": { \"devUrl\": \"http://localhost:1420\" } }",
        ),
        ("package.json", "{ \"scripts\": { \"preview\": \"vite preview --port 4173\" } }"),
    ]);
    let suggestion = detect::detect(root.path());
    let fixed: Vec<(&str, &str)> = suggestion
        .findings
        .iter()
        .filter(|f| f.kind == WorktreeFindingKind::FixedPort)
        .map(|f| (f.file.as_str(), f.detail.as_str()))
        .collect();
    assert_eq!(
        fixed,
        vec![
            (
                "vite.config.ts",
                "The Vite dev server uses port 1420 in every checkout."
            ),
            (
                "package.json",
                "The \"preview\" script uses port 4173 in every checkout."
            ),
            (
                "src-tauri/tauri.conf.json",
                "The Tauri development URL uses port 1420 in every checkout."
            ),
        ]
    );
    assert!(suggestion.findings.iter().any(|f| {
        f.kind == WorktreeFindingKind::SharedResource && f.detail.contains("com.example.shop")
    }));
    let prompt = suggestion
        .agent_prompt
        .expect("uncovered findings produce a prompt");
    assert!(prompt.contains("vite.config.ts"));
    assert!(prompt.contains(PORT_VARIABLE));
}

#[test]
fn detection_skips_ports_that_already_come_from_the_environment() {
    let root = project(&[(
        "vite.config.ts",
        "export default { server: { port: Number(process.env.PORT ?? 5173) } }\n",
    )]);
    assert!(detect::detect(root.path()).findings.is_empty());
}

#[test]
fn detection_maps_compose_and_env_examples_onto_variables() {
    let root = project(&[
        (
            "docker-compose.yml",
            "services:\n  db:\n    ports:\n      - \"5432:5432\"\n  web:\n    ports:\n      - \"${WEB_PORT:-8080}:8080\"\n",
        ),
        (
            ".env.example",
            "API_PORT=3000\nPOSTGRES_DB=shop\nDATABASE_URL=postgres://localhost:5432/shop\nSECRET=\n",
        ),
    ]);
    let suggestion = detect::detect(root.path());
    let variables: Vec<(&str, &str)> = suggestion
        .environment
        .variables
        .iter()
        .map(|v| (v.name.as_str(), v.value.as_str()))
        .collect();
    let compose_name = variables[0].1;
    assert_eq!(variables[0].0, "COMPOSE_PROJECT_NAME");
    assert!(compose_name.starts_with("shop") && compose_name.ends_with("-{slot}"));
    assert_eq!(
        variables[1..],
        [
            ("WEB_PORT", "{port}"),
            ("API_PORT", "{port+1}"),
            ("POSTGRES_DB", "shop_{slot}"),
        ]
    );
    let uncovered: Vec<&str> = suggestion
        .findings
        .iter()
        .filter(|f| !f.covered)
        .map(|f| f.detail.as_str())
        .collect();
    assert_eq!(
        uncovered,
        vec![
            "A published Compose port uses port 5432 in every checkout.",
            "DATABASE_URL points every checkout at one local database.",
        ]
    );
    validate(&suggestion.environment).expect("suggested settings are valid settings");
}

#[test]
fn setup_is_due_for_new_checkouts_and_unfinished_ones_only() {
    let ran = |command: &str| WorktreeOrigin::Adopted {
        setup_fingerprint: Some(setup::fingerprint(command)),
    };
    let never = WorktreeOrigin::Adopted {
        setup_fingerprint: None,
    };
    assert!(setup_is_due("npm ci", &WorktreeOrigin::Created, false));
    assert!(setup_is_due("npm ci", &never, false));
    assert!(setup_is_due("npm ci", &ran("pnpm install"), false));
    assert!(!setup_is_due("npm ci", &ran("npm ci"), false));
    assert!(setup_is_due("npm ci", &ran("npm ci"), true));
    assert!(!setup_is_due("npm ci", &WorktreeOrigin::Existing, false));
    assert!(setup_is_due("npm ci", &WorktreeOrigin::Existing, true));
}

fn worktree_node(mesh_id: i64, name: &str, use_worktree: bool) -> crate::models::AgentNode {
    crate::db::create_agent_node(crate::db::NewAgentNode {
        mesh_id,
        name,
        path: "C:/buildmesh-worktree-env-node",
        branch: "main",
        env: crate::models::EnvType::Windows,
        provider: "anthropic",
        worktree_name: use_worktree.then_some(name),
        source_issue: None,
        source_pr: None,
        source_pr_pinned_sha: None,
        use_worktree,
        head_repo_owner: None,
        head_repo_clone_url: None,
        worktree_path: None,
        spawn_configuration: None,
    })
    .expect("a node row")
}

fn directory(path: &std::path::Path) -> crate::env::ResolvedPath {
    let path = path.to_string_lossy().into_owned();
    crate::env::ResolvedPath {
        host_path: path.clone(),
        spawn_path: path.clone(),
        raw_path: path,
        env_type: crate::models::EnvType::Windows,
    }
}

#[test]
fn a_failed_setup_at_spawn_stays_pending_until_a_retry_succeeds() {
    let _db = crate::db::test_support::isolated();
    let mesh = crate::db::create_mesh("retry", "C:/buildmesh-worktree-env-node").unwrap();
    let command = if cfg!(windows) {
        "if exist ready.txt (exit 0) else (echo not ready && exit 5)"
    } else {
        "test -f ready.txt || { echo not ready; exit 5; }"
    };
    crate::db::worktree_env::set_mesh_worktree_environment(
        mesh.id,
        &WorktreeEnvironment {
            setup_command: Some(command.to_string()),
            variables: vec![variable("PORT", "{port}")],
        },
    )
    .unwrap();
    let node = worktree_node(mesh.id, "retry-node", true);
    let checkout = tempfile::tempdir().unwrap();
    let cwd = directory(checkout.path());

    let error = prepare_node(&node, &cwd, &WorktreeOrigin::Created)
        .expect_err("the failing setup fails the launch");
    assert!(error.contains("not ready"), "{error}");
    assert!(crate::db::worktree_env::setup_pending(node.id).unwrap());

    std::fs::write(checkout.path().join("ready.txt"), "").unwrap();
    let variables =
        prepare_node(&node, &cwd, &WorktreeOrigin::Existing).expect("the retry runs setup again");
    assert!(!crate::db::worktree_env::setup_pending(node.id).unwrap());
    let port = variables
        .iter()
        .find(|variable| variable.name == "PORT")
        .expect("the node receives the mesh variable");
    let block = variables
        .iter()
        .find(|variable| variable.name == PORT_VARIABLE)
        .expect("the node receives its block");
    assert_eq!(port.value, block.value);

    std::fs::remove_file(checkout.path().join("ready.txt")).unwrap();
    prepare_node(&node, &cwd, &WorktreeOrigin::Existing)
        .expect("a resumed node does not run setup again");
}

#[test]
fn a_root_node_receives_no_setup_and_no_variables() {
    let _db = crate::db::test_support::isolated();
    let mesh = crate::db::create_mesh("root", "C:/buildmesh-worktree-env-root").unwrap();
    crate::db::worktree_env::set_mesh_worktree_environment(
        mesh.id,
        &WorktreeEnvironment {
            setup_command: Some("exit 9".to_string()),
            variables: vec![variable("PORT", "{port}")],
        },
    )
    .unwrap();
    let node = worktree_node(mesh.id, "root-node", false);
    let checkout = tempfile::tempdir().unwrap();

    let variables = prepare_node(&node, &directory(checkout.path()), &WorktreeOrigin::Created)
        .expect("a root node skips the worktree environment");

    assert!(variables.is_empty());
    assert!(variables_for_node(&node).is_empty());
}

#[test]
fn buildmesh_owned_variables_replace_values_inherited_from_an_outer_node() {
    let mut cmd = portable_pty::CommandBuilder::new("agent");
    cmd.env(PORT_VARIABLE, "21120");
    cmd.env(SLOT_VARIABLE, "7");
    let resolved = node_variables(&environment(Vec::new()), slot(1));
    apply_to_command(&mut cmd, crate::models::EnvType::Windows, &resolved);
    assert_eq!(
        cmd.get_env(PORT_VARIABLE).unwrap().to_string_lossy(),
        slot(1).first_port().to_string(),
        "an agent must get its own port block, not the one of the node that started Buildmesh"
    );
    assert_eq!(cmd.get_env(SLOT_VARIABLE).unwrap().to_string_lossy(), "1");
}
