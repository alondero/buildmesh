use super::*;
use crate::db::test_support::unique_synthetic_node_id;
use std::time::Duration;

#[test]
fn unarmed_node_output_is_a_no_op() {
    let node = unique_synthetic_node_id();
    on_output(node, BURST_BYTES * 10);
    assert!(!ARMED.lock().unwrap().contains_key(&node));
}

#[test]
fn structured_questions_and_permissions_survive_background_output() {
    use crate::agent::session_lifecycle::{LifecycleKind, SemanticTurnKind};
    let node = unique_synthetic_node_id();
    for (kind, semantic) in [
        (Some(LifecycleKind::QuestionRequested), None),
        (Some(LifecycleKind::PermissionRequested), None),
        (None, Some(SemanticTurnKind::PermissionRequest)),
    ] {
        on_marked(node);
        on_signal_marked(node, kind, semantic);
        assert!(!take_crossed(
            node,
            BURST_BYTES * 10,
            Instant::now() + Duration::from_secs(10)
        ));
        assert!(!ARMED.lock().unwrap().contains_key(&node));
    }
    on_signal_marked(node, None, None);
    assert!(ARMED.lock().unwrap().contains_key(&node));
    disarm(node);
}

#[test]
fn disarm_stops_accumulation() {
    let node = unique_synthetic_node_id();
    on_marked(node);
    disarm(node);
    on_output(node, BURST_BYTES * 10);
    assert!(!ARMED.lock().unwrap().contains_key(&node));
}

#[test]
fn armed_node_clears_after_grace_and_burst() {
    let node = unique_synthetic_node_id();
    let now = Instant::now();
    ARMED.lock().unwrap().insert(
        node,
        Armed {
            marked_at: now - Duration::from_millis((GRACE_MS + 1000) as u64),
            bytes_after_grace: 0,
            last_byte_at: now,
        },
    );
    assert!(
        take_crossed(node, BURST_BYTES, now),
        "post-grace burst must cross the threshold"
    );
    assert!(
        !ARMED.lock().unwrap().contains_key(&node),
        "crossing the burst threshold disarms the node"
    );
    assert!(
        !take_crossed(node, BURST_BYTES, Instant::now()),
        "the clear fires exactly once — a disarmed node never re-crosses"
    );
}

#[test]
fn re_mark_rearms_with_fresh_state() {
    let node = unique_synthetic_node_id();
    on_marked(node);
    {
        let mut armed = ARMED.lock().unwrap();
        let state = armed.get_mut(&node).unwrap();
        state.bytes_after_grace = BURST_BYTES - 1;
    }
    on_marked(node);
    assert_eq!(
        ARMED.lock().unwrap().get(&node).unwrap().bytes_after_grace,
        0,
        "a fresh mark resets the accumulator"
    );
    disarm(node);
}
