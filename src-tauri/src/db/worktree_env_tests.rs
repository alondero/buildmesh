use super::*;
use crate::db::test_support;
use crate::models::{EnvType, SessionStatus, WorktreeEnvironment, WorktreeVariable};
use crate::services::worktree_env::ports::ensure_slot_with;

fn node(mesh_id: i64, name: &str) -> i64 {
    crate::db::create_agent_node(crate::db::NewAgentNode {
        mesh_id,
        name,
        path: "C:/buildmesh-worktree-env",
        branch: "main",
        env: EnvType::Windows,
        provider: "anthropic",
        worktree_name: Some(name),
        source_issue: None,
        source_pr: None,
        source_pr_pinned_sha: None,
        use_worktree: true,
        head_repo_owner: None,
        head_repo_clone_url: None,
        worktree_path: None,
        spawn_configuration: None,
    })
    .expect("a node row")
    .id
}

fn mesh(name: &str) -> i64 {
    crate::db::create_mesh(name, &format!("C:/buildmesh-worktree-env/{name}"))
        .expect("a mesh row")
        .id
}

#[test]
fn a_mesh_without_settings_reads_as_empty() {
    let _db = test_support::isolated();
    let mesh_id = mesh("empty");
    assert_eq!(
        mesh_worktree_environment(mesh_id).unwrap(),
        WorktreeEnvironment::default()
    );
    assert_eq!(
        mesh_worktree_environment(mesh_id + 10_000).unwrap(),
        WorktreeEnvironment::default()
    );
}

#[test]
fn saved_settings_read_back_and_a_missing_mesh_changes_no_row() {
    let _db = test_support::isolated();
    let mesh_id = mesh("saved");
    let environment = WorktreeEnvironment {
        setup_command: Some("npm ci".to_string()),
        variables: vec![WorktreeVariable {
            name: "PORT".to_string(),
            value: "{port}".to_string(),
        }],
    };
    assert_eq!(
        set_mesh_worktree_environment(mesh_id, &environment).unwrap(),
        1
    );
    assert_eq!(mesh_worktree_environment(mesh_id).unwrap(), environment);
    assert_eq!(
        set_mesh_worktree_environment(mesh_id + 10_000, &environment).unwrap(),
        0
    );
}

#[test]
fn nodes_receive_distinct_slots_that_stay_with_them() {
    let _db = test_support::isolated();
    let mesh_id = mesh("slots");
    let first = node(mesh_id, "first");
    let second = node(mesh_id, "second");

    let first_slot = ensure_slot_with(first, |_| true).unwrap();
    let second_slot = ensure_slot_with(second, |_| true).unwrap();

    assert_ne!(first_slot, second_slot);
    assert_eq!(ensure_slot_with(first, |_| false).unwrap(), first_slot);
    assert_eq!(
        slot_state(first).unwrap().current,
        Some(first_slot.number())
    );
}

#[test]
fn a_block_that_is_bound_on_this_machine_is_passed_over() {
    let _db = test_support::isolated();
    let mesh_id = mesh("bound");
    let id = node(mesh_id, "bound");
    let lowest = slot_state(id)
        .unwrap()
        .held_by_others
        .iter()
        .copied()
        .fold(1, |next, held| if held == next { next + 1 } else { next });

    let chosen = ensure_slot_with(id, |slot| slot.number() != lowest).unwrap();

    assert_eq!(chosen.number(), lowest + 1);
}

#[test]
fn a_slot_cannot_be_claimed_twice_among_live_nodes() {
    let _db = test_support::isolated();
    let mesh_id = mesh("claims");
    let first = node(mesh_id, "first");
    let second = node(mesh_id, "second");

    assert!(claim_slot(first, 77).unwrap());
    assert!(!claim_slot(second, 77).unwrap());
    assert_eq!(slot_state(second).unwrap().current, None);
}

#[test]
fn an_archived_node_gives_up_its_slot_and_takes_another_when_it_returns() {
    let _db = test_support::isolated();
    let mesh_id = mesh("archived");
    let archived = node(mesh_id, "archived");
    let live = node(mesh_id, "live");

    assert!(claim_slot(archived, 91).unwrap());
    crate::db::update_agent_node_status(archived, SessionStatus::Archived).unwrap();
    assert!(claim_slot(live, 91).unwrap());

    crate::db::update_agent_node_status(archived, SessionStatus::Ready).unwrap();
    let reassigned = ensure_slot_with(archived, |_| true).unwrap();

    assert_ne!(reassigned.number(), 91);
    assert_eq!(slot_state(live).unwrap().current, Some(91));
}

#[test]
fn the_setup_pending_flag_defaults_off_and_round_trips() {
    let _db = test_support::isolated();
    let id = node(mesh("pending"), "pending");

    assert!(!setup_pending(id).unwrap());
    set_setup_pending(id, true).unwrap();
    assert!(setup_pending(id).unwrap());
    set_setup_pending(id, false).unwrap();
    assert!(!setup_pending(id).unwrap());
}

#[test]
fn a_pool_entry_records_the_setup_it_received() {
    let _db = test_support::isolated();
    let mesh_id = mesh("pool");
    let entry =
        crate::db::begin_warm_fill(mesh_id, "C:/buildmesh-worktree-env/pool/a", "a").unwrap();

    assert_eq!(warm_setup_fingerprint(entry).unwrap(), None);
    assert_eq!(
        set_warm_setup_fingerprint("C:/buildmesh-worktree-env/pool/a", Some("abc")).unwrap(),
        1
    );
    assert_eq!(
        warm_setup_fingerprint(entry).unwrap().as_deref(),
        Some("abc")
    );
    assert_eq!(warm_setup_fingerprint(entry + 10_000).unwrap(), None);
}
