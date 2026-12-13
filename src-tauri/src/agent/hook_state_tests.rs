use super::*;
use crate::db::test_support::unique_synthetic_node_id;

#[test]
fn state_owner_is_shared_per_node_but_isolated_between_nodes() {
    let first_id = unique_synthetic_node_id();
    let other_id = unique_synthetic_node_id();
    let first = for_node(first_id);
    let same = for_node(first_id);
    let other = for_node(other_id);
    assert!(Arc::ptr_eq(&first, &same));
    assert!(!Arc::ptr_eq(&first, &other));
    first.lock().question("request", QuestionKind::Foreground);
    assert!(same.lock().has_questions());
    assert!(!other.lock().has_questions());
    forget(first_id);
    forget(other_id);
}

#[test]
fn hook_state_store_stays_bounded_when_retirement_is_missed() {
    let node_ids: Vec<i64> = (0..MAX_HOOK_STATES + 32)
        .map(|_| unique_synthetic_node_id())
        .collect();
    for &node_id in &node_ids {
        let owner = for_node(node_id);
        owner.lock().end_turn();
    }
    assert!(HOOK_STATES.lock().len() <= MAX_HOOK_STATES);
    for node_id in node_ids {
        forget(node_id);
    }
}
