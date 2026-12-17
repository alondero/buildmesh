use super::WatchRegistry;

#[test]
fn a_watch_that_finishes_after_unwatch_is_discarded() {
    let registry = WatchRegistry::new();
    let ticket = registry.begin(7);
    assert!(registry.is_current(7, ticket));
    assert_eq!(registry.remove(7), None);

    assert!(!registry.is_current(7, ticket));
    assert_eq!(
        registry.install(7, ticket, "late watcher"),
        Err("late watcher")
    );
    assert_eq!(registry.len(), 0);
}

#[test]
fn only_the_latest_watch_of_a_node_is_installed() {
    let registry = WatchRegistry::new();
    let first = registry.begin(7);
    assert_eq!(registry.remove(7), None);
    let second = registry.begin(7);

    assert_eq!(registry.install(7, second, "current"), Ok(None));
    assert_eq!(registry.install(7, first, "stale"), Err("stale"));
    assert_eq!(registry.remove(7), Some("current"));
    assert_eq!(registry.len(), 0);
}

#[test]
fn watches_of_different_nodes_do_not_supersede_each_other() {
    let registry = WatchRegistry::new();
    let seven = registry.begin(7);
    let eight = registry.begin(8);

    assert_eq!(registry.install(8, eight, "eight"), Ok(None));
    assert_eq!(registry.install(7, seven, "seven"), Ok(None));
    assert_eq!(registry.len(), 2);
}
