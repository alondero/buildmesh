use super::*;

#[test]
fn watcher_registration_is_idempotent_and_old_teardown_cannot_stop_replacement() {
    let id = crate::db::test_support::unique_synthetic_node_id();
    let watcher = || RecommendedWatcher::new(|_| {}, Config::default()).unwrap();
    activate(id);
    let first = register_watcher(id, "session", watcher(), false)
        .unwrap()
        .unwrap();
    assert!(first.state.lock().unwrap().activated);
    assert!(register_watcher(id, "session", watcher(), false)
        .unwrap()
        .is_none());
    assert!(first.is_active());
    assert!(register_watcher(id, "different", watcher(), false).is_err());
    let replacement = register_watcher(id, "session", watcher(), true)
        .unwrap()
        .unwrap();
    assert!(!first.is_active());
    stop_if_current(id, &first, false);
    assert!(replacement.is_active());
    stop(id);
    assert!(!replacement.is_active());
    assert!(!WATCHERS.lock().unwrap().contains_key(&id));
    assert!(!ACTIVATED_NODES.lock().unwrap().contains(&id));
}
